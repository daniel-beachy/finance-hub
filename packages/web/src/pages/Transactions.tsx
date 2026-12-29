import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import type { AccountView, TransactionPage, TransactionView } from "../api.ts";
import { FlagIcon, SearchIcon } from "../components/icons.tsx";
import { RuleEditor } from "../components/rules.tsx";
import { Card, Empty, ErrorNote, PageHeader } from "../components/Shell.tsx";
import { Amount, accountLabel, CategorySelect, Marks, NoteField, AppPaymentBox, AppPaymentLine, OrderItems, OrderLine, ReceiptChoice, SplitProposal } from "../components/tx.tsx";
import { localDay, money, monthLabel, shortDate } from "../lib/format.ts";
import { useCategories, useCategorizeMany, useDebounced, useEdit, useGet, useStatus, useTransferEdit, useUpdateTransaction } from "../lib/hooks.ts";

const PAGE = 50;
const TRANSFER_LABEL: Record<string, string> = {
  internal_transfer: "Transfer between your accounts",
  card_payment: "Card payment",
  investment_contribution: "Investment contribution",
};
const SOURCE_LABEL: Record<string, string> = {
  manual: "you",
  claude: "Claude",
  rule: "a rule",
  memory: "merchant memory",
  plaid: "Plaid",
  transfer: "transfer matching",
};
const FILTERS = ["q", "account_id", "category_id", "group_id", "kind", "merchant", "from", "to", "review", "counted", "budgeted"] as const;
const REVIEW_LABELS: Record<string, string> = {
  all: "Waiting for review",
  large: "Large or unusual",
  unfamiliar: "Unfamiliar",
  uncategorized: "Uncategorized",
  flagged: "Flagged",
};

export function Transactions() {
  const [params, setParams] = useSearchParams();
  const today = useStatus().data?.today;
  const categories = useCategories();
  const accounts = useGet<{ accounts: AccountView[] }>("/api/accounts").data?.accounts ?? [];
  const update = useUpdateTransaction();
  const bulk = useCategorizeMany();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<string | null>(null);

  const set = (changes: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(changes)) v ? next.set(k, v) : next.delete(k);
    next.delete("page");
    setParams(next, { replace: true });
  };

  // The search box is typed into freely and applied after a pause.
  const urlQ = params.get("q") ?? "";
  const [search, setSearch] = useState(urlQ);
  const debounced = useDebounced(search, 250);
  // What this box last put in the address. Any other text there came from a link, Back or Clear, and goes in the box;
  // its own coming back is older than what's been typed since.
  const applied = useRef(urlQ);
  useEffect(() => {
    if (urlQ === applied.current) return;
    applied.current = urlQ;
    setSearch(urlQ);
  }, [urlQ]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: applies the settled text only
  useEffect(() => {
    if (debounced === urlQ || debounced !== search) return;
    applied.current = debounced;
    set({ q: debounced || null });
  }, [debounced]);

  const page = Math.max(Number(params.get("page")) || 0, 0);
  const query = new URLSearchParams();
  for (const key of FILTERS) {
    const v = params.get(key);
    if (v) query.set(key, v);
  }
  const filterKey = query.toString();
  const sort = params.get("sort") ?? "date";
  if (sort !== "date") query.set("sort", sort);
  query.set("limit", String(PAGE));
  query.set("offset", String(page * PAGE));
  const { data, error, isPlaceholderData } = useGet<TransactionPage>(`/api/transactions?${query}`);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new filter or page starts a new selection
  useEffect(() => setSelected(new Set()), [filterKey, page]);

  const rows = data?.rows ?? [];
  const pages = data ? Math.ceil(data.total / PAGE) : 0;
  // The page asked for may be gone: its last charge moved out of the filter, or an old address.
  const beyond = !!data && !isPlaceholderData && page > 0 && page >= pages;
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the page turns out not to be there
  useEffect(() => {
    if (beyond) go(Math.max(pages - 1, 0), true);
  }, [beyond, pages]);
  const groupId = params.get("group_id");
  const chips = [
    groupId && { key: "group_id", text: categories.find((c) => c.group_id === groupId)?.group_name ?? "Group" },
    params.get("kind") && { key: "kind", text: params.get("kind") === "income" ? "Income" : "Spending" },
    params.get("merchant") && { key: "merchant", text: params.get("merchant") as string },
    params.get("review") && { key: "review", text: REVIEW_LABELS[params.get("review") as string] ?? "Review" },
    params.get("budgeted") && { key: "budgeted", text: `In the ${monthLabel(params.get("budgeted") as string)} budget` },
    params.get("counted") && { key: "counted", text: "Only what totals count", title: "Leaves out pending charges, ones you excluded, and money in with no category yet" },
  ].filter((c): c is { key: string; text: string; title?: string } => Boolean(c));
  const filtered = filterKey !== "";
  const toggle = (id: string) => {
    const next = new Set(selected);
    next.has(id) ? next.delete(id) : next.add(id);
    setSelected(next);
  };

  return (
    <>
      <PageHeader
        title="Transactions"
        sub={
          data && (
            <>
              <span className="num">{data.total.toLocaleString()}</span> {data.total === 1 ? "transaction" : "transactions"}
              {filtered && data.total > 0 && (
                <>
                  {" · net "}
                  <span className="num text-ink">{money(data.sum_cents, { plus: true })}</span>
                </>
              )}
            </>
          )
        }
      >
        <Link to="/rules" className="btn">
          Rules
        </Link>
      </PageHeader>

      <div className="mb-3 grid grid-cols-2 gap-2 md:flex md:flex-wrap">
        <label className="field col-span-2 flex items-center gap-2 md:w-64">
          <span className="text-faint">
            <SearchIcon />
          </span>
          <input
            className="w-full bg-transparent outline-none placeholder:text-faint"
            placeholder="Search merchant, note, category"
            aria-label="Search transactions"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        <select className="field md:w-44" aria-label="Account" value={params.get("account_id") ?? ""} onChange={(e) => set({ account_id: e.target.value || null })}>
          <option value="">All accounts</option>
          {accounts.filter((a) => !a.hidden || a.id === params.get("account_id")).map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
              {a.mask ? ` ··${a.mask}` : ""}
            </option>
          ))}
        </select>
        <div className="md:w-44">
          <CategorySelect
            value={params.get("category_id")}
            categories={categories}
            placeholder="All categories"
            label="Filter by category"
            className="!py-[5px] !text-ink"
            onChange={(id) => set({ category_id: id })}
            onClear={() => set({ category_id: null })}
          />
        </div>
        <select className="field md:w-40" aria-label="Sort" value={sort} onChange={(e) => set({ sort: e.target.value === "date" ? null : e.target.value })}>
          <option value="date">Newest first</option>
          <option value="date_asc">Oldest first</option>
          <option value="amount">Largest first</option>
          <option value="amount_asc">Smallest first</option>
        </select>
        <div className="col-span-2 flex items-center gap-2 md:col-span-1">
        <input type="date" className="field min-w-0 flex-1" aria-label="From date" title="From" value={params.get("from") ?? ""} max={params.get("to") ?? undefined} onChange={(e) => set({ from: e.target.value || null })} />
        <span className="text-xs text-muted">to</span>
        <input type="date" className="field min-w-0 flex-1" aria-label="To date" title="To" value={params.get("to") ?? ""} min={params.get("from") ?? undefined} onChange={(e) => set({ to: e.target.value || null })} />
        </div>
        {filtered && (
          <button
            type="button"
            className="btn col-span-2 justify-center"
            onClick={() => {
              setSearch("");
              setParams({}, { replace: true });
            }}
          >
            Clear filters
          </button>
        )}
      </div>

      {chips.length > 0 && (
        <div className="mb-3 flex flex-wrap gap-1.5">
          {chips.map((c) => (
            <button key={c.key} type="button" className="chip cursor-pointer !text-ink" title={c.title} onClick={() => set({ [c.key]: null })} aria-label={`Remove filter: ${c.text}`}>
              {c.text} <span className="text-faint">×</span>
            </button>
          ))}
        </div>
      )}

      {error && <ErrorNote error={error} />}

      {selected.size > 0 && (
        <div className="sticky top-2 z-20 mb-3 flex flex-wrap items-center gap-3 rounded-lg border border-accent bg-panel px-4 py-2 shadow-lg">
          <span className="text-[13px]">
            <span className="num font-medium">{selected.size}</span> selected
          </span>
          <div className="w-52">
            <CategorySelect
              value={null}
              categories={categories}
              placeholder="Move to category…"
              label="Move selected to category"
              className="!text-ink"
              onChange={(id) => bulk.mutate({ ids: [...selected], category_id: id }, { onSuccess: () => setSelected(new Set()) })}
            />
          </div>
          <button type="button" className="btn" onClick={() => setSelected(new Set())}>
            Cancel
          </button>
        </div>
      )}

      <Card>
        {data && rows.length === 0 ? (
          <Empty>{filtered ? "No transactions match these filters." : "No transactions yet."}</Empty>
        ) : (
          <ul>
            <li className="hidden grid-cols-[18px_64px_minmax(0,1fr)_150px_184px_104px] items-center gap-x-3 px-4 py-2 lg:grid">
              <input
                type="checkbox"
                aria-label="Select all on this page"
                className="accent-(--accent)"
                checked={rows.length > 0 && selected.size === rows.length}
                onChange={(e) => setSelected(e.target.checked ? new Set(rows.map((r) => r.id)) : new Set())}
              />
              <span className="eyebrow">Date</span>
              <span className="eyebrow">Description</span>
              <span className="eyebrow">Account</span>
              <span className="eyebrow">Category</span>
              <span className="eyebrow text-right">Amount</span>
            </li>
            {rows.map((t) => (
              <Row
                key={t.id}
                tx={t}
                today={today}
                checked={selected.has(t.id)}
                onCheck={() => toggle(t.id)}
                open={open === t.id}
                onOpen={() => setOpen(open === t.id ? null : t.id)}
                categories={categories}
                onPatch={(patch) => update.mutate({ id: t.id, patch })}
              />
            ))}
          </ul>
        )}
      </Card>

      {pages > 1 && (
        <div className="mt-3 flex items-center justify-between text-[13px] text-muted">
          <button type="button" className="btn" disabled={page === 0} onClick={() => go(page - 1)}>
            Newer
          </button>
          <span className="num">
            Page {page + 1} of {pages}
          </span>
          <button type="button" className="btn" disabled={page + 1 >= pages} onClick={() => go(page + 1)}>
            Older
          </button>
        </div>
      )}
    </>
  );

  function go(to: number, replace = false) {
    const next = new URLSearchParams(params);
    to > 0 ? next.set("page", String(to)) : next.delete("page");
    setParams(next, { replace });
    window.scrollTo({ top: 0 });
  }
}

const FILED_BY: Record<string, string> = {
  manual: "Filed by you",
  claude: "Filed by Claude",
  rule: "Filed by a rule",
  memory: "Filed the way you filed this merchant before",
  plaid: "Filed by the bank feed's label",
  transfer: "Matched as a transfer",
};

/** Who chose the category, and whether Claude has read it since. */
function filedBy(tx: TransactionView, today: string | undefined): string {
  const by = FILED_BY[tx.category_source ?? ""] ?? "Not filed yet";
  if (tx.category_source === "manual" || tx.category_source === "claude") return `${by}.`;
  if (tx.checked_at) return `${by}, checked by Claude ${shortDate(localDay(tx.checked_at), today)}.`;
  return tx.pending ? `${by}. Claude checks it once it posts.` : `${by}. Claude hasn't checked it yet.`;
}

function Row({
  tx,
  today,
  checked,
  onCheck,
  open,
  onOpen,
  categories,
  onPatch,
}: {
  tx: TransactionView;
  today: string | undefined;
  checked: boolean;
  onCheck: () => void;
  open: boolean;
  onOpen: () => void;
  categories: ReturnType<typeof useCategories>;
  onPatch: (patch: Parameters<ReturnType<typeof useUpdateTransaction>["mutate"]>[0]["patch"]) => void;
}) {
  const flagged = tx.flag === "suspicious" || tx.flag === "disputed";
  const [ruling, setRuling] = useState(false);
  const transfer = useTransferEdit();
  const edit = useEdit();
  useEffect(() => {
    if (!open) setRuling(false);
  }, [open]);
  return (
    <li
      className={`grid grid-cols-[18px_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 border-t border-line-soft px-4 py-2 lg:grid-cols-[18px_64px_minmax(0,1fr)_150px_184px_104px] ${checked ? "bg-accent-wash" : ""}`}
    >
      <input type="checkbox" className="accent-(--accent)" aria-label={`Select ${tx.label}`} checked={checked} onChange={onCheck} />
      <span className="num hidden text-[13px] text-muted lg:block">{shortDate(tx.posted_date, today)}</span>
      <button type="button" className="min-w-0 cursor-pointer text-left" onClick={onOpen} aria-expanded={open}>
        <span className="block truncate">
          {tx.label} <Marks tx={tx} />
        </span>
        {tx.order && !tx.order.in_note && <OrderLine order={tx.order} />}
        {tx.app_payment && <AppPaymentLine payment={tx.app_payment} />}
        {tx.note && <span className="block truncate text-xs text-muted">{tx.note}</span>}
      </button>
      <span className="hidden truncate text-[13px] text-muted lg:block">{accountLabel(tx)}</span>
      <div className="col-start-2 row-start-2 flex items-center gap-2 lg:col-start-auto lg:row-start-auto">
        <span className="num shrink-0 text-xs text-faint lg:hidden">{shortDate(tx.posted_date, today)}</span>
        <CategorySelect value={tx.category_id} categories={categories} label={`Category for ${tx.label}`} onChange={(id) => onPatch({ category_id: id })} />
      </div>
      <Amount cents={tx.amount_cents} className="col-start-3 row-start-1 text-right lg:col-start-auto lg:row-start-auto" />
      {open && (
        <div className="col-span-full mt-1 mb-1 grid gap-2 rounded-md bg-raised p-3 lg:col-start-3 lg:grid-cols-[minmax(0,1fr)_auto]">
          <NoteField value={tx.note} onSave={(note) => onPatch({ note })} />
          <button type="button" className="btn justify-center" onClick={() => onPatch({ flag: flagged ? null : "suspicious" })}>
            <FlagIcon /> {flagged ? "Unflag" : "Flag"}
          </button>
          <p className="text-xs text-muted lg:col-span-2">{filedBy(tx, today)}</p>
          {tx.order && <OrderItems order={tx.order} today={today} className="lg:col-span-2" />}
          <SplitProposal tx={tx} className="lg:col-span-2" />
          {tx.possible_receipts.length > 0 && (
            <ReceiptChoice
              receipts={tx.possible_receipts}
              today={today}
              className="lg:col-span-2"
              onPick={(id) => edit.mutate({ path: `/api/receipts/${id}/link`, body: { transaction_id: tx.id }, message: "Receipt linked" })}
            />
          )}
          {tx.app_payment && <AppPaymentBox payment={tx.app_payment} today={today} className="lg:col-span-2" />}
          {tx.transfer_peer_id && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-line-soft bg-panel px-3 py-2 text-[13px] lg:col-span-2">
              <span className="min-w-0 flex-1">
                {TRANSFER_LABEL[tx.transfer_kind ?? ""] ?? "Transfer"}: the other side is{" "}
                <span className="num">{money(Math.abs(tx.transfer_peer_amount_cents ?? 0))}</span>{" "}
                {(tx.transfer_peer_amount_cents ?? 0) > 0 ? "into" : "out of"} {tx.transfer_peer_account} on{" "}
                {tx.transfer_peer_date && shortDate(tx.transfer_peer_date, today)}.
              </span>
              <button type="button" className="btn !py-1 text-xs" disabled={transfer.isPending} onClick={() => transfer.mutate({ unmark: tx.id })}>
                Not a transfer
              </button>
              {transfer.error && <p role="alert" className="basis-full text-alert">{transfer.error.message}</p>}
            </div>
          )}
          {ruling ? (
            <div className="rounded-md border border-line-soft bg-panel p-3 lg:col-span-2">
              <p className="eyebrow mb-2">Make this a rule</p>
              <RuleEditor
                initialMatch={tx.merchant_key ? { merchant_key: tx.merchant_key } : { description_contains: tx.description_raw }}
                initialCategory={tx.category_id === "uncategorized.uncategorized" ? null : tx.category_id}
                fromTransaction={tx.id}
                categories={categories}
                onDone={() => setRuling(false)}
              />
            </div>
          ) : (
            <button type="button" className="btn justify-center lg:col-start-2" onClick={() => setRuling(true)}>
              Make this a rule
            </button>
          )}
          <p className="text-xs text-muted lg:col-span-2">
            {tx.description_raw} · {accountLabel(tx)}
            {tx.category_source && ` · categorized by ${SOURCE_LABEL[tx.category_source] ?? tx.category_source}`}
            {tx.merchant_key && ` · merchant ${tx.merchant_key}`}
          </p>
        </div>
      )}
    </li>
  );
}
