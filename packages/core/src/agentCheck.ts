import type { SqlDriver } from "./db/driver.ts";
import type { CoreDeps } from "./deps.ts";
import { InvalidInput } from "./errors.ts";
import { UNCHECKED_SQL } from "./queries.ts";

/** Every posted transaction gets read by Claude, however it was filed (docs/PLAN.md section 12, 2026-12-25). */

export interface CategoryCheck {
  /** The category Claude saw and agrees with. */
  category_id: string;
  ids: string[];
}

export interface CheckResult {
  checked: number;
  /** Left alone: gone, or filed under something else since Claude looked. */
  skipped: { id: string; reason: string }[];
  /** Still waiting to be checked. */
  remaining: number;
}

export async function uncheckedCount(db: SqlDriver): Promise<number> {
  return (await db.all<{ n: number }>(`SELECT COUNT(*) AS n FROM transactions t WHERE ${UNCHECKED_SQL}`))[0]?.n ?? 0;
}

/** How else this merchant's charges are filed, so an odd one out shows. */
export async function merchantCategories(db: SqlDriver, keys: string[]): Promise<Map<string, Record<string, number>>> {
  const out = new Map<string, Record<string, number>>();
  if (!keys.length) return out;
  const rows = await db.all<{ key: string; category_id: string; n: number }>(
    `SELECT m.normalized_key AS key, t.category_id, COUNT(*) AS n
     FROM transactions t JOIN merchants m ON m.id = t.merchant_id
     WHERE t.removed_at IS NULL AND t.is_split_parent = 0 AND t.category_id IS NOT NULL
       AND m.normalized_key IN (SELECT value FROM json_each(?))
     GROUP BY 1, 2 ORDER BY n DESC, 2`,
    [JSON.stringify([...new Set(keys)])],
  );
  for (const r of rows) out.set(r.key, { ...out.get(r.key), [r.category_id]: r.n });
  return out;
}

/** Record that Claude read these and agrees with the category each one has. Changes nothing else. */
export async function checkTransactions(deps: Pick<CoreDeps, "db" | "now">, checks: CategoryCheck[]): Promise<CheckResult> {
  const { db } = deps;
  const wanted = new Map<string, string>();
  for (const c of checks) {
    for (const id of c.ids) {
      if (wanted.has(id) && wanted.get(id) !== c.category_id) throw new InvalidInput(`${id} is listed under two categories`);
      wanted.set(id, c.category_id);
    }
  }
  const now = deps.now().toISOString();
  const skipped: CheckResult["skipped"] = [];
  let checked = 0;
  await db.transaction(async () => {
    for (const [id, category] of wanted) {
      const row = (
        await db.all<{ category_id: string | null }>("SELECT category_id FROM transactions WHERE id = ? AND removed_at IS NULL AND is_split_parent = 0", [id])
      )[0];
      if (!row) skipped.push({ id, reason: "No such transaction" });
      else if (row.category_id !== category) skipped.push({ id, reason: `It's filed under ${row.category_id ?? "nothing"} now` });
      else {
        await db.run("UPDATE transactions SET checked_at = ?, checked_category_id = category_id WHERE id = ?", [now, id]);
        checked++;
      }
    }
  });
  return { checked, skipped, remaining: await uncheckedCount(db) };
}
