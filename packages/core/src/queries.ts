import { ordersFor, type PossibleReceipt, possibleReceiptsFor, type TransactionOrder } from "./orders/store.ts";
import { appPaymentsFor, type TransactionAppPayment } from "./p2p/store.ts";
import type { SqlDriver } from "./db/driver.ts";
import { localDate } from "./deps.ts";
import { addDays } from "./util/money.ts";

export interface AccountView {
  id: string;
  connection_id: string | null;
  name: string;
  official_name: string | null;
  mask: string | null;
  type: string;
  subtype: string | null;
  tax_treatment: string;
  /** "user" or "claude" when set by hand; null when it came from the bank. */
  tax_treatment_set_by: string | null;
  feed: string;
  owner_name: string;
  include_in_net_worth: number;
  /** 1 when kept out of lists and pickers; it still counts toward net worth if included. */
  hidden: number;
  current_cents: number | null;
  available_cents: number | null;
  balance_as_of: string | null;
  transaction_count: number;
}

export interface ConnectionView {
  id: string;
  source: string;
  plaid_env: string | null;
  institution_name: string;
  status: string;
  consent_expires_at: string | null;
  last_synced_at: string | null;
  last_error: string | null;
  created_at: string;
  accounts: AccountView[];
}

export async function listAccounts(db: SqlDriver): Promise<AccountView[]> {
  return db.all<AccountView>(
    `SELECT a.id, a.connection_id, a.name, a.official_name, a.mask, a.type, a.subtype, a.tax_treatment, a.tax_treatment_set_by, a.feed,
       o.name AS owner_name, a.include_in_net_worth, a.hidden,
       b.current_cents, b.available_cents, b.as_of AS balance_as_of,
       (SELECT COUNT(*) FROM transactions t WHERE t.account_id = a.id AND t.removed_at IS NULL) AS transaction_count
     FROM accounts a
     JOIN owners o ON o.id = a.owner_id
     LEFT JOIN balances b ON b.account_id = a.id
       AND b.as_of = (SELECT MAX(as_of) FROM balances WHERE account_id = a.id)
     WHERE a.closed_at IS NULL
     ORDER BY a.type, a.name`,
  );
}

export async function listConnections(db: SqlDriver): Promise<ConnectionView[]> {
  const connections = await db.all<Omit<ConnectionView, "accounts">>(
    `SELECT id, source, plaid_env, institution_name, status, consent_expires_at, last_synced_at, last_error, created_at
     FROM connections ORDER BY created_at`,
  );
  const accounts = await listAccounts(db);
  return connections.map((c) => ({ ...c, accounts: accounts.filter((a) => a.connection_id === c.id) }));
}

export interface TransactionView {
  id: string;
  account_id: string;
  account_name: string;
  account_mask: string | null;
  posted_date: string;
  amount_cents: number;
  description_raw: string;
  merchant_raw: string | null;
  /** The merchant name when known, otherwise the bank's description. */
  label: string;
  pending: number;
  category_id: string | null;
  category_name: string | null;
  category_kind: string | null;
  group_name: string | null;
  category_source: string | null;
  plaid_pfc_detailed: string | null;
  note: string | null;
  /** What Claude says about it: a question for Dan, or what it did. */
  claude_note: string | null;
  /** When Dan handed it to Claude to file from his note; null once Claude has. */
  for_claude_at: string | null;
  flag: string | null;
  reviewed_at: string | null;
  review_reasons: string[];
  rule_id: string | null;
  /** When Claude read it and agreed with the category it has now; null when it hasn't. */
  checked_at: string | null;
  excluded: number;
  /** The normalized merchant, the key rules match on. */
  merchant_key: string | null;
  transfer_group_id: string | null;
  transfer_kind: string | null;
  /** The other side of a transfer pair, when there is one. */
  transfer_peer_id: string | null;
  transfer_peer_account: string | null;
  transfer_peer_date: string | null;
  transfer_peer_amount_cents: number | null;
  tags: string[];
  /** What was bought, when a store's order history or a receipt explains it. */
  order: TransactionOrder | null;
  /** Receipts that fit this charge and another one equally well, so a person has to say which. */
  possible_receipts: PossibleReceipt[];
  /** What a payment app (Venmo) says it was: the memo and who it was with, or what a transfer to the bank carried. */
  app_payment: TransactionAppPayment | null;
}

export type ReviewTab = "all" | "large" | "unfamiliar" | "uncategorized" | "flagged" | "claude" | "recent";

/** How a transaction list is ordered. Amount orders go by size, ignoring sign. */
export type TransactionSort = "date" | "date_asc" | "amount" | "amount_asc" | "reviewed";

const SORT_SQL: Record<TransactionSort, string> = {
  date: "t.posted_date DESC, t.id DESC",
  date_asc: "t.posted_date ASC, t.id ASC",
  amount: "ABS(t.amount_cents) DESC, t.posted_date DESC, t.id DESC",
  amount_asc: "ABS(t.amount_cents) ASC, t.posted_date DESC, t.id DESC",
  reviewed: "t.reviewed_at DESC, t.id DESC",
};

export interface TransactionFilter {
  limit?: number;
  offset?: number;
  q?: string;
  accountId?: string;
  categoryId?: string;
  groupId?: string;
  /** income | expense | transfer | investment */
  kind?: string;
  /** Exact merchant label. */
  merchant?: string;
  from?: string;
  to?: string;
  /** Limits to what is waiting in Review, optionally one tab of it. */
  review?: ReviewTab;
  /** Only what the spending and income totals count (see `COUNTED_SQL`), so a list adds up to the total it was opened from. */
  counted?: boolean;
  /** Only categories with a budget in this month (`YYYY-MM`). */
  budgetedIn?: string;
  /** Only what Claude hasn't checked yet. */
  unchecked?: boolean;
  /** Case-insensitive text in the merchant name, its normalized key or the description. */
  merchantLike?: string;
  /** Bounds on the size of the amount, ignoring sign. */
  minCents?: number;
  maxCents?: number;
  direction?: "in" | "out";
  sort?: TransactionSort;
}

/**
 * Which transactions count toward spending and income: not removed, not a
 * split original, not excluded, not pending. Money that arrives with no
 * category yet (a paycheck Plaid wasn't sure about, a Venmo payment) is left
 * out too, until it's filed: uncategorized is an expense category, and a
 * deposit must never show up as negative spending.
 */
export const COUNTED_SQL =
  "t.removed_at IS NULL AND t.is_split_parent = 0 AND t.excluded = 0 AND t.pending = 0" +
  " AND NOT (t.category_id = 'uncategorized.uncategorized' AND t.amount_cents > 0)";

/** What a transaction is called on screen: the merchant if known, else the description. */
export const LABEL_SQL = "COALESCE(t.merchant_raw, t.description_raw)";

/** Carries a flag the user hasn't taken off ("disputed" is from before there was only one kind). */
export const FLAGGED_SQL = "COALESCE(t.flag, '') IN ('suspicious', 'disputed')";

/** Open in Review: has unreviewed reasons, or carries a flag. */
export const IN_REVIEW_SQL =
  "((t.review_reasons IS NOT NULL AND t.reviewed_at IS NULL) OR t.flag IN ('suspicious', 'disputed'))";

/**
 * Posted, and nobody has looked at how it was filed: a rule, merchant memory,
 * the bank feed's label or transfer pairing decided, and Claude hasn't read it since
 * the category last changed. What the user or Claude filed was looked at then.
 */
export const UNCHECKED_SQL =
  "(t.removed_at IS NULL AND t.is_split_parent = 0 AND t.pending = 0 AND COALESCE(t.category_source, '') NOT IN ('manual', 'claude')" +
  " AND (t.checked_at IS NULL OR t.checked_category_id IS NOT t.category_id))";

const REVIEW_TAB_SQL: Record<ReviewTab, string> = {
  // Flagged charges have their own tab and stay out of the main queue.
  all: `(t.review_reasons IS NOT NULL AND t.reviewed_at IS NULL AND NOT ${FLAGGED_SQL})`,
  large: `(t.reviewed_at IS NULL AND (t.review_reasons LIKE '%"large"%' OR t.review_reasons LIKE '%"unusual"%'))`,
  unfamiliar: `(t.reviewed_at IS NULL AND (t.review_reasons LIKE '%"unfamiliar"%' OR t.review_reasons LIKE '%"duplicate"%'))`,
  uncategorized: `(t.reviewed_at IS NULL AND t.review_reasons LIKE '%"uncategorized"%')`,
  flagged: FLAGGED_SQL,
  claude: "t.for_claude_at IS NOT NULL",
  recent: "t.reviewed_at IS NOT NULL",
};

const TRANSACTION_SELECT = `SELECT t.id, t.account_id, a.name AS account_name, a.mask AS account_mask, t.posted_date,
       t.amount_cents, t.description_raw, t.merchant_raw, ${LABEL_SQL} AS label, t.pending, t.category_id,
       c.name AS category_name, c.kind AS category_kind, g.name AS group_name, t.category_source,
       t.plaid_pfc_detailed, t.note, t.claude_note, t.for_claude_at, t.flag, t.reviewed_at, t.review_reasons, t.rule_id,
       CASE WHEN t.checked_category_id IS t.category_id THEN t.checked_at END AS checked_at, t.excluded,
       m.normalized_key AS merchant_key, t.transfer_group_id, tg.kind AS transfer_kind,
       p.id AS transfer_peer_id, pa.name AS transfer_peer_account, p.posted_date AS transfer_peer_date,
       p.amount_cents AS transfer_peer_amount_cents,
       (SELECT json_group_array(tags.name) FROM transaction_tags tt JOIN tags ON tags.id = tt.tag_id
         WHERE tt.transaction_id = t.id) AS tags
     FROM transactions t
     JOIN accounts a ON a.id = t.account_id
     LEFT JOIN categories c ON c.id = t.category_id
     LEFT JOIN category_groups g ON g.id = c.group_id
     LEFT JOIN merchants m ON m.id = t.merchant_id
     LEFT JOIN transfer_groups tg ON tg.id = t.transfer_group_id
     LEFT JOIN transactions p ON p.transfer_group_id = t.transfer_group_id AND p.id != t.id
     LEFT JOIN accounts pa ON pa.id = p.account_id`;

type TransactionRow = Omit<TransactionView, "review_reasons" | "tags" | "order" | "possible_receipts" | "app_payment"> & { review_reasons: string | null; tags: string | null };

function toView(row: TransactionRow, orders: Map<string, TransactionOrder>, receipts: Map<string, PossibleReceipt[]>, apps: Map<string, TransactionAppPayment>): TransactionView {
  const tags = row.tags ? (JSON.parse(row.tags) as (string | null)[]).filter((x): x is string => x !== null).sort() : [];
  return { ...row, review_reasons: row.review_reasons ? (JSON.parse(row.review_reasons) as string[]) : [], tags, order: orders.get(row.id) ?? null, possible_receipts: receipts.get(row.id) ?? [], app_payment: apps.get(row.id) ?? null };
}

export async function getTransaction(db: SqlDriver, id: string): Promise<TransactionView | undefined> {
  const rows = await db.all<TransactionRow>(`${TRANSACTION_SELECT} WHERE t.id = ?`, [id]);
  return rows[0] ? toView(rows[0], await ordersFor(db, [id]), await possibleReceiptsFor(db, [id]), await appPaymentsFor(db, [id])) : undefined;
}

export async function listTransactions(
  db: SqlDriver,
  opts: TransactionFilter = {},
): Promise<{ total: number; sum_cents: number; rows: TransactionView[] }> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
  const where = ["t.removed_at IS NULL", "t.is_split_parent = 0"];
  const params: (string | number)[] = [];
  const add = (sql: string, ...values: (string | number)[]) => {
    where.push(sql);
    params.push(...values);
  };
  if (opts.accountId) add("t.account_id = ?", opts.accountId);
  if (opts.categoryId) add("t.category_id = ?", opts.categoryId);
  if (opts.groupId) add("c.group_id = ?", opts.groupId);
  if (opts.kind) add("c.kind = ?", opts.kind);
  if (opts.merchant) add(`${LABEL_SQL} = ?`, opts.merchant);
  if (opts.from) add("t.posted_date >= ?", opts.from);
  if (opts.to) add("t.posted_date <= ?", opts.to);
  if (opts.review) where.push(REVIEW_TAB_SQL[opts.review] ?? IN_REVIEW_SQL);
  if (opts.counted) where.push(COUNTED_SQL);
  if (opts.budgetedIn) add("t.category_id IN (SELECT category_id FROM budgets WHERE month IS NULL OR month = ?)", opts.budgetedIn);
  if (opts.unchecked) where.push(UNCHECKED_SQL);
  if (opts.minCents !== undefined) add("ABS(t.amount_cents) >= ?", opts.minCents);
  if (opts.maxCents !== undefined) add("ABS(t.amount_cents) <= ?", opts.maxCents);
  if (opts.direction === "in") where.push("t.amount_cents > 0");
  if (opts.direction === "out") where.push("t.amount_cents < 0");
  const ml = opts.merchantLike?.trim();
  if (ml) {
    const like = `%${ml.replace(/[\\%_]/g, "\\$&")}%`;
    add(
      `(t.merchant_raw LIKE ? ESCAPE '\\' OR t.description_raw LIKE ? ESCAPE '\\' OR t.merchant_id IN (SELECT id FROM merchants WHERE normalized_key LIKE ? ESCAPE '\\'))`,
      like,
      like,
      like,
    );
  }
  const q = opts.q?.trim();
  if (q) {
    const like = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
    add(
      `(t.description_raw LIKE ? ESCAPE '\\' OR t.merchant_raw LIKE ? ESCAPE '\\' OR t.note LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\'
        OR COALESCE(t.parent_id, t.id) IN (SELECT om.transaction_id FROM order_matches om JOIN json_each(om.item_ids) j JOIN order_items i ON i.id = j.value WHERE i.name LIKE ? ESCAPE '\\')
        OR COALESCE(t.parent_id, t.id) IN (SELECT pm.transaction_id FROM app_payment_matches pm JOIN app_payments p ON p.id = pm.payment_id
          WHERE p.note LIKE ? ESCAPE '\\' OR p.counterparty LIKE ? ESCAPE '\\'
            OR p.id IN (SELECT cashout_id FROM app_payments WHERE note LIKE ? ESCAPE '\\' OR counterparty LIKE ? ESCAPE '\\')))`,
      like,
      like,
      like,
      like,
      like,
      like,
      like,
      like,
      like,
    );
  }
  const clause = where.join(" AND ");
  const totals = await db.all<{ n: number; sum_cents: number | null }>(
    `SELECT COUNT(*) AS n, SUM(t.amount_cents) AS sum_cents FROM transactions t
     LEFT JOIN categories c ON c.id = t.category_id WHERE ${clause}`,
    params,
  );
  const rows = await db.all<TransactionRow>(
    `${TRANSACTION_SELECT} WHERE ${clause} ORDER BY ${SORT_SQL[opts.sort ?? "date"] ?? SORT_SQL.date} LIMIT ? OFFSET ?`,
    [...params, limit, opts.offset ?? 0],
  );
  const ids = rows.map((r) => r.id);
  const [orders, receipts, apps] = [await ordersFor(db, ids), await possibleReceiptsFor(db, ids), await appPaymentsFor(db, ids)];
  return { total: totals[0]?.n ?? 0, sum_cents: totals[0]?.sum_cents ?? 0, rows: rows.map((r) => toView(r, orders, receipts, apps)) };
}

export interface SyncRunView {
  id: string;
  started_at: string;
  finished_at: string | null;
  trigger: string;
  connection_id: string | null;
  institution_name: string | null;
  status: string;
  added: number;
  modified: number;
  removed: number;
  error_code: string | null;
  error_message: string | null;
}

export async function listSyncRuns(db: SqlDriver, limit = 30): Promise<SyncRunView[]> {
  return db.all<SyncRunView>(
    `SELECT r.*, c.institution_name FROM sync_runs r
     LEFT JOIN connections c ON c.id = r.connection_id
     ORDER BY r.started_at DESC, r.id DESC LIMIT ?`,
    [Math.min(Math.max(limit, 1), 200)],
  );
}

export type SyncDayStatus = "ok" | "recovered" | "error" | "login_required" | "none";

export interface SyncDay {
  /** Local date. */
  date: string;
  /** ok: every run worked; recovered: a run failed, a later one worked; error / login_required: none worked; none: no run. */
  status: SyncDayStatus;
  runs: number;
  failed: number;
  added: number;
  last_error: string | null;
}

export interface SyncHistoryRow {
  connection_id: string;
  institution_name: string;
  days: SyncDay[];
}

/**
 * Each Plaid connection's syncs over the last `days` local days, oldest
 * first, for a glance at whether the daily job has been getting through.
 */
export async function syncHistory(db: SqlDriver, today: string, days = 14): Promise<SyncHistoryRow[]> {
  const n = Math.min(Math.max(Math.trunc(days), 1), 90);
  const dates = Array.from({ length: n }, (_, i) => addDays(today, i - n + 1));
  const connections = await db.all<{ id: string; institution_name: string }>(
    "SELECT id, institution_name FROM connections WHERE source = 'plaid' AND status != 'removed' ORDER BY created_at",
  );
  // A day early, so runs late on the first local day are counted whatever the time zone.
  const runs = await db.all<{ connection_id: string; started_at: string; status: string; added: number; error_code: string | null; error_message: string | null }>(
    "SELECT connection_id, started_at, status, added, error_code, error_message FROM sync_runs WHERE started_at >= ? AND connection_id IS NOT NULL ORDER BY started_at",
    [addDays(dates[0]!, -1)],
  );
  const byKey = new Map<string, typeof runs>();
  for (const r of runs) {
    const key = `${r.connection_id}|${localDate(new Date(r.started_at))}`;
    byKey.set(key, [...(byKey.get(key) ?? []), r]);
  }
  return connections.map((c) => ({
    connection_id: c.id,
    institution_name: c.institution_name,
    days: dates.map((date) => {
      const list = (byKey.get(`${c.id}|${date}`) ?? []).filter((r) => r.status !== "running");
      const failed = list.filter((r) => r.status !== "ok");
      const anyOk = list.some((r) => r.status === "ok");
      const lastFail = failed[failed.length - 1];
      const status: SyncDayStatus =
        list.length === 0 ? "none" : failed.length === 0 ? "ok" : anyOk ? "recovered" : failed.some((r) => r.status === "login_required") ? "login_required" : "error";
      return {
        date,
        status,
        runs: list.length,
        failed: failed.length,
        added: list.reduce((sum, r) => sum + r.added, 0),
        last_error: lastFail ? (lastFail.error_message ?? lastFail.error_code ?? lastFail.status) : null,
      };
    }),
  }));
}

export interface CategoryView {
  id: string;
  group_id: string;
  group_name: string;
  name: string;
  kind: string;
  hidden: number;
}

export async function listCategories(db: SqlDriver): Promise<CategoryView[]> {
  return db.all<CategoryView>(
    `SELECT c.id, c.group_id, g.name AS group_name, c.name, c.kind, c.hidden
     FROM categories c JOIN category_groups g ON g.id = c.group_id
     ORDER BY g.sort, c.sort`,
  );
}

/** Totals by category over a date range. Transfers and excluded rows are left out. */
export async function spendingByCategory(
  db: SqlDriver,
  from: string,
  to: string,
): Promise<{ category_id: string; name: string; kind: string; total_cents: number; count: number }[]> {
  return db.all(
    `SELECT c.id AS category_id, c.name, c.kind, SUM(t.amount_cents) AS total_cents, COUNT(*) AS count
     FROM transactions t JOIN categories c ON c.id = t.category_id
     WHERE ${COUNTED_SQL}
       AND c.kind != 'transfer' AND t.posted_date BETWEEN ? AND ?
     GROUP BY c.id ORDER BY total_cents ASC, c.id`,
    [from, to],
  );
}

/** Latest balance per account, summed. Liabilities are stored negative. */
export async function netWorth(db: SqlDriver): Promise<{ assets_cents: number; liabilities_cents: number; net_cents: number }> {
  const rows = await db.all<{ current_cents: number }>(
    `SELECT b.current_cents FROM accounts a
     JOIN balances b ON b.account_id = a.id
       AND b.as_of = (SELECT MAX(as_of) FROM balances WHERE account_id = a.id)
     WHERE a.include_in_net_worth = 1 AND a.closed_at IS NULL`,
  );
  let assets = 0;
  let liabilities = 0;
  for (const r of rows) {
    if (r.current_cents >= 0) assets += r.current_cents;
    else liabilities += r.current_cents;
  }
  return { assets_cents: assets, liabilities_cents: liabilities, net_cents: assets + liabilities };
}
