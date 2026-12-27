import type { SqlDriver } from "./db/driver.ts";
import { getSetting, setSetting } from "./db/seed.ts";
import { InvalidInput } from "./errors.ts";
import { LABEL_SQL } from "./queries.ts";
import { SPLIT_CHANGED } from "./sync/handWork.ts";

/**
 * Decides which transactions deserve a look and why (docs/PLAN.md section 6).
 * `settle` calls this after categorizing. Merchants are told apart by their
 * normalized merchant, so "SPACE AGE #24" and "SPACE AGE #202" are one.
 */

/** Duplicate charges are an M6 alert, not a reason here. */
export type ReviewReason = "uncategorized" | "large" | "unfamiliar" | "unusual" | "asked" | "question" | "overlap" | "split_changed" | "receipt";

/** Merchants Dan always wants to see, by normalized key (setting `review_always`). */
export interface AlwaysReviewMerchant {
  key: string;
  label: string;
}

export const REVIEW_DEFAULTS = { largeCents: 20_000, newMerchantCents: 2_500 } as const;

interface Row {
  id: string;
  account_id: string;
  merchant: string;
  merchant_key: string | null;
  posted_date: string;
  amount_cents: number;
  category_id: string | null;
  kind: string | null;
  reviewed_at: string | null;
  review_reasons: string | null;
  claude_note: string | null;
  note: string | null;
  for_claude_at: string | null;
  account_since: string;
  /** 1 for a file's row from a date the bank feed covers too (sync/backfill.ts). */
  overlap: number;
}

/**
 * Recompute `review_reasons` for unreviewed transactions and return how many
 * are queued. A missing category is queued at any age. Size and familiarity
 * are only judged from `since` on, so a first sync doesn't queue years of
 * history: `since` is the argument, else the `review_since` setting (the demo
 * pins it), else the day each account was added.
 */
export async function refreshReviewQueue(db: SqlDriver, since?: string): Promise<number> {
  const largeCents = await getSetting(db, "review_large_cents", REVIEW_DEFAULTS.largeCents);
  const newMerchantCents = await getSetting(db, "review_new_merchant_cents", REVIEW_DEFAULTS.newMerchantCents);
  const fixedSince = since ?? (await getSetting<string | null>(db, "review_since", null));
  const always = new Set((await getSetting<AlwaysReviewMerchant[]>(db, "review_always", [])).map((m) => m.key));
  const rows = await db.all<Row>(
    `SELECT t.id, t.account_id, COALESCE(t.merchant_id, ${LABEL_SQL}) AS merchant, m.normalized_key AS merchant_key, t.posted_date, t.amount_cents,
       t.category_id, c.kind, t.reviewed_at, t.review_reasons, t.claude_note, t.note, t.for_claude_at, substr(a.created_at, 1, 10) AS account_since,
       (COALESCE(p.source, t.source) = 'file' AND a.feed = 'plaid' AND t.excluded = 0 AND t.posted_date >= COALESCE(a.file_backfill_before, '9999')) AS overlap
     FROM transactions t
     JOIN accounts a ON a.id = t.account_id
     LEFT JOIN transactions p ON p.id = t.parent_id
     LEFT JOIN categories c ON c.id = t.category_id
     LEFT JOIN merchants m ON m.id = t.merchant_id
     WHERE t.removed_at IS NULL AND t.is_split_parent = 0
     ORDER BY t.posted_date, t.id`,
  );

  // A charge whose order is known already says what was bought, so there's nothing to ask.
  const explained = new Set((await db.all<{ transaction_id: string }>("SELECT transaction_id FROM order_matches WHERE confidence = 'exact'")).map((m) => m.transaction_id));

  // A receipt fits this charge and another one as well, so someone has to say which.
  const unclear = new Set((await db.all<{ transaction_id: string }>("SELECT transaction_id FROM receipt_rivals")).map((r) => r.transaction_id));

  const seen = new Map<string, number[]>();
  const updates: [string, string | null][] = [];
  const reopen: string[] = [];
  let queued = 0;
  for (const row of rows) {
    const earlier = seen.get(row.merchant) ?? [];
    const outflow = row.amount_cents < 0;
    if (outflow) seen.set(row.merchant, [...earlier, -row.amount_cents]);
    // Card payments and transfers between Dan's accounts are never queued.
    const transfer = row.kind === "transfer" || row.kind === "investment";
    const uncategorized = !row.category_id || row.category_id === "uncategorized.uncategorized";
    if (row.reviewed_at) {
      // Nothing slips through: a charge marked done with no category and nothing said about it
      // comes back to Dan. One with a note is Claude's to file (claude_inbox lists it).
      const unexplained = !transfer && uncategorized && !row.note?.trim() && !row.claude_note && !row.for_claude_at;
      if (!unexplained) continue;
      reopen.push(row.id);
    }
    const why: ReviewReason[] = [];
    if (!transfer) {
      // A missing category always needs an answer; the rest only apply to recent charges.
      if (uncategorized) why.push("uncategorized");
      if (outflow && row.posted_date >= (fixedSince ?? row.account_since)) {
        if (row.merchant_key && always.has(row.merchant_key) && !explained.has(row.id)) why.push("asked");
        if (-row.amount_cents >= largeCents) why.push("large");
        if (earlier.length === 0 && -row.amount_cents >= newMerchantCents) why.push("unfamiliar");
        if (earlier.length >= 4) {
          const sorted = [...earlier].sort((a, b) => a - b);
          const median = sorted[Math.floor(sorted.length / 2)]!;
          if (-row.amount_cents > median * 3 && -row.amount_cents >= newMerchantCents) why.push("unusual");
        }
      }
    }
    // Claude put it back with a question for Dan.
    if (row.claude_note) why.push("question");
    // The bank's own history may hold it as well, so it may be counted twice.
    if (row.overlap) why.push("overlap");
    // Set by a sync when the bank changed the amount of a split charge; it can't be worked out again, so it stays.
    if (row.review_reasons?.includes(`"${SPLIT_CHANGED}"`)) why.push("split_changed");
    if (unclear.has(row.id)) why.push("receipt");
    const next = why.length ? JSON.stringify(why) : null;
    if (next) queued++;
    if (next !== row.review_reasons) updates.push([row.id, next]);
  }

  // A split original is replaced by its parts and never waits in Review itself.
  await db.run("UPDATE transactions SET review_reasons = NULL WHERE is_split_parent = 1 AND review_reasons IS NOT NULL");

  if (updates.length || reopen.length) {
    await db.transaction(async () => {
      for (const [id, reasons] of updates) {
        await db.run("UPDATE transactions SET review_reasons = ? WHERE id = ?", [reasons, id]);
      }
      for (const id of reopen) await db.run("UPDATE transactions SET reviewed_at = NULL WHERE id = ?", [id]);
    });
  }
  return queued;
}

/** Merchants Dan has asked to always see in Review. */
export async function listAlwaysReview(db: SqlDriver): Promise<AlwaysReviewMerchant[]> {
  return getSetting<AlwaysReviewMerchant[]>(db, "review_always", []);
}

/**
 * Turn "always ask me" on or off for a merchant. New charges from it then wait
 * in Review for Dan's note even when Claude could file them, so he can say
 * what was bought (Amazon, Costco). Charges already reviewed stay reviewed.
 */
export async function setAlwaysReview(db: SqlDriver, key: string, label: string, on: boolean): Promise<AlwaysReviewMerchant[]> {
  const clean = key.trim();
  if (!clean) throw new InvalidInput("A merchant key is required");
  const list = (await listAlwaysReview(db)).filter((m) => m.key !== clean);
  if (on) list.push({ key: clean, label: label.trim() || clean });
  list.sort((a, b) => a.label.localeCompare(b.label));
  await setSetting(db, "review_always", list);
  await refreshReviewQueue(db);
  return list;
}
