import { currentBills, withBills } from "../bills.ts";
import { listAlerts, refreshAlerts } from "../alerts.ts";
import { listBenefits } from "../benefits.ts";
import { budgetStatus } from "../budgets.ts";
import { listRules } from "../categorize/rules.ts";
import type { TransferKind } from "../categorize/settle.ts";
import type { SqlDriver } from "../db/driver.ts";
import { getSetting } from "../db/seed.ts";
import { type CoreDeps, localDate } from "../deps.ts";
import { weeklyDigest } from "../digest.ts";
import { documentText, listDocuments } from "../documents/importer.ts";
import { DOCUMENT_KINDS, type DocumentKind } from "../documents/types.ts";
import { stockRoutine } from "../equity.ts";
import { esppSales } from "../esppSales.ts";
import { InvalidInput } from "../errors.ts";
import { cashFlowByMonth, monthOf, netWorthHistory, overview, shiftMonth, spendingBreakdown } from "../insights.ts";
import {
  type BenefitInput,
  categorizeTransactions,
  cleanTags,
  createManualAccount,
  createRule,
  deleteEquityGrant,
  deleteRule,
  deleteScenario,
  dismissAlerts,
  type GrantSchedule,
  type ManualAccountInput,
  markTransfer,
  patchTransactions,
  recordBenefitUse,
  recordNetWorthSnapshot,
  type SplitPart,
  saveBenefit,
  saveEquityGrant,
  saveScenario,
  setBudget,
  setManualBalance,
  setPlanProfile,
  setSecurityClass,
  setTaxSplit,
  splitTransaction,
  type TransactionPatch,
  undo,
  unmarkTransfer,
  updateAccount,
  updateRecurring,
  updateRule,
} from "../mutations.ts";
import { listPaychecks, paycheckLines, payrollYears } from "../payroll.ts";
import { listScenarios, PROJECTION_KINDS, type ProjectionKind, planInputs, runProjection, socialSecurityView } from "../plan.ts";
import { listAccounts, listCategories, listConnections, listTransactions, type ReviewTab, syncHistory } from "../queries.ts";
import { listRecurring, seriesCharges, upcomingCharges } from "../recurring.ts";
import { listAlwaysReview, setAlwaysReview } from "../review.ts";
import { manualTasks } from "../tasks.ts";
import { taxFormsOverview } from "../taxForms.ts";
import { ASSET_CLASSES, type AssetClass, allocation, BUCKETS, contributions, equityView, listSnapshots, netWorthBreakdown, TAX_TREATMENTS, type Vest } from "../wealth.ts";
import { CHECK_TOOLS } from "./checkTools.ts";
import { ADVISOR_TOOLS } from "./advisorTools.ts";
import { BILL_TOOLS } from "./billTools.ts";
import { GIFT_TOOLS } from "./giftTools.ts";
import { ORDER_TOOLS } from "./orderTools.ts";
import { claudeInbox, holdingsReport, recordReviewRun, reviewQueue, type SummaryGroup, type SummaryKind, spendingSummary, syncStatus } from "./reports.ts";
import { checkSelect, SQL_ROW_LIMIT } from "./sql.ts";
import { isDay } from "../util/money.ts";

/** What the tools run against. */
export interface McpContext {
  /** A read-only connection. Every read tool uses this one. */
  read: SqlDriver;
  /** The writable connection and the rest of core's host, for write tools. */
  deps: CoreDeps;
  /**
   * Run one already-checked SELECT on a read-only connection, stopping after
   * `maxRows` rows and giving up after the time limit. The host supplies this
   * so it can enforce the timeout (Node runs it in a worker it can stop).
   */
  runSql?: (sql: string, maxRows: number) => Promise<{ rows: Record<string, unknown>[]; truncated: boolean }>;
  /** Run a full sync now. Absent where there's nothing to sync (tests). */
  syncNow?: () => Promise<unknown>;
  /** Import documents from files or folders on this Mac, or scan the watched folders. Absent outside the Node host. */
  importDocuments?: (paths: string[], options?: { preview?: boolean; keepAll?: boolean; files?: { path: string; kind?: DocumentKind; title?: string }[] }) => Promise<unknown>;
}

type Args = Record<string, unknown>;
type JsonSchema = Record<string, unknown>;

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  /** True for tools that change nothing. */
  readOnly: boolean;
  run(ctx: McpContext, args: Args): Promise<unknown>;
}

// --- argument helpers ------------------------------------------------------

const str = (args: Args, key: string, required = false): string | undefined => {
  const v = args[key];
  if (v === undefined || v === null || v === "") {
    if (required) throw new InvalidInput(`${key} is required`);
    return undefined;
  }
  if (typeof v !== "string") throw new InvalidInput(`${key} must be text`);
  return v;
};
const int = (args: Args, key: string): number | undefined => {
  let v = args[key];
  if (v === undefined || v === null) return undefined;
  // Some clients send numbers as text.
  if (typeof v === "string" && /^-?\d{1,15}$/.test(v.trim())) v = Number(v);
  if (typeof v !== "number" || !Number.isInteger(v)) throw new InvalidInput(`${key} must be a whole number`);
  return v;
};
const bool = (args: Args, key: string): boolean | undefined => {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (v === "true" || v === "false") return v === "true";
  if (typeof v !== "boolean") throw new InvalidInput(`${key} must be true or false`);
  return v;
};
const ids = (args: Args, key: string): string[] => {
  const v = args[key];
  if (!Array.isArray(v) || v.length === 0 || !v.every((x) => typeof x === "string")) {
    throw new InvalidInput(`${key} must be a non-empty list of ids`);
  }
  return v as string[];
};
const date = (args: Args, key: string, required = false): string | undefined => {
  const v = str(args, key, required);
  if (v !== undefined && !isDay(v)) throw new InvalidInput(`${key} must be a date like 2026-11-15`);
  return v;
};

const today = (ctx: McpContext) => localDate(ctx.deps.now());

// --- schemas ---------------------------------------------------------------

const object = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const S = {
  date: (description: string) => ({ type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description }),
  text: (description: string) => ({ type: "string", description }),
  int: (description: string) => ({ type: "integer", description }),
  bool: (description: string) => ({ type: "boolean", description }),
  ids: (description: string) => ({ type: "array", items: { type: "string" }, minItems: 1, description }),
  /** The same field, where null clears it or goes back to what the data says. */
  orNull: <T extends { type: string }>(schema: T) => ({ ...schema, type: [schema.type, "null"] }),
  fields: (description: string) => ({ type: "object", additionalProperties: true, description }),
};
const MATCH_SCHEMA: JsonSchema = {
  type: "object",
  description:
    "Conditions that must all hold. merchant_key is the normalized merchant (from review_queue or query_transactions). Amount bounds compare the size of the amount in cents, ignoring sign; use direction for the sign.",
  properties: {
    merchant_key: S.text("Normalized merchant key, e.g. BLUE DOOR PIZZA"),
    description_contains: S.text("Case-insensitive text anywhere in the bank's description"),
    description_regex: S.text("Case-insensitive regular expression on the bank's description"),
    account_id: S.text("Only this account"),
    amount_min_cents: S.int("Smallest size of amount, in cents"),
    amount_max_cents: S.int("Largest size of amount, in cents"),
    direction: { type: "string", enum: ["in", "out"], description: "in is money arriving, out is money leaving" },
    plaid_pfc_detailed: S.text("Plaid's detailed category, e.g. FOOD_AND_DRINK_RESTAURANT"),
  },
  additionalProperties: false,
};

/** Transactions as Claude sees them: the useful columns, nothing else. */
export function compact(rows: Awaited<ReturnType<typeof listTransactions>>["rows"]) {
  return rows.map((t) => ({
    id: t.id,
    date: t.posted_date,
    amount_cents: t.amount_cents,
    merchant: t.label,
    description: t.description_raw,
    merchant_key: t.merchant_key,
    account: t.account_mask ? `${t.account_name} ••${t.account_mask}` : t.account_name,
    category_id: t.category_id,
    category: t.category_name,
    set_by: t.category_source,
    ...(t.note ? { note: t.note } : {}),
    ...(t.order
      ? { order: { store: t.order.store, ordered_on: t.order.ordered_on, kind: t.order.kind, confidence: t.order.confidence, ...(t.order.items_add_up ? {} : { items_add_up: false }), ...(t.order.charges > 1 ? { paid_in_charges: t.order.charges } : {}), items: t.order.items.slice(0, 10).map((i) => ({ name: i.name, total_cents: i.total_cents })), ...(t.order.items.length > 10 ? { more_items: t.order.items.length - 10 } : {}) } }
      : {}),
    ...(t.possible_receipts.length ? { possible_receipts: t.possible_receipts } : {}),
    ...(t.app_payment
      ? {
          app_payment: {
            app: t.app_payment.app,
            ...(t.app_payment.person_name ? { whose: t.app_payment.person_name } : {}),
            type: t.app_payment.type,
            date: t.app_payment.posted_on,
            with: t.app_payment.counterparty,
            memo: t.app_payment.note,
            confidence: t.app_payment.confidence,
            ...(t.app_payment.parts.length ? { carried: t.app_payment.parts.slice(0, 10).map((p) => ({ date: p.posted_on, with: p.counterparty, memo: p.note, amount_cents: p.amount_cents })) } : {}),
          },
        }
      : {}),
    ...(t.tags.length ? { tags: t.tags } : {}),
    ...(t.flag ? { flag: t.flag } : {}),
    ...(t.review_reasons.length && !t.reviewed_at ? { review_reasons: t.review_reasons } : {}),
    ...(t.pending ? { pending: true } : {}),
    ...(t.excluded ? { excluded: true } : {}),
    ...(t.transfer_peer_id ? { transfer: { kind: t.transfer_kind, other_side: t.transfer_peer_id, other_account: t.transfer_peer_account } } : {}),
  }));
}

// --- the tools -------------------------------------------------------------

const READ: ToolDef[] = [
  {
    name: "overview",
    description:
      "Start here. Net worth, this month's spending against the typical month and the budget, the review queue size by reason, connection health, charges due this week and open alerts. Money is integer cents; negative is money out.",
    inputSchema: object({}),
    readOnly: true,
    async run(ctx) {
      const o = await overview(ctx.read, today(ctx));
      const connections = await listConnections(ctx.read);
      const alerts = (await listAlerts(ctx.read, { limit: 20 })).map((x) => ({ id: x.id, kind: x.kind, date: x.date, message: x.message }));
      const budget = await budgetStatus(ctx.read, o.month.month, o.today);
      const upcoming = withBills(upcomingCharges(await listRecurring(ctx.read, o.today), o.today, 7), await currentBills(ctx.read, o.today), o.today);
      return {
        today: o.today,
        net_worth: o.net_worth,
        this_month: o.month,
        last_6_months: o.cash_flow,
        top_spending_categories_this_month: o.top_categories.map((c) => ({ id: c.category_id, name: c.name, total_cents: c.total_cents })),
        review_queue: o.review,
        connections: connections.map((c) => ({ institution: c.institution_name, status: c.status, last_synced_at: c.last_synced_at })),
        budget_this_month: budget.lines.some((l) => l.budget_cents !== null)
          ? {
              available_cents: budget.totals.available_cents,
              spent_in_budgeted_cents: budget.totals.budgeted_spent_cents,
              expected_by_now_cents: budget.totals.expected_by_now_cents,
              over: budget.lines.filter((l) => l.budget_cents !== null && l.spent_cents > l.available_cents).map((l) => l.name),
            }
          : null,
        charges_due_next_7_days: upcoming.map((u) => ({ date: u.date, merchant: u.label, amount_cents: u.amount_cents })),
        open_alerts: alerts,
      };
    },
  },
  {
    name: "list_accounts",
    description: "Every open account with its latest balance (cents; credit cards and loans are negative), type and tax treatment.",
    inputSchema: object({}),
    readOnly: true,
    run: async (ctx) => ({ accounts: await listAccounts(ctx.read) }),
  },
  {
    name: "query_transactions",
    description:
      "Find transactions. A row whose store order is known carries order, with the items bought; a Venmo row carries app_payment, with the memo, who it was with and whose Venmo it is (for a cash-out, the payments it carried). All filters are optional and combine. Returns up to `limit` rows (default 50, at most 200), newest first, plus the total count and net sum of everything that matched. Amounts are cents; negative is money out. Split originals are hidden; their parts are shown.",
    inputSchema: object({
      from: S.date("First date, inclusive"),
      to: S.date("Last date, inclusive"),
      account_id: S.text("One account"),
      category_id: S.text("One category id (see list_categories)"),
      group_id: S.text("One category group id"),
      kind: { type: "string", enum: ["income", "expense", "transfer", "investment"], description: "Category kind" },
      merchant: S.text("Case-insensitive text in the merchant name, merchant key or description"),
      text: S.text("Case-insensitive text in the description, merchant, note, category name or the items bought"),
      min_amount_cents: S.int("Smallest size of amount in cents, ignoring sign"),
      max_amount_cents: S.int("Largest size of amount in cents, ignoring sign"),
      direction: { type: "string", enum: ["in", "out"] },
      needs_review: S.bool("Only what is waiting in Review"),
      limit: S.int("Rows to return, 1 to 200 (default 50)"),
      offset: S.int("Rows to skip, for paging"),
    }),
    readOnly: true,
    async run(ctx, a) {
      const limit = Math.min(Math.max(int(a, "limit") ?? 50, 1), 200);
      const direction = str(a, "direction");
      if (direction !== undefined && direction !== "in" && direction !== "out") throw new InvalidInput("direction must be in or out");
      const res = await listTransactions(ctx.read, {
        limit,
        offset: Math.max(int(a, "offset") ?? 0, 0),
        from: date(a, "from"),
        to: date(a, "to"),
        accountId: str(a, "account_id"),
        categoryId: str(a, "category_id"),
        groupId: str(a, "group_id"),
        kind: str(a, "kind"),
        merchantLike: str(a, "merchant"),
        q: str(a, "text"),
        minCents: int(a, "min_amount_cents"),
        maxCents: int(a, "max_amount_cents"),
        direction,
        review: bool(a, "needs_review") ? ("all" satisfies ReviewTab) : undefined,
      });
      return { total: res.total, sum_cents: res.sum_cents, returned: res.rows.length, transactions: compact(res.rows) };
    },
  },
  {
    name: "spending_summary",
    description:
      "Totals for a date range grouped by category, category group, merchant or month. kind is expense (default), income or all. Totals are signed cents: spending is negative, refunds reduce it. Transfers, card payments, investment moves, pending and excluded rows are left out.",
    inputSchema: object(
      {
        from: S.date("First date, inclusive"),
        to: S.date("Last date, inclusive"),
        group_by: { type: "string", enum: ["category", "group", "merchant", "month"] },
        kind: { type: "string", enum: ["expense", "income", "all"] },
        limit: S.int("Most groups to return (default 100)"),
      },
      ["from", "to"],
    ),
    readOnly: true,
    run: async (ctx, a) =>
      spendingSummary(ctx.read, {
        from: date(a, "from", true)!,
        to: date(a, "to", true)!,
        groupBy: str(a, "group_by") as SummaryGroup | undefined,
        kind: str(a, "kind") as SummaryKind | undefined,
        limit: int(a, "limit"),
      }),
  },
  {
    name: "money_flow",
    description:
      "Where income went in a date range, from pay before anything comes out of it. full (from pay stubs): sources (salary, bonus, stock, employer match, other income), direct (taxes, 401(k), HSA, ESPP and the rest taken before the bank) and bank (spending groups and what was saved). take_home counts only what reached the bank. full is null when no pay stub covers the range. Amounts are positive cents and both sides add up. notes say what's missing: pay with no stub, pay from before the bank data starts, or taxes that are withheld amounts because that year's return isn't in.",
    inputSchema: object({ from: S.date("First date, inclusive"), to: S.date("Last date, inclusive") }, ["from", "to"]),
    readOnly: true,
    run: async (ctx, a) => (await spendingBreakdown(ctx.read, date(a, "from", true)!, date(a, "to", true)!)).flow,
  },
  {
    name: "cash_flow",
    description: "Income, spending and savings rate for each month, oldest first. Spending is shown positive here.",
    inputSchema: object({ months: S.int("How many months, 1 to 60 (default 12)"), to_month: S.text("Last month, YYYY-MM (default this month)") }),
    readOnly: true,
    async run(ctx, a) {
      const months = Math.min(Math.max(int(a, "months") ?? 12, 1), 60);
      const end = str(a, "to_month") ?? monthOf(today(ctx));
      if (!/^\d{4}-\d{2}$/.test(end)) throw new InvalidInput("to_month must look like 2026-11");
      const rows = await cashFlowByMonth(ctx.read, shiftMonth(end, -(months - 1)), end);
      return {
        months: rows.map((m) => ({
          ...m,
          saved_cents: m.income_cents - m.spending_cents,
          savings_rate: m.income_cents > 0 ? Math.round(((m.income_cents - m.spending_cents) / m.income_cents) * 1000) / 1000 : null,
        })),
      };
    },
  },
  {
    name: "net_worth_history",
    description: "Assets, liabilities and net worth at each month end, plus today. Cents.",
    inputSchema: object({ months: S.int("How many months back, 1 to 240 (default 24)") }),
    readOnly: true,
    run: async (ctx, a) => ({ points: await netWorthHistory(ctx.read, today(ctx), Math.min(Math.max(int(a, "months") ?? 24, 1), 240)) }),
  },
  {
    name: "holdings",
    description: "Latest investment positions per account, with allocation by asset class and by tax treatment, the same as the Investments page. by_tax_treatment divides an account by its tax split (Roth and pre-tax) where one is set; a position names only its account's main treatment. An account with a balance but no positions counts as other. Accounts left out of net worth aren't here. Values in cents.",
    inputSchema: object({}),
    readOnly: true,
    run: async (ctx) => holdingsReport(ctx.read),
  },
  {
    name: "net_worth",
    description:
      "Net worth now from each account's latest balance, by bucket (cash, taxable, roth, traditional, hsa, property, vehicles, other, credit, loans), with every account, its owner and whether a manual balance is stale (older than about a quarter). Also the recorded snapshots (source import from a spreadsheet, close from the automatic quarter-end snapshot) and unvested RSUs, which are not counted in net worth. Cents.",
    inputSchema: object({}),
    readOnly: true,
    run: async (ctx) => {
      const equity = await equityView(ctx.read, today(ctx));
      return {
        ...(await netWorthBreakdown(ctx.read, today(ctx))),
        snapshots: await listSnapshots(ctx.read),
        unvested_rsu_cents: equity.unvested_cents,
      };
    },
  },
  {
    name: "investments",
    description:
      "Investments: allocation by asset class and by tax treatment (shares sum to 1), every position with its security_id and asset_class (asset_class_set_by null means the classifier chose it), investment accounts, and contributions so far this year (or the given year) against the IRS limits per person. Values in cents.",
    inputSchema: object({ year: S.int("Tax year for contributions (default this year)") }),
    readOnly: true,
    run: async (ctx, a) => {
      const year = int(a, "year") ?? Number(today(ctx).slice(0, 4));
      return {
        allocation: await allocation(ctx.read),
        contributions: { year, hsa_coverage: await getSetting<string>(ctx.read, "hsa_coverage", "family"), lines: await contributions(ctx.read, year) },
      };
    },
  },
  {
    name: "equity_grants",
    description:
      "RSU and ESPP grants with each vest (date, shares or value, whether vested), valued at the latest price the data has for the ticker. Unvested value is shown on its own and never counted in net worth. " +
      "Grants read from the employer's stock award export carry award_type, awarded_shares and vest_events: each vest that happened with its price, the income it added to wages, taxes withheld and the shares kept. " +
      "routine follows each lot of vested or ESPP shares through the stock plan account: stage waiting (vested, not arrived yet), to_sell, to_move (sold and reinvested, not moved yet) or done, with what it was sold for, what was bought and where it went. usual_fund and usual_destination are what the user has done before; steps says it in words. " +
      "espp has this year's sales of ESPP shares, first in first out: what counts as pay (ordinaryIncomeCents), the gain, and whether the sale was qualifying; incomplete lists shares sold that still need prices from Form 3922 (add them with save_equity_grant). Not advice.",
    inputSchema: object({}),
    readOnly: true,
    run: async (ctx) => ({ ...(await equityView(ctx.read, today(ctx))), routine: await stockRoutine(ctx.read, today(ctx)), espp: await esppSales(ctx.read, Number(today(ctx).slice(0, 4))) }),
  },
  {
    name: "manual_tasks",
    description:
      "Things only the user can fetch, and whether each is due: the employer's stock award export (after award season or a new award), the next pay stub, a Social Security Statement each year (and the spouse's), the 401(k) balance by source each quarter, manual account values each quarter. Each has why, how (where to get it and what to do with it), status due or ok, due_since, next_due and last_done. Files saved to Downloads are picked up within the hour.",
    inputSchema: object({}),
    readOnly: true,
    run: async (ctx) => ({ today: today(ctx), tasks: await manualTasks(ctx.read, today(ctx)) }),
  },
  {
    name: "review_queue",
    description:
      "What is waiting in Review, grouped by merchant, biggest groups first. Each group carries the merchant key, Plaid's category and confidence, how this merchant was categorized before, a suggested category when its history agrees, any rule already on it, and `varies` (true for merchants like Amazon or Venmo whose charges mean different things). Enough to decide a group without more calls.",
    inputSchema: object({
      reason: { type: "string", enum: ["uncategorized", "large", "unfamiliar", "unusual", "asked", "question", "overlap", "split_changed", "receipt", "flagged"], description: "Only this reason. receipt: a saved receipt fits this charge and another one equally well; settle it with link_receipt. overlap: a row from an imported file that the bank feed may have sent too, so it may be counted twice. split_changed: the bank changed the amount of a split charge, and the largest part took the difference" },
      limit: S.int("Most merchant groups, 1 to 100 (default 30)"),
      per_merchant: S.int("Most transactions listed per group (default 8)"),
    }),
    readOnly: true,
    run: async (ctx, a) => reviewQueue(ctx.read, { reason: str(a, "reason"), limit: int(a, "limit"), perMerchant: int(a, "per_merchant") }),
  },
  {
    name: "claude_inbox",
    description:
      "What Dan has asked Claude to handle: transactions he answered in Review with a note and handed over, plus any note of his mentioning @claude. File each with handle_transaction. Check this at the start of every run and whenever Dan mentions his notes.",
    inputSchema: object({}),
    readOnly: true,
    run: async (ctx) => claudeInbox(ctx.read),
  },
  {
    name: "always_review",
    description:
      "Merchants Dan always wants to see in Review so he can say what was bought (for example Amazon or Costco). Without merchant_key, lists them. With merchant_key and on, turns it on or off. Use it when Dan asks to always see a merchant.",
    inputSchema: object({
      merchant_key: S.text("The merchant's normalized key, as review_queue or query_transactions give it"),
      label: S.text("How to show the merchant (defaults to the key)"),
      on: S.bool("true to always ask Dan about this merchant, false to stop"),
    }),
    readOnly: false,
    async run(ctx, a) {
      const key = str(a, "merchant_key");
      if (!key) return { always: await listAlwaysReview(ctx.read) };
      const on = bool(a, "on");
      if (on === undefined) throw new InvalidInput("Give on: true or false");
      return { always: await setAlwaysReview(ctx.deps.db, key, str(a, "label") ?? key, on) };
    },
  },
  {
    name: "list_categories",
    description: "Every category with its id, group and kind (income, expense, transfer, investment). Use the ids in other tools.",
    inputSchema: object({}),
    readOnly: true,
    run: async (ctx) => ({
      categories: (await listCategories(ctx.read)).filter((c) => !c.hidden).map((c) => ({ id: c.id, name: c.name, group: c.group_name, kind: c.kind })),
    }),
  },
  {
    name: "list_rules",
    description: "Every categorizing rule in the order they are tried (lowest priority first), with how many transactions each currently decides.",
    inputSchema: object({}),
    readOnly: true,
    run: async (ctx) => ({ rules: await listRules(ctx.read) }),
  },
  {
    name: "sync_status",
    description:
      "Each connection's status, last sync and Plaid consent expiry, the latest sync runs, how many of the Plaid connection slots are used, and history: per connection, each of the last 14 days as ok, recovered (a run failed, a later one worked), error, login_required or none.",
    inputSchema: object({}),
    readOnly: true,
    run: async (ctx) => ({ ...(await syncStatus(ctx.read)), history: await syncHistory(ctx.read, today(ctx), 14) }),
  },
  {
    name: "budget_status",
    description:
      "Budgets for a month (default this month): per category the budget, any rollover carried from last month, spent (net of refunds, the same figure as spending_summary) and remaining, plus totals, spending in categories without a budget, and expected_by_now_cents (where spending would be at an even pace). elapsed is the share of the month gone.",
    inputSchema: object({ month: { type: "string", pattern: "^\\d{4}-\\d{2}$", description: "YYYY-MM; default this month" } }),
    readOnly: true,
    async run(ctx, a) {
      const month = str(a, "month") ?? monthOf(today(ctx));
      if (!/^\d{4}-\d{2}$/.test(month)) throw new InvalidInput("month must look like 2026-11");
      return budgetStatus(ctx.read, month, today(ctx));
    },
  },
  {
    name: "recurring_list",
    description:
      "Recurring charges found in the data (subscriptions and bills): cadence, latest amount (negative), the amount before a price increase, next expected date, whether it's late, status (active, ended, ignored) and yearly cost. Also the charges expected in the next `days` days (default 30). Give series_id to list one series' charges.",
    inputSchema: object({
      days: S.int("How far ahead to list upcoming charges, 1 to 90 (default 30)"),
      include_ended: S.bool("Include ended and ignored series (default false)"),
      series_id: S.text("List the charges of this series instead"),
    }),
    readOnly: true,
    async run(ctx, a) {
      const id = str(a, "series_id");
      if (id) return { series_id: id, charges: await seriesCharges(ctx.read, id) };
      const all = await listRecurring(ctx.read, today(ctx));
      const days = Math.min(Math.max(int(a, "days") ?? 30, 1), 90);
      const series = bool(a, "include_ended") ? all : all.filter((x) => x.status === "active");
      const active = all.filter((x) => x.status === "active");
      return {
        today: today(ctx),
        yearly_total_cents: active.reduce((n, x) => n + x.yearly_cents, 0),
        series: series.map((x) => ({
          id: x.id,
          merchant: x.label,
          account: x.account_mask ? `${x.account_name} ••${x.account_mask}` : x.account_name,
          cadence: x.cadence,
          amount_cents: x.amount_cents,
          ...(x.previous_amount_cents !== null ? { previous_amount_cents: x.previous_amount_cents, price_changed_on: x.price_changed_on } : {}),
          next_expected_date: x.next_expected_date,
          ...(x.late ? { late: true } : {}),
          status: x.status,
          subscription: x.is_subscription === 1,
          category: x.category_name,
          charges: x.charge_count,
          since: x.first_date,
          yearly_cents: x.yearly_cents,
        })),
        upcoming: withBills(upcomingCharges(all, today(ctx), days), await currentBills(ctx.read, today(ctx)), today(ctx)),
      };
    },
  },
  {
    name: "alerts_list",
    description:
      "Open alerts, newest first: possible duplicate charges, large charges, new merchants, fees, price increases, new subscriptions, missed recurring charges and connections needing a sign-in. Each has an id for dismiss_alert and, where it applies, the transaction_id or series_id it's about.",
    inputSchema: object({ include_dismissed: S.bool("Include dismissed alerts (default false)") }),
    readOnly: true,
    run: async (ctx, a) => ({ alerts: await listAlerts(ctx.read, { includeDismissed: bool(a, "include_dismissed") ?? false }) }),
  },
  {
    name: "weekly_digest",
    description:
      "The facts for a weekly review of the last 7 days, worked out the same way every time: spending by group against the 8-week weekly average, the largest charges, new merchants, open alerts, budget pace this month, the Review queue and charges due in the next 14 days. Narrate it; don't recompute it.",
    inputSchema: object({}),
    readOnly: true,
    run: async (ctx) => weeklyDigest(ctx.read, today(ctx)),
  },
  {
    name: "run_sql",
    description: `Run one read-only SELECT (or WITH ... SELECT) against the database, for questions no other tool answers. At most ${SQL_ROW_LIMIT} rows; stopped after 5 seconds. Main tables: transactions (amount_cents, posted_date, category_id, merchant_id, account_id, removed_at, is_split_parent, excluded, pending, note), categories, category_groups, merchants (normalized_key), accounts, balances (account_id, as_of, current_cents), holdings, securities, rules, changes. Leave out rows with removed_at set (investment_transactions has it too) and split originals (is_split_parent = 1).`,
    inputSchema: object({ sql: S.text("One SELECT statement") }, ["sql"]),
    readOnly: true,
    async run(ctx, a) {
      const sql = checkSelect(a.sql);
      if (ctx.runSql) return ctx.runSql(sql, SQL_ROW_LIMIT);
      const rows = await ctx.read.all(`SELECT * FROM (${sql}) LIMIT ${SQL_ROW_LIMIT + 1}`);
      return { rows: rows.slice(0, SQL_ROW_LIMIT), truncated: rows.length > SQL_ROW_LIMIT };
    },
  },
];

const WRITE: ToolDef[] = [
  {
    name: "categorize_transactions",
    description:
      "Set one category on one or more transactions, locking them so nothing automatic changes them again. They leave the uncategorized part of Review. With create_rule, each merchant among them gets a rule sending its future charges to this category: use it only when the merchant is unambiguous. For merchants that vary (Amazon, Costco, Venmo, PayPal, checks), set remember to false and make no rule. Returns batch_id for undo.",
    inputSchema: object(
      {
        ids: S.ids("Transaction ids"),
        category_id: S.text("Category id (see list_categories)"),
        create_rule: S.bool("Also make a merchant rule for each merchant (default false)"),
        remember: S.bool("Let this become the merchant's default category (default true). Turn off for merchants that vary."),
      },
      ["ids", "category_id"],
    ),
    readOnly: false,
    run: async (ctx, a) => {
      const r = await categorizeTransactions(ctx.deps, ids(a, "ids"), str(a, "category_id", true)!, "claude", {
        createRule: bool(a, "create_rule") ?? false,
        remember: bool(a, "remember"),
      });
      return { batch_id: r.batch_id, change_ids: r.change_ids, updated: r.updated, rules: r.rules.map((x) => ({ id: x.id, match: x.match, category_id: x.actions.category_id })) };
    },
  },
  {
    name: "create_rule",
    description:
      "Create a categorizing rule. It applies to future transactions and to existing ones that no person or Claude categorized by hand. Call with dry_run true first whenever it might change more than 20 transactions, and tell the user the count. Returns how many existing transactions changed (or would) and a sample.",
    inputSchema: object(
      {
        match: MATCH_SCHEMA,
        category_id: S.text("Category id to set"),
        priority: S.int("Lower runs first (default 100)"),
        enabled: S.bool("Default true"),
        dry_run: S.bool("Report what would change and save nothing"),
      },
      ["match", "category_id"],
    ),
    readOnly: false,
    run: async (ctx, a) =>
      createRule(
        ctx.deps,
        { match: a.match, category_id: str(a, "category_id", true)!, priority: int(a, "priority"), enabled: bool(a, "enabled") },
        { actor: "claude", dryRun: bool(a, "dry_run") ?? false },
      ),
  },
  {
    name: "update_rule",
    description:
      "Change a rule's match, category, priority or enabled. Call with dry_run true first whenever it might change more than 20 transactions. Returns how many existing transactions changed (or would).",
    inputSchema: object(
      {
        id: S.text("Rule id"),
        match: MATCH_SCHEMA,
        category_id: S.text("New category id"),
        priority: S.int("Lower runs first"),
        enabled: S.bool("Turn the rule on or off"),
        dry_run: S.bool("Report what would change and save nothing"),
      },
      ["id"],
    ),
    readOnly: false,
    run: async (ctx, a) =>
      updateRule(
        ctx.deps,
        str(a, "id", true)!,
        { match: a.match, category_id: str(a, "category_id"), priority: int(a, "priority"), enabled: bool(a, "enabled") },
        { actor: "claude", dryRun: bool(a, "dry_run") ?? false },
      ),
  },
  {
    name: "delete_rule",
    description: "Delete a rule. Its transactions go back through merchant memory and Plaid's category. Accepts dry_run.",
    inputSchema: object({ id: S.text("Rule id"), dry_run: S.bool("Report what would change and save nothing") }, ["id"]),
    readOnly: false,
    run: async (ctx, a) => deleteRule(ctx.deps, str(a, "id", true)!, { actor: "claude", dryRun: bool(a, "dry_run") ?? false }),
  },
  {
    name: "split_transaction",
    description:
      "Split one transaction into parts with their own categories, e.g. one store receipt that was part groceries and part household. Part amounts are cents with the same sign as the original and must add up to it exactly. An empty parts list removes an existing split.",
    inputSchema: object(
      {
        id: S.text("Transaction id"),
        parts: {
          type: "array",
          items: object({ amount_cents: S.int("Signed cents, same sign as the original"), category_id: S.text("Category id"), note: S.text("Optional note") }, ["amount_cents", "category_id"]),
        },
      },
      ["id", "parts"],
    ),
    readOnly: false,
    async run(ctx, a) {
      if (!Array.isArray(a.parts)) throw new InvalidInput("parts must be a list");
      const parts: SplitPart[] = a.parts.map((p) => {
        const part = (p ?? {}) as Args;
        return { amount_cents: int(part, "amount_cents") ?? Number.NaN, category_id: str(part, "category_id", true)!, note: str(part, "note") ?? null };
      });
      return splitTransaction(ctx.deps, str(a, "id", true)!, parts, "claude");
    },
  },
  {
    name: "annotate_transaction",
    description:
      "Set a transaction's note, its tags (the full list, replacing what is there; [] clears them) or excluded (true leaves it out of every total). Only the fields given change.",
    inputSchema: object(
      {
        id: S.text("Transaction id"),
        note: { type: ["string", "null"], description: "Note text; null or empty clears it" },
        tags: { type: "array", items: { type: "string" }, description: "Full list of tag names" },
        excluded: S.bool("Leave out of totals"),
      },
      ["id"],
    ),
    readOnly: false,
    async run(ctx, a) {
      const patch: TransactionPatch = {};
      if (a.note !== undefined) {
        if (a.note !== null && typeof a.note !== "string") throw new InvalidInput("note must be text or null");
        patch.note = a.note as string | null;
      }
      if (a.tags !== undefined) patch.tags = cleanTags(a.tags);
      const excluded = bool(a, "excluded");
      if (excluded !== undefined) patch.excluded = excluded;
      if (Object.keys(patch).length === 0) throw new InvalidInput("Give note, tags or excluded");
      const r = await patchTransactions(ctx.deps, [str(a, "id", true)!], patch, "claude", { tool: "annotate_transaction" });
      return { batch_id: r.change_ids.length ? r.batch_id : null, change_ids: r.change_ids };
    },
  },
  {
    name: "review_transactions",
    description:
      "Mark transactions reviewed, taking them out of Review. Optionally set a category on all of them, a note saying what the charge was, or a flag: suspicious keeps it on the Flagged tab for the user, resolved clears a flag. Setting a category here never makes a rule; use categorize_transactions with create_rule for that.",
    inputSchema: object(
      {
        ids: S.ids("Transaction ids"),
        category_id: S.text("Optional category id for all of them"),
        note: S.text("Optional note for all of them"),
        flag: { type: "string", enum: ["suspicious", "resolved"] },
        remember: S.bool("With category_id: let it become the merchant's default (default true)"),
      },
      ["ids"],
    ),
    readOnly: false,
    async run(ctx, a) {
      const patch: TransactionPatch = { reviewed: true };
      const category = str(a, "category_id");
      if (category) patch.category_id = category;
      const note = str(a, "note");
      if (note !== undefined) patch.note = note;
      const flag = str(a, "flag");
      if (flag !== undefined) patch.flag = flag as TransactionPatch["flag"];
      const r = await patchTransactions(ctx.deps, ids(a, "ids"), patch, "claude", { tool: "review_transactions", remember: bool(a, "remember") });
      return { batch_id: r.change_ids.length ? r.batch_id : null, change_ids: r.change_ids, updated: r.updated };
    },
  },
  {
    name: "handle_transaction",
    description:
      "Claude's one tool for managing a transaction from Review or claude_inbox. Only the fields given change. category_id files it (locked, like a hand edit). note replaces Dan's note: tidy it, keep his meaning, and drop @claude requests once you have dealt with them. claude_note is your own line beside it (what you did, or why it's odd); null clears it. done true clears Dan's hand-over and marks it reviewed. reviewed true takes it out of Review when you understand it fully. ask_dan puts it back in Dan's Review with one short question (it clears done and reviewed).",
    inputSchema: object(
      {
        id: S.text("Transaction id"),
        category_id: S.text("Category id"),
        note: { type: ["string", "null"], description: "Dan's note, tidied; null clears it" },
        claude_note: { type: ["string", "null"], description: "Claude's own note; null clears it" },
        done: S.bool("Finished with Dan's hand-over"),
        reviewed: S.bool("Mark it reviewed (true) or put it back in Review (false)"),
        ask_dan: S.text("One short question for Dan; puts it back in his Review"),
        tags: { type: "array", items: { type: "string" }, description: "Full list of tag names" },
        remember: S.bool("With category_id: let it become the merchant's default (default true)"),
      },
      ["id"],
    ),
    readOnly: false,
    async run(ctx, a) {
      const patch: TransactionPatch = {};
      const category = str(a, "category_id");
      if (category) patch.category_id = category;
      for (const key of ["note", "claude_note"] as const) {
        if (a[key] === undefined) continue;
        if (a[key] !== null && typeof a[key] !== "string") throw new InvalidInput(`${key} must be text or null`);
        patch[key] = a[key] as string | null;
      }
      if (a.tags !== undefined) patch.tags = cleanTags(a.tags);
      const reviewed = bool(a, "reviewed");
      if (reviewed !== undefined) patch.reviewed = reviewed;
      if (bool(a, "done")) {
        patch.for_claude = false;
        patch.reviewed = true;
      }
      const question = str(a, "ask_dan")?.trim();
      if (question) {
        patch.claude_note = question;
        patch.for_claude = false;
        patch.reviewed = false;
      }
      if (Object.keys(patch).length === 0) throw new InvalidInput("Nothing to change");
      const r = await patchTransactions(ctx.deps, [str(a, "id", true)!], patch, "claude", {
        tool: "handle_transaction",
        remember: bool(a, "remember"),
      });
      return { batch_id: r.change_ids.length ? r.batch_id : null, change_ids: r.change_ids };
    },
  },
  {
    name: "mark_transfer",
    description:
      "Pair two transactions as one movement between the user's own accounts (ids, two of them), or undo a pairing (unpair_id). One side must take money out and the other bring it in, in two different accounts, and neither may be split. If the amounts differ, `warning` says by how much: check that a fee explains it, or undo. The kind is worked out from the account types unless given. Unpairing leaves both sides uncategorized in Review.",
    inputSchema: object({
      ids: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 2, description: "The two sides" },
      kind: { type: "string", enum: ["internal_transfer", "card_payment", "investment_contribution"] },
      unpair_id: S.text("Either side of a pair to split up"),
    }),
    readOnly: false,
    async run(ctx, a) {
      const unpair = str(a, "unpair_id");
      if (unpair) return unmarkTransfer(ctx.deps, unpair, { actor: "claude" });
      const pair = ids(a, "ids");
      if (pair.length !== 2) throw new InvalidInput("ids must be exactly two transaction ids");
      return markTransfer(ctx.deps, [pair[0]!, pair[1]!], { actor: "claude", kind: str(a, "kind") as TransferKind | undefined });
    },
  },
  {
    name: "sync_now",
    description: "Fetch new transactions, balances and holdings from every connection now, then categorize. Takes a few seconds per institution.",
    inputSchema: object({}),
    readOnly: false,
    async run(ctx) {
      if (!ctx.syncNow) throw new InvalidInput("Syncing isn't available here");
      return ctx.syncNow();
    },
  },
  {
    name: "record_review_run",
    description:
      "At the end of a categorizing run (the weekly automatic run, or a clear-review-queue session), record it. Give started_at (the ISO time you began, taken from your first tool call's moment or earlier), queue_before (total_transactions from your first review_queue call) and a short summary of what you left in Review and why. The counts of what you categorized, reviewed, flagged and the rules you made are worked out from the change log.",
    inputSchema: object(
      {
        started_at: S.text("ISO timestamp from before your first change, e.g. 2026-11-15T07:30:00Z"),
        queue_before: S.int("Transactions waiting in Review when you started"),
        trigger: { type: "string", enum: ["schedule", "manual"], description: "schedule for the weekly run (default), manual otherwise" },
        summary: S.text("What you did and what you left, in a few sentences"),
      },
      ["started_at"],
    ),
    readOnly: false,
    run: async (ctx, a) =>
      recordReviewRun(ctx.deps, {
        startedAt: str(a, "started_at", true)!,
        queueBefore: int(a, "queue_before"),
        trigger: str(a, "trigger") === "manual" ? "manual" : "schedule",
        summary: str(a, "summary"),
      }),
  },
  {
    name: "set_budget",
    description:
      "Set, change or remove a spending category's budget. month YYYY-MM sets that month only; leave month out to set the default for every month without its own amount. amount_cents null removes it. rollover carries what's left (or overspent) into the next month; left out, it stays as it is, and a month's first own amount takes the default's setting. Returns the setting used and batch_id for undo.",
    inputSchema: object(
      {
        category_id: S.text("A spending category id from list_categories"),
        month: { type: "string", pattern: "^\\d{4}-\\d{2}$", description: "YYYY-MM; leave out for the default" },
        amount_cents: { type: ["integer", "null"], description: "Budget in cents, zero or more; null removes it" },
        rollover: S.bool("Carry the remainder into the next month"),
      },
      ["category_id", "amount_cents"],
    ),
    readOnly: false,
    async run(ctx, a) {
      const amount = a.amount_cents === null ? null : int(a, "amount_cents");
      if (amount === undefined) throw new InvalidInput("amount_cents is required (null removes the budget)");
      const r = await setBudget(
        ctx.deps,
        { category_id: str(a, "category_id", true)!, month: str(a, "month") ?? null, amount_cents: amount, rollover: bool(a, "rollover") },
        { actor: "claude", tool: "set_budget" },
      );
      return { batch_id: r.change_ids.length ? r.batch_id : null, change_ids: r.change_ids, budget: r.budget };
    },
  },
  {
    name: "update_recurring",
    description:
      "Change a recurring series (ids from recurring_list): status ignored hides it and stops its alerts, ended says it was cancelled, active hands the status back to detection; is_subscription marks it a subscription or a bill. Detection never overrides what's set here. Returns batch_id for undo.",
    inputSchema: object(
      {
        id: S.text("Series id"),
        status: { type: "string", enum: ["active", "ended", "ignored"] },
        is_subscription: S.bool("A subscription (true) or a bill (false)"),
      },
      ["id"],
    ),
    readOnly: false,
    async run(ctx, a) {
      const status = str(a, "status") as "active" | "ended" | "ignored" | undefined;
      const r = await updateRecurring(ctx.deps, str(a, "id", true)!, { status, is_subscription: bool(a, "is_subscription") }, { actor: "claude" });
      return { batch_id: r.change_ids.length ? r.batch_id : null, change_ids: r.change_ids };
    },
  },
  {
    name: "dismiss_alert",
    description:
      "Dismiss alerts by id (from alerts_list or overview) once the user has seen them or they're explained. A dismissed alert never comes back for the same reason. Don't dismiss a possible duplicate or a large charge the user hasn't confirmed. Returns batch_id for undo.",
    inputSchema: object({ ids: S.ids("Alert ids") }, ["ids"]),
    readOnly: false,
    async run(ctx, a) {
      const r = await dismissAlerts(ctx.deps, ids(a, "ids"), { actor: "claude" });
      return { batch_id: r.change_ids.length ? r.batch_id : null, change_ids: r.change_ids, dismissed: r.dismissed };
    },
  },
  {
    name: "update_account",
    description:
      "Change how an account is treated: tax_treatment (e.g. a Roth 401(k) the bank reports as pre-tax), include_in_net_worth, hidden (keep an empty or unused account out of lists and pickers; it still counts if included), owner_name (whose account it is; a new name adds that person, and contribution limits are per person), and for manual accounts name or closed. What's set here is never overwritten by a sync. Returns batch_id for undo.",
    inputSchema: object(
      {
        id: S.text("Account id from list_accounts or net_worth"),
        tax_treatment: { type: "string", enum: [...TAX_TREATMENTS] },
        include_in_net_worth: S.bool("Count it in net worth"),
        hidden: S.bool("Hide it from lists and pickers"),
        owner_name: S.text("Whose account, e.g. the name of a spouse"),
        name: S.text("Manual accounts only: a new name"),
        closed: S.bool("Manual accounts only: close it (it leaves net worth, its history stays)"),
      },
      ["id"],
    ),
    readOnly: false,
    async run(ctx, a) {
      const r = await updateAccount(
        ctx.deps,
        str(a, "id", true)!,
        {
          tax_treatment: str(a, "tax_treatment") as (typeof TAX_TREATMENTS)[number] | undefined,
          include_in_net_worth: bool(a, "include_in_net_worth"),
          hidden: bool(a, "hidden"),
          owner_name: str(a, "owner_name"),
          name: str(a, "name"),
          closed: bool(a, "closed"),
        },
        { actor: "claude" },
      );
      return { batch_id: r.change_ids.length ? r.batch_id : null, change_ids: r.change_ids };
    },
  },
  {
    name: "set_tax_split",
    description:
      "Record how an investment account divides between Roth and pre-tax (traditional) money, for a 401(k) holding both. Copy the amounts from the plan's balance-by-source page (on Fidelity NetBenefits: the 401(k)'s Balance, by source). Roth sources: Roth deferrals, after-tax money converted to Roth (mega backdoor), Roth match. Pre-tax: pre-tax deferrals, pre-tax employer match, after-tax money not yet converted. Net worth and allocation then divide the live balance in these proportions until the next update, normally once a quarter. clear: true removes it. Returns batch_id for undo.",
    inputSchema: object(
      {
        account_id: S.text("Investment account id from list_accounts or net_worth"),
        roth_cents: S.int("Roth money in the account on as_of"),
        traditional_cents: S.int("Pre-tax money in the account on as_of"),
        as_of: S.date("When the amounts were read (default today)"),
        clear: S.bool("Remove the split"),
      },
      ["account_id"],
    ),
    readOnly: false,
    async run(ctx, a) {
      const id = str(a, "account_id", true)!;
      const r =
        bool(a, "clear") === true
          ? await setTaxSplit(ctx.deps, id, null, { actor: "claude" })
          : await setTaxSplit(
              ctx.deps,
              id,
              { roth_cents: int(a, "roth_cents"), traditional_cents: int(a, "traditional_cents"), as_of: date(a, "as_of") },
              { actor: "claude" },
            );
      return { batch_id: r.change_ids.length ? r.batch_id : null, change_ids: r.change_ids };
    },
  },
  {
    name: "plan_inputs",
    description:
      "What the projections run on: the Plan profile (birth year, filing status, state, retirement age, spending, Social Security, yearly savings, return assumptions, pay-stub tax inputs) and the values read from the data where the profile leaves them blank (pay, withholding and contributions from pay stubs, savings, birth year and state, Social Security from the earnings record, interest and dividends, balances by tax treatment, asset mix, recent spending, RSU vests left this year), with where each came from and what is still missing. Call this before run_projection, and ask the user for anything in missing rather than guessing.",
    inputSchema: object({}, []),
    readOnly: true,
    async run(ctx) {
      return planInputs(ctx.read, today(ctx));
    },
  },
  {
    name: "documents",
    description:
      "Documents kept in the hub: pay stubs, Social Security Statements, W-2s, 1099s, 3922s, 5498s, 1095s, 1098s, tax returns, offer letters, benefits papers, leases, statements. Each has a kind, title, person, date, year and the file it was filed under. kind filters (paystub, pay_summary, ss_statement, w2, 1099, 1098, 5498, 1095, 3922, tax_form, tax_return, brokerage_statement, bank_statement, benefits, employment, housing, other); q searches titles and the full text. Read one with document_text.",
    inputSchema: object({ kind: { type: "string" }, year: { type: "integer" }, q: { type: "string" }, limit: { type: "integer" } }, []),
    readOnly: true,
    async run(ctx, a) {
      return listDocuments({ db: ctx.read }, { kind: str(a, "kind"), year: int(a, "year"), q: str(a, "q"), limit: int(a, "limit") ?? 100 });
    },
  },
  {
    name: "tax_forms",
    description:
      "Tax forms read box by box from kept documents: 1099-R (plan distributions, with codes), 5498 (IRA contributions and year-end value), 5498-SA (HSA contributions), brokers' consolidated 1099s (dividends, interest, sales with wash sales and stock-plan adjusted gains) and tax summary CSVs (the same so far this year). Also capital gains by year with the loss carried from year to year, which the tax estimate uses, and notes on anything worth a look (an in-plan Roth conversion's taxable earnings, excess contributions returned). Cents. year filters the forms.",
    inputSchema: object({ year: { type: "integer" } }, []),
    readOnly: true,
    async run(ctx, a) {
      return taxFormsOverview(ctx.read, today(ctx), { year: int(a, "year") });
    },
  },
  {
    name: "document_text",
    description: "The text of a kept document (from documents), page breaks as form feeds, up to max_chars (default 30000). Use it to answer from a tax return, W-2, offer letter or statement directly.",
    inputSchema: object({ id: { type: "string" }, max_chars: { type: "integer" } }, ["id"]),
    readOnly: true,
    async run(ctx, a) {
      const doc = await documentText({ db: ctx.read }, str(a, "id", true)!, Math.min(int(a, "max_chars") ?? 30_000, 200_000));
      if (!doc) throw new InvalidInput("No document with that id");
      return doc;
    },
  },
  {
    name: "paychecks",
    description:
      "Pay stubs read into numbers. With no id: this year's payroll summary per person (year to date by kind, one regular paycheck, pay dates left, a full-year projection) and the list of paychecks (gross, net, federal taxable, linked deposit). With id: every line of that stub (earnings, taxes, 401(k), HSA, ESPP, offsets) with current and year-to-date amounts. Cents; deductions are positive in the summary and signed as printed in lines.",
    inputSchema: object({ id: { type: "string" }, year: { type: "integer" }, person: { type: "string" } }, []),
    readOnly: true,
    async run(ctx, a) {
      const id = str(a, "id");
      if (id) return { lines: await paycheckLines(ctx.read, id) };
      const t = today(ctx);
      const year = int(a, "year");
      return {
        this_year: year && year !== Number(t.slice(0, 4)) ? null : await payrollYears(ctx.read, t),
        paychecks: await listPaychecks(ctx.read, { year: year ?? Number(t.slice(0, 4)), person: str(a, "person") }),
      };
    },
  },
  {
    name: "social_security",
    description:
      "Social Security from the imported statement's earnings record plus this year's pay stubs, figured the way SSA does (wage-indexed top 35 years, bend points) in today's dollars: the benefit the Plan uses with its source, the household benefit at each claiming age 62 to 70 (with a spousal benefit for a spouse with no record here, and the trust-fund cut from 2034 when the profile has it on; from_2034_annual_cents is what's left for claims that start earlier), the statement's disability and survivor amounts, and the earnings by year. stop_working_age overrides the profile's retirement age. An estimate, not advice.",
    inputSchema: object({ stop_working_age: { type: "integer" } }, []),
    readOnly: true,
    async run(ctx, a) {
      return socialSecurityView(ctx.read, today(ctx), { stopWorkingAge: int(a, "stop_working_age") });
    },
  },
  {
    name: "import_documents",
    description:
      "Keep and read documents (PDFs, zips of PDFs, and a stock award export .xlsx) in the private store, filed by kind and year. Pay stubs become paychecks, a Social Security Statement fills the earnings record, benefit plan documents fill benefits, a stock award export fills equity grants and their vests, an Amazon 'Your Orders' export (the zip as downloaded) fills order history and says what each Amazon charge bought; the rest is kept as text to search. " +
      "For a folder of mixed downloads, call with preview: true first: nothing is kept, and each file comes back as duplicate (already kept, same bytes), would_import (with kind, title and recognized; similar_to names a kept document it looks like another copy of), or skipped (not recognized as financial, with text_preview so you can judge it). " +
      "Then call without preview. Files found in a folder are kept only when recognized; files named in paths are kept even if not. To keep a skipped file that matters (insurance, a loan, a receipt worth keeping for a return, warranty or FSA claim, a medical bill), pass it in files with the kind and a short title like 'Geico auto policy 2026'. Leave out what isn't about money, insurance, taxes, work or benefits. keep_all keeps every file in the folders. " +
      "With no paths or files, processes the inbox and scans the watched folders (Downloads by default), as the hourly sync does.",
    inputSchema: object(
      {
        paths: { type: "array", items: { type: "string" }, description: "Files or folders on this Mac." },
        files: {
          type: "array",
          description: "Files you've judged, with what they are. Each is kept even if not recognized; kind and title apply when no parser reads it.",
          items: object({ path: { type: "string" }, kind: { type: "string", enum: DOCUMENT_KINDS }, title: { type: "string" } }, ["path"]),
        },
        preview: { type: "boolean", description: "Say what would happen, keep nothing." },
        keep_all: { type: "boolean", description: "Keep every file found in the folders, recognized or not." },
      },
      [],
    ),
    readOnly: false,
    async run(ctx, a) {
      if (!ctx.importDocuments) throw new InvalidInput("Documents can only be imported on the Mac running Finance Hub.");
      const paths = Array.isArray(a.paths) ? a.paths.filter((x): x is string => typeof x === "string") : [];
      const files = (Array.isArray(a.files) ? a.files : []).flatMap((f) => {
        if (!f || typeof f !== "object" || typeof (f as { path?: unknown }).path !== "string") return [];
        const { path, kind, title } = f as { path: string; kind?: unknown; title?: unknown };
        if (kind !== undefined && !DOCUMENT_KINDS.includes(kind as DocumentKind)) throw new InvalidInput(`kind must be one of ${DOCUMENT_KINDS.join(", ")}`);
        return [{ path, kind: kind as DocumentKind | undefined, title: typeof title === "string" ? title : undefined }];
      });
      return ctx.importDocuments(paths, { preview: bool(a, "preview"), keepAll: bool(a, "keep_all"), files });
    },
  },
  {
    name: "benefits",
    description:
      "Insurance and employer benefits for each person, read from the plan documents kept (Summary Plan Description, enrollment summary) or entered: vision allowances and exams, dental cleanings, a LASIK credit, FSA money. For each, the current period (calendar year or lifetime), what's been used and what's left, what's at risk of being lost when it resets (FSA money above the carryover), days left, the claim deadline when there is one, the uses recorded, and charges that look like a use but aren't recorded (a fully covered purchase leaves no charge, so record uses from what the user tells you or from order emails). Cents. person filters by name.",
    inputSchema: object({ person: { type: "string" }, include_inactive: { type: "boolean" } }, []),
    readOnly: true,
    async run(ctx, a) {
      return { today: today(ctx), benefits: await listBenefits(ctx.read, today(ctx), { person: str(a, "person"), includeInactive: bool(a, "include_inactive") }) };
    },
  },
  {
    name: "record_benefit_use",
    description:
      "Record that a benefit was used: benefit_id (from benefits), used_on (date of service or order), amount_cents (how much of an allowance, LASIK credit or FSA it used; required for those), visits (for visit benefits like an exam or cleaning; default 1), transaction_id (the charge, if any), note (what it was: 'Ray-Ban Meta, glasses.com'), out_of_network (true when bought or seen out of network, where the plan pays only up to its lower out-of-network amount). Lowers what's left and clears the reset alert when nothing is left. Returns batch_id for undo.",
    inputSchema: object(
      { benefit_id: { type: "string" }, used_on: { type: "string" }, amount_cents: { type: "integer" }, visits: { type: "integer" }, transaction_id: { type: "string" }, note: { type: "string" }, out_of_network: { type: "boolean" } },
      ["benefit_id", "used_on"],
    ),
    readOnly: false,
    async run(ctx, a) {
      const r = await recordBenefitUse(
        ctx.deps,
        { benefit_id: str(a, "benefit_id", true)!, used_on: date(a, "used_on", true)!, amount_cents: int(a, "amount_cents"), visits: int(a, "visits"), transaction_id: str(a, "transaction_id"), note: str(a, "note"), out_of_network: a.out_of_network === true },
        { actor: "claude" },
      );
      await refreshAlerts(ctx.deps);
      return r;
    },
  },
  {
    name: "save_benefit",
    description:
      "Add a benefit the documents don't give, or correct one: id (to change; leave out to add), person_name, plan ('EyeMed vision', 'Limited-purpose FSA'), provider, name ('Glasses and contacts'), kind (allowance: money that resets; visits: free visits that reset; lifetime: a once-only credit; account: an FSA, where money above carryover_cents is lost), amount_cents, out_of_network_cents, visits, carryover_cents, period (calendar_year or lifetime), resets_on ('04-25': the year starts on that day instead of January 1, for card credits that renew on the card anniversary), starts_on/ends_on (for a one-year FSA), claim_days (days after the year to file claims), match (words in a charge's description that hint at a use), active (false stops tracking it), note. A benefit read from a document and changed here keeps the change. Returns batch_id for undo.",
    inputSchema: object(
      {
        id: S.text("Benefit to change; leave out to add one"),
        person_name: S.text("Whose it is"),
        plan: S.text("Plan, e.g. 'Limited-purpose FSA'"),
        provider: S.orNull(S.text("Provider")),
        name: S.text("What it's for"),
        kind: { type: "string", enum: ["allowance", "visits", "lifetime", "account"] },
        amount_cents: S.orNull(S.int("Amount in cents")),
        out_of_network_cents: S.orNull(S.int("The lower amount paid out of network, in cents")),
        visits: S.orNull(S.int("Free visits a period")),
        carryover_cents: S.orNull(S.int("What an account keeps past its end, in cents")),
        period: { type: "string", enum: ["calendar_year", "lifetime"] },
        resets_on: S.orNull(S.text("MM-DD the year starts on, when it isn't January 1")),
        starts_on: S.orNull(S.date("First day it can be used")),
        ends_on: S.orNull(S.date("Last day it can be used")),
        claim_days: S.orNull(S.int("Days after the period to file claims")),
        match: { type: ["array", "null"], items: { type: "string" }, description: "Words in a charge's description that hint at a use" },
        active: S.bool("false stops tracking it"),
        note: S.orNull(S.text("Note")),
      },
      [],
    ),
    readOnly: false,
    async run(ctx, a) {
      const input: BenefitInput = {};
      for (const k of ["id", "person_name", "plan", "provider", "name", "kind", "period", "resets_on", "note"] as const) if (a[k] !== undefined) (input as Record<string, unknown>)[k] = a[k] === null ? null : str(a, k);
      for (const k of ["amount_cents", "out_of_network_cents", "visits", "carryover_cents", "claim_days"] as const) if (a[k] !== undefined) input[k] = a[k] === null ? null : int(a, k);
      for (const k of ["starts_on", "ends_on"] as const) if (a[k] !== undefined) input[k] = a[k] === null ? null : date(a, k);
      if (a.active !== undefined) input.active = bool(a, "active");
      if (a.match !== undefined) {
        if (a.match !== null && (!Array.isArray(a.match) || !a.match.every((w) => typeof w === "string"))) throw new InvalidInput("match must be a list of words");
        input.match = a.match as string[] | null;
      }
      const r = await saveBenefit(ctx.deps, input, { actor: "claude" });
      await refreshAlerts(ctx.deps);
      return r;
    },
  },
  {
    name: "set_plan_profile",
    description:
      "Change the Plan profile. Fields: birth_year, filing_status (single, mfj, mfs, hoh), state (two letters), retirement_age, end_age, retirement_spending_cents (null = use recent spending), social_security {annual_benefit_cents, start_age} (null = estimate from the earnings record), social_security_claim_age (62-70, for the estimate), social_security_trust_fund_cut (true/false), annual_savings {taxableCents, traditionalCents, rothCents, hsaCents} (yearly, today's dollars; a kind left out or null comes from the pay stubs, 0 means none, and annual_savings null leaves all four to them), savings_growth, returns {stocks|bonds|cash: {realReturn, volatility}, inflation}, tax {earners: [{label, age?, regularPay: {toDateCents, restOfYearCents}, bonus?, rsuVests?, traditional401k?, roth401k?, afterTax401k?, employer401k?, hsaPayroll?, hsaEmployer?, otherPretax?, federalWithholdingToDateCents, restOfYearRegularWithholdingCents?}], interestCents?, ordinaryDividendsCents?, qualifiedDividendsCents?, shortTermGainsCents?, longTermGainsCents?, hsaCoverage?, itemized?, charitableCashCents? (left out, the gifts recorded for the year), estimatedPaymentsCents?}, student_loan_interest {year, paid_cents, qualified, from_relative?, claimed_as_dependent?} (interest paid in that year on all student loans together; qualified = taken out only for the education costs of the taxpayer, spouse or a dependent, and the taxpayer or spouse has to pay it back; ask the owner rather than assume; null = none). Only the fields given change (returns merges; tax replaces whole; tax null = from pay stubs). Anything null is filled from the data (pay stubs, Social Security Statement, accounts), so set a field only to override what the data says. Returns batch_id for undo.",
    inputSchema: object(
      {
        birth_year: S.orNull(S.int("Birth year")),
        filing_status: { type: ["string", "null"], enum: ["single", "mfj", "mfs", "hoh", null] },
        state: S.orNull(S.text("Two letters")),
        retirement_age: S.orNull(S.int("Age")),
        end_age: S.orNull(S.int("Age the plan runs to")),
        retirement_spending_cents: S.orNull(S.int("Yearly spending in cents; null uses recent spending")),
        social_security: S.orNull(S.fields("{annual_benefit_cents, start_age}")),
        social_security_claim_age: S.orNull(S.int("62 to 70")),
        social_security_trust_fund_cut: S.orNull(S.bool("Plan for the trust-fund cut")),
        annual_savings: S.orNull(S.fields("{taxableCents, traditionalCents, rothCents, hsaCents}")),
        savings_growth: S.orNull({ type: "number", description: "Yearly growth as a fraction, e.g. 0.01" }),
        returns: S.orNull(S.fields("{stocks|bonds|cash: {realReturn, volatility}, inflation}")),
        tax: S.orNull(S.fields("Tax inputs that replace the pay stubs'")),
        student_loan_interest: S.orNull(S.fields("{year, paid_cents, qualified, from_relative?, claimed_as_dependent?}")),
      },
      [],
    ),
    readOnly: false,
    async run(ctx, a) {
      for (const [k, v] of Object.entries(a)) if (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v.trim())) a[k] = Number(v);
      const r = await setPlanProfile(ctx.deps, a as never, { actor: "claude" });
      return { batch_id: r.change_ids.length ? r.batch_id : null, change_ids: r.change_ids, profile: r.profile };
    },
  },
  {
    name: "run_projection",
    description:
      "Run a projection and return the engine's whole result, with the inputs used, the assumptions, and what's missing. kind: tax (this year's federal estimate: total, balance due, RSU withholding gap, 401(k) and HSA room), tax_whatif (overrides.whatif = {type: sell_lot, proceedsCents, basisCents, longTerm} | {type: change_401k, earner?, traditionalRestOfYearCents?, rothRestOfYearCents?} | {type: bonus, earner?, amountCents}), retirement (year-by-year projection plus a 1,000-run Monte Carlo with success probability and p10-p90 bands), retirement_earliest (earliest age reaching overrides.target success, default 0.9; slow, about a second), house_cost, house_affordability, rent_vs_buy, payoff_vs_invest, refinance. Tax and retirement start from plan_inputs; overrides replace any input (e.g. {retirementAge: 55} or {annualSavings: {rothCents: 3000000}}). House kinds take their inputs in overrides, in cents and yearly rate fractions: house_cost {priceCents, downPaymentCents, annualRate, propertyTaxRate, insuranceAnnualCents, hoaMonthlyCents?, pmiRate?, closingCostRate?, years?}; house_affordability adds {grossMonthlyIncomeCents? (default from the tax profile), monthlyDebtsCents?} without priceCents, and gives maxPriceCents, the highest price that fits, or null (at too) when none does; rent_vs_buy adds {rentMonthlyCents, horizonYears, rentGrowth?, homeGrowth?, investReturn?, maintenanceRate?, sellingCostRate?}; payoff_vs_invest {balanceCents, annualRate, remainingMonths, extraMonthlyCents, investReturn?}; refinance {balanceCents, currentRate, remainingMonths, newRate, newYears?, closingCostsCents}. Results are estimates, not advice: say so, and name what's missing.",
    inputSchema: object(
      {
        kind: { type: "string", enum: [...PROJECTION_KINDS] },
        overrides: { type: "object", additionalProperties: true, description: "Inputs that replace the defaults" },
        seed: S.int("Monte Carlo seed (default 1; the same seed gives the same result)"),
      },
      ["kind"],
    ),
    readOnly: true,
    async run(ctx, a) {
      const overrides = (a.overrides ?? {}) as Record<string, unknown>;
      return runProjection(ctx.read, today(ctx), str(a, "kind", true) as ProjectionKind, overrides, { seed: int(a, "seed") });
    },
  },
  {
    name: "save_scenario",
    description:
      "Run a projection (same kind and overrides as run_projection) and save it under a name, so it shows on the Plan page and can be compared later. id updates a saved one. Returns the scenario id and batch_id for undo.",
    inputSchema: object(
      {
        name: S.text("A short name, e.g. 'Retire at 55'"),
        kind: { type: "string", enum: [...PROJECTION_KINDS] },
        overrides: { type: "object", additionalProperties: true },
        id: S.text("Saved scenario to replace"),
      },
      ["name", "kind"],
    ),
    readOnly: false,
    async run(ctx, a) {
      const kind = str(a, "kind", true) as ProjectionKind;
      const overrides = (a.overrides ?? {}) as Record<string, unknown>;
      const run = await runProjection(ctx.deps.db, today(ctx), kind, overrides);
      const r = await saveScenario(ctx.deps, { name: str(a, "name", true)!, projection: kind, overrides, result: run.result, id: str(a, "id") }, { actor: "claude" });
      return { id: r.id, batch_id: r.batch_id, missing: run.missing, notice: run.notice };
    },
  },
  {
    name: "list_scenarios",
    description: "Saved projection scenarios, newest first, with the overrides they ran with. include_results adds each saved result (can be large).",
    inputSchema: object({ include_results: S.bool("Include each result") }, []),
    readOnly: true,
    async run(ctx, a) {
      const all = await listScenarios(ctx.read);
      return { scenarios: bool(a, "include_results") ? all : all.map(({ result: _r, ...rest }) => rest) };
    },
  },
  {
    name: "delete_scenario",
    description: "Delete a saved scenario. Returns batch_id for undo.",
    inputSchema: object({ id: S.text("Scenario id") }, ["id"]),
    readOnly: false,
    async run(ctx, a) {
      const r = await deleteScenario(ctx.deps, str(a, "id", true)!, { actor: "claude" });
      return { batch_id: r.batch_id };
    },
  },
  {
    name: "set_security_class",
    description:
      "Set a security's asset class when the classifier got it wrong (security_id from investments). null hands it back to the classifier. Returns batch_id for undo.",
    inputSchema: object(
      { security_id: S.text("Security id"), asset_class: { type: ["string", "null"], enum: [...ASSET_CLASSES, null] } },
      ["security_id", "asset_class"],
    ),
    readOnly: false,
    async run(ctx, a) {
      const cls = a.asset_class === null ? null : (str(a, "asset_class", true) as AssetClass);
      const r = await setSecurityClass(ctx.deps, str(a, "security_id", true)!, cls, { actor: "claude" });
      return { batch_id: r.change_ids.length ? r.batch_id : null, change_ids: r.change_ids };
    },
  },
  {
    name: "add_manual_account",
    description:
      "Add an account no bank feeds: a house (type property, subtype home), a car (property, vehicle), a mortgage or car loan (loan), an FSA or an employer plan Plaid can't reach (investment). balance_cents is its worth; for a loan or card give what's owed as a positive number and it's stored negative. Returns account_id and batch_id for undo.",
    inputSchema: object(
      {
        name: S.text("e.g. 2019 Subaru Outback"),
        type: { type: "string", enum: ["depository", "credit", "investment", "loan", "property", "other"] },
        subtype: S.text("e.g. home, vehicle, mortgage, auto, student, 401k, fsa"),
        tax_treatment: { type: "string", enum: [...TAX_TREATMENTS] },
        balance_cents: S.int("Worth today, or what's owed for a loan"),
        as_of: S.date("Date of the balance (default today)"),
        owner_name: S.text("Whose it is (default the main owner)"),
      },
      ["name", "type", "balance_cents"],
    ),
    readOnly: false,
    async run(ctx, a) {
      const input: ManualAccountInput = {
        name: str(a, "name", true)!,
        type: str(a, "type", true) as ManualAccountInput["type"],
        subtype: str(a, "subtype"),
        tax_treatment: str(a, "tax_treatment") as ManualAccountInput["tax_treatment"],
        balance_cents: int(a, "balance_cents")!,
        as_of: date(a, "as_of"),
        owner_name: str(a, "owner_name"),
      };
      if (input.balance_cents === undefined) throw new InvalidInput("balance_cents is required");
      const r = await createManualAccount(ctx.deps, input, { actor: "claude" });
      return { account_id: r.account_id, batch_id: r.batch_id, change_ids: r.change_ids };
    },
  },
  {
    name: "set_manual_balance",
    description:
      "Record a manual account's balance (a home value, a car's worth, a loan's payoff) on a date, today by default. Only manual accounts; bank-fed accounts update on sync. For a loan give what's owed as a positive number. Returns batch_id for undo.",
    inputSchema: object(
      { account_id: S.text("Manual account id from net_worth"), balance_cents: S.int("The balance"), as_of: S.date("Date (default today)") },
      ["account_id", "balance_cents"],
    ),
    readOnly: false,
    async run(ctx, a) {
      const cents = int(a, "balance_cents");
      if (cents === undefined) throw new InvalidInput("balance_cents is required");
      const r = await setManualBalance(ctx.deps, str(a, "account_id", true)!, cents, date(a, "as_of"), { actor: "claude" });
      return { batch_id: r.change_ids.length ? r.batch_id : null, change_ids: r.change_ids };
    },
  },
  {
    name: "save_equity_grant",
    description:
      "Add or change an RSU or ESPP grant. To add one, give kind, ticker and grant_date. To change one, give its id (from equity_grants) and only the fields that change: everything else stays, including what was read from an employer's export. Vests or a schedule replace every vest, and an empty vests list clears them; an empty label or note clears it. Give the vests themselves, or a schedule for even vests (first vest date, months between, count, and total shares or total value). price_cents is a fallback price when the data has none for the ticker. An ESPP offering is one grant: grant_date is its first day, offering_fmv_cents the market price a share that day, discount_rate the plan's discount, and each purchase a vest with its date, shares, fmv_cents (market price that day) and paid_cents (price paid a share). All of these are on Form 3922: boxes 1 to 6, and the discount is 1 minus box 8 (or box 5 when 8 is blank) over box 3. document_text shows a kept form. With them the tax on each sale is worked out. Returns grant_id and batch_id for undo.",
    inputSchema: object(
      {
        id: S.text("Grant id, to change an existing grant"),
        kind: { type: "string", enum: ["rsu", "espp"] },
        ticker: S.text("e.g. the employer's ticker"),
        grant_date: S.date("Grant date"),
        label: S.text("e.g. 2026 annual refresh"),
        vests: {
          type: "array",
          items: {
            type: "object",
            properties: { date: S.date("Vest date"), shares: { type: "number" }, value_cents: S.int("Value at grant, if given in dollars"), fmv_cents: { type: "number", description: "ESPP purchase: market price a share that day, in cents (fractions allowed)" }, paid_cents: { type: "number", description: "ESPP purchase: price paid a share, in cents (fractions allowed)" } },
            required: ["date"],
            additionalProperties: false,
          },
        },
        schedule: {
          type: "object",
          properties: {
            start: S.date("First vest date"),
            every_months: { type: "integer", enum: [1, 3, 6, 12] },
            count: S.int("Number of vests"),
            total_shares: { type: "number" },
            total_value_cents: S.int("Total value, if the grant is in dollars"),
          },
          required: ["start", "every_months", "count"],
          additionalProperties: false,
        },
        offering_fmv_cents: { type: "number", description: "ESPP: market price a share on the offering's first day, in cents" },
        discount_rate: { type: "number", description: "ESPP: the plan's discount as a fraction, e.g. 0.15" },
        price_cents: S.int("Fallback price per share"),
        note: S.text("Anything worth keeping"),
        owner_name: S.text("Whose grant (default the main owner)"),
      },
    ),
    readOnly: false,
    async run(ctx, a) {
      const r = await saveEquityGrant(
        ctx.deps,
        {
          id: str(a, "id"),
          kind: str(a, "kind") as "rsu" | "espp" | undefined,
          ticker: str(a, "ticker"),
          grant_date: date(a, "grant_date"),
          label: a.label === "" ? null : str(a, "label"),
          vests: Array.isArray(a.vests) ? (a.vests as Vest[]) : undefined,
          schedule: a.schedule && typeof a.schedule === "object" ? (a.schedule as GrantSchedule) : undefined,
          offering_fmv_cents: a.offering_fmv_cents as number | undefined,
          discount_rate: a.discount_rate as number | undefined,
          price_cents: int(a, "price_cents"),
          note: a.note === "" ? null : str(a, "note"),
          owner_name: str(a, "owner_name"),
        },
        { actor: "claude" },
      );
      return { grant_id: r.grant_id, batch_id: r.batch_id, change_ids: r.change_ids };
    },
  },
  {
    name: "delete_equity_grant",
    description: "Remove an equity grant (id from equity_grants) and the vests recorded for it. Undo with batch_id brings back both.",
    inputSchema: object({ id: S.text("Grant id") }, ["id"]),
    readOnly: false,
    async run(ctx, a) {
      const r = await deleteEquityGrant(ctx.deps, str(a, "id", true)!, { actor: "claude" });
      return { batch_id: r.batch_id, change_ids: r.change_ids, vests_removed: r.vests_removed };
    },
  },
  {
    name: "record_net_worth_snapshot",
    description: `Record net worth by bucket on a past date, e.g. a quarter from the user's own net worth spreadsheet, so history reaches back before the bank data. Buckets: ${BUCKETS.join(", ")}; debts (credit, loans) negative. Replaces whatever that date held. Only dates before live data began show on the chart; later ones are kept as a record. Returns batch_id for undo.`,
    inputSchema: object(
      {
        date: S.date("The snapshot's date, usually a quarter end"),
        buckets: { type: "object", additionalProperties: { type: "integer" }, description: "Cents by bucket" },
        note: S.text("Where it came from"),
      },
      ["date", "buckets"],
    ),
    readOnly: false,
    async run(ctx, a) {
      if (!a.buckets || typeof a.buckets !== "object" || Array.isArray(a.buckets)) throw new InvalidInput("buckets must be an object of cents by bucket");
      const r = await recordNetWorthSnapshot(
        ctx.deps,
        { date: date(a, "date", true)!, buckets: a.buckets as Record<string, number>, note: str(a, "note") },
        { actor: "claude" },
      );
      return { batch_id: r.change_ids.length ? r.batch_id : null, change_ids: r.change_ids };
    },
  },
  {
    name: "undo",
    description:
      "Reverse an earlier change: give the batch_id a write tool returned (reverses that whole action) or one change id. Anything changed again since is skipped and reported, never overwritten.",
    inputSchema: object({ id: S.text("A batch_id or change id") }, ["id"]),
    readOnly: false,
    run: async (ctx, a) => undo(ctx.deps, str(a, "id", true)!),
  },
];

export const TOOLS: ToolDef[] = [...READ, ...WRITE, ...CHECK_TOOLS, ...ORDER_TOOLS, ...BILL_TOOLS, ...GIFT_TOOLS, ...ADVISOR_TOOLS];
