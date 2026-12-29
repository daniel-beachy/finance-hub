import { describe, expect, it } from "vitest";
import { affordability, amortize, buyingCost, ESTIMATE_NOTICE, monthlyPayment, payoffVsInvest, refinance, rentVsBuy } from "../src/index.ts";

describe("mortgage math, against hand-worked figures", () => {
  it("gives the standard level payment", () => {
    // $300,000 at 6% for 30 years: r = 0.005, n = 360, (1.005)^360 = 6.022575,
    // 1,500 / (1 - 1/6.022575) = 1,798.65.
    expect(monthlyPayment(30_000_000, 0.06, 30)).toBe(179_865);
    // $250,000 at 7% for 30 years: 1,458.33 / (1 - 1/8.116497) = 1,663.26.
    expect(monthlyPayment(25_000_000, 0.07, 30)).toBe(166_326);
    expect(monthlyPayment(12_000_000, 0, 10)).toBe(100_000);
  });

  it("amortizes: month 1 interest is balance × rate / 12, and the loan ends at zero", () => {
    const s = amortize(30_000_000, 0.06, 30);
    expect(s.months[0]).toMatchObject({ interestCents: 150_000, principalCents: 29_865, balanceCents: 29_970_135 });
    expect(s.payoffMonths).toBe(360);
    expect(s.months.at(-1)!.balanceCents).toBe(0);
    // Total paid ≈ 360 × 1,798.65 = 647,514; interest ≈ 347,514 (the last payment absorbs rounding).
    expect(Math.abs(s.totalInterestCents - 34_751_400)).toBeLessThan(500);
  });

  it("pays off sooner with an extra payment", () => {
    const s = amortize(30_000_000, 0.06, 30, 50_000);
    expect(s.payoffMonths).toBeLessThan(360);
    expect(s.payoffMonths).toBeGreaterThan(200);
  });
});

describe("buying", () => {
  const base = { priceCents: 50_000_000, downPaymentCents: 10_000_000, annualRate: 0.06, propertyTaxRate: 0.012, insuranceAnnualCents: 180_000, hoaMonthlyCents: 0, pmiRate: 0.005 };

  it("adds up the monthly cost and the cash to close", () => {
    const r = buyingCost(base);
    // Loan 400,000 → P&I 2,398.20; tax 500,000 × 1.2% / 12 = 500; insurance 150; 20% down so no PMI.
    expect(r.loanCents).toBe(40_000_000);
    expect(r.monthly).toMatchObject({ principalAndInterestCents: 239_820, propertyTaxCents: 50_000, insuranceCents: 15_000, pmiCents: 0, totalCents: 304_820 });
    expect(r.cashToCloseCents).toBe(10_000_000 + 1_500_000);
    expect(r.notice).toBe(ESTIMATE_NOTICE);
  });

  it("charges PMI under 20% down until the loan reaches 80% of the price", () => {
    const r = buyingCost({ ...base, downPaymentCents: 5_000_000 });
    // Loan 450,000 × 0.5% / 12 = 187.50.
    expect(r.monthly.pmiCents).toBe(18_750);
    expect(r.pmiMonths).toBeGreaterThan(0);
  });

  it("finds the price where the 28% rule binds", () => {
    const r = affordability({ ...base, grossMonthlyIncomeCents: 1_500_000, monthlyDebtsCents: 0 });
    // 28% of 15,000 = 4,200 a month for housing.
    expect(r.maxHousingCents).toBe(420_000);
    expect(r.limitedBy).toBe("front_end");
    expect(r.at!.monthly.totalCents).toBeLessThanOrEqual(420_000);
    const over = buyingCost({ ...base, priceCents: r.maxPriceCents! + 100_000 });
    expect(over.monthly.totalCents).toBeGreaterThan(420_000);
  });

  it("lets other debts set the limit under the 36% rule", () => {
    const r = affordability({ ...base, grossMonthlyIncomeCents: 1_500_000, monthlyDebtsCents: 200_000 });
    // 36% of 15,000 = 5,400, less 2,000 of debts = 3,400 < 4,200.
    expect(r.maxHousingCents).toBe(340_000);
    expect(r.limitedBy).toBe("back_end");
  });

  const home = { annualRate: 0.065, propertyTaxRate: 0.0095, insuranceAnnualCents: 180_000, pmiRate: 0.005, monthlyDebtsCents: 0 };

  it("finds the highest price that fits, to $1,000", () => {
    const r = affordability({ ...home, downPaymentCents: 2_000_000, grossMonthlyIncomeCents: 600_000 });
    // 28% of 6,000 = 1,680. At 221,000: 1,270.46 on a 201,000 loan, 174.96 tax, 150 insurance, 83.75 PMI = 1,679.17. At 222,000: 1,686.69.
    expect(r).toMatchObject({ maxPriceCents: 22_100_000, maxHousingCents: 168_000, at: { loanCents: 20_100_000, monthly: { totalCents: 167_917 } } });
  });

  it("says when no price fits", () => {
    // 36% of 3,000 is 1,080, less than the 1,200 of other debts; no income leaves nothing either.
    for (const [income, debts] of [[300_000, 120_000], [0, 0]] as const) {
      const r = affordability({ ...home, downPaymentCents: 10_000_000, grossMonthlyIncomeCents: income, monthlyDebtsCents: debts });
      expect(r).toMatchObject({ maxPriceCents: null, at: null, maxHousingCents: 0 });
    }
    // 28% of 500 is 140, and insurance alone is 150.
    expect(affordability({ ...home, downPaymentCents: 10_000_000, grossMonthlyIncomeCents: 50_000 })).toMatchObject({ maxPriceCents: null, at: null, maxHousingCents: 14_000 });
  });

  it("gives a price below the down payment when that's all that fits, bought outright", () => {
    const r = affordability({ ...home, downPaymentCents: 50_000_000, grossMonthlyIncomeCents: 150_000 });
    // 28% of 1,500 = 420, less 150 of insurance = 270 of tax a month: 341,000 x 0.95% / 12 = 269.96, and 342,000 is 270.75.
    expect(r.maxPriceCents).toBe(34_100_000);
    expect(r.at).toMatchObject({ loanCents: 0, downPaymentShare: 1, cashToCloseCents: 35_123_000, monthly: { totalCents: 41_996 } }); // 3% to close
    expect(r.assumptions).toContain("Bought outright: the highest price that fits is below the down payment");
  });
});

describe("rent vs buy", () => {
  it("favours renting over a short horizon and buying over a long one, for a fair rent", () => {
    const r = rentVsBuy({
      priceCents: 50_000_000,
      downPaymentCents: 10_000_000,
      annualRate: 0.06,
      propertyTaxRate: 0.01,
      insuranceAnnualCents: 150_000,
      rentMonthlyCents: 250_000,
      horizonYears: 30,
      homeGrowth: 0.04,
      investReturn: 0.06,
    });
    expect(r.years).toHaveLength(30);
    expect(r.years[0]!.renterNetCents).toBeGreaterThan(r.years[0]!.buyerNetCents);
    expect(r.breakEvenYear).not.toBeNull();
    expect(r.years.at(-1)!.rentMonthlyCents).toBeGreaterThan(250_000);
  });
});

describe("owning", () => {
  it("prices a refinance break-even", () => {
    // 250,000 left on 360 months at 7% (1,663.26) refinanced to 6% for 30 years (1,250 / 0.833958 = 1,498.876, so 1,498.88):
    // saves 164.38 a month; 5,000 of costs takes ceil(5,000 / 164.38) = 31 months.
    const r = refinance({ balanceCents: 25_000_000, currentRate: 0.07, remainingMonths: 360, newRate: 0.06, closingCostsCents: 500_000 });
    expect(r.currentPaymentCents).toBe(166_326);
    expect(r.newPaymentCents).toBe(149_888);
    expect(r.monthlySavingsCents).toBe(16_438);
    expect(r.breakEvenMonths).toBe(31);
    expect(r.lifetimeSavingsCents).toBeGreaterThan(0);
  });

  it("says nothing breaks even when the rate doesn't fall", () => {
    expect(refinance({ balanceCents: 25_000_000, currentRate: 0.05, remainingMonths: 300, newRate: 0.06, closingCostsCents: 1 }).breakEvenMonths).toBeNull();
  });

  it("compares paying extra with investing it", () => {
    const low = payoffVsInvest({ balanceCents: 30_000_000, annualRate: 0.03, remainingMonths: 360, extraMonthlyCents: 50_000, investReturn: 0.07 });
    expect(low.monthsSaved).toBeGreaterThan(0);
    expect(low.interestSavedCents).toBeGreaterThan(0);
    // A 3% loan against a 7% return: investing comes out ahead.
    expect(low.differenceCents).toBeLessThan(0);
    const high = payoffVsInvest({ balanceCents: 30_000_000, annualRate: 0.08, remainingMonths: 360, extraMonthlyCents: 50_000, investReturn: 0.04 });
    expect(high.differenceCents).toBeGreaterThan(0);
  });
});
