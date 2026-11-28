import type { SqlDriver } from "./db/driver.ts";
import { getSetting } from "./db/seed.ts";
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
import {
  type Balances,
  DEFAULT_RETIREMENT_ASSUMPTIONS,
  earliestRetirementAge,
  projectRetirement,
  type RetirementInput,
  type ReturnAssumption,
  simulateRetirement,
} from "./projections/retirement.ts";
import { computeFederalTax, type EarnerInput, type FederalTaxInput } from "./tax/federal.ts";
import { type FilingStatus, TAX_YEARS } from "./tax/params.ts";
import { noIncomeTaxState, STATE_TAX_NOT_MODELED, type StateTax } from "./tax/state.ts";
import { whatIfBonus, whatIfChange401k, whatIfSellLot } from "./tax/whatif.ts";
import { allocation, equityView, netWorthBreakdown } from "./wealth.ts";

/**
 * The Plan page and Claude's projection tools: what the engines need, read
 * from the database where the data has it and from a profile (settings key
 * `plan_profile`) where it doesn't. Pay-stub figures, a birth year and a
 * state are never in a feed, so they're entered once and kept out of the repo.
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
  /** Saved each year until retirement, by where it goes; null until entered. */
  annual_savings: Balances | null;
  savings_growth: number;
  returns: {
    stocks: { realReturn: number; volatility: number };
    bonds: { realReturn: number; volatility: number };
    cash: { realReturn: number; volatility: number };
    inflation: number;
  };
  tax: TaxProfile | null;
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
  annual_savings: null,
  savings_growth: 0,
  returns: {
    stocks: { realReturn: A.stocks.realReturn, volatility: A.stocks.volatility },
    bonds: { realReturn: A.bonds.realReturn, volatility: A.bonds.volatility },
    cash: { realReturn: A.cash.realReturn, volatility: A.cash.volatility },
    inflation: A.inflation,
  },
  tax: null,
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
  return mergeProfile(DEFAULT_PLAN_PROFILE, saved);
}

/** A profile with a patch applied: nested `returns` merge, everything else replaces. */
export function mergeProfile(base: PlanProfile, patch: Partial<PlanProfile>): PlanProfile {
  const returns = patch.returns ? { ...base.returns, ...patch.returns } : base.returns;
  return { ...base, ...patch, returns };
}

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
  if (p.annual_savings) for (const k of ["taxableCents", "traditionalCents", "rothCents", "hsaCents"] as const) cents(p.annual_savings[k], `annual_savings.${k}`);
  for (const k of ["stocks", "bonds", "cash"] as const) {
    const r = p.returns[k];
    if (!(r.realReturn > -0.5 && r.realReturn < 0.5) || !(r.volatility >= 0 && r.volatility < 1)) throw new InvalidInput(`returns.${k} looks wrong: realReturn and volatility are fractions, like 0.05 and 0.17`);
  }
  if (p.tax && !Array.isArray(p.tax.earners)) throw new InvalidInput("tax.earners must be a list of earners");
}

export interface RetirementDefaults {
  input: RetirementInput;
  /** Inputs the engine needs that nothing supplied yet; the result is unreliable until they're filled. */
  missing: string[];
  /** Where each default came from. */
  sources: Record<string, string>;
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

export async function retirementDefaults(db: SqlDriver, today: string, profile?: PlanProfile): Promise<RetirementDefaults> {
  const p = profile ?? (await getPlanProfile(db));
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
  if (spending === null) {
    const recent = await recentSpending(db, today);
    if (recent) {
      spending = recent.annual_cents;
      sources.retirementSpendingCents = `Average spending over ${recent.months.length} complete month(s) on file (${recent.months[0]} to ${recent.months.at(-1)}), times 12.`;
    } else {
      spending = 0;
      missing.push("retirement_spending_cents");
    }
  } else sources.retirementSpendingCents = "Entered in the profile.";

  const year = Number(today.slice(0, 4));
  let currentAge = 40;
  if (p.birth_year) currentAge = year - p.birth_year;
  else missing.push("birth_year");
  if (!p.annual_savings) missing.push("annual_savings");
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
      annualSavings: p.annual_savings ?? { taxableCents: 0, traditionalCents: 0, rothCents: 0, hsaCents: 0 },
      savingsGrowth: p.savings_growth,
      retirementSpendingCents: spending,
      socialSecurity: p.social_security ? { annualBenefitCents: p.social_security.annual_benefit_cents, startAge: p.social_security.start_age } : undefined,
      assetClasses,
      inflation: p.returns.inflation,
    },
    missing,
    sources,
  };
}

export interface TaxDefaults {
  input: FederalTaxInput | null;
  missing: string[];
  sources: Record<string, string>;
}

export async function taxDefaults(db: SqlDriver, today: string, profile?: PlanProfile): Promise<TaxDefaults> {
  const p = profile ?? (await getPlanProfile(db));
  const year = Number(today.slice(0, 4));
  const sources: Record<string, string> = {};
  const missing: string[] = [];
  if (!TAX_YEARS.includes(year)) missing.push(`tax parameters for ${year}`);
  if (!p.tax || p.tax.earners.length === 0) {
    missing.push("tax.earners (pay so far and for the rest of the year, from a pay stub)");
    return { input: null, missing, sources };
  }
  if (!p.state) missing.push("state");
  const earners: EarnerInput[] = p.tax.earners.map((e) => ({ ...e }));
  // RSU vests still to come this year, at the latest price, for the first earner if none were entered.
  if (earners[0] && !earners[0].rsuVests) {
    const equity = await equityView(db, today);
    const rest = equity.upcoming.filter((v) => v.date.startsWith(String(year)) && v.date > today).reduce((n, v) => n + (v.est_value_cents ?? 0), 0);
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
  sources.earners = "Entered in the profile from pay stubs.";
  sources.state = p.state ? `State setting (${p.state.toUpperCase()}).` : "No state set.";
  return {
    input: { ...p.tax, earners, year: TAX_YEARS.includes(year) ? year : Math.max(...TAX_YEARS), filingStatus: p.filing_status, state: stateTaxFor(p.state) },
    missing,
    sources,
  };
}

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
    const d = await retirementDefaults(db, today);
    const input = overlay(d.input, overrides);
    const mc = { seed: options.seed ?? 1, runs: options.runs ?? 1000 };
    const result =
      kind === "retirement"
        ? { deterministic: projectRetirement(input), monteCarlo: simulateRetirement(input, mc) }
        : earliestRetirementAge(input, { ...mc, target: typeof overrides.target === "number" ? overrides.target : 0.9 });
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
      result = rentVsBuy(need<RentVsBuyInput>(overrides, ["rentMonthlyCents", "horizonYears"], kind));
      break;
    case "payoff_vs_invest":
      result = payoffVsInvest(need<PayoffVsInvestInput>(overrides, ["balanceCents", "annualRate", "remainingMonths", "extraMonthlyCents"], kind));
      break;
    case "refinance":
      result = refinance(need<RefinanceInput>(overrides, ["balanceCents", "currentRate", "remainingMonths", "newRate", "closingCostsCents"], kind));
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
  const retirement = await retirementDefaults(db, today, profile);
  const tax = await taxDefaults(db, today, profile);
  return {
    profile,
    retirement,
    tax: { ...tax, input: tax.input ? { ...tax.input, state: tax.input.state?.code ?? null } : null },
    states_without_wage_tax: NO_WAGE_TAX_STATES,
  };
}
