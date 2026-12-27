import { first, type SqlDriver } from "./db/driver.ts";
import { getSetting } from "./db/seed.ts";
import type { CoreDeps } from "./deps.ts";
import type { ParsedStockAwards, StockAward } from "./documents/stockAwards.ts";
import { addDays } from "./util/money.ts";
import type { GrantDetails } from "./wealth.ts";

/**
 * Stock awards from the employer's export, and what happens to vested shares
 * afterward.
 *
 * The export is the only place new awards and their vest schedules appear,
 * so it's read whenever it shows up in Downloads or the inbox. Each vest that
 * happened is kept with its price, income and taxes withheld (`equity_vests`).
 *
 * The routine: each lot that lands in a stock plan account (a vest, or an
 * ESPP purchase) is sold, the money goes into a fund, and the fund is moved
 * to a taxable account. `stockLots` follows each lot through those steps from
 * the account's own transactions, and the usual fund and destination are
 * read from past lots, so nothing is entered by hand.
 */

const ROUTINE_LOOKBACK_DAYS = 400;

/** "FY25 Annual SA" → "FY25 annual stock award"; "On-Hire" → "On-hire award". */
export function awardLabel(type: string): string {
  const t = type.trim();
  if (/^on[- ]?hire$/i.test(t)) return "On-hire award";
  const words = t
    .replace(/\bSA\b/g, "stock award")
    .replace(/\bRSU\b/g, "RSU")
    .split(/\s+/)
    .map((w, i) => (i > 0 && /^[A-Z][a-z]+$/.test(w) ? w.toLowerCase() : w))
    .join(" ");
  return /award|grant|rsu/i.test(words) ? words : `${words} award`;
}

/** Stock plan accounts: where vests and ESPP purchases land. */
async function stockPlanAccounts(db: SqlDriver): Promise<{ id: string; name: string; mask: string | null }[]> {
  return db.all(
    `SELECT id, name, mask FROM accounts
     WHERE closed_at IS NULL AND type = 'investment' AND LOWER(COALESCE(subtype, '')) IN ('stock plan', 'stock_plan', 'esop')`,
  );
}

/**
 * The award stock's ticker: the `stock_award_ticker` setting, else the stock
 * (not a fund) that most often lands in or leaves a stock plan account.
 */
export async function awardTicker(db: SqlDriver): Promise<string | null> {
  const set = await getSetting<string | null>(db, "stock_award_ticker", null);
  if (set) return set.toUpperCase();
  const row = await first<{ ticker: string }>(
    db,
    `SELECT s.ticker FROM investment_transactions i
     JOIN securities s ON s.id = i.security_id JOIN accounts a ON a.id = i.account_id
     WHERE i.removed_at IS NULL AND LOWER(COALESCE(a.subtype, '')) IN ('stock plan', 'stock_plan', 'esop') AND s.ticker IS NOT NULL
       AND LOWER(COALESCE(s.type, '')) IN ('equity', 'stock', 'common stock')
     GROUP BY s.ticker ORDER BY COUNT(*) DESC LIMIT 1`,
  );
  if (row) return row.ticker.toUpperCase();
  const grant = await first<{ ticker: string }>(db, "SELECT ticker FROM equity_grants WHERE ticker <> 'STOCK' GROUP BY ticker ORDER BY COUNT(*) DESC LIMIT 1");
  return grant?.ticker ?? null;
}

/**
 * Keep a stock award export: one grant per award (updated in place by award
 * number) and each vest that happened. An older export never overwrites what
 * a newer one said. Returns how many awards and vests were new.
 */
export async function saveStockAwards(
  deps: Pick<CoreDeps, "db" | "now" | "newId">,
  documentId: string,
  person: string,
  s: ParsedStockAwards,
): Promise<{ awards_added: number; vests_added: number }> {
  const { db } = deps;
  const now = deps.now().toISOString();
  const ticker = (await awardTicker(db)) ?? "STOCK";
  let awardsAdded = 0;
  let vestsAdded = 0;
  const grantIds = new Map<string, string>();
  for (const a of s.awards) {
    const existing =
      (await first<{ id: string; details: string; source: string | null }>(db, "SELECT id, details, source FROM equity_grants WHERE owner_id = ? AND award_id = ?", [person, a.award_id])) ??
      // A grant entered by hand before the export arrived: same date, no award number yet.
      (await first<{ id: string; details: string; source: string | null }>(
        db,
        "SELECT id, details, source FROM equity_grants WHERE owner_id = ? AND award_id IS NULL AND kind = 'rsu' AND grant_date = ?",
        [person, a.award_date],
      ));
    const prior = existing ? (JSON.parse(existing.details) as GrantDetails) : null;
    const id = existing?.id ?? deps.newId();
    grantIds.set(a.award_id, id);
    if (prior?.as_of && s.as_of && prior.as_of > s.as_of) continue;
    const details: GrantDetails = {
      vests: a.schedule.map((v) => ({ date: v.date, shares: v.shares })),
      ...(prior?.price_cents ? { price_cents: prior.price_cents } : {}),
      ...(prior?.note ? { note: prior.note } : {}),
      ...grantFacts(a),
      as_of: s.as_of ?? undefined,
      document_id: documentId,
    };
    if (existing) {
      await db.run(
        `UPDATE equity_grants SET award_id = ?, ticker = CASE WHEN ticker = 'STOCK' THEN ? ELSE ticker END, label = COALESCE(label, ?),
           details = ?, source = COALESCE(source, 'document'), updated_at = ? WHERE id = ?`,
        [a.award_id, ticker, awardLabel(a.award_type), JSON.stringify(details), now, id],
      );
    } else {
      await db.run(
        `INSERT INTO equity_grants (id, owner_id, kind, ticker, grant_date, label, details, created_at, updated_at, award_id, source)
         VALUES (?, ?, 'rsu', ?, ?, ?, ?, ?, ?, ?, 'document')`,
        [id, person, ticker, a.award_date, awardLabel(a.award_type), JSON.stringify(details), now, now, a.award_id],
      );
      awardsAdded++;
    }
  }
  for (const v of s.vests) {
    const grant = grantIds.get(v.award_id);
    if (!grant) continue;
    const res = await db.run(
      `INSERT INTO equity_vests (id, grant_id, date, shares, fmv_cents, income_cents, federal_tax_cents, medicare_tax_cents, ss_tax_cents,
         state_tax_cents, other_tax_cents, total_tax_cents, shares_withheld, net_shares, broker, document_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(grant_id, date) DO NOTHING`,
      [deps.newId(), grant, v.date, v.shares, v.fmv_cents, v.income_cents, v.federal_tax_cents, v.medicare_tax_cents, v.ss_tax_cents,
        v.state_tax_cents, v.other_tax_cents, v.total_tax_cents, v.shares_withheld, v.net_shares, v.broker, documentId, now],
    );
    vestsAdded += res.changes ?? 0;
  }
  return { awards_added: awardsAdded, vests_added: vestsAdded };
}

function grantFacts(a: StockAward): Partial<GrantDetails> {
  return {
    award_type: a.award_type,
    awarded_shares: a.awarded_shares,
    ...(a.award_price_cents ? { award_price_cents: a.award_price_cents } : {}),
    ...(a.expiration_date ? { expiration_date: a.expiration_date } : {}),
  };
}

// ---------------------------------------------------------------------------
// The routine after a vest

export type LotStage = "waiting" | "to_sell" | "to_move" | "done";
const STAGE_ORDER: LotStage[] = ["waiting", "to_sell", "to_move", "done"];

export interface StockLot {
  /** The day the shares vested or were bought. */
  date: string;
  source: "vest" | "espp";
  account_id: string | null;
  account_name: string | null;
  shares: number;
  /** Shares times the price that day. */
  value_cents: number | null;
  /** Taxes withheld and income, when the export has the vest. */
  income_cents: number | null;
  tax_withheld_cents: number | null;
  labels: string[];
  stage: LotStage;
  arrived_on: string | null;
  sold_on: string | null;
  sold_cents: number | null;
  /** Fund bought with the proceeds, if any. */
  reinvested_in: string | null;
  moved_on: string | null;
  /** Where the money went: an account name, or "bank" for a withdrawal. */
  moved_to: string | null;
}

export interface StockRoutine {
  ticker: string | null;
  /** The fund past proceeds went into, and the account they were moved to. */
  usual_fund: string | null;
  usual_destination: string | null;
  lots: StockLot[];
  /** Lots not yet sold and moved. */
  open: StockLot[];
  steps: string;
}

interface TxRow {
  account_id: string;
  date: string;
  type: string;
  subtype: string | null;
  ticker: string | null;
  sec_type: string | null;
  quantity: number;
  price: number | null;
  amount_cents: number;
  description: string | null;
}

const EPS = 0.002;
const REINVESTED = /reinvest|dividend|\bdrip\b/i;

/** Every lot that landed in a stock plan account in the last year or so, and how far along the routine it is. */
export async function stockRoutine(db: SqlDriver, today: string): Promise<StockRoutine> {
  const ticker = await awardTicker(db);
  const plans = await stockPlanAccounts(db);
  const accountName = new Map((await db.all<{ id: string; name: string; mask: string | null }>("SELECT id, name, mask FROM accounts")).map((a) => [a.id, a]));
  const since = addDays(today, -ROUTINE_LOOKBACK_DAYS);
  const tx = plans.length
    ? await db.all<TxRow>(
        `SELECT i.account_id, i.date, i.type, i.subtype, UPPER(s.ticker) AS ticker, LOWER(COALESCE(s.type, '')) AS sec_type, i.quantity, i.price, i.amount_cents, i.description
         FROM investment_transactions i LEFT JOIN securities s ON s.id = i.security_id
         WHERE i.account_id IN (${plans.map(() => "?").join(",")}) AND i.removed_at IS NULL AND i.date >= ? ORDER BY i.date, i.id`,
        [...plans.map((p) => p.id), since],
      )
    : [];
  const isStock = (t: TxRow) => ticker !== null && t.ticker === ticker;
  const lots: StockLot[] = [];

  // Vests the export knows, to name lots and to see ones that haven't arrived.
  const vests = await db.all<{ date: string; shares: number; net_shares: number; fmv_cents: number; income_cents: number; total_tax_cents: number; label: string | null }>(
    `SELECT v.date, v.shares, v.net_shares, v.fmv_cents, v.income_cents, v.total_tax_cents, g.label FROM equity_vests v
     JOIN equity_grants g ON g.id = v.grant_id WHERE v.date >= ? ORDER BY v.date`,
    [since],
  );
  const vestDays = new Map<string, typeof vests>();
  for (const v of vests) vestDays.set(v.date, [...(vestDays.get(v.date) ?? []), v]);

  for (const p of plans) {
    const own = tx.filter((t) => t.account_id === p.id);
    for (const t of own) {
      if (!isStock(t) || !(t.quantity > 0)) continue;
      // A dividend put back into the stock is a buy too, but not an ESPP purchase.
      if (REINVESTED.test(`${t.subtype ?? ""} ${t.description ?? ""}`)) continue;
      const espp = t.type === "buy";
      const vestTransfer = t.type === "transfer" || /deposit/i.test(t.description ?? "");
      if (!espp && !vestTransfer) continue;
      const near = [...vestDays.entries()].filter(([d]) => d >= addDays(t.date, -5) && d <= t.date).flatMap(([, v]) => v);
      const match = espp ? [] : matchVests(near, t.quantity);
      const price = t.price && t.price > 0 ? t.price : match[0] ? match[0].fmv_cents / 100 : null;
      lots.push(
        follow(own, t, {
          date: match[0]?.date ?? (espp ? t.date : t.date),
          source: espp ? "espp" : "vest",
          account_id: p.id,
          account_name: p.name,
          shares: t.quantity,
          value_cents: price ? Math.round(t.quantity * price * 100) : Math.abs(t.amount_cents) || null,
          income_cents: match.length ? match.reduce((n, v) => n + v.income_cents, 0) : null,
          tax_withheld_cents: match.length ? match.reduce((n, v) => n + v.total_tax_cents, 0) : null,
          labels: espp ? ["ESPP purchase"] : match.map((v) => v.label ?? "Stock award"),
        }, accountName),
      );
      for (const v of match) {
        const left = (vestDays.get(v.date) ?? []).filter((x) => x !== v);
        if (left.length) vestDays.set(v.date, left);
        else vestDays.delete(v.date);
      }
    }
  }
  // Vests the export says happened that haven't shown up in an account yet: expected where the last vest landed.
  const home = lots.find((l) => l.source === "vest" && l.account_id) ?? lots.find((l) => l.account_id);
  const expected = plans.find((p) => p.id === home?.account_id) ?? plans[0];
  for (const [date, vs] of vestDays) {
    if (date < addDays(today, -30)) continue;
    const net = vs.reduce((n, v) => n + v.net_shares, 0);
    lots.push({
      date,
      source: "vest",
      account_id: expected?.id ?? null,
      account_name: expected?.name ?? null,
      shares: Math.round(net * 10_000) / 10_000,
      value_cents: Math.round(vs.reduce((n, v) => n + v.net_shares * v.fmv_cents, 0)),
      income_cents: vs.reduce((n, v) => n + v.income_cents, 0),
      tax_withheld_cents: vs.reduce((n, v) => n + v.total_tax_cents, 0),
      labels: vs.map((v) => v.label ?? "Stock award"),
      stage: "waiting",
      arrived_on: null,
      sold_on: null,
      sold_cents: null,
      reinvested_in: null,
      moved_on: null,
      moved_to: null,
    });
  }
  lots.sort((a, b) => b.date.localeCompare(a.date));

  const finished = lots.filter((l) => l.stage === "done");
  const usual = (pick: (l: StockLot) => string | null) => {
    const counts = new Map<string, number>();
    for (const l of finished) {
      const v = pick(l);
      if (v) counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  };
  const fund = usual((l) => l.reinvested_in);
  const dest = usual((l) => (l.moved_to && l.moved_to !== "bank" ? l.moved_to : null));
  const steps = `sell${ticker ? ` the ${ticker}` : ""}${fund ? `, buy ${fund}` : ""}${dest ? `, then move it to ${dest}` : ", then move the money out"}`;
  return { ticker, usual_fund: fund, usual_destination: dest, lots, open: lots.filter((l) => l.stage !== "done"), steps };
}

/**
 * The vests one deposit holds. Awards vesting the same day can arrive as one
 * deposit or one each: take a single vest whose shares kept equal the deposit,
 * else every vest nearby.
 */
function matchVests<V extends { net_shares: number }>(near: V[], quantity: number): V[] {
  const one = near.find((v) => Math.abs(v.net_shares - quantity) < EPS);
  return one ? [one] : near;
}

/** Follow one lot: sold (first in, first out from its arrival), then the money reinvested and moved out. */
function follow(
  own: TxRow[],
  arrival: TxRow,
  base: Omit<StockLot, "stage" | "arrived_on" | "sold_on" | "sold_cents" | "reinvested_in" | "moved_on" | "moved_to">,
  accounts: Map<string, { name: string; mask: string | null }>,
): StockLot {
  const lot: StockLot = { ...base, stage: "to_sell", arrived_on: arrival.date, sold_on: null, sold_cents: null, reinvested_in: null, moved_on: null, moved_to: null };
  const pos = own.indexOf(arrival);
  const isLot = (t: TxRow) => t.ticker === arrival.ticker && t.quantity > 0 && (t.type === "buy" || t.type === "transfer");
  const isSale = (t: TxRow) => t.ticker === arrival.ticker && t.type === "sell";
  // Shares already in the account when this lot arrived are sold first.
  const before = own.slice(0, pos);
  const ahead = Math.max(0, before.filter(isLot).reduce((n, t) => n + t.quantity, 0) + before.filter(isSale).reduce((n, t) => n + t.quantity, 0));
  let sold = 0;
  let proceeds = 0;
  for (const t of own.slice(pos + 1).filter(isSale)) {
    const q = -t.quantity;
    const overlap = Math.max(0, Math.min(sold + q, ahead + lot.shares) - Math.max(sold, ahead));
    if (overlap > 0) proceeds += Math.round((t.amount_cents * overlap) / q);
    sold += q;
    if (sold >= ahead + lot.shares - EPS) {
      lot.sold_on = t.date;
      break;
    }
  }
  if (!lot.sold_on) return lot;
  lot.stage = "to_move";
  lot.sold_cents = proceeds || null;
  // Where the money went: looked for between the sale and the next lot's arrival.
  const nextLot = own.slice(pos + 1).find((t) => isLot(t) && t.date > lot.sold_on!);
  const later = own.slice(pos + 1).filter((t) => t.date >= lot.sold_on! && (!nextLot || t.date < nextLot.date));
  const bought = later.find((t) => t.type === "buy" && t.ticker && t.ticker !== arrival.ticker && t.sec_type !== "cash" && !/core account|money market/i.test(t.description ?? ""));
  if (bought) lot.reinvested_in = bought.ticker;
  // A move of the fund to another account, else a withdrawal to a bank.
  const moves = later.filter((t) => (t.type === "transfer" && t.quantity < 0 && t.ticker !== arrival.ticker) || (t.type === "cash" && t.subtype === "withdrawal"));
  const out = moves.find((t) => t.date === moves[0]?.date && t.type === "transfer") ?? moves[0];
  if (out) {
    lot.stage = "done";
    lot.moved_on = out.date;
    if (out.type === "cash") lot.moved_to = "bank";
    else {
      const to = (out.description ?? "").match(/TRANSFERRED TO\s+\S*?\s*([A-Z]?\d{2,3}-?\d{3,})/i)?.[1]?.replace(/\D/g, "");
      const dest = to ? [...accounts.values()].find((a) => a.mask && to.endsWith(a.mask)) : undefined;
      lot.moved_to = dest?.name ?? "another account";
    }
  }
  return lot;
}

const usd = (cents: number) => `$${Math.round(cents / 100).toLocaleString("en-US")}`;
const short = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** One alert per open lot from the last 45 days, worded for the step it's on. */
export async function equityAlerts(db: SqlDriver, today: string): Promise<{ key: string; message: string; data: Record<string, unknown> }[]> {
  const r = await stockRoutine(db, today);
  // Awards vesting the same day are one event, even when they arrive as a deposit each.
  const days = new Map<string, StockLot[]>();
  for (const l of r.open) {
    if (l.date < addDays(today, -45)) continue;
    const key = `equity:${l.source}:${l.date}`;
    days.set(key, [...(days.get(key) ?? []), l]);
  }
  const out: { key: string; message: string; data: Record<string, unknown> }[] = [];
  for (const [key, lots] of days) {
    // The group is as far along as its least finished lot.
    const l = lots.reduce((a, b) => (STAGE_ORDER.indexOf(b.stage) < STAGE_ORDER.indexOf(a.stage) ? b : a));
    const shares = Math.round(lots.reduce((n, x) => n + x.shares, 0) * 10_000) / 10_000;
    const value = lots.every((x) => x.value_cents !== null) ? lots.reduce((n, x) => n + x.value_cents!, 0) : null;
    const what = `${l.source === "espp" ? "ESPP purchase" : "Vest"} on ${short(l.date)}: ${shares.toLocaleString("en-US", { maximumFractionDigits: 3 })} ${r.ticker ?? ""} shares${value ? ` (about ${usd(value)})` : ""}`.replace("  ", " ");
    const where = l.account_name ?? "the stock plan account";
    const message =
      l.stage === "waiting"
        ? `${what} should land in ${where} in a day or two. Your usual routine: ${r.steps}.`
        : l.stage === "to_sell"
          ? `${what} are in ${where}. Your usual routine: ${r.steps}.`
          : `${what} were sold on ${short(l.sold_on!)}${l.reinvested_in ? ` and put into ${l.reinvested_in}` : ""}. Left: move it${r.usual_destination ? ` to ${r.usual_destination}` : " out"}.`;
    out.push({ key, message, data: { stage: l.stage, date: l.date, shares, value_cents: value, account_id: l.account_id } });
  }
  return out;
}
