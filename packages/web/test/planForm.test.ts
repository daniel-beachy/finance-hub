import { describe, expect, it } from "vitest";
import { CALCS, savedOrMore, toOverrides } from "../src/lib/house.ts";
import { type FormProfile, parsePercent, profileFrom, profileText } from "../src/lib/profile.ts";

const YEAR = 2026;
const saved = (patch: Partial<FormProfile> = {}): FormProfile => ({
  birth_year: 1990,
  filing_status: "mfj",
  state: "TX",
  retirement_age: 60,
  end_age: 95,
  retirement_spending_cents: null,
  social_security: null,
  social_security_claim_age: 67,
  social_security_trust_fund_cut: true,
  annual_savings: null,
  returns: { stocks: { realReturn: 0.05, volatility: 0.17 }, bonds: { realReturn: 0.0225, volatility: 0.06 }, cash: { realReturn: 0, volatility: 0.02 }, inflation: 0.025 },
  student_loan_interest: null,
  ...patch,
});
const build = (typed: Partial<ReturnType<typeof profileText>>, p = saved()) => profileFrom({ ...profileText(p, YEAR), ...typed }, p, YEAR);

describe("the profile form", () => {
  it("saves back what it shows, unchanged", () => {
    const p = saved({ annual_savings: { hsaCents: 500_000, taxableCents: 0 }, social_security: { annual_benefit_cents: 3_000_050, start_age: 68 } });
    const { problems, body } = profileFrom(profileText(p, YEAR), p, YEAR);
    expect(problems).toEqual({});
    expect(body).toMatchObject({ birth_year: 1990, retirement_age: 60, end_age: 95, annual_savings: { hsaCents: 500_000, taxableCents: 0 }, social_security: p.social_security, social_security_claim_age: 68 });
    expect(body.returns).toEqual({ stocks: p.returns.stocks, bonds: p.returns.bonds, inflation: 0.025 });
    expect("student_loan_interest" in body).toBe(false);
  });

  it("reads a percent sign", () => {
    for (const [text, want] of [["5", 0.05], ["5%", 0.05], [" 5.5 % ", 0.055], ["-1", -0.01], ["−1%", -0.01], [".5", 0.005], ["0", 0]] as const) expect(parsePercent(text)).toBe(want);
    for (const text of ["", "%", "x", "5%%", "5 to 6", "1,5"]) expect(parsePercent(text)).toBeNull();
    expect(build({ stocks: "5%" }).body.returns).toMatchObject({ stocks: { realReturn: 0.05, volatility: 0.17 } });
  });

  it("names the field that isn't a number instead of saving a 0 or nothing", () => {
    const wrong = { stocks: "", bonds: "x", inflation: "2 or 3", birth_year: "199o", retirement_age: "", end_age: "old", ss_age: "67.5", spending: "lots", hsa: "-5", student_loan: "?" };
    expect(Object.keys(build(wrong).problems).sort()).toEqual(Object.keys(wrong).sort());
    // Blank is an answer where the data can fill it in.
    expect(build({ birth_year: "", spending: "", state: "", ss_benefit: "", hsa: "" }).problems).toEqual({});
  });

  it("leaves blank savings to the data, and keeps a typed 0", () => {
    expect(build({ hsa: "5,000" }).body.annual_savings).toEqual({ hsaCents: 500_000 });
    expect(build({ hsa: "0" }).body.annual_savings).toEqual({ hsaCents: 0 });
    expect(build({ hsa: "" }, saved({ annual_savings: { hsaCents: 500_000 } })).body.annual_savings).toBeNull();
  });
});

describe("the house calculators", () => {
  const calc = (kind: string) => CALCS.find((c) => c.kind === kind)!;
  const initial = (kind: string) => Object.fromEntries(calc(kind).fields.map(([k, , , v]) => [k, v]));

  it("ask for at least one year, or one month", () => {
    const rent = (years: string) => toOverrides(calc("rent_vs_buy"), { ...initial("rent_vs_buy"), horizonYears: years });
    for (const years of ["0", "0.4"]) expect(rent(years)).toEqual({ overrides: null, problem: "Years you'd stay has to be 1 or more.", field: "horizonYears" });
    expect(rent("101").problem).toBe("Years you'd stay can be 100 at most.");
    expect(rent("ten").problem).toBe("Fill in every box with a number.");
    expect(rent("7").overrides).toMatchObject({ horizonYears: 7, annualRate: 0.065, rentMonthlyCents: 250_000 });
    expect(toOverrides(calc("refinance"), { ...initial("refinance"), remainingMonths: "0" }).problem).toMatch(/1 or more/);
  });

  it("work as they open", () => {
    for (const c of CALCS) expect(toOverrides(c, initial(c.kind)).overrides, c.kind).not.toBeNull();
  });

  it("say which way a refinance goes", () => {
    expect(savedOrMore(19_785)).toBe("$198/mo saved");
    expect(savedOrMore(-36_300)).toBe("$363/mo more");
  });
});
