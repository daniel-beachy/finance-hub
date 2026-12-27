import { dollarsShort } from "../benefits.ts";
import { GIFT_RULES } from "../gifts.ts";
import { addDays, shortDay } from "../util/money.ts";
import type { Detector, Watched } from "./types.ts";

/** Days before the employer's last day to ask that it becomes important. */
const FINAL_DAYS = 21;

/** An employer match nobody has asked for yet, and one asked for long ago that hasn't been paid. */
export const giftMatchesDetector: Detector = {
  name: "gift_matches",
  async detect(db, today) {
    const rows = await db.all<{ id: string; charity: string; date: string; amount_cents: number; match_status: string; match_cents: number | null; match_requested_on: string | null; match_due_on: string | null }>(
      `SELECT id, charity, date, amount_cents, match_status, match_cents, match_requested_on, match_due_on FROM gifts
       WHERE match_status = 'to_request' OR (match_status = 'requested' AND match_requested_on <= ?) ORDER BY date, id`,
      [addDays(today, -GIFT_RULES.matchLateDays)],
    );
    const findings = rows.map((g): Watched => {
      const gift = `${dollarsShort(g.amount_cents)} gift to ${g.charity}`;
      const common = {
        sources: [`Your ${gift} on ${shortDay(g.date, today)}`],
        math: { gift_id: g.id, gift_cents: g.amount_cents, match_cents: g.match_cents },
        value_cents: g.match_cents,
      };
      if (g.match_status === "requested") {
        return {
          ...common,
          key: `match:late:${g.id}`,
          kind: "use_it_or_lose_it",
          title: `The employer match on your ${gift} hasn't come`,
          detail: `It was requested on ${shortDay(g.match_requested_on!, today)}, more than ${GIFT_RULES.matchLateDays} days ago, and isn't marked paid.`,
          action: "Check its status with the employer's giving program, then mark it paid or declined under Documents, Giving.",
          sure: "The hub can't see the employer's payment, so it may have been paid already.",
          priority: "normal",
          due_on: null,
        };
      }
      const due = g.match_due_on;
      return {
        ...common,
        key: `match:request:${g.id}`,
        kind: "use_it_or_lose_it",
        title: `Ask your employer to match your ${gift}`,
        detail: due ? (due < today ? `The last day to ask was ${shortDay(due, today)}.` : `The last day to ask is ${shortDay(due, today)}.`) : "Employers set a last day to ask, and none is saved for this gift.",
        action: `Request it${due && due >= today ? ` by ${shortDay(due, today)}` : ""}, then mark it requested under Documents, Giving.`,
        sure: "Whether this charity and amount qualify is up to the employer's rules.",
        priority: due && due >= today && due <= addDays(today, FINAL_DAYS) ? "high" : "normal",
        due_on: due,
      };
    });
    return { findings };
  },
};
