import type { SqlDriver } from "../db/driver.ts";
import { GIFT_RULES } from "../gifts.ts";
import type { PayrollYear } from "../payroll.ts";
import { derivedFacts, getPlanProfile, giftsGiven, taxDefaults } from "../plan.ts";
import { computeFederalTax, type ItemizedInput } from "../tax/federal.ts";
import { TAX_YEARS } from "../tax/params.ts";
import { addDays } from "../util/money.ts";
import type { Detector, WatchResult } from "./types.ts";
import { wholeDollars } from "./withholding.ts";

/** Late enough to see what a year's giving comes to, early enough to act on it. */
const FIRST_DAY = "10-01";
const SOON_DAYS = 30;
/** Less than this over two years isn't worth rearranging gifts for. */
const SMALLEST_SAVING_CENTS = 10_000;
/** IRS Publication 526, limits based on 60% of AGI: more cash than this share of income isn't deducted in one year. */
const SHARE_OF_INCOME = 0.6;

/**
 * Two years of gifts in one. Gifts below what makes itemizing worth it add
 * little to the standard deduction; next year's given by December 31 as well
 * can lift one year over it, and the year after still gets the standard
 * deduction. Both years are worked out with this year's figures, since next
 * year's aren't known.
 */
export const bunchingDetector: Detector = {
  name: "bunching",
  async detect(db, today) {
    return today.slice(5) < FIRST_DAY ? { findings: [] } : look(db, today);
  },
};

async function look(db: SqlDriver, today: string): Promise<WatchResult> {
  const year = Number(today.slice(0, 4));
  const profile = await getPlanProfile(db);
  const given = await giftsGiven(db, year, profile.filing_status);
  if (given <= 0) return { findings: [] };
  if (!TAX_YEARS.includes(year)) return { findings: [], gaps: [`Two years of gifts in one, for ${year}: the IRS figures aren't on file.`] };
  const facts = await derivedFacts(db, today);
  const { input } = await taxDefaults(db, today, profile, facts);
  // An amount entered by hand may hold more than the recorded gifts: leave that to a person.
  if (!input || input.charitableCashCents !== given || (input.deduction ?? "best") !== "best") return { findings: [] };
  const itemized: ItemizedInput = input.itemized ?? { stateAndLocalTaxesCents: facts.payroll.reduce((n, p) => n + stateTax(p), 0) };
  const tax = (charity: number) => computeFederalTax({ ...input, itemized, charitableCashCents: charity });
  const [none, usual, both] = [tax(0), tax(given), tax(given * 2)];
  const saved = 2 * usual.tax.totalCents - both.tax.totalCents - none.tax.totalCents;
  const pays = usual.deduction.used === "standard" && both.deduction.used === "itemized" && saved >= SMALLEST_SAVING_CENTS;
  if (!pays || given * 2 > both.income.agiCents * SHARE_OF_INCOME) return { findings: [] };
  const by = `Dec 31, ${year}`;
  const others = Math.max(0, both.deduction.itemizedCents - both.deduction.itemizedDetail.charityAllowedCents);
  return {
    findings: [
      {
        key: `tax:bunching:${year}`,
        kind: "tax",
        title: `Giving ${year + 1}'s gifts in ${year} too could save about ${wholeDollars(saved)} in tax`,
        detail: `${wholeDollars(given)} is recorded for ${year}. The same again each year stays under the standard deduction, so most of it saves no tax. Both years' gifts in ${year} would make itemizing worth it: ${wholeDollars(both.deduction.itemizedCents)} against ${wholeDollars(none.deduction.standardCents)}. In ${year + 1}, with no gifts, the standard deduction still applies.`,
        action: `If you'd give about the same next year, give it by ${by}. A gift by card counts on the day it's charged. A donor-advised fund takes the money now and lets you choose the charities later. Get a written acknowledgment for each gift of ${wholeDollars(GIFT_RULES.receiptCents)} or more.`,
        sure: `An estimate over the two years together, with ${year}'s figures for both because ${year + 1}'s aren't on file. It counts ${others ? `${wholeDollars(others)} of other itemized deductions${input.itemized ? "" : " (state tax on pay stubs)"}` : "no other itemized deductions"}; ${
          input.itemized ? "others would change it" : "mortgage interest or property tax would change it"
        }. It only helps if the giving itself doesn't grow because of it.`,
        math: {
          given_cents: given,
          saved_cents: saved,
          tax_each_year_cents: usual.tax.totalCents,
          tax_both_in_one_cents: both.tax.totalCents,
          tax_without_gifts_cents: none.tax.totalCents,
          itemized_cents: both.deduction.itemizedCents,
          standard_cents: none.deduction.standardCents,
        },
        sources: [`IRS Form 1040-ES (${year}), standard deduction and charitable contributions`, "IRS Publication 526 (2025), When To Deduct and Limits on Deductions", "Gifts recorded on the Documents page"],
        priority: `${year}-12-31` <= addDays(today, SOON_DAYS) ? "normal" : "low",
        due_on: `${year}-12-31`,
        value_cents: Math.round(saved / 100) * 100,
      },
    ],
  };
}

/** State and local income tax a year of paychecks withholds, the part of Schedule A pay stubs can show. */
const stateTax = (p: PayrollYear) =>
  (["state_tax", "local_tax"] as const).reduce((n, k) => n + (p.ytd[k] ?? 0) + (p.per_period[k] ?? 0) * p.remaining_pay_dates.length, 0);
