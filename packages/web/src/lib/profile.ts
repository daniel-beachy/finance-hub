import { parseDollars } from "../components/wealth.tsx";

/*
 * The Plan's profile, between the numbers it stores and the text in its form.
 * Kept apart from the page so what a typed value turns into can be tested.
 */

export type Savings = { taxableCents: number; traditionalCents: number; rothCents: number; hsaCents: number };
type Rate = { realReturn: number; volatility: number };

/** The part of the profile the form edits. */
export interface FormProfile {
  birth_year: number | null;
  filing_status: "single" | "mfj" | "mfs" | "hoh";
  state: string | null;
  retirement_age: number;
  end_age: number;
  retirement_spending_cents: number | null;
  social_security: { annual_benefit_cents: number; start_age: number } | null;
  social_security_claim_age: number;
  social_security_trust_fund_cut: boolean;
  /** A kind left out comes from the data. */
  annual_savings: Partial<Savings> | null;
  returns: { stocks: Rate; bonds: Rate; cash: Rate; inflation: number };
  student_loan_interest: { year: number; paid_cents: number; qualified: boolean; from_relative?: boolean } | null;
}

const dollars = (cents: number | undefined | null) => (cents ? String(cents / 100) : "");
/** A 0 someone typed stays a 0: only a blank means "from the data". */
const typed = (cents: number | undefined | null) => (cents == null ? "" : String(cents / 100));
const pctText = (r: number) => String(Math.round(r * 10_000) / 100);

const loanFor = (p: FormProfile, taxYear: number) => (p.student_loan_interest?.year === taxYear ? p.student_loan_interest : null);

export function profileText(p: FormProfile, taxYear: number) {
  return {
    birth_year: p.birth_year ? String(p.birth_year) : "",
    filing_status: p.filing_status as string,
    state: p.state ?? "",
    retirement_age: String(p.retirement_age),
    end_age: String(p.end_age),
    spending: dollars(p.retirement_spending_cents),
    ss_benefit: dollars(p.social_security?.annual_benefit_cents),
    ss_age: String(p.social_security ? p.social_security.start_age : p.social_security_claim_age),
    ss_cut: p.social_security_trust_fund_cut,
    traditional: typed(p.annual_savings?.traditionalCents),
    roth: typed(p.annual_savings?.rothCents),
    hsa: typed(p.annual_savings?.hsaCents),
    taxable: typed(p.annual_savings?.taxableCents),
    stocks: pctText(p.returns.stocks.realReturn),
    bonds: pctText(p.returns.bonds.realReturn),
    inflation: pctText(p.returns.inflation),
    student_loan: dollars(loanFor(p, taxYear)?.paid_cents),
  };
}

export type ProfileText = ReturnType<typeof profileText>;

/** "5", "5%" or "5.5 %" → 0.055, or null when it isn't a percentage. */
export function parsePercent(text: string): number | null {
  const clean = text.replace(/\s/g, "").replace(/%$/, "").replace(/^−/, "-");
  // To a millionth, so 5.5 is 0.055 and not a hair off it.
  return /^-?(\d+\.?\d*|\.\d+)$/.test(clean) ? Math.round(Number(clean) * 10_000) / 1_000_000 : null;
}

/** What the form would save, and what's wrong with it, by field. Nothing is saved while there are problems. */
export function profileFrom(f: ProfileText, p: FormProfile, taxYear: number): { problems: Partial<Record<keyof ProfileText, string>>; body: Record<string, unknown> } {
  const problems: Partial<Record<keyof ProfileText, string>> = {};
  const money = (k: "spending" | "ss_benefit" | "student_loan" | "traditional" | "roth" | "hsa" | "taxable"): number | null => {
    if (f[k].trim() === "") return null;
    const cents = parseDollars(f[k]);
    if (cents === null || cents < 0) problems[k] = "An amount, like 5,000";
    return cents;
  };
  const whole = (k: "birth_year" | "retirement_age" | "end_age" | "ss_age", like: string): number | null => {
    if (k === "birth_year" && f[k].trim() === "") return null;
    if (/^\d+$/.test(f[k].trim())) return Number(f[k]);
    problems[k] = like;
    return null;
  };
  const percent = (k: "stocks" | "bonds" | "inflation"): number => {
    const r = parsePercent(f[k]);
    if (r === null) problems[k] = "A percentage, like 5";
    return r ?? 0;
  };

  const savings: Partial<Savings> = {};
  for (const [k, field] of [["traditionalCents", "traditional"], ["rothCents", "roth"], ["hsaCents", "hsa"], ["taxableCents", "taxable"]] as const) {
    const cents = money(field);
    if (cents !== null) savings[k] = cents;
  }
  const benefit = money("ss_benefit");
  const ssAge = whole("ss_age", "An age from 62 to 70");
  const interest = money("student_loan");
  const loan = loanFor(p, taxYear);
  const body = {
    birth_year: whole("birth_year", "A year, like 1990"),
    filing_status: f.filing_status,
    state: f.state.trim() === "" ? null : f.state.trim(),
    retirement_age: whole("retirement_age", "An age, like 60"),
    end_age: whole("end_age", "An age, like 95"),
    retirement_spending_cents: money("spending"),
    social_security: benefit === null ? null : { annual_benefit_cents: benefit, start_age: ssAge },
    social_security_claim_age: ssAge,
    social_security_trust_fund_cut: f.ss_cut,
    annual_savings: Object.keys(savings).length ? savings : null,
    returns: { stocks: { ...p.returns.stocks, realReturn: percent("stocks") }, bonds: { ...p.returns.bonds, realReturn: percent("bonds") }, inflation: percent("inflation") },
    // Left alone unless the amount changed: Claude may have saved more about the loan than this field shows.
    ...(f.student_loan === profileText(p, taxYear).student_loan
      ? {}
      : { student_loan_interest: interest ? { qualified: true, from_relative: false, ...loan, year: taxYear, paid_cents: interest } : null }),
  };
  return { problems, body };
}
