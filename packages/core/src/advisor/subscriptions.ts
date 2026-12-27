import { dollarsShort } from "../benefits.ts";
import type { SqlDriver } from "../db/driver.ts";
import { type Cadence, daysBetween, graceDays, PER_YEAR } from "../recurring.ts";
import { addDays, shortDay } from "../util/money.ts";
import { EVERY } from "./prices.ts";
import { isStorefront, type ServiceKind, serviceKind } from "./services.ts";
import { paidTrials } from "./trials.ts";
import type { Detector, Watched } from "./types.ts";

/** Two charges this close together, month after month, were signed up for together: two people, not a mistake. */
const TOGETHER_DAYS = 1;
/** A merchant with this many charges outside its series sells other things too. */
const OTHER_THINGS = 2;

interface Sub {
  id: string;
  /** What names the merchant: its id, else its label. */
  merchant: string;
  label: string;
  account_id: string;
  account_name: string;
  owner_id: string | null;
  cadence: Cadence;
  cents: number;
  category_id: string | null;
  next: string;
  /** The days it charged, oldest first. */
  dates: string[];
  service: ServiceKind | null;
}

/**
 * Subscriptions worth a second look: the same one twice, two that do the same
 * job, and a trial that turned into the full price. A higher price is in
 * `prices.ts` and a yearly renewal in `renewals.ts`. Charges can't show whether
 * anything is used, so nothing here says so.
 */
export const subscriptionsDetector: Detector = {
  name: "subscriptions",
  async detect(db, today) {
    const subs = await currentSubscriptions(db, today);
    const doubles = await sameTwice(db, subs, today);
    return { findings: [...doubles.map((pair) => twice(pair, today)), ...overlaps(subs, today), ...(await trials(db, today))] };
  },
};

/** Subscriptions charging now, none of them overdue. */
async function currentSubscriptions(db: SqlDriver, today: string): Promise<Sub[]> {
  const rows = await db.all<Omit<Sub, "dates" | "service"> & { description: string | null }>(
    `SELECT s.id, COALESCE(s.merchant_id, s.label) AS merchant, s.label, s.account_id, a.name AS account_name, a.owner_id, s.cadence,
       -s.typical_amount_cents AS cents, s.category_id, s.next_expected_date AS next,
       (SELECT t.description_raw FROM recurring_members m JOIN transactions t ON t.id = m.transaction_id WHERE m.series_id = s.id ORDER BY t.posted_date DESC, t.id DESC LIMIT 1) AS description
     FROM recurring_series s JOIN accounts a ON a.id = s.account_id
     WHERE s.status = 'active' AND s.is_subscription = 1 ORDER BY s.label, s.first_date, s.id`,
  );
  const dates = new Map<string, string[]>();
  for (const m of await db.all<{ id: string; date: string }>("SELECT m.series_id AS id, t.posted_date AS date FROM recurring_members m JOIN transactions t ON t.id = m.transaction_id ORDER BY t.posted_date, t.id")) {
    dates.set(m.id, [...(dates.get(m.id) ?? []), m.date]);
  }
  return rows
    .filter((s) => today <= addDays(s.next, graceDays(s.cadence)) && dates.has(s.id))
    .map(({ description, ...s }) => ({ ...s, dates: dates.get(s.id)!, service: serviceKind(s.label, description ?? "", s.category_id) }));
}

/** Whether both kept charging side by side, rather than one taking over from the other on a new card. */
function sideBySide(a: Sub, b: Sub): boolean {
  const [old, young] = a.dates[0]! <= b.dates[0]! ? [a, b] : [b, a];
  return old.dates.at(-1)! > young.dates[0]!;
}

const samePerson = (a: Sub, b: Sub) => !a.owner_id || !b.owner_id || a.owner_id === b.owner_id;

/** Pairs of one merchant's subscriptions that look like the same thing bought twice, the older first. */
async function sameTwice(db: SqlDriver, subs: Sub[], today: string): Promise<[Sub, Sub][]> {
  const byMerchant = new Map<string, Sub[]>();
  for (const s of subs) byMerchant.set(s.merchant, [...(byMerchant.get(s.merchant) ?? []), s]);
  const out: [Sub, Sub][] = [];
  for (const [merchant, list] of byMerchant) {
    if (list.length < 2 || isStorefront(list[0]!.label) || (await sellsOtherThings(db, merchant, today))) continue;
    for (const [i, a] of list.entries()) {
      for (const b of list.slice(i + 1)) if (isDouble(a, b)) out.push(a.dates[0]! <= b.dates[0]! ? [a, b] : [b, a]);
    }
  }
  return out;
}

function isDouble(a: Sub, b: Sub): boolean {
  if (!samePerson(a, b) || !sideBySide(a, b)) return false;
  if (a.account_id !== b.account_id) return true;
  // On one card, two prices are two products (a plan and an extra), and two
  // charges on the same day every time are two people who joined together.
  if (a.cents !== b.cents) return false;
  const recent = b.dates.slice(-3);
  return !recent.every((d) => a.dates.some((x) => Math.abs(daysBetween(x, d)) <= TOGETHER_DAYS));
}

/** Whether a merchant's charges in the past year include some that belong to no series. */
async function sellsOtherThings(db: SqlDriver, merchant: string, today: string): Promise<boolean> {
  const rows = await db.all(
    `SELECT 1 FROM transactions t
     WHERE t.merchant_id = ? AND t.removed_at IS NULL AND t.pending = 0 AND t.parent_id IS NULL AND t.excluded = 0 AND t.amount_cents < 0 AND t.posted_date >= ?
       AND NOT EXISTS (SELECT 1 FROM recurring_members m WHERE m.transaction_id = t.id)
       AND NOT EXISTS (SELECT 1 FROM recurring_series s WHERE s.merchant_id = t.merchant_id AND t.amount_cents IN (s.typical_amount_cents, s.previous_amount_cents))
     LIMIT ${OTHER_THINGS}`,
    [merchant, addDays(today, -365)],
  );
  return rows.length >= OTHER_THINGS;
}

const priceOf = (s: Sub) => `${dollarsShort(s.cents)} ${EVERY[s.cadence]}`;
const yearly = (s: Sub) => s.cents * PER_YEAR[s.cadence];
const cheaper = (a: Sub, b: Sub) => (yearly(a) < yearly(b) ? a : b);

function twice([a, b]: [Sub, Sub], today: string): Watched {
  const oneCard = a.account_id === b.account_id;
  const extra = cheaper(a, b);
  return {
    key: `double:${[a.id, b.id].sort().join(":")}`,
    kind: "subscription",
    title: oneCard
      ? `Two ${a.label} subscriptions at ${priceOf(a)}, both on ${a.account_name}`
      : priceOf(a) === priceOf(b)
        ? `Two ${a.label} subscriptions at ${priceOf(a)}, on ${a.account_name} and ${b.account_name}`
        : `Two ${a.label} subscriptions: ${priceOf(a)} on ${a.account_name} and ${priceOf(b)} on ${b.account_name}`,
    detail: `They last charged on ${shortDay(a.dates.at(-1)!, today)} and ${shortDay(b.dates.at(-1)!, today)}. The second has been charging since ${shortDay(b.dates[0]!, today)}.`,
    action: `Need both? If not, cancel one: the next charges are due around ${shortDay(a.next, today)} and ${shortDay(b.next, today)}. If they're for two people, dismiss this.`,
    sure: "The charges are certain. Whether it's one too many isn't: two people's own accounts look the same.",
    math: { series_ids: [a.id, b.id], yearly_cents: [yearly(a), yearly(b)] },
    sources: [`${a.label}'s charges`],
    priority: "normal",
    due_on: soonest(a, b, today),
    value_cents: yearly(extra),
    replaces: [`new_subscription:${b.id}`],
  };
}

/** The earlier of two next charges, never a day already past. */
function soonest(a: Sub, b: Sub, today: string): string | null {
  return [a.next, b.next].filter((d) => d >= today).sort()[0] ?? null;
}

/** One person paying two companies for the same job. Every pair would repeat itself, so each job is one finding. */
function overlaps(subs: Sub[], today: string): Watched[] {
  const groups = new Map<string, Sub[]>();
  for (const s of subs) {
    if (!s.service) continue;
    const key = `${s.service.id}:${s.owner_id ?? ""}`;
    const list = groups.get(key) ?? [];
    // The same company twice is the other finding.
    if (!list.some((x) => x.merchant === s.merchant)) groups.set(key, [...list, s]);
  }
  const out: Watched[] = [];
  for (const list of groups.values()) {
    if (list.length < 2 || !list.some((a) => list.some((b) => a !== b && sideBySide(a, b)))) continue;
    const { noun, id } = list[0]!.service!;
    const names = list.map((s) => s.label);
    const all = `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
    const least = list.reduce(cheaper);
    out.push({
      key: `overlap:${id}:${list.map((s) => s.id).sort().join(":")}`,
      kind: "subscription",
      title: `${all} ${list.length === 2 ? "both" : "all"} cover ${noun}`,
      detail: `${list.map((s) => `${s.label} is ${priceOf(s)} on ${s.account_name}`).join("; ")}.`,
      action: `Would one do? ${least.label} next charges around ${shortDay(least.next, today)}, so cancel before then if you don't need it.`,
      sure: "What each one does is read from its name. The charges can't show what you use each for.",
      math: { series_ids: list.map((s) => s.id), yearly_cents: list.map(yearly) },
      sources: list.map((s) => `${s.label}'s charges`),
      priority: "low",
      due_on: least.next >= today ? least.next : null,
      value_cents: yearly(least),
    });
  }
  return out;
}

async function trials(db: SqlDriver, today: string): Promise<Watched[]> {
  const series = new Map((await db.all<{ tx: string; id: string }>("SELECT transaction_id AS tx, series_id AS id FROM recurring_members")).map((m) => [m.tx, m.id]));
  return (await paidTrials(db, today)).map((t): Watched => {
    const full = t.paid[0]!;
    const [low, now] = [dollarsShort(-t.intro[0]!.cents), dollarsShort(-full.cents)];
    const next = shortDay(t.next, today);
    const every = t.cadence ? ` ${EVERY[t.cadence]}` : "";
    const id = series.get(full.id);
    return {
      key: `trial:${t.merchant}:${full.date}`,
      kind: "subscription",
      title: `${t.label} went from a ${low} first price to ${now}${every}`,
      detail: `It first charged ${low} on ${shortDay(t.intro[0]!.date, today)}, and the full price since ${shortDay(full.date, today)}.${t.cadence ? ` That is ${dollarsShort(-full.cents * PER_YEAR[t.cadence])} a year.` : ""}`,
      action: t.cadence ? `Still want it? If not, cancel before ${next}.` : `Still want it? If not, cancel before ${next}, when it would charge again if it's monthly.`,
      sure: `Both prices are from the charges themselves. That it was a trial is what the prices suggest${t.cadence ? "" : ", and one full charge doesn't show how often it comes"}.`,
      math: { first_cents: -t.intro[0]!.cents, full_cents: -full.cents, full_since: full.date },
      sources: [`${t.label}'s charges`],
      priority: "normal",
      due_on: t.next >= today ? t.next : null,
      value_cents: -full.cents * (t.cadence ? PER_YEAR[t.cadence] : 1),
      replaces: id ? [`new_subscription:${id}`, `price_increase:${id}:${full.date}`] : [],
    };
  });
}
