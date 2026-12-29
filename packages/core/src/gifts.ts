import type { SqlDriver, SqlValue } from "./db/driver.ts";
import { first } from "./db/driver.ts";
import { DEFAULT_OWNER_ID } from "./db/seed.ts";
import { type CoreDeps, localDate } from "./deps.ts";
import { InvalidInput, NotFound } from "./errors.ts";
import { type Actor, type EditResult, editRows, personNamed } from "./mutations.ts";
import { getPlanProfile, giftsGiven } from "./plan.ts";
import { COUNTED_SQL, LABEL_SQL } from "./queries.ts";
import { TAX_YEARS, taxParams } from "./tax/params.ts";
import { addDays, isDay } from "./util/money.ts";

/**
 * Gifts to charity, their receipts, and the employer match on each. A charge
 * filed under Charity proposes a gift; a gift entered first finds its charge
 * when it posts. The gifts count in the tax estimate (`taxDefaults`). The match
 * is never the giver's money, so it feeds no spending, income or tax figure.
 */

type Deps = Pick<CoreDeps, "db" | "now" | "newId">;
type Row = Record<string, SqlValue>;

export const CHARITY_CATEGORY = "personal.charity";
export const MATCH_STATUSES = ["none", "to_request", "requested", "paid", "declined"] as const;
export type MatchStatus = (typeof MATCH_STATUSES)[number];

export const GIFT_RULES = {
  /** A gift and its charge are the same amount and at most this many days apart. */
  linkDays: 10,
  /** A match asked for this long ago and not paid is worth a question. */
  matchLateDays: 90,
  /** From this size a gift needs the charity's written acknowledgment to be deducted: IRS Publication 526, "Contributions of $250 or More". */
  receiptCents: 25_000,
} as const;

const COLUMNS = [
  "person", "charity", "date", "amount_cents", "ein", "transaction_id", "document_id", "match_status", "match_cents",
  "match_requested_on", "match_paid_on", "match_due_on", "note", "created_at", "updated_at",
];

/** The day a charge (`t`, on account `a`) counts as given: when a card is charged, or when the bank pays. IRS Publication 526, "Time of making contribution". */
const GIVEN_ON = "CASE WHEN a.type = 'credit' THEN COALESCE(t.authorized_date, t.posted_date) ELSE t.posted_date END";

export interface GiftCharge {
  transaction_id: string;
  date: string;
  /** The charge's size, positive. */
  amount_cents: number;
  description: string;
  account_name: string;
}

export interface Gift {
  id: string;
  person: string;
  person_name: string;
  charity: string;
  date: string;
  amount_cents: number;
  ein: string | null;
  transaction_id: string | null;
  /** The linked charge, when there is one. */
  charge: string | null;
  document_id: string | null;
  document_title: string | null;
  match_status: MatchStatus;
  match_cents: number | null;
  match_requested_on: string | null;
  match_paid_on: string | null;
  match_due_on: string | null;
  note: string | null;
  /** Big enough that a deduction needs the charity's written acknowledgment, and none is attached. */
  receipt_needed: boolean;
  /** When no charge is linked and more than one could be it: which one is left to a person. */
  possible_charges: GiftCharge[];
  /** Kept documents that may be its receipt, when none is attached. */
  possible_receipts: { id: string; title: string }[];
}

export interface GiftsView {
  year: number;
  years: number[];
  gifts: Gift[];
  /** Charges filed under Charity in the year that aren't a gift here yet. */
  proposed: GiftCharge[];
  totals: { given_cents: number; matched_cents: number; paid_without_amount: number; waiting: number };
  /** The deduction for people who take the standard deduction, or null for a year whose figures aren't on file. */
  deduction: { limit_cents: number; used_cents: number; filing_status: string; source: string } | null;
}

// --- matching ------------------------------------------------------------------

const words = (text: string) => new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3 && !["fund", "foundation", "charity", "society", "association", "center"].includes(w)));
const share = (a: string, b: string) => {
  const other = words(b);
  return [...words(a)].some((w) => other.has(w));
};

/** Posted charges that could be a gift: filed under Charity, or anything not a transfer, to compare names with. */
async function charges(db: SqlDriver, from: string, to: string): Promise<(GiftCharge & { charity: boolean })[]> {
  const rows = await db.all<GiftCharge & { charity: number }>(
    `SELECT t.id AS transaction_id, ${GIVEN_ON} AS date, -t.amount_cents AS amount_cents, COALESCE(m.name, ${LABEL_SQL}) AS description,
       a.name AS account_name, COALESCE(t.category_id = '${CHARITY_CATEGORY}', 0) AS charity
     FROM transactions t JOIN accounts a ON a.id = t.account_id LEFT JOIN merchants m ON m.id = t.merchant_id LEFT JOIN categories c ON c.id = t.category_id
     WHERE ${COUNTED_SQL} AND t.amount_cents < 0 AND (c.kind IS NULL OR c.kind = 'expense') AND ${GIVEN_ON} BETWEEN ? AND ?
       AND NOT EXISTS (SELECT 1 FROM gifts g WHERE g.transaction_id = t.id)
     ORDER BY date, t.id`,
    [from, to],
  );
  return rows.map((r) => ({ ...r, charity: !!r.charity }));
}

type Unlinked = { id: string; charity: string; date: string; amount_cents: number };
const UNLINKED = `SELECT g.id, g.charity, g.date, g.amount_cents FROM gifts g LEFT JOIN transactions t ON t.id = g.transaction_id
  WHERE (g.transaction_id IS NULL OR t.removed_at IS NOT NULL)`;

/** The charges each gift was taken off by hand, from the change log. An undone change is taken back, and with it the answer. */
async function turnedDown(db: SqlDriver): Promise<Map<string, Set<string>>> {
  const changes = await db.all<{ entity_id: string; before: string; after: string }>(
    `SELECT entity_id, before, after FROM changes
     WHERE entity = 'row' AND entity_id LIKE '{"table":"gifts"%' AND undone_at IS NULL AND before IS NOT NULL AND after IS NOT NULL`,
  );
  const out = new Map<string, Set<string>>();
  for (const c of changes) {
    const [was, now] = [JSON.parse(c.before) as Row, JSON.parse(c.after) as Row];
    if (!was.transaction_id || was.transaction_id === now.transaction_id) continue;
    const { id } = (JSON.parse(c.entity_id) as { key: { id: string } }).key;
    out.set(id, (out.get(id) ?? new Set()).add(was.transaction_id as string));
  }
  return out;
}

/** The free charges each gift without one could be: same amount, close in time, and filed under Charity or named like it. Never one it was taken off. */
async function fits(db: SqlDriver, gifts: Unlinked[]): Promise<Map<string, GiftCharge[]>> {
  const out = new Map<string, GiftCharge[]>();
  if (!gifts.length) return out;
  const dates = gifts.map((g) => g.date).sort();
  const no = await turnedDown(db);
  const free = await charges(db, addDays(dates[0]!, -GIFT_RULES.linkDays), addDays(dates.at(-1)!, GIFT_RULES.linkDays));
  for (const g of gifts) {
    const near = free.filter(
      (c) =>
        c.amount_cents === g.amount_cents &&
        !no.get(g.id)?.has(c.transaction_id) &&
        c.date >= addDays(g.date, -GIFT_RULES.linkDays) &&
        c.date <= addDays(g.date, GIFT_RULES.linkDays) &&
        (c.charity || share(c.description, g.charity)),
    );
    out.set(
      g.id,
      near.map(({ charity: _c, ...c }) => c),
    );
  }
  return out;
}

/**
 * Link gifts entered before their charge to it. Only when one charge fits and
 * it fits no other gift; anything else is left to a person, whose answer
 * stays. Not in the change log: like pay stubs and their deposits, it follows from the data.
 */
export async function linkGiftCharges(deps: Pick<CoreDeps, "db">): Promise<number> {
  const { db } = deps;
  const found = await fits(db, await db.all<Unlinked>(UNLINKED));
  const claims = new Map<string, number>();
  for (const list of found.values()) for (const c of list) claims.set(c.transaction_id, (claims.get(c.transaction_id) ?? 0) + 1);
  let linked = 0;
  for (const [id, list] of found) {
    if (list.length !== 1 || claims.get(list[0]!.transaction_id) !== 1) continue;
    await db.run("UPDATE gifts SET transaction_id = ? WHERE id = ?", [list[0]!.transaction_id, id]);
    linked++;
  }
  return linked;
}

// --- reading --------------------------------------------------------------------

export async function listGifts(db: SqlDriver, today: string, opts: { year?: number } = {}): Promise<GiftsView> {
  const year = opts.year ?? Number(today.slice(0, 4));
  const [from, to] = [`${year}-01-01`, `${year}-12-31`];
  const rows = await db.all<Omit<Gift, "receipt_needed" | "possible_charges" | "possible_receipts">>(
    `SELECT g.id, g.person, COALESCE(p.name, o.name, 'Someone') AS person_name, g.charity, g.date, g.amount_cents, g.ein,
       CASE WHEN t.removed_at IS NULL THEN g.transaction_id END AS transaction_id,
       CASE WHEN t.removed_at IS NULL THEN COALESCE(m.name, ${LABEL_SQL}) || ' on ' || a.name END AS charge, g.document_id, d.title AS document_title,
       g.match_status, g.match_cents, g.match_requested_on, g.match_paid_on, g.match_due_on, g.note
     FROM gifts g LEFT JOIN transactions t ON t.id = g.transaction_id LEFT JOIN accounts a ON a.id = t.account_id LEFT JOIN merchants m ON m.id = t.merchant_id
     LEFT JOIN documents d ON d.id = g.document_id LEFT JOIN people p ON p.id = g.person LEFT JOIN owners o ON o.id = g.person
     WHERE g.date BETWEEN ? AND ? ORDER BY g.date DESC, g.id DESC`,
    [from, to],
  );
  const open = await fits(db, await db.all<Unlinked>(UNLINKED));
  const receipts = await db.all<{ id: string; title: string; kind: string; text: string }>(
    `SELECT id, title, kind, title || ' ' || COALESCE(issuer, '') || ' ' || original_name AS text FROM documents
     WHERE kind IN ('receipt', 'other') AND id NOT IN (SELECT document_id FROM gifts WHERE document_id IS NOT NULL) ORDER BY COALESCE(doc_date, imported_at) DESC`,
  );
  const gifts = rows.map(
    (g): Gift => ({
      ...g,
      person_name: g.person_name.split(" ")[0]!,
      receipt_needed: !g.document_id && g.amount_cents >= GIFT_RULES.receiptCents,
      possible_charges: g.transaction_id ? [] : (open.get(g.id) ?? []),
      possible_receipts: g.document_id ? [] : receipts.filter((r) => share(r.text, g.charity)).slice(0, 5).map(({ id, title }) => ({ id, title })),
    }),
  );
  // A charge a gift may already stand for isn't proposed as another one.
  const maybe = new Set([...open.values()].flat().map((c) => c.transaction_id));
  const proposed = (await charges(db, from, to)).filter((c) => c.charity && !maybe.has(c.transaction_id)).map(({ charity: _c, ...c }) => c);
  const years = await db.all<{ y: string }>(
    `SELECT DISTINCT substr(date, 1, 4) AS y FROM gifts UNION SELECT DISTINCT substr(${GIVEN_ON}, 1, 4) FROM transactions t JOIN accounts a ON a.id = t.account_id
     WHERE t.category_id = '${CHARITY_CATEGORY}' AND t.removed_at IS NULL ORDER BY 1 DESC`,
  );
  const given = gifts.reduce((n, g) => n + g.amount_cents, 0);
  const paid = gifts.filter((g) => g.match_status === "paid");
  return {
    year,
    years: [...new Set([Number(today.slice(0, 4)), ...years.map((r) => Number(r.y))])].sort((a, b) => b - a),
    gifts,
    proposed: proposed.reverse(),
    totals: {
      given_cents: given,
      matched_cents: paid.reduce((n, g) => n + (g.match_cents ?? 0), 0),
      paid_without_amount: paid.filter((g) => g.match_cents === null).length,
      waiting: gifts.filter((g) => g.match_status === "to_request" || g.match_status === "requested").length,
    },
    deduction: await deduction(db, year),
  };
}

/** How much of the year's deduction for people who don't itemize is used. A joint return counts everyone's gifts. */
async function deduction(db: SqlDriver, year: number): Promise<GiftsView["deduction"]> {
  if (!TAX_YEARS.includes(year)) return null;
  const status = (await getPlanProfile(db)).filing_status;
  const rule = taxParams(year).nonItemizerCharity;
  const limit = rule[status] * 100;
  return { limit_cents: limit, used_cents: Math.min(limit, await giftsGiven(db, year, status)), filing_status: status, source: rule.irs };
}

// --- writing --------------------------------------------------------------------

export interface GiftInput {
  /** Change this gift; leave out to add one. */
  id?: string;
  person_name?: string;
  charity?: string;
  date?: string;
  amount_cents?: number;
  ein?: string | null;
  transaction_id?: string | null;
  document_id?: string | null;
  note?: string | null;
  /** Take the gift off the list (undoable). */
  remove?: boolean;
}

export type GiftResult = EditResult & { gift_id: string };

const day = (v: unknown, name: string): string => {
  if (!isDay(v)) throw new InvalidInput(`${name} must be a date like 2026-12-05`);
  return v;
};
const past = (v: unknown, name: string, today: string): string => {
  const d = day(v, name);
  if (d > today) throw new InvalidInput(`${name} can't be after today`);
  return d;
};
function einOf(v: string | null): string | null {
  if (!v?.trim()) return null;
  const digits = v.replace(/[\s-]/g, "");
  if (!/^\d{9}$/.test(digits)) throw new InvalidInput("ein must be nine digits, like 12-3456789");
  return `${digits.slice(0, 2)}-${digits.slice(2)}`;
}

async function giftRow(db: SqlDriver, id: string): Promise<Row> {
  const row = await first<Row>(db, "SELECT * FROM gifts WHERE id = ?", [id]);
  if (!row) throw new NotFound(`No gift with id ${id}`);
  return row;
}

/**
 * Whether a new gift starts with a match to ask for. The last gift to the same
 * charity decides; for a new charity, whether this person's employer has
 * matched, or been asked to match, any gift before.
 */
async function firstMatch(db: SqlDriver, person: string, charity: string): Promise<MatchStatus> {
  const before = await db.all<{ charity: string; match_status: MatchStatus }>("SELECT charity, match_status FROM gifts WHERE person = ? ORDER BY date DESC, created_at DESC", [person]);
  const same = before.find((g) => g.charity.toLowerCase() === charity.toLowerCase());
  const matched = (s: MatchStatus) => s !== "none" && s !== "declined";
  return (same ? matched(same.match_status) : before.some((g) => matched(g.match_status))) ? "to_request" : "none";
}

/** Add a gift, change one, or take one off. With only a `transaction_id`, the rest comes from the charge. */
export async function saveGift(deps: Deps, input: GiftInput, options: { actor?: Actor; tool?: string } = {}): Promise<GiftResult> {
  const { db } = deps;
  const today = localDate(deps.now());
  const cur = input.id ? await giftRow(db, input.id) : null;
  const edit = async (id: string, next: Row | null): Promise<GiftResult> => {
    const r = await editRows(deps, options.actor ?? "user", options.tool ?? "save_gift", async (change) => {
      await change("gifts", { id }, COLUMNS, next);
      return {};
    });
    await linkGiftCharges(deps);
    return { ...r, gift_id: id };
  };
  if (input.remove) {
    if (!cur) throw new InvalidInput("id is required to remove a gift");
    return edit(cur.id as string, null);
  }
  let charge: { date: string; amount_cents: number; name: string; owner_id: string } | undefined;
  if (input.transaction_id) {
    charge = await first(
      db,
      `SELECT ${GIVEN_ON} AS date, t.amount_cents, COALESCE(m.name, ${LABEL_SQL}) AS name, a.owner_id FROM transactions t JOIN accounts a ON a.id = t.account_id
       LEFT JOIN merchants m ON m.id = t.merchant_id WHERE t.id = ? AND t.removed_at IS NULL`,
      [input.transaction_id],
    );
    if (!charge) throw new NotFound(`No transaction with id ${input.transaction_id}`);
    if (charge.amount_cents >= 0) throw new InvalidInput("That transaction is money in, not a gift");
  }
  if (input.document_id && !(await first(db, "SELECT 1 AS n FROM documents WHERE id = ?", [input.document_id]))) throw new NotFound(`No document with id ${input.document_id}`);

  const charity = (input.charity ?? (cur?.charity as string | undefined) ?? charge?.name ?? "").trim();
  if (!charity) throw new InvalidInput("charity is required");
  const amount = input.amount_cents ?? (cur?.amount_cents as number | undefined) ?? (charge ? -charge.amount_cents : undefined);
  if (amount === undefined || !Number.isInteger(amount) || amount <= 0) throw new InvalidInput("amount_cents must be a whole number of cents, more than 0");
  const date = input.date !== undefined || !(cur || charge) ? past(input.date, "date", today) : ((cur?.date as string | undefined) ?? charge!.date);
  const person = input.person_name !== undefined ? await personNamed(db, input.person_name) : ((cur?.person as string | undefined) ?? charge?.owner_id ?? DEFAULT_OWNER_ID);
  const now = deps.now().toISOString();
  const keep = <T extends SqlValue>(v: T | undefined, column: string): SqlValue => (v !== undefined ? v : (cur?.[column] ?? null));
  return edit((cur?.id as string | undefined) ?? deps.newId(), {
    match_status: cur ? null : await firstMatch(db, person, charity),
    ...cur,
    person,
    charity,
    date,
    amount_cents: amount,
    ein: input.ein !== undefined ? einOf(input.ein) : (cur?.ein ?? null),
    transaction_id: keep(input.transaction_id, "transaction_id"),
    document_id: keep(input.document_id, "document_id"),
    note: input.note !== undefined ? input.note?.trim() || null : (cur?.note ?? null),
    created_at: cur?.created_at ?? now,
    updated_at: now,
  });
}

export interface GiftMatchInput {
  id: string;
  status?: string;
  /** What the employer gives; null when not known. */
  match_cents?: number | null;
  requested_on?: string | null;
  paid_on?: string | null;
  /** The employer's last day to ask. */
  due_on?: string | null;
}

/** Move a gift's match to another stage, or fill in its amount and dates. A stage reached without a date gets today's; going back clears the later ones. */
export async function updateGiftMatch(deps: Deps, input: GiftMatchInput, options: { actor?: Actor; tool?: string } = {}): Promise<GiftResult> {
  const today = localDate(deps.now());
  const cur = await giftRow(deps.db, input.id);
  const status = (input.status ?? cur.match_status) as MatchStatus;
  if (!MATCH_STATUSES.includes(status)) throw new InvalidInput(`status must be one of: ${MATCH_STATUSES.join(", ")}`);
  const cents = input.match_cents !== undefined ? input.match_cents : (cur.match_cents as number | null);
  if (cents !== null && (!Number.isInteger(cents) || cents <= 0)) throw new InvalidInput("match_cents must be a whole number of cents, more than 0");
  const asked = status === "requested" || status === "paid" || status === "declined";
  const pick = (given: string | null | undefined, stored: SqlValue | undefined, name: string) => (given !== undefined ? (given ? past(given, name, today) : null) : ((stored as string | null) ?? null));
  const requested = asked ? (pick(input.requested_on, cur.match_requested_on, "requested_on") ?? (status === "requested" ? today : null)) : null;
  const paid = status === "paid" ? (pick(input.paid_on, cur.match_paid_on, "paid_on") ?? today) : null;
  if (requested && paid && paid < requested) throw new InvalidInput("paid_on can't be before requested_on");
  if (!asked && input.requested_on) throw new InvalidInput("requested_on needs the status requested, paid or declined");
  if (status !== "paid" && input.paid_on) throw new InvalidInput("paid_on needs the status paid");
  const r = await editRows(deps, options.actor ?? "user", options.tool ?? "update_gift_match", async (change) => {
    await change("gifts", { id: input.id }, COLUMNS, {
      ...cur,
      match_status: status,
      match_cents: cents,
      match_requested_on: requested,
      match_paid_on: paid,
      match_due_on: input.due_on !== undefined ? (input.due_on ? day(input.due_on, "due_on") : null) : cur.match_due_on!,
      updated_at: deps.now().toISOString(),
    });
    return {};
  });
  return { ...r, gift_id: input.id };
}
