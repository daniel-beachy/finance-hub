import type { Finding, FindingOutcome } from "../advisor.ts";
import type { SqlDriver, SqlValue } from "../db/driver.ts";
import { localDate } from "../deps.ts";
import { InvalidInput } from "../errors.ts";
import { addDays } from "../util/money.ts";

/**
 * How advice turned out (docs/PLAN.md section 13, M10, F11): the answers a run
 * should know before it speaks, a warning when it brings up something already
 * answered, and the scorecard.
 */

/** Statuses that are an answer. `done` is accepted advice that was carried out. */
const ACCEPTED = ["accepted", "done"];
const ANSWERED = [...ACCEPTED, "dismissed"];

export interface Answered {
  id: string;
  key: string;
  kind: string;
  title: string;
  status: Finding["status"];
  /** The owner's own words. */
  answer: string | null;
  answer_reason: string | null;
  decided_at: string;
  value_cents: number | null;
  outcome: FindingOutcome | null;
  outcome_value_cents: number | null;
  checked_at: string | null;
  check_note: string | null;
}

/** Findings answered since a day, newest first, dismissed ones too. One with no day of its own goes by its last change. */
export async function answeredSince(db: SqlDriver, since: string, limit: number): Promise<Answered[]> {
  return db.all<Answered>(
    `SELECT id, key, kind, title, status, answer, answer_reason, COALESCE(decided_at, substr(updated_at, 1, 10)) AS decided_at,
       value_cents, outcome, outcome_value_cents, checked_at, check_note
     FROM findings WHERE status IN (${ANSWERED.map(() => "?").join(", ")}) AND COALESCE(decided_at, substr(updated_at, 1, 10)) >= ?
     ORDER BY COALESCE(decided_at, substr(updated_at, 1, 10)) DESC, updated_at DESC, id LIMIT ?`,
    [...ANSWERED, since, limit],
  );
}

// ---- the same subject under another key ----------------------------------------

/** An answer this old no longer says much. A year and a bit, so last year's answer to a yearly question counts. */
const ANSWER_DAYS = 400;
const MOST_EARLIER = 3;
/** Words advice uses about anything, so sharing them says nothing. */
const COMMON = new Set(
  ("a about after again all allowance an and another any are around as ask at back be before benefit bill bills both by can cancel card cards change charge charged charges cheaper check claim compare cost costs could deadline do does down due each earlier " +
    "extra find finding first for from get go goes has have higher how idea if in into is it its keep last left less lower may money month monthly more move need needs new next no not now of off old on one only or other out over paid pay payment " +
    "possible price prices raise ready renew renewal renews review save set should since some spend spending still subscription subscriptions take tax than that the their them then there these they this three time to too twice two up use used watch went what " +
    "when which while will with worth would year yearly years you your jan feb mar apr may jun jul aug sep oct nov dec").split(" "),
);

/** The words that say what a finding is about: no amounts, dates, ids or common words. */
function subject(f: { key: string; title: string }): Set<string> {
  // A key starts with what sort of finding it is: "benefit:glasses:2026".
  const words = `${f.key.replace(/^[^:]*:/, "")} ${f.title}`.toLowerCase().replace(/['’]s\b/g, "").split(/[^a-z0-9]+/);
  return new Set(words.filter((w) => w.length > 1 && !/\d/.test(w) && !COMMON.has(w)));
}

/** Whether two findings look like they're about the same thing. It only decides on a warning, so a near miss is better than none. */
export function sameSubject(a: { key: string; kind: string; title: string }, b: { key: string; kind: string; title: string }): boolean {
  const [x, y] = [subject(a), subject(b)];
  const shared = [...x].filter((w) => y.has(w)).length;
  const least = Math.min(x.size, y.size);
  if (shared >= 2) return shared / least >= 0.6;
  // One word in common is enough only when it's all one of them is about.
  return shared === 1 && least === 1 && (a.kind === b.kind || x.size === y.size);
}

/** Earlier answers about the same subject under other keys, newest first. */
export async function earlierAnswers(db: SqlDriver, f: { key: string; kind: string; title: string }, today: string): Promise<Answered[]> {
  return (await answeredSince(db, addDays(today, -ANSWER_DAYS), 1000)).filter((a) => a.key !== f.key && sameSubject(a, f)).slice(0, MOST_EARLIER);
}

export function earlierWarning(list: Answered[]): string {
  const said = list.map((a) => {
    const words = [a.answer && `"${a.answer}"`, a.answer_reason && `because: ${a.answer_reason}`, a.outcome && `outcome: ${a.outcome}`].filter(Boolean).join("; ");
    return `"${a.title}" was ${a.status} on ${a.decided_at}${words ? ` (${words})` : ""}`;
  });
  return `Already answered under another key: ${said.join(". ")}. Saved anyway. If nothing has changed since, dismiss this one instead of raising it again.`;
}

// ---- the scorecard -------------------------------------------------------------

export interface AdviceScorecard {
  from: string;
  to: string;
  /** Findings for the owner raised in these days. Everything below is about these. */
  raised: number;
  /** Agreed to, carried out or not. */
  accepted: number;
  dismissed: number;
  /** No answer, and the reason went away by itself. */
  went_away: number;
  /** Still waiting for an answer. */
  open: number;
  wrong: number;
  stale: number;
  accepted_known: {
    /** Accepted ones whose outcome is known. */
    count: number;
    /** What those turned out to be worth, where someone recorded it. */
    value_cents: number;
    /** How many of them have no recorded value. */
    without_value: number;
    /** What those with a recorded value were said to be worth, where the finding said. */
    estimated_cents: number;
  };
  checked: number;
  /** Checked out of raised, 0 to 1. Null when nothing was raised. */
  checked_share: number | null;
}

type Scored = Pick<Finding, "status" | "resolved_at" | "outcome" | "outcome_value_cents" | "value_cents" | "checked_at">;

/** The counts for a set of findings. Pure. */
export function scoreAdvice(findings: Scored[], from: string, to: string): AdviceScorecard {
  const count = (test: (f: Scored) => boolean) => findings.filter(test).length;
  const isAnswered = (f: Scored) => ANSWERED.includes(f.status);
  const known = findings.filter((f) => ACCEPTED.includes(f.status) && f.outcome !== null);
  const valued = known.filter((f) => f.outcome_value_cents !== null);
  const checked = count((f) => f.checked_at !== null);
  return {
    from,
    to,
    raised: findings.length,
    accepted: count((f) => ACCEPTED.includes(f.status)),
    dismissed: count((f) => f.status === "dismissed"),
    went_away: count((f) => !isAnswered(f) && f.resolved_at !== null),
    open: count((f) => !isAnswered(f) && f.resolved_at === null),
    wrong: count((f) => f.outcome === "wrong"),
    stale: count((f) => f.outcome === "stale"),
    accepted_known: {
      count: known.length,
      value_cents: valued.reduce((n, f) => n + f.outcome_value_cents!, 0),
      without_value: known.length - valued.length,
      estimated_cents: valued.reduce((n, f) => n + (f.value_cents ?? 0), 0),
    },
    checked,
    checked_share: findings.length ? checked / findings.length : null,
  };
}

/** How the advice raised between two days (both included) turned out. */
export async function adviceScorecard(db: SqlDriver, from: string, to: string): Promise<AdviceScorecard> {
  if (from > to) throw new InvalidInput("from must not be after to");
  // Stored times are UTC and the days are local, so read a day more on each side.
  const args: SqlValue[] = [addDays(from, -1), addDays(to, 2)];
  const rows = await db.all<Scored & { created_at: string }>(
    "SELECT status, resolved_at, outcome, outcome_value_cents, value_cents, checked_at, created_at FROM findings WHERE owner = 'dan' AND created_at >= ? AND created_at < ?",
    args,
  );
  const inRange = rows.filter((r) => {
    const day = localDate(new Date(r.created_at));
    return day >= from && day <= to;
  });
  return scoreAdvice(inRange, from, to);
}
