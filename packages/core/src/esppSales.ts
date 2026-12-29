import type { SqlDriver } from "./db/driver.ts";
import { type EsppDisposition, type EsppResult, esppDisposition } from "./tax/espp.ts";
import { addDays, shortDay } from "./util/money.ts";
import { type GrantDetails, LATEST_POSITIONS, parseGrantDetails, type Vest } from "./wealth.ts";

/**
 * Sales of shares bought through an employee stock purchase plan, built from
 * the ESPP grants (one per offering, each purchase a vest with its prices) and
 * the sales in the account the shares landed in. The tax on each is worked out
 * in `tax/espp.ts`.
 *
 * Shares are sold first in, first out (IRS Publication 550, "Identification":
 * the ones acquired first, unless the seller names others).
 */

export interface EsppSale {
  grant_id: string;
  label: string;
  ticker: string;
  account_id: string;
  account_name: string;
  sale: EsppDisposition;
  result: EsppResult;
}

export interface EsppSales {
  sales: EsppSale[];
  /** ESPP shares that were sold or moved but can't be worked out, each with the reason. */
  incomplete: { date: string; text: string }[];
}

interface Move {
  account_id: string;
  account_name: string;
  ticker: string;
  date: string;
  type: string;
  quantity: number;
  price: number | null;
  amount_cents: number;
  text: string;
}
interface Purchase {
  grant: { id: string; label: string; ticker: string; grant_date: string };
  details: GrantDetails;
  vest: Vest;
}
interface Lot {
  left: number;
  /** The purchase it came from; null for any other shares. */
  purchase: Purchase | null;
  /** Price a share in the account's own record of the purchase. */
  paid: number | null;
}

const EPS = 0.002;
/** Days a purchase can take to show in the account. */
const ARRIVAL_DAYS = 10;
const REINVESTED = /reinvest|dividend|\bdrip\b/i;

/** ESPP sales in a year. Every earlier purchase and sale is followed too, to know which shares were left. */
export async function esppSales(db: SqlDriver, year: number): Promise<EsppSales> {
  const out: EsppSales = { sales: [], incomplete: [] };
  const on = (date: string) => shortDay(date, `${year}-12-31`);
  const grants = await db.all<{ id: string; label: string | null; ticker: string; grant_date: string; details: string }>(
    "SELECT id, label, UPPER(ticker) AS ticker, grant_date, details FROM equity_grants WHERE kind = 'espp' ORDER BY grant_date, id",
  );
  if (!grants.length) return out;
  const purchases: Purchase[] = grants.flatMap((g) => {
    const details = parseGrantDetails(g.details);
    const grant = { id: g.id, label: g.label ?? `ESPP offering of ${g.grant_date}`, ticker: g.ticker, grant_date: g.grant_date };
    return details.vests.map((vest) => ({ grant, details, vest }));
  });
  const tickers = [...new Set(grants.map((g) => g.ticker))];
  const marks = tickers.map(() => "?").join(", ");
  // Retirement accounts never hold ESPP shares, and selling there isn't taxed. Moves after the year count too, in what the account held before the records.
  const moves = await db.all<Move>(
    `SELECT i.account_id, a.name AS account_name, UPPER(s.ticker) AS ticker, i.date, i.type, i.quantity, i.price, i.amount_cents,
       COALESCE(i.subtype, '') || ' ' || COALESCE(i.description, '') AS text
     FROM investment_transactions i JOIN securities s ON s.id = i.security_id JOIN accounts a ON a.id = i.account_id
     WHERE i.removed_at IS NULL AND i.type IN ('buy', 'sell', 'transfer') AND i.quantity <> 0 AND UPPER(s.ticker) IN (${marks})
       AND a.tax_treatment NOT IN ('traditional', 'roth', 'hsa')
     ORDER BY i.date, i.quantity < 0, i.id`,
    tickers,
  );
  const held = await db.all<{ account_id: string; ticker: string; as_of: string; quantity: number }>(
    `SELECT h.account_id, UPPER(s.ticker) AS ticker, h.as_of, SUM(h.quantity) AS quantity FROM holdings h JOIN accounts a ON a.id = h.account_id JOIN securities s ON s.id = h.security_id
     WHERE h.as_of = ${LATEST_POSITIONS} AND UPPER(s.ticker) IN (${marks}) GROUP BY h.account_id, UPPER(s.ticker), h.as_of`,
    tickers,
  );

  const free = new Set(purchases);
  const groups = new Map<string, Move[]>();
  for (const m of moves) groups.set(`${m.account_id}|${m.ticker}`, [...(groups.get(`${m.account_id}|${m.ticker}`) ?? []), m]);
  for (const own of groups.values()) {
    const { account_id, account_name, ticker } = own[0]!;
    const lots: Lot[] = [];
    // Shares from before the history starts are the oldest, so they're sold first.
    const early = heldBefore(own, held.find((h) => h.account_id === account_id && h.ticker === ticker));
    if (early > EPS) lots.push({ left: early, purchase: null, paid: null });
    for (const m of own) {
      if (m.date > `${year}-12-31`) break;
      if (m.quantity > 0 && m.type !== "sell") {
        const purchase = REINVESTED.test(m.text) ? undefined : [...free].find((p) => p.grant.ticker === ticker && landed(p.vest, m));
        if (purchase) free.delete(purchase);
        lots.push({ left: m.quantity, purchase: purchase ?? null, paid: Math.abs(m.amount_cents) / m.quantity || (m.price ?? 0) * 100 || null });
        continue;
      }
      let need = Math.abs(m.quantity);
      const price = (Math.abs(m.amount_cents) || (m.price ?? 0) * 100 * need) / need;
      while (need > EPS && lots.length) {
        const lot = lots[0]!;
        const shares = Math.min(need, lot.left);
        need -= shares;
        lot.left -= shares;
        if (lot.left <= EPS) lots.shift();
        if (!lot.purchase || !m.date.startsWith(String(year))) continue;
        const { grant, vest } = lot.purchase;
        const what = `${round(shares)} ${ticker} from the purchase on ${on(vest.date)}`;
        if (m.type !== "sell") {
          out.incomplete.push({ date: m.date, text: `${what} left ${account_name} on ${on(m.date)}; a sale after that isn't followed.` });
          continue;
        }
        const sale = disposition(lot, shares, m.date, price);
        if (typeof sale === "string") out.incomplete.push({ date: m.date, text: `${what}, sold on ${on(m.date)}, needs ${sale} (Form 3922).` });
        else out.sales.push({ grant_id: grant.id, label: grant.label, ticker, account_id, account_name, sale, result: esppDisposition(sale) });
      }
    }
  }
  out.sales.sort((a, b) => a.sale.saleDate.localeCompare(b.sale.saleDate));
  return out;
}

const round = (shares: number) => Math.round(shares * 1000) / 1000;
const landed = (v: Vest, m: Move) => m.date >= v.date && m.date <= addDays(v.date, ARRIVAL_DAYS) && (v.shares === undefined || Math.abs(v.shares - m.quantity) < EPS);

/** Shares held before the first record: what today's position, or the sales, can't be explained without. */
function heldBefore(own: Move[], position: { as_of: string; quantity: number } | undefined): number {
  const signed = (m: Move) => (m.type === "sell" ? -Math.abs(m.quantity) : m.quantity);
  let run = 0;
  let low = 0;
  for (const m of own) {
    run += signed(m);
    low = Math.min(low, run);
  }
  if (!position) return -low;
  const known = own.filter((m) => m.date <= position.as_of).reduce((n, m) => n + signed(m), 0);
  return Math.max(-low, position.quantity - known);
}

/** The sale of part of a lot, or the names of the prices still missing. */
function disposition(lot: Lot, shares: number, saleDate: string, salePriceCents: number): EsppDisposition | string {
  const { grant, details, vest } = lot.purchase!;
  // Some accounts record the purchase at the market price: only a lower one is what was paid.
  const paid = vest.paid_cents ?? (lot.paid !== null && vest.fmv_cents !== undefined && lot.paid < vest.fmv_cents ? lot.paid : undefined);
  const missing = [
    ...(details.offering_fmv_cents === undefined ? ["the market price when the offering began"] : []),
    ...(details.discount_rate === undefined ? ["the plan's discount"] : []),
    ...(vest.fmv_cents === undefined ? ["the market price on the purchase day"] : []),
    ...(paid === undefined && vest.fmv_cents !== undefined ? ["the price paid"] : []),
  ];
  if (missing.length) return missing.length > 1 ? `${missing.slice(0, -1).join(", ")} and ${missing.at(-1)}` : missing[0]!;
  return {
    label: grant.label,
    shares,
    offeringDate: grant.grant_date,
    purchaseDate: vest.date,
    saleDate,
    fmvAtOfferingCents: details.offering_fmv_cents!,
    fmvAtPurchaseCents: vest.fmv_cents!,
    purchasePriceCents: paid!,
    salePriceCents,
    discountRate: details.discount_rate!,
  };
}
