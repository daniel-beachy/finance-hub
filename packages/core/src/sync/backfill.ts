import type { SqlDriver } from "../db/driver.ts";
import type { CoreDeps } from "../deps.ts";
import { HAND_WORK_SQL, moveHandWork } from "./handWork.ts";

/** A file's row and the bank's may differ by a few days: one shows the purchase date, the other the posting date. */
const MATCH_DAYS = 3;

/**
 * File imports for a Plaid-fed account are only accepted before
 * `file_backfill_before`, Plaid's first date. Plaid often sends about 30 days
 * at first and the older history in a later sync, so this runs after every
 * sync and moves the date earlier (never later). File rows that are then on
 * or after it are in the bank's own history too: see `dropDoubles`.
 */
export async function moveBackfillBoundary(deps: CoreDeps, connectionId: string, nowIso: string): Promise<void> {
  const { db } = deps;
  const accounts = await db.all<{ id: string; boundary: string | null; first_date: string | null }>(
    `SELECT a.id, a.file_backfill_before AS boundary, (
       SELECT MIN(d) FROM (
         SELECT MIN(posted_date) AS d FROM transactions t
         WHERE t.account_id = a.id AND t.source = 'plaid' AND t.removed_at IS NULL
         UNION ALL
         SELECT MIN(date) FROM investment_transactions i
         WHERE i.account_id = a.id AND i.source = 'plaid' AND i.removed_at IS NULL)) AS first_date
     FROM accounts a WHERE a.connection_id = ? AND a.feed = 'plaid'`,
    [connectionId],
  );
  for (const a of accounts) {
    const boundary = a.boundary && (!a.first_date || a.boundary <= a.first_date) ? a.boundary : a.first_date;
    if (!boundary) continue;
    if (boundary !== a.boundary) await db.run("UPDATE accounts SET file_backfill_before = ? WHERE id = ?", [boundary, a.id]);
    await dropDoubles(db, a.id, boundary, a.boundary, nowIso);
  }
}

/**
 * Soft-delete the account's file rows on or after the boundary. A row with
 * hand work first hands it to the bank's row, when exactly one has the same
 * amount within a few days. When none or several do, the row stays and waits
 * in Review with the reason `overlap` (review.ts), so a person decides. Once
 * they have marked it reviewed it is left alone.
 */
async function dropDoubles(db: SqlDriver, accountId: string, boundary: string, previous: string | null, nowIso: string): Promise<void> {
  const rows = await db.all<{ id: string; excluded: number; worked: number; candidates: number; match_id: string | null; gap: number | null }>(
    `SELECT t.id, t.excluded, ${HAND_WORK_SQL} AS worked, COUNT(p.id) AS candidates, MIN(p.id) AS match_id,
       MIN(ABS(julianday(p.posted_date) - julianday(t.posted_date))) AS gap
     FROM transactions t
     LEFT JOIN transactions p ON p.account_id = t.account_id AND p.source = 'plaid' AND p.parent_id IS NULL AND p.removed_at IS NULL
       AND p.amount_cents = t.amount_cents AND ABS(julianday(p.posted_date) - julianday(t.posted_date)) <= ${MATCH_DAYS}
     WHERE t.account_id = ? AND t.source = 'file' AND t.removed_at IS NULL AND t.posted_date >= ?
       AND (t.reviewed_at IS NULL OR ? IS NULL OR t.posted_date < ?)
     GROUP BY t.id
     ORDER BY gap, t.posted_date, t.id`,
    [accountId, boundary, previous, previous],
  );
  const taken = new Set<string>();
  for (const row of rows) {
    if (row.worked) {
      if (row.candidates !== 1 || taken.has(row.match_id!)) {
        // Only an unreviewed row shows in Review. One that is left out of totals counts nothing twice.
        if (!row.excluded) await db.run("UPDATE transactions SET reviewed_at = NULL, updated_at = ? WHERE (id = ? OR parent_id = ?) AND reviewed_at IS NOT NULL", [nowIso, row.id, row.id]);
        continue;
      }
      taken.add(row.match_id!);
      await moveHandWork(db, row.id, row.match_id!, nowIso);
    }
    // A pay stub finds its deposit again among the bank's rows.
    await db.run("UPDATE paychecks SET transaction_id = NULL WHERE transaction_id = ?", [row.id]);
    await db.run("UPDATE transactions SET removed_at = ?, updated_at = ? WHERE id = ? OR parent_id = ?", [nowIso, nowIso, row.id, row.id]);
  }
  await db.run(
    "UPDATE investment_transactions SET removed_at = ? WHERE account_id = ? AND source = 'file' AND removed_at IS NULL AND date >= ?",
    [nowIso, accountId, boundary],
  );
}
