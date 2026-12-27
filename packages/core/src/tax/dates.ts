/**
 * The days that matter to a household for one tax year, each read from the IRS
 * source it names (opened 2026-12-27). A date the IRS hasn't published yet is
 * null, and a year without a row isn't watched: nothing is worked out from the
 * usual pattern, because weekends and holidays move these days.
 */
export interface TaxDates {
  /** Estimated tax payments for the year, in order. */
  estimated: (string | null)[];
  estimatedSource: string;
  /** The day the year's return is due, and the last day to put money in an IRA or HSA for that year. */
  filing: string | null;
  filingSource: string;
  iraSource: string;
  hsaSource: string;
}

const PUB_590A = "IRS Publication 590-A, When Can Contributions Be Made? (until the return's due date, not including extensions)";

const BY_YEAR: Record<number, TaxDates> = {
  2026: {
    estimated: ["2026-04-15", "2026-06-15", "2026-09-15", "2027-01-15"],
    estimatedSource: "IRS Form 1040-ES (2026), Payment Due Dates",
    filing: "2027-04-15",
    filingSource: "IRS Publication 509 (2027), General Tax Calendar, April 15",
    iraSource: PUB_590A,
    hsaSource: "IRS Instructions for Form 8889 (2026): contributions for 2026 through April 15, 2027",
  },
  2027: {
    // The January 2028 payment is in the 2028 calendar, which isn't out.
    estimated: ["2027-04-15", "2027-06-15", "2027-09-15", null],
    estimatedSource: "IRS Publication 509 (2027), General Tax Calendar",
    filing: null,
    filingSource: "",
    iraSource: PUB_590A,
    hsaSource: "",
  },
};

export function taxDates(year: number): TaxDates | null {
  return BY_YEAR[year] ?? null;
}
