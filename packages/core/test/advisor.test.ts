import { beforeEach, describe, expect, it } from "vitest";
import {
  addNote,
  advisorContext,
  briefDecision,
  type CoreDeps,
  createIdFactory,
  finishRun,
  handleNote,
  listFacts,
  listFindings,
  needsYou,
  recordReviewRun,
  remember,
  type SqlDriver,
  saveBrief,
  saveFinding,
  startRun,
  undo,
  updateFinding,
  usageSummary,
} from "../src/index.ts";
import { openWasmDb } from "./helpers.ts";

// Everything here is made up.

type Deps = Pick<CoreDeps, "db" | "now" | "newId">;
let db: SqlDriver;
let deps: Deps;
let clock: number;
const setDay = (day: string) => {
  clock = Date.parse(`${day}T15:00:00Z`);
};

beforeEach(async () => {
  db = await openWasmDb();
  setDay("2026-12-10");
  const now = () => {
    clock += 1000;
    return new Date(clock);
  };
  deps = { db, now, newId: createIdFactory(() => clock, Math.random) };
});

const finding = (key: string, extra: Record<string, unknown> = {}) =>
  saveFinding(deps, { key, kind: "use_it_or_lose_it", title: `Finding ${key}`, detail: "Why it matters", ...extra });

describe("facts", () => {
  it("keeps what Dan says as confirmed, changes and retires facts, and undoes", async () => {
    const said = await remember(deps, { kind: "preference", subject: "Brief time", value: "Mornings, before 8" });
    expect(said.fact).toMatchObject({ source: "dan_said", confirmed: true });
    const learned = await remember(deps, { kind: "routine", subject: "Gas", value: "Only on the gas card" }, { actor: "claude" });
    expect(learned.fact).toMatchObject({ source: "learned", confirmed: false });

    await remember(deps, { id: learned.fact.id, value: "Only on the 5% gas card" }, { actor: "claude" });
    const retired = await remember(deps, { id: said.fact.id, retire: true });
    expect((await listFacts(db)).map((f) => f.value)).toEqual(["Only on the 5% gas card"]);

    await undo(deps, retired.batch_id);
    expect((await listFacts(db)).map((f) => f.subject).sort()).toEqual(["Brief time", "Gas"]);
  });

  it("drops facts past their date", async () => {
    await remember(deps, { kind: "other", subject: "Away", value: "On a trip", valid_until: "2026-12-12" });
    expect(await listFacts(db, { today: "2026-12-11" })).toHaveLength(1);
    expect(await listFacts(db, { today: "2026-12-13" })).toHaveLength(0);
  });
});

describe("findings", () => {
  it("raises a finding once and keeps Dan's dismissal when a run raises it again", async () => {
    const a = await finding("fsa-2026", { value_cents: 12_000, due_on: "2026-12-31" });
    expect(a.created).toBe(true);
    const again = await finding("fsa-2026", { title: "Updated title" });
    expect(again.created).toBe(false);
    expect(again.finding.title).toBe("Updated title");

    await updateFinding(deps, a.finding.id, { status: "dismissed" });
    await finding("fsa-2026");
    expect(await listFindings(db, "2026-12-10")).toHaveLength(0);
  });

  it("hides a snoozed finding until its date, and undo brings it back", async () => {
    const a = await finding("card-credit");
    const snooze = await updateFinding(deps, a.finding.id, { status: "snoozed", snoozed_until: "2026-12-20" });
    expect(await listFindings(db, "2026-12-15")).toHaveLength(0);
    expect(await listFindings(db, "2026-12-20")).toHaveLength(1);
    await expect(updateFinding(deps, a.finding.id, { status: "snoozed" })).rejects.toThrow(/snoozed_until/);

    await undo(deps, snooze.batch_id);
    expect((await listFindings(db, "2026-12-15"))[0]).toMatchObject({ status: "new" });
  });
});

describe("the chief of staff", () => {
  it("lists what needs Dan, most important first", async () => {
    await finding("low-one", { priority: "low" });
    await finding("soon", { priority: "normal", due_on: "2026-12-12" });
    await finding("for-an-agent", { owner: "agent" });
    const items = await needsYou(db, "2026-12-10", new Date(clock));
    const findings = items.filter((i) => i.source === "finding");
    // Due within three days counts as high.
    expect(findings.map((i) => [i.title, i.priority])).toEqual([
      ["Finding soon", "high"],
      ["Finding low-one", "low"],
    ]);
  });

  it("writes a brief only when something is new, urgent or due", async () => {
    const quiet = await briefDecision(db, "2026-12-10", new Date(clock));
    expect(quiet).toMatchObject({ needed: false, urgent: [] });

    const f = await finding("glasses", { due_on: "2026-12-31" });
    expect((await briefDecision(db, "2026-12-10", new Date(clock))).needed).toBe(true);

    await saveBrief(deps, { kind: "morning", text: "Glasses money left.", finding_ids: [f.finding.id] });
    expect((await listFindings(db, "2026-12-10"))[0]).toMatchObject({ status: "briefed" });
    setDay("2026-12-11");
    expect((await briefDecision(db, "2026-12-11", new Date(clock))).needed).toBe(false);

    await finding("fraud", { kind: "fraud", priority: "urgent" });
    const urgent = await briefDecision(db, "2026-12-11", new Date(clock));
    expect(urgent.needed).toBe(true);
    expect(urgent.urgent.map((i) => i.title)).toEqual(["Finding fraud"]);
  });
});

describe("runs, notes and the run's context", () => {
  it("records runs with usage and cursors, and gives the next run its last cursors", async () => {
    const run = await startRun(deps, { kind: "morning", trigger: "schedule", usage_pct: 41.5 });
    await finishRun(deps, { run_id: run.id, status: "quiet", usage_pct: 42.3, cursors: { gmail: "2026-12-10T14:00:00Z" }, counts: { mail: 3 } });
    const usage = await usageSummary(db, new Date(clock));
    expect(usage).toMatchObject({ runs: 1, pct: 0.8 });

    const ctx = await advisorContext(db, new Date(clock), "morning");
    expect(ctx.last_run).toMatchObject({ id: run.id, status: "quiet", cursors: { gmail: "2026-12-10T14:00:00Z" } });
    expect((await advisorContext(db, new Date(clock), "weekly")).last_run).toBeNull();
  });

  it("keeps Dan's notes until a run handles them", async () => {
    const note = await addNote(deps, { text: "I get paid on the 15th and the last day of the month" });
    expect((await needsYou(db, "2026-12-10", new Date(clock))).find((i) => i.source === "note")?.title).toBe("1 note for the next run");
    const ctx = await advisorContext(db, new Date(clock), "morning");
    expect(ctx.dans_notes.map((n) => n.id)).toEqual([note.id]);

    await handleNote(deps, note.id, { reply: "Saved as a routine." });
    expect((await advisorContext(db, new Date(clock), "morning")).dans_notes).toEqual([]);
  });

  it("logs review runs in the advisor's run list too", async () => {
    await recordReviewRun(deps, { startedAt: new Date(clock - 60_000).toISOString(), trigger: "manual", summary: "Cleared the queue" });
    expect((await usageSummary(db, new Date(clock))).by_kind.map((k) => k.kind)).toEqual(["review"]);
  });
});
