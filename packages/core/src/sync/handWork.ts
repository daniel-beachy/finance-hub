import type { SqlDriver } from "../db/driver.ts";
import { first } from "../db/driver.ts";
import { dissolveGroup, isLocked } from "../categorize/settle.ts";

/** What a person or Claude can set on a transaction, plus what the move needs to know. */
interface HandRow {
  id: string;
  category_id: string | null;
  category_source: string | null;
  transfer_group_id: string | null;
  note: string | null;
  claude_note: string | null;
  for_claude_at: string | null;
  flag: string | null;
  excluded: number;
  reviewed_at: string | null;
  is_split_parent: number;
  checked_at: string | null;
  checked_category_id: string | null;
}

/** True for a row `t` that carries something a person or Claude did to it. */
export const HAND_WORK_SQL = `(t.category_source IN ('manual', 'claude') OR (t.note IS NOT NULL AND NOT EXISTS (SELECT 1 FROM order_matches om WHERE om.transaction_id = t.id AND om.note = t.note)) OR t.claude_note IS NOT NULL
  OR t.for_claude_at IS NOT NULL OR t.flag IS NOT NULL OR t.excluded = 1 OR t.reviewed_at IS NOT NULL OR t.is_split_parent = 1
  OR EXISTS (SELECT 1 FROM transaction_tags g WHERE g.transaction_id = t.id)
  OR EXISTS (SELECT 1 FROM benefit_uses u WHERE u.transaction_id = t.id)
  OR EXISTS (SELECT 1 FROM gifts f WHERE f.transaction_id = t.id)
  OR EXISTS (SELECT 1 FROM receipt_links l WHERE l.transaction_id = t.id))`;

/**
 * Move everything a person or Claude did from one row to the row that takes
 * its place: the posted version of a pending charge, or the bank's row for a
 * file's. What the new row already has wins, and two
 * different notes are both kept. The caller soft-deletes the old row.
 */
export async function moveHandWork(db: SqlDriver, fromId: string, toId: string, nowIso: string): Promise<void> {
  // A note its receipt filled in isn't anyone's work: the receipt finds the new row and fills it again.
  await db.run("UPDATE transactions SET note = NULL WHERE id = ? AND note = (SELECT om.note FROM order_matches om WHERE om.transaction_id = transactions.id)", [fromId]);
  const from = await first<HandRow>(db, "SELECT * FROM transactions WHERE id = ?", [fromId]);
  const to = await first<HandRow>(db, "SELECT * FROM transactions WHERE id = ?", [toId]);
  if (!from || !to) return;

  if (isLocked(from.category_source) && !isLocked(to.category_source)) {
    // A pair made by hand comes along; an automatic one gives way to what the person said.
    if (to.transfer_group_id) await dissolveGroup(db, to.transfer_group_id);
    await db.run(
      `UPDATE transactions SET category_id = ?, category_source = ?, rule_id = NULL, needs_review = 0,
         transfer_group_id = ?, checked_at = ?, checked_category_id = ? WHERE id = ?`,
      [from.category_id, from.category_source, from.transfer_group_id, from.checked_at, from.checked_category_id, toId],
    );
    await db.run("UPDATE transactions SET transfer_group_id = NULL WHERE id = ?", [fromId]);
  } else if (from.transfer_group_id) {
    await dissolveGroup(db, from.transfer_group_id);
  }

  await db.run(
    `UPDATE transactions SET note = ?, claude_note = ?, for_claude_at = COALESCE(for_claude_at, ?), flag = COALESCE(flag, ?),
       excluded = MAX(excluded, ?), reviewed_at = COALESCE(reviewed_at, ?), updated_at = ? WHERE id = ?`,
    [
      bothNotes(to.note, from.note),
      bothNotes(to.claude_note, from.claude_note),
      from.for_claude_at,
      from.flag,
      from.excluded,
      from.reviewed_at,
      nowIso,
      toId,
    ],
  );
  await db.run("INSERT OR IGNORE INTO transaction_tags (transaction_id, tag_id) SELECT ?, tag_id FROM transaction_tags WHERE transaction_id = ?", [toId, fromId]);
  await db.run("DELETE FROM transaction_tags WHERE transaction_id = ?", [fromId]);

  if (from.is_split_parent && !to.is_split_parent) {
    await db.run("UPDATE transactions SET parent_id = ? WHERE parent_id = ?", [toId, fromId]);
    await db.run("UPDATE transactions SET is_split_parent = 1 WHERE id = ?", [toId]);
    await db.run("UPDATE transactions SET is_split_parent = 0 WHERE id = ?", [fromId]);
    await followOriginal(db, toId, nowIso);
  }
  await db.run("UPDATE paychecks SET transaction_id = ? WHERE transaction_id = ?", [toId, fromId]);
  await db.run("UPDATE benefit_uses SET transaction_id = ? WHERE transaction_id = ?", [toId, fromId]);
  await db.run("UPDATE gifts SET transaction_id = ? WHERE transaction_id = ?", [toId, fromId]);
  await db.run("UPDATE OR IGNORE receipt_links SET transaction_id = ? WHERE transaction_id = ?", [toId, fromId]);
}

/** The review reason on a split whose original changed its amount. It lasts until someone reviews it (review.ts). */
export const SPLIT_CHANGED = "split_changed";

/**
 * Bring the parts of a split in line with their original after a sync: the
 * same pending state, dates and `removed_at`, and the same total. A changed
 * amount goes on the largest part. If that would leave it at zero or turn its
 * sign, the split comes off and the original counts whole again. Either way
 * what is left waits in Review.
 */
export async function followOriginal(db: SqlDriver, originalId: string, nowIso: string): Promise<void> {
  const original = await first<{ pending: number; posted_date: string; authorized_date: string | null; amount_cents: number; removed_at: string | null }>(
    db,
    "SELECT pending, posted_date, authorized_date, amount_cents, removed_at FROM transactions WHERE id = ? AND is_split_parent = 1",
    [originalId],
  );
  if (!original) return;
  await db.run("UPDATE transactions SET pending = ?, posted_date = ?, authorized_date = ?, removed_at = ?, updated_at = ? WHERE parent_id = ?", [
    original.pending,
    original.posted_date,
    original.authorized_date,
    original.removed_at,
    nowIso,
    originalId,
  ]);
  const parts = await db.all<{ id: string; amount_cents: number }>(
    "SELECT id, amount_cents FROM transactions WHERE parent_id = ? ORDER BY ABS(amount_cents) DESC, external_id",
    [originalId],
  );
  const largest = parts[0];
  const difference = original.amount_cents - parts.reduce((sum, p) => sum + p.amount_cents, 0);
  if (!largest || difference === 0) return;
  const reason = JSON.stringify([SPLIT_CHANGED]);
  const amount = largest.amount_cents + difference;
  const fits = parts.every((p) => Math.sign(p.id === largest.id ? amount : p.amount_cents) === Math.sign(original.amount_cents));
  if (fits) {
    await db.run("UPDATE transactions SET amount_cents = ? WHERE id = ?", [amount, largest.id]);
    await db.run("UPDATE transactions SET reviewed_at = NULL, review_reasons = ? WHERE parent_id = ?", [reason, originalId]);
  } else {
    await db.run("UPDATE transactions SET removed_at = COALESCE(removed_at, ?) WHERE parent_id = ?", [nowIso, originalId]);
    await db.run("UPDATE transactions SET is_split_parent = 0, reviewed_at = NULL, review_reasons = ? WHERE id = ?", [reason, originalId]);
  }
}

function bothNotes(kept: string | null, moved: string | null): string | null {
  if (!kept || !moved || kept === moved) return kept ?? moved;
  return `${kept}\n${moved}`;
}
