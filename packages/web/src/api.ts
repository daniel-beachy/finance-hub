import type {
  AccountView,
  AlertView,
  BillView,
  BudgetLine,
  BudgetStatus,
  CashFlowMonth,
  CategoryView,
  ConnectionView,
  FlowItem,
  ImportFileView,
  ImportOutcome,
  MerchantHistory,
  NetWorthPoint,
  Overview,
  RecurringView,
  ReviewCounts,
  Rule,
  RuleEditResult,
  RuleMatch,
  SpendingBreakdown,
  SyncRunView,
  SyncHistoryRow,
  SyncDay,
  TaxSplit,
  TransactionView,
  UndoResult,
  UnmatchedAccount,
  UpcomingCharge,
  WeeklyDigest,
  Allocation,
  ContributionLine,
  EquityView,
  GrantView,
  InvestmentAccount,
  ManualTask,
  TaxFormsOverview,
  TaxFormView,
  CapitalGainsYear,
  NetWorthAccount,
  NetWorthBreakdown,
  Position,
  Snapshot,
  StockLot,
  StockRoutine,
  EsppSales,
} from "@finance-hub/core";

export type {
  AccountView,
  AlertView,
  BillView,
  BudgetLine,
  BudgetStatus,
  CashFlowMonth,
  CategoryView,
  ConnectionView,
  FlowItem,
  ImportFileView,
  ImportOutcome,
  MerchantHistory,
  NetWorthPoint,
  Overview,
  RecurringView,
  ReviewCounts,
  Rule,
  RuleEditResult,
  RuleMatch,
  SpendingBreakdown,
  SyncRunView,
  SyncHistoryRow,
  SyncDay,
  TaxSplit,
  TransactionView,
  UndoResult,
  UnmatchedAccount,
  UpcomingCharge,
  WeeklyDigest,
  Allocation,
  ContributionLine,
  EquityView,
  GrantView,
  InvestmentAccount,
  ManualTask,
  TaxFormsOverview,
  TaxFormView,
  CapitalGainsYear,
  NetWorthAccount,
  NetWorthBreakdown,
  Position,
  Snapshot,
  StockLot,
  StockRoutine,
  EsppSales,
};

export interface RecurringData {
  today: string;
  series: RecurringView[];
  upcoming: UpcomingCharge[];
  bills: BillView[];
}

export type RuleView = Rule & { category_name: string | null };

export type InboxEntry = ImportOutcome | { file: string; status: "ready"; parser: string; accounts: { id: string; name: string; rows: number }[] };

export interface ImportStatus {
  available: boolean;
  inbox: InboxEntry[];
  recent: ImportFileView[];
  alerts: { id: string; message: string; created_at: string }[];
  parsers: string[];
}

export const DEMO = import.meta.env.VITE_MODE === "demo";

export interface Status {
  mode: "local" | "demo";
  today: string;
  plaid_env: "sandbox" | "production";
  slots_used: number;
  slot_limit: number;
  net_worth: { assets_cents: number; liabilities_cents: number; net_cents: number };
}

export interface TransactionPage {
  total: number;
  sum_cents: number;
  rows: TransactionView[];
}

export interface ReviewItem {
  transaction: TransactionView;
  history: MerchantHistory;
}

export interface NetWorthData {
  today: string;
  now: Status["net_worth"];
  history: NetWorthPoint[];
  accounts: AccountView[];
  breakdown: NetWorthBreakdown;
  snapshots: Snapshot[];
  equity: EquityView;
}

export interface InvestmentsData {
  today: string;
  year: number;
  allocation: Allocation;
  contributions: ContributionLine[];
  hsa_coverage: "self" | "family";
  equity: EquityView;
  routine: StockRoutine;
  espp: EsppSales;
}

export interface TasksData {
  today: string;
  tasks: ManualTask[];
}

export class ApiError extends Error {
  readonly code: string | undefined;
  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}

type Send = (path: string, init?: RequestInit) => Promise<Response>;

// The demo runs the very same API inside the page, on a database held in
// memory. The condition is static, so the local build leaves that code out.
const send: Send = DEMO
  ? async (path, init) => (await import("./demo.ts")).demoFetch(path, init)
  : (path, init) => fetch(path, init);

export async function api<T>(path: string, body?: unknown, method?: "POST" | "PATCH" | "DELETE"): Promise<T> {
  const res = await send(path, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(json.error ?? `Request failed (${res.status})`, json.code);
  return json as T;
}

/** Send files as multipart form data. Local mode only. */
export async function uploadFiles<T>(path: string, files: File[]): Promise<T> {
  const form = new FormData();
  for (const f of files) form.append("files", f);
  const res = await send(path, { method: "POST", body: form });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(json.error ?? `Request failed (${res.status})`, json.code);
  return json as T;
}
