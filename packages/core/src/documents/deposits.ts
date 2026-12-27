import { first, type SqlDriver } from "../db/driver.ts";

/**
 * Link each paycheck to the deposit its net pay became: same last four on a
 * bank account, the exact amount, within a few days of the pay date. Only
 * posted deposits count, since a pending row is replaced when it posts. A
 * link to a row that's gone is looked up again and kept if nothing fits.
 */
export async function linkPaycheckDeposits(deps: { db: SqlDriver }): Promise<number> {
  const { db } = deps;
  const open = await db.all<{ id: string; pay_date: string; net_cents: number; deposit_mask: string | null }>(
    `SELECT p.id, p.pay_date, p.net_cents, p.deposit_mask FROM paychecks p LEFT JOIN transactions t ON t.id = p.transaction_id
     WHERE (p.transaction_id IS NULL OR t.removed_at IS NOT NULL) AND p.net_cents > 0`,
  );
  let linked = 0;
  for (const p of open) {
    const tx = await first<{ id: string }>(
      db,
      `SELECT t.id FROM transactions t JOIN accounts a ON a.id = t.account_id
       WHERE t.removed_at IS NULL AND t.pending = 0 AND a.type = 'depository' AND t.amount_cents = ?
         AND t.posted_date BETWEEN date(?, '-3 days') AND date(?, '+5 days')
         AND (? IS NULL OR a.mask = ?)
         AND t.id NOT IN (SELECT transaction_id FROM paychecks WHERE transaction_id IS NOT NULL)
       ORDER BY abs(julianday(t.posted_date) - julianday(?)) LIMIT 1`,
      [p.net_cents, p.pay_date, p.pay_date, p.deposit_mask, p.deposit_mask, p.pay_date],
    );
    if (!tx) continue;
    await db.run("UPDATE paychecks SET transaction_id = ? WHERE id = ?", [tx.id, p.id]);
    linked++;
  }
  return linked;
}
