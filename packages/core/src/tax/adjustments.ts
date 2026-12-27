import { roundDiv } from "./math.ts";
import type { FilingStatus, TaxParams } from "./params.ts";

/** An amount taken off income before AGI, with the facts that decide whether and how much of it counts. */
export interface Adjustment {
  kind: "student_loan_interest";
  /** Interest paid during the tax year, required and voluntary. */
  paidCents: number;
  /** The loan was only for the education costs of the taxpayer, the spouse or a dependent, and the taxpayer or spouse owes it. */
  qualified: boolean;
  /** The lender is a relative, or the loan comes from an employer's plan. */
  fromRelative?: boolean;
  /** Someone else claims the taxpayer as a dependent. */
  claimedAsDependent?: boolean;
}

export interface AdjustmentResult {
  kind: Adjustment["kind"];
  paidCents: number;
  allowedCents: number;
  /** AGI before this deduction, which decides how much of it is left. */
  magiCents: number;
  /** Why less than what was paid counts, or null when all of it does. */
  why: string | null;
}

const usd = (dollars: number) => `$${dollars.toLocaleString("en-US")}`;

/**
 * The student loan interest deduction: IRS Publication 970 (2025), chapter 4,
 * Worksheet 4-1, with the tax year's own amounts. `magiCents` is AGI worked
 * out without this deduction. `form` rounds the worksheet's decimal to three
 * places, as line 12 allows.
 */
export function studentLoanInterest(rule: TaxParams["studentLoanInterest"], status: FilingStatus, a: Adjustment, magiCents: number, form = false): AdjustmentResult {
  const none = (why: string): AdjustmentResult => ({ kind: a.kind, paidCents: a.paidCents, allowedCents: 0, magiCents, why });
  if (status === "mfs") return none("A married couple filing separately can't deduct student loan interest.");
  if (a.fromRelative) return none("Interest on a loan from a relative or an employer's plan can't be deducted.");
  if (!a.qualified) return none("Only a loan taken out solely for education costs counts, and only for someone who has to pay it back.");
  if (a.claimedAsDependent) return none("Someone claimed as a dependent on another return can't deduct it.");
  const max = rule.max * 100; // line 1
  const most = Math.min(Math.max(0, a.paidCents), max);
  const from = rule.phaseOutFrom[status] * 100; // line 10
  const range = rule.phaseOutTo[status] * 100 - from;
  const over = Math.min(Math.max(0, magiCents - from), range); // line 11
  const lost = form ? roundDiv(most * roundDiv(over * 1000, range), 1000) : roundDiv(most * over, range); // lines 12 and 13
  const why =
    over === range
      ? `None is left at this income: it ends at ${usd(rule.phaseOutTo[status])}.`
      : over > 0
        ? `It shrinks between ${usd(rule.phaseOutFrom[status])} and ${usd(rule.phaseOutTo[status])} of income${a.paidCents > max ? `, from a limit of ${usd(rule.max)}` : ""}.`
        : a.paidCents > max
          ? `The limit is ${usd(rule.max)} a return.`
          : null;
  return { kind: a.kind, paidCents: a.paidCents, allowedCents: most - lost, magiCents, why };
}
