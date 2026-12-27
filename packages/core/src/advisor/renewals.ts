import { dollarsShort } from "../benefits.ts";
import { addDays, shortDay } from "../util/money.ts";
import type { Detector, Watched } from "./types.ts";

/** How many days ahead a yearly renewal is raised: time to compare prices or cancel. */
export const RENEWAL_DAYS = 30;

/** Yearly bills that renew by themselves and can be shopped around, besides subscriptions. */
const POLICY_CATEGORIES = ["housing.insurance", "transport.car-insurance", "health.insurance"];

/**
 * A yearly subscription or insurance policy about to charge again. Monthly
 * charges come too often to raise, and other yearly charges (a property tax
 * bill, a yearly visit) aren't renewals anyone can decline.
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
    const findings = rows.map((s): Watched => {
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
    return { findings };
  },
};
