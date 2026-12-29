import { type Finding, listFindings, PRIORITIES, type Priority } from "../advisor.ts";
import type { SqlDriver, SqlValue } from "../db/driver.ts";
import { getSetting, setSetting } from "../db/seed.ts";
import { type CoreDeps, localDate } from "../deps.ts";
import { anniversaryCreditsDetector } from "./anniversaryCredits.ts";
import { benefitsDetector } from "./benefits.ts";
import { billsDetector } from "./bills.ts";
import { bunchingDetector } from "./bunching.ts";
import { contributionRoomDetector } from "./contributionRoom.ts";
import { giftMatchesDetector } from "./giftMatches.ts";
import { harvestDetector } from "./harvest.ts";
import { pricesDetector } from "./prices.ts";
import { renewalsDetector } from "./renewals.ts";
import { subscriptionsDetector } from "./subscriptions.ts";
import { taxDatesDetector } from "./taxDates.ts";
import type { Detector, Watched } from "./types.ts";
import { withholdingDetector } from "./withholding.ts";

/**
 * The advisor's watchers (docs/PLAN.md section 13, M11): plain code that looks
 * for money about to be lost and days about to be missed, and keeps the
 * findings it raised in line with the data. They run with the alerts, after
 * every sync, import and edit.
 */
export const DETECTORS: readonly Detector[] = [
  benefitsDetector,
  anniversaryCreditsDetector,
  billsDetector,
  renewalsDetector,
  pricesDetector,
  subscriptionsDetector,
  taxDatesDetector,
  withholdingDetector,
  contributionRoomDetector,
  harvestDetector,
  bunchingDetector,
  giftMatchesDetector,
];

/** `created_by` of the findings a detector owns. Findings anyone else made are never touched. */
const ownerName = (d: Detector) => `watcher:${d.name}`;
/** What the detectors couldn't watch at the last look, by detector. */
const GAPS = "watch_gaps";

interface Stored {
  id: string;
  key: string;
  status: string;
  priority: Priority;
  created_by: string | null;
  resolved_at: string | null;
  content: string;
}

const COLUMNS = ["kind", "title", "detail", "action", "math", "sources", "priority", "due_on", "value_cents"] as const;
const contentOf = (w: Watched): SqlValue[] => [w.kind, w.title, w.detail, w.action, JSON.stringify({ ...w.math, sure: w.sure }), JSON.stringify(w.sources), w.priority, w.due_on, w.value_cents];

/**
 * Raise what the detectors see and take away what they no longer see. A finding
 * someone dismissed or finished keeps that answer. One that has become more
 * pressing goes in a brief once more. Returns the keys of the alerts these
 * findings stand in for, whatever their answer, so an alert doesn't bring back
 * what was dismissed, and of those a detector wants kept quiet.
 *
 * These writes aren't in the change log: like alerts, they follow from the data.
 */
export async function refreshFindings(deps: Pick<CoreDeps, "db" | "now" | "newId">, detectors: readonly Detector[] = DETECTORS): Promise<Set<string>> {
  const { db } = deps;
  const today = localDate(deps.now());
  const now = deps.now().toISOString();
  const covered = new Set<string>();
  const gaps = await getSetting<Record<string, string[]>>(db, GAPS, {});
  const gapsBefore = JSON.stringify(gaps);
  const rows = await db.all<Record<string, SqlValue>>(`SELECT id, key, status, created_by, resolved_at, ${COLUMNS.join(", ")} FROM findings`);
  const stored = new Map(rows.map((r) => [r.key as string, { ...r, content: JSON.stringify(COLUMNS.map((c) => r[c] ?? null)) } as unknown as Stored]));

  for (const d of detectors) {
    let seen: Watched[];
    try {
      const result = await d.detect(db, today);
      seen = result.findings;
      gaps[d.name] = [...new Set(result.gaps ?? [])];
      for (const key of result.quiet ?? []) covered.add(key);
    } catch (err) {
      // One broken detector must not stop a sync, or take away what it raised before.
      console.error(`The ${d.name} watcher failed:`, err);
      continue;
    }
    const owner = ownerName(d);
    const wanted = new Set<string>();
    for (const w of seen) {
      wanted.add(w.key);
      const cur = stored.get(w.key);
      if (!cur) {
        const dismissed = await wasDismissed(db, w.replaces ?? []);
        await db.run(
          `INSERT INTO findings (id, key, ${COLUMNS.join(", ")}, owner, status, created_by, created_at, updated_at) VALUES (?, ?, ${COLUMNS.map(() => "?").join(", ")}, 'dan', ?, ?, ?, ?)`,
          [deps.newId(), w.key, ...contentOf(w), dismissed ? "dismissed" : "new", owner, now, now],
        );
      } else if (cur.created_by === owner) {
        const answered = cur.status === "dismissed" || cur.status === "done";
        if (!answered && cur.content !== JSON.stringify(contentOf(w))) {
          const pressing = cur.status === "briefed" && PRIORITIES.indexOf(w.priority) > PRIORITIES.indexOf(cur.priority);
          await db.run(`UPDATE findings SET ${COLUMNS.map((c) => `${c} = ?`).join(", ")}, status = ?, updated_at = ? WHERE id = ?`, [...contentOf(w), pressing ? "new" : cur.status, now, cur.id]);
        }
        if (cur.resolved_at) await db.run("UPDATE findings SET resolved_at = NULL WHERE id = ?", [cur.id]);
      }
      for (const key of w.replaces ?? []) covered.add(key);
    }
    for (const cur of stored.values()) {
      if (cur.created_by === owner && !cur.resolved_at && !wanted.has(cur.key)) await db.run("UPDATE findings SET resolved_at = ? WHERE id = ?", [now, cur.id]);
    }
  }
  if (JSON.stringify(gaps) !== gapsBefore) await setSetting(db, GAPS, gaps);
  return covered;
}

/** Whether an alert saying the same thing was already dismissed. */
async function wasDismissed(db: SqlDriver, keys: string[]): Promise<boolean> {
  if (!keys.length) return false;
  const rows = await db.all(`SELECT 1 FROM alerts WHERE dismissed_at IS NOT NULL AND key IN (${keys.map(() => "?").join(", ")}) LIMIT 1`, keys);
  return rows.length > 0;
}

/** What the watchers couldn't look at, in sentences. */
export async function watchGaps(db: SqlDriver): Promise<string[]> {
  return Object.values(await getSetting<Record<string, string[]>>(db, GAPS, {})).flat();
}

/**
 * The hub's own findings worth a notification that haven't had one: once when
 * raised, and once more if it becomes important. `sent` holds the marks already used.
 */
export async function findingsToNotify(db: SqlDriver, today: string, sent: readonly string[]): Promise<{ mark: string; finding: Finding }[]> {
  return (await listFindings(db, today, { owner: "dan" }))
    .filter((f) => f.created_by?.startsWith("watcher:") && f.priority !== "low")
    .map((finding) => ({ mark: `${finding.id}:${finding.priority}`, finding }))
    .filter((f) => !sent.includes(f.mark));
}
