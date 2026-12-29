import { type Ref, useEffect, useRef, useState } from "react";
import type { CategoryView, TransactionView } from "../api.ts";
import { money, shortDate } from "../lib/format.ts";
import { useCategories, useEdit } from "../lib/hooks.ts";

/** Money out reads plain; money in gets a plus and the accent. Never red. */
export function Amount({ cents, className = "" }: { cents: number; className?: string }) {
  return (
    <span className={`num ${cents > 0 ? "text-accent" : ""} ${className}`}>
      {cents > 0 ? money(cents, { plus: true }) : money(-cents)}
    </span>
  );
}

/** A native select, grouped: quick with a keyboard and right on a phone. */
export function CategorySelect({
  value,
  categories,
  onChange,
  onClear,
  placeholder = "Uncategorized",
  className = "",
  ref,
  label = "Category",
}: {
  value: string | null;
  categories: CategoryView[];
  onChange: (id: string) => void;
  /** For a filter, where the empty choice means "all". Without it, choosing that does nothing. */
  onClear?: () => void;
  placeholder?: string;
  className?: string;
  ref?: Ref<HTMLSelectElement>;
  label?: string;
}) {
  const groups = new Map<string, CategoryView[]>();
  for (const c of categories) {
    if (c.hidden && c.id !== value) continue;
    groups.set(c.group_name, [...(groups.get(c.group_name) ?? []), c]);
  }
  return (
    <select
      ref={ref}
      aria-label={label}
      value={value ?? ""}
      onChange={(e) => (e.target.value ? onChange(e.target.value) : onClear?.())}
      className={`field w-full cursor-pointer truncate py-[3px] ${value ? "" : "text-muted"} ${className}`}
    >
      <option value="">{placeholder}</option>
      {[...groups].map(([group, items]) => (
        <optgroup key={group} label={group}>
          {items.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

/** A note that saves when you leave the field or press Enter. */
export function NoteField({
  value,
  onSave,
  onEnter,
  onType,
  placeholder = "Add a note: what was this?",
  describedBy,
  ref,
}: {
  value: string | null;
  onSave: (note: string | null) => void;
  /** Enter calls this with the text instead of only saving it. */
  onEnter?: (note: string | null) => void;
  /** Called with the text as it's typed, so a button can take it along. */
  onType?: (text: string) => void;
  placeholder?: string;
  describedBy?: string;
  ref?: Ref<HTMLInputElement>;
}) {
  const [text, setText] = useState(value ?? "");
  const entered = useRef(false);
  useEffect(() => setText(value ?? ""), [value]);
  const commit = () => {
    if (entered.current) {
      entered.current = false;
      return;
    }
    const next = text.trim() || null;
    if (next !== (value ?? null)) onSave(next);
  };
  return (
    <input
      ref={ref}
      className="field w-full"
      placeholder={placeholder}
      aria-label="Note"
      aria-describedby={describedBy}
      value={text}
      maxLength={500}
      enterKeyHint={onEnter ? "send" : "done"}
      onChange={(e) => {
        setText(e.target.value);
        onType?.(e.target.value);
      }}
      onBlur={commit}
      onKeyDown={(e) => {
        // Mid-composition Enter (autocorrect, inline predictions, other input methods) only finishes the word.
        if (e.key !== "Enter" || e.nativeEvent.isComposing || e.keyCode === 229) return;
        // Handled here: no system beep, and the page's own Enter shortcut never sees it.
        e.preventDefault();
        e.stopPropagation();
        markFieldKey();
        if (onEnter) {
          entered.current = true;
          setText(text.trim());
          onEnter(text.trim() || null);
        }
        e.currentTarget.blur();
      }}
    />
  );
}

let fieldKeyAt = 0;
/** Note that a key was just handled inside a text field. */
export function markFieldKey() {
  fieldKeyAt = Date.now();
}
/** True just after a field handled a key, so a page shortcut doesn't act on the same press twice. */
export function fieldJustHandledKey() {
  return Date.now() - fieldKeyAt < 400;
}

type Order = NonNullable<TransactionView["order"]>;

/** One line saying what was bought: "3 items: Desk lamp, Socks, Mug". The count comes first so a cut-off line still has it. */
export function orderSummary(order: Order): string {
  const names = order.items.map((i) => i.name);
  if (!names.length) return order.kind === "refund" ? `Refund from the ${order.store} order` : `${order.store} order`;
  const text = names.length > 1 ? `${names.length} items: ${names.map((n) => (n.length > 40 ? `${n.slice(0, 40).replace(/[\s,;:(|-]+\S*$/, "")}…` : n)).join(", ")}` : names[0];
  return `${order.kind === "refund" ? "Refund: " : order.confidence === "likely" ? "Probably: " : ""}${text}`;
}

/** The summary under a charge's name in a list, at most two lines. */
export function OrderLine({ order }: { order: Order }) {
  const text = orderSummary(order);
  return (
    <span className="line-clamp-2 break-words text-xs text-muted" title={text}>
      {text}
    </span>
  );
}

/** What a charge bought, from the store's order history. */
export function OrderItems({ order, today, className = "" }: { order: Order; today: string | undefined; className?: string }) {
  return (
    <div className={`rounded-md border border-line-soft bg-panel px-3 py-2 text-[13px] ${className}`}>
      <p className="text-xs text-muted">
        {order.kind === "refund" ? "Refund from the" : order.confidence === "likely" ? "Probably the" : "The"} {order.store} order of {shortDate(order.ordered_on, today)}
        {order.kind === "charge" && order.confidence === "likely" && order.gift_card && ", partly paid by gift card"}
        {order.kind === "charge" && order.charges > 1 && !order.items_add_up && `, ${money(order.order_total_cents)} paid in ${order.charges} charges`}
      </p>
      {order.items.length > 0 ? (
        <ul className="mt-1 text-ink">
          {order.items.map((i, n) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: an order can hold the same item twice, and the list never reorders
            <li key={n} className="flex items-baseline justify-between gap-3 py-0.5">
              <span className="min-w-0 break-words">
                {i.quantity > 1 && <span className="num text-muted">{i.quantity} × </span>}
                {i.name}
              </span>
              {i.total_cents > 0 && <span className="num shrink-0 text-muted">{money(i.total_cents)}</span>}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-1 text-ink">
          {order.source === "export" ? "The order history doesn't say which item came back." : order.kind === "refund" ? "The receipt doesn't say which item came back." : "The receipt doesn't list what was bought."}
        </p>
      )}
    </div>
  );
}

/**
 * The split an order's items suggest: one part per category, adding up to the
 * charge. Every category can be changed first, and nothing happens until the press.
 */
export function SplitProposal({ tx, className = "" }: { tx: TransactionView; className?: string }) {
  const parts = tx.order?.suggested_split;
  const categories = useCategories();
  const edit = useEdit({ inline: true });
  const [picked, setPicked] = useState<Record<number, string>>({});
  if (!parts) return null;
  const chosen = parts.map((p, n) => picked[n] ?? p.category_id);
  // Two parts given one category are one part.
  const groups = new Map<string, { cents: number; items: string[] }>();
  for (const [n, p] of parts.entries()) {
    const id = chosen[n];
    if (!id) continue;
    const g = groups.get(id) ?? { cents: 0, items: [] };
    groups.set(id, { cents: g.cents + p.amount_cents, items: [...g.items, ...p.items] });
  }
  const open = chosen.some((id) => !id);
  const split = () =>
    edit.mutate({
      path: `/api/transactions/${tx.id}/split`,
      body: { parts: [...groups].map(([category_id, g]) => ({ category_id, amount_cents: g.cents, note: g.items.join("; ").slice(0, 2000) })) },
      message: `Split into ${groups.size} parts`,
    });
  return (
    <div className={`rounded-md border border-line-soft bg-panel px-3 py-2 text-[13px] ${className}`}>
      <p className="eyebrow">Split by what was bought</p>
      <ul className="mt-1">
        {parts.map((p, n) => (
          <li key={p.category_id ?? "open"} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 border-t border-line-soft py-2 first:border-t-0 sm:grid-cols-[minmax(0,1fr)_170px_72px]">
            <span className="col-span-2 min-w-0 break-words text-ink sm:col-span-1">{p.items.join("; ")}</span>
            <CategorySelect value={chosen[n] ?? null} categories={categories} placeholder="Choose a category" label={`Category for ${p.items.join(", ")}`} onChange={(id) => setPicked({ ...picked, [n]: id })} />
            <Amount cents={p.amount_cents} className="text-right" />
          </li>
        ))}
      </ul>
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <button type="button" className="btn" disabled={open || groups.size < 2 || edit.isPending} onClick={split}>
          Split it
        </button>
        <p className="min-w-0 flex-1 basis-48 text-xs text-muted">
          {open
            ? "Choose the missing category first."
            : groups.size < 2
              ? "All one category now, so there's nothing to split."
              : `The categories are a guess from the item names.${tx.order?.items_add_up ? "" : " Tax and anything else on the receipt is shared out by price."}`}
        </p>
      </div>
      {edit.error && <p role="alert" className="mt-1 text-alert">{edit.error.message}</p>}
    </div>
  );
}

/** Receipts that fit this charge and another one as well. Nothing is guessed: one press says it's this one. */
export function ReceiptChoice({ receipts, today, onPick, className = "" }: { receipts: TransactionView["possible_receipts"]; today: string | undefined; onPick: (orderId: string) => void; className?: string }) {
  return (
    <div className={`rounded-md border border-line-soft bg-panel px-3 py-2 text-[13px] ${className}`}>
      {receipts.map((r) => (
        <div key={r.order_id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 py-1">
          <div className="min-w-0 flex-1 basis-48">
            <p className="text-ink">
              {r.store} receipt of {shortDate(r.ordered_on, today)}, <span className="num">{money(r.total_cents)}</span>
            </p>
            <p className="break-words text-xs text-muted">
              {r.items.length > 0 && `${r.items.slice(0, 3).join("; ")}${r.items.length > 3 ? ` and ${r.items.length - 3} more` : ""}. `}
              {r.other_charges > 0 ? `It fits ${r.other_charges === 1 ? "one other charge" : `${r.other_charges} other charges`} too.` : "Another receipt fits this charge too."}
            </p>
          </div>
          <button type="button" className="btn" onClick={() => onPick(r.order_id)}>
            It's for this charge
          </button>
        </div>
      ))}
    </div>
  );
}

type AppPayment = NonNullable<TransactionView["app_payment"]>;

const who = (p: { counterparty: string | null; note: string | null }): string => [p.counterparty, p.note].filter(Boolean).join(": ") || "No memo";
const cashout = (p: AppPayment): boolean => /transfer/i.test(p.type) || p.parts.length > 0;

/** One line saying what a Venmo row was: "To Sam Lee: September rent", or what a cash-out carried. */
export function appPaymentSummary(p: AppPayment): string {
  const maybe = p.confidence === "likely" ? "Probably: " : "";
  if (cashout(p)) {
    // The row is already named Venmo; the line says what came in. What went out of the balance shows when the row opens.
    const came = p.parts.filter((x) => x.amount_cents > 0);
    if (!came.length) return `${maybe}Cash-out`;
    // Several payments share the line, so each is cut short; one alone gets the whole line.
    const short = (s: string) => (came.length > 1 && s.length > 40 ? `${s.slice(0, 40).replace(/[\s,;:(|-]+\S*$/, "")}…` : s);
    const list = came.map((x) => short(who(x)).replace(": ", ", ")).join("; ");
    const out = p.parts.reduce((n, x) => (x.amount_cents < 0 ? n - x.amount_cents : n), 0);
    return `${maybe}Cash-out${came.length > 1 ? ` of ${came.length} payments` : ""}${out ? ` (less ${money(out)} paid out)` : ""}: ${list}`;
  }
  return `${maybe}${p.amount_cents < 0 ? "To" : "From"} ${who(p)}`;
}

/** The Venmo summary under a row's name in a list, at most two lines. */
export function AppPaymentLine({ payment }: { payment: AppPayment }) {
  const text = appPaymentSummary(payment);
  return (
    <span className="line-clamp-2 break-words text-xs text-muted" title={text}>
      {text}
    </span>
  );
}

/** What a payment app says a bank row was: the memo, or every payment a cash-out carried. */
export function AppPaymentBox({ payment, today, className = "" }: { payment: AppPayment; today: string | undefined; className?: string }) {
  const p = payment;
  const theirs = p.person_name ? `${p.person_name}'s` : null;
  const maybe = p.confidence === "likely" ? `Probably ${theirs ?? "the"} ` : `${theirs ?? "The"} `;
  if (cashout(p)) {
    return (
      <div className={`rounded-md border border-line-soft bg-panel px-3 py-2 text-[13px] ${className}`}>
        <p className="text-xs text-muted">
          {maybe}
          {p.app} cash-out of {shortDate(p.posted_on, today)}
          {p.parts.length > 0 ? ", which carried" : ""}
        </p>
        {p.parts.length > 0 ? (
          <ul className="mt-1 text-ink">
            {p.parts.map((x, n) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: payments never reorder, and two can be alike
              <li key={n} className="flex items-baseline justify-between gap-3 py-0.5">
                <span className="min-w-0 break-words">{who(x)}</span>
                <Amount cents={x.amount_cents} className="shrink-0" />
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-1 text-ink">The statement doesn't say which payments it carried.</p>
        )}
      </div>
    );
  }
  return (
    <div className={`rounded-md border border-line-soft bg-panel px-3 py-2 text-[13px] ${className}`}>
      <p className="text-xs text-muted">
        {maybe}
        {p.app} payment of {shortDate(p.posted_on, today)} {p.amount_cents < 0 ? "to" : "from"} {p.counterparty ?? "someone"}
      </p>
      <p className="mt-1 break-words text-ink">{p.note ?? "No memo"}</p>
    </div>
  );
}

const REASONS: Record<string, string> = {
  uncategorized: "No category",
  large: "Large",
  unfamiliar: "New merchant",
  unusual: "Unusual amount",
  duplicate: "Possible duplicate",
  asked: "Always ask",
  question: "Claude has a question",
  overlap: "May be counted twice",
  split_changed: "Split amount changed",
  receipt: "Unclear receipt",
};

/** Why a transaction is waiting, plus its flag. Only flags wear the alert colour. */
export function Marks({ tx, reasons = false }: { tx: TransactionView; reasons?: boolean }) {
  return (
    <>
      {(tx.flag === "suspicious" || tx.flag === "disputed") && (
        <span className="chip border-alert bg-alert-wash text-ink">Flagged</span>
      )}
      {tx.pending ? <span className="chip">Pending</span> : null}
      {reasons && !tx.reviewed_at && tx.review_reasons.map((r) => <span key={r} className="chip">{REASONS[r] ?? r}</span>)}
    </>
  );
}

export function accountLabel(tx: Pick<TransactionView, "account_name" | "account_mask">): string {
  return tx.account_mask ? `${tx.account_name} ··${tx.account_mask}` : tx.account_name;
}
