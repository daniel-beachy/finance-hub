import { useState } from "react";
import type { ContributionLine, EquityView, EsppSales, GrantView, InvestmentAccount, InvestmentsData, Position, StockLot, StockRoutine } from "../api.ts";
import { Card, Empty, ErrorNote, PageHeader } from "../components/Shell.tsx";
import { ASSET_CLASS_OPTIONS, Meter, parseDollars, ShareBars } from "../components/wealth.tsx";
import { money, shortDate } from "../lib/format.ts";
import { useEdit, useGet } from "../lib/hooks.ts";

export function Investments() {
  // Until another year is picked, the hub's own: its clock can stand on another day than the visitor's.
  const [picked, setYear] = useState<number | null>(null);
  const { data, error } = useGet<InvestmentsData>(picked === null ? "/api/investments" : `/api/investments?year=${picked}`);
  if (error) return <ErrorNote error={error} />;
  if (!data) return null;
  const { allocation, today } = data;
  const thisYear = Number(today.slice(0, 4));
  const year = picked ?? thisYear;

  return (
    <>
      <PageHeader title="Investments" sub={`${money(allocation.total_cents, { whole: true })} invested across ${allocation.accounts.length} accounts`} />

      {allocation.total_cents === 0 ? (
        <Card>
          <Empty>No investment accounts yet. Connect one on Accounts, or import a Fidelity positions file.</Empty>
        </Card>
      ) : (
        <div className="grid items-start gap-4 md:grid-cols-2">
          <Card title="By asset class">
            <ShareBars rows={allocation.by_asset_class} />
          </Card>
          <Card title="By tax treatment">
            <ShareBars rows={allocation.by_tax_treatment} />
          </Card>
        </div>
      )}

      <div className="mt-4 grid items-start gap-4 md:grid-cols-[1.25fr_1fr]">
        <Positions data={data} />
        <div className="grid content-start gap-4">
          <Contributions lines={data.contributions} year={year} thisYear={thisYear} setYear={setYear} coverage={data.hsa_coverage} />
          <Equity equity={data.equity} routine={data.routine} espp={data.espp} today={today} />
        </div>
      </div>

      <p className="mt-4 text-xs text-muted">
        Positions and balances come from each account's latest sync or import. Asset classes are guessed from fund names and tickers; anything you set by hand stays. Records and
        estimates, not financial advice.
      </p>
    </>
  );
}

function Positions({ data }: { data: InvestmentsData }) {
  const { allocation, today } = data;
  const [editing, setEditing] = useState<string | null>(null);
  const edit = useEdit();
  const byAccount = new Map<string, Position[]>();
  for (const p of allocation.positions) byAccount.set(p.account_id, [...(byAccount.get(p.account_id) ?? []), p]);

  return (
    <Card title="Accounts and positions">
      {allocation.accounts.length === 0 ? (
        <Empty>No investment accounts.</Empty>
      ) : (
        <ul className="pt-1 pb-1.5">
          {allocation.accounts.filter((a) => !a.hidden).map((a) => {
            const positions = byAccount.get(a.id) ?? [];
            return (
              <li key={a.id} className="border-b border-line-soft py-2 last:border-0">
                <div className="flex items-baseline justify-between gap-3 px-4">
                  <span className="min-w-0 break-words text-[13.5px] font-medium">
                    {a.name}
                    {a.mask && <span className="font-normal text-faint"> ··{a.mask}</span>}
                  </span>
                  <span className="num shrink-0 text-[13.5px]">{money(a.balance_cents, { whole: true })}</span>
                </div>
                <div className="px-4 text-xs text-muted">
                  {a.owner_name} ·{" "}
                  {a.tax_split
                    ? `Roth ${money(Math.round((a.balance_cents * (a.tax_split.parts.roth ?? 0)) / ((a.tax_split.parts.roth ?? 0) + (a.tax_split.parts.traditional ?? 0))), { whole: true })}, pre-tax ${money(Math.round((a.balance_cents * (a.tax_split.parts.traditional ?? 0)) / ((a.tax_split.parts.roth ?? 0) + (a.tax_split.parts.traditional ?? 0))), { whole: true })} (split from ${shortDate(a.tax_split.as_of, today)})`
                    : labelFor(a.tax_treatment)}
                  {!a.tax_split && a.tax_treatment_set_by && " (set by hand)"}
                  {a.positions_as_of && ` · positions ${shortDate(a.positions_as_of, today)}`}
                </div>
                {a.plan_statement && <PlanSources st={a.plan_statement} today={today} />}
                {positions.length === 0 ? (
                  <p className="px-4 pt-1 text-xs text-faint">{a.balance_cents > 0 ? "No positions reported; counted as Other." : "Empty."}</p>
                ) : (
                  <ul className="@container mt-1 text-[13px]">
                    {positions.map((p) => (
                      <li key={p.security_id} className="flex flex-wrap items-baseline gap-x-2 px-4 py-0.5 @md:flex-nowrap">
                        <span className="w-16 shrink-0 truncate font-mono text-[12px]" title={p.ticker ?? undefined}>
                          {p.ticker ?? "—"}
                        </span>
                        {/* In a narrow card the name gets its own line under the ticker. */}
                        <span className={`order-last basis-full text-xs text-muted @md:order-none @md:min-w-0 @md:flex-1 @md:basis-0 @md:truncate ${p.security_name ? "" : "hidden @md:block"}`} title={p.security_name ?? undefined}>
                          {p.security_name}
                        </span>
                        <span className="ml-auto shrink-0 text-xs">
                          {editing === `${a.id}:${p.security_id}` ? (
                            <select
                              className="field !py-0.5 text-xs"
                              aria-label={`Asset class for ${p.ticker ?? p.security_name}`}
                              value={p.asset_class_set_by ? p.asset_class : ""}
                              // biome-ignore lint/a11y/noAutofocus: opened by the person to change it
                              autoFocus
                              onBlur={() => setEditing(null)}
                              onChange={(e) => {
                                const v = e.target.value || null;
                                const label = ASSET_CLASS_OPTIONS.find(([k]) => k === v)?.[1] ?? "automatic";
                                edit.mutate({ path: `/api/securities/${p.security_id}`, method: "PATCH", body: { asset_class: v }, message: `${p.ticker ?? "Security"} set to ${label}` });
                                setEditing(null);
                              }}
                            >
                              <option value="">Automatic</option>
                              {ASSET_CLASS_OPTIONS.map(([k, label]) => (
                                <option key={k} value={k}>
                                  {label}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <button
                              type="button"
                              className="cursor-pointer whitespace-nowrap text-muted underline decoration-line decoration-dotted underline-offset-2 hover:text-ink"
                              title="Change the asset class"
                              onClick={() => setEditing(`${a.id}:${p.security_id}`)}
                            >
                              {ASSET_CLASS_OPTIONS.find(([k]) => k === p.asset_class)?.[1] ?? p.asset_class}
                            </button>
                          )}
                        </span>
                        <span className="num min-w-14 shrink-0 text-right @md:w-20">{money(p.value_cents, { whole: true })}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

function labelFor(treatment: string): string {
  return (
    { taxable: "Taxable", traditional: "Traditional (pre-tax)", roth: "Roth", hsa: "HSA", fsa: "FSA", espp: "ESPP", rsu: "RSU", none: "No tax treatment" }[treatment] ?? treatment
  );
}

function Contributions({
  lines,
  year,
  thisYear,
  setYear,
  coverage,
}: {
  lines: ContributionLine[];
  year: number;
  thisYear: number;
  setYear: (y: number) => void;
  coverage: "self" | "family";
}) {
  const edit = useEdit();
  const hasHsa = lines.some((l) => l.kind.startsWith("hsa"));
  return (
    <Card
      title={`Contributions ${year}`}
      action={
        <span className="flex gap-1">
          <button type="button" className="btn !px-2 !py-0" aria-label="Previous year" onClick={() => setYear(year - 1)}>
            ‹
          </button>
          <button type="button" className="btn !px-2 !py-0" aria-label="Next year" disabled={year >= thisYear} onClick={() => setYear(year + 1)}>
            ›
          </button>
        </span>
      }
    >
      {lines.length === 0 ? (
        <Empty>No retirement or HSA contributions found for {year}.</Empty>
      ) : (
        <ul className="pt-1.5 pb-2">
          {lines.map((l) => (
            <li key={`${l.kind}-${l.owner_id}`} className="px-4 py-1.5">
              <div className="flex items-baseline justify-between gap-3 text-[13px]">
                <span className="min-w-0 truncate">
                  {l.label}
                  <span className="ml-2 text-xs text-muted">{l.owner_name}</span>
                </span>
                <span className="num shrink-0">
                  {money(l.cents, { whole: true })}
                  {l.limit_cents !== null && <span className="text-muted"> of {money(l.limit_cents, { whole: true })}</span>}
                </span>
              </div>
              {l.limit_cents !== null && <Meter value={l.cents} limit={l.limit_cents} />}
              <p className="mt-1 text-xs text-muted">
                {l.room_cents !== null && l.room_cents > 0 && <>{money(l.room_cents, { whole: true })} of room left. </>}
                {l.room_cents !== null && l.cents > (l.limit_cents ?? 0) && <span className="text-alert">{money(l.cents - (l.limit_cents ?? 0), { whole: true })} over the limit. </span>}
                {l.note}
                {l.deferral && l.deferral.by_source.some((x) => x.kind !== "deferral") && <> {sourceList(l.deferral.by_source.filter((x) => x.kind !== "deferral"))}, plus your deferrals.</>}
              </p>
              {l.deferral && (
                <div className="mt-2 border-l-2 border-line pl-3">
                  <div className="flex items-baseline justify-between gap-3 text-xs">
                    <span className="min-w-0 text-muted">Your own deferrals</span>
                    <span className="num shrink-0">
                      {money(l.deferral.cents, { whole: true })}
                      {l.deferral.limit_cents !== null && <span className="text-muted"> of {money(l.deferral.limit_cents, { whole: true })}</span>}
                    </span>
                  </div>
                  {l.deferral.limit_cents !== null && <Meter value={l.deferral.cents} limit={l.deferral.limit_cents} tone="series-2" />}
                  <p className="mt-1 text-xs text-muted">
                    {sourceList(l.deferral.by_source.filter((x) => x.kind === "deferral"))}, from the {shortDate(l.deferral.as_of, `${year}-01-01`)} statement.
                  </p>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {hasHsa && (
        <div className="flex items-center gap-2 border-t border-line-soft px-4 py-2 text-xs text-muted">
          HSA coverage
          <select
            className="field"
            value={coverage}
            aria-label="HSA coverage"
            onChange={(e) => edit.mutate({ path: "/api/investments/hsa-coverage", body: { coverage: e.target.value }, message: `HSA limit set to ${e.target.value === "self" ? "self-only" : "family"}` })}
          >
            <option value="family">Family</option>
            <option value="self">Self-only</option>
          </select>
        </div>
      )}
    </Card>
  );
}

function Equity({ equity, routine, espp, today }: { equity: EquityView; routine: StockRoutine; espp: EsppSales; today: string }) {
  const [adding, setAdding] = useState(false);
  const edit = useEdit();
  return (
    <Card title="Equity grants" action={equity.unvested_cents > 0 ? <span className="num">{money(equity.unvested_cents, { whole: true })} unvested</span> : undefined}>
      {equity.grants.length === 0 && !adding && <Empty>No RSU or ESPP grants recorded.</Empty>}
      {equity.upcoming.length > 0 && (
        <div className="px-4 pt-2">
          <div className="eyebrow">Next 12 months</div>
          <ul className="@container mt-1">
            {equity.upcoming.map((v) => (
              <li key={`${v.grant_id}-${v.date}`} className="flex flex-wrap items-baseline justify-between gap-x-3 py-0.5 text-[13px] @xs:flex-nowrap">
                <span className="num w-20 shrink-0 text-xs text-muted">{shortDate(v.date, today)}</span>
                <span className="order-last min-w-0 basis-full @xs:order-none @xs:flex-1 @xs:basis-0">
                  {v.ticker} <span className="text-xs text-muted">{v.label}</span>
                </span>
                <span className="num shrink-0 text-xs">
                  {v.shares !== undefined && `${v.shares} sh · `}
                  {v.est_value_cents !== null ? money(v.est_value_cents, { whole: true }) : "—"}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {routine.lots.length > 0 && <Routine routine={routine} today={today} />}
      {(espp.sales.length > 0 || espp.incomplete.length > 0) && <EsppSold espp={espp} today={today} />}
      {equity.grants.length > 0 && (
        <ul className="pt-2 pb-1">
          {equity.grants.map((g) => (
            <Grant key={g.id} grant={g} today={today} onDelete={() => edit.mutate({ path: `/api/equity-grants/${g.id}`, method: "DELETE", message: `${g.label} removed` })} />
          ))}
        </ul>
      )}
      <div className="border-t border-line-soft px-4 py-2.5">
        {adding ? (
          <GrantForm today={today} onDone={() => setAdding(false)} />
        ) : (
          <button type="button" className="btn" onClick={() => setAdding(true)}>
            Add a grant
          </button>
        )}
      </div>
      <p className="px-4 pb-3 text-xs text-muted">Unvested shares aren't counted in net worth. They're valued at the latest price the data has for the ticker.</p>
    </Card>
  );
}

function Grant({ grant: g, today, onDelete }: { grant: GrantView; today: string; onDelete: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <li className="border-b border-line-soft last:border-0">
      <button type="button" className="flex w-full cursor-pointer items-baseline gap-3 px-4 py-1.5 text-left hover:bg-raised" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="min-w-0 flex-1 text-[13px]">
          {g.label}
          <span className="ml-2 text-xs text-muted">
            {g.kind.toUpperCase()} · granted {shortDate(g.grant_date, today)}
            {g.next_vest && ` · next ${shortDate(g.next_vest.date, today)}`}
          </span>
        </span>
        <span className="num shrink-0 text-[13px]">{money(g.unvested_cents, { whole: true })}</span>
      </button>
      {open && (
        <div className="bg-raised px-4 pt-1.5 pb-2.5 text-xs">
          <p className="text-muted">
            {g.awarded_shares !== null && `${g.awarded_shares} shares awarded${g.award_type ? ` (${g.award_type})` : ""}. `}
            {g.unvested_shares > 0 && `${g.unvested_shares} shares unvested, ${g.vested_shares} vested. `}
            {g.price ? `Priced at ${money(g.price.price_cents)} (${g.price.source === "entered" ? "entered" : `from ${g.price.source}`}, ${shortDate(g.price.as_of, today)}).` : "No price on file for this ticker."}
            {g.note && ` ${g.note}`}
          </p>
          {g.vest_events.length > 0 && <VestHistory grant={g} today={today} />}
          <ul className="mt-1 grid grid-cols-2 gap-x-6 sm:grid-cols-3">
            {g.vests.map((v) => (
              <li key={v.date} className={`flex justify-between gap-2 py-0.5 ${v.vested ? "text-faint" : ""}`}>
                <span className="num">{shortDate(v.date, today)}</span>
                <span className="num">{v.shares !== undefined ? `${v.shares} sh` : money(v.value_cents ?? 0, { whole: true })}</span>
              </li>
            ))}
          </ul>
          <button type="button" className="btn mt-2" onClick={onDelete}>
            Remove grant
          </button>
        </div>
      )}
    </li>
  );
}

/** This year's sales of ESPP shares, and how each is taxed: part as pay, the rest as a gain or loss. */
function EsppSold({ espp, today }: { espp: EsppSales; today: string }) {
  return (
    <div className="px-4 pt-2">
      <div className="eyebrow">ESPP shares sold this year</div>
      <ul className="mt-1">
        {espp.sales.map(({ sale: s, result: r, ticker, account_id }) => (
          <li key={`${account_id}-${s.purchaseDate}-${s.saleDate}-${s.shares}`} className="flex items-baseline gap-3 py-0.5 text-[13px]">
            <span className="num w-20 shrink-0 text-xs text-muted">{shortDate(s.saleDate, today)}</span>
            <span className="min-w-0 flex-1">
              {Math.round(s.shares * 1000) / 1000} {ticker}
              <span className="ml-2 text-xs text-muted">
                bought {shortDate(s.purchaseDate, today)}: {money(r.ordinaryIncomeCents, { whole: true })} taxed as pay, {money(Math.abs(r.capitalGainCents), { whole: true })} {r.longTerm ? "long" : "short"}-term{" "}
                {r.capitalGainCents < 0 ? "loss" : "gain"}
              </span>
            </span>
            <span className="num shrink-0 text-xs">{money(r.proceedsCents, { whole: true })}</span>
          </li>
        ))}
      </ul>
      {espp.incomplete.map((x) => (
        <p key={x.text} className="mt-1 text-xs text-muted">
          {x.text}
        </p>
      ))}
      {espp.sales.length > 0 && <p className="mt-1 text-xs text-faint">An estimate by IRS Publication 525, counting the oldest shares as sold first. The broker's form decides if other shares were named.</p>}
    </div>
  );
}

const STAGE: Record<StockLot["stage"], { label: string; tone: string }> = {
  waiting: { label: "On its way", tone: "text-muted" },
  to_sell: { label: "To sell", tone: "text-alert" },
  to_move: { label: "To move", tone: "text-alert" },
  done: { label: "Done", tone: "text-faint" },
};

/** Each lot of vested or ESPP shares, and how far along the usual sell, reinvest and move it is. */
function Routine({ routine, today }: { routine: StockRoutine; today: string }) {
  const lots = routine.lots.filter((l) => l.stage !== "done" || l.date >= shiftDays(today, -200)).slice(0, 8);
  return (
    <div className="px-4 pt-2">
      <div className="eyebrow">Vested shares</div>
      {routine.open.length > 0 && <p className="mt-1 text-xs text-muted">Your usual routine: {routine.steps}</p>}
      <ul className="mt-1">
        {lots.map((l) => (
          <li key={`${l.source}-${l.date}-${l.account_id}`} className="flex items-baseline justify-between gap-3 py-0.5 text-[13px]">
            <span className="num w-20 shrink-0 text-xs text-muted">{shortDate(l.date, today)}</span>
            <span className="min-w-0 flex-1">
              {l.shares} {routine.ticker}
              <span className="ml-2 text-xs text-muted">{lotDetail(l, today)}</span>
            </span>
            <span className={`shrink-0 text-xs ${STAGE[l.stage].tone}`}>{STAGE[l.stage].label}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function lotDetail(l: StockLot, today: string): string {
  const parts = [l.labels.join(", ") || (l.source === "espp" ? "ESPP" : "Vest")];
  if (l.stage === "waiting") parts.push(`about ${money(l.value_cents ?? 0, { whole: true })}, should land in ${l.account_name ?? "the stock plan account"}`);
  else if (l.sold_on) {
    parts.push(`sold ${shortDate(l.sold_on, today)}${l.sold_cents ? ` for ${money(l.sold_cents, { whole: true })}` : ""}`);
    if (l.reinvested_in) parts.push(`bought ${l.reinvested_in}`);
    if (l.moved_to) parts.push(`moved to ${l.moved_to} ${l.moved_on ? shortDate(l.moved_on, today) : ""}`.trim());
  } else if (l.value_cents !== null) parts.push(`about ${money(l.value_cents, { whole: true })} in ${l.account_name ?? "the stock plan account"}`);
  return parts.join(" · ");
}

function shiftDays(d: string, n: number): string {
  const t = new Date(`${d}T12:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

/** Each vest that happened, from the employer's export: price, income added to wages, taxes withheld, shares kept. */
function VestHistory({ grant: g, today }: { grant: GrantView; today: string }) {
  return (
    <div className="mt-1.5 overflow-x-auto">
    <table className="w-full whitespace-nowrap text-xs [&_td+td]:pl-3 [&_th+th]:pl-3">
      <thead className="text-muted">
        <tr>
          <th className="py-0.5 text-left font-normal">Vested</th>
          <th className="text-right font-normal">Shares</th>
          <th className="text-right font-normal">Price</th>
          <th className="text-right font-normal">Income</th>
          <th className="text-right font-normal">Withheld</th>
          <th className="text-right font-normal">Kept</th>
        </tr>
      </thead>
      <tbody className="num">
        {g.vest_events.map((v) => (
          <tr key={v.date}>
            <td className="py-0.5">{shortDate(v.date, today)}</td>
            <td className="text-right">{v.shares}</td>
            <td className="text-right">{money(Math.round(v.fmv_cents))}</td>
            <td className="text-right">{money(v.income_cents, { whole: true })}</td>
            <td className="text-right">{money(v.total_tax_cents, { whole: true })}</td>
            <td className="text-right">{v.net_shares} sh</td>
          </tr>
        ))}
      </tbody>
    </table>
    </div>
  );
}

function GrantForm({ today, onDone }: { today: string; onDone: () => void }) {
  const edit = useEdit({ inline: true });
  const [form, setForm] = useState({ kind: "rsu", ticker: "", label: "", grant_date: today, start: "", every: "3", count: "16", unit: "shares", total: "" });
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }));
  const total = form.unit === "shares" ? Number(form.total) : parseDollars(form.total);
  const valid = form.ticker.trim() && form.start && Number(form.count) > 0 && total !== null && Number.isFinite(total) && total > 0;
  return (
    <form
      className="grid gap-2 text-[13px]"
      onSubmit={(e) => {
        e.preventDefault();
        if (!valid) return;
        edit.mutate(
          {
            path: "/api/equity-grants",
            body: {
              kind: form.kind,
              ticker: form.ticker,
              label: form.label || null,
              grant_date: form.grant_date,
              schedule: {
                start: form.start,
                every_months: Number(form.every),
                count: Number(form.count),
                ...(form.unit === "shares" ? { total_shares: total } : { total_value_cents: total }),
              },
            },
            message: `${form.label || form.ticker.toUpperCase()} grant saved`,
          },
          { onSuccess: onDone },
        );
      }}
    >
      <div className="flex flex-wrap gap-2">
        <select className="field" value={form.kind} aria-label="Kind" onChange={(e) => set({ kind: e.target.value })}>
          <option value="rsu">RSU</option>
          <option value="espp">ESPP</option>
        </select>
        <input className="field w-24 font-mono uppercase" placeholder="Ticker" aria-label="Ticker" value={form.ticker} onChange={(e) => set({ ticker: e.target.value })} />
        <input className="field min-w-0 flex-1" placeholder="Label, e.g. 2026 refresh" aria-label="Label" value={form.label} onChange={(e) => set({ label: e.target.value })} />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1.5 text-muted">
          Granted
          <input className="field num" type="date" value={form.grant_date} onChange={(e) => set({ grant_date: e.target.value })} />
        </label>
        <label className="flex items-center gap-1.5 text-muted">
          First vest
          <input className="field num" type="date" value={form.start} onChange={(e) => set({ start: e.target.value })} />
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input className="field num w-16" inputMode="numeric" aria-label="Number of vests" value={form.count} onChange={(e) => set({ count: e.target.value })} />
        <span className="text-muted">vests every</span>
        <select className="field" value={form.every} aria-label="Months between vests" onChange={(e) => set({ every: e.target.value })}>
          <option value="1">month</option>
          <option value="3">3 months</option>
          <option value="6">6 months</option>
          <option value="12">year</option>
        </select>
        <span className="text-muted">totalling</span>
        <input className="field num w-28" inputMode="decimal" aria-label="Total" value={form.total} onChange={(e) => set({ total: e.target.value })} />
        <select className="field" value={form.unit} aria-label="Total in" onChange={(e) => set({ unit: e.target.value })}>
          <option value="shares">shares</option>
          <option value="dollars">dollars</option>
        </select>
      </div>
      {edit.error && <ErrorNote error={edit.error} />}
      <div className="flex gap-2">
        <button type="submit" className="btn btn-primary" disabled={!valid || edit.isPending}>
          Save grant
        </button>
        <button type="button" className="btn" onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/** A plan's balance by source from its newest statement: what is Roth, pre-tax and after-tax. */
/** Statement sources as a phrase: "Pre-tax $9,366 and Roth $15,134". */
function sourceList(list: { name: string; cents: number }[]): string {
  const words = list.map((x) => `${x.name.replace(/^Employee /, "").replace(/^Employer /, "employer ").toLowerCase().replace(/\broth\b/g, "Roth")} ${money(x.cents, { whole: true })}`);
  const text = words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words.at(-1)}` : (words[0] ?? "");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function PlanSources({ st, today }: { st: NonNullable<InvestmentAccount["plan_statement"]>; today: string }) {
  const treatment = (t: string) => (t === "roth" ? "Roth" : t === "after_tax" ? "After-tax" : "Pre-tax");
  return (
    <details className="px-4 pt-1 text-xs">
      <summary className="cursor-pointer text-muted hover:text-ink">
        By source <span className="whitespace-nowrap">(statement to {shortDate(st.period_end, today)})</span>
      </summary>
      <ul className="mt-1">
        {st.sources.map((x) => (
          <li key={x.name} className="flex items-baseline gap-2 py-0.5">
            <span className="min-w-0 flex-1 truncate">{x.name}</span>
            <span className="shrink-0 text-muted">{treatment(x.treatment)}</span>
            <span className="num w-20 shrink-0 text-right">{money(x.balance_cents, { whole: true })}</span>
          </li>
        ))}
      </ul>
      {st.rate_of_return_pct !== null && (
        <p className="pb-0.5 text-muted">
          Your return {st.rate_of_return_pct}% from {shortDate(st.period_start, today)} to {shortDate(st.period_end, today)}.
        </p>
      )}
    </details>
  );
}
