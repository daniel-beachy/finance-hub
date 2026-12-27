import { BENEFIT_DEFAULTS, type BenefitView, benefitGroupKey, benefitsAtRisk, describeLeft, dollarsShort, possibleUsesText, whose, wordList } from "../benefits.ts";
import type { SqlDriver } from "../db/driver.ts";
import { shortDay } from "../util/money.ts";
import type { Detector, Watched, WatchResult } from "./types.ts";

/**
 * Benefits and FSA money that run out with the plan year, with something left:
 * from about three months out, and important in the last three weeks. One
 * finding per person and plan, in place of the benefit alerts.
 */
export const benefitsDetector: Detector = {
  name: "benefits",
  detect: (db, today) => detectBenefits(db, today, (b) => !b.resets_on, describeLeft),
};

export async function detectBenefits(db: SqlDriver, today: string, only: (b: BenefitView) => boolean, describe: (b: BenefitView) => string): Promise<WatchResult> {
  const findings: Watched[] = [];
  for (const group of await benefitsAtRisk(db, today)) {
    const items = group.filter(only);
    const b0 = items[0];
    if (!b0) continue;
    const end = b0.period_end!;
    const by = shortDay(end, today);
    const cents = items.reduce((n, b) => n + b.at_risk_cents, 0);
    const visits = items.reduce((n, b) => n + b.at_risk_visits, 0);
    const recorded = items.some((b) => b.uses.length > 0);
    const claims = items.find((b) => b.kind === "account" && b.claims_by)?.claims_by;
    const hints = possibleUsesText(items);
    const detail = [
      recorded ? `That's what's left after the uses recorded so far, and it doesn't last past ${by}.` : `No use is recorded this year, and what's left doesn't last past ${by}.`,
      claims ? `Claims for it can be filed until ${shortDay(claims, today)}.` : "",
      hints ? `${hints} may have used some.` : "",
    ];
    const key = benefitGroupKey(b0);
    const documents = [...new Set(items.map((b) => b.document_title).filter((t): t is string => !!t))];
    findings.push({
      key,
      kind: "use_it_or_lose_it",
      title: `${whose(b0.person_name)} ${b0.plan}, by ${by}: ${wordList(items.map(describe))}`,
      detail: detail.filter(Boolean).join(" "),
      action: cents > 0 ? `Use it by ${by}, or record what was already used under Documents, Benefits.` : `Book it for ${by} or sooner, or record the visit under Documents, Benefits if it already happened.`,
      sure: `${documents.length ? "The amounts come from the plan's documents" : "The amounts were entered by hand"}. Whether it's really unused is less sure: a covered visit or purchase often leaves no charge.`,
      math: { at_risk_cents: cents, at_risk_visits: visits, benefit_ids: items.map((b) => b.id) },
      sources: documents.length ? documents : ["Benefits, entered by hand"],
      priority: b0.days_left! <= BENEFIT_DEFAULTS.finalDays ? "high" : "normal",
      due_on: end,
      value_cents: cents > 0 ? cents : null,
      replaces: [`${key}:notice`, `${key}:final`],
    });
  }
  return { findings };
}

/** "$120 of the $300 travel credit": a card credit isn't an allowance. */
export function describeCredit(b: BenefitView): string {
  if (b.kind !== "allowance" || b.amount_cents === null) return describeLeft(b);
  const name = b.name.toLowerCase();
  return b.left_cents === b.amount_cents ? `the whole ${dollarsShort(b.amount_cents)} ${name}` : `${dollarsShort(b.left_cents ?? 0)} of the ${dollarsShort(b.amount_cents)} ${name}`;
}
