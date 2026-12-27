import { dollarsShort } from "../benefits.ts";
import type { SqlDriver } from "../db/driver.ts";
import { type TaxDates, taxDates } from "../tax/dates.ts";
import { taxParams, TAX_YEARS } from "../tax/params.ts";
import { addDays, shortDay } from "../util/money.ts";
import { contributions, type LimitKind } from "../wealth.ts";
import type { Detector, Watched, WatchResult } from "./types.ts";

/** Days before the return is due that it's raised, and that it becomes important. */
const FILING_NOTICE_DAYS = 45;
const FILING_FINAL_DAYS = 14;
/** Days before an estimated payment is due that it's raised, and that it becomes important. */
const ESTIMATE_NOTICE_DAYS = 21;
const ESTIMATE_FINAL_DAYS = 7;

/**
 * Tax days a household can miss: an estimated payment, the return itself, and
 * the last day to put money in an IRA or HSA for the year before. The dates
 * come from `tax/dates.ts` and the limits from `tax/params/`, each with its
 * IRS source. The yearly forms from brokers are a manual task already.
 */
export const taxDatesDetector: Detector = {
  name: "tax_dates",
  async detect(db, today) {
    const parts = [await estimatedPayment(db, today), await filing(db, today), await lastYearsRoom(db, today)];
    return { findings: parts.flatMap((p) => p.findings), gaps: parts.flatMap((p) => p.gaps ?? []) };
  },
};

const NOTHING: WatchResult = { findings: [] };
const yearOf = (day: string) => Number(day.slice(0, 4));

/** Payments to the IRS as banks name them. A refund is money in, so it isn't one. */
async function irsPayments(db: SqlDriver, from: string, to: string): Promise<{ date: string; cents: number }[]> {
  const rows = await db.all<{ date: string; cents: number; text: string }>(
    `SELECT t.posted_date AS date, -t.amount_cents AS cents, UPPER(t.description_raw || ' ' || COALESCE(t.merchant_raw, '')) AS text
     FROM transactions t WHERE t.removed_at IS NULL AND t.parent_id IS NULL AND t.excluded = 0 AND t.amount_cents < 0 AND t.posted_date BETWEEN ? AND ?
     ORDER BY t.posted_date`,
    [from, to],
  );
  return rows.filter((r) => /\bIRS\b|INTERNAL REVENUE|USATAXPYMT/.test(r.text)).map(({ date, cents }) => ({ date, cents }));
}

/**
 * Whether a payment was made around the June, September or January date. One in
 * April may only settle the return, so it doesn't show that a household pays
 * estimates.
 */
const looksEstimated = (date: string) => {
  const day = date.slice(5);
  return (day >= "05-25" && day <= "06-20") || (day >= "08-25" && day <= "09-20") || day >= "12-15" || day <= "01-20";
};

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
    sources: [next.source, "Payments to the IRS in linked accounts"],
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

const ROOM: Partial<Record<LimitKind, { name: string; source: (d: TaxDates) => string; limitSource: string; check: string }>> = {
  ira: {
    name: "IRA",
    source: (d) => d.iraSource,
    limitSource: "IRS Notice 2025-67",
    check: "Income can lower what's allowed in a Roth IRA or deductible in a traditional one, and age 50 raises the limit; neither is counted here.",
  },
  hsa: {
    name: "HSA",
    source: (d) => d.hsaSource,
    limitSource: "IRS Rev. Proc. 2025-19",
    check: "The limit is for a full year on a high-deductible plan, counts an employer's money, and leaves out the extra allowed from age 55.",
  },
};

/** From January to the filing day: IRA and HSA money that can still count for last year. */
async function lastYearsRoom(db: SqlDriver, today: string): Promise<WatchResult> {
  const year = yearOf(today) - 1;
  if (today.slice(5) >= "05-01") return NOTHING;
  const [last, earlier, since] = [await contributions(db, year), await contributions(db, year - 1), await contributions(db, year + 1)];
  // Someone who put money in a year ago but none last year may have forgotten.
  const people = new Map([...earlier, ...last].filter((l) => ROOM[l.kind]).map((l) => [`${l.owner_id}|${l.kind}`, l]));
  if (!people.size) return NOTHING;
  const dates = taxDates(year);
  if (!dates?.filing || !TAX_YEARS.includes(year)) return { findings: [], gaps: [`IRA and HSA room for ${year}: the IRS limits or dates aren't on file.`] };
  if (today > dates.filing) return NOTHING;
  const params = taxParams(year);
  const by = shortDay(dates.filing, today);
  const findings: Watched[] = [];
  for (const [who, line] of people) {
    const rule = ROOM[line.kind]!;
    const now = last.find((l) => `${l.owner_id}|${l.kind}` === who);
    // Every line of a kind has the same limit, whichever year it came from; last year's is the one that counts.
    const limit = now?.limit_cents ?? (line.kind === "ira" ? params.ira.limit * 100 : null);
    if (limit === null) continue;
    const put = now?.cents ?? 0;
    const room = limit - put;
    if (room <= 0) continue;
    const recent = since.find((l) => `${l.owner_id}|${l.kind}` === who)?.cents ?? 0;
    findings.push({
      key: `tax:room:${line.kind}:${year}:${line.owner_id}`,
      kind: "tax",
      title: `${line.owner_name === "Me" ? "You" : line.owner_name.split(" ")[0]} can still put up to ${dollarsShort(room)} in an ${rule.name} for ${year}`,
      detail: `${dollarsShort(put)} of the ${dollarsShort(limit)} limit went in during ${year}, and money added by ${by} can still count for ${year}.${
        recent ? ` ${dollarsShort(recent)} went in since January; if that was marked for ${year}, there's less room.` : ""
      }`,
      action: `Decide by ${by} whether to add more, and tell the provider it's for ${year}.`,
      sure: `The limit and the date are the IRS's; the room is only what linked accounts show. ${rule.check}`,
      math: { limit_cents: limit, contributed_cents: put, contributed_since_january_cents: recent },
      sources: [rule.source(dates), dates.filingSource, rule.limitSource, "Contributions in linked accounts"],
      priority: dates.filing <= addDays(today, FILING_NOTICE_DAYS) ? "normal" : "low",
      due_on: dates.filing,
      value_cents: room,
    });
  }
  return { findings };
}
