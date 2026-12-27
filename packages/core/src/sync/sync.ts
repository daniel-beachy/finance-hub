import { first } from "../db/driver.ts";
import { type CoreDeps, localDate } from "../deps.ts";
import {
  type HoldingsResponse,
  type InvestmentTransactionsResponse,
  type PlaidAccount,
  PlaidClient,
  PlaidError,
  type PlaidItem,
  type PlaidSecurity,
  type PlaidTransaction,
  type TransactionsSyncResponse,
} from "../plaid/client.ts";
import { type PlaidEnv, SECRET_CLIENT_ID, secretNameForEnv, tokenNameForConnection } from "../secrets.ts";
import { addDays, toCents, toCentsOrNull } from "../util/money.ts";
import { settleQuietly } from "../categorize/settle.ts";
import { DEFAULT_OWNER_ID, getSetting } from "../db/seed.ts";
import { classifySecurity } from "../wealth.ts";
import { moveBackfillBoundary } from "./backfill.ts";
import { followOriginal, moveHandWork } from "./handWork.ts";

export type SyncTrigger = "schedule" | "manual" | "mcp";

export interface SyncResult {
  connectionId: string;
  institution: string;
  status: "ok" | "error" | "login_required" | "skipped";
  added: number;
  modified: number;
  removed: number;
  errorCode?: string;
  errorMessage?: string;
}

interface ConnectionRow {
  id: string;
  source: string;
  plaid_env: PlaidEnv | null;
  institution_name: string;
  transactions_cursor: string | null;
  last_synced_at: string | null;
  status: string;
}

const MAX_MUTATION_RESTARTS = 5;
/** Investment errors that mean "nothing to fetch", not "the sync failed". */
const INVESTMENT_SKIP_CODES = new Set([
  "PRODUCTS_NOT_SUPPORTED",
  "PRODUCT_NOT_READY",
  "NO_INVESTMENT_ACCOUNTS",
  "NO_ACCOUNTS",
  "ADDITIONAL_CONSENT_REQUIRED",
  "INVALID_PRODUCT",
]);

export async function plaidClientFor(deps: CoreDeps, env: PlaidEnv): Promise<PlaidClient> {
  const clientId = await deps.secrets.get(SECRET_CLIENT_ID);
  const secret = await deps.secrets.get(secretNameForEnv(env));
  if (!clientId || !secret) {
    throw new Error(`Plaid ${env} keys are not in the secret store. Run "fh setup".`);
  }
  return new PlaidClient({ clientId, secret, env }, deps.fetch);
}

/** Sync every Plaid connection in turn. One failure does not stop the others. */
export async function syncAll(deps: CoreDeps, trigger: SyncTrigger = "manual"): Promise<SyncResult[]> {
  const rows = await deps.db.all<{ id: string }>(
    "SELECT id FROM connections WHERE source = 'plaid' AND status != 'removed' ORDER BY created_at",
  );
  const results: SyncResult[] = [];
  for (const row of rows) results.push(await syncConnection(deps, row.id, trigger));
  return results;
}

export async function syncConnection(
  deps: CoreDeps,
  connectionId: string,
  trigger: SyncTrigger = "manual",
): Promise<SyncResult> {
  const conn = await first<ConnectionRow>(deps.db, "SELECT * FROM connections WHERE id = ?", [connectionId]);
  if (conn?.source !== "plaid" || !conn.plaid_env) {
    throw new Error(`No Plaid connection with id ${connectionId}`);
  }
  const result: SyncResult = {
    connectionId,
    institution: conn.institution_name,
    status: "ok",
    added: 0,
    modified: 0,
    removed: 0,
  };
  if (conn.status === "removed") return { ...result, status: "skipped" };

  const synced = await runSync(deps, conn, result, trigger, async () => {
    const client = await plaidClientFor(deps, conn.plaid_env!);
    const token = await deps.secrets.get(tokenNameForConnection(connectionId));
    if (!token) throw new Error("The access token for this connection is missing from the secret store");
    return liveSource(deps, connectionId, client, token);
  });
  // New and changed rows get merchants, transfer pairs, categories and review
  // reasons. A replay skips this: it compares raw Plaid data only.
  if (synced.status === "ok") await settleQuietly(deps);
  return synced;
}

/** Sync a connection from recorded answers instead of the API. Used by replay. */
export async function runRecordedSync(deps: CoreDeps, connectionId: string, source: PlaidSource): Promise<SyncResult> {
  const conn = await first<ConnectionRow>(deps.db, "SELECT * FROM connections WHERE id = ?", [connectionId]);
  if (conn?.source !== "plaid") throw new Error(`No Plaid connection with id ${connectionId}`);
  const result: SyncResult = { connectionId, institution: conn.institution_name, status: "ok", added: 0, modified: 0, removed: 0 };
  return runSync(deps, conn, result, "manual", async () => source);
}

/**
 * Where a sync reads Plaid data from: the live API, which archives every
 * response first, or the raw archive itself during a replay. Both feed the
 * same apply code, so a replay is a real sync with recorded answers.
 */
export interface PlaidSource {
  itemGet(): Promise<{ item: PlaidItem }>;
  accountsGet(): Promise<{ accounts: PlaidAccount[] }>;
  transactionsSync(cursor: string | null): Promise<TransactionsSyncResponse>;
  investmentsHoldingsGet(): Promise<HoldingsResponse>;
  investmentsTransactionsGet(start: string, end: string, offset: number): Promise<InvestmentTransactionsResponse>;
}

/**
 * The live API. Every answer, including a Plaid error, is written to the raw
 * archive before it is returned, so nothing reaches the database unarchived
 * and a replay sees exactly what the live sync saw.
 */
function liveSource(deps: CoreDeps, connectionId: string, client: PlaidClient, token: string): PlaidSource {
  const fetched = async <T>(endpoint: string, request: Record<string, unknown>, call: () => Promise<T>) => {
    const entry = { provider: "plaid" as const, connectionId, endpoint, env: client.env, request };
    let response: T;
    try {
      response = await call();
    } catch (err) {
      if (err instanceof PlaidError) {
        await deps.archive.write({
          ...entry,
          fetchedAt: deps.now().toISOString(),
          response: null,
          error: {
            status: err.status,
            error_type: err.errorType,
            error_code: err.errorCode,
            error_message: err.errorMessage,
          },
        });
      }
      throw err;
    }
    await deps.archive.write({ ...entry, fetchedAt: deps.now().toISOString(), response });
    return response;
  };
  return {
    itemGet: () => fetched("/item/get", {}, () => client.itemGet(token)),
    accountsGet: () => fetched("/accounts/get", {}, () => client.accountsGet(token)),
    transactionsSync: (cursor) =>
      fetched("/transactions/sync", { cursor }, () => client.transactionsSync(token, cursor)),
    investmentsHoldingsGet: () => fetched("/investments/holdings/get", {}, () => client.investmentsHoldingsGet(token)),
    investmentsTransactionsGet: (start, end, offset) =>
      fetched("/investments/transactions/get", { start_date: start, end_date: end, offset }, () =>
        client.investmentsTransactionsGet(token, start, end, offset),
      ),
  };
}

/** Run one sync for a connection: read everything from `openSource`, then apply it in one transaction. */
async function runSync(
  deps: CoreDeps,
  conn: ConnectionRow,
  result: SyncResult,
  trigger: SyncTrigger,
  openSource: () => Promise<PlaidSource>,
): Promise<SyncResult> {
  const { db } = deps;
  const connectionId = conn.id;
  const runId = deps.newId();
  await db.run(
    "INSERT INTO sync_runs (id, started_at, trigger, connection_id, status) VALUES (?, ?, ?, ?, 'running')",
    [runId, deps.now().toISOString(), trigger, connectionId],
  );

  try {
    const source = await openSource();
    const { item } = await source.itemGet();
    if (item.error?.error_code === "ITEM_LOGIN_REQUIRED") {
      throw new PlaidError("/item/get", 400, {
        error_code: "ITEM_LOGIN_REQUIRED",
        error_message: item.error.error_message,
      });
    }

    const { accounts } = await source.accountsGet();

    const pages = hasProduct(item, "transactions", true)
      ? await fetchTransactionPages(source, conn.transactions_cursor)
      : null;

    const wantsInvestments = hasProduct(
      item,
      "investments",
      accounts.some((a) => normalizeAccountType(a.type) === "investment"),
    );
    const investments = wantsInvestments ? await fetchInvestments(deps, source, conn, accounts) : null;

    await db.transaction(async () => {
      const nowIso = deps.now().toISOString();
      const accountIds = await applyAccounts(deps, connectionId, accounts);
      if (pages) {
        for (const page of pages.pages) {
          for (const t of page.added) {
            const outcome = await upsertTransaction(deps, accountIds, t, nowIso);
            if (outcome === "inserted") result.added++;
            else if (outcome === "updated") result.modified++;
          }
          for (const t of page.modified) {
            const outcome = await upsertTransaction(deps, accountIds, t, nowIso);
            if (outcome) result.modified++;
          }
          for (const r of page.removed) {
            const res = await db.run(
              `UPDATE transactions SET removed_at = ?, updated_at = ?
               WHERE external_id = ? AND removed_at IS NULL
                 AND account_id IN (SELECT id FROM accounts WHERE connection_id = ?)`,
              [nowIso, nowIso, r.transaction_id, connectionId],
            );
            result.removed += res.changes;
            const split = await first<{ id: string }>(
              db,
              `SELECT id FROM transactions WHERE external_id = ? AND is_split_parent = 1
                 AND account_id IN (SELECT id FROM accounts WHERE connection_id = ?)`,
              [r.transaction_id, connectionId],
            );
            if (split) await followOriginal(db, split.id, nowIso);
          }
        }
      }
      if (investments) await applyInvestments(deps, accountIds, investments);
      await moveBackfillBoundary(deps, connectionId, nowIso);
      await db.run(
        `UPDATE connections SET status = 'ok', last_error = NULL, last_synced_at = ?,
           consent_expires_at = ?, transactions_cursor = COALESCE(?, transactions_cursor)
         WHERE id = ?`,
        [nowIso, item.consent_expiration_time ?? null, pages?.cursor ?? null, connectionId],
      );
      await db.run(
        "UPDATE alerts SET dismissed_at = ? WHERE kind = 'connection' AND connection_id = ? AND dismissed_at IS NULL",
        [nowIso, connectionId],
      );
    });
    await finishRun(deps, runId, result);
    return result;
  } catch (err) {
    const code = err instanceof PlaidError ? err.errorCode : "INTERNAL";
    const message = err instanceof Error ? err.message : String(err);
    result.errorCode = code;
    result.errorMessage = message;
    result.status = code === "ITEM_LOGIN_REQUIRED" ? "login_required" : "error";
    result.added = result.modified = result.removed = 0;
    const nowIso = deps.now().toISOString();
    await db.run("UPDATE connections SET status = ?, last_error = ? WHERE id = ?", [
      result.status,
      message,
      connectionId,
    ]);
    if (result.status === "login_required") {
      const open = await first(
        db,
        "SELECT id FROM alerts WHERE kind = 'connection' AND connection_id = ? AND dismissed_at IS NULL",
        [connectionId],
      );
      if (!open) {
        await db.run(
          "INSERT INTO alerts (id, kind, connection_id, message, created_at) VALUES (?, 'connection', ?, ?, ?)",
          [deps.newId(), connectionId, `${conn.institution_name} needs you to sign in again.`, nowIso],
        );
      }
    }
    await finishRun(deps, runId, result);
    return result;
  }
}

async function finishRun(deps: CoreDeps, runId: string, r: SyncResult): Promise<void> {
  await deps.db.run(
    `UPDATE sync_runs SET finished_at = ?, status = ?, added = ?, modified = ?, removed = ?,
       error_code = ?, error_message = ? WHERE id = ?`,
    [
      deps.now().toISOString(),
      r.status === "skipped" ? "ok" : r.status,
      r.added,
      r.modified,
      r.removed,
      r.errorCode ?? null,
      r.errorMessage ?? null,
      runId,
    ],
  );
}

function hasProduct(item: PlaidItem, product: string, fallback: boolean): boolean {
  const listed = [...(item.products ?? []), ...(item.billed_products ?? [])];
  if (listed.length === 0) return fallback;
  return listed.includes(product);
}

/**
 * Read every page after `startCursor`. If Plaid reports that data changed
 * mid-pagination, throw the pages away and start again from `startCursor`.
 * The cursor is only persisted by the caller once all pages are applied.
 */
async function fetchTransactionPages(
  source: PlaidSource,
  startCursor: string | null,
): Promise<{ pages: TransactionsSyncResponse[]; cursor: string | null }> {
  for (let attempt = 0; ; attempt++) {
    const pages: TransactionsSyncResponse[] = [];
    let cursor = startCursor;
    try {
      for (;;) {
        const page = await source.transactionsSync(cursor);
        pages.push(page);
        // An empty next_cursor means Plaid has no data yet; keep the old cursor.
        if (page.next_cursor) cursor = page.next_cursor;
        if (!page.has_more) return { pages, cursor };
      }
    } catch (err) {
      const restart =
        err instanceof PlaidError && err.errorCode === "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION";
      if (!restart || attempt >= MAX_MUTATION_RESTARTS) throw err;
    }
  }
}

export function normalizeAccountType(type: string): "depository" | "credit" | "investment" | "loan" | "other" {
  if (type === "depository" || type === "credit" || type === "loan") return type;
  if (type === "investment" || type === "brokerage") return "investment";
  return "other";
}

export function taxTreatment(type: string, subtype: string | null): string {
  if (type !== "investment") return "none";
  const s = (subtype ?? "").toLowerCase();
  if (s.includes("roth")) return "roth";
  if (s === "hsa") return "hsa";
  if (["401k", "401a", "403b", "457b", "ira", "sep ira", "simple ira", "pension", "keogh"].includes(s)) {
    return "traditional";
  }
  return "taxable";
}

/** Upsert accounts and today's balances. Returns plaid_account_id -> our id. */
async function applyAccounts(
  deps: CoreDeps,
  connectionId: string,
  accounts: PlaidAccount[],
): Promise<Map<string, string>> {
  const { db } = deps;
  const ids = new Map<string, string>();
  const today = localDate(deps.now());
  for (const a of accounts) {
    const type = normalizeAccountType(a.type);
    const existing = await first<{ id: string }>(db, "SELECT id FROM accounts WHERE plaid_account_id = ?", [
      a.account_id,
    ]);
    let id = existing?.id;
    if (id) {
      await db.run("UPDATE accounts SET name = ?, official_name = ?, mask = ?, subtype = ? WHERE id = ?", [
        a.name,
        a.official_name,
        a.mask,
        a.subtype,
        id,
      ]);
    } else {
      id = deps.newId();
      await db.run(
        `INSERT INTO accounts (id, connection_id, owner_id, plaid_account_id, name, official_name, mask,
           type, subtype, tax_treatment, currency, feed, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'plaid', ?)`,
        [
          id,
          connectionId,
          DEFAULT_OWNER_ID,
          a.account_id,
          a.name,
          a.official_name,
          a.mask,
          type,
          a.subtype,
          taxTreatment(type, a.subtype),
          a.balances.iso_currency_code ?? "USD",
          deps.now().toISOString(),
        ],
      );
    }
    ids.set(a.account_id, id);
    if (a.balances.current !== null && !(await isPassingZero(deps, id, a.balances.current, today))) {
      // Plaid reports what is owed on credit and loan accounts as a positive
      // number. Balances here are signed by worth to the owner.
      const sign = type === "credit" || type === "loan" ? -1 : 1;
      await db.run(
        `INSERT INTO balances (account_id, as_of, current_cents, available_cents, limit_cents, source)
         VALUES (?, ?, ?, ?, ?, 'plaid')
         ON CONFLICT(account_id, as_of) DO UPDATE SET current_cents = excluded.current_cents,
           available_cents = excluded.available_cents, limit_cents = excluded.limit_cents, source = 'plaid'`,
        [
          id,
          today,
          sign * toCents(a.balances.current),
          toCentsOrNull(a.balances.available),
          toCentsOrNull(a.balances.limit),
        ],
      );
    }
  }
  return ids;
}

/** Settings key: ids of ESPP accounts, whose cash builds up all quarter and empties at the purchase. */
export const ESPP_ACCOUNTS_SETTING = "espp_accounts";

/** True on the days around a quarter's end when an ESPP purchase empties the account. */
export function inEsppPurchaseWindow(date: string): boolean {
  const month = Number(date.slice(5, 7));
  const day = Number(date.slice(8, 10));
  const lastMonth = month % 3 === 0;
  const firstMonth = month % 3 === 1;
  return (lastMonth && day >= 25) || (firstMonth && day <= 15);
}

/**
 * Fidelity sometimes reports an ESPP account as $0 for a day or a few in
 * mid-quarter, then its real balance again. An ESPP's cash only empties at the
 * quarterly purchase, so for the accounts listed in the espp_accounts setting
 * a $0 outside the purchase window is skipped while the account had a real
 * balance in the last 45 days. Every other account is stored as reported, and
 * the raw response is archived either way. To revisit after a full ESPP cycle.
 */
async function isPassingZero(deps: CoreDeps, accountId: string, current: number, today: string): Promise<boolean> {
  if (current !== 0 || inEsppPurchaseWindow(today)) return false;
  const espp = await getSetting<string[]>(deps.db, ESPP_ACCOUNTS_SETTING, []);
  if (!espp.includes(accountId)) return false;
  const rows = await deps.db.all<{ n: number }>(
    "SELECT COUNT(*) AS n FROM balances WHERE account_id = ? AND as_of >= ? AND as_of <= ? AND current_cents != 0",
    [accountId, addDays(today, -45), today],
  );
  return (rows[0]?.n ?? 0) > 0;
}

async function upsertTransaction(
  deps: CoreDeps,
  accountIds: Map<string, string>,
  t: PlaidTransaction,
  nowIso: string,
): Promise<"inserted" | "updated" | null> {
  const { db } = deps;
  const accountId = accountIds.get(t.account_id);
  if (!accountId) return null;
  const pfc = t.personal_finance_category ?? null;
  const shared = [
    t.pending ? 1 : 0,
    t.pending_transaction_id,
    t.date,
    t.authorized_date,
    -toCents(t.amount), // Plaid: positive is money out. Ours: negative is money out.
    t.iso_currency_code ?? "USD",
    t.original_description?.trim() || t.name,
    t.merchant_name,
    pfc?.primary ?? null,
    pfc?.detailed ?? null,
    pfc?.confidence_level ?? null,
    t.merchant_category_code ?? null,
  ];
  const existing = await first<{ id: string }>(
    db,
    "SELECT id FROM transactions WHERE account_id = ? AND external_id = ?",
    [accountId, t.transaction_id],
  );
  if (existing) {
    await db.run(
      `UPDATE transactions SET pending = ?, pending_external_id = ?, posted_date = ?, authorized_date = ?,
         amount_cents = ?, currency = ?, description_raw = ?, merchant_raw = ?, plaid_pfc_primary = ?,
         plaid_pfc_detailed = ?, plaid_pfc_confidence = ?, mcc = ?, updated_at = ?, removed_at = NULL,
         merchant_id = NULL
       WHERE id = ?`,
      [...shared, nowIso, existing.id],
    );
    await followOriginal(db, existing.id, nowIso);
    return "updated";
  }
  const id = deps.newId();
  await db.run(
    `INSERT INTO transactions (id, account_id, source, external_id, pending, pending_external_id, posted_date,
       authorized_date, amount_cents, currency, description_raw, merchant_raw, plaid_pfc_primary,
       plaid_pfc_detailed, plaid_pfc_confidence, mcc, created_at, updated_at)
     VALUES (?, ?, 'plaid', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, accountId, t.transaction_id, ...shared, nowIso, nowIso],
  );
  if (t.pending_transaction_id) {
    await carryOverFromPending(deps, accountId, t.pending_transaction_id, id, nowIso);
  }
  return "inserted";
}

/**
 * A posted transaction replaces its pending version. Anything a person (or
 * Claude) did to the pending row moves to the posted one, then the pending
 * row is soft-deleted. Works whether or not Plaid already sent the pending
 * row in `removed`, because removal is a soft delete.
 */
async function carryOverFromPending(
  deps: CoreDeps,
  accountId: string,
  pendingExternalId: string,
  postedId: string,
  nowIso: string,
): Promise<void> {
  const { db } = deps;
  const pending = await first<{ id: string }>(db, "SELECT id FROM transactions WHERE account_id = ? AND external_id = ?", [accountId, pendingExternalId]);
  if (!pending) return;
  await moveHandWork(db, pending.id, postedId, nowIso);
  await db.run(
    "UPDATE transactions SET removed_at = COALESCE(removed_at, ?), is_split_parent = 0, updated_at = ? WHERE id = ? OR parent_id = ?",
    [nowIso, nowIso, pending.id, pending.id],
  );
}

interface InvestmentData {
  holdings: HoldingsResponse | null;
  transactions: InvestmentTransactionsResponse["investment_transactions"];
  securities: PlaidSecurity[];
}

/**
 * How far back to ask for investment activity: a month before it was last
 * fetched, so nothing is missed after an outage. An account that is new, or
 * has never been asked about and has no activity from Plaid, needs the full
 * two years.
 */
async function investmentsFrom(deps: CoreDeps, conn: ConnectionRow, accounts: PlaidAccount[], end: string): Promise<string> {
  const oldest = addDays(end, -730);
  let from = end;
  for (const a of accounts) {
    if (normalizeAccountType(a.type) !== "investment") continue;
    const row = await first<{ synced: string | null; has_activity: number }>(
      deps.db,
      `SELECT investments_synced_at AS synced,
         EXISTS (SELECT 1 FROM investment_transactions i WHERE i.account_id = accounts.id AND i.source = 'plaid') AS has_activity
       FROM accounts WHERE connection_id = ? AND plaid_account_id = ?`,
      [conn.id, a.account_id],
    );
    const last = row?.synced ?? (row?.has_activity ? conn.last_synced_at : null);
    if (!last) return oldest;
    const day = localDate(new Date(last));
    if (day < from) from = day;
  }
  const start = addDays(from, -30);
  return start < oldest ? oldest : start;
}

async function fetchInvestments(
  deps: CoreDeps,
  source: PlaidSource,
  conn: ConnectionRow,
  accounts: PlaidAccount[],
): Promise<InvestmentData | null> {
  try {
    const holdings = await source.investmentsHoldingsGet();
    const end = localDate(deps.now());
    const start = await investmentsFrom(deps, conn, accounts, end);
    const transactions: InvestmentData["transactions"] = [];
    const securities = [...holdings.securities];
    for (;;) {
      const offset = transactions.length;
      const page = await source.investmentsTransactionsGet(start, end, offset);
      transactions.push(...page.investment_transactions);
      securities.push(...page.securities);
      if (page.investment_transactions.length === 0 || transactions.length >= page.total_investment_transactions) {
        break;
      }
    }
    return { holdings, transactions, securities };
  } catch (err) {
    if (err instanceof PlaidError && INVESTMENT_SKIP_CODES.has(err.errorCode)) return null;
    throw err;
  }
}

function assetClass(s: PlaidSecurity): string {
  return s.is_cash_equivalent ? "cash" : classifySecurity(s.ticker_symbol, s.name, s.type);
}

async function applyInvestments(
  deps: CoreDeps,
  accountIds: Map<string, string>,
  data: InvestmentData,
): Promise<void> {
  const { db } = deps;
  const securityIds = new Map<string, string>();
  for (const s of data.securities) {
    if (securityIds.has(s.security_id)) continue;
    const existing = await first<{ id: string }>(db, "SELECT id FROM securities WHERE plaid_security_id = ?", [
      s.security_id,
    ]);
    const id = existing?.id ?? deps.newId();
    if (!existing) {
      await db.run(
        "INSERT INTO securities (id, plaid_security_id, ticker, name, type, asset_class) VALUES (?, ?, ?, ?, ?, ?)",
        [id, s.security_id, s.ticker_symbol, s.name, s.type, assetClass(s)],
      );
    }
    securityIds.set(s.security_id, id);
  }
  const today = localDate(deps.now());
  // Today's answer replaces today's positions, so one sold since the last sync drops out. An account
  // listed with nothing in it is remembered as empty; one the answer leaves out keeps what it had.
  const listed = new Set((data.holdings?.accounts ?? []).filter((a) => normalizeAccountType(a.type) === "investment").map((a) => a.account_id));
  const holding = new Set((data.holdings?.holdings ?? []).map((h) => h.account_id));
  for (const plaidId of new Set([...listed, ...holding])) {
    const accountId = accountIds.get(plaidId);
    if (!accountId) continue;
    await db.run("DELETE FROM holdings WHERE account_id = ? AND as_of = ?", [accountId, today]);
    await db.run("UPDATE accounts SET positions_empty_on = ? WHERE id = ?", [holding.has(plaidId) ? null : today, accountId]);
  }
  for (const accountId of accountIds.values()) {
    await db.run("UPDATE accounts SET investments_synced_at = ? WHERE id = ? AND type = 'investment'", [deps.now().toISOString(), accountId]);
  }
  for (const h of data.holdings?.holdings ?? []) {
    const accountId = accountIds.get(h.account_id);
    const securityId = securityIds.get(h.security_id);
    if (!accountId || !securityId) continue;
    await db.run(
      `INSERT INTO holdings (account_id, security_id, as_of, quantity, price, value_cents, cost_basis_cents)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(account_id, security_id, as_of) DO UPDATE SET quantity = excluded.quantity,
         price = excluded.price, value_cents = excluded.value_cents, cost_basis_cents = excluded.cost_basis_cents`,
      [
        accountId,
        securityId,
        today,
        h.quantity,
        h.institution_price,
        toCents(h.institution_value),
        toCentsOrNull(h.cost_basis),
      ],
    );
  }
  for (const t of data.transactions) {
    const accountId = accountIds.get(t.account_id);
    if (!accountId) continue;
    await db.run(
      `INSERT INTO investment_transactions (id, account_id, external_id, date, security_id, type, subtype,
         quantity, price, amount_cents, fees_cents, description)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(account_id, external_id) DO UPDATE SET date = excluded.date, type = excluded.type,
         subtype = excluded.subtype, quantity = excluded.quantity, price = excluded.price,
         amount_cents = excluded.amount_cents, fees_cents = excluded.fees_cents, description = excluded.description`,
      [
        deps.newId(),
        accountId,
        t.investment_transaction_id,
        t.date,
        t.security_id ? (securityIds.get(t.security_id) ?? null) : null,
        t.type,
        t.subtype,
        t.quantity,
        t.price,
        -toCents(t.amount),
        toCentsOrNull(t.fees),
        t.name,
      ],
    );
  }
}
