import type { Gift, GiftCharge, GiftsView, MatchStatus } from "@finance-hub/core";
import { useState } from "react";
import { money, shortDate } from "../lib/format.ts";
import { useEdit, useGet } from "../lib/hooks.ts";
import { Card, ErrorNote } from "./Shell.tsx";
import { parseDollars } from "./wealth.tsx";

/** The one-click move from each stage of an employer match, and what the stage is called. */
export const MATCH_STEP: Record<MatchStatus, { label: string; next: MatchStatus | null; button: string; done: string }> = {
  none: { label: "no match", next: "to_request", button: "Ask for a match", done: "Added a match to request" },
  to_request: { label: "match to request", next: "requested", button: "Mark requested", done: "Match requested" },
  requested: { label: "match requested", next: "paid", button: "Mark paid", done: "Match paid" },
  paid: { label: "match paid", next: null, button: "", done: "" },
  declined: { label: "match declined", next: null, button: "", done: "" },
};

const STATUS_WORDS: Record<string, string> = { mfj: "when filing jointly", single: "when filing single", mfs: "when filing separately", hoh: "as head of household" };
const linkClass = "min-h-6 cursor-pointer text-accent hover:underline disabled:opacity-50";

/** Gifts to charity this year: receipt, employer match, and the deduction for people who don't itemize. */
export function GivingCard() {
  const [year, setYear] = useState<number | null>(null);
  const { data, error } = useGet<GiftsView & { today: string }>(`/api/gifts${year ? `?year=${year}` : ""}`);
  const [open, setOpen] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const edit = useEdit({ inline: true });
  if (error) return <ErrorNote error={error} />;
  if (!data) return null;
  const { gifts, proposed, totals, deduction, today } = data;
  const thisYear = data.year === Number(today.slice(0, 4));
  const shown = all ? proposed : proposed.slice(0, 3);
  return (
    <Card
      title="Giving"
      className="scroll-mt-4"
      action={
        data.years.length > 1 ? (
          <select className="field !w-auto min-h-8 !py-1 text-xs" aria-label="Year of giving" value={data.year} onChange={(e) => setYear(Number(e.target.value))}>
            {data.years.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
        ) : (
          <span className="text-xs text-faint">{data.year}</span>
        )
      }
    >
      <div id="giving" className="px-4 pt-2 pb-3 text-[13px]">
        <dl className="grid grid-cols-2 gap-2">
          <Total label="Given" cents={totals.given_cents} />
          <Total label="Matched by employers" cents={totals.matched_cents} sub={totals.paid_without_amount ? `plus ${totals.paid_without_amount} with no amount yet` : null} />
        </dl>

        {deduction ? (
          <div className="mt-3">
            <div className="flex items-baseline justify-between gap-3">
              <span>Deduction without itemizing</span>
              <span className="num shrink-0">
                {money(deduction.used_cents, { whole: true })} of {money(deduction.limit_cents, { whole: true })}
              </span>
            </div>
            <div
              className="mt-1 h-1.5 overflow-hidden rounded-full bg-line"
              role="progressbar"
              aria-label="Share of the deduction used"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round((deduction.used_cents / deduction.limit_cents) * 100)}
            >
              <div className="h-full rounded-full bg-accent" style={{ width: `${(deduction.used_cents / deduction.limit_cents) * 100}%` }} />
            </div>
            <p className="mt-1 text-xs text-faint">
              The {data.year} limit {STATUS_WORDS[deduction.filing_status]}, for cash gifts to eligible charities when you take the standard deduction. An estimate, not tax advice. {deduction.source}.
            </p>
          </div>
        ) : (
          <p className="mt-3 text-xs text-faint">The deduction limit for {data.year} isn't on file, so it isn't shown.</p>
        )}

        {gifts.length > 0 ? (
          <ul className="mt-3">
            {gifts.map((g) => (
              <GiftRow key={g.id} g={g} today={today} open={open === g.id} onToggle={() => setOpen(open === g.id ? null : g.id)} />
            ))}
          </ul>
        ) : (
          <p className="mt-3 text-muted">No gifts recorded for {data.year}{proposed.length ? "; the charges below may be some" : ""}.</p>
        )}

        {proposed.length > 0 && (
          <div className="mt-3">
            <h3 className="text-xs text-muted">Filed under Charity, not added yet</h3>
            <ul>
              {shown.map((c) => (
                <li key={c.transaction_id} className="flex items-baseline gap-3 border-b border-line-soft py-1.5 last:border-0">
                  <span className="min-w-0 flex-1 break-words">
                    {c.description} <span className="text-xs text-faint">{shortDate(c.date, today)}</span>
                  </span>
                  <span className="num shrink-0">{money(c.amount_cents)}</span>
                  <button
                    type="button"
                    className={`${linkClass} shrink-0`}
                    aria-label={`Add the gift to ${c.description} on ${shortDate(c.date, today)}`}
                    disabled={edit.isPending}
                    onClick={() => edit.mutate({ path: "/api/gifts", body: { transaction_id: c.transaction_id }, message: `Added a gift to ${c.description}` })}
                  >
                    Add
                  </button>
                </li>
              ))}
            </ul>
            {proposed.length > 3 && (
              <button type="button" className={`${linkClass} mt-1 text-xs`} aria-expanded={all} onClick={() => setAll(!all)}>
                {all ? "Show fewer" : `Show all ${proposed.length}`}
              </button>
            )}
          </div>
        )}

        <AddGift today={today} date={thisYear ? today : `${data.year}-12-31`} />
        {edit.error && <p className="mt-1 text-xs text-alert">{(edit.error as Error).message}</p>}
      </div>
    </Card>
  );
}

function Total({ label, cents, sub }: { label: string; cents: number; sub?: string | null }) {
  return (
    <div className="rounded-md bg-raised px-3 py-2">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="num text-base">{money(cents, { whole: cents % 100 === 0 })}</dd>
      {sub && <dd className="text-xs text-faint">{sub}</dd>}
    </div>
  );
}

function GiftRow({ g, today, open, onToggle }: { g: Gift; today: string; open: boolean; onToggle: () => void }) {
  const edit = useEdit({ inline: true });
  const step = MATCH_STEP[g.match_status];
  return (
    <li className="border-b border-line-soft py-1.5 last:border-0">
      <button type="button" className="flex w-full cursor-pointer items-baseline gap-3 rounded-md text-left hover:bg-raised" aria-expanded={open} onClick={onToggle}>
        <span className="min-w-0 flex-1 break-words">
          {g.charity} <span className="text-xs text-faint">{shortDate(g.date, today)}</span>
        </span>
        <span className="num shrink-0">{money(g.amount_cents)}</span>
      </button>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-xs">
        <span className="text-muted">
          <span className={g.receipt_needed ? "text-alert" : ""}>{g.document_id ? "receipt kept" : g.receipt_needed ? "receipt needed" : "no receipt"}</span>
          {" · "}
          {g.match_status === "paid" && g.match_cents !== null ? `matched ${money(g.match_cents, { whole: g.match_cents % 100 === 0 })}` : step.label}
          {g.match_status === "requested" && g.match_requested_on ? ` ${shortDate(g.match_requested_on, today)}` : ""}
          {g.match_status === "to_request" && g.match_due_on ? ` by ${shortDate(g.match_due_on, today)}` : ""}
        </span>
        {step.next && (
          <button
            type="button"
            className={linkClass}
            aria-label={`${step.button}: ${g.charity}, ${shortDate(g.date, today)}`}
            disabled={edit.isPending}
            onClick={() => edit.mutate({ path: `/api/gifts/${g.id}/match`, method: "PATCH", body: { status: step.next }, message: step.done })}
          >
            {step.button}
          </button>
        )}
      </div>
      {edit.error && <p className="text-xs text-alert">{(edit.error as Error).message}</p>}
      {!g.transaction_id && g.possible_charges.length > 0 && (
        <Charges list={g.possible_charges} today={today} onPick={(c) => edit.mutate({ path: `/api/gifts/${g.id}`, method: "PATCH", body: { transaction_id: c.transaction_id }, message: "Charge linked" })} />
      )}
      {open && <GiftDetail key={`${g.match_cents}|${g.match_due_on}|${g.match_status}`} g={g} />}
    </li>
  );
}

function Charges({ list, today, onPick }: { list: GiftCharge[]; today: string; onPick: (c: GiftCharge) => void }) {
  return (
    <div className="mt-1 rounded-md bg-raised px-3 py-1.5 text-xs">
      <div className="text-muted">Which charge was it?</div>
      {list.map((c) => (
        <button key={c.transaction_id} type="button" className={`${linkClass} block text-left`} onClick={() => onPick(c)}>
          {c.description}, {shortDate(c.date, today)}
        </button>
      ))}
    </div>
  );
}

function GiftDetail({ g }: { g: Gift }) {
  const edit = useEdit({ inline: true });
  const [amount, setAmount] = useState(g.match_cents === null ? "" : (g.match_cents / 100).toFixed(2));
  const [due, setDue] = useState(g.match_due_on ?? "");
  const cents = amount.trim() ? parseDollars(amount) : null;
  const bad = amount.trim() !== "" && (cents === null || cents <= 0);
  const match = (body: Record<string, unknown>, message: string) => edit.mutate({ path: `/api/gifts/${g.id}/match`, method: "PATCH", body, message });
  const gift = (body: Record<string, unknown>, message: string) => edit.mutate({ path: `/api/gifts/${g.id}`, method: "PATCH", body, message });
  return (
    <div className="mt-1 rounded-md bg-raised px-3 py-2 text-xs">
      <p className="text-muted">
        {g.charge ?? "No charge linked"}. Given by {g.person_name === "Me" ? "you" : g.person_name}.{g.ein ? ` Tax id ${g.ein}.` : ""}
      </p>
      {g.note && <p className="text-muted">{g.note}</p>}
      {g.document_title && <p className="text-muted">Receipt: {g.document_title}.</p>}
      {g.receipt_needed && <p className="text-muted">Deducting a gift of $250 or more needs the charity's written acknowledgment (IRS Publication 526).</p>}
      {g.possible_receipts.map((r) => (
        <button key={r.id} type="button" className={`${linkClass} block text-left`} onClick={() => gift({ document_id: r.id }, "Receipt attached")}>
          Attach {r.title}
        </button>
      ))}
      <form
        className="flex flex-wrap items-end gap-2 pt-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!bad) match({ match_cents: cents, due_on: due || null }, "Match details saved");
        }}
      >
        <label className="grid gap-0.5 text-muted">
          Match amount
          <input className="field w-24 text-xs" inputMode="decimal" placeholder="$" value={amount} aria-invalid={bad} onChange={(e) => setAmount(e.target.value)} />
        </label>
        <label className="grid gap-0.5 text-muted">
          Last day to ask
          <input className="field w-32 text-xs" type="date" value={due} onChange={(e) => setDue(e.target.value)} />
        </label>
        <button type="submit" className="btn min-h-8 !py-1 text-xs" disabled={bad || edit.isPending}>
          Save
        </button>
      </form>
      {bad && <p className="pt-1 text-alert">Enter an amount like 50 or 50.00.</p>}
      <div className="flex flex-wrap gap-x-4 pt-2">
        {g.match_status !== "none" && (
          <button type="button" className={linkClass} onClick={() => match({ status: "none" }, "Set to no match")}>
            No match
          </button>
        )}
        {(g.match_status === "requested" || g.match_status === "to_request") && (
          <button type="button" className={linkClass} onClick={() => match({ status: "declined" }, "Match declined")}>
            Declined
          </button>
        )}
        {(g.match_status === "paid" || g.match_status === "declined") && (
          <button type="button" className={linkClass} onClick={() => match({ status: "requested" }, "Back to requested")}>
            Back to requested
          </button>
        )}
        <button type="button" className={linkClass} onClick={() => gift({ remove: true }, `Removed the gift to ${g.charity}`)}>
          Remove gift
        </button>
      </div>
      {edit.error && <p className="pt-1 text-alert">{(edit.error as Error).message}</p>}
    </div>
  );
}

function AddGift({ today, date: start }: { today: string; date: string }) {
  const edit = useEdit({ inline: true });
  const [open, setOpen] = useState(false);
  const [charity, setCharity] = useState("");
  const [amount, setAmount] = useState("");
  const [picked, setDate] = useState<string | null>(null);
  const date = picked ?? start;
  const cents = parseDollars(amount);
  const ok = charity.trim() !== "" && cents !== null && cents > 0 && date !== "" && date <= today;
  if (!open) {
    return (
      <button type="button" className={`${linkClass} mt-3`} onClick={() => setOpen(true)}>
        Add a gift
      </button>
    );
  }
  return (
    <form
      className="mt-3 grid gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ok) return;
        edit.mutate(
          { path: "/api/gifts", body: { charity: charity.trim(), amount_cents: cents, date }, message: `Added a gift to ${charity.trim()}` },
          {
            onSuccess: () => {
              setCharity("");
              setAmount("");
              setOpen(false);
            },
          },
        );
      }}
    >
      <input className="field w-full" placeholder="Charity" aria-label="Charity" value={charity} onChange={(e) => setCharity(e.target.value)} />
      <div className="flex flex-wrap gap-2">
        <input className="field w-24" inputMode="decimal" placeholder="$ given" aria-label="Amount given" value={amount} onChange={(e) => setAmount(e.target.value)} />
        <input className="field w-36" type="date" aria-label="Date given" value={date} max={today} onChange={(e) => setDate(e.target.value)} />
        <button type="submit" className="btn btn-primary" disabled={!ok || edit.isPending}>
          Add
        </button>
        <button type="button" className="btn" onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
      <p className="text-xs text-faint">Its charge is linked when it posts: the same amount, within 10 days.</p>
      {edit.error && <p className="text-xs text-alert">{(edit.error as Error).message}</p>}
    </form>
  );
}
