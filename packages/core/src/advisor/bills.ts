import { dollarsShort } from "../benefits.ts";
import { type BillView, currentBills } from "../bills.ts";
import { addDays, shortDay } from "../util/money.ts";
import type { Detector, Watched } from "./types.ts";

/** How many days ahead a bill nobody has paid is raised. */
export const BILL_DAYS = 14;
/** A company's own renewal notice gives the exact day and price, so it's raised earlier than a guess from last year's charge. */
export const RENEWAL_NOTICE_DAYS = 60;
/** Days to pay it from which it's important. */
const FINAL_DAYS = 3;
/** A payment made on the last day can take this long to show. */
const POSTING_DAYS = 3;

/** "Harbor Water", or "Harbor Water (4411)" where the account is known. */
export const payeeName = (b: BillView): string => (b.account_mask ? `${b.payee} (${b.account_mask})` : b.payee);

/** What it was last time, in a sentence. Nothing when that isn't known. */
export function lastTimeText(b: BillView, today: string): string {
  if (!b.last) return "";
  const cost = dollarsShort(b.last.cents);
  if (b.last.from === "notice") return `The notice says it was ${cost} before.`;
  if (b.last.from === "most") return `The most in the past year was ${cost}, on ${shortDay(b.last.on!, today)}.`;
  return `Last time it was ${cost}, on ${shortDay(b.last.on!, today)}.`;
}

/** Whether a notice tells of a higher price that hasn't charged yet. The renewals watcher leaves these to this one. */
export const announced = (b: BillView, today: string): boolean => b.rise_cents !== null && !b.paid && b.due_on >= today && (b.kind === "bill" || b.due_on <= addDays(today, RENEWAL_NOTICE_DAYS));

/**
 * A bill that has to be paid by hand, and any bill whose day has passed with no
 * payment in sight. One paid by itself needs nothing until then, so it isn't raised.
 */
export const billsDetector: Detector = {
  name: "bills",
  async detect(db, today) {
    const findings: Watched[] = [];
    for (const b of await currentBills(db, today)) {
      if (b.kind !== "bill" || b.paid || b.due_on > addDays(today, BILL_DAYS)) continue;
      const missed = today > addDays(b.due_on, POSTING_DAYS);
      if (b.autopay && !missed) continue;
      const name = `${payeeName(b)} bill${b.amount_cents ? ` of ${dollarsShort(b.amount_cents)}` : ""}`;
      const due = shortDay(b.due_on, today);
      const last = lastTimeText(b, today);
      findings.push({
        key: `bill:${b.id}`,
        kind: "deadline",
        title: missed ? `No payment seen for the ${name}, due ${due}` : `${name} is due ${due}`,
        detail: missed
          ? `${b.autopay ? "It should have been paid by itself" : "It was due"} on ${due}, and no charge that fits has reached a linked account.`
          : [b.autopay === null ? "The hub doesn't know whether it's paid by itself." : "It isn't paid by itself.", last].filter(Boolean).join(" "),
        action: missed ? `Check with ${b.payee} that it's paid. If it is, mark this done.` : `Pay it by ${due}${b.autopay === null ? ", unless it's paid by itself" : ""}.`,
        sure: missed
          ? "The hub only sees linked accounts, so it may have been paid from another one, or in another amount."
          : "The amount and the day are the bill's own. This goes away once the payment shows on a linked account.",
        math: { bill_id: b.id, amount_cents: b.amount_cents, last_cents: b.last?.cents ?? null },
        sources: [`${b.payee}'s bill due ${due}`],
        priority: missed || (b.autopay === false && b.due_on <= addDays(today, FINAL_DAYS)) ? "high" : "normal",
        due_on: b.due_on,
        value_cents: null,
        // Its late charge is the same news.
        replaces: b.series ? [`missed_recurring:${b.series.id}:${b.series.next_expected_date}`] : [],
      });
    }
    return { findings };
  },
};
