import type { SqlDriver } from "./db/driver.ts";
import type { PayLineKind } from "./documents/types.ts";
import type { Balances } from "./projections/retirement.ts";
import type { EarnerInput, Split } from "./tax/federal.ts";
import { addDays, shortDay } from "./util/money.ts";
import { type EquityView, equityView } from "./wealth.ts";

/**
 * Pay stubs turned into what the Plan needs: this year's pay, withholding and
 * contributions so far (from the latest stub's year-to-date column), the rest
 * of the year at the latest regular paycheck's pace, and a year of savings.
 */

export type PayFrequency = "weekly" | "biweekly" | "semimonthly" | "monthly";

type Amounts = Partial<Record<PayLineKind, number>>;

export interface PayrollYear {
  person: string;
  person_name: string | null;
  year: number;
  employers: string[];
  stubs: number;
  latest_pay_date: string;
  frequency: PayFrequency;
  /** Pay dates expected after the latest stub, through December 31. */
  remaining_pay_dates: string[];
  /** Year to date from each employer's latest stub, as positive amounts. */
  ytd: Amounts;
  /** One regular paycheck (no bonus or vest on it), as positive amounts. */
  per_period: Amounts;
  per_period_from: string | null;
  /** `ytd` plus `per_period` for each remaining pay date. */
  full_year: Amounts;
  /** RSU vests left this year from the equity grants, at the latest price. */
  rsu_rest_of_year_cents: number;
  /** Federal taxable wages so far, as the stub prints them. */
  federal_taxable_ytd_cents: number | null;
  /** Value of RSU shares withheld for tax so far (the stub's "stock award taxes offset"). */
  rsu_tax_offset_ytd_cents: number;
}

interface StubRow {
  id: string;
  person: string;
  person_name: string | null;
  employer: string;
  pay_date: string;
  period_start: string | null;
  period_end: string | null;
  federal_taxable_ytd_cents: number | null;
}

interface LineRow {
  paycheck_id: string;
  kind: PayLineKind;
  label: string;
  current_cents: number | null;
  ytd_cents: number | null;
}

const SKIP: ReadonlySet<string> = new Set(["total", "net", "info"]);

const EARNINGS: ReadonlySet<PayLineKind> = new Set<PayLineKind>(["regular", "bonus", "stock", "other_earnings", "espp_income"]);
/** Company contributions and imputed income print as plain amounts, whatever their sign. */
const PLAIN: ReadonlySet<PayLineKind> = new Set<PayLineKind>(["401k_match", "hsa_employer", "imputed"]);

/**
 * How a stub's lines of a kind are signed: 1 as printed, -1 flipped. Stubs
 * print deductions negative; one that prints them without a minus is known by
 * its deductions adding up to more than zero.
 */
function deductionSign(lines: LineRow[]): 1 | -1 {
  const total = lines
    .filter((l) => !SKIP.has(l.kind) && l.kind !== "offset" && !EARNINGS.has(l.kind) && !PLAIN.has(l.kind))
    .reduce((n, l) => n + (l.ytd_cents ?? l.current_cents ?? 0), 0);
  return total > 0 ? 1 : -1;
}

/** Each kind's total as a positive amount. A correction or a refund within a kind takes away from it. */
function sumByKind(lines: LineRow[], col: "current_cents" | "ytd_cents"): Amounts {
  const sums = new Map<PayLineKind, number>();
  for (const l of lines) {
    if (SKIP.has(l.kind) || l.kind === "offset") continue;
    sums.set(l.kind, (sums.get(l.kind) ?? 0) + (l[col] ?? 0));
  }
  const sign = deductionSign(lines);
  const out: Amounts = {};
  for (const [kind, v] of sums) if (v !== 0) out[kind] = PLAIN.has(kind) ? Math.abs(v) : EARNINGS.has(kind) ? v : v * sign;
  return out;
}

/** True when a line of this period goes against its kind: pay taken back, or a deduction returned. */
function hasCorrection(lines: LineRow[]): boolean {
  const sign = deductionSign(lines);
  return lines.some((l) => !SKIP.has(l.kind) && l.kind !== "offset" && !PLAIN.has(l.kind) && (l.current_cents ?? 0) * (EARNINGS.has(l.kind) ? 1 : sign) < 0);
}

/** Labels of money that comes once, not with every paycheck. */
const ONE_TIME = /\bseed\b|\blump\b|one[- ]?time|sign[- ]?on|signing|relocation|severance/i;

/**
 * What the rest of the year repeats from the latest regular stub: all of it,
 * except employer HSA money and other earnings whose label says they come
 * once, unless the regular stub before it shows the same line.
 */
function repeating(lines: LineRow[], previous: LineRow[]): LineRow[] {
  const key = (l: LineRow) => `${l.kind}|${l.label.toLowerCase().trim()}`;
  const before = new Set(previous.filter((l) => l.current_cents).map(key));
  return lines.filter((l) => !((l.kind === "hsa_employer" || l.kind === "other_earnings") && ONE_TIME.test(l.label)) || before.has(key(l)));
}

function days(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

export function payFrequency(stubs: { pay_date: string; period_start: string | null; period_end: string | null }[]): PayFrequency {
  const dates = [...new Set(stubs.map((s) => s.pay_date))].sort();
  const gaps = dates.slice(1).map((d, i) => days(dates[i]!, d));
  let typical: number;
  if (gaps.length >= 2) {
    if (gaps.every((g) => g === 14)) return "biweekly";
    if (gaps.every((g) => g === 7)) return "weekly";
    typical = [...gaps].sort((a, b) => a - b)[Math.floor(gaps.length / 2)]!;
  } else {
    const s = stubs.find((x) => x.period_start && x.period_end);
    typical = s ? days(s.period_start!, s.period_end!) + 1 : 15;
  }
  if (typical <= 8) return "weekly";
  if (typical === 14) return "biweekly";
  if (typical <= 17) return "semimonthly";
  return "monthly";
}

const iso = (d: Date) => d.toISOString().slice(0, 10);

/** The business day on or before a date: payroll moves weekend pay dates earlier. */
function onOrBeforeWeekday(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() - 1);
  return iso(d);
}

/** Pay dates after `latest`, through December 31 of its year. */
export function remainingPayDates(latest: string, frequency: PayFrequency): string[] {
  const year = Number(latest.slice(0, 4));
  const end = `${year}-12-31`;
  const out: string[] = [];
  if (frequency === "weekly" || frequency === "biweekly") {
    const step = frequency === "weekly" ? 7 : 14;
    for (let d = addDays(latest, step); d <= end; d = addDays(d, step)) out.push(d);
    return out;
  }
  for (let m = 0; m < 12; m++) {
    const last = iso(new Date(Date.UTC(year, m + 1, 0)));
    const nominal = frequency === "semimonthly" ? [`${year}-${String(m + 1).padStart(2, "0")}-15`, last] : [last];
    for (const n of nominal) {
      const paid = onOrBeforeWeekday(n);
      if (paid > latest && n > latest) out.push(paid);
    }
  }
  return out;
}

/** Each person's pay this year, from the stubs on file. Empty when there are none. */
export async function payrollYears(db: SqlDriver, today: string): Promise<PayrollYear[]> {
  const year = Number(today.slice(0, 4));
  const stubs = await db.all<StubRow>(
    `SELECT p.id, p.person, pe.name AS person_name, p.employer, p.pay_date, p.period_start, p.period_end, p.federal_taxable_ytd_cents
     FROM paychecks p LEFT JOIN people pe ON pe.id = p.person
     WHERE p.pay_date BETWEEN ? AND ? ORDER BY p.pay_date`,
    [`${year}-01-01`, today],
  );
  if (stubs.length === 0) return [];
  const lines = await db.all<LineRow>(
    `SELECT l.paycheck_id, l.kind, l.label, l.current_cents, l.ytd_cents FROM paycheck_lines l
     JOIN paychecks p ON p.id = l.paycheck_id WHERE p.pay_date BETWEEN ? AND ?`,
    [`${year}-01-01`, today],
  );
  const linesOf = new Map<string, LineRow[]>();
  for (const l of lines) linesOf.set(l.paycheck_id, [...(linesOf.get(l.paycheck_id) ?? []), l]);
  // Two checks on one day: the one whose year to date is further along was printed last.
  const earnedYtd = new Map(stubs.map((s) => [s.id, (linesOf.get(s.id) ?? []).reduce((n, l) => n + (EARNINGS.has(l.kind) ? (l.ytd_cents ?? 0) : 0), 0)]));
  stubs.sort((a, b) => a.pay_date.localeCompare(b.pay_date) || earnedYtd.get(a.id)! - earnedYtd.get(b.id)!);

  const equity = await equityView(db, today);
  const grantOwner = new Map((await db.all<{ id: string; owner_id: string }>("SELECT id, owner_id FROM equity_grants")).map((g) => [g.id, g.owner_id]));

  const byPerson = new Map<string, StubRow[]>();
  for (const s of stubs) byPerson.set(s.person, [...(byPerson.get(s.person) ?? []), s]);
  const out: PayrollYear[] = [];
  for (const [person, own] of byPerson) {
    const employers = [...new Set(own.map((s) => s.employer))];
    // Year to date: each employer's latest stub, added up.
    const ytd: Amounts = {};
    let fedTaxable: number | null = 0;
    let rsuTaxOffset = 0;
    for (const emp of employers) {
      const latest = own.filter((s) => s.employer === emp).at(-1)!;
      for (const l of linesOf.get(latest.id) ?? []) {
        if (l.kind === "offset" && /stock|rsu/i.test(l.label) && /tax/i.test(l.label)) rsuTaxOffset += Math.abs(l.ytd_cents ?? 0);
      }
      for (const [k, v] of Object.entries(sumByKind(linesOf.get(latest.id) ?? [], "ytd_cents"))) ytd[k as PayLineKind] = (ytd[k as PayLineKind] ?? 0) + v;
      fedTaxable = fedTaxable !== null && latest.federal_taxable_ytd_cents !== null ? fedTaxable + latest.federal_taxable_ytd_cents : null;
    }
    // The rest of the year: the current employer's pay schedule and latest regular paycheck.
    const latest = own.at(-1)!;
    const current = own.filter((s) => s.employer === latest.employer);
    const frequency = payFrequency(current);
    const remaining = remainingPayDates(latest.pay_date, frequency);
    const regular = [...current].reverse().filter((s) => {
      const now = sumByKind(linesOf.get(s.id) ?? [], "current_cents");
      return (now.regular ?? 0) > 0 && !now.bonus && !now.stock;
    });
    // A correction belongs to its own paycheck, so a stub without one sets the pace when there is one.
    const clean = regular.find((s) => !hasCorrection(linesOf.get(s.id) ?? [])) ?? regular[0];
    const previous = clean && regular.find((s) => s.pay_date < clean.pay_date);
    const perPeriod = clean ? sumByKind(repeating(linesOf.get(clean.id) ?? [], previous ? (linesOf.get(previous.id) ?? []) : []), "current_cents") : {};
    // ESPP sale income comes with a sale, not with every paycheck.
    delete perPeriod.espp_income;
    const fullYear: Amounts = { ...ytd };
    for (const [k, v] of Object.entries(perPeriod)) fullYear[k as PayLineKind] = (fullYear[k as PayLineKind] ?? 0) + v * remaining.length;
    const rsuRest = rsuNotOnStubs(equity, grantOwner, person, year, latest.pay_date, get(ytd, "stock"));
    out.push({
      person,
      person_name: own.find((s) => s.person_name)?.person_name ?? null,
      year,
      employers,
      stubs: own.length,
      latest_pay_date: latest.pay_date,
      frequency,
      remaining_pay_dates: remaining,
      ytd,
      per_period: perPeriod,
      per_period_from: clean?.pay_date ?? null,
      full_year: fullYear,
      rsu_rest_of_year_cents: rsuRest,
      federal_taxable_ytd_cents: fedTaxable,
      rsu_tax_offset_ytd_cents: rsuTaxOffset,
    });
  }
  return out;
}

const get = (a: Amounts, ...kinds: PayLineKind[]) => kinds.reduce((n, k) => n + (a[k] ?? 0), 0);

/**
 * Stock income this year that no stub shows yet. A vest reaches the stub of
 * the next payday after it, so a vest on or after the latest stub's pay date
 * is still to come on a stub. Vests the export recorded count at their real
 * income; scheduled ones at the latest price. When the export has this
 * year's vests, they're checked against the stubs' total instead, so a vest
 * isn't counted twice whichever stub it landed on. An ESPP purchase is no
 * income: that comes when the shares are sold (`esppSales.ts`).
 */
function rsuNotOnStubs(equity: EquityView, grantOwner: Map<string, string>, person: string, year: number, latestPay: string, stubStockYtd: number): number {
  const inYear = (d: string) => d.startsWith(String(year));
  const own = equity.grants.filter((g) => g.kind === "rsu" && (grantOwner.get(g.id) ?? person) === person);
  const events = own.flatMap((g) => g.vest_events.filter((e) => inYear(e.date)));
  const lastEvent = events.map((e) => e.date).sort().at(-1) ?? null;
  const near = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) <= 5 * 86_400_000;
  // Scheduled vests the export hasn't recorded (yet), at the latest price.
  const unrecorded = own.flatMap((g) => g.vests.filter((v) => inYear(v.date) && !g.vest_events.some((e) => near(e.date, v.date))));
  const worth = (vs: typeof unrecorded) => vs.reduce((n, v) => n + (v.est_value_cents ?? 0), 0);
  if (!events.length) return worth(unrecorded.filter((v) => v.date >= latestPay));
  const yearTotal = events.reduce((n, e) => n + e.income_cents, 0) + worth(unrecorded.filter((v) => v.date > lastEvent!));
  return Math.max(0, yearTotal - stubStockYtd);
}

function split(p: PayrollYear, ...kinds: PayLineKind[]): Split {
  return { toDateCents: get(p.ytd, ...kinds), restOfYearCents: get(p.per_period, ...kinds) * p.remaining_pay_dates.length };
}

const firstName = (name: string | null, fallback: string) => (name ? name.split(/\s+/)[0]! : fallback);

/** The tax engine's earner, from a person's stubs. ESPP sale income goes to `esppIncomeCents` (no FICA on it). */
export function earnerFromPayroll(p: PayrollYear, birthYear: number | null): { earner: EarnerInput; esppIncomeCents: number; check: string } {
  const opt = (s: Split) => (s.toDateCents || s.restOfYearCents ? s : undefined);
  const earner: EarnerInput = {
    label: firstName(p.person_name, "Earner"),
    ...(birthYear ? { age: p.year - birthYear } : {}),
    // Imputed income (group life over $50k, disability) is wages for every tax.
    regularPay: split(p, "regular", "other_earnings", "imputed"),
    bonus: opt(split(p, "bonus")),
    rsuVests: opt({ toDateCents: get(p.ytd, "stock"), restOfYearCents: p.rsu_rest_of_year_cents }),
    traditional401k: opt(split(p, "401k_pretax")),
    roth401k: opt(split(p, "401k_roth")),
    afterTax401k: opt(split(p, "401k_aftertax")),
    employer401k: opt(split(p, "401k_match")),
    hsaPayroll: opt(split(p, "hsa")),
    hsaEmployer: opt(split(p, "hsa_employer")),
    otherPretax: opt(split(p, "health", "fsa")),
    federalWithholdingToDateCents: get(p.ytd, "federal_tax"),
    restOfYearRegularWithholdingCents: get(p.per_period, "federal_tax") * p.remaining_pay_dates.length,
  };
  for (const k of Object.keys(earner) as (keyof EarnerInput)[]) if (earner[k] === undefined) delete earner[k];
  const esppIncomeCents = get(p.ytd, "espp_income");
  // The stub's own federal taxable wages check the reading.
  const derived = get(p.ytd, "regular", "other_earnings", "imputed", "bonus", "stock", "espp_income") - get(p.ytd, "401k_pretax", "hsa", "health", "fsa");
  const check =
    p.federal_taxable_ytd_cents === null
      ? "The stubs don't print federal taxable wages, so the reading couldn't be checked."
      : derived === p.federal_taxable_ytd_cents
        ? "Matches the stub's federal taxable wages to the cent."
        : `Differs from the stub's federal taxable wages by $${(Math.abs(derived - p.federal_taxable_ytd_cents) / 100).toFixed(2)}.`;
  return { earner, esppIncomeCents, check };
}

/**
 * A year of saving, from this year's stubs: what went into the 401(k) (with
 * the match), the HSA (with the employer's), and the ESPP and RSU shares kept
 * after tax. Cash left in the bank isn't counted.
 */
export function savingsFromPayroll(years: PayrollYear[], rsuNetShare = 0.78): { savings: Balances; source: string } {
  const s: Balances = { taxableCents: 0, traditionalCents: 0, rothCents: 0, hsaCents: 0 };
  const parts: string[] = [];
  for (const p of years) {
    const f = p.full_year;
    s.traditionalCents += get(f, "401k_pretax", "401k_match");
    s.rothCents += get(f, "401k_roth", "401k_aftertax");
    s.hsaCents += get(f, "hsa", "hsa_employer");
    const stock = get(p.ytd, "stock");
    // Shares withheld for tax show up as the stub's tax offset; the rest were kept.
    const keptShare = stock > 0 && p.rsu_tax_offset_ytd_cents > 0 ? Math.max(0, 1 - p.rsu_tax_offset_ytd_cents / stock) : rsuNetShare;
    s.taxableCents += get(f, "espp") + Math.round((stock + p.rsu_rest_of_year_cents) * keptShare);
    parts.push(`${firstName(p.person_name, p.person)}: ${p.stubs} stubs through ${shortDay(p.latest_pay_date)}, plus ${p.remaining_pay_dates.length} more ${p.frequency} paychecks like the one on ${p.per_period_from ? shortDay(p.per_period_from) : "file"}`);
  }
  return {
    savings: s,
    source: `This year's pay stubs (${parts.join("; ")}): 401(k) pre-tax and match to traditional, Roth and after-tax 401(k) to Roth, HSA with the employer's share, ESPP and RSU shares kept after tax to taxable. Cash saved in the bank isn't counted.`,
  };
}

export interface PaycheckView {
  id: string;
  person: string;
  person_name: string | null;
  employer: string;
  pay_date: string;
  period_start: string | null;
  period_end: string | null;
  gross_cents: number;
  net_cents: number;
  federal_taxable_cents: number | null;
  deposit_mask: string | null;
  transaction_id: string | null;
  document_id: string | null;
}

export async function listPaychecks(db: SqlDriver, filter: { year?: number; person?: string } = {}): Promise<PaycheckView[]> {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (filter.year) {
    where.push("p.pay_date LIKE ?");
    args.push(`${filter.year}-%`);
  }
  if (filter.person) {
    where.push("p.person = ?");
    args.push(filter.person);
  }
  return db.all<PaycheckView>(
    `SELECT p.id, p.person, pe.name AS person_name, p.employer, p.pay_date, p.period_start, p.period_end, p.gross_cents, p.net_cents,
       p.federal_taxable_cents, p.deposit_mask, p.transaction_id, p.document_id
     FROM paychecks p LEFT JOIN people pe ON pe.id = p.person ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY p.pay_date DESC`,
    args,
  );
}

export async function paycheckLines(db: SqlDriver, id: string) {
  return db.all<{ section: string; label: string; kind: PayLineKind; current_cents: number | null; ytd_cents: number | null; hours: number | null; rate: number | null }>(
    "SELECT n, section, label, kind, current_cents, ytd_cents, hours, rate FROM paycheck_lines WHERE paycheck_id = ? ORDER BY n",
    [id],
  );
}
