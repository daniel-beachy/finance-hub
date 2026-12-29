import { normalizeMerchant } from "./categorize/normalize.ts";
import { first, type SqlDriver, type SqlValue } from "./db/driver.ts";
import type { CoreDeps } from "./deps.ts";
import { InvalidInput, NotFound } from "./errors.ts";
import { type Actor, type EditResult, editRows } from "./mutations.ts";
import { merchantLikeness } from "./orders/matchReceipts.ts";
import { LABEL_SQL } from "./queries.ts";
import { type Cadence, daysBetween, isRise, type RecurringView, type UpcomingCharge, upcomingCharges } from "./recurring.ts";
import { day, fields, line, whole } from "./util/fields.ts";
import { addDays } from "./util/money.ts";

/**
 * Bills and renewal notices: what a company said it will charge, before it
 * does. The watchers turn them into deadlines (`advisor/bills.ts`,
 * `advisor/renewals.ts`) and a higher price into a finding
 * (`advisor/prices.ts`). Which charge paid a bill, and what it cost last time,
 * are worked out here each time.
 */

type Deps = Pick<CoreDeps, "db" | "now" | "newId">;
type Row = Record<string, SqlValue>;

export const BILL_KINDS = ["bill", "renewal"] as const;
export type BillKind = (typeof BILL_KINDS)[number];

export const BILL_RULES = {
  /** A bill can be paid this long before it's due. Longer, and last month's payment made late would count for this one. */
  paidBefore: 20,
  /** A renewal charges on its day, give or take a time zone or a trial's end. */
  renewedBefore: 10,
  /** And this long after, before next month's payment. */
  paidAfter: 14,
  /** A notice may leave out tax or a card fee: a charge at the same merchant up to this much higher still pays it. */
  addedOnTop: 0.12,
  /** A series or an earlier charge is the same thing only if its price is within this many times the new one. */
  comparable: 2,
} as const;

export interface BillInput {
  /** Change this one; leave out to add one, or to change the one with the same payee, kind, due date and account. */
  id?: string;
  kind?: BillKind;
  payee?: string;
  due_on?: string;
  /** What will be charged. Null when the notice doesn't say. */
  amount_cents?: number | null;
  /** What the notice itself says it cost before. */
  last_amount_cents?: number | null;
  /** Whether it's paid by itself. Null when that isn't known. */
  autopay?: boolean | null;
  /** Last digits of the customer's account with the payee, to tell two apart. */
  account_mask?: string | null;
}

export type BillResult = EditResult & { bill_id: string };

const FIELDS = ["id", "kind", "payee", "due_on", "amount_cents", "last_amount_cents", "autopay", "account_mask"];
const COLUMNS = ["kind", "payee", "merchant_key", "account_mask", "due_on", "amount_cents", "last_amount_cents", "autopay", "created_at", "updated_at"];

const amount = (v: unknown, what: string) => (v === null ? null : whole(v, what, 1));
function yesNo(v: unknown): 0 | 1 | null {
  if (v === null) return null;
  if (v === true || v === "true") return 1;
  if (v === false || v === "false") return 0;
  throw new InvalidInput("autopay must be true, false or null");
}
function mask(v: unknown): string {
  if (v === null || v === "") return "";
  const text = String(v).trim();
  if (!/^[A-Za-z0-9]{2,6}$/.test(text)) throw new InvalidInput("account_mask must be the last few digits of the account, 2 to 6");
  return text;
}

/** Save a bill or a renewal notice, or change the one it repeats. A field left out stays as it was. Undoable. */
export async function saveBill(deps: Deps, input: BillInput, options: { actor?: Actor; tool?: string } = {}): Promise<BillResult> {
  const { db } = deps;
  const given = fields(input, "A bill", FIELDS);
  const next: Row = {};
  if (given.kind !== undefined) {
    if (!BILL_KINDS.includes(given.kind as BillKind)) throw new InvalidInput(`kind must be one of ${BILL_KINDS.join(", ")}`);
    next.kind = given.kind as BillKind;
  }
  if (given.payee !== undefined) {
    next.payee = line(given.payee, "payee", 80);
    next.merchant_key = normalizeMerchant(null, next.payee).key;
  }
  if (given.due_on !== undefined) next.due_on = day(given.due_on, "due_on");
  if (given.amount_cents !== undefined) next.amount_cents = amount(given.amount_cents, "amount_cents");
  if (given.last_amount_cents !== undefined) next.last_amount_cents = amount(given.last_amount_cents, "last_amount_cents");
  if (given.autopay !== undefined) next.autopay = yesNo(given.autopay);
  if (given.account_mask !== undefined) next.account_mask = mask(given.account_mask);

  let old: Row | undefined;
  if (given.id !== undefined) {
    old = await first<Row>(db, "SELECT * FROM bills WHERE id = ?", [line(given.id, "id", 100)]);
    if (!old) throw new NotFound("No bill with that id");
  } else {
    for (const k of ["kind", "payee", "due_on"]) if (next[k] === undefined) throw new InvalidInput(`${k} is required`);
    old = await first<Row>(db, "SELECT * FROM bills WHERE merchant_key = ? AND kind = ? AND due_on = ? AND account_mask = ?", [next.merchant_key!, next.kind!, next.due_on!, next.account_mask ?? ""]);
  }
  const now = deps.now().toISOString();
  const row: Row = { amount_cents: null, last_amount_cents: null, autopay: null, account_mask: "", created_at: now, ...old, ...next, updated_at: now };
  const id = (old?.id as string | undefined) ?? deps.newId();
  if (old && COLUMNS.every((c) => c === "updated_at" || (old[c] ?? null) === (row[c] ?? null))) row.updated_at = old.updated_at!;
  const clash = await first<{ id: string }>(db, "SELECT id FROM bills WHERE merchant_key = ? AND kind = ? AND due_on = ? AND account_mask = ? AND id <> ?", [row.merchant_key!, row.kind!, row.due_on!, row.account_mask!, id]);
  if (clash) throw new InvalidInput("Another bill from that payee is already due that day. Change that one, or tell them apart with account_mask.");
  return editRows(deps, options.actor ?? "user", options.tool ?? "save_bill", async (change) => {
    await change("bills", { id }, COLUMNS, row);
    return { bill_id: id };
  });
}

/** Take a bill or a notice off the list. Undoable. */
export async function removeBill(deps: Deps, id: string, options: { actor?: Actor; tool?: string } = {}): Promise<BillResult> {
  if (!(await first(deps.db, "SELECT 1 FROM bills WHERE id = ?", [id]))) throw new NotFound("No bill with that id");
  return editRows(deps, options.actor ?? "user", options.tool ?? "save_bill", async (change) => {
    await change("bills", { id }, COLUMNS, null);
    return { bill_id: id };
  });
}

// --- reading --------------------------------------------------------------------

export interface BillSeries {
  id: string;
  cadence: Cadence;
  status: string;
  next_expected_date: string;
  is_subscription: boolean;
}

export interface BillView {
  id: string;
  kind: BillKind;
  payee: string;
  account_mask: string | null;
  due_on: string;
  amount_cents: number | null;
  /** Null when nobody has said. */
  autopay: boolean | null;
  /**
   * What it cost before, a positive size, and where that comes from: the notice, the charge or bill
   * before it, or, for one that varies, the most in about a year (`most`). Null when nothing says.
   */
  last: { cents: number; on: string | null; from: "notice" | "last" | "most" } | null;
  /** How much more than last time, when that's worth a mention. */
  rise_cents: number | null;
  /** The charge that paid it, once one shows up. */
  paid: { transaction_id: string; date: string; amount_cents: number; account_name: string } | null;
  /** The recurring charge it belongs to. */
  series: BillSeries | null;
}

interface Charge {
  id: string;
  date: string;
  cents: number;
  merchant_key: string | null;
  account_name: string;
}
interface SeriesRow extends Omit<BillSeries, "is_subscription"> {
  is_subscription: number;
  merchant_key: string;
  cents: number;
}

const comparable = (a: number, b: number) => a <= b * BILL_RULES.comparable && b <= a * BILL_RULES.comparable;

type Stored = { id: string; kind: BillKind; payee: string; merchant_key: string; account_mask: string; due_on: string; amount_cents: number | null; last_amount_cents: number | null; autopay: number | null };

/** Every bill and notice with what it cost last time and the charge that paid it, soonest due first. */
export async function listBills(db: SqlDriver, opts: { from?: string } = {}): Promise<BillView[]> {
  const stored = await db.all<Stored>("SELECT id, kind, payee, merchant_key, account_mask, due_on, amount_cents, last_amount_cents, autopay FROM bills ORDER BY due_on, payee, id");
  if (!stored.length) return [];
  // Pending ones too: money already on its way out.
  const charges = await db.all<Charge>(
    `SELECT t.id, t.posted_date AS date, -t.amount_cents AS cents, COALESCE(m.normalized_key, UPPER(${LABEL_SQL})) AS merchant_key, a.name AS account_name
     FROM transactions t JOIN accounts a ON a.id = t.account_id LEFT JOIN merchants m ON m.id = t.merchant_id
     WHERE t.removed_at IS NULL AND t.parent_id IS NULL AND t.amount_cents < 0 AND t.posted_date BETWEEN ? AND ? ORDER BY t.posted_date, t.id`,
    [addDays(stored[0]!.due_on, -420), addDays(stored.at(-1)!.due_on, BILL_RULES.paidAfter)],
  );
  const series = await db.all<SeriesRow>(
    `SELECT s.id, s.cadence, s.status, s.next_expected_date, s.is_subscription, m.normalized_key AS merchant_key, -s.typical_amount_cents AS cents
     FROM recurring_series s JOIN merchants m ON m.id = s.merchant_id WHERE s.status <> 'ignored' ORDER BY s.status = 'active' DESC, s.id`,
  );
  const members = new Map<string, Set<string>>();
  for (const m of await db.all<{ series_id: string; transaction_id: string }>("SELECT series_id, transaction_id FROM recurring_members")) {
    members.set(m.series_id, (members.get(m.series_id) ?? new Set()).add(m.transaction_id));
  }

  // A charge pays one bill. The exact amount goes first, whoever asks; then a charge a little higher at the same merchant.
  const paid = new Map<string, Charge>();
  const used = new Set<string>();
  const near = (b: Stored, c: Charge) => {
    const before = b.kind === "renewal" || b.amount_cents === null ? BILL_RULES.renewedBefore : BILL_RULES.paidBefore;
    return !used.has(c.id) && c.date >= addDays(b.due_on, -before) && c.date <= addDays(b.due_on, BILL_RULES.paidAfter);
  };
  const passes: ((b: Stored, c: Charge) => boolean)[] = [
    (b, c) => c.cents === b.amount_cents && merchantLikeness(c.merchant_key, b.merchant_key) > 0,
    (b, c) => b.amount_cents !== null && c.cents > b.amount_cents && c.cents <= b.amount_cents * (1 + BILL_RULES.addedOnTop) && merchantLikeness(c.merchant_key, b.merchant_key) === 2,
    (b, c) => b.amount_cents === null && merchantLikeness(c.merchant_key, b.merchant_key) === 2,
  ];
  for (const fits of passes) {
    for (const b of stored) {
      if (paid.has(b.id)) continue;
      const found = charges.filter((x) => near(b, x) && fits(b, x));
      const c = found[0];
      // With no amount to go by, one of several charges would be a guess.
      if (!c || (b.amount_cents === null && found.length > 1)) continue;
      paid.set(b.id, c);
      used.add(c.id);
    }
  }

  const views = stored.map((b): BillView => {
    const mine = charges.filter((c) => merchantLikeness(c.merchant_key, b.merchant_key) === 2);
    const kin = series
      .filter((s) => merchantLikeness(s.merchant_key, b.merchant_key) === 2 && (b.amount_cents === null || comparable(s.cents, b.amount_cents)))
      .sort((x, y) => (b.amount_cents === null ? 0 : Math.abs(x.cents - b.amount_cents) - Math.abs(y.cents - b.amount_cents)));
    // With no amount to go by, two series at one merchant can't be told apart.
    const s = b.amount_cents === null && kin.length > 1 ? undefined : kin[0];
    const last = lastTime(b, { mine, own: s ? members.get(s.id) : undefined, paid: paid.get(b.id), stored });
    const now = b.amount_cents;
    const p = paid.get(b.id);
    return {
      id: b.id,
      kind: b.kind,
      payee: b.payee,
      account_mask: b.account_mask || null,
      due_on: b.due_on,
      amount_cents: now,
      autopay: b.autopay === null ? null : b.autopay === 1,
      last,
      rise_cents: now !== null && last && isRise(last.cents, now) ? now - last.cents : null,
      paid: p ? { transaction_id: p.id, date: p.date, amount_cents: -p.cents, account_name: p.account_name } : null,
      series: s ? { id: s.id, cadence: s.cadence, status: s.status, next_expected_date: s.next_expected_date, is_subscription: s.is_subscription === 1 } : null,
    };
  });
  return opts.from ? views.filter((b) => b.due_on >= opts.from!) : views;
}

/**
 * What a bill cost before. The notice's own word comes first, then the charges
 * of its series, then earlier bills from the same payee, then, for a renewal, one
 * charge about a year earlier. A bill whose amount varies (electricity) is
 * held against the most it came to in about a year, so an ordinary winter month isn't a price rise.
 */
function lastTime(b: Stored, x: { mine: Charge[]; own: Set<string> | undefined; paid: Charge | undefined; stored: Stored[] }): BillView["last"] {
  if (b.last_amount_cents !== null) return { cents: b.last_amount_cents, on: null, from: "notice" };
  const until = x.paid?.date ?? addDays(b.due_on, -(b.kind === "renewal" ? BILL_RULES.renewedBefore : BILL_RULES.paidBefore));
  let past: { cents: number; on: string }[] = x.mine.filter((c) => x.own?.has(c.id) && c.id !== x.paid?.id && c.date < until).map((c) => ({ cents: c.cents, on: c.date }));
  if (!past.length) {
    past = x.stored
      .filter((o) => o.id !== b.id && o.kind === b.kind && o.merchant_key === b.merchant_key && o.account_mask === b.account_mask && o.due_on < b.due_on && o.amount_cents !== null)
      .map((o) => ({ cents: o.amount_cents!, on: o.due_on }));
  }
  if (!past.length && b.kind === "renewal" && b.amount_cents !== null) {
    const year = x.mine.filter((c) => c.date >= addDays(b.due_on, -400) && c.date <= addDays(b.due_on, -330) && comparable(c.cents, b.amount_cents!));
    if (year.length === 1) past = [{ cents: year[0]!.cents, on: year[0]!.date }];
  }
  const last = past.at(-1);
  if (!last) return null;
  if (b.kind === "renewal" || past.at(-2)?.cents === last.cents) return { ...last, from: "last" };
  const recent = past.filter((p) => p.on >= addDays(b.due_on, -400));
  if (recent.length < 3) return null;
  return { ...recent.reduce((most, p) => (p.cents > most.cents ? p : most)), from: "most" };
}

/**
 * Expected charges, with the day and amount an unpaid bill or notice gives in
 * place of the ones guessed from last time. A bill is one charge: the nearest,
 * and of two as near the first.
 */
export function withBills(upcoming: UpcomingCharge[], bills: BillView[], today: string): UpcomingCharge[] {
  const off = (u: UpcomingCharge, b: BillView) => Math.abs(daysBetween(u.date, b.due_on));
  const billFor = new Map<UpcomingCharge, BillView>();
  for (const b of bills) {
    if (b.paid || b.due_on < today) continue;
    const u = upcoming.filter((x) => x.series_id === b.series?.id && off(x, b) <= BILL_RULES.renewedBefore).sort((x, y) => off(x, b) - off(y, b) || (x.date < y.date ? -1 : 1))[0];
    const other = u && billFor.get(u);
    if (u && (!other || off(u, b) < off(u, other))) billFor.set(u, b);
  }
  return upcoming
    .map((u) => {
      const b = billFor.get(u);
      return b ? { ...u, date: b.due_on, amount_cents: b.amount_cents === null ? u.amount_cents : -b.amount_cents, late: false } : u;
    })
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.label < b.label ? -1 : 1));
}

/**
 * What's coming in the next `within` days, bills counted in. The bills are
 * matched on a longer list first: one due near the end may belong to a charge
 * just past it, and must not take an earlier one instead.
 */
export function comingCharges(series: RecurringView[], bills: BillView[], today: string, within: number): UpcomingCharge[] {
  const end = addDays(today, within);
  return withBills(upcomingCharges(series, today, within + BILL_RULES.renewedBefore), bills, today).filter((u) => u.date <= end);
}

/** Bills and notices from two weeks ago on: what's due, and what was just paid. */
export const currentBills = (db: SqlDriver, today: string) => listBills(db, { from: addDays(today, -BILL_RULES.paidAfter) });
