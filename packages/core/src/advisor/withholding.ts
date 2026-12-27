import type { SqlDriver } from "../db/driver.ts";
import { type DerivedFacts, derivedFacts, getPlanProfile, taxDefaults } from "../plan.ts";
import { taxDates } from "../tax/dates.ts";
import { computeFederalTax, type FederalTaxResult } from "../tax/federal.ts";
import { type FilingStatus, TAX_YEARS, type TaxParams, taxParams } from "../tax/params.ts";
import { addDays, shortDay } from "../util/money.ts";
import { estimatesPaid } from "./irsPayments.ts";
import type { Detector, WatchResult } from "./types.ts";

/** Pay stubs older than this can't carry a year's estimate. */
const STALE_DAYS = 45;
/** Before March a year's estimate rests on too few paychecks. */
const FIRST_DAY = "03-01";
/** With this many paychecks left or fewer, a change can't wait. */
const LAST_PAYCHECKS = 3;

/** Whole dollars: these are estimates. */
export const wholeDollars = (cents: number) => `$${Math.round(Math.abs(cents) / 100).toLocaleString("en-US")}`;

export interface Underpayment {
  /** Expected to be owed with the return. */
  owedCents: number;
  /** What withholding and estimated payments have to reach to rule out a penalty. */
  safeCents: number;
  basis: "this_year" | "last_year";
  /** More to pay in, by withholding or a payment, to rule it out. Zero when it's safe already. */
  needCents: number;
}

/**
 * The IRS rule for the penalty on paying too little during the year: none when
 * less than $1,000 is owed, or when payments reach the smaller of 90% of this
 * year's tax and 100% of last year's (110% from a higher income). Without last
 * year's return only the first is used, which can only ask for too much.
 */
export function underpayment(params: TaxParams, status: FilingStatus, result: Pick<FederalTaxResult, "tax" | "withholding" | "balanceDueCents">, last: { taxCents: number; agiCents: number | null } | null): Underpayment {
  const u = params.underpayment;
  const thisYear = Math.round(result.tax.totalCents * u.shareOfThisYear);
  // An unknown income counts as a higher one: the larger share is the safe reading.
  const high = last !== null && (last.agiCents === null || last.agiCents > u.highIncomeAgi[status] * 100);
  const lastYear = last ? Math.round(last.taxCents * (high ? u.shareOfLastYearHighIncome : u.shareOfLastYear)) : Number.POSITIVE_INFINITY;
  const safe = Math.min(thisYear, lastYear);
  const owed = result.balanceDueCents;
  // Withholding that leaves a dollar less than the limit is enough too. Estimated payments don't count for that test.
  const afterWithholding = result.tax.totalCents - (result.withholding.totalCents - result.withholding.estimatedPaymentsCents);
  const need = owed < u.owedUnder * 100 ? 0 : Math.max(0, Math.min(safe - result.withholding.totalCents, afterWithholding - u.owedUnder * 100 + 100));
  return { owedCents: owed, safeCents: safe, basis: lastYear < thisYear ? "last_year" : "this_year", needCents: need };
}

async function lastReturn(db: SqlDriver, year: number): Promise<{ taxCents: number; agiCents: number | null } | null> {
  const [row] = await db.all<{ boxes: string }>("SELECT boxes FROM tax_forms WHERE form = '1040' AND tax_year = ? ORDER BY created_at DESC, id DESC LIMIT 1", [year]);
  if (!row) return null;
  const b = JSON.parse(row.boxes) as Record<string, number>;
  return b.total_tax === undefined ? null : { taxCents: b.total_tax, agiCents: b.adjusted_gross_income ?? null };
}

/**
 * This year's withholding against this year's tax. Until the last estimated
 * payment is due in January, it still looks at the year that just ended.
 */
export const withholdingDetector: Detector = {
  name: "withholding",
  async detect(db, today) {
    const lastDay = `${Number(today.slice(0, 4)) - 1}-12-31`;
    const finalPayment = taxDates(Number(lastDay.slice(0, 4)))?.estimated[3];
    return look(db, finalPayment && today <= finalPayment ? lastDay : today, today);
  },
};

async function look(db: SqlDriver, asOf: string, today: string): Promise<WatchResult> {
  const year = Number(asOf.slice(0, 4));
  if (asOf.slice(5) < FIRST_DAY) return { findings: [] };
  const profile = await getPlanProfile(db);
  const facts = await derivedFacts(db, asOf);
  const entered = !!profile.tax?.earners.length;
  if (!entered && (!facts.payroll.length || facts.payroll.some((p) => p.latest_pay_date < addDays(asOf, -STALE_DAYS)))) return { findings: [] };
  if (!TAX_YEARS.includes(year)) return { findings: [], gaps: [`Withholding for ${year}: the IRS figures aren't on file.`] };
  const { input } = await taxDefaults(db, asOf, profile, facts);
  if (!input) return { findings: [] };
  const paid = input.estimatedPaymentsCents ?? (await estimatesPaid(db, year, today));
  const result = computeFederalTax({ ...input, estimatedPaymentsCents: paid });
  const params = taxParams(year);
  const last = await lastReturn(db, year - 1);
  const u = underpayment(params, input.filingStatus, result, last);
  if (u.owedCents < params.underpayment.owedUnder * 100) return { findings: [] };

  const dates = taxDates(year);
  const paydays = daysLeft(facts, today);
  const filing = dates?.filing ? shortDay(dates.filing, today) : "the filing date";
  const january = dates?.estimated[3] ?? null;
  const owed = wholeDollars(u.owedCents);
  const each = paydays.length ? wholeDollars(Math.ceil(u.needCents / paydays.length / 100) * 100) : null;
  const pay = january && today <= january ? `pay ${wholeDollars(u.needCents)} as an estimated payment by ${shortDay(january, today)}, which keeps a penalty small rather than ruling it out` : null;
  const extra = each ? `have ${each} more withheld from each of the ${paydays.length} paycheck${paydays.length === 1 ? "" : "s"} left (Form W-4, line 4(c))` : null;
  const action = [extra, pay].filter(Boolean).join(", or ");
  const alone = input.filingStatus === "mfj" && input.earners.length === 1;
  const risk = u.needCents > 0;
  return {
    findings: [
      {
        key: `tax:withholding:${year}`,
        kind: "tax",
        title: risk ? `About ${owed} short on ${year} federal tax, with a penalty possible` : `Expect to owe about ${owed} in federal tax for ${year}`,
        detail: risk
          ? `The tax comes to about ${wholeDollars(result.tax.totalCents)} and withholding is heading for ${wholeDollars(result.withholding.totalCents)}. To rule out a penalty it has to reach ${wholeDollars(u.safeCents)}, ${
              u.basis === "last_year" ? `from ${year - 1}'s tax` : `90% of this year's tax${last ? "" : ` (${year - 1}'s return isn't saved here, and it could lower that)`}`
            }, or leave less than $1,000 owed. Extra withholding counts as paid through the whole year, even late in it; a payment counts from the day it's made.`
          : `The tax comes to about ${wholeDollars(result.tax.totalCents)} and withholding is heading for ${wholeDollars(result.withholding.totalCents)}. That's enough to avoid a penalty, so the rest is simply due with the return.`,
        action: risk ? (action ? `${action[0]!.toUpperCase()}${action.slice(1)}.` : `Set aside ${owed} for ${filing}, and expect a penalty on top.`) : `Set aside about ${owed} by ${filing}.`,
        sure: `An estimate from ${entered ? "the pay entered in the Plan" : "pay stubs"}, assuming the paychecks left look like the last one. Credits, such as the child tax credit, aren't counted and would lower it.${
          alone ? " Only one person's pay is in it; a spouse's pay would change it." : ""
        }`,
        math: {
          tax_cents: result.tax.totalCents,
          paid_in_cents: result.withholding.totalCents,
          estimated_payments_cents: paid,
          owed_cents: u.owedCents,
          safe_cents: u.safeCents,
          need_cents: u.needCents,
          paychecks_left: paydays.length,
        },
        sources: [
          `IRS Form 1040-ES (${year}), General Rule`,
          "IRS Instructions for Form 2210, line 11",
          entered ? "Pay entered in the Plan" : `Pay stubs through ${shortDay(facts.payroll.map((p) => p.latest_pay_date).sort().at(-1)!, today)}`,
          ...(last ? [`${year - 1} tax return`] : []),
        ],
        priority: !risk ? "low" : paydays.length <= LAST_PAYCHECKS ? "high" : "normal",
        due_on: risk ? (paydays.at(-1) ?? january) : (dates?.filing ?? null),
        value_cents: Math.round(u.owedCents / 100) * 100,
      },
    ],
  };
}

/** Everyone's paydays still to come. */
const daysLeft = (facts: DerivedFacts, today: string) => facts.payroll.flatMap((p) => p.remaining_pay_dates.filter((d) => d > today)).sort();
