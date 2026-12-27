import { type Answered, adviceScorecard, answeredSince, earlierAnswers, earlierWarning } from "./advisor/scorecard.ts";
import { watchGaps } from "./advisor/watch.ts";
import { listAlerts } from "./alerts.ts";
import { first, type SqlDriver, type SqlValue } from "./db/driver.ts";
import type { CoreDeps } from "./deps.ts";
import { localDate } from "./deps.ts";
import { InvalidInput, NotFound } from "./errors.ts";
import { reviewCounts } from "./insights.ts";
import { type Actor, type EditResult, editRows } from "./mutations.ts";
import { listConnections } from "./queries.ts";
import { manualTasks } from "./tasks.ts";
import { day, whole } from "./util/fields.ts";
import { isDay } from "./util/money.ts";

/**
 * The advisor's office (docs/PLAN.md section 13, M10): what agents remember
 * between runs (facts, findings, runs, briefs, Dan's notes) and the chief of
 * staff, which merges everything waiting on Dan into one Needs you list and
 * decides whether today needs a brief. All of it is plain code; Claude runs
 * read it through `advisor_context` and write back through the MCP tools.
 */

type Deps = Pick<CoreDeps, "db" | "now" | "newId">;
type Row = Record<string, SqlValue>;

export const FACT_KINDS = ["preference", "routine", "merchant", "account", "person", "goal", "other"] as const;
export type FactKind = (typeof FACT_KINDS)[number];
export const FACT_SOURCES = ["dan_said", "mail", "calendar", "document", "learned"] as const;
export type FactSource = (typeof FACT_SOURCES)[number];
export const FINDING_KINDS = ["deadline", "use_it_or_lose_it", "tax", "cash", "spending", "subscription", "fraud", "sync", "document", "idea", "other"] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];
export const PRIORITIES = ["low", "normal", "high", "urgent"] as const;
export type Priority = (typeof PRIORITIES)[number];
export const FINDING_STATUSES = ["new", "briefed", "accepted", "done", "dismissed", "snoozed"] as const;
export type FindingStatus = (typeof FINDING_STATUSES)[number];
/** What came of a finding: it worked, it didn't, it turned out not to be needed, or it was wrong or out of date when raised. */
export const FINDING_OUTCOMES = ["worked", "did_not_work", "not_needed", "wrong", "stale"] as const;
export type FindingOutcome = (typeof FINDING_OUTCOMES)[number];
export const RUN_KINDS = ["morning", "weekly", "monthly", "research", "fetch", "review", "other"] as const;
export type RunKind = (typeof RUN_KINDS)[number];
export const RUN_STATUSES = ["running", "ok", "quiet", "failed"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export interface Fact {
  id: string;
  kind: FactKind;
  subject: string;
  value: string;
  source: FactSource;
  source_ref: string | null;
  confirmed: boolean;
  valid_until: string | null;
  retired_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface Finding {
  id: string;
  key: string;
  kind: string;
  title: string;
  detail: string | null;
  /** What to do about it, in one line. */
  action: string | null;
  /** The numbers behind it, as the run worked them out. */
  math: Record<string, unknown> | null;
  /** Where it came from: documents, transactions, web pages. */
  sources: string[];
  priority: Priority;
  due_on: string | null;
  owner: "dan" | "agent";
  status: FindingStatus;
  snoozed_until: string | null;
  value_cents: number | null;
  /** `watcher:<name>` when the hub's own code raised it, else the run that did, `agent` or `dan`. */
  created_by: string | null;
  created_at: string;
  updated_at: string;
  /** When a watcher last saw that the reason had gone. Empty while it holds. */
  resolved_at: string | null;
  /** What Dan said to it, in his own words, and why. */
  answer: string | null;
  answer_reason: string | null;
  /** The day it was accepted, finished or dismissed. */
  decided_at: string | null;
  /** What came of it, what that was worth, and when someone looked. */
  outcome: FindingOutcome | null;
  outcome_value_cents: number | null;
  checked_at: string | null;
  check_note: string | null;
}

export interface AgentRun {
  id: string;
  kind: string;
  started_at: string;
  finished_at: string | null;
  status: RunStatus;
  trigger: string | null;
  model: string | null;
  session_link: string | null;
  /** Where the run stopped reading each feed (Gmail's newest message time, say), so the next run starts there. */
  cursors: Record<string, string>;
  /** The weekly plan limit used, in percent, at the start and end (from the app's usage tool). */
  usage_start_pct: number | null;
  usage_end_pct: number | null;
  counts: Record<string, number>;
  batch_ids: string[];
  summary: string | null;
}

export interface Brief {
  id: string;
  kind: "morning" | "weekly";
  date: string;
  text: string;
  finding_ids: string[];
  run_id: string | null;
  created_at: string;
}

export interface HubNote {
  id: string;
  text: string;
  created_at: string;
  handled_at: string | null;
  run_id: string | null;
  reply: string | null;
}

// ---- checks ----------------------------------------------------------------


function oneOf<T extends string>(v: unknown, allowed: readonly T[], name: string, fallback?: T): T {
  if ((v === undefined || v === null || v === "") && fallback !== undefined) return fallback;
  if (typeof v !== "string" || !allowed.includes(v as T)) throw new InvalidInput(`${name} must be one of: ${allowed.join(", ")}`);
  return v as T;
}
function text(v: unknown, name: string, max = 2000): string {
  if (typeof v !== "string" || !v.trim()) throw new InvalidInput(`${name} is required`);
  if (v.length > max) throw new InvalidInput(`${name} is too long (at most ${max} characters)`);
  return v.trim();
}
function optText(v: unknown, name: string, max = 4000): string | null {
  if (v === undefined || v === null || v === "") return null;
  return text(v, name, max);
}
function optDay(v: unknown, name: string): string | null {
  if (v === undefined || v === null || v === "") return null;
  if (!isDay(v)) throw new InvalidInput(`${name} must be a date like 2026-12-31`);
  return v;
}
function pct(v: unknown, name: string): number | null {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new InvalidInput(`${name} must be a percentage from 0 to 100`);
  return n;
}
function json<T>(v: unknown, fallback: T): T {
  if (typeof v !== "string" || !v) return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
}
const PRIORITY_ORDER = `CASE priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END`;
const rank = (p: Priority) => PRIORITIES.indexOf(p);
const plusDays = (day: string, n: number) => {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

// ---- facts -----------------------------------------------------------------

const FACT_COLUMNS = ["kind", "subject", "value", "source", "source_ref", "confirmed", "valid_until", "retired_at", "created_at", "updated_at"];
const toFact = (r: Row): Fact => ({ ...(r as unknown as Fact), confirmed: !!r.confirmed });

export async function listFacts(db: SqlDriver, opts: { kind?: string; includeRetired?: boolean; today?: string } = {}): Promise<Fact[]> {
  const where = [opts.includeRetired ? "1 = 1" : "retired_at IS NULL"];
  const args: SqlValue[] = [];
  if (opts.kind) {
    where.push("kind = ?");
    args.push(opts.kind);
  }
  if (opts.today && !opts.includeRetired) {
    where.push("(valid_until IS NULL OR valid_until >= ?)");
    args.push(opts.today);
  }
  const rows = await db.all<Row>(
    `SELECT * FROM facts WHERE ${where.join(" AND ")}
     ORDER BY CASE kind WHEN 'preference' THEN 0 WHEN 'routine' THEN 1 WHEN 'goal' THEN 2 ELSE 3 END, subject, created_at`,
    args,
  );
  return rows.map(toFact);
}

export interface FactInput {
  /** To change or retire one; leave out to add. */
  id?: unknown;
  kind?: unknown;
  subject?: unknown;
  value?: unknown;
  source?: unknown;
  source_ref?: unknown;
  confirmed?: unknown;
  valid_until?: unknown;
  /** True to take it off the list (kept, and undoable). */
  retire?: unknown;
}

/** Add, change or retire a fact. Logged, so undo puts it back. */
export async function remember(deps: Deps, input: FactInput, options: { actor?: Actor; tool?: string } = {}): Promise<EditResult & { fact: Fact }> {
  const actor = options.actor ?? "user";
  const now = deps.now().toISOString();
  const id = typeof input.id === "string" && input.id ? input.id : null;
  const cur = id ? await first<Row>(deps.db, "SELECT * FROM facts WHERE id = ?", [id]) : null;
  if (id && !cur) throw new NotFound(`No fact with id ${id}`);
  const value = typeof input.value === "object" && input.value !== null ? JSON.stringify(input.value) : input.value;
  const next: Row = cur
    ? ({
        ...cur,
        kind: input.kind === undefined ? cur.kind : oneOf(input.kind, FACT_KINDS, "kind"),
        subject: input.subject === undefined ? cur.subject : text(input.subject, "subject", 200),
        value: value === undefined ? cur.value : text(value, "value"),
        source: input.source === undefined ? cur.source : oneOf(input.source, FACT_SOURCES, "source"),
        source_ref: input.source_ref === undefined ? cur.source_ref : optText(input.source_ref, "source_ref", 500),
        confirmed: input.confirmed === undefined ? cur.confirmed : input.confirmed ? 1 : 0,
        valid_until: input.valid_until === undefined ? cur.valid_until : optDay(input.valid_until, "valid_until"),
        retired_at: input.retire === undefined ? cur.retired_at : input.retire ? now : null,
        updated_at: now,
      } as Row)
    : {
        kind: oneOf(input.kind, FACT_KINDS, "kind"),
        subject: text(input.subject, "subject", 200),
        value: text(value, "value"),
        source: oneOf(input.source, FACT_SOURCES, "source", actor === "user" ? "dan_said" : "learned"),
        source_ref: optText(input.source_ref, "source_ref", 500),
        // What Dan says himself is confirmed.
        confirmed: input.confirmed === undefined ? (actor === "user" || input.source === "dan_said" ? 1 : 0) : input.confirmed ? 1 : 0,
        valid_until: optDay(input.valid_until, "valid_until"),
        retired_at: null,
        created_at: now,
        updated_at: now,
      };
  const factId = id ?? deps.newId();
  const r = await editRows(deps, actor, options.tool ?? "remember", async (change) => {
    await change("facts", { id: factId }, FACT_COLUMNS, next);
    return {};
  });
  const row = await first<Row>(deps.db, "SELECT * FROM facts WHERE id = ?", [factId]);
  return { ...r, fact: toFact(row!) };
}

// ---- findings --------------------------------------------------------------

const FINDING_COLUMNS = [
  "key",
  "kind",
  "title",
  "detail",
  "action",
  "math",
  "sources",
  "priority",
  "due_on",
  "owner",
  "status",
  "snoozed_until",
  "value_cents",
  "created_by",
  "created_at",
  "updated_at",
  "answer",
  "answer_reason",
  "decided_at",
  "outcome",
  "outcome_value_cents",
  "checked_at",
  "check_note",
];
const NO_ANSWER: Row = { answer: null, answer_reason: null, decided_at: null };
const NOT_CHECKED: Row = { outcome: null, outcome_value_cents: null, checked_at: null, check_note: null };
const toFinding = (r: Row): Finding => ({ ...(r as unknown as Finding), math: json(r.math, null), sources: json(r.sources, []) });

export interface FindingInput {
  key?: unknown;
  kind?: unknown;
  title?: unknown;
  detail?: unknown;
  action?: unknown;
  math?: unknown;
  sources?: unknown;
  priority?: unknown;
  due_on?: unknown;
  owner?: unknown;
  value_cents?: unknown;
  run_id?: unknown;
}

/**
 * Raise or refresh a finding by its key. A finding Dan dismissed or finished
 * stays that way, and a snoozed one stays snoozed until its date, so nothing nags.
 * A new one about something already answered under another key is saved too, with
 * the earlier answer as a warning.
 */
export async function saveFinding(
  deps: Deps,
  input: FindingInput,
  options: { actor?: Actor; tool?: string } = {},
): Promise<EditResult & { finding: Finding; created: boolean; warning?: string; earlier_answers?: Answered[] }> {
  const key = text(input.key, "key", 200);
  const value = input.value_cents === undefined || input.value_cents === null ? null : Number(input.value_cents);
  if (value !== null && !Number.isInteger(value)) throw new InvalidInput("value_cents must be whole cents");
  if (input.math !== undefined && input.math !== null && (typeof input.math !== "object" || Array.isArray(input.math))) throw new InvalidInput("math must be an object");
  if (input.sources !== undefined && input.sources !== null && (!Array.isArray(input.sources) || !input.sources.every((s) => typeof s === "string"))) {
    throw new InvalidInput("sources must be a list of text");
  }
  const now = deps.now().toISOString();
  const cur = await first<Row>(deps.db, "SELECT * FROM findings WHERE key = ?", [key]);
  const fields: Row = {
    key,
    kind: oneOf(input.kind, FINDING_KINDS, "kind"),
    title: text(input.title, "title", 300),
    detail: optText(input.detail, "detail"),
    action: optText(input.action, "action", 300),
    math: input.math ? JSON.stringify(input.math) : null,
    sources: input.sources ? JSON.stringify(input.sources) : null,
    priority: oneOf(input.priority, PRIORITIES, "priority", "normal"),
    due_on: optDay(input.due_on, "due_on"),
    owner: oneOf(input.owner, ["dan", "agent"] as const, "owner", "dan"),
    value_cents: value,
    created_by: optText(input.run_id, "run_id", 100) ?? (options.actor === "user" ? "dan" : "agent"),
  };
  const next: Row = cur
    ? ({ ...cur, ...fields, created_by: cur.created_by ?? null, updated_at: now } as Row)
    : { ...fields, status: "new", snoozed_until: null, created_at: now, updated_at: now, ...NO_ANSWER, ...NOT_CHECKED };
  const id = (cur?.id as string | undefined) ?? deps.newId();
  const r = await editRows(deps, options.actor ?? "claude", options.tool ?? "save_finding", async (change) => {
    await change("findings", { id }, FINDING_COLUMNS, next);
    return {};
  });
  const row = await first<Row>(deps.db, "SELECT * FROM findings WHERE id = ?", [id]);
  const saved = toFinding(row!);
  const earlier = cur ? [] : await earlierAnswers(deps.db, saved, localDate(deps.now()));
  return { ...r, finding: saved, created: !cur, ...(earlier.length ? { warning: earlierWarning(earlier), earlier_answers: earlier } : {}) };
}

export interface FindingUpdate {
  status?: unknown;
  snoozed_until?: unknown;
  answer?: unknown;
  answer_reason?: unknown;
  /** Today when left out. */
  decided_at?: unknown;
  outcome?: unknown;
  outcome_value_cents?: unknown;
  checked_at?: unknown;
  check_note?: unknown;
}

/**
 * Dismiss, finish, accept or snooze a finding, and record what Dan said to it or
 * what came of it. A field left out stays as it was; null clears it. Logged, so undo puts it back.
 */
export async function updateFinding(deps: Deps, id: string, input: FindingUpdate, options: { actor?: Actor; tool?: string } = {}): Promise<EditResult & { finding: Finding }> {
  const cur = await first<Row>(deps.db, "SELECT * FROM findings WHERE id = ? OR key = ?", [id, id]);
  if (!cur) throw new NotFound(`No finding ${id}`);
  const today = localDate(deps.now());
  const next: Row = { ...cur, updated_at: deps.now().toISOString() };
  const given = (["status", "answer", "answer_reason", "decided_at", "outcome", "outcome_value_cents", "checked_at", "check_note"] as const).filter((k) => input[k] !== undefined);
  if (!given.length) throw new InvalidInput("Give a status, an answer or an outcome to change");

  if (input.status !== undefined) {
    const status = oneOf(input.status, FINDING_STATUSES, "status");
    const until = status === "snoozed" ? optDay(input.snoozed_until, "snoozed_until") : null;
    if (status === "snoozed" && !until) throw new InvalidInput("snoozed_until is required to snooze");
    next.snoozed_until = until;
    if (status !== cur.status) {
      if (status === "accepted" || status === "dismissed" || status === "done") {
        // Finishing what was accepted isn't a new decision.
        if (!(status === "done" && cur.status === "accepted" && cur.decided_at)) next.decided_at = today;
      } else Object.assign(next, NO_ANSWER);
    }
    next.status = status;
  }
  if (input.answer !== undefined) next.answer = optText(input.answer, "answer", 1000);
  if (input.answer_reason !== undefined) next.answer_reason = optText(input.answer_reason, "answer_reason", 1000);
  if (input.decided_at !== undefined) next.decided_at = input.decided_at === null ? null : day(input.decided_at, "decided_at", today);
  else if ((input.answer || input.answer_reason) && !next.decided_at) next.decided_at = today;

  if (input.outcome !== undefined) {
    next.outcome = input.outcome === null ? null : oneOf(input.outcome, FINDING_OUTCOMES, "outcome");
    if (next.outcome === null) Object.assign(next, NOT_CHECKED);
  }
  if (input.check_note !== undefined) next.check_note = optText(input.check_note, "check_note", 1000);
  if (input.outcome_value_cents !== undefined) {
    next.outcome_value_cents = input.outcome_value_cents === null ? null : whole(input.outcome_value_cents, "outcome_value_cents", 0);
    if (next.outcome_value_cents !== null && !next.outcome) throw new InvalidInput("outcome is required with outcome_value_cents");
  }
  if (input.checked_at !== undefined) next.checked_at = input.checked_at === null ? null : day(input.checked_at, "checked_at", today);
  // Looking and finding it too early to tell is a check too.
  else if (input.outcome || input.check_note || (input.outcome_value_cents !== undefined && input.outcome_value_cents !== null)) next.checked_at = today;

  const r = await editRows(deps, options.actor ?? "user", options.tool ?? "update_finding", async (change) => {
    await change("findings", { id: cur.id as string }, FINDING_COLUMNS, next);
    return {};
  });
  const row = await first<Row>(deps.db, "SELECT * FROM findings WHERE id = ?", [cur.id as string]);
  return { ...r, finding: toFinding(row!) };
}

/** Open findings: new, briefed or accepted, and snoozed ones whose date has come. Not ones whose reason has gone. */
export async function listFindings(db: SqlDriver, today: string, opts: { all?: boolean; owner?: "dan" | "agent"; limit?: number } = {}): Promise<Finding[]> {
  const where = opts.all ? ["1 = 1"] : ["resolved_at IS NULL AND (status IN ('new', 'briefed', 'accepted') OR (status = 'snoozed' AND snoozed_until <= ?))"];
  const args: SqlValue[] = opts.all ? [] : [today];
  if (opts.owner) {
    where.push("owner = ?");
    args.push(opts.owner);
  }
  const rows = await db.all<Row>(
    `SELECT * FROM findings WHERE ${where.join(" AND ")} ORDER BY ${PRIORITY_ORDER}, COALESCE(due_on, '9999'), updated_at DESC LIMIT ?`,
    [...args, opts.limit ?? 200],
  );
  return rows.map(toFinding);
}

// ---- runs ------------------------------------------------------------------

const toRun = (r: Row): AgentRun => ({
  ...(r as unknown as AgentRun),
  cursors: json(r.cursors, {}),
  counts: json(r.counts, {}),
  batch_ids: json(r.batch_ids, []),
});

export async function startRun(
  deps: Deps,
  input: { kind?: unknown; trigger?: unknown; model?: unknown; session_link?: unknown; usage_pct?: unknown },
): Promise<AgentRun> {
  const kind = oneOf(input.kind, RUN_KINDS, "kind");
  const link = optText(input.session_link, "session_link", 500);
  if (link && !/^(https?|claude):\/\//.test(link)) throw new InvalidInput("session_link must be a claude:// or https:// link");
  const id = deps.newId();
  await deps.db.run(
    "INSERT INTO agent_runs (id, kind, started_at, trigger, model, session_link, usage_start_pct) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [id, kind, deps.now().toISOString(), optText(input.trigger, "trigger", 200), optText(input.model, "model", 100), link, pct(input.usage_pct, "usage_pct")],
  );
  return toRun((await first<Row>(deps.db, "SELECT * FROM agent_runs WHERE id = ?", [id]))!);
}

export async function finishRun(
  deps: Deps,
  input: { run_id?: unknown; status?: unknown; summary?: unknown; usage_pct?: unknown; counts?: unknown; cursors?: unknown; batch_ids?: unknown; session_link?: unknown },
): Promise<AgentRun> {
  const id = text(input.run_id, "run_id", 100);
  const cur = await first<Row>(deps.db, "SELECT * FROM agent_runs WHERE id = ?", [id]);
  if (!cur) throw new NotFound(`No run ${id}`);
  const status = oneOf(input.status, RUN_STATUSES.filter((s) => s !== "running"), "status", "ok");
  const record = (v: unknown, name: string, type: "number" | "string") => {
    if (v === undefined || v === null) return null;
    if (typeof v !== "object" || Array.isArray(v)) throw new InvalidInput(`${name} must be an object`);
    return Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === type));
  };
  const counts = record(input.counts, "counts", "number") ?? json(cur.counts, {});
  const cursors = { ...json<Record<string, string>>(cur.cursors, {}), ...(record(input.cursors, "cursors", "string") ?? {}) };
  if (input.batch_ids !== undefined && (!Array.isArray(input.batch_ids) || !input.batch_ids.every((b) => typeof b === "string"))) {
    throw new InvalidInput("batch_ids must be a list of batch ids");
  }
  const batches = [...new Set([...json<string[]>(cur.batch_ids, []), ...((input.batch_ids as string[] | undefined) ?? [])])];
  const link = optText(input.session_link, "session_link", 500) ?? (cur.session_link as string | null);
  await deps.db.run(
    "UPDATE agent_runs SET finished_at = ?, status = ?, summary = ?, usage_end_pct = ?, counts = ?, cursors = ?, batch_ids = ?, session_link = ? WHERE id = ?",
    [
      deps.now().toISOString(),
      status,
      optText(input.summary, "summary"),
      pct(input.usage_pct, "usage_pct"),
      JSON.stringify(counts),
      JSON.stringify(cursors),
      JSON.stringify(batches),
      link,
      id,
    ],
  );
  return toRun((await first<Row>(deps.db, "SELECT * FROM agent_runs WHERE id = ?", [id]))!);
}

export async function listRuns(db: SqlDriver, opts: { kind?: string; since?: string; limit?: number } = {}): Promise<AgentRun[]> {
  const where: string[] = [];
  const args: SqlValue[] = [];
  if (opts.kind) {
    where.push("kind = ?");
    args.push(opts.kind);
  }
  if (opts.since) {
    where.push("started_at >= ?");
    args.push(opts.since);
  }
  const rows = await db.all<Row>(`SELECT * FROM agent_runs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY started_at DESC LIMIT ?`, [
    ...args,
    opts.limit ?? 50,
  ]);
  return rows.map(toRun);
}

/**
 * What one run used of the weekly limit. The readings are the whole account's, so a
 * run that overlapped other Claude work reads high; null when a reading is missing
 * or the week reset during the run.
 */
export function runUsage(r: Pick<AgentRun, "usage_start_pct" | "usage_end_pct">): number | null {
  if (r.usage_start_pct === null || r.usage_end_pct === null || r.usage_end_pct < r.usage_start_pct) return null;
  return Math.round((r.usage_end_pct - r.usage_start_pct) * 10) / 10;
}

export interface UsageSummary {
  since: string;
  runs: number;
  /** Percent of the weekly limit the runs used, where measured. */
  pct: number;
  by_kind: { kind: string; runs: number; pct: number; unmeasured: number }[];
}

/** Runs and usage over the last 7 days, by kind. */
export async function usageSummary(db: SqlDriver, now: Date): Promise<UsageSummary> {
  const since = new Date(now.getTime() - 7 * 86400_000).toISOString();
  const runs = await listRuns(db, { since, limit: 1000 });
  const byKind = new Map<string, { kind: string; runs: number; pct: number; unmeasured: number }>();
  for (const r of runs) {
    const u = runUsage(r);
    const row = byKind.get(r.kind) ?? { kind: r.kind, runs: 0, pct: 0, unmeasured: 0 };
    row.runs++;
    if (u === null) row.unmeasured++;
    else row.pct = Math.round((row.pct + u) * 10) / 10;
    byKind.set(r.kind, row);
  }
  const by_kind = [...byKind.values()].sort((a, b) => b.pct - a.pct || b.runs - a.runs);
  return { since, runs: runs.length, pct: Math.round(by_kind.reduce((n, k) => n + k.pct, 0) * 10) / 10, by_kind };
}

// ---- briefs ----------------------------------------------------------------

const toBrief = (r: Row): Brief => ({ ...(r as unknown as Brief), finding_ids: json(r.finding_ids, []) });

/**
 * Save today's morning or weekly brief (a second save the same day replaces it).
 * New findings it carries, and snoozed ones whose date has come, become "briefed", so the next run knows Dan has seen them.
 */
export async function saveBrief(deps: Deps, input: { kind?: unknown; date?: unknown; text?: unknown; finding_ids?: unknown; run_id?: unknown }): Promise<Brief> {
  const kind = oneOf(input.kind, ["morning", "weekly"] as const, "kind");
  const date = optDay(input.date, "date") ?? localDate(deps.now());
  const body = text(input.text, "text", 20000);
  if (input.finding_ids !== undefined && (!Array.isArray(input.finding_ids) || !input.finding_ids.every((f) => typeof f === "string"))) {
    throw new InvalidInput("finding_ids must be a list of finding ids");
  }
  const findingIds = (input.finding_ids as string[] | undefined) ?? [];
  const runId = optText(input.run_id, "run_id", 100);
  if (runId && !(await first(deps.db, "SELECT 1 AS n FROM agent_runs WHERE id = ?", [runId]))) throw new NotFound(`No run ${runId}`);
  const now = deps.now().toISOString();
  return deps.db.transaction(async () => {
    const cur = await first<{ id: string }>(deps.db, "SELECT id FROM briefs WHERE kind = ? AND date = ?", [kind, date]);
    const id = cur?.id ?? deps.newId();
    if (cur) {
      await deps.db.run("UPDATE briefs SET text = ?, finding_ids = ?, run_id = COALESCE(?, run_id), created_at = ? WHERE id = ?", [body, JSON.stringify(findingIds), runId, now, id]);
    } else {
      await deps.db.run("INSERT INTO briefs (id, kind, date, text, finding_ids, run_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [id, kind, date, body, JSON.stringify(findingIds), runId, now]);
    }
    for (const f of findingIds) {
      await deps.db.run("UPDATE findings SET status = 'briefed', updated_at = ? WHERE (id = ? OR key = ?) AND (status = 'new' OR (status = 'snoozed' AND snoozed_until <= ?))", [now, f, f, localDate(deps.now())]);
    }
    return toBrief((await first<Row>(deps.db, "SELECT * FROM briefs WHERE id = ?", [id]))!);
  });
}

export async function listBriefs(db: SqlDriver, opts: { kind?: string; limit?: number } = {}): Promise<Brief[]> {
  const rows = await db.all<Row>(`SELECT * FROM briefs ${opts.kind ? "WHERE kind = ?" : ""} ORDER BY date DESC, created_at DESC LIMIT ?`, [
    ...(opts.kind ? [opts.kind] : []),
    opts.limit ?? 30,
  ]);
  return rows.map(toBrief);
}

// ---- Dan's notes ("Tell the hub") --------------------------------------------

/** Save what Dan typed in "Tell the hub"; the next run turns it into a fact, a finding or an answer. */
export async function addNote(deps: Deps, input: { text?: unknown }): Promise<HubNote> {
  const id = deps.newId();
  await deps.db.run("INSERT INTO hub_notes (id, text, created_at) VALUES (?, ?, ?)", [id, text(input.text, "text", 4000), deps.now().toISOString()]);
  return (await first<HubNote>(deps.db, "SELECT * FROM hub_notes WHERE id = ?", [id]))!;
}

/** Mark a note handled, with a one-line reply Dan sees under it. */
export async function handleNote(deps: Deps, id: string, input: { run_id?: unknown; reply?: unknown }): Promise<HubNote> {
  const cur = await first<HubNote>(deps.db, "SELECT * FROM hub_notes WHERE id = ?", [id]);
  if (!cur) throw new NotFound(`No note ${id}`);
  await deps.db.run("UPDATE hub_notes SET handled_at = ?, run_id = ?, reply = ? WHERE id = ?", [
    deps.now().toISOString(),
    optText(input.run_id, "run_id", 100),
    optText(input.reply, "reply", 1000),
    id,
  ]);
  return (await first<HubNote>(deps.db, "SELECT * FROM hub_notes WHERE id = ?", [id]))!;
}

export async function listNotes(db: SqlDriver, opts: { unhandled?: boolean; limit?: number } = {}): Promise<HubNote[]> {
  return db.all<HubNote>(`SELECT * FROM hub_notes ${opts.unhandled ? "WHERE handled_at IS NULL" : ""} ORDER BY created_at DESC LIMIT ?`, [opts.limit ?? 50]);
}

// ---- the chief of staff ------------------------------------------------------

export interface NeedsYouItem {
  /** Stable within a day: the finding, alert or task it comes from. */
  id: string;
  source: "finding" | "review" | "task" | "alert" | "sync" | "note";
  title: string;
  /** One line on why it's here. */
  why: string | null;
  /** What to do, in one line. */
  action: string | null;
  priority: Priority;
  due_on: string | null;
  /** Where in the app to deal with it. */
  link: string;
  /** When it first showed up, where known. */
  since: string | null;
}

/** Alerts worth Dan's attention by themselves. Large charges and new merchants wait in Review instead. */
const ALERT_PRIORITY: Partial<Record<string, Priority>> = {
  connection: "urgent",
  duplicate: "high",
  benefit: "high",
  missed_recurring: "normal",
  fee: "normal",
  task: "normal",
  equity: "normal",
  new_subscription: "low",
  price_increase: "low",
};

/**
 * Everything waiting on Dan, in one list, most important first: his open findings,
 * Review, flagged charges, due downloads, alerts that matter by themselves and banks
 * not syncing.
 */
export async function needsYou(db: SqlDriver, today: string, now: Date): Promise<NeedsYouItem[]> {
  const items: NeedsYouItem[] = [];
  for (const f of await listFindings(db, today, { owner: "dan" })) {
    items.push({
      id: `finding:${f.id}`,
      source: "finding",
      title: f.title,
      why: f.detail,
      action: f.action,
      // Something due within three days is at least high.
      priority: f.due_on && f.due_on <= plusDays(today, 3) && rank(f.priority) < rank("high") ? "high" : f.priority,
      due_on: f.due_on,
      link: "/advisor",
      since: f.created_at,
    });
  }
  const counts = await reviewCounts(db);
  if (counts.flagged > 0) {
    items.push({
      id: "review:flagged",
      source: "review",
      title: `${counts.flagged} flagged charge${counts.flagged === 1 ? "" : "s"} to settle`,
      why: "Charges you flagged stay here until you unflag them.",
      action: "Check each with the bank, then unflag it.",
      priority: "high",
      due_on: null,
      link: "/review?tab=flagged",
      since: null,
    });
  }
  const forYou = counts.all;
  if (forYou > 0) {
    items.push({
      id: "review:all",
      source: "review",
      title: `${forYou} charge${forYou === 1 ? "" : "s"} for you in Review`,
      why: "Claude couldn't tell what these were, or you asked to see them.",
      action: "Leave a note on each and press Enter.",
      priority: "normal",
      due_on: null,
      link: "/review",
      since: null,
    });
  }
  for (const c of await listConnections(db)) {
    const stale = c.last_synced_at && now.getTime() - Date.parse(c.last_synced_at) > 2 * 86400_000;
    if (c.status === "ok" && !stale) continue;
    // Disconnected on purpose: nothing to fix.
    if (c.source !== "plaid" || c.status === "removed") continue;
    items.push({
      id: `sync:${c.id}`,
      source: "sync",
      title: `${c.institution_name ?? "A bank"} isn't syncing`,
      why: c.last_error ?? (c.last_synced_at ? `Last synced ${c.last_synced_at.slice(0, 10)}.` : "It hasn't synced yet."),
      action: c.status === "ok" ? "Check the Accounts page; a sync may be failing." : "Sign in again from the Accounts page.",
      priority: "urgent",
      due_on: null,
      link: "/accounts",
      since: c.last_synced_at,
    });
  }
  for (const t of await manualTasks(db, today)) {
    if (t.status !== "due") continue;
    const link = t.id === "manual_balances" ? "/net-worth" : t.id === "401k_split" ? "/investments" : "/documents";
    items.push({ id: `task:${t.id}`, source: "task", title: t.title, why: t.why, action: t.how, priority: "normal", due_on: null, link, since: t.due_since });
  }
  for (const a of await listAlerts(db)) {
    const priority = ALERT_PRIORITY[a.kind];
    if (!priority || (a.kind === "connection" && items.some((i) => i.id === `sync:${a.connection_id}`))) continue;
    // The task itself is in the list already.
    if (a.kind === "task" && items.some((i) => i.id === `task:${a.data.task}`)) continue;
    const link =
      a.kind === "benefit" || a.kind === "task" || a.kind === "equity"
        ? "/documents"
        : a.series_id
          ? "/recurring"
          : a.connection_id
            ? "/accounts"
            : a.date
              ? `/transactions?from=${a.date}&to=${a.date}`
              : "/transactions";
    items.push({ id: `alert:${a.id}`, source: "alert", title: a.message, why: null, action: null, priority, due_on: null, link, since: a.created_at });
  }
  const notes = await listNotes(db, { unhandled: true });
  if (notes.length) {
    // Not Dan's to do, but he should see they're waiting on the next run.
    items.push({
      id: "note:waiting",
      source: "note",
      title: `${notes.length} note${notes.length === 1 ? "" : "s"} for the next run`,
      why: "What you told the hub is handled by the next morning run.",
      action: null,
      priority: "low",
      due_on: null,
      link: "/advisor",
      since: notes[notes.length - 1]!.created_at,
    });
  }
  return items.sort((a, b) => rank(b.priority) - rank(a.priority) || (a.due_on ?? "9999").localeCompare(b.due_on ?? "9999"));
}

export interface BriefDecision {
  /** Whether today's morning run should write a brief. */
  needed: boolean;
  reasons: string[];
  /** Items urgent enough for a Mac Hub alert right away. */
  urgent: NeedsYouItem[];
  last_brief: { date: string; kind: string } | null;
}

/**
 * Does today need a morning brief? Yes when something is urgent, when a finding for
 * Dan hasn't been in a brief yet, or when something is due within three days and
 * today's brief isn't written. A quiet day gets no brief.
 */
export async function briefDecision(db: SqlDriver, today: string, now: Date, items?: NeedsYouItem[]): Promise<BriefDecision> {
  const list = items ?? (await needsYou(db, today, now));
  const last = await first<{ date: string; kind: string }>(db, "SELECT date, kind FROM briefs ORDER BY date DESC, created_at DESC LIMIT 1");
  const briefedToday = !!(await first(db, "SELECT 1 AS n FROM briefs WHERE kind = 'morning' AND date = ?", [today]));
  const urgent = list.filter((i) => i.priority === "urgent");
  const fresh = await db.all<{ n: number }>("SELECT COUNT(*) AS n FROM findings WHERE owner = 'dan' AND resolved_at IS NULL AND (status = 'new' OR (status = 'snoozed' AND snoozed_until <= ?))", [today]);
  const dueSoon = list.filter((i) => i.due_on && i.due_on <= plusDays(today, 3));
  const reasons: string[] = [];
  if (urgent.length) reasons.push(`${urgent.length} urgent item${urgent.length === 1 ? "" : "s"}`);
  if ((fresh[0]?.n ?? 0) > 0) reasons.push(`${fresh[0]!.n} new finding${fresh[0]!.n === 1 ? "" : "s"} for Dan not yet in a brief`);
  if (dueSoon.length && !briefedToday) reasons.push(`${dueSoon.length} item${dueSoon.length === 1 ? "" : "s"} due within 3 days`);
  return { needed: reasons.length > 0, reasons, urgent, last_brief: last ?? null };
}

/** What changed since a time: new charges, documents and alerts. */
async function changesSince(db: SqlDriver, since: string) {
  const one = async (sql: string) => (await db.all<{ n: number }>(sql, [since]))[0]?.n ?? 0;
  return {
    since,
    transactions_added: await one("SELECT COUNT(*) AS n FROM transactions WHERE removed_at IS NULL AND created_at > ?"),
    documents_added: await one("SELECT COUNT(*) AS n FROM documents WHERE imported_at > ?"),
    alerts_added: await one("SELECT COUNT(*) AS n FROM alerts WHERE created_at > ?"),
  };
}

/** Where each feed was last read up to: every cursor from the newest finished run of this kind that saved it. */
async function latestCursors(db: SqlDriver, kind: RunKind): Promise<Record<string, string>> {
  const rows = await db.all<{ cursors: string | null }>("SELECT cursors FROM agent_runs WHERE kind = ? AND finished_at IS NOT NULL ORDER BY started_at, rowid", [kind]);
  return Object.assign({}, ...rows.map((r) => json<Record<string, string>>(r.cursors, {})));
}

/** How far back answers are read back to a run, and how many. */
const ANSWERS = { days: 90, most: 40 } as const;
/** The Advisor page's scorecard looks at a year. */
const SCORECARD_DAYS = 365;

/**
 * Everything a run needs in one call: its last run (cursors and all), what changed
 * since, Needs you and whether a brief is needed, open findings and lately answered
 * ones, what the hub knows about Dan, his new notes, and this week's usage.
 */
export async function advisorContext(db: SqlDriver, now: Date, kind: RunKind) {
  const today = localDate(now);
  const last = (await db.all<Row>("SELECT * FROM agent_runs WHERE kind = ? AND finished_at IS NOT NULL ORDER BY started_at DESC LIMIT 1", [kind])).map(toRun)[0] ?? null;
  // A run that failed, or that read only one feed, leaves the other cursors where an earlier run put them.
  if (last) last.cursors = await latestCursors(db, kind);
  const done = await first<{ started_at: string }>(
    db,
    "SELECT started_at FROM agent_runs WHERE kind = ? AND status IN ('ok', 'quiet') AND finished_at IS NOT NULL ORDER BY started_at DESC LIMIT 1",
    [kind],
  );
  const since = done?.started_at ?? new Date(now.getTime() - 7 * 86400_000).toISOString();
  const items = await needsYou(db, today, now);
  return {
    today,
    run_kind: kind,
    last_run: last,
    changes_since_last_run: await changesSince(db, since),
    review: await reviewCounts(db),
    needs_you: items,
    brief: await briefDecision(db, today, now, items),
    findings: await listFindings(db, today),
    recent_answers: await answeredSince(db, plusDays(today, -ANSWERS.days), ANSWERS.most),
    not_watched: await watchGaps(db),
    facts: await listFacts(db, { today }),
    dans_notes: await listNotes(db, { unhandled: true }),
    usage_this_week: await usageSummary(db, now),
  };
}

/** The Advisor page: Needs you, findings and how earlier ones turned out, briefs, About me, Dan's notes and the runs. */
export async function advisorView(db: SqlDriver, now: Date) {
  const today = localDate(now);
  const items = await needsYou(db, today, now);
  return {
    today,
    needs_you: items,
    brief: await briefDecision(db, today, now, items),
    findings: await listFindings(db, today),
    answers: await answeredSince(db, plusDays(today, -SCORECARD_DAYS), 30),
    scorecard: await adviceScorecard(db, plusDays(today, 1 - SCORECARD_DAYS), today),
    not_watched: await watchGaps(db),
    briefs: await listBriefs(db, { limit: 14 }),
    facts: await listFacts(db, { today }),
    notes: await listNotes(db, { limit: 20 }),
    runs: (await listRuns(db, { limit: 20 })).map((r) => ({ ...r, usage_pct: runUsage(r) })),
    usage: await usageSummary(db, now),
  };
}
