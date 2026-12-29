import { ESTIMATE_NOTICE } from "./notice.ts";

/**
 * House calculators: buying (what's affordable, the monthly cost, cash to
 * close, rent vs buy) and owning (amortization, extra payments vs investing,
 * refinance break-even). Plain inputs, integer cents out; rates are yearly
 * fractions (0.065 for 6.5%). The payment formula runs in floating point and
 * each month's interest is rounded to the cent, as a lender's schedule is.
 * Every result carries its assumptions and the estimate notice.
 */

export const HOUSE_SIMPLIFICATIONS: readonly string[] = [
  "Fixed-rate loans only; no adjustable rates, points or lender credits.",
  "Property tax, insurance, HOA and maintenance grow with the home's value or not at all, as each input says; no reassessment rules.",
  "PMI is a flat yearly rate on the loan while the loan is above 80% of the purchase price, then stops.",
  "No mortgage interest or property tax deduction, and no tax on investment growth or on the gain when the home sells.",
  "Rent vs buy compares what each path leaves you with at the horizon, in future dollars; money the buyer or renter saves each month is invested at the same return.",
];

const round = (x: number) => Math.round(x);

/** The level monthly payment on a fixed-rate loan, in cents. */
export function monthlyPayment(principalCents: number, annualRate: number, years: number): number {
  const n = Math.round(years * 12);
  if (principalCents <= 0 || n <= 0) return 0;
  const r = annualRate / 12;
  if (r === 0) return round(principalCents / n);
  return round((principalCents * r) / (1 - (1 + r) ** -n));
}

export interface AmortizationMonth {
  month: number;
  paymentCents: number;
  interestCents: number;
  principalCents: number;
  balanceCents: number;
}

export interface Amortization {
  paymentCents: number;
  months: AmortizationMonth[];
  totalInterestCents: number;
  payoffMonths: number;
}

/** A month-by-month schedule. `extraMonthlyCents` goes to principal every month. */
export function amortize(principalCents: number, annualRate: number, years: number, extraMonthlyCents = 0): Amortization {
  const payment = monthlyPayment(principalCents, annualRate, years);
  const r = annualRate / 12;
  const months: AmortizationMonth[] = [];
  let balance = principalCents;
  let totalInterest = 0;
  const n = Math.round(years * 12);
  for (let m = 1; balance > 0 && m <= n; m++) {
    const interest = round(balance * r);
    // The last payment takes whatever rounding left over.
    const due = m === n ? balance + interest : Math.min(payment + extraMonthlyCents, balance + interest);
    const principal = due - interest;
    balance -= principal;
    totalInterest += interest;
    months.push({ month: m, paymentCents: due, interestCents: interest, principalCents: principal, balanceCents: balance });
  }
  return { paymentCents: payment, months, totalInterestCents: totalInterest, payoffMonths: months.length };
}

/** Balance after `months` payments with no extra. */
export function balanceAfter(principalCents: number, annualRate: number, years: number, months: number): number {
  const sched = amortize(principalCents, annualRate, years);
  if (months <= 0) return principalCents;
  return sched.months[Math.min(months, sched.months.length) - 1]?.balanceCents ?? 0;
}

export interface BuyingInput {
  priceCents: number;
  downPaymentCents: number;
  annualRate: number;
  /** Loan term in years. Default 30. */
  years?: number;
  /** Property tax per year as a share of the price, e.g. 0.0095. */
  propertyTaxRate: number;
  insuranceAnnualCents: number;
  hoaMonthlyCents?: number;
  /** PMI per year as a share of the loan, e.g. 0.005. Charged while the loan is above 80% of the price. */
  pmiRate?: number;
  /** Closing costs as a share of the price, e.g. 0.03. */
  closingCostRate?: number;
}

export interface MonthlyCost {
  principalAndInterestCents: number;
  propertyTaxCents: number;
  insuranceCents: number;
  hoaCents: number;
  pmiCents: number;
  totalCents: number;
}

export interface BuyingResult {
  loanCents: number;
  downPaymentShare: number;
  monthly: MonthlyCost;
  /** Months until PMI stops, or 0 if none is charged. */
  pmiMonths: number;
  closingCostsCents: number;
  cashToCloseCents: number;
  totalInterestCents: number;
  assumptions: string[];
  notice: string;
}

function monthlyCost(input: BuyingInput): MonthlyCost & { loanCents: number } {
  const loan = Math.max(0, input.priceCents - input.downPaymentCents);
  const pi = monthlyPayment(loan, input.annualRate, input.years ?? 30);
  const tax = round((input.priceCents * input.propertyTaxRate) / 12);
  const insurance = round(input.insuranceAnnualCents / 12);
  const hoa = input.hoaMonthlyCents ?? 0;
  const pmi = loan > input.priceCents * 0.8 ? round((loan * (input.pmiRate ?? 0)) / 12) : 0;
  return { loanCents: loan, principalAndInterestCents: pi, propertyTaxCents: tax, insuranceCents: insurance, hoaCents: hoa, pmiCents: pmi, totalCents: pi + tax + insurance + hoa + pmi };
}

/** The monthly cost of a purchase and the cash needed to close. */
export function buyingCost(input: BuyingInput): BuyingResult {
  const years = input.years ?? 30;
  const { loanCents, ...monthly } = monthlyCost(input);
  const sched = amortize(loanCents, input.annualRate, years);
  const pmiMonths = monthly.pmiCents > 0 ? (sched.months.find((m) => m.balanceCents <= input.priceCents * 0.8)?.month ?? sched.payoffMonths) : 0;
  const closing = round(input.priceCents * (input.closingCostRate ?? 0.03));
  return {
    loanCents,
    downPaymentShare: input.priceCents > 0 ? input.downPaymentCents / input.priceCents : 0,
    monthly,
    pmiMonths,
    closingCostsCents: closing,
    cashToCloseCents: input.downPaymentCents + closing,
    totalInterestCents: sched.totalInterestCents,
    assumptions: [
      `${(input.annualRate * 100).toFixed(3).replace(/\.?0+$/, "")}% fixed for ${years} years`,
      `Property tax ${(input.propertyTaxRate * 100).toFixed(2)}% of the price a year`,
      `Closing costs ${((input.closingCostRate ?? 0.03) * 100).toFixed(1)}% of the price`,
      ...HOUSE_SIMPLIFICATIONS,
    ],
    notice: ESTIMATE_NOTICE,
  };
}

export interface AffordabilityInput extends Omit<BuyingInput, "priceCents"> {
  grossMonthlyIncomeCents: number;
  /** Car, student and other loan payments a month, not counting the new mortgage. */
  monthlyDebtsCents: number;
  /** Housing cost as a share of gross income. Default 0.28. */
  frontEndRatio?: number;
  /** Housing plus other debts as a share of gross income. Default 0.36. */
  backEndRatio?: number;
}

export interface AffordabilityResult {
  /** Null when no price fits, not even $1,000. */
  maxPriceCents: number | null;
  /** Which ratio sets the limit. */
  limitedBy: "front_end" | "back_end";
  maxHousingCents: number;
  /** The cost at that price, or null when none fits. */
  at: BuyingResult | null;
  assumptions: string[];
  notice: string;
}

/** The highest price tried, in thousands: $100 million. */
const TOP_PRICE = 100_000;

/** The highest price, to $1,000, whose monthly cost stays within both the 28% and 36% rules. One below the down payment is bought outright. */
export function affordability(input: AffordabilityInput): AffordabilityResult {
  const front = round(input.grossMonthlyIncomeCents * (input.frontEndRatio ?? 0.28));
  const back = round(input.grossMonthlyIncomeCents * (input.backEndRatio ?? 0.36)) - input.monthlyDebtsCents;
  const maxHousing = Math.max(0, Math.min(front, back));
  const buying = (thousands: number): BuyingInput => ({ ...input, priceCents: thousands * 100_000, downPaymentCents: Math.min(input.downPaymentCents, thousands * 100_000) });
  // The monthly cost only rises with the price, so halve the range between a price that fits and one that doesn't.
  let best = 0;
  let over = TOP_PRICE + 1;
  while (over - best > 1) {
    const mid = Math.floor((best + over) / 2);
    if (monthlyCost(buying(mid)).totalCents <= maxHousing) best = mid;
    else over = mid;
  }
  const at = buyingCost(buying(best));
  return {
    maxPriceCents: best ? best * 100_000 : null,
    limitedBy: front <= back ? "front_end" : "back_end",
    maxHousingCents: maxHousing,
    at: best ? at : null,
    assumptions: [
      `Housing cost at most ${((input.frontEndRatio ?? 0.28) * 100).toFixed(0)}% of gross income, and housing plus other debts at most ${((input.backEndRatio ?? 0.36) * 100).toFixed(0)}%`,
      ...(best && best * 100_000 < input.downPaymentCents ? ["Bought outright: the highest price that fits is below the down payment"] : []),
      ...at.assumptions,
    ],
    notice: ESTIMATE_NOTICE,
  };
}

export interface RentVsBuyInput extends BuyingInput {
  rentMonthlyCents: number;
  /** Years to compare over. */
  horizonYears: number;
  /** Yearly rent increase. Default 0.03. */
  rentGrowth?: number;
  /** Yearly home price growth. Default 0.03. */
  homeGrowth?: number;
  /** Yearly return on money invested instead. Default 0.06. */
  investReturn?: number;
  /** Maintenance per year as a share of the home's value. Default 0.01. */
  maintenanceRate?: number;
  /** Cost of selling as a share of the sale price. Default 0.06. */
  sellingCostRate?: number;
  rentersInsuranceAnnualCents?: number;
}

export interface RentVsBuyYear {
  year: number;
  /** Home value minus loan balance minus selling costs, plus the buyer's invested savings. */
  buyerNetCents: number;
  /** The renter's invested down payment, closing costs and monthly savings. */
  renterNetCents: number;
  buyerMonthlyCents: number;
  rentMonthlyCents: number;
}

export interface RentVsBuyResult {
  years: RentVsBuyYear[];
  /** First year buying comes out ahead, or null within the horizon. */
  breakEvenYear: number | null;
  /** Buyer minus renter at the horizon. */
  differenceCents: number;
  assumptions: string[];
  notice: string;
}

/**
 * Both paths start with the same cash (down payment and closing costs) and
 * spend the same each month: whoever's housing costs less that month invests
 * the difference.
 */
export function rentVsBuy(input: RentVsBuyInput): RentVsBuyResult {
  const years = input.years ?? 30;
  const rentGrowth = input.rentGrowth ?? 0.03;
  const homeGrowth = input.homeGrowth ?? 0.03;
  const invest = input.investReturn ?? 0.06;
  const maintenance = input.maintenanceRate ?? 0.01;
  const selling = input.sellingCostRate ?? 0.06;
  const buy = buyingCost(input);
  const sched = amortize(buy.loanCents, input.annualRate, years);
  const monthlyReturn = (1 + invest) ** (1 / 12) - 1;
  const rows: RentVsBuyYear[] = [];
  let renter = buy.cashToCloseCents;
  let buyerSavings = 0;
  let rent = input.rentMonthlyCents;
  let home = input.priceCents;
  let breakEven: number | null = null;
  for (let y = 1; y <= input.horizonYears; y++) {
    let buyerMonthly = 0;
    for (let m = 1; m <= 12; m++) {
      const month = (y - 1) * 12 + m;
      const row = sched.months[month - 1];
      const pi = row ? row.paymentCents : 0;
      const balanceBefore = month === 1 ? buy.loanCents : (sched.months[month - 2]?.balanceCents ?? 0);
      const pmi = balanceBefore > input.priceCents * 0.8 ? buy.monthly.pmiCents : 0;
      const ownCost = pi + round((home * input.propertyTaxRate) / 12) + buy.monthly.insuranceCents + buy.monthly.hoaCents + pmi + round((home * maintenance) / 12);
      const rentCost = rent + round((input.rentersInsuranceAnnualCents ?? 0) / 12);
      buyerMonthly = ownCost;
      renter = round(renter * (1 + monthlyReturn)) + Math.max(0, ownCost - rentCost);
      buyerSavings = round(buyerSavings * (1 + monthlyReturn)) + Math.max(0, rentCost - ownCost);
    }
    home = round(home * (1 + homeGrowth));
    const balance = sched.months[Math.min(y * 12, sched.months.length) - 1]?.balanceCents ?? 0;
    const buyerNet = home - (y * 12 >= sched.months.length ? 0 : balance) - round(home * selling) + buyerSavings;
    rows.push({ year: y, buyerNetCents: buyerNet, renterNetCents: renter, buyerMonthlyCents: buyerMonthly, rentMonthlyCents: rent });
    if (breakEven === null && buyerNet >= renter) breakEven = y;
    rent = round(rent * (1 + rentGrowth));
  }
  const last = rows[rows.length - 1];
  return {
    years: rows,
    breakEvenYear: breakEven,
    differenceCents: last ? last.buyerNetCents - last.renterNetCents : 0,
    assumptions: [
      `Rent grows ${(rentGrowth * 100).toFixed(1)}% a year; the home ${(homeGrowth * 100).toFixed(1)}% a year`,
      `Money not spent on housing earns ${(invest * 100).toFixed(1)}% a year`,
      `Maintenance ${(maintenance * 100).toFixed(1)}% of the home's value a year; selling costs ${(selling * 100).toFixed(1)}%`,
      ...buy.assumptions,
    ],
    notice: ESTIMATE_NOTICE,
  };
}

export interface PayoffVsInvestInput {
  balanceCents: number;
  annualRate: number;
  /** Payments left on the loan. */
  remainingMonths: number;
  extraMonthlyCents: number;
  /** Yearly return if the extra is invested instead. Default 0.06. */
  investReturn?: number;
}

export interface PayoffVsInvestResult {
  paymentCents: number;
  /** Months to payoff with the extra payment. */
  payoffMonthsWithExtra: number;
  monthsSaved: number;
  interestSavedCents: number;
  /** At the end of the original term: investments if the extra (then the whole payment, once paid off) went to the loan first. */
  payFirstInvestedCents: number;
  /** At the end of the original term: investments if the extra was invested every month. */
  investInsteadCents: number;
  /** Pay first minus invest instead: positive means paying the loan down first ends ahead. */
  differenceCents: number;
  assumptions: string[];
  notice: string;
}

export function payoffVsInvest(input: PayoffVsInvestInput): PayoffVsInvestResult {
  const years = input.remainingMonths / 12;
  const base = amortize(input.balanceCents, input.annualRate, years);
  const fast = amortize(input.balanceCents, input.annualRate, years, input.extraMonthlyCents);
  const invest = input.investReturn ?? 0.06;
  const monthlyReturn = (1 + invest) ** (1 / 12) - 1;
  let payFirst = 0;
  let instead = 0;
  for (let m = 1; m <= input.remainingMonths; m++) {
    const fastPaid = fast.months[m - 1]?.paymentCents ?? 0;
    payFirst = round(payFirst * (1 + monthlyReturn)) + Math.max(0, base.paymentCents + input.extraMonthlyCents - fastPaid);
    instead = round(instead * (1 + monthlyReturn)) + input.extraMonthlyCents;
  }
  return {
    paymentCents: base.paymentCents,
    payoffMonthsWithExtra: fast.payoffMonths,
    monthsSaved: base.payoffMonths - fast.payoffMonths,
    interestSavedCents: base.totalInterestCents - fast.totalInterestCents,
    payFirstInvestedCents: payFirst,
    investInsteadCents: instead,
    differenceCents: payFirst - instead,
    assumptions: [`Investments earn ${(invest * 100).toFixed(1)}% a year, before tax`, ...HOUSE_SIMPLIFICATIONS],
    notice: ESTIMATE_NOTICE,
  };
}

export interface RefinanceInput {
  balanceCents: number;
  currentRate: number;
  remainingMonths: number;
  newRate: number;
  /** New loan term in years. Default 30. */
  newYears?: number;
  closingCostsCents: number;
}

export interface RefinanceResult {
  currentPaymentCents: number;
  newPaymentCents: number;
  monthlySavingsCents: number;
  /** Months of savings to cover the closing costs, or null if the payment doesn't go down. */
  breakEvenMonths: number | null;
  /** Interest left on the current loan minus interest on the new one, less closing costs. */
  lifetimeSavingsCents: number;
  assumptions: string[];
  notice: string;
}

export function refinance(input: RefinanceInput): RefinanceResult {
  const current = amortize(input.balanceCents, input.currentRate, input.remainingMonths / 12);
  const next = amortize(input.balanceCents, input.newRate, input.newYears ?? 30);
  const savings = current.paymentCents - next.paymentCents;
  return {
    currentPaymentCents: current.paymentCents,
    newPaymentCents: next.paymentCents,
    monthlySavingsCents: savings,
    breakEvenMonths: savings > 0 ? Math.ceil(input.closingCostsCents / savings) : null,
    lifetimeSavingsCents: current.totalInterestCents - next.totalInterestCents - input.closingCostsCents,
    assumptions: [
      `New loan ${(input.newRate * 100).toFixed(3).replace(/\.?0+$/, "")}% for ${input.newYears ?? 30} years; closing costs paid in cash`,
      "Lifetime savings compare total interest; a longer new term can lower the payment and still cost more over time.",
      ...HOUSE_SIMPLIFICATIONS,
    ],
    notice: ESTIMATE_NOTICE,
  };
}
