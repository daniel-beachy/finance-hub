import { dollars } from "./alerts.ts";
import { isGenericMerchant, normalizeMerchant } from "./categorize/normalize.ts";
import {
  DEFAULT_RULE_PRIORITY,
  getRule,
  listRules,
  type Rule,
  type RuleMatch,
  validateMatch,
} from "./categorize/rules.ts";
import {
  dissolveGroup,
  previewRules,
  type RulePreview,
  settle,
  TRANSFER_CATEGORY,
  type TransferKind,
  transferKind,
} from "./categorize/settle.ts";
import { first, type SqlDriver, type SqlValue } from "./db/driver.ts";
import { DEFAULT_OWNER_ID } from "./db/seed.ts";
import { type CoreDeps, localDate } from "./deps.ts";
import { InvalidInput, NotFound } from "./errors.ts";
import { getPlanProfile, mergeProfile, PLAN_PROFILE_SETTING, type PlanProfile, PROJECTION_KINDS, type ProjectionKind, scenarioKindOf, validateProfile } from "./plan.ts";
import { getTransaction, type TransactionView } from "./queries.ts";
import { releaseOrder } from "./orders/store.ts";
import { addMonths } from "./recurring.ts";
import { UNCATEGORIZED } from "./seed/categories.ts";
import { followOriginal } from "./sync/handWork.ts";
import { isDay } from "./util/money.ts";
import { ASSET_CLASSES, type AssetClass, BUCKETS, classifySecurity, type GrantDetails, TAX_TREATMENTS, type TaxTreatment, type Vest } from "./wealth.ts";

/**
 * Everything a person or Claude can change: transactions, rules, transfer
 * pairs, budgets, recurring series and alerts. The dashboard's routes and
 * the MCP tools both call these.
 *
 * Each action writes `changes` rows that share a `batch_id`, holding what the
 * touched rows looked like before and after. `undo` reverses a whole batch.
 * What follows from an action (rules re-applied, merchant memory used, pairs
 * re-matched) is not logged: `settle` works it out again after every action
 * and after every undo.
 */

type Deps = Pick<CoreDeps, "db" | "now" | "newId">;
export type Actor = "user" | "claude";

export interface EditOptions {
  actor?: Actor;
  /**
   * Whether a category set by hand becomes the merchant's default. Leave on
   * for merchants that always mean one thing; turn off for ones that vary
   * (Amazon, Costco, Venmo).
   */
  remember?: boolean;
}

/** What an edit did, and the handle to undo it. */
export interface EditResult {
  batch_id: string;
  change_ids: string[];
}

interface Batch {
  id: string;
  actor: Actor;
  tool: string;
  changeIds: string[];
}

const FLAGS = new Set(["suspicious", "resolved"]);
const KINDS = new Set<string>(["internal_transfer", "card_payment", "investment_contribution"]);

async function inBatch<T>(deps: Deps, actor: Actor, tool: string, work: (batch: Batch) => Promise<T>): Promise<T> {
  return deps.db.transaction(async () => work({ id: deps.newId(), actor, tool, changeIds: [] }));
}

async function log(deps: Deps, batch: Batch, entity: string, entityId: string, before: unknown, after: unknown): Promise<void> {
  const id = deps.newId();
  await deps.db.run(
    `INSERT INTO changes (id, at, actor, tool, entity, entity_id, before, after, batch_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      deps.now().toISOString(),
      batch.actor,
      batch.tool,
      entity,
      entityId,
      before === null ? null : JSON.stringify(before),
      after === null ? null : JSON.stringify(after),
      batch.id,
    ],
  );
  batch.changeIds.push(id);
}

const done = (batch: Batch): EditResult => ({ batch_id: batch.id, change_ids: batch.changeIds });

// ---------------------------------------------------------------------------
// Transactions

/** The parts of a transaction an edit can change, as stored in `changes`. */
interface Snapshot {
  category_id: string | null;
  category_source: string | null;
  rule_id: string | null;
  needs_review: number;
  note: string | null;
  claude_note: string | null;
  for_claude_at: string | null;
  flag: string | null;
  reviewed_at: string | null;
  review_reasons: string[] | null;
  excluded: number;
  transfer_group_id: string | null;
  transfer_kind: string | null;
  tags: string[];
}

async function tagsOf(db: SqlDriver, id: string): Promise<string[]> {
  const rows = await db.all<{ name: string }>(
    "SELECT g.name FROM transaction_tags tt JOIN tags g ON g.id = tt.tag_id WHERE tt.transaction_id = ? ORDER BY g.name",
    [id],
  );
  return rows.map((r) => r.name);
}

/** Clean a tag list: trimmed, one space between words, no duplicates ignoring case, sorted. */
export function cleanTags(input: unknown): string[] {
  if (!Array.isArray(input)) throw new InvalidInput("tags must be a list of names");
  const seen = new Map<string, string>();
  for (const raw of input) {
    if (typeof raw !== "string") throw new InvalidInput("tags must be a list of names");
    const name = raw.trim().replace(/\s+/g, " ");
    if (!name) continue;
    if (name.length > 40) throw new InvalidInput("A tag can be at most 40 characters");
    if (!seen.has(name.toLowerCase())) seen.set(name.toLowerCase(), name);
  }
  if (seen.size > 20) throw new InvalidInput("At most 20 tags on one transaction");
  return [...seen.values()].sort();
}

/** Replace a transaction's tags. A tag that exists under another case is reused. */
async function writeTags(deps: Deps, id: string, tags: string[]): Promise<void> {
  const { db } = deps;
  await db.run("DELETE FROM transaction_tags WHERE transaction_id = ?", [id]);
  for (const name of tags) {
    let tagId = (await first<{ id: string }>(db, "SELECT id FROM tags WHERE name = ? COLLATE NOCASE", [name]))?.id;
    if (!tagId) {
      tagId = deps.newId();
      await db.run("INSERT INTO tags (id, name) VALUES (?, ?)", [tagId, name]);
    }
    await db.run("INSERT OR IGNORE INTO transaction_tags (transaction_id, tag_id) VALUES (?, ?)", [id, tagId]);
  }
  await db.run("DELETE FROM tags WHERE id NOT IN (SELECT tag_id FROM transaction_tags)");
}

async function snapshot(db: SqlDriver, id: string): Promise<Snapshot | undefined> {
  const row = await first<Omit<Snapshot, "review_reasons" | "tags"> & { review_reasons: string | null }>(
    db,
    `SELECT t.category_id, t.category_source, t.rule_id, t.needs_review, t.note, t.claude_note, t.for_claude_at, t.flag, t.reviewed_at,
       t.review_reasons, t.excluded, t.transfer_group_id, g.kind AS transfer_kind
     FROM transactions t LEFT JOIN transfer_groups g ON g.id = t.transfer_group_id WHERE t.id = ?`,
    [id],
  );
  if (!row) return undefined;
  return {
    ...row,
    review_reasons: row.review_reasons ? (JSON.parse(row.review_reasons) as string[]) : null,
    tags: await tagsOf(db, id),
  };
}

export interface TransactionPatch {
  category_id?: string;
  note?: string | null;
  /** true marks it reviewed; false puts it back in the queue. */
  reviewed?: boolean;
  /** What Claude says about it: a question for Dan, or what it did. */
  claude_note?: string | null;
  /** true hands it to Claude to file from Dan's note; false means Claude has. */
  for_claude?: boolean;
  flag?: "suspicious" | "resolved" | null;
  /** Leave it out of every total. */
  excluded?: boolean;
  /** The full set of tags; replaces what is there. */
  tags?: string[];
}

/** Apply a patch and log it. The caller settles afterwards. */
async function patchTransaction(deps: Deps, batch: Batch, id: string, patch: TransactionPatch, remember: boolean): Promise<void> {
  const { db } = deps;
  const before = await snapshot(db, id);
  if (!before) throw new NotFound(`No transaction with id ${id}`);
  const now = deps.now().toISOString();
  const set: string[] = [];
  const params: SqlValue[] = [];
  const assign = (column: string, value: SqlValue) => {
    set.push(`${column} = ?`);
    params.push(value);
  };

  if (patch.category_id !== undefined) {
    await requireCategory(db, patch.category_id);
    assign("category_id", patch.category_id);
    assign("category_source", batch.actor === "claude" ? "claude" : "manual");
    assign("needs_review", 0);
    assign("rule_id", null);
    // Naming the category by hand overrides an automatic transfer pairing.
    if (before.transfer_group_id) await dissolveGroup(db, before.transfer_group_id);
  }
  if (patch.note !== undefined) {
    const note = patch.note?.trim() || null;
    if (note && note.length > 2000) throw new InvalidInput("A note can be at most 2,000 characters");
    assign("note", note);
  }
  // Closing a charge that has no category and no note would lose the question: nobody has said what it was.
  if (batch.actor === "user" && patch.reviewed) {
    const category = patch.category_id !== undefined ? patch.category_id : before.category_id;
    const said = patch.note !== undefined ? patch.note?.trim() : before.note?.trim();
    if ((!category || category === UNCATEGORIZED) && !said) throw new InvalidInput("It has no category yet. Say what it was in a note, or pick a category.");
  }
  if (patch.reviewed !== undefined) assign("reviewed_at", patch.reviewed ? now : null);
  if (patch.claude_note !== undefined) {
    const text = patch.claude_note?.trim() || null;
    if (text && text.length > 2000) throw new InvalidInput("A note can be at most 2,000 characters");
    assign("claude_note", text);
  }
  if (patch.for_claude !== undefined) assign("for_claude_at", patch.for_claude ? now : null);
  if (patch.flag !== undefined) {
    if (patch.flag !== null && !FLAGS.has(patch.flag)) throw new InvalidInput("Unknown flag");
    assign("flag", patch.flag);
  }
  if (patch.excluded !== undefined) assign("excluded", patch.excluded ? 1 : 0);
  const tags = patch.tags === undefined ? undefined : cleanTags(patch.tags);
  const tagsChange = tags !== undefined && JSON.stringify(tags) !== JSON.stringify(before.tags);
  if (set.length === 0 && !tagsChange) return;

  // Claude decided something about it, so Claude has read it (agentCheck.ts).
  if (batch.actor === "claude" && (patch.category_id !== undefined || patch.reviewed !== undefined)) {
    assign("checked_at", now);
    assign("checked_category_id", patch.category_id ?? before.category_id);
  }
  assign("updated_at", now);
  await db.run(`UPDATE transactions SET ${set.join(", ")} WHERE id = ?`, [...params, id]);
  if (tagsChange) await writeTags(deps, id, tags);
  await log(deps, batch, "transaction", id, before, await snapshot(db, id));
  if (patch.category_id !== undefined && remember) await rememberMerchant(deps, batch, id);
}

/**
 * Merchant memory: when every hand-categorized transaction of a merchant
 * agrees, that category becomes the merchant's default and `settle` applies
 * it to the rest. When they disagree the merchant varies, and it has none.
 */
async function rememberMerchant(deps: Deps, batch: Batch, transactionId: string): Promise<void> {
  const { db } = deps;
  const tx = await first<{ merchant_id: string | null; description_raw: string; merchant_raw: string | null }>(
    db,
    "SELECT merchant_id, description_raw, merchant_raw FROM transactions WHERE id = ?",
    [transactionId],
  );
  if (!tx) return;
  let merchantId = tx.merchant_id;
  if (!merchantId) {
    // Not settled yet (it arrived moments ago): find or create its merchant now.
    const { key, name } = normalizeMerchant(tx.merchant_raw, tx.description_raw);
    merchantId = (await first<{ id: string }>(db, "SELECT id FROM merchants WHERE normalized_key = ?", [key]))?.id ?? null;
    if (!merchantId) {
      merchantId = deps.newId();
      await db.run("INSERT INTO merchants (id, name, normalized_key) VALUES (?, ?, ?)", [merchantId, name, key]);
    }
    await db.run("UPDATE transactions SET merchant_id = ? WHERE id = ?", [merchantId, transactionId]);
  }
  const key = await first<{ normalized_key: string }>(db, "SELECT normalized_key FROM merchants WHERE id = ?", [merchantId]);
  if (!key || isGenericMerchant(key.normalized_key)) return;
  const chosen = await db.all<{ category_id: string }>(
    `SELECT DISTINCT category_id FROM transactions
     WHERE merchant_id = ? AND removed_at IS NULL AND parent_id IS NULL AND is_split_parent = 0
       AND category_source IN ('manual', 'claude') AND category_id IS NOT NULL AND category_id != ?`,
    [merchantId, UNCATEGORIZED],
  );
  const next = chosen.length === 1 ? chosen[0]!.category_id : null;
  const merchant = await first<{ default_category_id: string | null }>(
    db,
    "SELECT default_category_id FROM merchants WHERE id = ?",
    [merchantId],
  );
  if (!merchant || merchant.default_category_id === next) return;
  await db.run("UPDATE merchants SET default_category_id = ? WHERE id = ?", [next, merchantId]);
  await log(deps, batch, "merchant", merchantId, { default_category_id: merchant.default_category_id }, { default_category_id: next });
}

export async function updateTransaction(
  deps: Deps,
  id: string,
  patch: TransactionPatch,
  actor: Actor = "user",
  options: Pick<EditOptions, "remember"> = {},
): Promise<TransactionView & { batch_id: string | null; change_ids: string[] }> {
  return inBatch(deps, actor, "update_transaction", async (batch) => {
    await patchTransaction(deps, batch, id, patch, options.remember ?? true);
    if (batch.changeIds.length) await settle(deps);
    const view = (await getTransaction(deps.db, id))!;
    // No batch when nothing changed, so there is nothing to undo.
    return { ...view, batch_id: batch.changeIds.length ? batch.id : null, change_ids: batch.changeIds };
  });
}

/** The same patch on many transactions, as one undoable batch. */
export async function patchTransactions(
  deps: Deps,
  ids: string[],
  patch: TransactionPatch,
  actor: Actor = "user",
  options: Pick<EditOptions, "remember"> & { tool?: string } = {},
): Promise<EditResult & { updated: number }> {
  if (ids.length === 0) throw new InvalidInput("Give at least one transaction id");
  if (ids.length > 500) throw new InvalidInput("At most 500 transactions at a time");
  return inBatch(deps, actor, options.tool ?? "update_transaction", async (batch) => {
    for (const id of ids) await patchTransaction(deps, batch, id, patch, options.remember ?? true);
    if (batch.changeIds.length) await settle(deps);
    return { ...done(batch), updated: ids.length };
  });
}

export interface CategorizeResult extends EditResult {
  updated: number;
  /** Rules made or repointed by `createRule`. */
  rules: Rule[];
}

/**
 * Set one category on many transactions. With `createRule`, each merchant
 * among them also gets a rule sending it to that category from now on.
 */
export async function categorizeTransactions(
  deps: Deps,
  ids: string[],
  categoryId: string,
  actor: Actor = "user",
  options: Pick<EditOptions, "remember"> & { createRule?: boolean } = {},
): Promise<CategorizeResult> {
  if (ids.length > 500) throw new InvalidInput("At most 500 transactions at a time");
  return inBatch(deps, actor, "categorize_transactions", async (batch) => {
    await requireCategory(deps.db, categoryId);
    for (const id of ids) {
      await patchTransaction(deps, batch, id, { category_id: categoryId }, options.remember ?? true);
    }
    const rules: Rule[] = [];
    if (options.createRule && ids.length) {
      const marks = ids.map(() => "?").join(", ");
      const merchants = await deps.db.all<{ key: string; transaction_id: string }>(
        `SELECT m.normalized_key AS key, MIN(t.id) AS transaction_id FROM transactions t
         JOIN merchants m ON m.id = t.merchant_id WHERE t.id IN (${marks}) GROUP BY m.normalized_key`,
        ids,
      );
      const existing = await listRules(deps.db);
      for (const m of merchants) {
        const same = existing.find(
          (r) => Object.keys(r.match).length === 1 && r.match.merchant_key === m.key && r.origin !== "seed",
        );
        if (same) {
          if (same.actions.category_id !== categoryId || !same.enabled) {
            rules.push(await writeRule(deps, batch, same, { ...same, enabled: true, actions: { category_id: categoryId } }));
          }
        } else {
          rules.push(
            await writeRule(deps, batch, null, {
              id: deps.newId(),
              priority: DEFAULT_RULE_PRIORITY,
              enabled: true,
              match: { merchant_key: m.key },
              actions: { category_id: categoryId },
              origin: actor,
              created_from_transaction_id: m.transaction_id,
              hit_count: 0,
              created_at: deps.now().toISOString(),
            }),
          );
        }
      }
    }
    if (batch.changeIds.length) await settle(deps);
    return { ...done(batch), updated: ids.length, rules };
  });
}

async function requireCategory(db: SqlDriver, id: string): Promise<void> {
  const rows = await db.all("SELECT 1 FROM categories WHERE id = ?", [id]);
  if (rows.length === 0) throw new InvalidInput(`No category with id ${id}`);
}

// ---------------------------------------------------------------------------
// Rules

export interface RuleInput {
  match: unknown;
  category_id: string;
  /** Lower runs first. Default 100. */
  priority?: number;
  enabled?: boolean;
  created_from_transaction_id?: string | null;
}

export interface RuleEditOptions {
  actor?: Actor;
  /** Report what would change and write nothing. */
  dryRun?: boolean;
}

export interface RuleEditResult extends Partial<EditResult> {
  dry_run: boolean;
  rule: Rule | null;
  /** Unlocked transactions whose category changes (or would). */
  changed: number;
  sample: RulePreview["sample"];
}

/** Insert, update (`next` and `before`) or delete (`next` null) a rule row and log it. */
async function writeRule(deps: Deps, batch: Batch, before: Rule | null, next: Rule): Promise<Rule>;
async function writeRule(deps: Deps, batch: Batch, before: Rule, next: null): Promise<null>;
async function writeRule(deps: Deps, batch: Batch, before: Rule | null, next: Rule | null): Promise<Rule | null> {
  const { db } = deps;
  if (next === null) {
    await db.run("UPDATE transactions SET rule_id = NULL WHERE rule_id = ?", [before!.id]);
    await db.run("DELETE FROM rules WHERE id = ?", [before!.id]);
  } else if (before === null) {
    await insertRule(db, next);
  } else {
    await db.run("UPDATE rules SET priority = ?, enabled = ?, match = ?, actions = ? WHERE id = ?", [
      next.priority,
      next.enabled ? 1 : 0,
      JSON.stringify(next.match),
      JSON.stringify(next.actions),
      next.id,
    ]);
  }
  await log(deps, batch, "rule", (next ?? before)!.id, before, next);
  return next;
}

async function insertRule(db: SqlDriver, r: Rule): Promise<void> {
  await db.run(
    `INSERT INTO rules (id, priority, enabled, match, actions, origin, created_from_transaction_id, hit_count, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      r.id,
      r.priority,
      r.enabled ? 1 : 0,
      JSON.stringify(r.match),
      JSON.stringify(r.actions),
      r.origin,
      r.created_from_transaction_id,
      r.hit_count,
      r.created_at,
    ],
  );
}

function checkPriority(priority: unknown): number {
  if (typeof priority !== "number" || !Number.isInteger(priority) || priority < 0 || priority > 100_000) {
    throw new InvalidInput("priority must be a whole number from 0 to 100000");
  }
  return priority;
}

/** Shared tail of the three rule edits: preview for a dry run, otherwise write and settle. */
async function editRules(
  deps: Deps,
  tool: string,
  options: RuleEditOptions,
  before: Rule | null,
  next: Rule | null,
): Promise<RuleEditResult> {
  const id = (next ?? before)!.id;
  if (options.dryRun) {
    const others = (await listRules(deps.db)).filter((r) => r.id !== id);
    const preview = await previewRules(deps.db, next ? [...others, next] : others);
    return { dry_run: true, rule: next, changed: preview.would_change, sample: preview.sample };
  }
  return inBatch(deps, options.actor ?? "user", tool, async (batch) => {
    // Preview first, against the rules as they stood, so the count means the same thing as a dry run.
    const others = (await listRules(deps.db)).filter((r) => r.id !== id);
    const preview = await previewRules(deps.db, next ? [...others, next] : others);
    if (next) await writeRule(deps, batch, before, next);
    else await writeRule(deps, batch, before!, null);
    await settle(deps);
    const rule = next ? ((await getRule(deps.db, id)) ?? null) : null;
    return { ...done(batch), dry_run: false, rule, changed: preview.would_change, sample: preview.sample };
  });
}

export async function createRule(deps: Deps, input: RuleInput, options: RuleEditOptions = {}): Promise<RuleEditResult> {
  await requireCategory(deps.db, input.category_id);
  const rule: Rule = {
    id: deps.newId(),
    priority: input.priority === undefined ? DEFAULT_RULE_PRIORITY : checkPriority(input.priority),
    enabled: input.enabled ?? true,
    match: validateMatch(input.match),
    actions: { category_id: input.category_id },
    origin: options.actor ?? "user",
    created_from_transaction_id: input.created_from_transaction_id ?? null,
    hit_count: 0,
    created_at: deps.now().toISOString(),
  };
  return editRules(deps, "create_rule", options, null, rule);
}

export async function updateRule(
  deps: Deps,
  id: string,
  patch: Partial<Omit<RuleInput, "created_from_transaction_id">>,
  options: RuleEditOptions = {},
): Promise<RuleEditResult> {
  const before = await getRule(deps.db, id);
  if (!before) throw new NotFound(`No rule with id ${id}`);
  if (patch.category_id !== undefined) await requireCategory(deps.db, patch.category_id);
  const next: Rule = {
    ...before,
    priority: patch.priority === undefined ? before.priority : checkPriority(patch.priority),
    enabled: patch.enabled ?? before.enabled,
    match: patch.match === undefined ? before.match : validateMatch(patch.match),
    actions: patch.category_id === undefined ? before.actions : { category_id: patch.category_id },
  };
  return editRules(deps, "update_rule", options, before, next);
}

export async function deleteRule(deps: Deps, id: string, options: RuleEditOptions = {}): Promise<RuleEditResult> {
  const before = await getRule(deps.db, id);
  if (!before) throw new NotFound(`No rule with id ${id}`);
  return editRules(deps, "delete_rule", options, before, null);
}

/** Shorthand for the common rule: this merchant always goes to this category. */
export const merchantRule = (merchantKey: string): RuleMatch => ({ merchant_key: merchantKey });

// ---------------------------------------------------------------------------
// Transfers

/**
 * Pair two transactions by hand as one movement between Dan's accounts.
 * Both become locked, so nothing automatic splits them up again. A pair drops
 * out of spending and income, so two rows that can't be one movement are
 * refused. Different amounts can be real (a wire fee) and come back with a warning.
 */
export async function markTransfer(
  deps: Deps,
  ids: [string, string],
  options: { actor?: Actor; kind?: TransferKind } = {},
): Promise<EditResult & { kind: TransferKind; warning?: string }> {
  const { db } = deps;
  if (ids[0] === ids[1]) throw new InvalidInput("A transfer needs two different transactions");
  if (options.kind !== undefined && !KINDS.has(options.kind)) throw new InvalidInput("Unknown transfer kind");
  return inBatch(deps, options.actor ?? "user", "mark_transfer", async (batch) => {
    const sides: {
      id: string;
      type: string;
      removed_at: string | null;
      transfer_group_id: string | null;
      account_id: string;
      amount_cents: number;
      parent_id: string | null;
      is_split_parent: number;
    }[] = [];
    for (const id of ids) {
      const row = await first<(typeof sides)[number]>(
        db,
        `SELECT t.id, a.type, t.removed_at, t.transfer_group_id, t.account_id, t.amount_cents, t.parent_id, t.is_split_parent FROM transactions t
         JOIN accounts a ON a.id = t.account_id WHERE t.id = ?`,
        [id],
      );
      if (!row || row.removed_at) throw new NotFound(`No transaction with id ${id}`);
      sides.push(row);
    }
    const [a, b] = sides as [(typeof sides)[number], (typeof sides)[number]];
    if (sides.some((s) => s.is_split_parent || s.parent_id)) throw new InvalidInput("A split transaction can't be a transfer; remove the split first");
    if (sides.some((s) => s.amount_cents === 0)) throw new InvalidInput("A transaction of $0 can't be one side of a transfer");
    if (Math.sign(a.amount_cents) === Math.sign(b.amount_cents)) {
      throw new InvalidInput(`Those two ${a.amount_cents < 0 ? "both take money out" : "both bring money in"}; a transfer needs one of each`);
    }
    if (a.account_id === b.account_id) throw new InvalidInput("Both are in the same account; a transfer needs two accounts");
    const difference = a.amount_cents + b.amount_cents;
    const kind = options.kind ?? transferKind(a.type, b.type);
    const before = [await snapshot(db, ids[0]), await snapshot(db, ids[1])];
    for (const side of sides) if (side.transfer_group_id) await dissolveGroup(db, side.transfer_group_id);
    const groupId = deps.newId();
    await db.run("INSERT INTO transfer_groups (id, kind) VALUES (?, ?)", [groupId, kind]);
    await db.run(
      `UPDATE transactions SET transfer_group_id = ?, category_id = ?, category_source = ?, rule_id = NULL,
         needs_review = 0, updated_at = ? WHERE id IN (?, ?)`,
      [groupId, TRANSFER_CATEGORY[kind], batch.actor === "claude" ? "claude" : "manual", deps.now().toISOString(), ...ids],
    );
    for (const [i, id] of ids.entries()) await log(deps, batch, "transaction", id, before[i], await snapshot(db, id));
    await settle(deps);
    return {
      ...done(batch),
      kind,
      ...(difference ? { warning: `The two amounts differ by ${dollars(difference)}, which now counts nowhere. Fine for a wire fee; undo it if these aren't the same movement.` } : {}),
    };
  });
}

/** Undo a pairing, automatic or by hand. Both sides go back to the categorizer. */
export async function unmarkTransfer(deps: Deps, id: string, options: { actor?: Actor } = {}): Promise<EditResult> {
  const { db } = deps;
  return inBatch(deps, options.actor ?? "user", "mark_transfer", async (batch) => {
    const tx = await first<{ transfer_group_id: string | null }>(db, "SELECT transfer_group_id FROM transactions WHERE id = ?", [id]);
    if (!tx) throw new NotFound(`No transaction with id ${id}`);
    if (!tx.transfer_group_id) throw new InvalidInput("That transaction isn't part of a transfer");
    const members = await db.all<{ id: string }>("SELECT id FROM transactions WHERE transfer_group_id = ? ORDER BY id", [
      tx.transfer_group_id,
    ]);
    const before = new Map<string, Snapshot | undefined>();
    for (const m of members) before.set(m.id, await snapshot(db, m.id));
    await dissolveGroup(db, tx.transfer_group_id);
    // Lock both as "not a transfer, category unknown" so the matcher doesn't pair them straight back.
    await db.run(
      `UPDATE transactions SET category_id = ?, category_source = ?, rule_id = NULL, needs_review = 1, updated_at = ?
       WHERE id IN (${members.map(() => "?").join(", ")})`,
      [UNCATEGORIZED, batch.actor === "claude" ? "claude" : "manual", deps.now().toISOString(), ...members.map((m) => m.id)],
    );
    for (const m of members) await log(deps, batch, "transaction", m.id, before.get(m.id), await snapshot(db, m.id));
    await settle(deps);
    return done(batch);
  });
}

// ---------------------------------------------------------------------------
// Splits

export interface SplitPart {
  amount_cents: number;
  category_id: string;
  note?: string | null;
}

/** A split child as stored in `changes`, enough to put it back exactly. */
interface SplitChild {
  id: string;
  account_id: string;
  source: string;
  external_id: string;
  pending: number;
  posted_date: string;
  authorized_date: string | null;
  amount_cents: number;
  currency: string;
  description_raw: string;
  merchant_raw: string | null;
  merchant_id: string | null;
  category_id: string | null;
  category_source: string | null;
  parent_id: string;
  note: string | null;
  reviewed_at: string | null;
  created_at: string;
  updated_at: string;
}

const CHILD_COLUMNS = [
  "id",
  "account_id",
  "source",
  "external_id",
  "pending",
  "posted_date",
  "authorized_date",
  "amount_cents",
  "currency",
  "description_raw",
  "merchant_raw",
  "merchant_id",
  "category_id",
  "category_source",
  "parent_id",
  "note",
  "reviewed_at",
  "created_at",
  "updated_at",
] as const;

async function childrenOf(db: SqlDriver, parentId: string): Promise<SplitChild[]> {
  return db.all<SplitChild>(
    `SELECT ${CHILD_COLUMNS.join(", ")} FROM transactions WHERE parent_id = ? AND removed_at IS NULL ORDER BY external_id`,
    [parentId],
  );
}

async function insertChild(db: SqlDriver, c: SplitChild): Promise<void> {
  await db.run(
    `INSERT INTO transactions (${CHILD_COLUMNS.join(", ")}) VALUES (${CHILD_COLUMNS.map(() => "?").join(", ")})`,
    CHILD_COLUMNS.map((k) => c[k]),
  );
}

async function removeChildren(db: SqlDriver, parentId: string): Promise<void> {
  await db.run("DELETE FROM transaction_tags WHERE transaction_id IN (SELECT id FROM transactions WHERE parent_id = ?)", [parentId]);
  await db.run("DELETE FROM transactions WHERE parent_id = ?", [parentId]);
}

/**
 * Split one transaction into parts that each carry their own category, such
 * as one store receipt that was half groceries and half household. The parts
 * must add up to the original amount, to the cent. The original stays, marked
 * as split, and drops out of every total; the parts take its place. An empty
 * `parts` list removes a split. Undo puts back whatever was there before.
 */
export async function splitTransaction(
  deps: Deps,
  id: string,
  parts: SplitPart[],
  actor: Actor = "user",
): Promise<EditResult & { children: string[] }> {
  const { db } = deps;
  return inBatch(deps, actor, "split_transaction", async (batch) => {
    const parent = await first<{
      account_id: string;
      source: string;
      external_id: string;
      pending: number;
      posted_date: string;
      authorized_date: string | null;
      amount_cents: number;
      currency: string;
      description_raw: string;
      merchant_raw: string | null;
      merchant_id: string | null;
      parent_id: string | null;
      removed_at: string | null;
      transfer_group_id: string | null;
    }>(db, "SELECT * FROM transactions WHERE id = ?", [id]);
    if (!parent || parent.removed_at) throw new NotFound(`No transaction with id ${id}`);
    if (parent.parent_id) throw new InvalidInput("That is already one part of a split; split the original instead");
    if (parent.transfer_group_id) throw new InvalidInput("A transfer can't be split; unpair it first");
    if (parts.length === 1) throw new InvalidInput("A split needs at least two parts");
    if (parts.length > 20) throw new InvalidInput("At most 20 parts");
    let sum = 0;
    for (const part of parts) {
      if (!Number.isInteger(part.amount_cents) || part.amount_cents === 0) throw new InvalidInput("Each part needs a whole, non-zero number of cents");
      if (Math.sign(part.amount_cents) !== Math.sign(parent.amount_cents)) throw new InvalidInput("Each part must have the same sign as the original");
      if (typeof part.note === "string" && part.note.length > 2000) throw new InvalidInput("A note can be at most 2,000 characters");
      await requireCategory(db, part.category_id);
      sum += part.amount_cents;
    }
    if (parts.length && sum !== parent.amount_cents) {
      throw new InvalidInput(`The parts add up to ${sum} cents but the transaction is ${parent.amount_cents}`);
    }

    const before = await childrenOf(db, id);
    if (before.length === 0 && parts.length === 0) throw new InvalidInput("That transaction isn't split");
    await removeChildren(db, id);
    const now = deps.now().toISOString();
    const source = actor === "claude" ? "claude" : "manual";
    for (const [i, part] of parts.entries()) {
      await insertChild(db, {
        id: deps.newId(),
        account_id: parent.account_id,
        source: "manual",
        external_id: `${parent.external_id}#split-${batch.id}-${i + 1}`,
        pending: parent.pending,
        posted_date: parent.posted_date,
        authorized_date: parent.authorized_date,
        amount_cents: part.amount_cents,
        currency: parent.currency,
        description_raw: parent.description_raw,
        merchant_raw: parent.merchant_raw,
        merchant_id: parent.merchant_id,
        category_id: part.category_id,
        category_source: source,
        parent_id: id,
        note: part.note?.trim() || null,
        // Splitting is a decision about the charge, so the parts don't wait in Review.
        reviewed_at: now,
        created_at: now,
        updated_at: now,
      });
    }
    await db.run("UPDATE transactions SET is_split_parent = ?, updated_at = ? WHERE id = ?", [parts.length ? 1 : 0, now, id]);
    const after = await childrenOf(db, id);
    await log(deps, batch, "split", id, { children: before }, { children: after });
    await settle(deps);
    return { ...done(batch), children: after.map((c) => c.id) };
  });
}

// ---------------------------------------------------------------------------
// Budgets, recurring series and alerts (M6)

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

interface BudgetSnapshot {
  id: string;
  category_id: string;
  month: string | null;
  amount_cents: number;
  rollover: number;
  since_month: string | null;
}

async function budgetRow(db: SqlDriver, categoryId: string, month: string | null): Promise<BudgetSnapshot | undefined> {
  return first<BudgetSnapshot>(
    db,
    `SELECT id, category_id, month, amount_cents, rollover, since_month FROM budgets
     WHERE category_id = ? AND ${month === null ? "month IS NULL" : "month = ?"}`,
    month === null ? [categoryId] : [categoryId, month],
  );
}

async function writeBudget(db: SqlDriver, row: BudgetSnapshot | null, categoryId: string, month: string | null): Promise<void> {
  await db.run(`DELETE FROM budgets WHERE category_id = ? AND ${month === null ? "month IS NULL" : "month = ?"}`, month === null ? [categoryId] : [categoryId, month]);
  if (row) {
    await db.run("INSERT INTO budgets (id, category_id, month, amount_cents, rollover, since_month) VALUES (?, ?, ?, ?, ?, ?)", [
      row.id,
      row.category_id,
      row.month,
      row.amount_cents,
      row.rollover,
      row.since_month,
    ]);
  }
}

export interface BudgetInput {
  category_id: string;
  /** `YYYY-MM` for one month, or null for the default that applies to every month without its own amount. */
  month: string | null;
  /** Whole cents, zero or more. Null removes the budget. */
  amount_cents: number | null;
  /** Carry what's left (or overspent) into the next month. Left out, it stays as it was; a month's first own amount takes the default's setting. */
  rollover?: boolean;
  /** With the default: a month whose own amount comes off in the same edit, so the new default shows there too. */
  clear_month?: string;
}

/** Set, change or remove one category's budget for a month or as the default. */
export async function setBudget(
  deps: Deps,
  input: BudgetInput,
  options: { actor?: Actor; tool?: string } = {},
): Promise<EditResult & { budget: BudgetSnapshot | null }> {
  const { db } = deps;
  const category = await first<{ kind: string }>(db, "SELECT kind FROM categories WHERE id = ?", [input.category_id]);
  if (!category) throw new InvalidInput(`Unknown category: ${input.category_id}`);
  if (category.kind !== "expense") throw new InvalidInput("Budgets are for spending categories only");
  if (input.month !== null && !MONTH.test(input.month)) throw new InvalidInput("month must look like 2026-11, or be null for the default");
  if (input.amount_cents !== null && (!Number.isInteger(input.amount_cents) || input.amount_cents < 0)) {
    throw new InvalidInput("amount_cents must be a whole number of cents, zero or more");
  }
  if (input.clear_month !== undefined && (input.month !== null || !MONTH.test(input.clear_month))) {
    throw new InvalidInput("clear_month goes with the default budget, and must look like 2026-11");
  }
  const thisMonth = localDate(deps.now()).slice(0, 7);
  return inBatch(deps, options.actor ?? "user", options.tool ?? "set_budget", async (batch) => {
    const own = input.clear_month ? await budgetRow(db, input.category_id, input.clear_month) : undefined;
    const before = (await budgetRow(db, input.category_id, input.month)) ?? null;
    let after: BudgetSnapshot | null = null;
    if (input.amount_cents !== null) {
      // Rollover counts from the month the category's budget was first set.
      const earliest = await first<{ since: string | null }>(db, "SELECT MIN(since_month) AS since FROM budgets WHERE category_id = ?", [
        input.category_id,
      ]);
      const sinceNew = input.month ?? thisMonth;
      const inherited = before ?? (input.month ? await budgetRow(db, input.category_id, null) : undefined);
      after = {
        id: before?.id ?? deps.newId(),
        category_id: input.category_id,
        month: input.month,
        amount_cents: input.amount_cents,
        rollover: input.rollover === undefined ? (inherited?.rollover ?? 0) : input.rollover ? 1 : 0,
        since_month: before?.since_month ?? (earliest?.since && earliest.since < sinceNew ? earliest.since : sinceNew),
      };
    }
    if (own) {
      await writeBudget(db, null, input.category_id, own.month);
      await log(deps, batch, "budget", `${input.category_id}|${own.month}`, own, null);
    }
    if (JSON.stringify(before) === JSON.stringify(after)) return { ...done(batch), budget: after };
    await writeBudget(db, after, input.category_id, input.month);
    await log(deps, batch, "budget", `${input.category_id}|${input.month ?? "default"}`, before, after);
    return { ...done(batch), budget: after };
  });
}

interface SeriesSnapshot {
  status: string;
  status_set_by: string | null;
  is_subscription: number;
  subscription_set_by: string | null;
}

async function seriesSnapshot(db: SqlDriver, id: string): Promise<SeriesSnapshot | undefined> {
  return first<SeriesSnapshot>(db, "SELECT status, status_set_by, is_subscription, subscription_set_by FROM recurring_series WHERE id = ?", [id]);
}

export interface RecurringPatch {
  /** `ignored` hides it and stops its alerts; `ended` says it was cancelled; `active` hands the status back to detection. */
  status?: "active" | "ended" | "ignored";
  /** Whether it's a subscription (as opposed to a bill). */
  is_subscription?: boolean;
}

/** Mark a recurring series ignored, ended or a subscription. What a person sets here, detection never overrides. */
export async function updateRecurring(
  deps: Deps,
  id: string,
  patch: RecurringPatch,
  options: { actor?: Actor; tool?: string } = {},
): Promise<EditResult> {
  const { db } = deps;
  if (patch.status !== undefined && !["active", "ended", "ignored"].includes(patch.status)) {
    throw new InvalidInput("status must be active, ended or ignored");
  }
  const actor = options.actor ?? "user";
  return inBatch(deps, actor, options.tool ?? "update_recurring", async (batch) => {
    const before = await seriesSnapshot(db, id);
    if (!before) throw new NotFound(`No recurring series with id ${id}`);
    const after: SeriesSnapshot = { ...before };
    if (patch.status !== undefined) {
      after.status = patch.status;
      after.status_set_by = patch.status === "active" ? null : actor;
    }
    if (patch.is_subscription !== undefined) {
      after.is_subscription = patch.is_subscription ? 1 : 0;
      after.subscription_set_by = actor;
    }
    if (JSON.stringify(before) === JSON.stringify(after)) return done(batch);
    await db.run("UPDATE recurring_series SET status = ?, status_set_by = ?, is_subscription = ?, subscription_set_by = ? WHERE id = ?", [
      after.status,
      after.status_set_by,
      after.is_subscription,
      after.subscription_set_by,
      id,
    ]);
    await log(deps, batch, "recurring", id, before, after);
    await settle(deps);
    return done(batch);
  });
}

/** Dismiss alerts. A dismissed alert never comes back for the same reason. */
export async function dismissAlerts(deps: Deps, ids: string[], options: { actor?: Actor; tool?: string } = {}): Promise<EditResult & { dismissed: number }> {
  const { db } = deps;
  if (ids.length === 0) throw new InvalidInput("ids must list at least one alert");
  return inBatch(deps, options.actor ?? "user", options.tool ?? "dismiss_alert", async (batch) => {
    const now = deps.now().toISOString();
    let dismissed = 0;
    for (const id of ids) {
      const row = await first<{ dismissed_at: string | null }>(db, "SELECT dismissed_at FROM alerts WHERE id = ?", [id]);
      if (!row) throw new NotFound(`No alert with id ${id}`);
      if (row.dismissed_at) continue;
      await db.run("UPDATE alerts SET dismissed_at = ? WHERE id = ?", [now, id]);
      await log(deps, batch, "alert", id, { dismissed_at: null }, { dismissed_at: now });
      dismissed++;
    }
    return { ...done(batch), dismissed };
  });
}

// ---------------------------------------------------------------------------
// Undo

export interface UndoResult {
  /** `changes` rows reversed. */
  undone: string[];
  /** Rows left alone, with why: usually something else changed them since. */
  skipped: { change_id: string; reason: string }[];
}

interface ChangeRow {
  id: string;
  entity: string;
  entity_id: string;
  before: string | null;
  after: string | null;
  undone_at: string | null;
}

/** Fields that show a person's intent. If one moved since the change, undoing would clobber newer work. */
const INTENT: (keyof Snapshot)[] = [
  "category_id",
  "category_source",
  "note",
  "claude_note",
  "for_claude_at",
  "flag",
  "excluded",
  "reviewed_at",
  "transfer_group_id",
  "tags",
];
const RESTORABLE: (keyof Snapshot)[] = [
  "category_id",
  "category_source",
  "rule_id",
  "needs_review",
  "note",
  "claude_note",
  "for_claude_at",
  "flag",
  "reviewed_at",
  "review_reasons",
  "excluded",
  "transfer_group_id",
];

/**
 * Reverse a change, or every change in a batch, newest first. Takes a
 * `changes` id or a `batch_id`. A row that something else has changed since
 * is skipped and reported, never overwritten.
 */
export async function undo(deps: Deps, changeOrBatchId: string): Promise<UndoResult> {
  const { db } = deps;
  return db.transaction(async () => {
    const one = await first<{ batch_id: string | null }>(db, "SELECT batch_id FROM changes WHERE id = ?", [changeOrBatchId]);
    const rows = await db.all<ChangeRow>(
      `SELECT id, entity, entity_id, before, after, undone_at FROM changes
       WHERE ${one ? "id = ?" : "batch_id = ?"} ORDER BY rowid DESC`,
      [changeOrBatchId],
    );
    if (rows.length === 0) throw new NotFound(`No change or batch with id ${changeOrBatchId}`);
    const result: UndoResult = { undone: [], skipped: [] };
    const now = deps.now().toISOString();
    for (const row of rows) {
      const reason = row.undone_at ? "already undone" : await reverseChange(deps, row, now);
      if (reason) {
        result.skipped.push({ change_id: row.id, reason });
        continue;
      }
      await db.run("UPDATE changes SET undone_at = ? WHERE id = ?", [now, row.id]);
      result.undone.push(row.id);
    }
    await db.run(
      `DELETE FROM transfer_groups WHERE id NOT IN (
         SELECT transfer_group_id FROM transactions WHERE transfer_group_id IS NOT NULL)`,
    );
    if (result.undone.length) await settle(deps);
    return result;
  });
}

const REPLACED = "the bank has sent this charge itself since, and its row replaced the file's; change that one instead";

/** A file's row gave way to the bank's own (sync/backfill.ts), and the edits moved with it. */
async function replacedByBank(db: SqlDriver, id: string): Promise<boolean> {
  return Boolean(await first(db, "SELECT 1 FROM transactions WHERE id = ? AND source = 'file' AND removed_at IS NOT NULL", [id]));
}

/** The row a change belongs to now: a pending charge's work moves to the row that posts in its place. */
async function rowNow(db: SqlDriver, id: string): Promise<string> {
  const posted = await first<{ id: string }>(
    db,
    `SELECT p.id FROM transactions t JOIN transactions p ON p.account_id = t.account_id AND p.pending_external_id = t.external_id AND p.id != t.id
     WHERE t.id = ? AND t.removed_at IS NOT NULL AND p.removed_at IS NULL`,
    [id],
  );
  return posted?.id ?? id;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** What each of those is called when an undo leaves it alone. */
const INTENT_NAME: Record<string, string> = {
  category_id: "the category",
  category_source: "the category",
  note: "the note",
  claude_note: "Claude's note",
  for_claude_at: "the hand-over to Claude",
  flag: "the flag",
  excluded: "whether it counts",
  reviewed_at: "whether it's reviewed",
  transfer_group_id: "the transfer",
  tags: "the tags",
};

/** The parts of a rule a person sets. Hit counts move on their own. */
const ruleContent = (r: Rule) => ({ priority: r.priority, enabled: r.enabled, match: r.match, actions: r.actions });

/** Put one entity back. Returns why not, or null when done. */
async function reverseChange(deps: Deps, row: ChangeRow, now: string): Promise<string | null> {
  const { db } = deps;
  const before = row.before ? JSON.parse(row.before) : null;
  const after = row.after ? JSON.parse(row.after) : null;
  switch (row.entity) {
    case "transaction": {
      const id = await rowNow(db, row.entity_id);
      const current = await snapshot(db, id);
      if (!current || !before) return "the transaction no longer exists";
      if (await replacedByBank(db, id)) return REPLACED;
      // Only what this change touched is checked and put back; the rest may have moved on since.
      const touched = (key: string) => key in before && !(after && key in after && same(before[key], after[key]));
      const byHand = current.category_source === "manual" || current.category_source === "claude";
      for (const key of INTENT) {
        if (!after || !(key in after) || !touched(key) || same(current[key], after[key])) continue;
        // A category that a rule or the bank moved since isn't anyone's newer work.
        if ((key === "category_id" || key === "category_source") && !byHand) continue;
        return `${INTENT_NAME[key]} was changed again afterwards`;
      }
      if (before.transfer_group_id && touched("transfer_group_id")) {
        await db.run("INSERT OR IGNORE INTO transfer_groups (id, kind) VALUES (?, ?)", [
          before.transfer_group_id,
          before.transfer_kind ?? "internal_transfer",
        ]);
      }
      const keys = RESTORABLE.filter(touched);
      const values = keys.map((k): SqlValue => (k === "review_reasons" ? (before[k] ? JSON.stringify(before[k]) : null) : before[k]));
      await db.run(`UPDATE transactions SET ${[...keys.map((k) => `${k} = ?`), "updated_at = ?"].join(", ")} WHERE id = ?`, [...values, now, id]);
      if (touched("tags")) await writeTags(deps, id, before.tags as string[]);
      return null;
    }
    case "split": {
      const id = await rowNow(db, row.entity_id);
      const parent = await first<{ is_split_parent: number }>(db, "SELECT is_split_parent FROM transactions WHERE id = ?", [id]);
      if (!parent) return "the transaction no longer exists";
      if (await replacedByBank(db, id)) return REPLACED;
      const children = await db.all<{ id: string }>("SELECT id FROM transactions WHERE parent_id = ?", [id]);
      const expected = ((after?.children ?? []) as SplitChild[]).map((c) => c.id).sort();
      if (JSON.stringify(children.map((c) => c.id).sort()) !== JSON.stringify(expected)) return "the split was changed again afterwards";
      await removeChildren(db, id);
      const restore = (before?.children ?? []) as SplitChild[];
      for (const child of restore) await insertChild(db, { ...child, parent_id: id });
      await db.run("UPDATE transactions SET is_split_parent = ?, updated_at = ? WHERE id = ?", [restore.length ? 1 : 0, now, id]);
      // The bank may have changed the amount or removed the charge since those parts were made.
      await followOriginal(db, id, now);
      return null;
    }
    case "merchant": {
      const current = await first<{ default_category_id: string | null }>(
        db,
        "SELECT default_category_id FROM merchants WHERE id = ?",
        [row.entity_id],
      );
      if (!current) return "the merchant no longer exists";
      if (current.default_category_id !== (after?.default_category_id ?? null)) return "the merchant's default was changed again afterwards";
      await db.run("UPDATE merchants SET default_category_id = ? WHERE id = ?", [before?.default_category_id ?? null, row.entity_id]);
      return null;
    }
    case "rule": {
      const current = await getRule(db, row.entity_id);
      if (before === null && !current) return "the rule is already gone";
      if (current && after && !same(ruleContent(current), ruleContent(after as Rule))) return "the rule was changed again afterwards";
      if (before === null) {
        await db.run("UPDATE transactions SET rule_id = NULL WHERE rule_id = ?", [row.entity_id]);
        await db.run("DELETE FROM rules WHERE id = ?", [row.entity_id]);
      } else if (current) {
        await db.run("UPDATE rules SET priority = ?, enabled = ?, match = ?, actions = ? WHERE id = ?", [
          before.priority,
          before.enabled ? 1 : 0,
          JSON.stringify(before.match),
          JSON.stringify(before.actions),
          row.entity_id,
        ]);
      } else {
        await insertRule(db, before as Rule);
      }
      return null;
    }
    case "budget": {
      const [categoryId, which] = row.entity_id.split("|") as [string, string];
      const month = which === "default" ? null : which;
      const current = (await budgetRow(db, categoryId, month)) ?? null;
      if (JSON.stringify(current) !== JSON.stringify(after)) return "the budget was changed again afterwards";
      await writeBudget(db, before as BudgetSnapshot | null, categoryId, month);
      return null;
    }
    case "recurring": {
      const current = await seriesSnapshot(db, row.entity_id);
      if (!current) return "the recurring series no longer exists";
      if (JSON.stringify(current) !== JSON.stringify(after)) return "the series was changed again afterwards";
      const b = before as SeriesSnapshot;
      await db.run("UPDATE recurring_series SET status = ?, status_set_by = ?, is_subscription = ?, subscription_set_by = ? WHERE id = ?", [
        b.status,
        b.status_set_by,
        b.is_subscription,
        b.subscription_set_by,
        row.entity_id,
      ]);
      return null;
    }
    case "alert": {
      const current = await first<{ dismissed_at: string | null }>(db, "SELECT dismissed_at FROM alerts WHERE id = ?", [row.entity_id]);
      if (!current) return "the alert no longer exists";
      if (current.dismissed_at !== (after?.dismissed_at ?? null)) return "the alert was changed again afterwards";
      await db.run("UPDATE alerts SET dismissed_at = ? WHERE id = ?", [before?.dismissed_at ?? null, row.entity_id]);
      return null;
    }
    case "row":
      return reverseRow(deps, row);
    default:
      return `changes to a ${row.entity} can't be undone`;
  }
}

// ---------------------------------------------------------------------------
// Net worth and investments (M7): account settings, manual accounts and
// balances, security classes, equity grants and net worth snapshots. Each
// edit is a row change, logged with the columns it touched, so undo puts
// exactly those columns back.

type Row = Record<string, SqlValue>;

/** Tables a row change may touch. */
const ROW_TABLES = new Set([
  "accounts",
  "balances",
  "securities",
  "equity_grants",
  "equity_vests",
  "net_worth_snapshots",
  "owners",
  "settings",
  "scenarios",
  "benefits",
  "benefit_uses",
  "facts",
  "findings",
  "gifts",
  "orders",
  "order_items",
  "order_refunds",
  "receipt_links",
  "bills",
]);

const ACCOUNT_COLUMNS = [
  "connection_id",
  "owner_id",
  "plaid_account_id",
  "name",
  "official_name",
  "mask",
  "type",
  "subtype",
  "tax_treatment",
  "tax_treatment_set_by",
  "currency",
  "feed",
  "include_in_net_worth",
  "closed_at",
  "created_at",
  "hidden",
  "tax_split",
];
const GRANT_COLUMNS = ["owner_id", "kind", "ticker", "grant_date", "label", "details", "created_at", "updated_at"];
const VEST_COLUMNS = [
  "grant_id",
  "date",
  "shares",
  "fmv_cents",
  "income_cents",
  "federal_tax_cents",
  "medicare_tax_cents",
  "ss_tax_cents",
  "state_tax_cents",
  "other_tax_cents",
  "total_tax_cents",
  "shares_withheld",
  "net_shares",
  "broker",
  "document_id",
  "created_at",
];

function where(key: Row): { sql: string; values: SqlValue[] } {
  const cols = Object.keys(key);
  return { sql: cols.map((c) => `${c} = ?`).join(" AND "), values: cols.map((c) => key[c] ?? null) };
}

async function readRow(db: SqlDriver, table: string, key: Row, cols: string[]): Promise<Row | null> {
  const w = where(key);
  return (await first<Row>(db, `SELECT ${cols.join(", ")} FROM ${table} WHERE ${w.sql}`, w.values)) ?? null;
}

async function writeRow(db: SqlDriver, table: string, key: Row, cols: string[], values: Row | null): Promise<void> {
  const w = where(key);
  const exists = await first<{ n: number }>(db, `SELECT 1 AS n FROM ${table} WHERE ${w.sql}`, w.values);
  if (values === null) {
    // Its matches are worked out from it, so they go with it.
    if (exists && table === "orders") await releaseOrder(db, key.id as string);
    if (exists) await db.run(`DELETE FROM ${table} WHERE ${w.sql}`, w.values);
    return;
  }
  if (exists) {
    await db.run(`UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE ${w.sql}`, [...cols.map((c) => values[c] ?? null), ...w.values]);
  } else {
    const all = [...Object.keys(key), ...cols];
    await db.run(`INSERT INTO ${table} (${all.join(", ")}) VALUES (${all.map(() => "?").join(", ")})`, [
      ...Object.keys(key).map((c) => key[c] ?? null),
      ...cols.map((c) => values[c] ?? null),
    ]);
  }
}

/** Set a row's columns (or delete it with null), and log it. Returns whether anything changed. */
async function changeRow(deps: Deps, batch: Batch, table: string, key: Row, cols: string[], next: Row | null): Promise<boolean> {
  if (!ROW_TABLES.has(table)) throw new Error(`Row changes to ${table} aren't allowed`);
  const before = await readRow(deps.db, table, key, cols);
  const after = next === null ? null : Object.fromEntries(cols.map((c) => [c, next[c] ?? null]));
  if (JSON.stringify(before) === JSON.stringify(after)) return false;
  await writeRow(deps.db, table, key, cols, after);
  await log(deps, batch, "row", JSON.stringify({ table, key, cols }), before, after);
  return true;
}

/** One logged row change, for modules outside this file (the advisor's facts and findings). */
export type RowChange = (table: string, key: Row, cols: string[], next: Row | null) => Promise<boolean>;

/** Logged, undoable row changes in one batch, for modules outside this file. */
export async function editRows<T extends object>(deps: Deps, actor: Actor, tool: string, work: (change: RowChange) => Promise<T>): Promise<T & EditResult> {
  return inBatch(deps, actor, tool, async (batch) => {
    const out = await work((table, key, cols, next) => changeRow(deps, batch, table, key, cols, next));
    return { ...out, ...done(batch) };
  });
}

async function reverseRow(deps: Deps, row: ChangeRow): Promise<string | null> {
  const { table, key, cols } = JSON.parse(row.entity_id) as { table: string; key: Row; cols: string[] };
  if (!ROW_TABLES.has(table)) return `changes to ${table} can't be undone`;
  const current = await readRow(deps.db, table, key, cols);
  if (table in MOVING) return reverseMoving(deps, table, key, current, row);
  if (table in RECEIPT_ID && (await receiptChangedSince(deps.db, row, RECEIPT_ID[table]!))) return "the receipt was changed again afterwards";
  if (JSON.stringify(current) !== (row.after ?? "null")) return `the ${table.replace(/_/g, " ").replace(/s$/, "")} was changed again afterwards`;
  try {
    await writeRow(deps.db, table, key, cols, row.before ? (JSON.parse(row.before) as Row) : null);
  } catch (err) {
    // An owner another account now uses, say: leave it rather than break the link.
    if (err instanceof Error && /FOREIGN KEY/i.test(err.message)) return `the ${table.replace(/_/g, " ").replace(/s$/, "")} is still in use`;
    throw err;
  }
  return null;
}

/** A receipt is a row with rows of its own. Which column of each names it. */
const RECEIPT_ID: Record<string, string> = { orders: "id", order_items: "order_id", order_refunds: "order_id" };

/**
 * Whether a later save changed any part of the receipt this row belongs to. An
 * item that save left as it was looks untouched, but it's part of the newer receipt.
 */
async function receiptChangedSince(db: SqlDriver, row: ChangeRow, idColumn: string): Promise<boolean> {
  const { key } = JSON.parse(row.entity_id) as { key: Row };
  const values = JSON.parse((row.after ?? row.before)!) as Row;
  // The ids of its items and refunds begin with its own.
  const receipt = `"key":{"id":"${key[idColumn] ?? values[idColumn]}`;
  const later = await first(
    db,
    `SELECT 1 FROM changes c JOIN changes x ON x.id = ? WHERE c.rowid > x.rowid AND c.batch_id IS NOT x.batch_id AND c.undone_at IS NULL
       AND c.entity = 'row' AND instr(c.entity_id, ?) > 0 LIMIT 1`,
    [row.id, receipt],
  );
  return later !== undefined;
}

/**
 * Rows the hub itself keeps up to date: a watcher rewrites a finding's wording,
 * and a gift finds its charge. So only what a change touched is checked and put
 * back, and these columns don't stop a new row from being taken away again.
 */
const MOVING: Record<string, readonly string[]> = { findings: [], gifts: ["transaction_id"] };

async function reverseMoving(deps: Deps, table: string, key: Row, current: Row | null, row: ChangeRow): Promise<string | null> {
  const before = row.before ? (JSON.parse(row.before) as Row) : null;
  const after = row.after ? (JSON.parse(row.after) as Row) : null;
  const changed = `the ${table.replace(/s$/, "")} was changed again afterwards`;
  if (!before || !after) {
    // Added or removed: the whole row has to be as it was left.
    const differs = after ? !current || Object.keys(after).some((c) => c !== "updated_at" && !MOVING[table]!.includes(c) && !same(current[c], after[c])) : current !== null;
    if (differs) return changed;
    await writeRow(deps.db, table, key, Object.keys(before ?? after ?? {}), before);
    return null;
  }
  const touched = Object.keys(before).filter((c) => c !== "updated_at" && !same(before[c], after[c]));
  if (!current || touched.some((c) => !same(current[c], after[c]))) return changed;
  await writeRow(deps.db, table, key, [...touched, "updated_at"], { ...before, updated_at: deps.now().toISOString() });
  return null;
}

const ACCOUNT_TYPES = new Set(["depository", "credit", "investment", "loan", "property", "other"]);

/** Find an owner by name, or add one. */
async function ownerFor(deps: Deps, batch: Batch, name: string): Promise<string> {
  const trimmed = name.trim();
  if (!trimmed) throw new InvalidInput("owner name can't be empty");
  const found = await first<{ id: string }>(deps.db, "SELECT id FROM owners WHERE LOWER(name) = LOWER(?)", [trimmed]);
  if (found) return found.id;
  const id = deps.newId();
  await changeRow(deps, batch, "owners", { id }, ["name"], { name: trimmed });
  return id;
}

/** Debts are stored negative. A positive amount for a loan or card means what's owed. */
function signed(type: string, cents: number): number {
  if (!Number.isInteger(cents)) throw new InvalidInput("balance_cents must be a whole number of cents");
  return (type === "loan" || type === "credit") && cents > 0 ? -cents : cents;
}

export interface AccountPatch {
  tax_treatment?: TaxTreatment;
  include_in_net_worth?: boolean;
  /** Keep it out of lists and pickers (it still counts toward net worth if included). */
  hidden?: boolean;
  /** Whose account it is; a new name adds an owner. */
  owner_name?: string;
  /** Manual accounts only. */
  name?: string;
  /** Manual accounts only: close it (it leaves net worth, its history stays). */
  closed?: boolean;
}

/** Change how an account is treated: tax treatment, whether it counts, whose it is. */
export async function updateAccount(deps: Deps, id: string, patch: AccountPatch, options: { actor?: Actor; tool?: string } = {}): Promise<EditResult> {
  const { db } = deps;
  const current = await readRow(db, "accounts", { id }, ACCOUNT_COLUMNS);
  if (!current) throw new NotFound(`No account with id ${id}`);
  if (patch.tax_treatment !== undefined && !(TAX_TREATMENTS as readonly string[]).includes(patch.tax_treatment)) {
    throw new InvalidInput(`tax_treatment must be one of ${TAX_TREATMENTS.join(", ")}`);
  }
  if ((patch.name !== undefined || patch.closed !== undefined) && current.feed !== "manual") {
    throw new InvalidInput("Only manual accounts can be renamed or closed here");
  }
  const actor = options.actor ?? "user";
  return inBatch(deps, actor, options.tool ?? "update_account", async (batch) => {
    const next: Row = { ...current };
    if (patch.tax_treatment !== undefined) {
      next.tax_treatment = patch.tax_treatment;
      next.tax_treatment_set_by = actor;
    }
    if (patch.include_in_net_worth !== undefined) next.include_in_net_worth = patch.include_in_net_worth ? 1 : 0;
    if (patch.hidden !== undefined) next.hidden = patch.hidden ? 1 : 0;
    if (patch.owner_name !== undefined) next.owner_id = await ownerFor(deps, batch, patch.owner_name);
    if (patch.name !== undefined) {
      if (!patch.name.trim()) throw new InvalidInput("name can't be empty");
      next.name = patch.name.trim();
    }
    if (patch.closed !== undefined) next.closed_at = patch.closed ? localDate(deps.now()) : null;
    await changeRow(deps, batch, "accounts", { id }, ACCOUNT_COLUMNS, next);
    return done(batch);
  });
}

export interface TaxSplitInput {
  /** Cents under each treatment, as the plan's "balance by source" page shows them. Omit a part that is zero. */
  roth_cents?: number;
  traditional_cents?: number;
  /** When those amounts were read; today by default. */
  as_of?: string;
}

/**
 * Say how an investment account divides between Roth and pre-tax money
 * (a 401(k) with both). Net worth and allocation then divide the live
 * balance in those proportions until the next update. `null` clears it.
 */
export async function setTaxSplit(
  deps: Deps,
  accountId: string,
  input: TaxSplitInput | null,
  options: { actor?: Actor; tool?: string } = {},
): Promise<EditResult> {
  const current = await readRow(deps.db, "accounts", { id: accountId }, ACCOUNT_COLUMNS);
  if (!current) throw new NotFound(`No account with id ${accountId}`);
  if (current.type !== "investment") throw new InvalidInput("Only investment accounts take a tax split");
  let text: string | null = null;
  if (input) {
    const roth = input.roth_cents ?? 0;
    const traditional = input.traditional_cents ?? 0;
    for (const v of [roth, traditional]) {
      if (!Number.isInteger(v) || v < 0) throw new InvalidInput("Split amounts are whole cents, zero or more");
    }
    if (roth + traditional <= 0) throw new InvalidInput("Give at least one amount above zero");
    const asOf = input.as_of ?? localDate(deps.now());
    if (!isDay(asOf)) throw new InvalidInput("as_of must look like 2026-11-21");
    if (asOf > localDate(deps.now())) throw new InvalidInput("as_of can't be in the future");
    const parts: Record<string, number> = {};
    if (roth > 0) parts.roth = roth;
    if (traditional > 0) parts.traditional = traditional;
    text = JSON.stringify({ as_of: asOf, parts });
  }
  return inBatch(deps, options.actor ?? "user", options.tool ?? "set_tax_split", async (batch) => {
    await changeRow(deps, batch, "accounts", { id: accountId }, ACCOUNT_COLUMNS, { ...current, tax_split: text });
    return done(batch);
  });
}

export interface ManualAccountInput {
  name: string;
  type: "depository" | "credit" | "investment" | "loan" | "property" | "other";
  /** e.g. home, vehicle, mortgage, student, fsa. */
  subtype?: string | null;
  tax_treatment?: TaxTreatment;
  /** Worth to the owner; a positive amount for a loan or card is what's owed. */
  balance_cents: number;
  as_of?: string;
  owner_name?: string;
}

/** Add an account no bank feeds: a house, a car, a loan, an FSA. Its balance is entered by hand. */
export async function createManualAccount(
  deps: Deps,
  input: ManualAccountInput,
  options: { actor?: Actor; tool?: string } = {},
): Promise<EditResult & { account_id: string }> {
  if (!input.name?.trim()) throw new InvalidInput("name is required");
  if (!ACCOUNT_TYPES.has(input.type)) throw new InvalidInput(`type must be one of ${[...ACCOUNT_TYPES].join(", ")}`);
  if (input.tax_treatment !== undefined && !(TAX_TREATMENTS as readonly string[]).includes(input.tax_treatment)) {
    throw new InvalidInput(`tax_treatment must be one of ${TAX_TREATMENTS.join(", ")}`);
  }
  const asOf = input.as_of ?? localDate(deps.now());
  if (!isDay(asOf)) throw new InvalidInput("as_of must look like 2026-11-21");
  if (asOf > localDate(deps.now())) throw new InvalidInput("as_of can't be in the future");
  const cents = signed(input.type, input.balance_cents);
  const actor = options.actor ?? "user";
  return inBatch(deps, actor, options.tool ?? "add_manual_account", async (batch) => {
    const id = deps.newId();
    const owner = input.owner_name ? await ownerFor(deps, batch, input.owner_name) : DEFAULT_OWNER_ID;
    await changeRow(deps, batch, "accounts", { id }, ACCOUNT_COLUMNS, {
      connection_id: null,
      owner_id: owner,
      plaid_account_id: null,
      name: input.name.trim(),
      official_name: null,
      mask: null,
      type: input.type,
      subtype: input.subtype?.trim() || null,
      tax_treatment: input.tax_treatment ?? "none",
      tax_treatment_set_by: input.tax_treatment ? actor : null,
      currency: "USD",
      feed: "manual",
      include_in_net_worth: 1,
      closed_at: null,
      created_at: deps.now().toISOString(),
      hidden: 0,
      tax_split: null,
    });
    await changeRow(deps, batch, "balances", { account_id: id, as_of: asOf }, ["current_cents", "available_cents", "limit_cents", "source"], {
      current_cents: cents,
      source: "manual",
    });
    return { ...done(batch), account_id: id };
  });
}

/** Record a manual account's balance on a date (today by default). */
export async function setManualBalance(
  deps: Deps,
  accountId: string,
  balanceCents: number,
  asOf?: string,
  options: { actor?: Actor; tool?: string } = {},
): Promise<EditResult> {
  const account = await first<{ type: string; feed: string }>(deps.db, "SELECT type, feed FROM accounts WHERE id = ?", [accountId]);
  if (!account) throw new NotFound(`No account with id ${accountId}`);
  if (account.feed !== "manual") throw new InvalidInput("Balances come from the bank for this account; only manual accounts take one by hand");
  const date = asOf ?? localDate(deps.now());
  if (!isDay(date)) throw new InvalidInput("as_of must look like 2026-11-21");
  // The newest date is the account's value, so one ahead of today would hide every balance entered after it.
  if (date > localDate(deps.now())) throw new InvalidInput("as_of can't be in the future");
  const cents = signed(account.type, balanceCents);
  return inBatch(deps, options.actor ?? "user", options.tool ?? "set_manual_balance", async (batch) => {
    await changeRow(deps, batch, "balances", { account_id: accountId, as_of: date }, ["current_cents", "available_cents", "limit_cents", "source"], {
      current_cents: cents,
      source: "manual",
    });
    return done(batch);
  });
}

/** Set a security's asset class by hand, or hand it back to the classifier with null. */
export async function setSecurityClass(
  deps: Deps,
  id: string,
  assetClass: AssetClass | null,
  options: { actor?: Actor; tool?: string } = {},
): Promise<EditResult> {
  const s = await first<{ ticker: string | null; name: string | null; type: string | null }>(deps.db, "SELECT ticker, name, type FROM securities WHERE id = ?", [id]);
  if (!s) throw new NotFound(`No security with id ${id}`);
  if (assetClass !== null && !ASSET_CLASSES.includes(assetClass)) throw new InvalidInput(`asset_class must be one of ${ASSET_CLASSES.join(", ")}`);
  const actor = options.actor ?? "user";
  return inBatch(deps, actor, options.tool ?? "set_security_class", async (batch) => {
    await changeRow(deps, batch, "securities", { id }, ["asset_class", "asset_class_set_by"], {
      asset_class: assetClass ?? classifySecurity(s.ticker, s.name, s.type),
      asset_class_set_by: assetClass === null ? null : actor,
    });
    return done(batch);
  });
}

export interface GrantSchedule {
  /** The first vest date. */
  start: string;
  /** Months between vests: 1, 3, 6 or 12. */
  every_months: number;
  count: number;
  total_shares?: number;
  total_value_cents?: number;
}

/** Even vests from a schedule: the remainder of shares or cents lands on the last vest. */
export function evenVests(s: GrantSchedule): Vest[] {
  if (!isDay(s.start)) throw new InvalidInput("schedule.start must look like 2027-02-15");
  if (!Number.isInteger(s.count) || s.count < 1 || s.count > 120) throw new InvalidInput("schedule.count must be 1 to 120");
  if (![1, 3, 6, 12].includes(s.every_months)) throw new InvalidInput("schedule.every_months must be 1, 3, 6 or 12");
  if (s.total_shares === undefined && s.total_value_cents === undefined) throw new InvalidInput("schedule needs total_shares or total_value_cents");
  const vests: Vest[] = [];
  for (let i = 0; i < s.count; i++) {
    const v: Vest = { date: addMonths(s.start, i * s.every_months) };
    if (s.total_shares !== undefined) {
      const each = Math.floor((s.total_shares / s.count) * 1000) / 1000;
      v.shares = i === s.count - 1 ? Math.round((s.total_shares - each * (s.count - 1)) * 1000) / 1000 : each;
    }
    if (s.total_value_cents !== undefined) {
      const each = Math.floor(s.total_value_cents / s.count);
      v.value_cents = i === s.count - 1 ? s.total_value_cents - each * (s.count - 1) : each;
    }
    vests.push(v);
  }
  return vests;
}

export interface GrantInput {
  /** Give an id to change a grant: only the fields given change. Leave it out to add one. */
  id?: string;
  /** kind, ticker and grant_date are needed to add a grant. */
  kind?: "rsu" | "espp";
  ticker?: string;
  grant_date?: string;
  /** null clears it. */
  label?: string | null;
  /** Either the vests themselves or an even schedule. Both replace every vest; an empty list clears them. */
  vests?: Vest[];
  schedule?: GrantSchedule;
  /** An ESPP offering: the market price on its first day and the plan's discount (0.15 at most). null clears either. */
  offering_fmv_cents?: number | null;
  discount_rate?: number | null;
  price_cents?: number | null;
  note?: string | null;
  owner_name?: string;
}

/** Add or change an RSU or ESPP grant and its vest schedule. */
export async function saveEquityGrant(deps: Deps, input: GrantInput, options: { actor?: Actor; tool?: string } = {}): Promise<EditResult & { grant_id: string }> {
  const existing = input.id ? await readRow(deps.db, "equity_grants", { id: input.id }, GRANT_COLUMNS) : null;
  if (input.id && !existing) throw new NotFound(`No equity grant with id ${input.id}`);
  const kind = input.kind ?? existing?.kind;
  const ticker = input.ticker ?? (existing?.ticker as string | undefined);
  const grantDate = input.grant_date ?? (existing?.grant_date as string | undefined);
  if (kind !== "rsu" && kind !== "espp") throw new InvalidInput("kind must be rsu or espp");
  if (!ticker?.trim()) throw new InvalidInput("ticker is required");
  if (!grantDate || !isDay(grantDate)) throw new InvalidInput("grant_date must look like 2026-11-15");
  const vests = input.vests ?? (input.schedule ? evenVests(input.schedule) : undefined);
  for (const v of vests ?? []) {
    if (!isDay(v.date)) throw new InvalidInput("each vest needs a date like 2027-02-15");
    if (v.shares === undefined && v.value_cents === undefined) throw new InvalidInput("each vest needs shares or value_cents");
    if (v.shares !== undefined && !(v.shares > 0)) throw new InvalidInput("vest shares must be more than 0");
    if (v.value_cents !== undefined && (!Number.isInteger(v.value_cents) || v.value_cents <= 0)) throw new InvalidInput("vest value_cents must be a whole number above 0");
    for (const k of ["fmv_cents", "paid_cents"] as const) {
      if (v[k] === undefined) continue;
      if (kind !== "espp") throw new InvalidInput(`vest ${k} is only for an ESPP purchase`);
      if (typeof v[k] !== "number" || !(v[k] > 0)) throw new InvalidInput(`vest ${k} must be cents a share, more than 0`);
    }
    if (v.fmv_cents !== undefined && v.paid_cents !== undefined && v.paid_cents > v.fmv_cents) throw new InvalidInput("paid_cents can't be more than fmv_cents, the market price that day");
  }
  if ((input.offering_fmv_cents != null || input.discount_rate != null) && kind !== "espp") throw new InvalidInput("offering_fmv_cents and discount_rate are only for an ESPP grant");
  if (input.offering_fmv_cents != null && !(typeof input.offering_fmv_cents === "number" && input.offering_fmv_cents > 0)) throw new InvalidInput("offering_fmv_cents must be cents a share, more than 0");
  // IRS Publication 525, "Option granted at a discount": the price is never under 85% of the market price.
  if (input.discount_rate != null && !(typeof input.discount_rate === "number" && input.discount_rate >= 0 && input.discount_rate <= 0.15)) throw new InvalidInput("discount_rate must be a fraction from 0 to 0.15");
  if (input.price_cents != null && (!Number.isInteger(input.price_cents) || input.price_cents <= 0)) throw new InvalidInput("price_cents must be a whole number above 0");
  return inBatch(deps, options.actor ?? "user", options.tool ?? "save_equity_grant", async (batch) => {
    const id = input.id ?? deps.newId();
    const now = deps.now().toISOString();
    const owner = input.owner_name ? await ownerFor(deps, batch, input.owner_name) : ((existing?.owner_id as string | undefined) ?? DEFAULT_OWNER_ID);
    // What isn't given stays, including everything read from an employer's export.
    const details: GrantDetails = existing ? (JSON.parse(existing.details as string) as GrantDetails) : { vests: [] };
    if (vests) details.vests = vests.map((v) => ({ date: v.date, ...(v.shares !== undefined ? { shares: v.shares } : {}), ...(v.value_cents !== undefined ? { value_cents: v.value_cents } : {}), ...(v.fmv_cents !== undefined ? { fmv_cents: v.fmv_cents } : {}), ...(v.paid_cents !== undefined ? { paid_cents: v.paid_cents } : {}) }));
    if (input.offering_fmv_cents !== undefined) details.offering_fmv_cents = input.offering_fmv_cents ?? undefined;
    if (input.discount_rate !== undefined) details.discount_rate = input.discount_rate ?? undefined;
    if (input.price_cents !== undefined) details.price_cents = input.price_cents ?? undefined;
    if (input.note !== undefined) details.note = input.note?.trim() || undefined;
    await changeRow(deps, batch, "equity_grants", { id }, GRANT_COLUMNS, {
      owner_id: owner,
      kind,
      ticker: ticker.trim().toUpperCase(),
      grant_date: grantDate,
      label: input.label === undefined ? (existing?.label ?? null) : input.label?.trim() || null,
      details: JSON.stringify(details),
      created_at: existing?.created_at ?? now,
      updated_at: now,
    });
    return { ...done(batch), grant_id: id };
  });
}

/** Remove a grant and the vests recorded for it, as one undoable batch. */
export async function deleteEquityGrant(deps: Deps, id: string, options: { actor?: Actor; tool?: string } = {}): Promise<EditResult & { vests_removed: number }> {
  if (!(await readRow(deps.db, "equity_grants", { id }, ["kind"]))) throw new NotFound(`No equity grant with id ${id}`);
  return inBatch(deps, options.actor ?? "user", options.tool ?? "delete_equity_grant", async (batch) => {
    const vests = await deps.db.all<{ id: string }>("SELECT id FROM equity_vests WHERE grant_id = ? ORDER BY date", [id]);
    for (const v of vests) await changeRow(deps, batch, "equity_vests", { id: v.id }, VEST_COLUMNS, null);
    await changeRow(deps, batch, "equity_grants", { id }, [...GRANT_COLUMNS, "award_id", "source"], null);
    return { ...done(batch), vests_removed: vests.length };
  });
}

export interface SnapshotInput {
  date: string;
  /** Cents by bucket (cash, taxable, roth, traditional, hsa, property, vehicles, other, credit, loans). Debts negative. */
  buckets: Record<string, number>;
  note?: string;
}

/**
 * Record net worth by bucket on a past date, from a spreadsheet or a
 * statement. Replaces whatever that date held.
 */
export async function recordNetWorthSnapshot(deps: Deps, input: SnapshotInput, options: { actor?: Actor; tool?: string } = {}): Promise<EditResult> {
  if (!isDay(input.date)) throw new InvalidInput("date must look like 2024-03-31");
  if (input.date > localDate(deps.now())) throw new InvalidInput("a snapshot can't be in the future");
  const entries = Object.entries(input.buckets ?? {});
  if (entries.length === 0) throw new InvalidInput("buckets needs at least one amount");
  for (const [bucket, cents] of entries) {
    if (!(BUCKETS as readonly string[]).includes(bucket)) throw new InvalidInput(`Unknown bucket ${bucket}; use ${BUCKETS.join(", ")}`);
    if (!Number.isInteger(cents)) throw new InvalidInput(`${bucket} must be a whole number of cents`);
    if ((bucket === "credit" || bucket === "loans") && cents > 0) throw new InvalidInput(`${bucket} is a debt: give it as a negative amount`);
  }
  return inBatch(deps, options.actor ?? "user", options.tool ?? "record_net_worth_snapshot", async (batch) => {
    const now = deps.now().toISOString();
    const existing = await deps.db.all<{ bucket: string }>("SELECT bucket FROM net_worth_snapshots WHERE date = ?", [input.date]);
    const cols = ["cents", "source", "note", "created_at"];
    for (const { bucket } of existing) {
      if (!(bucket in input.buckets)) await changeRow(deps, batch, "net_worth_snapshots", { date: input.date, bucket }, cols, null);
    }
    for (const [bucket, cents] of entries) {
      await changeRow(deps, batch, "net_worth_snapshots", { date: input.date, bucket }, cols, {
        cents,
        source: "import",
        note: input.note?.trim() || null,
        created_at: now,
      });
    }
    return done(batch);
  });
}

export async function deleteNetWorthSnapshot(deps: Deps, date: string, options: { actor?: Actor; tool?: string } = {}): Promise<EditResult> {
  const rows = await deps.db.all<{ bucket: string }>("SELECT bucket FROM net_worth_snapshots WHERE date = ?", [date]);
  if (rows.length === 0) throw new NotFound(`No snapshot on ${date}`);
  return inBatch(deps, options.actor ?? "user", options.tool ?? "delete_net_worth_snapshot", async (batch) => {
    for (const { bucket } of rows) await changeRow(deps, batch, "net_worth_snapshots", { date, bucket }, ["cents", "source", "note", "created_at"], null);
    return done(batch);
  });
}

/** Whether the HSA limit is the self-only or the family one. */
export async function setHsaCoverage(deps: Deps, coverage: "self" | "family", options: { actor?: Actor; tool?: string } = {}): Promise<EditResult> {
  if (coverage !== "self" && coverage !== "family") throw new InvalidInput("coverage must be self or family");
  return inBatch(deps, options.actor ?? "user", options.tool ?? "set_hsa_coverage", async (batch) => {
    await changeRow(deps, batch, "settings", { key: "hsa_coverage" }, ["value"], { value: JSON.stringify(coverage) });
    return done(batch);
  });
}

/** Change the Plan profile (birth year, state, pay details, assumptions). `returns` merges; other fields replace. */
export async function setPlanProfile(deps: Deps, patch: Partial<PlanProfile>, options: { actor?: Actor; tool?: string } = {}): Promise<EditResult & { profile: PlanProfile }> {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new InvalidInput("Give the profile fields to change");
  const allowed = new Set(Object.keys(await getPlanProfile(deps.db)));
  const unknown = Object.keys(patch).filter((k) => !allowed.has(k));
  if (unknown.length) throw new InvalidInput(`Unknown profile field ${unknown.join(", ")}`);
  const next = mergeProfile(await getPlanProfile(deps.db), patch);
  if (next.state) next.state = next.state.toUpperCase();
  validateProfile(next, Number(localDate(deps.now()).slice(0, 4)));
  const r = await inBatch(deps, options.actor ?? "user", options.tool ?? "set_plan_profile", async (batch) => {
    await changeRow(deps, batch, "settings", { key: PLAN_PROFILE_SETTING }, ["value"], { value: JSON.stringify(next) });
    return done(batch);
  });
  return { ...r, profile: next };
}

/** Save a projection under a name: its kind, the overrides it ran with and the result. */
export async function saveScenario(
  deps: Deps,
  input: { name: string; projection: ProjectionKind; overrides?: Record<string, unknown>; result: unknown; id?: string },
  options: { actor?: Actor; tool?: string } = {},
): Promise<EditResult & { id: string }> {
  const name = input.name?.trim();
  if (!name) throw new InvalidInput("A scenario needs a name");
  if (!PROJECTION_KINDS.includes(input.projection)) throw new InvalidInput(`projection must be one of ${PROJECTION_KINDS.join(", ")}`);
  const id = input.id ?? deps.newId();
  const existing = await first<{ created_at: string }>(deps.db, "SELECT created_at FROM scenarios WHERE id = ?", [id]);
  if (input.id && !existing) throw new NotFound(`No scenario ${input.id}`);
  const now = deps.now().toISOString();
  const r = await inBatch(deps, options.actor ?? "user", options.tool ?? "save_scenario", async (batch) => {
    await changeRow(deps, batch, "scenarios", { id }, ["kind", "name", "params", "result", "created_at", "updated_at"], {
      kind: scenarioKindOf(input.projection),
      name,
      params: JSON.stringify({ projection: input.projection, overrides: input.overrides ?? {} }),
      result: JSON.stringify(input.result ?? null),
      created_at: existing?.created_at ?? now,
      updated_at: now,
    });
    return done(batch);
  });
  return { ...r, id };
}

export async function deleteScenario(deps: Deps, id: string, options: { actor?: Actor; tool?: string } = {}): Promise<EditResult> {
  const row = await first<{ id: string }>(deps.db, "SELECT id FROM scenarios WHERE id = ?", [id]);
  if (!row) throw new NotFound(`No scenario ${id}`);
  return inBatch(deps, options.actor ?? "user", options.tool ?? "delete_scenario", async (batch) => {
    await changeRow(deps, batch, "scenarios", { id }, ["kind", "name", "params", "result", "created_at", "updated_at"], null);
    return done(batch);
  });
}

// ---------------------------------------------------------------------------
// Benefits

const BENEFIT_COLUMNS = [
  "key", "person", "plan", "provider", "name", "kind", "amount_cents", "out_of_network_cents", "visits", "carryover_cents", "period",
  "starts_on", "ends_on", "resets_on", "claim_days", "match", "active", "source", "document_id", "note", "created_at", "updated_at",
];
const BENEFIT_USE_COLUMNS = ["benefit_id", "used_on", "amount_cents", "visits", "transaction_id", "note", "out_of_network", "source", "created_at"];
const BENEFIT_KINDS = new Set(["allowance", "visits", "lifetime", "account"]);

/** A household member by name: an owner, or a person a document named ("Alex", "Alex Q Sample", "me"). */
export async function personNamed(db: SqlDriver, name: string): Promise<string> {
  const n = name.trim().toLowerCase();
  if (!n || n === "me") return DEFAULT_OWNER_ID;
  const people = await db.all<{ id: string; name: string }>("SELECT id, name FROM owners UNION ALL SELECT id, name FROM people");
  const hit =
    people.find((p) => p.id.toLowerCase() === n || p.name.toLowerCase() === n) ??
    people.find((p) => p.name.toLowerCase().split(/\s+/)[0] === n.split(/\s+/)[0]);
  if (!hit) throw new InvalidInput(`No one named ${name} in the household. Known: ${[...new Set(people.map((p) => p.name))].join(", ")}`);
  return hit.id;
}

export interface BenefitInput {
  /** Change this benefit; leave out to add one. */
  id?: string;
  person_name?: string;
  plan?: string;
  provider?: string | null;
  name?: string;
  kind?: "allowance" | "visits" | "lifetime" | "account";
  amount_cents?: number | null;
  out_of_network_cents?: number | null;
  visits?: number | null;
  carryover_cents?: number | null;
  period?: "calendar_year" | "lifetime";
  starts_on?: string | null;
  ends_on?: string | null;
  /** "MM-DD": the benefit year starts on this day instead of January 1 (a card anniversary). */
  resets_on?: string | null;
  claim_days?: number | null;
  match?: string[] | null;
  active?: boolean;
  note?: string | null;
}

/**
 * Add a benefit, or change one. A benefit read from a plan document that is
 * changed here stops following the document, so the change sticks.
 */
export async function saveBenefit(deps: Deps, input: BenefitInput, options: { actor?: Actor; tool?: string } = {}): Promise<EditResult & { benefit_id: string }> {
  const actor = options.actor ?? "user";
  const existing = input.id ? await readRow(deps.db, "benefits", { id: input.id }, BENEFIT_COLUMNS) : null;
  if (input.id && !existing) throw new NotFound(`No benefit with id ${input.id}`);
  const pick = <T>(k: keyof BenefitInput, fallback: T): T => (input[k] !== undefined ? (input[k] as T) : ((existing?.[k] as T | undefined) ?? fallback));
  const kind = pick<string>("kind", "allowance");
  if (!BENEFIT_KINDS.has(kind)) throw new InvalidInput("kind must be allowance, visits, lifetime or account");
  const plan = pick<string>("plan", "").trim();
  const name = pick<string>("name", "").trim();
  if (!plan || !name) throw new InvalidInput("plan and name are required for a new benefit");
  const amount = pick<number | null>("amount_cents", null);
  const visits = pick<number | null>("visits", null);
  for (const [k, v] of [["amount_cents", amount], ["out_of_network_cents", pick("out_of_network_cents", null)], ["visits", visits], ["carryover_cents", pick("carryover_cents", null)], ["claim_days", pick("claim_days", null)]] as const) {
    if (v !== null && (!Number.isInteger(v) || (v as number) < 0)) throw new InvalidInput(`${k} must be a whole number, 0 or more`);
  }
  if (kind === "visits" ? visits === null : amount === null) throw new InvalidInput(kind === "visits" ? "visits is required for a visits benefit" : "amount_cents is required");
  for (const k of ["starts_on", "ends_on"] as const) {
    const v = pick<string | null>(k, null);
    if (v !== null && !isDay(v)) throw new InvalidInput(`${k} must look like 2027-01-01`);
  }
  const resetsOn = pick<string | null>("resets_on", null);
  if (resetsOn !== null && !/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(resetsOn)) throw new InvalidInput("resets_on must look like 04-25");
  const period = pick<string>("period", kind === "lifetime" ? "lifetime" : "calendar_year");
  if (period !== "calendar_year" && period !== "lifetime") throw new InvalidInput("period must be calendar_year or lifetime");
  const person = input.person_name !== undefined ? await personNamed(deps.db, input.person_name) : ((existing?.person as string | undefined) ?? DEFAULT_OWNER_ID);
  const match = input.match !== undefined ? (input.match?.length ? JSON.stringify(input.match.map((w) => String(w).toLowerCase())) : null) : ((existing?.match as string | null | undefined) ?? null);
  const slug = (x: string) => x.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const startsOn = pick<string | null>("starts_on", null);
  return inBatch(deps, actor, options.tool ?? "save_benefit", async (batch) => {
    const id = input.id ?? deps.newId();
    const now = deps.now().toISOString();
    const key = (existing?.key as string | undefined) ?? `${person}|${slug(plan)}|${slug(name)}${startsOn ? `|${startsOn.slice(0, 4)}` : ""}`;
    if (!existing && (await first(deps.db, "SELECT 1 AS n FROM benefits WHERE key = ?", [key]))) {
      throw new InvalidInput(`${plan}: ${name} is already tracked for this person; change it by id instead.`);
    }
    await changeRow(deps, batch, "benefits", { id }, BENEFIT_COLUMNS, {
      key,
      person,
      plan,
      provider: pick<string | null>("provider", null),
      name,
      kind,
      amount_cents: amount,
      out_of_network_cents: pick("out_of_network_cents", null),
      visits,
      carryover_cents: pick("carryover_cents", null),
      period,
      starts_on: startsOn,
      ends_on: pick("ends_on", null),
      resets_on: resetsOn,
      claim_days: pick("claim_days", null),
      match,
      active: input.active !== undefined ? (input.active ? 1 : 0) : ((existing?.active as number | undefined) ?? 1),
      source: actor,
      document_id: (existing?.document_id as string | null | undefined) ?? null,
      note: pick<string | null>("note", null),
      created_at: (existing?.created_at as string | undefined) ?? now,
      updated_at: now,
    });
    return { ...done(batch), benefit_id: id };
  });
}

export interface BenefitUseInput {
  benefit_id: string;
  used_on: string;
  /** Money the plan paid or the allowance covered. Required for money benefits. */
  amount_cents?: number | null;
  /** Visits used, for a visits benefit (default 1). */
  visits?: number | null;
  transaction_id?: string | null;
  note?: string | null;
  /** Bought or seen out of network, where the plan pays up to its lower out-of-network amount. */
  out_of_network?: boolean;
}

/** Record that a benefit was used. */
export async function recordBenefitUse(deps: Deps, input: BenefitUseInput, options: { actor?: Actor; tool?: string } = {}): Promise<EditResult & { use_id: string }> {
  const benefit = await first<{ kind: string }>(deps.db, "SELECT kind FROM benefits WHERE id = ?", [input.benefit_id]);
  if (!benefit) throw new NotFound(`No benefit with id ${input.benefit_id}`);
  if (!isDay(input.used_on)) throw new InvalidInput("used_on must look like 2026-12-05");
  const visits = benefit.kind === "visits" ? (input.visits ?? 1) : (input.visits ?? null);
  const amount = input.amount_cents ?? null;
  if (benefit.kind !== "visits" && amount === null) throw new InvalidInput("amount_cents is required: how much of the benefit was used");
  if (amount !== null && (!Number.isInteger(amount) || amount < 0)) throw new InvalidInput("amount_cents must be a whole number, 0 or more");
  if (visits !== null && (!Number.isInteger(visits) || visits < 1)) throw new InvalidInput("visits must be a whole number, 1 or more");
  if (input.transaction_id && !(await first(deps.db, "SELECT 1 AS n FROM transactions WHERE id = ?", [input.transaction_id]))) {
    throw new NotFound(`No transaction with id ${input.transaction_id}`);
  }
  const actor = options.actor ?? "user";
  return inBatch(deps, actor, options.tool ?? "record_benefit_use", async (batch) => {
    const id = deps.newId();
    await changeRow(deps, batch, "benefit_uses", { id }, BENEFIT_USE_COLUMNS, {
      benefit_id: input.benefit_id,
      used_on: input.used_on,
      amount_cents: amount,
      visits,
      transaction_id: input.transaction_id ?? null,
      note: input.note?.trim() || null,
      out_of_network: input.out_of_network ? 1 : 0,
      source: actor,
      created_at: deps.now().toISOString(),
    });
    return { ...done(batch), use_id: id };
  });
}
