import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { api, type ReviewCounts, type ReviewItem } from "../api.ts";
import { CheckIcon, FlagIcon } from "../components/icons.tsx";
import { Card, Empty, ErrorNote, PageHeader } from "../components/Shell.tsx";
import { Amount, accountLabel, CategorySelect, fieldJustHandledKey, Marks, NoteField, AppPaymentBox, AppPaymentLine, OrderItems, OrderLine, ReceiptChoice, SplitProposal } from "../components/tx.tsx";
import { money, shortDate, txLink } from "../lib/format.ts";
import { useEdit, type TransactionPatch, useCategories, useGet, useStatus, useUpdateTransaction } from "../lib/hooks.ts";
import { clearFailed, sayFailed } from "../lib/undo.ts";

type Tab = "all" | "claude" | "flagged" | "recent";

const TABS: { key: Tab; label: string; count?: keyof ReviewCounts }[] = [
  { key: "all", label: "For you", count: "all" },
  { key: "claude", label: "With Claude", count: "claude" },
  { key: "flagged", label: "Flagged", count: "flagged" },
  { key: "recent", label: "Recently done" },
];

const KEYS: Record<Tab, [string, string][]> = {
  all: [
    ["j k", "move"],
    ["n", "note"],
    ["↵ e", "send to Claude"],
    ["f", "flag"],
    ["a", "always ask me"],
    ["c", "pick a category"],
  ],
  claude: [
    ["j k", "move"],
    ["n", "edit note"],
    ["u", "take back"],
  ],
  flagged: [
    ["j k", "move"],
    ["n", "note"],
    ["↵ e", "send to Claude"],
    ["f", "unflag"],
    ["c", "pick a category"],
  ],
  recent: [
    ["j k", "move"],
    ["n", "add to the note"],
    ["u", "put back in Review"],
  ],
};

const EMPTY: Record<Tab, string> = {
  all: "All clear. Nothing needs you right now.",
  claude: "Nothing waiting. Claude has filed everything you answered.",
  flagged: "Nothing flagged.",
  recent: "Nothing reviewed yet.",
};

/** A timestamp's calendar day where Dan is, not in UTC. */
function localDay(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

interface AlwaysMerchant {
  key: string;
  label: string;
}

export function Review() {
  const [params, setParams] = useSearchParams();
  const tab = TABS.find((t) => t.key === params.get("tab"))?.key ?? "all";
  const { data, error } = useGet<{ counts: ReviewCounts; items: ReviewItem[]; always: AlwaysMerchant[] }>(`/api/review?tab=${tab}`);
  const today = useStatus().data?.today;
  const categories = useCategories();
  const update = useUpdateTransaction();
  const client = useQueryClient();
  const edit = useEdit();
  const always = useMutation({
    mutationFn: (body: { key: string; label: string; on: boolean }) => api<{ always: AlwaysMerchant[] }>("/api/review/always", body),
    onSuccess: clearFailed,
    onError: (err) => sayFailed(`Not saved: ${err.message}`),
    onSettled: () => client.invalidateQueries(),
  });
  const [index, setIndex] = useState(0);
  const [picking, setPicking] = useState(false);
  /** The charge that was sent with nothing said about it: its hint turns into a plain request. */
  const [asked, setAsked] = useState<string | null>(null);
  const categoryRef = useRef<HTMLSelectElement>(null);
  const pickRef = useRef<HTMLButtonElement>(null);
  const noteRef = useRef<HTMLInputElement>(null);
  const currentRef = useRef<HTMLLIElement>(null);

  const items = data?.items ?? [];
  const alwaysList = data?.always ?? [];
  const at = Math.min(index, Math.max(items.length - 1, 0));
  const current = items[at];
  const flagged = current?.transaction.flag === "suspicious" || current?.transaction.flag === "disputed";
  const isAlways = (key: string | null) => !!key && alwaysList.some((m) => m.key === key);

  // What's typed in the note box but not saved yet. The row's buttons take it along, so one click is enough.
  const draft = useRef<{ id: string; text: string } | null>(null);
  const typedNote = (): string | null | undefined => {
    const t = current?.transaction;
    if (!t || draft.current?.id !== t.id) return undefined;
    const next = draft.current.text.trim() || null;
    return next === (t.note ?? null) ? undefined : next;
  };
  const patch = (p: TransactionPatch) => {
    if (!current) return;
    const note = typedNote();
    const kept = draft.current;
    draft.current = null;
    // Picking a category with a note half typed is still an answer, so Claude gets the note too.
    const send = note && p.category_id !== undefined ? { for_claude: true, reviewed: true } : {};
    update.mutate(
      { id: current.transaction.id, patch: note === undefined || p.note !== undefined ? p : { ...p, note, ...send } },
      // Not saved, so what's in the box is still only typed.
      { onError: () => (draft.current ??= kept) },
    );
  };
  const uncategorized = (t: { category_id: string | null }) => !t.category_id || t.category_id === "uncategorized.uncategorized";
  const askFor = (id: string) => {
    setAsked(id);
    // After the note box's own Enter has let go of it.
    requestAnimationFrame(() => noteRef.current?.focus());
  };
  const actions = {
    send: () => {
      if (tab === "claude" || tab === "recent") return;
      const t = current?.transaction;
      if (!t) return;
      const typed = typedNote();
      const note = typed === undefined ? t.note?.trim() : typed;
      if (note) sendNote(note);
      // Nothing to pass on: keep the category it has, or ask for a note when it has none.
      else if (uncategorized(t)) askFor(t.id);
      else patch({ reviewed: true });
    },
    toggleFlag: () => {
      if (tab === "claude" || tab === "recent") return;
      patch({ flag: flagged ? null : "suspicious" });
    },
    putBack: () => (tab === "claude" || tab === "recent") && patch({ reviewed: false, for_claude: false }),
    toggleAlways: () => {
      const t = current?.transaction;
      if (t?.merchant_key) always.mutate({ key: t.merchant_key, label: t.label, on: !isAlways(t.merchant_key) });
    },
    pick: () => {
      setPicking(true);
      requestAnimationFrame(() => categoryRef.current?.focus());
    },
  };
  /** Dan's note goes to Claude, who files it; the row leaves this list. An empty Enter never sends: it takes away a note that was cleared, and asks when there's no category either. */
  const sendNote = (note: string | null) => {
    if (!note) {
      const t = current?.transaction;
      if (typedNote() === null) patch({ note: null });
      if (t && uncategorized(t)) askFor(t.id);
      return;
    }
    patch({ note, for_claude: true, reviewed: true });
  };
  const live = useRef({ actions, count: items.length });
  live.current = { actions, count: items.length };

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new tab starts at the top
  useEffect(() => setIndex(0), [tab]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: follows the selection
  useEffect(() => {
    currentRef.current?.scrollIntoView({ block: "nearest" });
    setPicking(false);
  }, [at, current?.transaction.id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented || e.isComposing) return;
      if (["INPUT", "SELECT", "TEXTAREA"].includes(el.tagName)) {
        if (e.key === "Escape") el.blur();
        return;
      }
      // The same press that just saved a note (some input methods send Enter twice).
      if (fieldJustHandledKey()) return;
      const { actions: act, count } = live.current;
      const handlers: Record<string, () => void> = {
        j: () => setIndex((i) => Math.min(i + 1, count - 1)),
        k: () => setIndex((i) => Math.max(Math.min(i, count - 1) - 1, 0)),
        e: act.send,
        c: act.pick,
        n: () => noteRef.current?.focus(),
        f: act.toggleFlag,
        u: act.putBack,
        a: act.toggleAlways,
      };
      // Enter outside a field only opens the note, so it can never mark anything by accident.
      const alias: Record<string, string> = { ArrowDown: "j", ArrowUp: "k", Enter: "n" };
      const run = handlers[alias[e.key] ?? e.key];
      // On a link or a button, Enter is for that.
      if (!run || (e.key === "Enter" && el.closest("a, button, summary"))) return;
      e.preventDefault();
      run();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <>
      <PageHeader
        title="Review"
        sub="Claude files what it can and leaves you only what it can't tell. Say what a charge was in a note and send it: Claude files it on its next run. With no note, sending keeps the category it has; a charge with no category needs one or the other."
      />

      <div className="mb-3 flex flex-wrap gap-1" role="tablist">
        {TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            aria-selected={tab === t.key}
            onClick={() => setParams(t.key === "all" ? {} : { tab: t.key }, { replace: true })}
            className={`btn ${tab === t.key ? "!border-accent bg-accent-wash text-accent" : "text-muted"}`}
          >
            {t.label}
            {t.count && <span className="num text-xs opacity-80">{data?.counts[t.count] ?? ""}</span>}
          </button>
        ))}
      </div>

      <p className="mb-3 hidden flex-wrap gap-x-4 gap-y-1 text-xs text-muted md:flex">
        {KEYS[tab].map(([key, what]) => (
          <span key={key}>
            {key.split(" ").map((k) => (
              <kbd key={k} className="kbd mr-1">
                {k}
              </kbd>
            ))}
            {what}
          </span>
        ))}
      </p>

      {data && (
        <p className="mb-3 text-xs text-muted">
          {data.counts.unchecked === 0
            ? "Claude has read every transaction, including the ones filed automatically."
            : `${data.counts.unchecked.toLocaleString()} ${data.counts.unchecked === 1 ? "transaction" : "transactions"} filed automatically, waiting for Claude to read on its next run.`}
        </p>
      )}

      {error && <ErrorNote error={error} />}

      <Card>
        {data && items.length === 0 ? (
          <Empty>{EMPTY[tab]}</Empty>
        ) : (
          <ul>
            {items.map(({ transaction: t, history }, i) => {
              const active = i === at;
              const isFlagged = t.flag === "suspicious" || t.flag === "disputed";
              const handedOver = tab === "claude";
              const done = tab === "recent";
              return (
                <li
                  key={t.id}
                  ref={active ? currentRef : undefined}
                  aria-current={active}
                  className={`border-line-soft border-t first:border-t-0 ${active ? "bg-raised shadow-[inset_3px_0_0_var(--accent)]" : ""}`}
                >
                  <button type="button" className="flex w-full cursor-pointer items-center gap-3 px-4 py-2.5 text-left" onClick={() => setIndex(i)}>
                    <span className="num w-12 shrink-0 text-xs text-faint">{shortDate(t.posted_date, today)}</span>
                    <span className="min-w-0 flex-1">
                      <span className="line-clamp-2 block break-words font-medium sm:truncate" title={t.label}>{t.label}</span>
                      {!active && t.order && !t.order.in_note && <OrderLine order={t.order} />}
                      {!active && t.app_payment && <AppPaymentLine payment={t.app_payment} />}
                      {t.note && <span className="block text-xs text-muted">{t.note}</span>}
                      {!active && t.claude_note && !done && <span className="block truncate text-xs text-accent">Claude: {t.claude_note}</span>}
                      <span className="mt-0.5 flex flex-wrap gap-1">
                        {done ? (
                          t.reviewed_at && <span className="chip">Done {shortDate(localDay(t.reviewed_at), today)}</span>
                        ) : handedOver ? (
                          <span className="chip">Waiting for Claude</span>
                        ) : (
                          <Marks tx={t} reasons />
                        )}
                      </span>
                    </span>
                    <span className="hidden w-36 truncate text-[13px] text-muted sm:block">{t.category_name ?? "Uncategorized"}</span>
                    <Amount cents={t.amount_cents} className="w-24 shrink-0 text-right" />
                  </button>

                  {active && (
                    <div className="grid gap-3 px-4 pb-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] md:pl-[76px]">
                      <div className="text-[13px] text-muted">
                        <p>
                          {accountLabel(t)} · {t.description_raw}
                        </p>
                        {t.order && <OrderItems order={t.order} today={today} className="mt-2" />}
                        <SplitProposal tx={t} className="mt-2" />
                        {t.possible_receipts.length > 0 && (
                          <ReceiptChoice
                            receipts={t.possible_receipts}
                            today={today}
                            className="mt-2"
                            onPick={(id) => edit.mutate({ path: `/api/receipts/${id}/link`, body: { transaction_id: t.id }, message: "Receipt linked" })}
                          />
                        )}
                        {t.app_payment && <AppPaymentBox payment={t.app_payment} today={today} className="mt-2" />}
                        <p className="mt-1.5 text-ink">
                          {history.count === 0 ? (
                            "First charge from this merchant."
                          ) : (
                            <>
                              <Link className="underline decoration-line underline-offset-2" to={txLink({ merchant: t.label, to: t.posted_date })}>
                                {history.count} earlier {history.count === 1 ? "charge" : "charges"}
                              </Link>
                              {history.first_date && ` since ${shortDate(history.first_date, today)}`}
                              {history.median_cents !== null && `, typically ${money(Math.abs(history.median_cents))}`}.
                            </>
                          )}
                        </p>
                        {history.recent.length > 0 && (
                          <ul className="mt-1.5">
                            {history.recent.map((r) => (
                              <li key={r.id} className="flex justify-between gap-3 py-0.5 text-xs">
                                <span className="num">{shortDate(r.posted_date, today)}</span>
                                <span className="min-w-0 flex-1 truncate">{r.category_name ?? "Uncategorized"}</span>
                                <Amount cents={r.amount_cents} />
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                      <div className="grid content-start gap-2">
                        {t.claude_note && (
                          <p className="rounded-md border border-line-soft bg-accent-wash px-3 py-2 text-[13px] text-ink">
                            <span className="font-medium text-accent">Claude: </span>
                            {t.claude_note}
                          </p>
                        )}
                        <NoteField
                          ref={noteRef}
                          value={t.note}
                          placeholder={done ? "Add to it, then Enter" : "What was it? Enter sends"}
                          describedBy={!handedOver && !done && uncategorized(t) ? `ask-${t.id}` : undefined}
                          onType={(text) => {
                            draft.current = { id: t.id, text };
                          }}
                          onSave={(note) => patch({ note })}
                          onEnter={handedOver ? undefined : sendNote}
                        />
                        {!handedOver && !done && uncategorized(t) && (
                          <p id={`ask-${t.id}`} role="status" className={`text-xs ${asked === t.id ? "text-alert" : "text-muted"}`}>
                            {asked === t.id ? "Not sent. It has no category, so say what it was or pick one." : "No category yet: say what it was, or pick one."}
                          </p>
                        )}
                        {/* Pressing a button keeps the note box focused: leaving it would save the note first and swallow the click. */}
                        <div className="flex flex-wrap gap-2" role="toolbar" aria-label="What to do with this charge" onMouseDown={(e) => e.preventDefault()}>
                          {handedOver || done ? (
                            <button type="button" className="btn" onClick={() => patch({ reviewed: false, for_claude: false })}>
                              {handedOver ? "Take back" : "Put back in Review"}
                            </button>
                          ) : (
                            <button type="button" className="btn btn-primary" onClick={actions.send}>
                              <CheckIcon /> Send to Claude
                            </button>
                          )}
                          {!handedOver && !done && (
                            <button type="button" className="btn" onClick={actions.toggleFlag}>
                              <FlagIcon /> {isFlagged ? "Unflag" : "Flag"}
                            </button>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted">
                          {t.merchant_key && (
                            <label className="flex min-h-8 cursor-pointer items-center gap-1.5 py-1">
                              <input
                                type="checkbox"
                                className="accent-[var(--accent)]"
                                checked={isAlways(t.merchant_key)}
                                disabled={always.isPending}
                                onChange={actions.toggleAlways}
                              />
                              Always ask me about {t.label}
                            </label>
                          )}
                          {!picking && (
                            <button ref={pickRef} type="button" className="min-h-8 py-1 underline decoration-line underline-offset-2 hover:text-ink" onClick={actions.pick}>
                              {t.category_name ? `${t.category_name} · change` : "Pick a category myself"}
                            </button>
                          )}
                        </div>
                        {picking && (
                          <fieldset
                            className="min-w-0"
                            onKeyDown={(e) => {
                              if (e.key !== "Escape") return;
                              setPicking(false);
                              // Back to the button that opened it, so a keyboard user keeps their place.
                              requestAnimationFrame(() => pickRef.current?.focus());
                            }}
                          >
                            <CategorySelect
                              ref={categoryRef}
                              value={t.category_id}
                              categories={categories}
                              className="!py-[5px] !text-ink"
                              onChange={(id) => patch({ category_id: id })}
                            />
                          </fieldset>
                        )}
                        {handedOver && <p className="text-xs text-muted">Claude files these on its next run and tidies the note.</p>}
                        {isFlagged && <p className="text-xs text-muted">Flagged charges stay here, out of the main list, until you unflag them.</p>}
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Card>
    </>
  );
}
