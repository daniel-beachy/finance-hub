import type { SqlDriver, SqlValue } from "./db/driver.ts";
import { DEFAULT_OWNER_ID, getSetting } from "./db/seed.ts";
import { InvalidInput } from "./errors.ts";
import { cashFlowByMonth, shiftMonth } from "./insights.ts";
import {
  affordability,
  type AffordabilityInput,
  buyingCost,
  type BuyingInput,
  payoffVsInvest,
  type PayoffVsInvestInput,
  refinance,
  type RefinanceInput,
  rentVsBuy,
  type RentVsBuyInput,
} from "./projections/house.ts";
import { ESTIMATE_NOTICE } from "./projections/notice.ts";
import { shortDay } from "./util/money.ts";
import { earnerFromPayroll, payrollYears, savingsFromPayroll, type PayrollYear } from "./payroll.ts";
import { estimateSocialSecurity, fullRetirementAgeMonths, spousalFactor } from "./projections/socialSecurity.ts";
import {
  type Balances,
  DEFAULT_RETIREMENT_ASSUMPTIONS,
  earliestRetirementAge,
  projectRetirement,
  type RetirementInput,
  type SocialSecurityBenefit,
  type ReturnAssumption,
  simulateRetirement,
} from "./projections/retirement.ts";
import type { Adjustment } from "./tax/adjustments.ts";
import { computeFederalTax, type EarnerInput, type FederalTaxInput } from "./tax/federal.ts";
import { type FilingStatus, TAX_YEARS, taxParams } from "./tax/params.ts";
import { capitalGainsForTax, listTaxForms } from "./taxForms.ts";
import { type EsppSale, esppSales } from "./esppSales.ts";
import { noIncomeTaxState, STATE_TAX_NOT_MODELED, type StateTax } from "./tax/state.ts";
import { whatIfBonus, whatIfChange401k, whatIfSellLot } from "./tax/whatif.ts";
import { allocation, equityView, netWorthBreakdown } from "./wealth.ts";

/**
 * The Plan page and Claude's projection tools: what the engines need, read
 * from the database where the data has it and from a profile (settings key
 * `plan_profile`) where it doesn't. Pay stubs and the Social Security
 * Statement fill pay, withholding, savings, birth year, state and the benefit;
 * anything set in the profile wins over what the data says.
 */

export const PLAN_PROFILE_SETTING = "plan_profile";

/** The tax inputs that come from pay stubs, kept in the profile. */
export type TaxProfile = Omit<FederalTaxInput, "year" | "filingStatus" | "state" | "rounding">;

export interface PlanProfile {
  birth_year: number | null;
  filing_status: FilingStatus;
  /** Two-letter state code. */
  state: string | null;
  retirement_age: number;
  end_age: number;
  /** Yearly spending in retirement in today's dollars; null uses recent spending. */
  retirement_spending_cents: number | null;
  social_security: { annual_benefit_cents: number; start_age: number } | null;
  /** Age to claim Social Security when the benefit is estimated from the earnings record. */
  social_security_claim_age: number;
  /** Scale estimated benefits to what the trust fund can pay once it runs short (about 83% from 2034). */
  social_security_trust_fund_cut: boolean;
  /** Saved each year until retirement, by where it goes. A kind left out comes from the pay stubs, and null leaves them all to those. */
  annual_savings: Partial<Balances> | null;
  savings_growth: number;
  returns: {
    stocks: { realReturn: number; volatility: number };
    bonds: { realReturn: number; volatility: number };
    cash: { realReturn: number; volatility: number };
    inflation: number;
  };
  tax: TaxProfile | null;
  /**
   * Interest paid on student loans in one year, all loans together: no feed
   * says it until the lender's Form 1098-E in January. `qualified`: only for
   * education costs, and owed by the taxpayer or spouse. Counts for its year only.
   */
  student_loan_interest: { year: number; paid_cents: number; qualified: boolean; from_relative?: boolean; claimed_as_dependent?: boolean } | null;
}

const A = DEFAULT_RETIREMENT_ASSUMPTIONS;

export const DEFAULT_PLAN_PROFILE: PlanProfile = {
  birth_year: null,
  filing_status: "mfj",
  state: null,
  retirement_age: 60,
  end_age: A.endAge,
  retirement_spending_cents: null,
  social_security: null,
  social_security_claim_age: 67,
  social_security_trust_fund_cut: true,
  annual_savings: null,
  savings_growth: 0,
  returns: {
    stocks: { realReturn: A.stocks.realReturn, volatility: A.stocks.volatility },
    bonds: { realReturn: A.bonds.realReturn, volatility: A.bonds.volatility },
    cash: { realReturn: A.cash.realReturn, volatility: A.cash.volatility },
    inflation: A.inflation,
  },
  tax: null,
  student_loan_interest: null,
};

/**
 * States with no income tax on wages. Washington taxes large long-term
 * capital gains under a separate excise, which isn't modeled; the result
 * says so.
 */
export const NO_WAGE_TAX_STATES: Record<string, { name: string; note?: string }> = {
  AK: { name: "Alaska" },
  FL: { name: "Florida" },
  NV: { name: "Nevada" },
  NH: { name: "New Hampshire" },
  SD: { name: "South Dakota" },
  TN: { name: "Tennessee" },
  TX: { name: "Texas" },
  WA: { name: "Washington", note: "Washington's capital gains excise on large long-term gains isn't modeled." },
  WY: { name: "Wyoming" },
};

export function stateTaxFor(code: string | null): StateTax {
  if (!code) return STATE_TAX_NOT_MODELED;
  const upper = code.toUpperCase();
  const known = NO_WAGE_TAX_STATES[upper];
  if (known) {
    const base = noIncomeTaxState(upper, known.name);
    if (!known.note) return base;
    return { ...base, compute: (ctx) => ({ ...base.compute(ctx), notes: [...base.compute(ctx).notes, known.note!] }) };
  }
  return {
    code: upper,
    name: upper,
    compute: () => ({ code: upper, name: upper, taxCents: 0, notes: [`${upper} has a state income tax that isn't modeled; the estimate leaves it out.`] }),
  };
}

export async function getPlanProfile(db: SqlDriver): Promise<PlanProfile> {
  const saved = await getSetting<Partial<PlanProfile>>(db, PLAN_PROFILE_SETTING, {});
  const p = mergeProfile(DEFAULT_PLAN_PROFILE, saved);
  // "5%" once saved as null, which every sum reads as a return of 0.
  const d = DEFAULT_PLAN_PROFILE.returns;
  const rate = (k: "stocks" | "bonds" | "cash") => ({ realReturn: p.returns[k]?.realReturn ?? d[k].realReturn, volatility: p.returns[k]?.volatility ?? d[k].volatility });
  return { ...p, returns: { stocks: rate("stocks"), bonds: rate("bonds"), cash: rate("cash"), inflation: p.returns.inflation ?? d.inflation } };
}

/** A profile with a patch applied: nested `returns` merge, everything else replaces. */
export function mergeProfile(base: PlanProfile, patch: Partial<PlanProfile>): PlanProfile {
  const returns = patch.returns ? { ...base.returns, ...patch.returns } : base.returns;
  return { ...base, ...patch, returns };
}

const SAVINGS_KINDS = ["taxableCents", "traditionalCents", "rothCents", "hsaCents"] as const;
const SAVINGS_LABEL: Record<(typeof SAVINGS_KINDS)[number], string> = { taxableCents: "brokerage", traditionalCents: "pre-tax", rothCents: "Roth", hsaCents: "HSA" };

/** A real number between two others. A comparison alone lets null through as 0. */
const within = (v: unknown, low: number, high: number) => typeof v === "number" && v > low && v < high;

/** Checks a profile patch before it's saved. */
export function validateProfile(p: PlanProfile, thisYear: number): void {
  if (p.birth_year !== null && (!Number.isInteger(p.birth_year) || p.birth_year < 1900 || p.birth_year > thisYear)) throw new InvalidInput("birth_year must be a year like 1994");
  if (!["single", "mfj", "mfs", "hoh"].includes(p.filing_status)) throw new InvalidInput("filing_status must be single, mfj, mfs or hoh");
  if (p.state !== null && !/^[A-Za-z]{2}$/.test(p.state)) throw new InvalidInput("state must be a two-letter code");
  if (!Number.isInteger(p.retirement_age) || p.retirement_age < 30 || p.retirement_age > 90) throw new InvalidInput("retirement_age must be between 30 and 90");
  if (!Number.isInteger(p.end_age) || p.end_age <= p.retirement_age || p.end_age > 110) throw new InvalidInput("end_age must be after retirement_age and at most 110");
  const cents = (v: unknown, name: string) => {
    if (v !== null && v !== undefined && (!Number.isInteger(v) || (v as number) < 0)) throw new InvalidInput(`${name} must be whole cents, zero or more`);
  };
  cents(p.retirement_spending_cents, "retirement_spending_cents");
  if (p.social_security) {
    cents(p.social_security.annual_benefit_cents, "social_security.annual_benefit_cents");
    if (!Number.isInteger(p.social_security.start_age) || p.social_security.start_age < 62 || p.social_security.start_age > 70) throw new InvalidInput("social_security.start_age must be 62 to 70");
  }
  if (!Number.isInteger(p.social_security_claim_age) || p.social_security_claim_age < 62 || p.social_security_claim_age > 70) throw new InvalidInput("social_security_claim_age must be 62 to 70");
  if (typeof p.social_security_trust_fund_cut !== "boolean") throw new InvalidInput("social_security_trust_fund_cut must be true or false");
  if (p.annual_savings) for (const k of SAVINGS_KINDS) cents(p.annual_savings[k], `annual_savings.${k}`);
  for (const k of ["stocks", "bonds", "cash"] as const) {
    const r = p.returns[k];
    if (!within(r?.realReturn, -0.5, 0.5) || !(r.volatility === 0 || within(r.volatility, 0, 1))) throw new InvalidInput(`returns.${k} looks wrong: realReturn and volatility are fractions, like 0.05 and 0.17`);
  }
  if (!(p.returns.inflation === 0 || within(p.returns.inflation, -0.1, 0.5))) throw new InvalidInput("returns.inflation looks wrong: it's a fraction, like 0.025");
  const loan = p.student_loan_interest;
  if (loan) {
    if (!Number.isInteger(loan.year) || loan.year < 2000 || loan.year > thisYear) throw new InvalidInput("student_loan_interest.year must be the year the interest was paid");
    cents(loan.paid_cents ?? Number.NaN, "student_loan_interest.paid_cents");
    if (typeof loan.qualified !== "boolean") throw new InvalidInput("student_loan_interest.qualified must be true or false");
    for (const k of ["from_relative", "claimed_as_dependent"] as const) if (loan[k] !== undefined && typeof loan[k] !== "boolean") throw new InvalidInput(`student_loan_interest.${k} must be true or false`);
  }
  if (p.tax && !Array.isArray(p.tax.earners)) throw new InvalidInput("tax.earners must be a list of earners");
}

/** What the data says, for every profile fact it can fill. */
export interface DerivedFacts {
  birth_year: number | null;
  state: string | null;
  payroll: PayrollYear[];
  sources: Record<string, string>;
}

export async function derivedFacts(db: SqlDriver, today: string): Promise<DerivedFacts> {
  const sources: Record<string, string> = {};
  const people = await db.all<{ birth_date: string | null }>("SELECT birth_date FROM people WHERE id = ?", [DEFAULT_OWNER_ID]);
  const birth = people[0]?.birth_date ?? null;
  if (birth) sources.birth_year = `Birth date on the Social Security Statement (${birth.slice(0, 4)}).`;
  const work = await db.all<{ work_state: string | null; pay_date: string }>(
    "SELECT work_state, pay_date FROM paychecks WHERE work_state IS NOT NULL AND person = ? ORDER BY pay_date DESC LIMIT 1",
    [DEFAULT_OWNER_ID],
  );
  const state = work[0]?.work_state ?? null;
  if (state) sources.state = `Home address on the pay stub of ${work[0]!.pay_date} (${state}).`;
  return { birth_year: birth ? Number(birth.slice(0, 4)) : null, state, payroll: await payrollYears(db, today), sources };
}

/** Taxable interest and dividends over the year up to a day, scaled up where history is shorter than a year. */
export async function investmentIncome(db: SqlDriver, today: string): Promise<{ interestCents: number; ordinaryDividendsCents: number; qualifiedDividendsCents: number; source: string } | null> {
  const from = shiftMonth(today.slice(0, 7), -12) + today.slice(7);
  // History shorter than a year is scaled up to one (from at least a month of it).
  const scale = async (firstSql: string, amountSql: string, args: SqlValue[]) => {
    const [row] = await db.all<{ cents: number | null; first: string | null }>(`SELECT (${amountSql}) AS cents, (SELECT MIN(d) FROM (${firstSql})) AS first`, args);
    if (!row?.cents || !row.first) return { cents: 0, days: 0 };
    const start = row.first > from ? row.first : from;
    const days = Math.max(30, Math.round((Date.parse(today) - Date.parse(start)) / 86_400_000));
    return { cents: Math.round(days < 360 ? (row.cents * 365) / days : row.cents), days };
  };
  // Bank interest: transactions categorized Interest on bank and taxable accounts.
  const interest = await scale(
    "SELECT MIN(t.posted_date) AS d FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE a.tax_treatment IN ('none', 'taxable') AND a.type = 'depository'",
    `SELECT SUM(t.amount_cents) FROM transactions t JOIN accounts a ON a.id = t.account_id
     WHERE t.removed_at IS NULL AND t.category_id = 'income.interest' AND a.tax_treatment IN ('none', 'taxable') AND t.posted_date > ? AND t.posted_date <= ?`,
    [from, today],
  );
  const invInterest = await scale(
    "SELECT MIN(i.date) AS d FROM investment_transactions i JOIN accounts a ON a.id = i.account_id WHERE i.removed_at IS NULL AND a.tax_treatment = 'taxable'",
    `SELECT SUM(i.amount_cents) FROM investment_transactions i JOIN accounts a ON a.id = i.account_id WHERE i.removed_at IS NULL AND i.subtype = 'interest' AND a.tax_treatment = 'taxable' AND i.date > ? AND i.date <= ?`,
    [from, today],
  );
  const dividends = await scale(
    "SELECT MIN(i.date) AS d FROM investment_transactions i JOIN accounts a ON a.id = i.account_id WHERE i.removed_at IS NULL AND a.tax_treatment = 'taxable'",
    `SELECT SUM(i.amount_cents) FROM investment_transactions i JOIN accounts a ON a.id = i.account_id WHERE i.removed_at IS NULL AND i.subtype = 'dividend' AND a.tax_treatment = 'taxable' AND i.date > ? AND i.date <= ?`,
    [from, today],
  );
  const qualified = await scale(
    "SELECT MIN(i.date) AS d FROM investment_transactions i JOIN accounts a ON a.id = i.account_id WHERE i.removed_at IS NULL AND a.tax_treatment = 'taxable'",
    `SELECT SUM(i.amount_cents) FROM investment_transactions i JOIN accounts a ON a.id = i.account_id LEFT JOIN securities s ON s.id = i.security_id
     WHERE i.removed_at IS NULL AND i.subtype = 'dividend' AND a.tax_treatment = 'taxable' AND i.date > ? AND i.date <= ? AND COALESCE(s.asset_class, 'us_stock') NOT IN ('bond', 'cash')`,
    [from, today],
  );
  if (!interest.cents && !invInterest.cents && !dividends.cents) return null;
  const covered = Math.max(interest.days, dividends.days);
  return {
    interestCents: Math.max(0, interest.cents + invInterest.cents),
    ordinaryDividendsCents: Math.max(0, dividends.cents),
    qualifiedDividendsCents: Math.max(0, qualified.cents),
    source: `Interest on bank accounts and dividends in taxable accounts over the last ${covered >= 365 ? "12 months" : `${covered} days, scaled to a year`}; dividends from stock funds count as qualified.`,
  };
}

/** What the trust fund can pay once it runs short, from SSA's Trustees Report (the retirement and disability funds together). */
const TRUST_FUND = { year: 2034, share: 0.83 };

/** Social Security for the household, from the earnings record, or null when there isn't one. */
export async function socialSecurityDefault(
  db: SqlDriver,
  today: string,
  p: PlanProfile,
  facts: DerivedFacts,
): Promise<{ benefit: SocialSecurityBenefit; source: string; estimate: ReturnType<typeof estimateSocialSecurity> } | null> {
  const birthYear = p.birth_year ?? facts.birth_year;
  if (!birthYear) return null;
  const rows = await db.all<{ year: number; ss_cents: number }>("SELECT year, ss_cents FROM ss_earnings WHERE person = ? ORDER BY year", [DEFAULT_OWNER_ID]);
  const year = Number(today.slice(0, 4));
  const earnings = rows.map((r) => ({ year: r.year, cents: r.ss_cents }));
  // This year from the stubs: Social Security tax withheld, at 6.2%, through December.
  const pay = facts.payroll.find((x) => x.person === DEFAULT_OWNER_ID);
  let thisYearNote = "";
  if (pay && !earnings.some((e) => e.year === year)) {
    const tax = (pay.ytd.ss_tax ?? 0) + (pay.per_period.ss_tax ?? 0) * pay.remaining_pay_dates.length;
    if (tax > 0) {
      earnings.push({ year, cents: Math.round(tax / 0.062) });
      thisYearNote = ` ${year} from the pay stubs' Social Security tax ($${Math.round(tax / 0.062 / 100).toLocaleString("en-US")} of wages).`;
    }
  }
  if (earnings.length === 0) return null;
  const est = estimateSocialSecurity({ birthYear, earnings, stopWorkingAge: p.retirement_age, claimAge: p.social_security_claim_age, thisYear: year });
  if (!est.eligible) return null;
  let annual = est.annualCents;
  const parts = [`Your benefit at ${est.claimAge}: $${Math.round(est.monthlyCents / 100).toLocaleString("en-US")}/month from ${rows.length} years on the Social Security Statement.${thisYearNote} ${est.notes.join(" ")}`.trim()];
  // A spouse with no record of their own here gets the spousal benefit: up to half of the worker's at full retirement age.
  const spouse = p.filing_status === "mfj" ? await db.all<{ id: string; name: string }>("SELECT id, name FROM owners WHERE id != ? LIMIT 1", [DEFAULT_OWNER_ID]) : [];
  if (spouse[0]) {
    const own = await db.all<{ n: number }>("SELECT count(*) AS n FROM ss_earnings WHERE person = ?", [spouse[0].id]);
    if (!own[0]?.n) {
      const fra = fullRetirementAgeMonths(birthYear);
      const spousal = Math.floor((est.piaMonthlyCents / 100) * spousalFactor(Math.min(est.claimAge * 12, fra), fra)) * 1200;
      annual += spousal;
      parts.push(`${spouse[0].name}: a spousal benefit of $${Math.round(spousal / 1200).toLocaleString("en-US")}/month (half of yours at full retirement age) until their own Social Security Statement is imported; assumed to start the same year.`);
    }
  }
  let cut: SocialSecurityBenefit["cut"];
  if (p.social_security_trust_fund_cut) {
    const share = `${Math.round(TRUST_FUND.share * 100)}%`;
    if (birthYear + est.claimAge >= TRUST_FUND.year) {
      annual = Math.round(annual * TRUST_FUND.share);
      parts.push(`Cut to ${share}: what the trust fund can pay from ${TRUST_FUND.year} unless Congress acts (turn this off in the profile).`);
    } else {
      // Paid in full until the fund runs short: the cut reaches people already claiming too.
      cut = { fromAge: TRUST_FUND.year - birthYear, share: TRUST_FUND.share };
      parts.push(`Paid in full at first, then ${share} from ${TRUST_FUND.year}: what the trust fund can pay unless Congress acts (turn this off in the profile).`);
    }
  }
  return { benefit: { annualBenefitCents: annual, startAge: est.claimAge, ...(cut ? { cut } : {}) }, source: `${parts.join(" ")} Today's dollars.`, estimate: est };
}

/** The Social Security picture for the Claude tool and the Plan page: claiming ages side by side, plus the statement's other benefits. */
export async function socialSecurityView(db: SqlDriver, today: string, options: { stopWorkingAge?: number } = {}) {
  const p = await getPlanProfile(db);
  const facts = await derivedFacts(db, today);
  const profile = { ...p, retirement_age: options.stopWorkingAge ?? p.retirement_age };
  const byAge: { claim_age: number; household_annual_cents: number; yours_monthly_cents: number; from_2034_annual_cents?: number }[] = [];
  let detail: Awaited<ReturnType<typeof socialSecurityDefault>> = null;
  for (const age of [62, 63, 64, 65, 66, 67, 68, 69, 70]) {
    const r = await socialSecurityDefault(db, today, { ...profile, social_security_claim_age: age }, facts);
    if (!r) continue;
    byAge.push({ claim_age: age, household_annual_cents: r.benefit.annualBenefitCents, yours_monthly_cents: r.estimate.monthlyCents, ...(r.benefit.cut ? { from_2034_annual_cents: Math.round(r.benefit.annualBenefitCents * r.benefit.cut.share) } : {}) });
    if (age === p.social_security_claim_age) detail = r;
  }
  const people = await db.all<{ data: string | null }>("SELECT data FROM people WHERE id = ?", [DEFAULT_OWNER_ID]);
  const statement = people[0]?.data ? ((JSON.parse(people[0].data) as { ss_statement?: unknown }).ss_statement ?? null) : null;
  const earnings = await db.all<{ year: number; ss_cents: number; medicare_cents: number | null }>("SELECT year, ss_cents, medicare_cents FROM ss_earnings WHERE person = ? ORDER BY year", [DEFAULT_OWNER_ID]);
  return {
    used_in_plan: p.social_security ? { entered: p.social_security } : detail ? { estimated: detail.benefit, source: detail.source, estimate: detail.estimate } : null,
    by_claim_age: byAge,
    trust_fund_cut_applied: p.social_security_trust_fund_cut,
    statement,
    earnings,
    notice: ESTIMATE_NOTICE,
  };
}

export interface RetirementDefaults {
  input: RetirementInput;
  /** Inputs the engine needs that nothing supplied yet; the result is unreliable until they're filled. */
  missing: string[];
  /** Where each default came from. */
  sources: Record<string, string>;
  /** What the data alone says for figures the profile can replace; null where it says nothing. */
  from_data: { annualSavings: Balances | null; retirementSpendingCents: number | null };
}

/** Yearly spending from the complete months on file, up to the last 12, and which months it used. */
export async function recentSpending(db: SqlDriver, today: string): Promise<{ annual_cents: number; months: string[] } | null> {
  const first = await db.all<{ d: string | null }>("SELECT MIN(posted_date) AS d FROM transactions WHERE removed_at IS NULL");
  const start = first[0]?.d;
  if (!start) return null;
  // The first month is partial (history starts mid-month), and so is this one.
  const from = shiftMonth(start.slice(0, 7), 1);
  const to = shiftMonth(today.slice(0, 7), -1);
  if (from > to) return null;
  const months = (await cashFlowByMonth(db, from > shiftMonth(to, -11) ? from : shiftMonth(to, -11), to)).filter((m) => m.spending_cents > 0);
  if (months.length === 0) return null;
  const total = months.reduce((n, m) => n + m.spending_cents, 0);
  return { annual_cents: Math.round((total / months.length) * 12), months: months.map((m) => m.month) };
}

/** The estimated benefit for every retirement age the search may try. */
async function benefitsByRetirementAge(db: SqlDriver, today: string, p: PlanProfile, facts: DerivedFacts, input: RetirementInput): Promise<(age: number) => SocialSecurityBenefit | undefined> {
  const byAge = new Map<number, SocialSecurityBenefit | undefined>();
  for (let age = input.currentAge; age < input.endAge; age++) byAge.set(age, (await socialSecurityDefault(db, today, { ...p, retirement_age: age }, facts))?.benefit);
  return (age) => byAge.get(age);
}

export async function retirementDefaults(db: SqlDriver, today: string, profile?: PlanProfile, derived?: DerivedFacts): Promise<RetirementDefaults> {
  const p = profile ?? (await getPlanProfile(db));
  const facts = derived ?? (await derivedFacts(db, today));
  const missing: string[] = [];
  const sources: Record<string, string> = {};
  const nw = await netWorthBreakdown(db, today);
  const bucket = (name: string) => nw.buckets.find((b) => b.bucket === name)?.cents ?? 0;
  const balances: Balances = { taxableCents: bucket("taxable"), traditionalCents: bucket("traditional"), rothCents: bucket("roth"), hsaCents: bucket("hsa") };
  sources.balances = "Today's net worth buckets (taxable, traditional, Roth, HSA). Cash in bank accounts, property and unvested RSUs are left out.";

  const alloc = await allocation(db);
  const share = (keys: string[]) => alloc.by_asset_class.filter((s) => keys.includes(s.key)).reduce((n, s) => n + s.value_cents, 0);
  const total = alloc.by_asset_class.reduce((n, s) => n + s.value_cents, 0);
  const stocks = share(["us_stock", "intl_stock", "real_estate", "other"]);
  const bonds = share(["bond"]);
  const cash = share(["cash"]);
  const w = total > 0 ? { stocks: stocks / total, bonds: bonds / total, cash: cash / total } : { stocks: 0.9, bonds: 0.1, cash: 0 };
  const assetClasses: ReturnAssumption[] = [
    { name: "Stocks", weight: w.stocks, ...p.returns.stocks },
    { name: "Bonds", weight: w.bonds, ...p.returns.bonds },
    { name: "Cash", weight: w.cash, ...p.returns.cash },
  ].filter((c) => c.weight > 0);
  sources.assetClasses = total > 0 ? "The mix of positions on the Investments page; other and real estate count as stocks." : "No positions on file: assumed 90% stocks, 10% bonds.";

  const taxable = alloc.positions.filter((x) => x.tax_treatment === "taxable");
  const basis = taxable.reduce((n, x) => n + (x.cost_basis_cents ?? x.value_cents), 0);
  const taxableHeld = taxable.reduce((n, x) => n + x.value_cents, 0);
  const taxableBasisCents = balances.taxableCents > 0 && taxableHeld > 0 ? Math.round(basis * (balances.taxableCents / taxableHeld)) : balances.taxableCents;
  sources.taxableBasisCents = "Cost basis of taxable positions (value where the basis is unknown), scaled to the taxable balance.";

  let spending = p.retirement_spending_cents;
  const recent = await recentSpending(db, today);
  if (spending === null) {
    if (recent) {
      spending = recent.annual_cents;
      sources.retirementSpendingCents = `Average spending over ${recent.months.length} complete month${recent.months.length === 1 ? "" : "s"} on file (${recent.months[0]} to ${recent.months.at(-1)}), times 12.`;
    } else {
      spending = 0;
      missing.push("retirement_spending_cents");
    }
  } else sources.retirementSpendingCents = "Entered in the profile.";

  const year = Number(today.slice(0, 4));
  let currentAge = 40;
  const birthYear = p.birth_year ?? facts.birth_year;
  if (birthYear) currentAge = year - birthYear;
  else missing.push("birth_year");
  sources.birthYear = p.birth_year ? "Entered in the profile." : (facts.sources.birth_year ?? "Not known yet.");
  const stubs = facts.payroll.length ? savingsFromPayroll(facts.payroll) : null;
  const entered = SAVINGS_KINDS.filter((k) => p.annual_savings?.[k] != null);
  const annualSavings: Balances = { ...(stubs?.savings ?? { taxableCents: 0, traditionalCents: 0, rothCents: 0, hsaCents: 0 }) };
  for (const k of entered) annualSavings[k] = p.annual_savings![k]!;
  if (entered.length === SAVINGS_KINDS.length) sources.annualSavings = "Entered in the profile.";
  else if (entered.length) sources.annualSavings = `Entered in the profile: ${entered.map((k) => SAVINGS_LABEL[k]).join(", ")}. ${stubs ? `The rest: ${stubs.source}` : "The rest counts as nothing until there's a pay stub."}`;
  else if (stubs) sources.annualSavings = stubs.source;
  else missing.push("annual_savings");
  let socialSecurity = p.social_security ? { annualBenefitCents: p.social_security.annual_benefit_cents, startAge: p.social_security.start_age } : undefined;
  if (socialSecurity) sources.socialSecurity = "Entered in the profile.";
  else {
    const ss = await socialSecurityDefault(db, today, p, facts);
    if (ss) {
      socialSecurity = ss.benefit;
      sources.socialSecurity = ss.source;
    } else sources.socialSecurity = "No Social Security Statement imported yet, so no benefit is counted. Download it from ssa.gov/myaccount into Downloads.";
  }
  const taxYear = TAX_YEARS.includes(year) ? year : Math.max(...TAX_YEARS);

  return {
    input: {
      currentAge,
      retirementAge: Math.max(p.retirement_age, currentAge),
      endAge: p.end_age,
      filingStatus: p.filing_status,
      taxYear,
      balances,
      taxableBasisCents,
      annualSavings,
      savingsGrowth: p.savings_growth,
      retirementSpendingCents: spending,
      socialSecurity,
      assetClasses,
      inflation: p.returns.inflation,
    },
    missing,
    sources,
    from_data: { annualSavings: stubs?.savings ?? null, retirementSpendingCents: recent?.annual_cents ?? null },
  };
}

export interface TaxDefaults {
  input: FederalTaxInput | null;
  missing: string[];
  sources: Record<string, string>;
}

export async function taxDefaults(db: SqlDriver, today: string, profile?: PlanProfile, derived?: DerivedFacts): Promise<TaxDefaults> {
  const p = profile ?? (await getPlanProfile(db));
  const facts = derived ?? (await derivedFacts(db, today));
  const year = Number(today.slice(0, 4));
  const sources: Record<string, string> = {};
  const missing: string[] = [];
  if (!TAX_YEARS.includes(year)) missing.push(`tax parameters for ${year}`);
  let tax: TaxProfile | null = p.tax && p.tax.earners.length ? p.tax : null;
  const entered = tax !== null;
  let esppSold = 0;
  if (tax) sources.earners = "Entered in the profile from pay stubs.";
  else if (facts.payroll.length) {
    const birthYear = p.birth_year ?? facts.birth_year;
    const built = facts.payroll.map((x) => ({ x, ...earnerFromPayroll(x, x.person === DEFAULT_OWNER_ID ? birthYear : null) }));
    const espp = built.reduce((n, b) => n + b.esppIncomeCents, 0);
    esppSold = espp;
    tax = { earners: built.map((b) => b.earner), ...(espp ? { otherOrdinaryIncomeCents: espp } : {}) };
    sources.earners = built
      .map((b) => `${b.earner.label}: ${b.x.stubs} pay stubs through ${shortDay(b.x.latest_pay_date)}; the rest of the year is ${b.x.remaining_pay_dates.length} more ${b.x.frequency} paychecks like ${b.x.per_period_from ? `the one on ${shortDay(b.x.per_period_from)}` : "the latest"}${b.x.rsu_rest_of_year_cents ? ", plus RSU vests left this year" : ""}. ${b.check}`)
      .join(" ");
    if (espp) sources.otherOrdinaryIncomeCents = "ESPP shares sold early (disqualifying dispositions), from the pay stubs.";
    const income = await investmentIncome(db, today);
    if (income) {
      tax = { ...tax, interestCents: income.interestCents, ordinaryDividendsCents: income.ordinaryDividendsCents, qualifiedDividendsCents: income.qualifiedDividendsCents };
      sources.interestCents = income.source;
    }
  }
  if (!tax) {
    missing.push("pay stubs for this year (or tax.earners in the profile)");
    return { input: null, missing, sources };
  }
  // Gains realized this year and any loss carried in, from the broker's forms, unless entered in the profile.
  if (tax.shortTermGainsCents === undefined && tax.longTermGainsCents === undefined) {
    const limit = taxParams(TAX_YEARS.includes(year) ? year : Math.max(...TAX_YEARS)).capitalLossLimit[p.filing_status] * 100;
    const espp = !tax.esppDispositions && (!entered || tax.otherOrdinaryIncomeCents === undefined) ? await esppForTax(db, year, esppSold) : null;
    if (espp) {
      const { esppDispositions, otherOrdinaryIncomeCents } = espp;
      tax = { ...tax, ...(esppDispositions.length ? { esppDispositions } : {}), ...(otherOrdinaryIncomeCents ? { otherOrdinaryIncomeCents } : { otherOrdinaryIncomeCents: undefined }) };
      if (!otherOrdinaryIncomeCents) delete sources.otherOrdinaryIncomeCents;
      if (espp.source) sources.esppSales = espp.source;
      if (espp.incomplete) missing.push("espp_prices");
    }
    const gains = await capitalGainsForTax(db, year, limit, espp ? espp.inFormsCents : esppSold, espp?.inFormsLongCents);
    if (gains) {
      tax = { ...tax, shortTermGainsCents: gains.short_term_cents, longTermGainsCents: gains.long_term_cents };
      sources.capitalGains = gains.source;
    }
  }
  // Gifts recorded this year, unless entered in the profile. An employer's match is never the giver's.
  if (tax.charitableCashCents === undefined) {
    const given = await giftsGiven(db, year, p.filing_status);
    if (given > 0) {
      tax = { ...tax, charitableCashCents: given };
      sources.charitableCashCents = `Gifts recorded on the Documents page for ${year}, counted as cash to charities that qualify.`;
    }
  }
  const loan = p.student_loan_interest;
  if (loan?.year === year && !tax.adjustments) {
    tax = { ...tax, adjustments: [{ kind: "student_loan_interest", paidCents: loan.paid_cents, qualified: loan.qualified, fromRelative: loan.from_relative, claimedAsDependent: loan.claimed_as_dependent }] };
    sources.studentLoanInterest = "Entered in the profile.";
  }
  const state = p.state ?? facts.state;
  if (!state) missing.push("state");
  const earners: EarnerInput[] = tax.earners.map((e) => ({ ...e }));
  // RSU vests still to come this year, at the latest price, for the first earner if none were entered (pay stubs bring their own).
  if (earners[0] && !earners[0].rsuVests && entered) {
    const { grants } = await equityView(db, today);
    const rest = grants.flatMap((g) => (g.kind === "rsu" ? g.vests : [])).filter((v) => v.date.startsWith(String(year)) && v.date > today).reduce((n, v) => n + (v.est_value_cents ?? 0), 0);
    if (rest > 0) {
      earners[0].rsuVests = { toDateCents: 0, restOfYearCents: rest };
      sources.rsuVests = `Vests left in ${year} from the RSU grants at the latest price, for ${earners[0].label}. Vests so far this year aren't counted unless entered.`;
    }
  }
  // Withholding from the paychecks still to come, at the pace so far, where it wasn't entered.
  const paced: string[] = [];
  for (const e of earners) {
    if (e.restOfYearRegularWithholdingCents !== undefined || e.regularPay.restOfYearCents <= 0) continue;
    const paidSoFar = e.regularPay.toDateCents + (e.bonus?.toDateCents ?? 0) + (e.rsuVests?.toDateCents ?? 0);
    if (paidSoFar <= 0 || e.federalWithholdingToDateCents <= 0) continue;
    e.restOfYearRegularWithholdingCents = Math.round((e.federalWithholdingToDateCents / paidSoFar) * e.regularPay.restOfYearCents);
    paced.push(e.label);
  }
  if (paced.length) sources.restOfYearRegularWithholdingCents = `Withholding from the remaining paychecks for ${paced.join(" and ")} assumed at the same share of pay as so far this year.`;
  sources.state = p.state ? `Entered in the profile (${p.state.toUpperCase()}).` : (facts.sources.state ?? "No state set.");
  const input: FederalTaxInput = { ...tax, earners, year: TAX_YEARS.includes(year) ? year : Math.max(...TAX_YEARS), filingStatus: p.filing_status, state: stateTaxFor(state) };
  if (!input.adjustments && (await owesStudentLoan(db))) {
    // Only worth asking for when some of it would count at this income.
    const most: Adjustment = { kind: "student_loan_interest", paidCents: taxParams(input.year).studentLoanInterest.max * 100, qualified: true };
    if (computeFederalTax({ ...input, adjustments: [most] }).adjustments[0]!.allowedCents > 0) missing.push("student_loan_interest");
  }
  return {
    input,
    missing,
    sources,
  };
}

/**
 * This year's ESPP sales for the tax estimate, each counted once. Payroll may
 * have put the income from a sale on a pay stub already, and a broker's tax
 * summary may have its gain already (measured from the price paid, so it
 * repeats the income). Only sales no form covers go in as sales.
 */
async function esppForTax(db: SqlDriver, year: number, onStubsCents: number) {
  const { sales, incomplete } = await esppSales(db, year);
  if (!sales.length && !incomplete.length) return null;
  const forms = (await listTaxForms(db, { year })).filter((f) => f.form === "1099" || f.form === "tax_summary");
  const inForms = (s: EsppSale) => forms.some((f) => f.account_id === s.account_id && (!f.as_of || s.sale.saleDate <= f.as_of));
  const pay = (list: EsppSale[]) => list.reduce((n, s) => n + s.result.ordinaryIncomeCents, 0);
  const covered = sales.filter(inForms);
  const open = sales.filter((s) => !inForms(s));
  const all = Math.max(onStubsCents, pay(sales));
  const gain = sales.reduce((n, s) => n + s.result.capitalGainCents, 0);
  const usd = (c: number) => `${c < 0 ? "-" : ""}$${(Math.abs(c) / 100).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
  return {
    esppDispositions: open.map((s) => s.sale),
    otherOrdinaryIncomeCents: all - pay(open),
    inFormsCents: all - pay(sales) + pay(covered),
    inFormsLongCents: pay(covered.filter((s) => s.result.longTerm)),
    incomplete: incomplete.length > 0,
    source: [
      sales.length ? `${sales.length} sale${sales.length === 1 ? "" : "s"} of ESPP shares this year, first in first out: ${usd(pay(sales))} counts as pay and ${usd(gain)} as ${gain < 0 ? "a loss" : "gain"}.` : "",
      ...incomplete.map((x) => x.text),
    ]
      .filter(Boolean)
      .join(" "),
  };
}

/** What a return's own gifts come to: everyone's on a joint return, one person's otherwise. */
export async function giftsGiven(db: SqlDriver, year: number, status: FilingStatus): Promise<number> {
  const [row] = await db.all<{ cents: number | null }>(`SELECT SUM(amount_cents) AS cents FROM gifts WHERE date BETWEEN ? AND ?${status === "mfj" ? "" : " AND person = ?"}`, [
    `${year}-01-01`,
    `${year}-12-31`,
    ...(status === "mfj" ? [] : [DEFAULT_OWNER_ID]),
  ]);
  return row?.cents ?? 0;
}

const owesStudentLoan = async (db: SqlDriver) => (await db.all("SELECT 1 FROM accounts WHERE type = 'loan' AND LOWER(COALESCE(subtype, '')) = 'student' AND closed_at IS NULL LIMIT 1")).length > 0;

export const PROJECTION_KINDS = [
  "tax",
  "tax_whatif",
  "retirement",
  "retirement_earliest",
  "house_cost",
  "house_affordability",
  "rent_vs_buy",
  "payoff_vs_invest",
  "refinance",
] as const;
export type ProjectionKind = (typeof PROJECTION_KINDS)[number];

/** Which `scenarios.kind` a projection is saved under. */
export function scenarioKindOf(kind: ProjectionKind): "tax" | "retirement" | "house" {
  return kind.startsWith("tax") ? "tax" : kind.startsWith("retirement") ? "retirement" : "house";
}

export interface ProjectionRun {
  kind: ProjectionKind;
  /** The inputs the engine ran on, after defaults and overrides. */
  inputs: unknown;
  result: unknown;
  missing: string[];
  sources: Record<string, string>;
  notice: string;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Overrides replace the defaults; nested objects (balances, savings) merge one level deep. */
function overlay<T>(base: T, over: Obj | undefined): T {
  if (!over) return base;
  const out: Obj = { ...(base as Obj) };
  for (const [k, v] of Object.entries(over)) out[k] = isObj(v) && isObj(out[k]) ? { ...(out[k] as Obj), ...v } : v;
  return out as T;
}

function need<T>(o: Obj | undefined, keys: string[], kind: string): T {
  const missing = keys.filter((k) => o?.[k] === undefined);
  if (missing.length) throw new InvalidInput(`${kind} needs ${missing.join(", ")}`);
  return o as T;
}

/** A count of years or months: with none there's nothing to work out. */
function whole<T>(o: T, key: keyof T & string, max: number): T {
  const v = o[key];
  if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > max) throw new InvalidInput(`${key} must be a whole number from 1 to ${max}`);
  return o;
}

/**
 * Run one engine. Tax and retirement start from what the database and the
 * profile supply, with `overrides` on top; house kinds take their inputs in
 * `overrides` (affordability defaults income from the tax profile).
 */
export async function runProjection(db: SqlDriver, today: string, kind: ProjectionKind, overrides: Obj = {}, options: { seed?: number; runs?: number } = {}): Promise<ProjectionRun> {
  if (!PROJECTION_KINDS.includes(kind)) throw new InvalidInput(`kind must be one of ${PROJECTION_KINDS.join(", ")}`);
  if (kind === "tax" || kind === "tax_whatif") {
    const d = await taxDefaults(db, today);
    if (!d.input) throw new InvalidInput(`The tax estimate needs ${d.missing.join(" and ")}. Enter them on the Plan page or with set_plan_profile.`);
    const { whatif, ...rest } = overrides as Obj & { whatif?: Obj };
    const input = overlay(d.input, rest);
    if (kind === "tax") return { kind, inputs: { ...input, state: input.state?.code }, result: computeFederalTax(input), missing: d.missing, sources: d.sources, notice: ESTIMATE_NOTICE };
    if (!isObj(whatif) || typeof whatif.type !== "string") throw new InvalidInput("tax_whatif needs whatif: { type: sell_lot | change_401k | bonus, ... }");
    const result =
      whatif.type === "sell_lot"
        ? whatIfSellLot(input, need(whatif, ["proceedsCents", "basisCents", "longTerm"], "sell_lot"))
        : whatif.type === "change_401k"
          ? whatIfChange401k(input, whatif as { earner?: number; traditionalRestOfYearCents?: number; rothRestOfYearCents?: number })
          : whatif.type === "bonus"
            ? whatIfBonus(input, need(whatif, ["amountCents"], "bonus"))
            : (() => {
                throw new InvalidInput("whatif.type must be sell_lot, change_401k or bonus");
              })();
    return { kind, inputs: { ...input, state: input.state?.code, whatif }, result, missing: d.missing, sources: d.sources, notice: ESTIMATE_NOTICE };
  }
  if (kind === "retirement" || kind === "retirement_earliest") {
    const profile = await getPlanProfile(db);
    const facts = await derivedFacts(db, today);
    // An estimated benefit depends on how long one works, so it follows the retirement age being tried.
    const estimated = !profile.social_security && overrides.socialSecurity === undefined;
    const tried = typeof overrides.retirementAge === "number" && estimated ? { ...profile, retirement_age: overrides.retirementAge } : profile;
    const d = await retirementDefaults(db, today, tried, facts);
    // A benefit given with the run is taken as given, without the trust-fund cut.
    if (overrides.socialSecurity !== undefined && d.input.socialSecurity?.cut) d.input.socialSecurity = { annualBenefitCents: d.input.socialSecurity.annualBenefitCents, startAge: d.input.socialSecurity.startAge };
    const input = overlay(d.input, overrides);
    const mc = { seed: options.seed ?? 1, runs: options.runs ?? 1000 };
    const result =
      kind === "retirement"
        ? { deterministic: projectRetirement(input), monteCarlo: simulateRetirement(input, mc) }
        : earliestRetirementAge(input, {
            ...mc,
            target: typeof overrides.target === "number" ? overrides.target : 0.9,
            ...(estimated ? { socialSecurityAt: await benefitsByRetirementAge(db, today, profile, facts, input) } : {}),
          });
    return { kind, inputs: input, result, missing: d.missing, sources: d.sources, notice: ESTIMATE_NOTICE };
  }
  const sources: Record<string, string> = {};
  const housing = (o: Obj) => need<BuyingInput>(o, ["priceCents", "downPaymentCents", "annualRate", "propertyTaxRate", "insuranceAnnualCents"], kind);
  let inputs: unknown = overrides;
  let result: unknown;
  switch (kind) {
    case "house_cost":
      result = buyingCost(housing(overrides));
      break;
    case "house_affordability": {
      const o = { ...overrides };
      if (o.grossMonthlyIncomeCents === undefined) {
        const t = await taxDefaults(db, today);
        const pay = t.input?.earners.reduce((n, e) => n + e.regularPay.toDateCents + e.regularPay.restOfYearCents, 0) ?? 0;
        if (pay > 0) {
          o.grossMonthlyIncomeCents = Math.round(pay / 12);
          sources.grossMonthlyIncomeCents = "This year's regular pay from the tax profile, divided by 12 (bonuses and RSUs left out).";
        }
      }
      if (o.monthlyDebtsCents === undefined) o.monthlyDebtsCents = 0;
      inputs = o;
      result = affordability(need<AffordabilityInput>(o, ["grossMonthlyIncomeCents", "downPaymentCents", "annualRate", "propertyTaxRate", "insuranceAnnualCents"], kind));
      break;
    }
    case "rent_vs_buy":
      housing(overrides);
      result = rentVsBuy(whole(need<RentVsBuyInput>(overrides, ["rentMonthlyCents", "horizonYears"], kind), "horizonYears", 100));
      break;
    case "payoff_vs_invest":
      result = payoffVsInvest(whole(need<PayoffVsInvestInput>(overrides, ["balanceCents", "annualRate", "remainingMonths", "extraMonthlyCents"], kind), "remainingMonths", 600));
      break;
    case "refinance":
      result = refinance(whole(need<RefinanceInput>(overrides, ["balanceCents", "currentRate", "remainingMonths", "newRate", "closingCostsCents"], kind), "remainingMonths", 600));
      break;
  }
  return { kind, inputs, result, missing: [], sources, notice: ESTIMATE_NOTICE };
}

export interface ScenarioView {
  id: string;
  kind: "tax" | "retirement" | "house";
  name: string;
  params: { projection: ProjectionKind; overrides: Obj };
  result: unknown;
  created_at: string;
  updated_at: string;
}

export async function listScenarios(db: SqlDriver): Promise<ScenarioView[]> {
  const rows = await db.all<{ id: string; kind: ScenarioView["kind"]; name: string; params: string; result: string | null; created_at: string; updated_at: string }>(
    "SELECT * FROM scenarios ORDER BY updated_at DESC",
  );
  return rows.map((r) => ({ ...r, params: JSON.parse(r.params), result: r.result ? JSON.parse(r.result) : null }));
}

/** Everything the Plan page and Claude's plan_inputs start from. */
export async function planInputs(db: SqlDriver, today: string) {
  const profile = await getPlanProfile(db);
  const derived = await derivedFacts(db, today);
  const retirement = await retirementDefaults(db, today, profile, derived);
  const tax = await taxDefaults(db, today, profile, derived);
  return {
    today,
    profile,
    retirement,
    tax: { ...tax, input: tax.input ? { ...tax.input, state: tax.input.state?.code ?? null } : null },
    states_without_wage_tax: NO_WAGE_TAX_STATES,
  };
}
