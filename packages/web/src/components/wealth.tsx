import { useState } from "react";
import { money, percent } from "../lib/format.ts";

/** "$1,234.56", "1234", "-50" → cents, or null when it isn't an amount. */
export function parseDollars(text: string): number | null {
  const clean = text.replace(/[$,\s]/g, "").replace(/^−/, "-");
  if (!/^-?\d+(\.\d{0,2})?$/.test(clean)) return null;
  const negative = clean.startsWith("-");
  const [whole, frac = ""] = clean.replace("-", "").split(".");
  const cents = Number(whole) * 100 + Number(frac.padEnd(2, "0"));
  return negative ? -cents : cents;
}

/** A balance as typed in an editor. A loan or card shows what's owed, without a sign; anything else keeps its minus. */
export function amountText(cents: number, debt = false): string {
  return ((debt ? Math.abs(cents) : cents) / 100).toFixed(2);
}

export const ASSET_CLASS_OPTIONS: [string, string][] = [
  ["us_stock", "US stocks"],
  ["intl_stock", "International stocks"],
  ["bond", "Bonds"],
  ["cash", "Cash"],
  ["real_estate", "Real estate"],
  ["other", "Other or mixed"],
];

export const TAX_TREATMENT_OPTIONS: [string, string][] = [
  ["taxable", "Taxable"],
  ["traditional", "Traditional (pre-tax)"],
  ["roth", "Roth"],
  ["hsa", "HSA"],
  ["fsa", "FSA"],
  ["espp", "ESPP"],
  ["rsu", "RSU"],
  ["none", "None"],
];

export interface ShareRow {
  key: string;
  label: string;
  value_cents: number;
  share: number;
}

/**
 * Part of a whole as ranked bars on one scale: the label, amount and share
 * are text, the bar is the size. One hue, so nothing depends on telling
 * colours apart.
 */
export function ShareBars({ rows }: { rows: ShareRow[] }) {
  const max = Math.max(0.001, ...rows.map((r) => r.share));
  return (
    <ul className="pt-1.5 pb-2">
      {rows.map((r) => (
        <li key={r.key} className="px-4 py-1.5" title={`${r.label}: ${money(r.value_cents)} (${(r.share * 100).toFixed(1)}%)`}>
          <div className="flex items-baseline justify-between gap-3 text-[13px]">
            <span className="min-w-0 truncate">{r.label}</span>
            <span className="num shrink-0">
              {money(r.value_cents, { whole: true })}
              <span className="ml-2 inline-block w-9 text-right text-xs text-muted">{percent(r.share)}</span>
            </span>
          </div>
          <div className="mt-1 h-1.5 rounded-full bg-line-soft">
            <div className="h-1.5 rounded-full bg-series-1" style={{ width: `${Math.max((r.share / max) * 100, 0.8)}%` }} />
          </div>
        </li>
      ))}
    </ul>
  );
}

/** How far a contribution has got toward its limit. The amounts are in the text beside it. */
/** Progress toward a limit. Past the limit the bar turns the alert color. */
export function Meter({ value, limit, tone = "series-1" }: { value: number; limit: number; tone?: "series-1" | "series-2" }) {
  const ratio = limit > 0 ? Math.min(value / limit, 1) : 0;
  const over = limit > 0 && value > limit;
  return (
    <div className="mt-1.5 h-1.5 rounded-full bg-line-soft" aria-hidden="true">
      <div
        className={`h-1.5 rounded-full ${over ? "bg-alert" : tone === "series-2" ? "bg-series-2" : "bg-series-1"}`}
        style={{ width: `${Math.max(ratio * 100, value > 0 ? 0.8 : 0)}%` }}
      />
    </div>
  );
}

/** A small inline amount editor: type, Enter to save, Escape to cancel. */
export function AmountForm({
  initial,
  debt,
  label,
  busy,
  withDate,
  today,
  onSave,
  onCancel,
}: {
  initial: number | null;
  debt?: boolean;
  label: string;
  busy: boolean;
  withDate?: boolean;
  today: string;
  onSave: (cents: number, asOf: string) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState(initial === null ? "" : amountText(initial, debt));
  const [asOf, setAsOf] = useState(today);
  const cents = parseDollars(text);
  return (
    <form
      className="flex flex-wrap items-center gap-2 text-[13px]"
      onSubmit={(e) => {
        e.preventDefault();
        if (cents !== null) onSave(cents, asOf);
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") onCancel();
      }}
    >
      <span className="relative">
        <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted">$</span>
        {/* biome-ignore lint/a11y/noAutofocus: the editor opens because the person asked to type an amount */}
        <input className="field num w-32 !pl-5" inputMode="decimal" aria-label={label} value={text} autoFocus onChange={(e) => setText(e.target.value)} aria-invalid={cents === null} />
      </span>
      {withDate && <input className="field num w-36" type="date" aria-label="As of" value={asOf} max={today} onChange={(e) => setAsOf(e.target.value)} />}
      <button type="submit" className="btn btn-primary" disabled={cents === null || busy}>
        Save
      </button>
      <button type="button" className="btn" onClick={onCancel}>
        Cancel
      </button>
    </form>
  );
}
