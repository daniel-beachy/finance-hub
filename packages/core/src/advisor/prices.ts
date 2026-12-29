import { dollarsShort } from "../benefits.ts";
import { type BillView, listBills } from "../bills.ts";
import type { SqlDriver } from "../db/driver.ts";
import { getSetting } from "../db/seed.ts";
import { type Cadence, PER_YEAR, stepKind } from "../recurring.ts";
import { addDays, shortDay } from "../util/money.ts";
import { announced, lastTimeText, payeeName } from "./bills.ts";
import { paidTrials } from "./trials.ts";
import type { Detector, Watched } from "./types.ts";

/** A higher price that costs this much more in a year is worth a brief; less stays on the list. */
const NOTABLE_YEARLY_CENTS = 10_000;

/** How long a jump that looks like a bigger plan is mentioned under "Not watched". */
const PLAN_NOTE_DAYS = 60;

export const EVERY: Record<Cadence, string> = { weekly: "a week", biweekly: "every two weeks", monthly: "a month", quarterly: "a quarter", yearly: "a year" };

/**
 * Something that costs more than last time: said ahead in a bill or renewal
 * notice, or seen when a steady charge steps up. The two are one finding, so an
 * increase that was announced isn't raised again when it charges. Tax added to
 * the same price, a move to a bigger plan and a trial that ended aren't
 * increases, unless a notice said so.
 */
export const pricesDetector: Detector = {
  name: "prices",
  async detect(db, today) {
    // Every notice there ever was: the rise it announced stays known for as long as the step shows.
    const bills = await listBills(db);
    const steps = await priceSteps(db, today);
    // However long ago: a trial that is no longer news isn't an increase either.
    const trials = new Set((await paidTrials(db, today, "")).map((t) => t.paid[0]!.id));
    const findings: Watched[] = [];
    const gaps: string[] = [];
    const quiet: string[] = [];
    for (const b of bills) if (announced(b, today)) findings.push(fromNotice(b, today));
    for (const s of steps) {
      const alert = `price_increase:${s.id}:${s.changed_on}`;
      const notice = bills.find((b) => b.rise_cents !== null && b.paid && b.paid.transaction_id === s.transaction_id);
      const extra = (s.to_cents - s.from_cents) * PER_YEAR[s.cadence];
      const [from, to] = [dollarsShort(s.from_cents), dollarsShort(s.to_cents)];
      if (!notice) {
        const what = stepKind(s.from_cents, s.to_cents, s.is_subscription);
        if (what === "plan" && s.changed_on >= addDays(today, -PLAN_NOTE_DAYS)) {
          gaps.push(`${s.label} went from ${from} to ${to} ${EVERY[s.cadence]} on ${shortDay(s.changed_on, today)}, which looks like a bigger plan, so it isn't raised as a price increase. If nobody changed the plan, ask for the old price.`);
        }
        if (what !== "rise") continue;
        if (s.transaction_id && trials.has(s.transaction_id)) {
          quiet.push(alert);
          continue;
        }
      }
      findings.push({
        key: notice ? priceKey(notice) : `price:${s.id}:${s.changed_on}`,
        kind: s.is_subscription ? "subscription" : "spending",
        title: `${s.label} went up from ${from} to ${to} ${EVERY[s.cadence]}`,
        detail: `The new price first charged on ${shortDay(s.changed_on, today)}. It comes to ${dollarsShort(extra)} more a year.`,
        action: s.is_subscription ? "Still worth it? If not, cancel or ask for the old price." : "Ask for the old price or a cheaper plan, or compare with another company.",
        sure: "Both prices are from the charges themselves. A change of plan can look the same.",
        math: { series_id: s.id, from_cents: s.from_cents, to_cents: s.to_cents, extra_per_year_cents: extra },
        sources: [`${s.label}'s charges`],
        priority: extra >= NOTABLE_YEARLY_CENTS ? "normal" : "low",
        due_on: null,
        value_cents: extra,
        replaces: [alert],
      });
    }
    return { findings, gaps, quiet };
  },
};

const priceKey = (b: BillView) => `price:bill:${b.id}`;

function fromNotice(b: BillView, today: string): Watched {
  const due = shortDay(b.due_on, today);
  const [now, before] = [dollarsShort(b.amount_cents!), dollarsShort(b.last!.cents)];
  const times = b.series ? PER_YEAR[b.series.cadence] : 1;
  const extra = b.rise_cents! * times;
  const varies = b.last!.from === "most";
  const renewal = b.kind === "renewal";
  return {
    key: priceKey(b),
    kind: renewal ? "subscription" : "spending",
    title: renewal ? `${payeeName(b)} goes up from ${before} to ${now} on ${due}` : varies ? `${payeeName(b)}'s ${now} bill is its highest in a year` : `${payeeName(b)}'s bill went up from ${before} to ${now}`,
    detail: [lastTimeText(b, today), varies ? `This one is ${dollarsShort(b.rise_cents!)} more.` : times > 1 ? `That is ${dollarsShort(extra)} more a year.` : `That is ${dollarsShort(extra)} more.`].join(" "),
    action: renewal
      ? `Still want it? If not, cancel before ${due}, or ask for the old price.`
      : varies
        ? `Check the usage and the rate on the bill before it's due on ${due}.`
        : `Check what changed before it's due on ${due}.`,
    sure: `The new price is the ${renewal ? "notice" : "bill"}'s own${b.last!.from === "notice" ? ", and so is the old one" : "; the old one is from your charges, which include any tax"}.`,
    math: { bill_id: b.id, from_cents: b.last!.cents, to_cents: b.amount_cents, extra_cents: varies ? b.rise_cents : extra },
    sources: [`${b.payee}'s ${renewal ? "renewal notice" : "bill"} for ${due}`],
    // Only a renewal has a last day to do something about the price.
    priority: renewal || extra >= NOTABLE_YEARLY_CENTS ? "normal" : "low",
    due_on: renewal ? b.due_on : null,
    value_cents: varies ? b.rise_cents : extra,
  };
}

interface PriceStep {
  id: string;
  label: string;
  cadence: Cadence;
  is_subscription: boolean;
  from_cents: number;
  to_cents: number;
  changed_on: string;
  /** The charge that set the new price. */
  transaction_id: string | null;
}

/** Active recurring charges that stepped up from a steady price since the account was added, or since the `review_since` setting. */
async function priceSteps(db: SqlDriver, today: string): Promise<PriceStep[]> {
  const fixed = await getSetting<string | null>(db, "review_since", null);
  const rows = await db.all<Omit<PriceStep, "is_subscription"> & { is_subscription: number; since: string }>(
    `SELECT s.id, s.label, s.cadence, s.is_subscription, -s.previous_amount_cents AS from_cents, -s.typical_amount_cents AS to_cents, s.price_changed_on AS changed_on,
       substr(a.created_at, 1, 10) AS since,
       (SELECT t.id FROM recurring_members m JOIN transactions t ON t.id = m.transaction_id WHERE m.series_id = s.id AND t.posted_date = s.price_changed_on ORDER BY t.id LIMIT 1) AS transaction_id
     FROM recurring_series s JOIN accounts a ON a.id = s.account_id
     WHERE s.status = 'active' AND s.previous_amount_cents IS NOT NULL AND s.price_changed_on <= ? AND -s.typical_amount_cents > -s.previous_amount_cents
     ORDER BY s.label, s.id`,
    [today],
  );
  return rows.filter((r) => r.changed_on >= (fixed ?? r.since)).map(({ since: _s, is_subscription, ...r }) => ({ ...r, is_subscription: is_subscription === 1 }));
}
