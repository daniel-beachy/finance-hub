import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { api, type CapitalGainsYear, DEMO, type ManualTask, type TasksData, type TaxFormsOverview, type TaxFormView } from "../api.ts";
import { GivingCard } from "../components/giving.tsx";
import { Card, Empty, ErrorNote, PageHeader } from "../components/Shell.tsx";
import { money, shortDate } from "../lib/format.ts";
import { useGet } from "../lib/hooks.ts";
import { offerUndo } from "../lib/undo.ts";

type Amounts = Record<string, number | undefined>;

interface PayrollYear {
  person: string;
  person_name: string | null;
  year: number;
  employers: string[];
  stubs: number;
  latest_pay_date: string;
  frequency: string;
  remaining_pay_dates: string[];
  ytd: Amounts;
  per_period: Amounts;
  full_year: Amounts;
  rsu_rest_of_year_cents: number;
}

interface Paycheck {
  id: string;
  person_name: string | null;
  employer: string;
  pay_date: string;
  gross_cents: number;
  net_cents: number;
  federal_taxable_cents: number | null;
  deposit_mask: string | null;
  transaction_id: string | null;
  document_id: string | null;
}

interface PayLine {
  n: number;
  section: string;
  label: string;
  kind: string;
  current_cents: number | null;
  ytd_cents: number | null;
}

interface DocumentView {
  id: string;
  kind: string;
  title: string;
  person_name: string | null;
  issuer: string | null;
  doc_date: string | null;
  year: number | null;
  original_name: string;
  status: string;
  message: string | null;
  paychecks: number;
}

interface Benefit {
  document_id: string | null;
  id: string;
  person: string;
  person_name: string;
  plan: string;
  name: string;
  kind: "allowance" | "visits" | "lifetime" | "account";
  amount_cents: number | null;
  out_of_network_cents: number | null;
  visits: number | null;
  carryover_cents: number | null;
  status: "active" | "upcoming" | "ended";
  period_start: string;
  period_end: string | null;
  days_left: number | null;
  claims_by: string | null;
  left_cents: number | null;
  left_out_of_network_cents: number | null;
  left_visits: number | null;
  at_risk_cents: number;
  at_risk_visits: number;
  uses: { id: string; used_on: string; amount_cents: number | null; visits: number | null; note: string | null; out_of_network: number }[];
  possible_uses: { transaction_id: string; date: string; amount_cents: number; description: string }[];
  document_title: string | null;
  note: string | null;
}

interface SocialSecurity {
  used_in_plan: { entered?: { annual_benefit_cents: number; start_age: number }; estimated?: { annualBenefitCents: number; startAge: number }; source?: string } | null;
  by_claim_age: { claim_age: number; household_annual_cents: number; yours_monthly_cents: number; from_2034_annual_cents?: number }[];
  trust_fund_cut_applied: boolean;
  statement: {
    statement_date: string | null;
    credits: number | null;
    full_retirement_age: number | null;
    disability_monthly_cents: number | null;
    survivors_monthly_cents: Record<string, number>;
    family_max_monthly_cents: number | null;
  } | null;
  earnings: { year: number; ss_cents: number }[];
  notice: string;
}

const KINDS: Record<string, string> = {
  paystub: "Pay stubs",
  pay_summary: "Pay summaries",
  ss_statement: "Social Security",
  w2: "W-2s",
  "1099": "1099s",
  "1098": "1098s",
  "5498": "5498s",
  "1095": "1095s",
  "3922": "ESPP (3922)",
  stock_awards: "Stock awards",
  order_history: "Order history",
  payment_history: "Venmo statements",
  tax_form: "Other tax forms",
  tax_return: "Tax returns",
  brokerage_statement: "Investment statements",
  bank_statement: "Bank statements",
  benefits: "Benefits",
  employment: "Employment",
  housing: "Housing",
  insurance: "Insurance",
  loan: "Loans",
  receipt: "Receipts",
  other: "Other",
};

const SURVIVORS: Record<string, string> = {
  minor_child: "A child under 18",
  spouse_caring_for_child: "Spouse caring for that child",
  spouse_at_full_retirement_age: "Spouse at full retirement age",
};

const sum = (a: Amounts, ...k: string[]) => k.reduce((n, x) => n + (a[x] ?? 0), 0);

export function Documents() {
  const docs = useGet<{ available: boolean; documents: DocumentView[] }>("/api/documents");
  const pay = useGet<{ today: string; year: number; this_year: PayrollYear[]; paychecks: Paycheck[] }>("/api/paychecks");
  const ss = useGet<SocialSecurity>("/api/social-security");
  const benefits = useGet<{ today: string; benefits: Benefit[] }>("/api/benefits");
  const tasks = useGet<TasksData>("/api/tasks");
  const forms = useGet<TaxFormsOverview & { today: string }>("/api/tax-forms");
  if (docs.error) return <ErrorNote error={docs.error} />;
  if (!docs.data || !pay.data) return null;
  const all = docs.data.documents;
  const latest = pay.data.this_year[0]?.latest_pay_date;

  return (
    <>
      <PageHeader
        title="Documents"
        sub={`${all.length} kept${latest ? ` · pay stubs through ${shortDate(latest, pay.data.today)}` : ""} · ${DEMO ? "made-up numbers, no files behind them" : "new files in Downloads are picked up every hour"}`}
      />
      <div className="grid gap-4 lg:grid-cols-[1.25fr_1fr]">
        <div className="grid content-start gap-4">
          {pay.data.this_year.map((p) => (
            <PayYear key={p.person} p={p} today={pay.data!.today} />
          ))}
          <Paychecks rows={pay.data.paychecks} today={pay.data.today} year={pay.data.year} />
        </div>
        <div className="grid content-start gap-4">
          {tasks.data && tasks.data.tasks.length > 0 && <TasksCard tasks={tasks.data.tasks} today={tasks.data.today} />}
          {benefits.data && (benefits.data.benefits.length > 0 || docs.data.available) && <BenefitsCard rows={benefits.data.benefits} today={benefits.data.today} />}
          <GivingCard />
          {ss.data && <SocialSecurityCard s={ss.data} />}
          {forms.data && forms.data.forms.length > 0 && <TaxFormsCard data={forms.data} />}
          <DocumentList docs={all} available={docs.data.available} />
        </div>
      </div>
    </>
  );
}

/** What only a person can fetch, due first. Files saved to Downloads are picked up on their own. */
function TasksCard({ tasks, today }: { tasks: ManualTask[]; today: string }) {
  const due = tasks.filter((t) => t.status === "due").length;
  return (
    <Card title="To fetch" action={<span className="text-xs text-muted">{due ? `${due} due` : "all current"}</span>}>
      <ul className="pb-1">
        {tasks.map((t) => (
          <Task key={t.id} t={t} today={today} />
        ))}
      </ul>
    </Card>
  );
}

function Task({ t, today }: { t: ManualTask; today: string }) {
  const [open, setOpen] = useState(false);
  return (
    <li className="border-b border-line-soft last:border-0">
      <button type="button" className="flex w-full cursor-pointer items-baseline gap-3 px-4 py-1.5 text-left hover:bg-raised" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className={`min-w-0 flex-1 text-[13px] ${t.status === "due" ? "" : "text-muted"}`}>{t.title}</span>
        <span className={`shrink-0 text-xs ${t.status === "due" ? "text-alert" : "text-muted"}`}>
          {t.status === "due" ? `due${t.due_since ? ` since ${shortDate(t.due_since, today)}` : " now"}` : t.next_due ? `next ${shortDate(t.next_due, today)}` : t.cadence}
        </span>
      </button>
      {open && (
        <div className="bg-raised px-4 pt-1.5 pb-2.5 text-xs text-muted">
          <p>{t.why}</p>
          <p className="mt-1">{t.how}</p>
          {t.last_done && <p className="mt-1">Last done {shortDate(t.last_done, today)}. {t.cadence}.</p>}
        </div>
      )}
    </li>
  );
}

function PayYear({ p, today }: { p: PayrollYear; today: string }) {
  const rows: [string, number, number][] = [
    ["Gross pay", sum(p.ytd, "regular", "other_earnings", "bonus", "stock", "imputed"), sum(p.full_year, "regular", "other_earnings", "bonus", "stock", "imputed") + p.rsu_rest_of_year_cents],
    ["  of it RSU vests", sum(p.ytd, "stock"), sum(p.full_year, "stock") + p.rsu_rest_of_year_cents],
    ["  of it bonus", sum(p.ytd, "bonus"), sum(p.full_year, "bonus")],
    ["Federal income tax withheld", sum(p.ytd, "federal_tax"), sum(p.full_year, "federal_tax")],
    ["Social Security and Medicare", sum(p.ytd, "ss_tax", "medicare_tax"), sum(p.full_year, "ss_tax", "medicare_tax")],
    ["State payroll taxes", sum(p.ytd, "state_tax", "state_payroll_tax", "local_tax"), sum(p.full_year, "state_tax", "state_payroll_tax", "local_tax")],
    ["401(k) pre-tax", sum(p.ytd, "401k_pretax"), sum(p.full_year, "401k_pretax")],
    ["401(k) Roth", sum(p.ytd, "401k_roth"), sum(p.full_year, "401k_roth")],
    ["401(k) after-tax", sum(p.ytd, "401k_aftertax"), sum(p.full_year, "401k_aftertax")],
    ["Employer match", sum(p.ytd, "401k_match"), sum(p.full_year, "401k_match")],
    ["HSA (yours and employer's)", sum(p.ytd, "hsa", "hsa_employer"), sum(p.full_year, "hsa", "hsa_employer")],
    ["ESPP", sum(p.ytd, "espp"), sum(p.full_year, "espp")],
  ];
  const left = p.remaining_pay_dates;
  return (
    <Card title={`${p.person_name?.split(" ")[0] ?? "Pay"} · ${p.employers.join(", ")} ${p.year}`} action={<span className="text-xs text-faint">{p.stubs} stubs</span>}>
      <table className="w-full text-[13px]">
        <thead>
          <tr className="text-xs text-faint">
            <th className="px-4 py-1.5 text-left font-normal" />
            <th className="px-2 py-1.5 text-right font-normal">So far</th>
            <th className="px-4 py-1.5 text-right font-normal">Full year</th>
          </tr>
        </thead>
        <tbody>
          {rows
            .filter(([, a, b]) => a || b)
            .map(([label, a, b]) => (
              <tr key={label} className={label.startsWith("  ") ? "text-muted" : ""}>
                <td className={`py-1 ${label.startsWith("  ") ? "pl-8" : "pl-4"}`}>{label.trim()}</td>
                <td className="num px-2 py-1 text-right">{money(a, { whole: true })}</td>
                <td className="num px-4 py-1 text-right">{money(b, { whole: true })}</td>
              </tr>
            ))}
        </tbody>
      </table>
      <p className="px-4 pt-1 pb-3 text-xs text-faint">
        {left.length
          ? `Full year adds ${left.length} more ${p.frequency} paycheck${left.length === 1 ? "" : "s"} (${left.map((d) => shortDate(d, today)).join(", ")}) like the latest regular one${p.rsu_rest_of_year_cents ? ", plus RSU vests left this year" : ""}. The Plan's tax estimate and savings use these.`
          : "No paychecks left this year."}
      </p>
    </Card>
  );
}

function Paychecks({ rows, today, year }: { rows: Paycheck[]; today: string; year: number }) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <Card title={`Paychecks ${year}`}>
      {rows.length === 0 ? (
        <Empty>No pay stubs yet. Save them as PDFs in Downloads, or drop them on the Accounts page.</Empty>
      ) : (
        <ul className="pb-1.5">
          <li className="flex items-center gap-3 px-4 pt-1 pb-0.5 text-[11px] text-faint" aria-hidden="true">
            <span className="w-16 shrink-0">Paid</span>
            <span className="min-w-0 flex-1">
              <span className="hidden sm:inline">Employer</span>
            </span>
            <span className="w-24 text-right">Gross</span>
            <span className="w-24 text-right">Net</span>
            <span className="hidden w-28 text-right sm:inline">Deposit</span>
          </li>
          {rows.map((r) => (
            <li key={r.id}>
              <button type="button" aria-expanded={open === r.id} className="flex w-full items-center gap-3 px-4 py-1.5 text-left text-[13px] hover:bg-raised" onClick={() => setOpen(open === r.id ? null : r.id)}>
                <span className="num w-16 shrink-0 text-xs text-faint">{shortDate(r.pay_date, today)}</span>
                <span className="min-w-0 flex-1 truncate">
                  <span className="hidden sm:inline">{r.employer}</span>
                </span>
                <span className="num w-24 text-right text-muted">{money(r.gross_cents)}</span>
                <span className="num w-24 text-right">{money(r.net_cents)}</span>
                <span className="hidden w-28 whitespace-nowrap text-right text-xs text-faint sm:inline">{r.transaction_id ? "deposit found" : r.deposit_mask ? `to ••${r.deposit_mask}` : ""}</span>
              </button>
              {open === r.id && <StubLines id={r.id} documentId={r.document_id} />}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function StubLines({ id, documentId }: { id: string; documentId: string | null }) {
  const { data } = useGet<{ lines: PayLine[] }>(`/api/paychecks/${id}`);
  if (!data) return null;
  return (
    <div className="mx-4 mb-2 rounded-md bg-raised px-3 py-2 text-xs">
      <table className="w-full">
        <tbody>
          {data.lines
            .filter((l) => l.kind !== "total")
            .map((l) => (
              <tr key={l.n}>
                <td className="hidden py-0.5 pr-2 text-faint sm:table-cell">{l.section}</td>
                <td className="py-0.5 pr-2">{l.label}</td>
                <td className="num whitespace-nowrap py-0.5 pl-2 text-right">{l.current_cents === null ? "" : money(l.current_cents)}</td>
                <td className="num whitespace-nowrap py-0.5 pl-3 text-right text-muted">{l.ytd_cents === null ? "" : money(l.ytd_cents)}</td>
              </tr>
            ))}
        </tbody>
      </table>
      {documentId && !DEMO && (
        <FileLink id={documentId} className="mt-1 inline-block text-accent hover:underline">
          Open the stub
        </FileLink>
      )}
    </div>
  );
}

/** What each person's plans give, what's left, and when it resets. Rows with something about to be lost come first. */
function BenefitsCard({ rows, today }: { rows: Benefit[]; today: string }) {
  const [open, setOpen] = useState<string | null>(null);
  const people = [...new Set(rows.map((b) => b.person))];
  const soon = (b: Benefit) => b.status === "active" && b.days_left !== null && b.days_left <= 92 && (b.at_risk_cents > 0 || b.at_risk_visits > 0);
  return (
    <Card title="Benefits" className="scroll-mt-4" action={rows.some((b) => b.document_id) ? <span className="text-xs text-faint">from plan documents</span> : undefined}>
      <div id="benefits" />
      {rows.length === 0 ? (
        <Empty>Save your employer's Summary Plan Description and benefits enrollment summary as PDFs in Downloads. The hub reads the vision, dental and FSA terms from them and warns before an allowance resets unused.</Empty>
      ) : (
        <div className="pb-2">
          {people.map((p) => (
            <div key={p} className="px-4">
              <div className="pt-2 pb-1 text-xs font-medium text-muted">{rows.find((b) => b.person === p)!.person_name}</div>
              <ul>
                {rows
                  .filter((b) => b.person === p)
                  .sort((a, b) => Number(soon(b)) - Number(soon(a)))
                  .map((b) => (
                    <li key={b.id}>
                      <button type="button" className="flex w-full items-baseline gap-3 rounded-md py-1 text-left text-[13px] hover:bg-raised" onClick={() => setOpen(open === b.id ? null : b.id)}>
                        <span className="min-w-0 flex-1">
                          {b.name} <span className="block text-xs text-faint">{b.plan}</span>
                        </span>
                        <span className="max-w-[62%] text-right">
                          <span className="num block">{left(b)}</span>
                          <span className={`block text-xs ${soon(b) ? (b.days_left! <= 21 ? "text-alert" : "text-ink") : "text-faint"}`}>{when(b, today)}</span>
                        </span>
                      </button>
                      {open === b.id && <BenefitDetail b={b} today={today} />}
                    </li>
                  ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

function left(b: Benefit): string {
  if (b.kind === "visits") return `${b.left_visits ?? 0} of ${b.visits ?? 0} left`;
  if (b.amount_cents === null) return "";
  const base =
    b.left_cents === b.amount_cents ? `${money(b.amount_cents, { whole: true })} unused` : `${money(b.left_cents, { whole: true })} of ${money(b.amount_cents, { whole: true })} left`;
  // A purchase out of network caps the whole year at the lower amount.
  if (b.kind === "allowance" && b.out_of_network_cents !== null && b.uses.some((u) => u.out_of_network)) {
    return `${money(b.left_cents, { whole: true })} of ${money(b.out_of_network_cents, { whole: true })} left (the out-of-network limit)`;
  }
  // Out of network the plan pays less; say so when that would leave less than in network.
  const out = b.left_out_of_network_cents;
  return out !== null && b.left_cents !== null && out < b.left_cents ? `${base} (${money(out, { whole: true })} out of network)` : base;
}

function when(b: Benefit, today: string): string {
  if (b.status === "upcoming") return `starts ${shortDate(b.period_start, today)}`;
  if (b.status === "ended") return "ended";
  if (b.period_end === null) return "once, ever";
  return `${b.kind === "account" ? "ends" : "resets"} ${shortDate(b.period_end, today)}${b.days_left !== null && b.days_left <= 92 ? ` · ${b.days_left}d` : ""}`;
}

function BenefitDetail({ b, today }: { b: Benefit; today: string }) {
  const client = useQueryClient();
  const money_ = b.kind !== "visits";
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(today);
  const record = useMutation({
    mutationFn: (input: { used_on: string; amount_cents?: number; visits?: number; transaction_id?: string; note?: string }) =>
      api<{ batch_id: string }>(`/api/benefits/${b.id}/uses`, input),
    onSuccess: (res) => {
      offerUndo(`Recorded a ${b.name.toLowerCase()} use`, res.batch_id);
      setAmount("");
    },
    onSettled: () => client.invalidateQueries(),
  });
  const cents = Math.round(Number(amount.replace(/[$,]/g, "")) * 100);
  const valid = money_ ? amount !== "" && Number.isFinite(cents) && cents >= 0 : true;
  return (
    <div className="mb-2 rounded-md bg-raised px-3 py-2 text-xs">
      {b.out_of_network_cents !== null && <p className="text-muted">Out of network: reimbursed up to {money(b.out_of_network_cents, { whole: true })}.</p>}
      {b.carryover_cents !== null && <p className="text-muted">Up to {money(b.carryover_cents, { whole: true })} carries into next year; the rest is lost.</p>}
      {b.claims_by && <p className="text-muted">Claims can be filed until {shortDate(b.claims_by, today)}.</p>}
      {b.note && <p className="text-muted">{b.note}</p>}
      {b.uses.length > 0 && (
        <ul className="pt-1">
          {b.uses.map((u) => (
            <li key={u.id} className="flex gap-3">
              <span className="num w-16 text-faint">{shortDate(u.used_on, today)}</span>
              <span className="min-w-0 flex-1">{u.note ?? "Used"}</span>
              <span className="num">{u.amount_cents !== null ? money(u.amount_cents) : `${u.visits} visit${u.visits === 1 ? "" : "s"}`}</span>
            </li>
          ))}
        </ul>
      )}
      {b.possible_uses.length > 0 && (
        <div className="pt-2">
          <div className="text-faint">Charges that might have used it</div>
          {b.possible_uses.map((p) => (
            <div key={p.transaction_id} className="flex items-center gap-3 py-0.5">
              <span className="num w-16 text-faint">{shortDate(p.date, today)}</span>
              <span className="min-w-0 flex-1">{p.description}</span>
              <span className="num">{money(p.amount_cents)}</span>
              <button
                type="button"
                className="cursor-pointer text-accent hover:underline disabled:opacity-50"
                disabled={record.isPending}
                onClick={() =>
                  record.mutate(
                    money_
                      ? { used_on: p.date, amount_cents: Math.min(-p.amount_cents, b.left_cents ?? -p.amount_cents), transaction_id: p.transaction_id, note: p.description }
                      : { used_on: p.date, visits: 1, transaction_id: p.transaction_id, note: p.description },
                  )
                }
              >
                Count it
              </button>
            </div>
          ))}
        </div>
      )}
      {b.status !== "ended" && (
        <form
          className="flex flex-wrap items-center gap-2 pt-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (valid) record.mutate(money_ ? { used_on: date, amount_cents: cents } : { used_on: date, visits: 1 });
          }}
        >
          <input className="field w-32 text-xs" type="date" value={date} max={today} onChange={(e) => setDate(e.target.value)} aria-label="Date used" />
          {money_ && <input className="field w-24 text-xs" inputMode="decimal" placeholder="$ covered" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label="Amount covered" />}
          <button type="submit" className="cursor-pointer text-accent hover:underline disabled:opacity-50" disabled={!valid || record.isPending}>
            {money_ ? "Record a use" : "Record a visit"}
          </button>
          {record.error && <span className="text-alert">{(record.error as Error).message}</span>}
        </form>
      )}
      {b.document_title && <p className="pt-1 text-faint">From {b.document_title}.</p>}
    </div>
  );
}

function SocialSecurityCard({ s }: { s: SocialSecurity }) {
  const used = s.used_in_plan;
  const st = s.statement;
  if (!used && !st) {
    return (
      <Card title="Social Security">
        <Empty>Download your Social Security Statement from ssa.gov/myaccount and save it in Downloads. The hub reads your earnings record from it and estimates the benefit.</Empty>
      </Card>
    );
  }
  const pick = s.by_claim_age.filter((r) => [62, 67, 70].includes(r.claim_age));
  return (
    <Card title="Social Security" action={st?.statement_date ? <span className="text-xs text-faint">statement of {shortDate(st.statement_date)}</span> : undefined}>
      {pick.length > 0 && (
        <div className="grid grid-cols-3 gap-2 px-4 pt-2">
          {pick.map((r) => (
            <div key={r.claim_age} className="rounded-md bg-raised px-3 py-2">
              <div className="text-xs text-faint">Starting at {r.claim_age}</div>
              <div className="num text-[15px]">{money(r.household_annual_cents, { whole: true })}</div>
              <div className="text-xs text-faint">a year, household{r.from_2034_annual_cents !== undefined && `; ${money(r.from_2034_annual_cents, { whole: true })} from 2034`}</div>
            </div>
          ))}
        </div>
      )}
      {used?.source && <p className="px-4 pt-2 text-xs text-faint">{used.source}</p>}
      {used?.entered && <p className="px-4 pt-2 text-xs text-faint">The Plan uses the {money(used.entered.annual_benefit_cents, { whole: true })} a year entered in the profile.</p>}
      {st && (
        <div className="grid gap-0.5 px-4 pt-3 pb-1 text-[13px]">
          {st.disability_monthly_cents !== null && (
            <div className="flex justify-between">
              <span className="text-muted">If you became disabled</span>
              <span className="num">{money(st.disability_monthly_cents, { whole: true })}/mo</span>
            </div>
          )}
          {Object.entries(st.survivors_monthly_cents).map(([k, v]) => (
            <div key={k} className="flex justify-between">
              <span className="text-muted">Survivors: {SURVIVORS[k] ?? k}</span>
              <span className="num">{money(v, { whole: true })}/mo</span>
            </div>
          ))}
          {st.family_max_monthly_cents !== null && (
            <div className="flex justify-between">
              <span className="text-muted">Family maximum</span>
              <span className="num">{money(st.family_max_monthly_cents, { whole: true })}/mo</span>
            </div>
          )}
        </div>
      )}
      {s.earnings.length > 0 && (
        <details className="px-4 pb-3 text-[13px]">
          <summary className="cursor-pointer pt-2 text-xs text-muted hover:text-ink">Earnings record ({s.earnings.length} years)</summary>
          <div className="grid grid-cols-2 gap-x-6 pt-1">
            {s.earnings.map((e) => (
              <div key={e.year} className="flex justify-between">
                <span className="text-faint">{e.year}</span>
                <span className="num">{money(e.ss_cents, { whole: true })}</span>
              </div>
            ))}
          </div>
        </details>
      )}
      <p className="px-4 pb-3 text-xs text-faint">{s.notice}</p>
    </Card>
  );
}

const CODES: Record<string, string> = {
  G: "direct rollover",
  H: "Roth rollover",
  "7": "normal distribution",
  "8": "excess returned, taxable this year",
  P: "excess returned, taxable the year before",
  B: "Roth money",
  "1": "early distribution",
  "2": "early, exception applies",
};

const whole = (c: number) => money(c, { whole: true });
const gain = (c: number) => (c === 0 ? "$0" : `${c > 0 ? "+" : ""}${whole(c)}`);

function sales(st: number, lt: number): string {
  const parts = [st ? `${gain(st)} short-term` : "", lt ? `${gain(lt)} long-term` : ""].filter(Boolean);
  return parts.length ? parts.join(", ") : "no gain or loss";
}

/** The few numbers on a form that matter, in words. */
function formFigures(f: TaxFormView): string {
  const b = f.boxes;
  switch (f.form) {
    case "1040": {
      const settled = (b.total_payments ?? 0) - (b.total_tax ?? 0);
      return `${whole(b.total_tax ?? 0)} total tax · ${settled < 0 ? `${whole(-settled)} owed` : `${whole(settled)} back`}`;
    }
    case "1099-R": {
      const codes = f.codes.join("");
      const meaning = [...codes].map((c) => CODES[c]).filter(Boolean).join(", ");
      return `${whole(b.gross ?? 0)} out, ${whole(b.taxable ?? 0)} taxable${b.federal_withheld ? `, ${whole(b.federal_withheld)} withheld` : ""}${codes ? ` · code ${codes}${meaning ? ` (${meaning})` : ""}` : ""}`;
    }
    case "5498": {
      const put = (b.roth_contributions ?? 0) + (b.ira_contributions ?? 0);
      return `${whole(put)} contributed${b.roth_conversion ? `, ${whole(b.roth_conversion)} converted` : ""}${b.rollover ? `, ${whole(b.rollover)} rolled in` : ""} · worth ${whole(b.fair_market_value ?? 0)} at year end`;
    }
    case "5498-SA":
      return `${whole((b.hsa_contributions ?? 0) + (b.hsa_contributions_next_year ?? 0))} contributed · worth ${whole(b.fair_market_value ?? 0)} at year end`;
    default: {
      const div = b.ordinary_dividends ? `Dividends ${whole(b.ordinary_dividends)}${b.qualified_dividends ? ` (${whole(b.qualified_dividends)} qualified)` : ""}` : "";
      const interest = (b.interest ?? 0) >= 100 ? `interest ${whole(b.interest!)}` : "";
      const st = b.short_term_gain_adjusted ?? b.short_term_gain ?? 0;
      const lt = b.long_term_gain_adjusted ?? b.long_term_gain ?? 0;
      const adjusted = b.short_term_gain_adjusted !== undefined && b.short_term_gain !== undefined ? ` (after stock plan income; the 1099-B shows ${gain(b.short_term_gain)})` : "";
      const sold = b.proceeds || st || lt ? `sales ${sales(st, lt)}${adjusted}` : "";
      const text = [div, interest, sold].filter(Boolean).join(" · ");
      return text ? text.charAt(0).toUpperCase() + text.slice(1) : "Nothing to report";
    }
  }
}

function formName(f: TaxFormView): string {
  const where = f.account_name ?? (f.account_mask ? `··${f.account_mask}` : (f.account_label ?? ""));
  const kind = f.form === "tax_summary" ? (f.year_to_date && f.as_of ? `Tax summary to ${shortDate(f.as_of, `${f.tax_year}-01-01`)}` : "Tax summary") : f.form === "1040" ? "Federal tax return" : f.form;
  return `${kind}${where ? `, ${where}` : ""}`;
}

/** Each year's forms and what they add up to: gains, losses and the loss carried into the next year. */
function TaxFormsCard({ data }: { data: TaxFormsOverview & { today: string } }) {
  const years = [...new Set(data.forms.map((f) => f.tax_year))].sort((a, b) => b - a);
  const gainsOf = (y: number): CapitalGainsYear | undefined => data.capital_gains.find((g) => g.year === y);
  // A tax summary is replaced by the same account's 1099 for that year: the 1099 is what's filed.
  const shown = data.forms.filter(
    (f) => f.form !== "tax_summary" || !data.forms.some((o) => o.form === "1099" && o.tax_year === f.tax_year && ((o.account_id && o.account_id === f.account_id) || (o.account_mask && o.account_mask === f.account_mask))),
  );
  const notesFor = (y: number) => data.notes.filter((n) => n.startsWith(`${y}: `)).map((n) => n.slice(6));
  return (
    <Card title="Tax forms">
      <div className="pb-2">
        {years.map((y, i) => {
          const g = gainsOf(y);
          const carry = g?.carry_out && (g.carry_out.short_term_cents || g.carry_out.long_term_cents) ? g.carry_out : null;
          return (
            <details key={y} open={i < 2} className="border-b border-line-soft px-4 last:border-0">
              <summary className="cursor-pointer py-2 text-[13px] font-medium hover:text-accent">
                {y}
                {g && !g.final && <span className="ml-1.5 text-xs font-normal text-muted">so far</span>}
              </summary>
              <ul className="space-y-1.5 pb-2.5 text-[13px]">
                {shown
                  .filter((f) => f.tax_year === y)
                  .map((f) => (
                    <li key={f.id}>
                      <FileLink id={f.document_id} className="hover:underline">
                        {formName(f)}
                      </FileLink>
                      <span className="block text-xs text-muted">{formFigures(f)}</span>
                    </li>
                  ))}
              </ul>
              {g && (g.short_term_cents !== 0 || g.long_term_cents !== 0 || g.carry_in) && (
                <p className="pb-2.5 text-xs text-muted">
                  Sales {g.final ? "for the year" : "so far"}: {sales(g.short_term_cents, g.long_term_cents)}.
                  {g.carry_in && (g.carry_in.short_term_cents || g.carry_in.long_term_cents) ? ` Carried in from ${y - 1}: ${sales(g.carry_in.short_term_cents, g.carry_in.long_term_cents)}.` : ""}
                  {carry && <span className="text-ink"> {sales(carry.short_term_cents, carry.long_term_cents)} carries into {y + 1}.</span>}
                  {!g.final && g.carry_in && (g.carry_in.short_term_cents || g.carry_in.long_term_cents) ? (
                    <span className="text-ink"> The tax estimate counts {sales(g.short_term_cents + g.carry_in.short_term_cents, g.long_term_cents + g.carry_in.long_term_cents)}.</span>
                  ) : null}
                </p>
              )}
              {notesFor(y).length > 0 && (
                <ul className="list-disc space-y-1 pb-2.5 pl-4 text-xs text-muted">
                  {notesFor(y).map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              )}
            </details>
          );
        })}
      </div>
    </Card>
  );
}

/** Opens a kept file. The demo's documents are only rows, with no file to open, so there it's plain text. */
function FileLink({ id, className, title, children }: { id: string; className: string; title?: string; children: ReactNode }) {
  if (DEMO) return <span className={className.replace(/\S*hover:underline/, "")}>{children}</span>;
  return (
    <a className={className} href={`/api/documents/${id}/file`} target="_blank" rel="noreferrer" title={title}>
      {children}
    </a>
  );
}

function DocumentList({ docs, available }: { docs: DocumentView[]; available: boolean }) {
  const [q, setQ] = useState("");
  const shown = q ? docs.filter((d) => `${d.title} ${d.original_name} ${d.issuer ?? ""}`.toLowerCase().includes(q.toLowerCase())) : docs;
  const groups = new Map<string, DocumentView[]>();
  for (const d of shown) groups.set(d.kind, [...(groups.get(d.kind) ?? []), d]);
  const order = Object.keys(KINDS).filter((k) => groups.has(k));
  return (
    <Card title="Kept documents" action={<input className="field w-36 text-xs" placeholder="Search" value={q} onChange={(e) => setQ(e.target.value)} />}>
      {docs.length === 0 ? (
        <Empty>{available ? "Nothing kept yet. PDFs saved to Downloads (pay stubs, tax forms, statements) are picked up on their own." : "The demo has no documents."}</Empty>
      ) : (
        <div className="pb-2">
          {order.length === 0 && <Empty>No matches.</Empty>}
          {order.map((k) => (
            <details key={k} open={k !== "paystub"} className="px-4">
              <summary className="cursor-pointer py-1.5 text-xs font-medium text-muted hover:text-ink">
                {KINDS[k]} <span className="text-faint">({groups.get(k)!.length})</span>
              </summary>
              <ul className="pb-1">
                {groups.get(k)!.map((d) => (
                  <li key={d.id} className="flex items-center gap-3 py-1 text-[13px]">
                    <span className="num w-24 shrink-0 whitespace-nowrap text-xs text-faint">{d.doc_date ? shortDate(d.doc_date) : (d.year ?? "")}</span>
                    <FileLink id={d.id} className="min-w-0 flex-1 break-words hover:underline" title={d.original_name}>
                      {d.title}
                    </FileLink>
                    {d.status === "error" && <span className="text-xs text-alert" title={d.message ?? ""}>couldn't read</span>}
                  </li>
                ))}
              </ul>
            </details>
          ))}
        </div>
      )}
    </Card>
  );
}
