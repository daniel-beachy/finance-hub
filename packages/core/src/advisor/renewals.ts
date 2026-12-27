import { dollarsShort } from "../benefits.ts";
import { currentBills } from "../bills.ts";
import { normalizeMerchant } from "../categorize/normalize.ts";
import type { SqlDriver } from "../db/driver.ts";
import { merchantLikeness } from "../orders/matchReceipts.ts";
import { addMonths, type Charge, daysBetween, loadCharges, RECURRING_RULES, SUBSCRIPTION_CATEGORIES } from "../recurring.ts";
import { addDays, shortDay } from "../util/money.ts";
import { announced, lastTimeText, payeeName, RENEWAL_NOTICE_DAYS } from "./bills.ts";
import { isStorefront } from "./services.ts";
import type { Detector, Watched } from "./types.ts";

/** How many days ahead a yearly renewal is raised: time to compare prices or cancel. */
export const RENEWAL_DAYS = 30;
/** A notice speaks for the yearly charge expected this close to its day. */
const SAME_RENEWAL_DAYS = 45;

/** Yearly bills that renew by themselves and can be shopped around, besides subscriptions. */
const POLICY_CATEGORIES = ["housing.insurance", "transport.car-insurance", "health.insurance"];

/** Two charges this close to a year apart are a renewal; a yearly sale rarely falls on the same day. */
const YEAR_SLACK_DAYS = 5;

/**
 * Yearly charges with only two behind them. A series takes three, which for a
 * yearly one is two full years of history, more than most banks send.
 */
async function secondYears(db: SqlDriver): Promise<{ last: Charge; next: string; key: string }[]> {
  const taken = new Set((await db.all<{ id: string }>("SELECT transaction_id AS id FROM recurring_members")).map((r) => r.id));
  const byMerchant = new Map<string, Charge[]>();
  for (const c of await loadCharges(db)) byMerchant.set(c.merchant, [...(byMerchant.get(c.merchant) ?? []), c]);
  const out: { last: Charge; next: string; key: string }[] = [];
  for (const [merchant, [a, b, ...more]] of byMerchant) {
    if (!a || !b || more.length || taken.has(a.id) || taken.has(b.id) || isStorefront(b.label)) continue;
    if (!b.category_id || !(SUBSCRIPTION_CATEGORIES.has(b.category_id) || POLICY_CATEGORIES.includes(b.category_id))) continue;
    if (Math.abs(daysBetween(addMonths(a.date, 12), b.date)) > YEAR_SLACK_DAYS || Math.abs(b.cents - a.cents) > -a.cents * RECURRING_RULES.amountTolerance) continue;
    const next = addMonths(b.date, 12);
    out.push({ last: b, next, key: `renewal:${merchant}:${next.slice(0, 4)}` });
  }
  return out;
}

/**
 * A yearly subscription or insurance policy about to charge again. Monthly
 * charges come too often to raise, and other yearly charges (a property tax
 * bill, a yearly visit) aren't renewals anyone can decline. A renewal notice
 * takes the place of the date and price guessed from last year's charge, and
 * keeps the answer given to it. One with a higher price is for the prices watcher.
 */
export const renewalsDetector: Detector = {
  name: "renewals",
  async detect(db, today) {
    const rows = await db.all<{
      id: string;
      label: string;
      typical_amount_cents: number;
      previous_amount_cents: number | null;
      next_expected_date: string;
      last_date: string;
      is_subscription: number;
      account_name: string | null;
    }>(
      `SELECT s.id, s.label, s.typical_amount_cents, s.previous_amount_cents, s.next_expected_date, s.last_date, s.is_subscription, a.name AS account_name
       FROM recurring_series s LEFT JOIN accounts a ON a.id = s.account_id
       WHERE s.status = 'active' AND s.cadence = 'yearly' AND s.next_expected_date BETWEEN ? AND ?
         AND (s.is_subscription = 1 OR s.category_id IN (${POLICY_CATEGORIES.map(() => "?").join(", ")}))
       ORDER BY s.next_expected_date, s.label`,
      [today, addDays(today, RENEWAL_DAYS), ...POLICY_CATEGORIES],
    );
    const notices = (await currentBills(db, today)).filter((b) => b.kind === "renewal" && !b.paid && b.due_on >= today && b.due_on <= addDays(today, RENEWAL_NOTICE_DAYS));
    const pairs = await secondYears(db);
    const near = (due: string, next: string) => Math.abs(daysBetween(due, next)) <= SAME_RENEWAL_DAYS;
    /** The key a yearly charge's own finding has, when the notice is about that one. */
    const keyOf = (b: (typeof notices)[number]): string | null => {
      const s = b.series;
      if (!s) return pairs.find((p) => near(b.due_on, p.next) && merchantLikeness(normalizeMerchant(null, p.last.label).key, normalizeMerchant(null, b.payee).key) === 2)?.key ?? null;
      if (s.cadence !== "yearly" || s.status !== "active") return null;
      const next = s.next_expected_date;
      return near(b.due_on, next) ? `renewal:${s.id}:${next.slice(0, 4)}` : null;
    };
    const spokenFor = new Set(notices.map(keyOf));
    const fromNotices = notices
      .filter((b) => !announced(b, today))
      .map((b): Watched => {
        const due = shortDay(b.due_on, today);
        const cost = b.amount_cents ? ` for ${dollarsShort(b.amount_cents)}` : "";
        return {
          key: keyOf(b) ?? `renewal:bill:${b.id}`,
          kind: "subscription",
          title: `${payeeName(b)} renews ${due}${cost}`,
          detail: [`${b.payee} says so in a notice.`, lastTimeText(b, today)].filter(Boolean).join(" "),
          action: `Still want it? If not, cancel before ${due}.`,
          sure: "The day and the price are the notice's own.",
          math: { bill_id: b.id, amount_cents: b.amount_cents, last_cents: b.last?.cents ?? null },
          sources: [`${b.payee}'s renewal notice for ${due}`],
          priority: "normal",
          due_on: b.due_on,
          value_cents: b.amount_cents,
        };
      });
    const names = new Map((await db.all<{ id: string; name: string }>("SELECT id, name FROM accounts")).map((r) => [r.id, r.name]));
    const yearly = [
      ...rows.map((s) => ({ ...s, key: `renewal:${s.id}:${s.next_expected_date.slice(0, 4)}`, series_id: s.id as string | null, sure: "The date and price are what last year's charge suggests; the company may have changed either." })),
      ...pairs
        .filter((p) => p.next >= today && p.next <= addDays(today, RENEWAL_DAYS))
        .map(({ last, next, key }) => ({
          key,
          series_id: null,
          label: last.label,
          typical_amount_cents: last.cents,
          next_expected_date: next,
          last_date: last.date,
          is_subscription: SUBSCRIPTION_CATEGORIES.has(last.category_id!) ? 1 : 0,
          account_name: names.get(last.account_id) ?? null,
          sure: "It has charged twice, a year apart, so the date and price are a guess from that; the company may have changed either.",
        })),
    ].sort((a, b) => (a.next_expected_date < b.next_expected_date ? -1 : a.next_expected_date > b.next_expected_date ? 1 : 0));
    const findings = yearly.filter((s) => !spokenFor.has(s.key)).map((s): Watched => {
      const cents = Math.abs(s.typical_amount_cents);
      const by = shortDay(s.next_expected_date, today);
      return {
        key: s.key,
        kind: s.is_subscription ? "subscription" : "deadline",
        title: `${s.label} renews around ${by} for about ${dollarsShort(cents)}`,
        detail: `It charged ${dollarsShort(cents)} on ${shortDay(s.last_date, today)}${s.account_name ? ` on ${s.account_name}` : ""}, and it charges once a year.`,
        action: s.is_subscription ? `Still want it? If not, cancel before ${by}.` : `Compare prices before ${by}, while changing is easy.`,
        sure: s.sure,
        math: { last_charge_cents: cents, last_date: s.last_date, series_id: s.series_id },
        sources: [`${s.label}'s yearly charges`],
        priority: s.is_subscription ? "normal" : "low",
        due_on: s.next_expected_date,
        value_cents: cents,
      };
    });
    return { findings: [...findings, ...fromNotices] };
  },
};
