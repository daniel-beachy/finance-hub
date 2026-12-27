import { dollarsShort } from "../benefits.ts";
import { currentBills } from "../bills.ts";
import { addDays, shortDay } from "../util/money.ts";
import { announced, lastTimeText, payeeName, RENEWAL_NOTICE_DAYS } from "./bills.ts";
import type { Detector, Watched } from "./types.ts";

/** How many days ahead a yearly renewal is raised: time to compare prices or cancel. */
export const RENEWAL_DAYS = 30;
/** A notice speaks for the yearly charge expected this close to its day. */
const SAME_RENEWAL_DAYS = 45;

/** Yearly bills that renew by themselves and can be shopped around, besides subscriptions. */
const POLICY_CATEGORIES = ["housing.insurance", "transport.car-insurance", "health.insurance"];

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
    /** The key a yearly charge's own finding has, when the notice is about that one. */
    const keyOf = (b: (typeof notices)[number]): string | null => {
      const s = b.series;
      if (!s || s.cadence !== "yearly" || s.status !== "active") return null;
      const next = s.next_expected_date;
      return b.due_on >= addDays(next, -SAME_RENEWAL_DAYS) && b.due_on <= addDays(next, SAME_RENEWAL_DAYS) ? `renewal:${s.id}:${next.slice(0, 4)}` : null;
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
    const findings = rows.filter((s) => !spokenFor.has(`renewal:${s.id}:${s.next_expected_date.slice(0, 4)}`)).map((s): Watched => {
      const cents = Math.abs(s.typical_amount_cents);
      const by = shortDay(s.next_expected_date, today);
      return {
        key: `renewal:${s.id}:${s.next_expected_date.slice(0, 4)}`,
        kind: s.is_subscription ? "subscription" : "deadline",
        title: `${s.label} renews around ${by} for about ${dollarsShort(cents)}`,
        detail: `It charged ${dollarsShort(cents)} on ${shortDay(s.last_date, today)}${s.account_name ? ` on ${s.account_name}` : ""}, and it charges once a year.`,
        action: s.is_subscription ? `Still want it? If not, cancel before ${by}.` : `Compare prices before ${by}, while changing is easy.`,
        sure: "The date and price are what last year's charge suggests; the company may have changed either.",
        math: { last_charge_cents: cents, last_date: s.last_date, series_id: s.id },
        sources: [`${s.label}'s yearly charges`],
        priority: s.is_subscription ? "normal" : "low",
        due_on: s.next_expected_date,
        value_cents: cents,
      };
    });
    return { findings: [...findings, ...fromNotices] };
  },
};
