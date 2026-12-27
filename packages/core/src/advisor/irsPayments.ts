import type { SqlDriver } from "../db/driver.ts";

/** Payments to the IRS as banks name them. A refund is money in, so it isn't one. */
export async function irsPayments(db: SqlDriver, from: string, to: string): Promise<{ date: string; cents: number }[]> {
  const rows = await db.all<{ date: string; cents: number; text: string }>(
    `SELECT t.posted_date AS date, -t.amount_cents AS cents, UPPER(t.description_raw || ' ' || COALESCE(t.merchant_raw, '')) AS text
     FROM transactions t WHERE t.removed_at IS NULL AND t.parent_id IS NULL AND t.excluded = 0 AND t.amount_cents < 0 AND t.posted_date BETWEEN ? AND ?
     ORDER BY t.posted_date`,
    [from, to],
  );
  return rows.filter((r) => /\bIRS\b|INTERNAL REVENUE|USATAXPYMT/.test(r.text)).map(({ date, cents }) => ({ date, cents }));
}

/**
 * Whether a payment was made around the June, September or January date. One in
 * April may only settle the return, so it doesn't show that a household pays
 * estimates.
 */
export const looksEstimated = (date: string) => {
  const day = date.slice(5);
  return (day >= "05-25" && day <= "06-20") || (day >= "08-25" && day <= "09-20") || day >= "12-15" || day <= "01-20";
};

/**
 * Estimated tax paid for a year from linked accounts: the June, September and
 * January payments, and one in April when it's close to the size of those. An
 * April payment of another size is taken as settling the year before.
 */
export async function estimatesPaid(db: SqlDriver, year: number, today: string): Promise<number> {
  const to = `${year + 1}-01-20`;
  const paid = await irsPayments(db, `${year}-01-21`, to < today ? to : today);
  const sure = paid.filter((p) => looksEstimated(p.date));
  const alike = (cents: number) => sure.some((s) => Math.abs(s.cents - cents) <= s.cents * 0.1);
  const april = paid.filter((p) => p.date.slice(5) >= "03-25" && p.date.slice(5) <= "04-20" && alike(p.cents));
  return [...sure, ...april].reduce((n, p) => n + p.cents, 0);
}
