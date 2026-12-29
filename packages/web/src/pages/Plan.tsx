import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { api } from "../api.ts";
import { niceScale, Tooltip } from "../components/charts.tsx";
import { Card, Empty, ErrorNote, PageHeader } from "../components/Shell.tsx";
import { parseDollars } from "../components/wealth.tsx";
import { money, moneyCompact, percent } from "../lib/format.ts";
import { useDebounced, useEdit, useGet, useWidth } from "../lib/hooks.ts";
import { type Calc, CALCS, savedOrMore, toOverrides } from "../lib/house.ts";
import { type FormProfile, profileFrom, profileText, type ProfileText, type Savings as Balances } from "../lib/profile.ts";

/*
 * Taxes this year, retirement and a house. Every number comes from an engine
 * in core through /api/plan/run, the same call Claude's run_projection makes.
 * Inputs come from the data and the profile; anything typed into a card is a
 * what-if until it's saved as a scenario or into the profile.
 */

type Split = { toDateCents: number; restOfYearCents: number };
type Earner = {
  label: string;
  regularPay: Split;
  traditional401k?: Split;
  roth401k?: Split;
  hsaPayroll?: Split;
  federalWithholdingToDateCents: number;
  restOfYearRegularWithholdingCents?: number;
  [k: string]: unknown;
};
interface Profile extends FormProfile {
  savings_growth: number;
  tax: { earners: Earner[]; [k: string]: unknown } | null;
}
interface PlanData {
  today: string;
  profile: Profile;
  retirement: {
    input: {
      currentAge: number;
      retirementAge: number;
      endAge: number;
      balances: Balances;
      annualSavings: Balances;
      retirementSpendingCents: number;
      socialSecurity?: { annualBenefitCents: number; startAge: number };
      assetClasses: { name: string; weight: number }[];
    };
    missing: string[];
    sources: Record<string, string>;
    /** What the data alone says, for the figures the profile can replace. */
    from_data: { annualSavings: Balances | null; retirementSpendingCents: number | null };
  };
  tax: { input: { state?: string | null; [k: string]: unknown } | null; missing: string[]; sources: Record<string, string> };
  states_without_wage_tax: Record<string, { name: string; note?: string }>;
}
interface Run<R> {
  kind: string;
  inputs: Record<string, unknown>;
  result: R;
  missing: string[];
  sources: Record<string, string>;
  notice: string;
}
interface Band {
  age: number;
  p10Cents: number;
  p25Cents: number;
  p50Cents: number;
  p75Cents: number;
  p90Cents: number;
}
interface RetirementResult {
  deterministic: { balanceAtRetirementCents: number; endBalanceCents: number; depletedAtAge: number | null; assumptions: string[] };
  monteCarlo: { runs: number; successProbability: number; bands: Band[]; assumptions: string[] };
}
interface TaxResult {
  tax: { totalCents: number };
  withholding: { totalCents: number };
  balanceDueCents: number;
  effectiveRate: number;
  marginal: { ordinaryRate: number; capitalGainsRate: number };
  adjustments: { kind: string; paidCents: number; allowedCents: number; why: string | null }[];
  rsu: { incomeCents: number; taxCausedCents: number; withheldCents: number; gapCents: number } | null;
  room: { earners: { label: string; deferralLeftCents: number; totalLeftCents: number }[]; hsa: { leftCents: number; limitCents: number } | null };
  state: { taxCents: number; notes: string[] };
  assumptions: string[];
}
interface Scenario {
  id: string;
  kind: "tax" | "retirement" | "house";
  name: string;
  params: { projection: string; overrides: Record<string, unknown> };
  result: unknown;
  updated_at: string;
}

const FILING: Record<string, string> = { mfj: "married filing jointly", single: "single", hoh: "head of household", mfs: "married filing separately" };

const MISSING_LABELS: Record<string, string> = {
  birth_year: "Birth year",
  annual_savings: "Yearly savings by account type",
  retirement_spending_cents: "Spending in retirement (no complete month of spending on file)",
  state: "State",
  student_loan_interest: "Student loan interest paid this year",
  espp_prices: "Prices of the ESPP shares sold this year (they're on Form 3922)",
};

/** Run a projection; refetches when the profile changes, since every edit invalidates all queries. */
function useRun<R>(kind: string, overrides: Record<string, unknown> | null) {
  return useQuery({
    queryKey: ["run", kind, overrides],
    queryFn: () => api<Run<R>>("/api/plan/run", { kind, overrides }),
    enabled: overrides !== null,
    placeholderData: keepPreviousData,
  });
}

export function Plan() {
  const { data, error } = useGet<PlanData>("/api/plan");
  if (error) return <ErrorNote error={error} />;
  if (!data) return null;
  const missing = [...new Set([...data.retirement.missing, ...data.tax.missing.filter((m) => ["state", "student_loan_interest", "espp_prices"].includes(m))])];

  return (
    <>
      <PageHeader title="Plan" sub="This year's taxes, retirement and a house, worked out from your accounts and the profile on this page." />
      {missing.length > 0 && (
        <p className="mb-4 rounded-md border border-line bg-panel px-3 py-2 text-[13px]">
          <span className="font-medium">Still needed for a reliable estimate:</span> {missing.map((m) => MISSING_LABELS[m] ?? m).join(", ")}. Fill them in under Profile, or ask Claude to.
        </p>
      )}
      <div className="grid items-start gap-4 lg:grid-cols-[1.45fr_1fr]">
        <div className="grid content-start gap-4">
          <Retirement data={data} />
          <House />
        </div>
        <div className="grid content-start gap-4">
          <Tax data={data} />
          <Scenarios />
          <ProfileCard data={data} />
        </div>
      </div>
      <p className="mt-4 text-xs text-muted">
        Estimates from simplified models, not tax, legal or financial advice. Amounts in the retirement projection are in today's dollars. Each card's assumptions are listed under it.
      </p>
    </>
  );
}

// ─── Retirement ─────────────────────────────────────────────────────────────

function Retirement({ data }: { data: PlanData }) {
  const input = data.retirement.input;
  const [age, setAge] = useState<number | null>(null);
  const retireAge = age ?? input.retirementAge;
  const debounced = useDebounced(retireAge, 250);
  const overrides = debounced === input.retirementAge ? {} : { retirementAge: debounced };
  const run = useRun<RetirementResult>("retirement", overrides);
  const earliest = useRun<{ age: number | null; target: number }>("retirement_earliest", run.data ? {} : null);
  const edit = useEdit();
  const total = Object.values(input.balances).reduce((n, v) => n + v, 0);

  if (total === 0 && input.retirementSpendingCents === 0)
    return (
      <Card title="Retirement">
        <Empty>No retirement or investment balances yet. Connect an account on Accounts first.</Empty>
      </Card>
    );
  const r = run.data?.result;
  const success = r?.monteCarlo.successProbability;
  const atRetire = r?.monteCarlo.bands.find((b) => b.age === retireAge);

  return (
    <Card
      title="Retirement"
      action={
        r && (
          <button
            type="button"
            className="underline decoration-dotted underline-offset-2 hover:text-ink"
            onClick={() => edit.mutate({ path: "/api/scenarios", body: { name: `Retire at ${debounced}`, kind: "retirement", overrides }, message: `Saved "Retire at ${debounced}"` })}
          >
            Save as scenario
          </button>
        )
      }
    >
      {run.error && (
        <div className="px-4 pt-2">
          <ErrorNote error={run.error} />
        </div>
      )}
      <div className="flex flex-wrap items-end gap-x-8 gap-y-3 px-4 pt-3">
        <div>
          <div className="num font-serif text-[34px] leading-none">{success === undefined ? "–" : percent(success)}</div>
          <div className="mt-1 text-xs text-muted">
            chance the money lasts to {input.endAge}
            {r && `, in ${r.monteCarlo.runs.toLocaleString()} simulated markets`}
          </div>
        </div>
        <Stat label={`Likely at ${retireAge}`} value={atRetire ? money(atRetire.p50Cents, { whole: true }) : "–"} />
        <Stat label="Spending a year" value={money(input.retirementSpendingCents, { whole: true })} />
        <Stat
          label={`Earliest at ${earliest.data ? percent(earliest.data.result.target) : "90%"}`}
          value={earliest.data ? (earliest.data.result.age === null ? "Not by 75" : `Age ${earliest.data.result.age}`) : earliest.isFetching ? "Working…" : "–"}
        />
      </div>
      <label className="flex items-center gap-3 px-4 pt-3 text-[13px]">
        <span className="shrink-0 text-muted">Retire at</span>
        <input
          type="range"
          min={Math.max(input.currentAge, 30)}
          max={Math.min(75, input.endAge - 1)}
          value={retireAge}
          onChange={(e) => setAge(Number(e.target.value))}
          className="flex-1 accent-[var(--series-1)]"
          aria-label="Retirement age"
        />
        <span className="num w-8 text-right font-medium">{retireAge}</span>
      </label>
      {r && r.deterministic.depletedAtAge !== null && (
        <p className="px-4 pt-1 text-xs text-muted">At average returns every year, the money runs out at {r.deterministic.depletedAtAge}.</p>
      )}
      <div className="px-2 pt-2 pb-1">{r ? <FanChart bands={r.monteCarlo.bands} marker={debounced} /> : <div className="h-[220px]" />}</div>
      <p className="px-4 pb-1 text-xs text-muted">
        <span className="inline-block h-2 w-3 rounded-sm bg-series-1 align-middle" /> Middle outcome. Shaded: half the simulated markets land in the dark band, eight in ten in the light one.
      </p>
      <p className="px-4 pt-1 pb-1 text-xs text-muted">
        What changes this most is what your investments earn and how much you spend. One point a year less from stocks and bonds usually means working about three years longer.
      </p>
      <Assumptions sources={run.data?.sources ?? data.retirement.sources} items={r ? [...r.monteCarlo.assumptions] : []} />
    </Card>
  );
}

function Stat({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div>
      <div className="num text-[17px] font-medium leading-tight">{value}</div>
      <div className="text-xs text-muted">{label}</div>
    </div>
  );
}

/** The spread of simulated balances by age: p10–p90 and p25–p75 washes under the median line. */
function FanChart({ bands, marker, height = 220 }: { bands: Band[]; marker: number; height?: number }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const pad = { top: 10, right: 12, bottom: 22, left: 50 };
  // Scale to twice the middle outcome: good markets compound to many times it
  // and would flatten everything else. The bands are clipped at the top; the
  // tooltip still gives their figures.
  const ticks = niceScale(0, Math.max(1, ...bands.map((b) => b.p50Cents * 2)), 4);
  const yMax = ticks[ticks.length - 1]!;
  const innerW = Math.max(width - pad.left - pad.right, 1);
  const innerH = height - pad.top - pad.bottom;
  const a0 = bands[0]?.age ?? 0;
  const span = (bands[bands.length - 1]?.age ?? 1) - a0 || 1;
  const x = (age: number) => pad.left + ((age - a0) / span) * innerW;
  const y = (v: number) => pad.top + innerH - (Math.max(0, Math.min(v, yMax * 1.05)) / yMax) * innerH;
  const area = (lo: keyof Band, hi: keyof Band) =>
    `${bands.map((b, i) => `${i ? "L" : "M"}${x(b.age).toFixed(1)},${y(b[hi]).toFixed(1)}`).join("")}${[...bands]
      .reverse()
      .map((b) => `L${x(b.age).toFixed(1)},${y(b[lo]).toFixed(1)}`)
      .join("")}Z`;
  const median = bands.map((b, i) => `${i ? "L" : "M"}${x(b.age).toFixed(1)},${y(b.p50Cents).toFixed(1)}`).join("");
  const ageTicks = bands.filter((b) => b.age % 10 === 0).map((b) => b.age);
  const shown = hover === null ? null : bands[hover];

  return (
    <div ref={ref} className="relative" style={{ height }}>
      {width > 0 && bands.length > 1 && (
        <>
          <svg
            width={width}
            height={height}
            role="img"
            aria-label={`Projected balance from age ${a0} to ${a0 + span}`}
            className="touch-pan-y"
            onPointerMove={(e) => {
              const px = e.clientX - e.currentTarget.getBoundingClientRect().left;
              const age = Math.round(a0 + ((px - pad.left) / innerW) * span);
              setHover(Math.min(bands.length - 1, Math.max(0, age - a0)));
            }}
            onPointerLeave={() => setHover(null)}
          >
            {ticks.map((t) => (
              <g key={t}>
                <line x1={pad.left} x2={width - pad.right} y1={y(t)} y2={y(t)} stroke="var(--line-soft)" />
                <text x={pad.left - 8} y={y(t) + 3.5} textAnchor="end" fontSize="10.5" fill="var(--faint)" className="num">
                  {moneyCompact(t)}
                </text>
              </g>
            ))}
            {ageTicks.map((a) => (
              <text key={a} x={x(a)} y={height - 6} textAnchor="middle" fontSize="10.5" fill="var(--faint)">
                {a}
              </text>
            ))}
            <clipPath id="fan-plot">
              <rect x={pad.left} y={pad.top} width={innerW} height={innerH} />
            </clipPath>
            <g clipPath="url(#fan-plot)">
              <path d={area("p10Cents", "p90Cents")} fill="var(--series-1)" opacity="0.12" />
              <path d={area("p25Cents", "p75Cents")} fill="var(--series-1)" opacity="0.2" />
            </g>
            <line x1={x(marker)} x2={x(marker)} y1={pad.top} y2={pad.top + innerH} stroke="var(--faint)" strokeDasharray="3 3" />
            <text x={x(marker) + 4} y={pad.top + 10} fontSize="10.5" fill="var(--muted)">
              retire
            </text>
            <path d={median} fill="none" stroke="var(--series-1)" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
            {shown && (
              <>
                <line x1={x(shown.age)} x2={x(shown.age)} y1={pad.top} y2={pad.top + innerH} stroke="var(--faint)" />
                <circle cx={x(shown.age)} cy={y(shown.p50Cents)} r="4.5" fill="var(--series-1)" stroke="var(--panel)" strokeWidth="2" />
              </>
            )}
          </svg>
          {shown && (
            <Tooltip x={x(shown.age)} width={width}>
              <div className="text-muted">Age {shown.age}</div>
              <div className="num">High (9 in 10 below): {money(shown.p90Cents, { whole: true })}</div>
              <div className="num font-medium">Middle: {money(shown.p50Cents, { whole: true })}</div>
              <div className="num">Low (9 in 10 above): {money(shown.p10Cents, { whole: true })}</div>
            </Tooltip>
          )}
        </>
      )}
    </div>
  );
}

function Assumptions({ sources, items }: { sources: Record<string, string>; items: string[] }) {
  // Each source is named, so "Entered in the profile." says which input it was; repeated sentences show once.
  const name = (key: string) => {
    const words = key.replace(/Cents$/, "").replace(/([A-Z])/g, " $1").toLowerCase().trim();
    return (words.charAt(0).toUpperCase() + words.slice(1)).replace(/\b(rsu|espp|hsa|ira)\b/gi, (w) => w.toUpperCase());
  };
  const entries = Object.entries(sources).map(([k, v]) => `${name(k)}: ${v.charAt(0).toLowerCase()}${v.slice(1)}`);
  const all = [...new Set([...entries, ...items])];
  if (all.length === 0) return null;
  return (
    <details className="group px-4 pt-1 pb-3 text-xs text-muted">
      <summary className="cursor-pointer select-none hover:text-ink">Where the numbers come from</summary>
      <ul className="mt-1.5 list-disc space-y-1 pl-4">
        {all.map((s) => (
          <li key={s}>{s}</li>
        ))}
      </ul>
    </details>
  );
}

// ─── Tax ────────────────────────────────────────────────────────────────────

function Tax({ data }: { data: PlanData }) {
  const ready = data.tax.input !== null;
  const [editing, setEditing] = useState(false);
  const run = useRun<TaxResult>("tax", ready ? {} : null);
  const [bonus, setBonus] = useState("");
  const bonusCents = useDebounced(parseDollars(bonus), 300);
  const whatif = useRun<{ change: { federalTaxCents: number; balanceDueCents: number } }>("tax_whatif", ready && bonusCents ? { whatif: { type: "bonus", amountCents: bonusCents } } : null);
  const year = data.today.slice(0, 4);
  const t = run.data?.result;

  return (
    <Card
      title={`Federal tax, ${year}`}
      action={
        ready && (
          <button type="button" className="underline decoration-dotted underline-offset-2 hover:text-ink" onClick={() => setEditing(!editing)}>
            {editing ? "Close" : "Edit pay"}
          </button>
        )
      }
    >
      {!ready || editing ? (
        <>
          {!ready && <p className="px-4 pt-2 text-[13px] text-muted">Enter this year's pay from your latest pay stub (or ask Claude to read it). Everything else comes from your accounts.</p>}
          <EarnerForm profile={data.profile} onDone={() => setEditing(false)} />
        </>
      ) : run.error ? (
        <div className="p-4">
          <ErrorNote error={run.error} />
        </div>
      ) : t ? (
        <>
          <div className="flex flex-wrap items-end gap-x-8 gap-y-3 px-4 pt-3">
            <div>
              <div className="num font-serif text-[30px] leading-none">{money(Math.abs(t.balanceDueCents), { whole: true })}</div>
              <div className="mt-1 text-xs text-muted">{t.balanceDueCents >= 0 ? "likely owed at filing" : "likely refund"}</div>
            </div>
            <Stat label="Total federal tax" value={money(t.tax.totalCents, { whole: true })} />
            <Stat label="Withheld by year end" value={money(t.withholding.totalCents, { whole: true })} />
          </div>
          <ul className="mt-3 border-t border-line-soft px-4 py-2 text-[13px]">
            <Row label="Effective rate" value={`${(t.effectiveRate * 100).toFixed(1)}%`} />
            <Row label="Top bracket" value={`${Math.round(t.marginal.ordinaryRate * 100)}%`} />
            {t.adjustments.map((a) => (
              <Row key={a.kind} label="Student loan interest deducted" value={money(a.allowedCents, { whole: true })} note={a.why ? `of ${money(a.paidCents, { whole: true })} paid. ${a.why}` : undefined} />
            ))}
            {t.rsu && t.rsu.gapCents > 0 && <Row label="RSU withholding short by" value={money(t.rsu.gapCents, { whole: true })} note={`tax on RSUs ${money(t.rsu.taxCausedCents, { whole: true })}, withheld ${money(t.rsu.withheldCents, { whole: true })}`} />}
            {t.room.earners.map((e) => (
              <Row key={e.label} label={`401(k) room left, ${e.label}`} value={money(e.deferralLeftCents, { whole: true })} />
            ))}
            {t.room.hsa && <Row label="HSA room left" value={money(t.room.hsa.leftCents, { whole: true })} />}
            {t.state.notes.length > 0 && <Row label="State" value={t.state.taxCents ? money(t.state.taxCents, { whole: true }) : "$0"} note={t.state.notes.join(" ")} />}
          </ul>
          <label className="flex items-center gap-2 border-t border-line-soft px-4 py-2.5 text-[13px]">
            <span className="text-muted">What if a bonus of</span>
            <input className="field num w-28" inputMode="decimal" placeholder="$10,000" value={bonus} onChange={(e) => setBonus(e.target.value)} aria-label="Bonus amount" />
            {whatif.data && bonusCents ? (
              <span className="text-xs">
                adds {money(whatif.data.result.change.federalTaxCents, { whole: true })} tax, {money(whatif.data.result.change.balanceDueCents, { whole: true, plus: true })} at filing
              </span>
            ) : null}
          </label>
          <Assumptions sources={run.data?.sources ?? {}} items={t.assumptions} />
        </>
      ) : (
        <div className="h-40" />
      )}
    </Card>
  );
}

function Row({ label, value, note }: { label: string; value: ReactNode; note?: string }) {
  return (
    <li className="py-1">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-muted">{label}</span>
        <span className="num shrink-0">{value}</span>
      </div>
      {note && <div className="text-xs text-faint">{note}</div>}
    </li>
  );
}

const EARNER_FIELDS: [keyof Earner, string][] = [
  ["regularPay", "Regular pay"],
  ["traditional401k", "Pre-tax 401(k)"],
  ["roth401k", "Roth 401(k)"],
  ["hsaPayroll", "HSA from pay"],
];

const dollars = (cents: number | undefined | null) => (cents ? String(cents / 100) : "");
/** A derived amount shown as a placeholder: "$57,937". */
const hint = (cents: number | undefined | null) => (cents ? money(cents, { whole: true }) : undefined);

function EarnerForm({ profile, onDone }: { profile: Profile; onDone: () => void }) {
  const start = profile.tax?.earners.length ? profile.tax.earners : [{ label: "Me", regularPay: { toDateCents: 0, restOfYearCents: 0 }, federalWithholdingToDateCents: 0 }];
  const [rows, setRows] = useState<Record<string, string>[]>(() =>
    start.map((e) => ({
      label: e.label,
      ...Object.fromEntries(EARNER_FIELDS.flatMap(([k]) => [[`${k}.to`, dollars((e[k] as Split | undefined)?.toDateCents)], [`${k}.rest`, dollars((e[k] as Split | undefined)?.restOfYearCents)]])),
      withheld: dollars(e.federalWithholdingToDateCents),
      withheldRest: dollars(e.restOfYearRegularWithholdingCents),
    })),
  );
  const edit = useEdit({ inline: true });
  const parsed = rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, k === "label" ? v : v.trim() === "" ? 0 : parseDollars(v)])));
  const invalid = parsed.some((r) => Object.values(r).some((v) => v === null)) || rows.some((r) => !r.label?.trim());

  const save = () => {
    const earners = parsed.map((p, i) => {
      const before = start[i] ?? {};
      const e: Record<string, unknown> = { ...before, label: String(p.label).trim(), federalWithholdingToDateCents: p.withheld };
      for (const [k] of EARNER_FIELDS) {
        const to = p[`${k}.to`] as number;
        const rest = p[`${k}.rest`] as number;
        if (to || rest || k === "regularPay") e[k] = { toDateCents: to, restOfYearCents: rest };
        else delete e[k];
      }
      if (p.withheldRest) e.restOfYearRegularWithholdingCents = p.withheldRest;
      else delete e.restOfYearRegularWithholdingCents;
      return e;
    });
    edit.mutate({ path: "/api/plan/profile", method: "PATCH", body: { tax: { ...(profile.tax ?? {}), earners } }, message: "Pay saved" }, { onSuccess: onDone });
  };

  return (
    <div className="px-4 pt-2 pb-3 text-[13px]">
      {rows.map((r, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: earners are edited in place by position
        <fieldset key={i} className="mt-2 border-t border-line-soft pt-2 first:border-0">
          <div className="flex items-center gap-2">
            <input className="field w-36" aria-label="Earner name" value={r.label} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} />
            {rows.length > 1 && (
              <button type="button" className="text-xs text-muted hover:text-ink" onClick={() => setRows(rows.filter((_, j) => j !== i))}>
                Remove
              </button>
            )}
          </div>
          <div className="mt-2 grid grid-cols-[1fr_auto_auto] items-center gap-x-2 gap-y-1.5">
            <span />
            <span className="w-24 text-xs text-muted">So far</span>
            <span className="w-24 text-xs text-muted">Rest of year</span>
            {EARNER_FIELDS.map(([k, label]) => (
              <FieldPair key={k} label={label} a={r[`${k}.to`] ?? ""} b={r[`${k}.rest`] ?? ""} set={(a, b) => setRows(rows.map((x, j) => (j === i ? { ...x, [`${k}.to`]: a, [`${k}.rest`]: b } : x)))} />
            ))}
            <FieldPair label="Federal tax withheld" a={r.withheld ?? ""} b={r.withheldRest ?? ""} set={(a, b) => setRows(rows.map((x, j) => (j === i ? { ...x, withheld: a, withheldRest: b } : x)))} />
          </div>
        </fieldset>
      ))}
      <p className="mt-2 text-xs text-faint">Rest of year: what the remaining paychecks will add. Leave withholding's rest blank to assume the same share of pay as so far. RSU vests still to come are added from your grants.</p>
      {edit.error && <ErrorNote error={edit.error} />}
      <div className="mt-3 flex gap-2">
        <button type="button" className="btn btn-primary" disabled={invalid || edit.isPending} onClick={save}>
          Save pay
        </button>
        {rows.length < 2 && (
          <button type="button" className="btn" onClick={() => setRows([...rows, { label: "Partner" }])}>
            Add an earner
          </button>
        )}
      </div>
    </div>
  );
}

function FieldPair({ label, a, b, set }: { label: string; a: string; b: string; set: (a: string, b: string) => void }) {
  return (
    <>
      <span className="text-muted">{label}</span>
      <input className="field num w-24" inputMode="decimal" aria-label={`${label} so far`} value={a} onChange={(e) => set(e.target.value, b)} aria-invalid={a.trim() !== "" && parseDollars(a) === null} />
      <input className="field num w-24" inputMode="decimal" aria-label={`${label}, rest of year`} value={b} onChange={(e) => set(a, e.target.value)} aria-invalid={b.trim() !== "" && parseDollars(b) === null} />
    </>
  );
}

// ─── House ──────────────────────────────────────────────────────────────────

function House() {
  const [tab, setTab] = useState(0);
  const calc = CALCS[tab]!;
  const [values, setValues] = useState<Record<string, Record<string, string>>>({});
  const current = { ...Object.fromEntries(calc.fields.map(([k, , , v]) => [k, v])), ...values[calc.kind] };
  // The tab and its inputs settle together, so a tab switch never sends one calculator's inputs to another.
  const settled = JSON.parse(useDebounced(JSON.stringify({ kind: calc.kind, overrides: toOverrides(calc, current).overrides }), 250)) as {
    kind: string;
    overrides: Record<string, unknown> | null;
  };
  const overrides = settled.kind === calc.kind ? settled.overrides : null;
  const typed = toOverrides(calc, current);
  const run = useRun<Record<string, unknown>>(settled.kind, overrides);
  const edit = useEdit();
  const fresh = run.data?.kind === calc.kind ? run.data : undefined;

  return (
    <Card
      title="A house"
      action={
        fresh && (
          <button
            type="button"
            className="underline decoration-dotted underline-offset-2 hover:text-ink"
            onClick={() => edit.mutate({ path: "/api/scenarios", body: { name: houseName(calc, fresh.inputs), kind: calc.kind, overrides: fresh.inputs }, message: "Scenario saved" })}
          >
            Save as scenario
          </button>
        )
      }
    >
      <div className="flex flex-wrap gap-1 px-4 pt-2.5" role="tablist">
        {CALCS.map((c, i) => (
          <button
            key={c.kind}
            type="button"
            role="tab"
            aria-selected={i === tab}
            onClick={() => setTab(i)}
            className={`rounded-md px-2.5 py-1 text-[12.5px] ${i === tab ? "bg-line-soft font-medium text-ink" : "text-muted hover:text-ink"}`}
          >
            {c.label}
          </button>
        ))}
      </div>
      <div className="grid gap-4 px-4 pt-3 pb-2 md:grid-cols-[minmax(0,15rem)_1fr]">
        <div className="grid content-start gap-1.5 text-[13px]">
          {calc.fields.map(([key, label]) => (
            <label key={key} className="flex items-center justify-between gap-2">
              <span className="text-muted">{label}</span>
              <input
                className="field num w-24"
                inputMode="decimal"
                value={current[key] ?? ""}
                placeholder={key === "grossMonthlyIncomeCents" ? "from pay" : undefined}
                aria-invalid={typed.overrides === null && typed.field === key}
                onChange={(e) => setValues({ ...values, [calc.kind]: { ...current, [key]: e.target.value } })}
              />
            </label>
          ))}
        </div>
        <div className="min-w-0">
          {typed.overrides === null ? (
            <p role="status" className="text-[13px] text-muted">{typed.problem}</p>
          ) : run.error ? (
            <ErrorNote error={run.error} />
          ) : fresh ? (
            <HouseResult kind={calc.kind} run={fresh} />
          ) : null}
        </div>
      </div>
      {fresh && <Assumptions sources={fresh.sources} items={(fresh.result.assumptions as string[]) ?? []} />}
    </Card>
  );
}

function houseName(calc: Calc, inputs: Record<string, unknown>): string {
  const m = (k: string) => money(inputs[k] as number, { whole: true });
  if (calc.kind === "house_cost") return `${m("priceCents")} home`;
  if (calc.kind === "house_affordability") return `Afford with ${m("downPaymentCents")} down`;
  if (calc.kind === "rent_vs_buy") return `${m("priceCents")} vs ${m("rentMonthlyCents")} rent`;
  if (calc.kind === "payoff_vs_invest") return `${m("extraMonthlyCents")} extra on the mortgage`;
  return `Refinance to ${((inputs.newRate as number) * 100).toFixed(2)}%`;
}

function HouseResult({ kind, run }: { kind: string; run: Run<Record<string, unknown>> }) {
  const r = run.result as any;
  const m = (c: number) => money(c, { whole: true });
  if (kind === "house_cost" || kind === "house_affordability") {
    const cost = kind === "house_cost" ? r : r.at;
    if (!cost)
      return (
        <>
          <div className="font-serif text-[30px] leading-none">Nothing fits</div>
          <div className="mt-1 text-xs text-muted">
            {!run.inputs.grossMonthlyIncomeCents
              ? "There's no income to go by."
              : `${
                  r.maxHousingCents > 0
                    ? `Taxes, insurance${run.inputs.hoaMonthlyCents ? " and HOA" : ""} alone cost more than the ${m(r.maxHousingCents)} a month left for housing`
                    : "Other debts leave no room for housing"
                }, with ${r.limitedBy === "front_end" ? "housing at 28%" : "all debts at 36%"} of income at most.`}
          </div>
        </>
      );
    return (
      <>
        <div className="flex flex-wrap items-end gap-x-8 gap-y-2">
          {kind === "house_affordability" && (
            <div>
              <div className="num font-serif text-[30px] leading-none">{m(r.maxPriceCents)}</div>
              <div className="mt-1 text-xs text-muted">most you could pay, {r.limitedBy === "front_end" ? "held by housing at 28% of income" : "held by all debts at 36% of income"}</div>
            </div>
          )}
          <div>
            <div className={`num leading-none ${kind === "house_cost" ? "font-serif text-[30px]" : "text-[17px] font-medium"}`}>{m(cost.monthly.totalCents)}</div>
            <div className="mt-1 text-xs text-muted">a month</div>
          </div>
        </div>
        <ul className="mt-3 text-[13px]">
          <Row label="Principal and interest" value={m(cost.monthly.principalAndInterestCents)} />
          <Row label="Property tax" value={m(cost.monthly.propertyTaxCents)} />
          <Row label="Insurance" value={m(cost.monthly.insuranceCents)} />
          {cost.monthly.hoaCents > 0 && <Row label="HOA" value={m(cost.monthly.hoaCents)} />}
          {cost.monthly.pmiCents > 0 && <Row label="Mortgage insurance" value={m(cost.monthly.pmiCents)} note={`for about ${Math.ceil(cost.pmiMonths / 12)} years, until 20% equity`} />}
          <Row label="Cash to close" value={m(cost.cashToCloseCents)} note="down payment plus closing costs" />
          <Row label="Interest over the loan" value={m(cost.totalInterestCents)} />
        </ul>
      </>
    );
  }
  if (kind === "rent_vs_buy") {
    const last = r.years[r.years.length - 1];
    return (
      <>
        <div className="num font-serif text-[30px] leading-none">{r.breakEvenYear === null ? "Renting" : `Year ${r.breakEvenYear}`}</div>
        <div className="mt-1 text-xs text-muted">
          {r.breakEvenYear === null ? "comes out ahead for the whole stay" : "when buying pulls ahead"}. After {last.year} years, buying leaves you {m(Math.abs(r.differenceCents))} {r.differenceCents >= 0 ? "ahead" : "behind"}.
        </div>
        <ul className="mt-3 text-[13px]">
          <Row label={`Owner's net worth, year ${last.year}`} value={m(last.buyerNetCents)} note="home equity after selling costs, plus anything invested" />
          <Row label={`Renter's net worth, year ${last.year}`} value={m(last.renterNetCents)} note="the down payment and the monthly difference, invested" />
        </ul>
      </>
    );
  }
  if (kind === "payoff_vs_invest") {
    return (
      <>
        <div className="num font-serif text-[30px] leading-none">{r.differenceCents >= 0 ? "Investing" : "Paying off"}</div>
        <div className="mt-1 text-xs text-muted">comes out {m(Math.abs(r.differenceCents))} ahead by the original payoff date</div>
        <ul className="mt-3 text-[13px]">
          <Row label="Paid off sooner by" value={`${Math.floor(r.monthsSaved / 12)} yr ${r.monthsSaved % 12} mo`} />
          <Row label="Interest saved" value={m(r.interestSavedCents)} />
          <Row label="Pay off, then invest the payment" value={m(r.payFirstInvestedCents)} />
          <Row label="Invest the extra instead" value={m(r.investInsteadCents)} />
        </ul>
      </>
    );
  }
  return (
    <>
      <div className="num font-serif text-[30px] leading-none">{m(Math.abs(r.monthlySavingsCents))}</div>
      <div className="mt-1 text-xs text-muted">{r.monthlySavingsCents >= 0 ? "less a month" : "more a month"}</div>
      <ul className="mt-3 text-[13px]">
        <Row label="Payment now" value={m(r.currentPaymentCents)} />
        <Row label="New payment" value={m(r.newPaymentCents)} />
        <Row label="Closing costs paid back in" value={r.breakEvenMonths === null ? "never" : `${r.breakEvenMonths} months`} />
        <Row label={r.lifetimeSavingsCents >= 0 ? "Saved over the new loan" : "Costs more over the new loan"} value={m(Math.abs(r.lifetimeSavingsCents))} note="payments plus closing costs, not adjusted for inflation" />
      </ul>
    </>
  );
}

// ─── Scenarios ──────────────────────────────────────────────────────────────

function headline(s: Scenario): string {
  const r = s.result as any;
  if (!r) return "";
  const m = (c: number) => money(c, { whole: true });
  switch (s.params.projection) {
    case "retirement":
      return `${percent(r.monteCarlo.successProbability)} chance`;
    case "retirement_earliest":
      return r.age === null ? "not by 75" : `age ${r.age}`;
    case "tax":
      return r.balanceDueCents >= 0 ? `${m(r.balanceDueCents)} owed` : `${m(-r.balanceDueCents)} refund`;
    case "tax_whatif":
      return `${m(r.change.federalTaxCents)} more tax`;
    case "house_cost":
      return `${m(r.monthly.totalCents)}/mo`;
    case "house_affordability":
      return r.maxPriceCents === null ? "nothing fits" : `up to ${m(r.maxPriceCents)}`;
    case "rent_vs_buy":
      return r.breakEvenYear === null ? "renting wins" : `buying wins in year ${r.breakEvenYear}`;
    case "payoff_vs_invest":
      return `${r.differenceCents >= 0 ? "investing" : "paying off"} +${m(Math.abs(r.differenceCents))}`;
    case "refinance":
      return savedOrMore(r.monthlySavingsCents);
    default:
      return "";
  }
}

function Scenarios() {
  const { data } = useGet<{ scenarios: Scenario[] }>("/api/scenarios");
  const edit = useEdit();
  const list = data?.scenarios ?? [];
  return (
    <Card title="Saved scenarios">
      {list.length === 0 ? (
        <p className="px-4 pt-2 pb-3.5 text-[13px] text-muted">Save a what-if from any card to compare it here later. Claude can save them too.</p>
      ) : (
        <ul className="pt-1 pb-1.5 text-[13px]">
          {list.map((s) => (
            <li key={s.id} className="group flex items-baseline gap-3 border-b border-line-soft px-4 py-1.5 last:border-0">
              <span className="min-w-0 flex-1 break-words">
                {s.name}
                <span className="ml-1.5 whitespace-nowrap text-xs text-faint">{s.kind.replace(/_/g, " ")}</span>
              </span>
              <span className="num shrink-0">{headline(s)}</span>
              <button
                type="button"
                className="shrink-0 text-xs text-faint hover:text-alert focus:opacity-100 md:opacity-0 md:group-hover:opacity-100"
                aria-label={`Delete ${s.name}`}
                onClick={() => edit.mutate({ path: `/api/scenarios/${s.id}`, method: "DELETE", message: `Deleted "${s.name}"` })}
              >
                Delete
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className="px-4 pb-3 text-xs text-faint">Each keeps the result from when it was saved; save again to rerun on today's numbers.</p>
    </Card>
  );
}

// ─── Profile ────────────────────────────────────────────────────────────────

function ProfileCard({ data }: { data: PlanData }) {
  const p = data.profile;
  const incomplete = data.retirement.missing.length > 0;
  const taxYear = Number(data.today.slice(0, 4));
  // Only what was typed is kept here; the rest follows the profile, so an undo or a change from elsewhere shows.
  const [typed, setTyped] = useState<Partial<ProfileText>>({});
  const f: ProfileText = { ...profileText(p, taxYear), ...typed };
  const edit = useEdit({ inline: true });
  const set = (k: keyof ProfileText) => (e: { target: { value: string } }) => setTyped({ ...typed, [k]: e.target.value });
  // What the data fills in when a field is left blank.
  const derived = data.retirement.input;
  const stubs = data.retirement.from_data.annualSavings;
  const recent = data.retirement.from_data.retirementSpendingCents;
  const fromData: Partial<Record<keyof ProfileText, string>> = {
    birth_year: p.birth_year || data.retirement.missing.includes("birth_year") ? undefined : String(taxYear - derived.currentAge),
    state: p.state ? undefined : (data.tax.input?.state ?? undefined),
    ss_benefit: p.social_security || !derived.socialSecurity ? undefined : hint(derived.socialSecurity.annualBenefitCents),
    traditional: hint(stubs?.traditionalCents),
    roth: hint(stubs?.rothCents),
    hsa: hint(stubs?.hsaCents),
    taxable: hint(stubs?.taxableCents),
  };

  const { problems, body } = profileFrom(f, p, taxYear);
  const ready = Object.keys(problems).length === 0;
  const save = () => {
    const sent = typed;
    edit.mutate(
      { path: "/api/plan/profile", method: "PATCH", body, message: "Profile saved" },
      // The profile has them by now. What was typed while it saved stays.
      { onSuccess: () => setTyped((now) => Object.fromEntries(Object.entries(now).filter(([k, v]) => sent[k as keyof ProfileText] !== v))) },
    );
  };
  const stateNote = f.state.trim().length === 2 ? data.states_without_wage_tax[f.state.trim().toUpperCase()] : undefined;

  const field = (k: keyof ProfileText, label: string, w = "w-24", hint?: string) => (
    <div>
      <label className="flex items-center justify-between gap-2">
        <span className="text-muted">{label}</span>
        <input
          className={`field num ${w}`}
          value={String(f[k])}
          onChange={set(k)}
          placeholder={fromData[k] ?? hint}
          aria-invalid={problems[k] !== undefined}
          aria-describedby={problems[k] ? `profile-${k}` : undefined}
        />
      </label>
      {problems[k] && (
        <p id={`profile-${k}`} role="status" className="mt-0.5 text-right text-xs text-alert">
          {problems[k]}
        </p>
      )}
    </div>
  );

  return (
    <Card title="Profile">
      <details open={incomplete} className="group">
        <summary className="cursor-pointer select-none px-4 pt-2 pb-3 text-[13px] text-muted hover:text-ink">
          {incomplete ? "A few facts the projections need" : `Born ${p.birth_year}, retiring at ${p.retirement_age}, ${FILING[p.filing_status] ?? p.filing_status}${p.state ? `, ${p.state}` : ""}. Change…`}
        </summary>
        <div className="grid gap-1.5 px-4 pb-3 text-[13px]">
          {field("birth_year", "Birth year", "w-20", "1990")}
          <label className="flex items-center justify-between gap-2">
            <span className="text-muted">Filing status</span>
            <select className="field" value={f.filing_status} onChange={set("filing_status")}>
              <option value="mfj">Married, jointly</option>
              <option value="single">Single</option>
              <option value="hoh">Head of household</option>
              <option value="mfs">Married, separately</option>
            </select>
          </label>
          {field("state", "State (two letters)", "w-14")}
          {f.state.trim().length === 2 && (
            <p className="text-xs text-faint">{stateNote ? `No state income tax on wages.${stateNote.note ? ` ${stateNote.note}` : ""}` : "This state's income tax isn't modeled yet; the estimate leaves it out and says so."}</p>
          )}
          {field("retirement_age", "Retire at", "w-14")}
          {field("end_age", "Plan to age", "w-14")}
          {field("spending", "Spending a year in retirement", "w-24", "recent")}
          <p className="text-xs text-faint">{recent === null ? "Blank uses your recent spending, once there's a complete month of it on file." : `Blank uses your recent spending, ${money(recent, { whole: true })} a year.`}</p>
          {field("ss_benefit", "Social Security a year", "w-24", "none")}
          {field("ss_age", "Starting at", "w-14")}
          <label className="flex items-center justify-between gap-2">
            <span className="text-muted">Only what the trust fund can pay after 2034 (about 83%)</span>
            <input type="checkbox" checked={f.ss_cut} onChange={(e) => setTyped({ ...typed, ss_cut: e.target.checked })} />
          </label>
          {field("student_loan", `Student loan interest paid in ${taxYear}`, "w-24", "none")}
          <p className="text-xs text-faint">Only for a loan taken out for your own, your spouse's or a dependent's education, and not one from a relative or an employer's plan.</p>
          <div className="mt-1.5 text-xs font-medium text-muted">Saved each year, today's dollars</div>
          {field("traditional", "Pre-tax 401(k) and IRA")}
          {field("roth", "Roth")}
          {field("hsa", "HSA")}
          {field("taxable", "Brokerage")}
          <p className="text-xs text-faint">Grey numbers come from your pay stubs, Social Security Statement and accounts. Type over one to set it yourself; clear it to go back.</p>
          <div className="mt-1.5 text-xs font-medium text-muted">Returns after inflation, % a year</div>
          {field("stocks", "Stocks", "w-14")}
          {field("bonds", "Bonds", "w-14")}
          {field("inflation", "Inflation", "w-14")}
          {edit.error && <ErrorNote error={edit.error} />}
          <div className="mt-2 flex gap-2">
            <button type="button" className="btn btn-primary" disabled={!ready || edit.isPending} onClick={save}>
              Save profile
            </button>
            <button type="button" className="btn" onClick={() => setTyped({})}>
              Reset
            </button>
          </div>
        </div>
      </details>
    </Card>
  );
}
