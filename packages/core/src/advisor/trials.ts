import type { SqlDriver } from "../db/driver.ts";
import { CADENCE_DAYS, type Cadence, type Charge, daysBetween, graceDays, isRise, loadCharges, nextDate, RECURRING_RULES, SUBSCRIPTION_CATEGORIES } from "../recurring.ts";
import { addDays } from "../util/money.ts";
import { isStorefront } from "./services.ts";

/** A subscription's low first price and the full one that followed. */
export interface PaidTrial {
  /** What names the merchant: its id, else its label. */
  merchant: string;
  label: string;
  intro: Charge[];
  /** The charges at the full price, oldest first. */
  paid: Charge[];
  /** Known from the second full charge on. */
  cadence: Cadence | null;
  /** The first day it could charge again, if it's monthly until the charges say otherwise. */
  next: string;
}

export const TRIAL_RULES = {
  /** The full price is at least this many times the first one. Less is a bigger plan or a higher price. */
  ratio: 2,
  /** Days from the last low charge to the first full one: a week's trial to three months. */
  gap: [5, 100],
  /** A first price that lasted longer than this was a discount, not a trial. */
  introCharges: 4,
  /** How long after the first full charge it's still news. */
  newsDays: 60,
  /** A first charge this soon after an account's history begins may not be the first. */
  historyDays: 35,
} as const;

/** Categories that also hold one-off purchases (a game, a book), where one bigger charge after a small one proves nothing. */
const ONE_OFF_TOO: ReadonlySet<string> = new Set(["entertainment.games", "entertainment.media"]);

/**
 * Subscriptions that began with a low price and now charge the full one. A
 * free trial leaves no charge behind, so it can't be seen here: it shows as a
 * new subscription. Only the ones still news, unless `from` asks for the ones
 * that turned paid earlier too.
 */
export async function paidTrials(db: SqlDriver, today: string, from = addDays(today, -TRIAL_RULES.newsDays)): Promise<PaidTrial[]> {
  const charges = await loadCharges(db);
  const byMerchant = new Map<string, Charge[]>();
  for (const c of charges) byMerchant.set(c.merchant, [...(byMerchant.get(c.merchant) ?? []), c]);
  const notWanted = new Set(
    (
      await db.all<{ id: string }>(
        `SELECT m.transaction_id AS id FROM recurring_members m JOIN recurring_series s ON s.id = m.series_id
         WHERE s.status = 'ignored' OR (s.subscription_set_by IS NOT NULL AND s.is_subscription = 0)`,
      )
    ).map((r) => r.id),
  );
  const history = new Map((await db.all<{ id: string; start: string }>("SELECT account_id AS id, MIN(posted_date) AS start FROM transactions WHERE removed_at IS NULL GROUP BY account_id")).map((r) => [r.id, r.start]));

  const out: PaidTrial[] = [];
  for (const [merchant, list] of byMerchant) {
    const low = list[0]!;
    const at = list.findIndex((c) => c.cents <= low.cents * TRIAL_RULES.ratio);
    if (at < 1 || at > TRIAL_RULES.introCharges || list[at]!.date < from) continue;
    const intro = list.slice(0, at);
    const paid = list.slice(at);
    const [full, category] = [paid[0]!, paid.at(-1)!.category_id];
    if (!category || !SUBSCRIPTION_CATEGORIES.has(category) || isStorefront(low.label) || paid.some((c) => notWanted.has(c.id))) continue;
    if (low.date < addDays(history.get(low.account_id) ?? low.date, TRIAL_RULES.historyDays)) continue;
    // One low price, then one full price. Anything else is a shop.
    if (intro.some((c) => c.cents !== low.cents) || paid.some((c) => isRise(-full.cents, -c.cents) || isRise(-c.cents, -full.cents))) continue;
    const gap = daysBetween(intro.at(-1)!.date, full.date);
    if (gap < TRIAL_RULES.gap[0] || gap > TRIAL_RULES.gap[1]) continue;
    const cadence = cadenceOf(paid);
    if (paid.length > 1 ? !cadence : ONE_OFF_TOO.has(category)) continue;
    const next = nextDate(paid.at(-1)!.date, cadence ?? "monthly");
    // Its next charge never came: cancelled already, or a year away.
    if (today > addDays(next, graceDays(cadence ?? "monthly"))) continue;
    out.push({ merchant, label: full.label, intro, paid, cadence, next });
  }
  return out;
}

/** The cadence every gap in a list of charges fits, if one does. */
function cadenceOf(charges: Charge[]): Cadence | null {
  if (charges.length < 2) return null;
  const fits = (c: Cadence) => charges.every((x, i) => i === 0 || Math.abs(daysBetween(charges[i - 1]!.date, x.date) - CADENCE_DAYS[c]) <= CADENCE_DAYS[c] * RECURRING_RULES.gapTolerance);
  return (Object.keys(CADENCE_DAYS) as Cadence[]).find(fits) ?? null;
}
