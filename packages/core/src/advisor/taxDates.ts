import { dollarsShort } from "../benefits.ts";
import type { SqlDriver } from "../db/driver.ts";
import { taxDates } from "../tax/dates.ts";
import { addDays, shortDay } from "../util/money.ts";
import { irsPayments, looksEstimated } from "./irsPayments.ts";
import type { Detector, Watched, WatchResult } from "./types.ts";

/** Days before the return is due that it's raised, and that it becomes important. */
const FILING_NOTICE_DAYS = 45;
const FILING_FINAL_DAYS = 14;
/** Days before an estimated payment is due that it's raised, and that it becomes important. */
const ESTIMATE_NOTICE_DAYS = 21;
const ESTIMATE_FINAL_DAYS = 7;

/**
 * Tax days a household can miss: an estimated payment and the return itself.
 * The dates come from `tax/dates.ts`, each with its IRS source. The yearly
 * forms from brokers are a manual task already, and the last day for IRA and
 * HSA money is with the room left in them (`contributionRoom.ts`).
 */
export const taxDatesDetector: Detector = {
  name: "tax_dates",
  async detect(db, today) {
    const parts = [await estimatedPayment(db, today), await filing(db, today)];
    return { findings: parts.flatMap((p) => p.findings), gaps: parts.flatMap((p) => p.gaps ?? []) };
  },
};

const NOTHING: WatchResult = { findings: [] };
const yearOf = (day: string) => Number(day.slice(0, 4));

/** The next estimated payment, for a household that has been making them. */
async function estimatedPayment(db: SqlDriver, today: string): Promise<WatchResult> {
  const paid = await irsPayments(db, addDays(today, -400), today);
  const usual = paid.filter((p) => looksEstimated(p.date)).at(-1);
  if (!usual) return NOTHING;
  const gaps: string[] = [];
  const years = [yearOf(today) - 1, yearOf(today)];
  const due = years.flatMap((year) => {
    const d = taxDates(year);
    if (!d) {
      // Last year's only date left is in January.
      if (year === yearOf(today) || today < `${yearOf(today)}-02`) gaps.push(`Estimated tax payments for ${year}: the IRS dates aren't on file.`);
      return [];
    }
    return d.estimated.flatMap((date, i) => {
      if (!date && year === yearOf(today) && today >= `${year}-12`) gaps.push(`The last estimated tax payment for ${year}: its IRS date isn't on file.`);
      return date ? [{ year, n: i + 1, date, before: d.estimated[i - 1] ?? `${year}-01-20`, source: d.estimatedSource }] : [];
    });
  });
  const next = due.filter((d) => d.date >= today).sort((a, b) => a.date.localeCompare(b.date))[0];
  if (!next || next.date > addDays(today, ESTIMATE_NOTICE_DAYS)) return { findings: [], gaps };
  // Anything paid after the payment before this one was due (and had time to post) is this one.
  if (paid.some((p) => p.date > addDays(next.before, 7))) return { findings: [], gaps };
  const by = shortDay(next.date, today);
  const finding: Watched = {
    key: `tax:estimated:${next.year}:${next.n}`,
    kind: "tax",
    title: `Estimated tax payment ${next.n} of 4 for ${next.year} is due ${by}`,
    detail: `The last estimated payment was ${dollarsShort(usual.cents)} on ${shortDay(usual.date, today)}, and none is recorded for this date yet. Paying late can bring a penalty even when a refund is due.${
      next.n === 4 && next.year === 2026 ? " It can be skipped if the 2026 return is filed, and all the tax paid, by Feb 1, 2027." : ""
    }`,
    action: `Work out the amount and pay it at irs.gov/payments by ${by}.`,
    sure: "The date is the IRS's. The amount is only what was paid last time, and a payment from an account that isn't linked wouldn't show here.",
    math: { last_payment_cents: usual.cents, last_payment_on: usual.date },
    sources: [next.source, "IRS Instructions for Form 2210 (penalty even with a refund)", "Payments to the IRS in linked accounts"],
    priority: next.date <= addDays(today, ESTIMATE_FINAL_DAYS) ? "high" : "normal",
    due_on: next.date,
    value_cents: usual.cents,
  };
  return { findings: [finding], gaps };
}

/** Last year's return, for someone who had pay that year and hasn't saved a filed return. */
async function filing(db: SqlDriver, today: string): Promise<WatchResult> {
  const year = yearOf(today) - 1;
  const [row] = await db.all<{ paid: number; filed: number }>(
    `SELECT (SELECT COUNT(*) FROM paychecks WHERE pay_date BETWEEN ? AND ?) AS paid,
       (SELECT COUNT(*) FROM tax_forms WHERE form = '1040' AND tax_year = ?) AS filed`,
    [`${year}-01-01`, `${year}-12-31`, year],
  );
  if (!row?.paid || row.filed) return NOTHING;
  const dates = taxDates(year);
  if (!dates?.filing) return noFilingDate(year, today);
  if (today > dates.filing || dates.filing > addDays(today, FILING_NOTICE_DAYS)) return NOTHING;
  const by = shortDay(dates.filing, today);
  return {
    findings: [
      {
        key: `tax:filing:${year}`,
        kind: "deadline",
        title: `The ${year} federal tax return is due ${by}`,
        detail: `No filed ${year} return is saved here. Form 4868 gives six more months to file, but not to pay: what's owed is still due ${by}.`,
        action: `File by ${by}, or ask for the extension and pay what you expect to owe. Then save the return as a PDF.`,
        sure: "The date is the IRS's. If it's already filed, saving the return clears this.",
        sources: [dates.filingSource],
        priority: dates.filing <= addDays(today, FILING_FINAL_DAYS) ? "high" : "normal",
        due_on: dates.filing,
        value_cents: null,
      },
    ],
  };
}

/** Only worth saying in the months when the date would matter. */
const noFilingDate = (year: number, today: string): WatchResult => (today.slice(5) < "05-01" ? { findings: [], gaps: [`The due date of the ${year} return: the IRS date isn't on file.`] } : NOTHING);
