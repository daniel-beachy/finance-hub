import { parseDollars } from "../components/wealth.tsx";
import { money } from "./format.ts";

/* The house calculators on the Plan: their boxes, and what's typed into them. */

export type FieldKind = "money" | "pct" | "int";
export interface Calc {
  kind: string;
  label: string;
  fields: [key: string, label: string, kind: FieldKind, initial: string][];
}

const HOME: Calc["fields"] = [
  ["priceCents", "Price", "money", "450,000"],
  ["downPaymentCents", "Down payment", "money", "90,000"],
  ["annualRate", "Mortgage rate %", "pct", "6.5"],
  ["propertyTaxRate", "Property tax % a year", "pct", "1.0"],
  ["insuranceAnnualCents", "Insurance a year", "money", "1,800"],
  ["hoaMonthlyCents", "HOA a month", "money", "0"],
];

export const CALCS: Calc[] = [
  { kind: "house_cost", label: "Monthly cost", fields: HOME },
  {
    kind: "house_affordability",
    label: "Afford",
    fields: [...HOME.filter(([k]) => k !== "priceCents"), ["grossMonthlyIncomeCents", "Gross income a month (blank: from pay)", "money", ""], ["monthlyDebtsCents", "Other debt payments a month", "money", "0"]],
  },
  { kind: "rent_vs_buy", label: "Rent or buy", fields: [...HOME, ["rentMonthlyCents", "Rent a month", "money", "2,500"], ["horizonYears", "Years you'd stay", "int", "10"]] },
  {
    kind: "payoff_vs_invest",
    label: "Pay off or invest",
    fields: [
      ["balanceCents", "Mortgage balance", "money", "300,000"],
      ["annualRate", "Rate %", "pct", "6.5"],
      ["remainingMonths", "Months left", "int", "300"],
      ["extraMonthlyCents", "Extra a month", "money", "500"],
    ],
  },
  {
    kind: "refinance",
    label: "Refinance",
    fields: [
      ["balanceCents", "Balance", "money", "300,000"],
      ["currentRate", "Current rate %", "pct", "7"],
      ["remainingMonths", "Months left", "int", "330"],
      ["newRate", "New rate %", "pct", "6"],
      ["closingCostsCents", "Closing costs", "money", "6,000"],
    ],
  },
];

/** The most each count may be: the same limits as the server's. */
const MOST: Record<string, number> = { horizonYears: 100, remainingMonths: 600 };

/** What the boxes come to, or the first thing wrong with them. */
export function toOverrides(calc: Calc, values: Record<string, string>): { overrides: Record<string, unknown>; problem?: undefined } | { overrides: null; problem: string; field: string } {
  const out: Record<string, unknown> = {};
  for (const [key, label, kind] of calc.fields) {
    const raw = (values[key] ?? "").trim();
    const wrong = (problem: string) => ({ overrides: null, problem, field: key });
    if (raw === "") {
      if (key === "grossMonthlyIncomeCents") continue;
      return wrong("Fill in every box with a number.");
    }
    if (kind === "money") {
      const c = parseDollars(raw);
      if (c === null || c < 0) return wrong("Fill in every box with a number.");
      out[key] = c;
      continue;
    }
    const n = Number(raw.replace(/[%,]/g, ""));
    if (!Number.isFinite(n) || n < 0) return wrong("Fill in every box with a number.");
    if (kind === "pct") out[key] = n / 100;
    else {
      const most = MOST[key] ?? 600;
      if (Math.round(n) < 1) return wrong(`${label} has to be 1 or more.`);
      if (Math.round(n) > most) return wrong(`${label} can be ${most} at most.`);
      out[key] = Math.round(n);
    }
  }
  return { overrides: out };
}

/** A monthly saving either way round, without a double negative: "$363/mo saved", "$363/mo more". */
export function savedOrMore(cents: number): string {
  return `${money(Math.abs(cents), { whole: true })}/mo ${cents >= 0 ? "saved" : "more"}`;
}
