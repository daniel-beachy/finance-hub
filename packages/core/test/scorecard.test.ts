import initSqlJs from "sql.js";
import { beforeEach, describe, expect, it } from "vitest";
import { migrations } from "../src/db/migrations/index.ts";
import {
  adviceScorecard, advisorContext, type CoreDeps, createApp, createIdFactory, createMcpServer, createWasmDriver, listFindings, migrate, sameSubject, saveFinding, type SqlDriver, undo, updateFinding,
} from "../src/index.ts";
import { makeDeps } from "./helpers.ts";

// Everything here is made up.

let deps: CoreDeps;
let db: SqlDriver;
let clock: number;
const setDay = (day: string) => {
  clock = Date.parse(`${day}T15:00:00Z`);
};

beforeEach(async () => {
  ({ deps } = await makeDeps(undefined));
  db = deps.db;
  setDay("2026-11-10");
  deps.now = () => {
    clock += 1000;
    return new Date(clock);
  };
  deps.newId = createIdFactory(() => clock, Math.random);
});

const raise = async (key: string, title: string, extra: Record<string, unknown> = {}) => saveFinding(deps, { key, kind: "subscription", title, ...extra });
const one = async (key: string) => (await listFindings(db, "2026-11-10", { all: true })).find((f) => f.key === key)!;

describe("the migration", () => {
  it("runs on a database from before, dates earlier answers and keeps every row valid", async () => {
    const SQL = await initSqlJs();
    const old = createWasmDriver(new SQL.Database());
    await old.exec("CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)");
    for (const m of migrations.filter((x) => x.id < 28)) {
      await old.exec(m.sql);
      await old.run("INSERT INTO schema_migrations VALUES (?, ?, 'x')", [m.id, m.name]);
    }
    for (const [id, status] of [["a", "dismissed"], ["b", "new"], ["c", "done"]]) {
      await old.run("INSERT INTO findings (id, key, kind, title, priority, owner, status, created_at, updated_at) VALUES (?, ?, 'idea', ?, 'low', 'dan', ?, '2026-05-01T12:00:00.000Z', '2026-06-01T12:00:00.000Z')", [id!, `k:${id}`, `Old ${id}`, status!]);
    }
    expect(await migrate(old)).toEqual(migrations.filter((m) => m.id >= 28).map((m) => m.name));
    const rows = await listFindings(old, "2026-11-10", { all: true });
    expect(rows.map((f) => [f.id, f.status, f.decided_at, f.answer, f.outcome, f.checked_at]).sort()).toEqual([
      ["a", "dismissed", "2026-06-01", null, null, null],
      ["b", "new", null, null, null, null],
      ["c", "done", "2026-06-01", null, null, null],
    ]);
    const later = { ...deps, db: old };
    await updateFinding(later, "k:c", { outcome: "worked", outcome_value_cents: 500 });
    expect(await adviceScorecard(old, "2026-05-01", "2026-05-31")).toMatchObject({ raised: 3, accepted: 1, dismissed: 1, open: 1, checked: 1 });
  });
});

describe("recording an answer and an outcome", () => {
  it("keeps the words, the reason and the day, and undoes each step", async () => {
    await raise("sub:streamly", "Cancel Streamly?");
    const no = await updateFinding(deps, "sub:streamly", { status: "dismissed", answer: "No, we watch it", answer_reason: "The family uses it" });
    expect(no.finding).toMatchObject({ status: "dismissed", answer: "No, we watch it", answer_reason: "The family uses it", decided_at: "2026-11-10", outcome: null, checked_at: null });
    setDay("2026-12-15");
    const checked = await updateFinding(deps, "sub:streamly", { outcome: "wrong", check_note: "It charged for two screens" });
    expect(checked.finding).toMatchObject({ status: "dismissed", outcome: "wrong", checked_at: "2026-12-15", decided_at: "2026-11-10", answer: "No, we watch it" });
    await undo(deps, checked.batch_id);
    expect(await one("sub:streamly")).toMatchObject({ status: "dismissed", outcome: null, checked_at: null, check_note: null, answer: "No, we watch it" });
    await undo(deps, no.batch_id);
    expect(await one("sub:streamly")).toMatchObject({ status: "new", answer: null, answer_reason: null, decided_at: null });
  });

  it("keeps the day it was accepted when it's finished, and forgets the answer when it's open again", async () => {
    await raise("cash:move", "Move the cash");
    await updateFinding(deps, "cash:move", { status: "accepted", answer: "Will do" });
    setDay("2026-11-20");
    expect((await updateFinding(deps, "cash:move", { status: "done" })).finding).toMatchObject({ decided_at: "2026-11-10", answer: "Will do" });
    expect((await updateFinding(deps, "cash:move", { status: "dismissed", decided_at: "2026-11-18" })).finding.decided_at).toBe("2026-11-18");
    expect((await updateFinding(deps, "cash:move", { status: "new" })).finding).toMatchObject({ decided_at: null, answer: null });
  });

  it("counts a look that was too early as a check, and clears an outcome whole", async () => {
    await raise("cash:move", "Move the cash");
    expect((await updateFinding(deps, "cash:move", { check_note: "Too early to tell" })).finding).toMatchObject({ outcome: null, checked_at: "2026-11-10", status: "new" });
    await updateFinding(deps, "cash:move", { outcome: "worked", outcome_value_cents: "1250" });
    expect(await one("cash:move")).toMatchObject({ outcome: "worked", outcome_value_cents: 1250 });
    expect((await updateFinding(deps, "cash:move", { outcome: null })).finding).toMatchObject({ outcome: null, outcome_value_cents: null, checked_at: null, check_note: null });
  });

  it("refuses what it can't use", async () => {
    await raise("cash:move", "Move the cash");
    for (const bad of [{}, { outcome: "great" }, { outcome: "worked", outcome_value_cents: 12.5 }, { outcome: "worked", outcome_value_cents: -5 }, { decided_at: "2026-02-30" }, { checked_at: "2026-11-11" }, { status: "maybe" }]) {
      await expect(updateFinding(deps, "cash:move", bad), JSON.stringify(bad)).rejects.toThrow();
    }
    await expect(updateFinding(deps, "cash:move", { outcome_value_cents: 100 })).rejects.toThrow(/outcome is required/);
    expect(await one("cash:move")).toMatchObject({ status: "new", outcome: null, checked_at: null });
  });

  it("works from the page and through Claude's tools", async () => {
    const { finding } = await raise("cash:move", "Move the cash", { value_cents: 5000 });
    const res = await createApp(deps).request(`/api/advisor/findings/${finding.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "done" }) });
    expect(res.status).toBe(200);
    const tool = async (name: string, args: Record<string, unknown> = {}) => {
      const out = (await createMcpServer({ read: db, deps }).handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })) as any;
      if (out.result.isError) throw new Error(out.result.content[0].text);
      return JSON.parse(out.result.content[0].text);
    };
    await tool("update_finding", { id: "cash:move", outcome: "worked", outcome_value_cents: "4200", check_note: "From the statement" });
    expect(await tool("advice_scorecard", { from: "2026-11-01", to: "2026-11-30" })).toMatchObject({ raised: 1, accepted: 1, checked: 1, checked_share: 1, accepted_known: { count: 1, value_cents: 4200, estimated_cents: 5000 } });
    expect(await tool("advice_scorecard")).toMatchObject({ from: "2025-11-11", to: "2026-11-10", raised: 1 });
    await expect(tool("advice_scorecard", { from: "2026-12-01", to: "2026-11-01" })).rejects.toThrow(/after/);
    const view = (await (await createApp(deps).request("/api/advisor")).json()) as any;
    expect(view.scorecard).toMatchObject({ raised: 1, accepted: 1 });
    expect(view.answers).toMatchObject([{ key: "cash:move", outcome: "worked" }]);
  });
});

describe("what was already answered", () => {
  it("is in a run's context, dismissed ones too, with the reason", async () => {
    await raise("sub:streamly", "Cancel Streamly?");
    await raise("cash:move", "Move the cash");
    await raise("idea:open", "Still open");
    await updateFinding(deps, "sub:streamly", { status: "dismissed", answer_reason: "The family uses it" });
    setDay("2026-11-12");
    await updateFinding(deps, "cash:move", { status: "accepted" });
    const seen = async () => (await advisorContext(db, new Date(clock), "morning")).recent_answers.map((a) => [a.key, a.status, a.answer_reason]);
    expect(await seen()).toEqual([["cash:move", "accepted", null], ["sub:streamly", "dismissed", "The family uses it"]]);
    setDay("2027-02-09");
    expect(await seen()).toEqual([["cash:move", "accepted", null]]);
  });

  it("comes back as a warning when the same subject is raised under another key, and doesn't stop it", async () => {
    await raise("sub:streamly:2026", "Streamly went up to $17.99 a month");
    await updateFinding(deps, "sub:streamly:2026", { status: "dismissed", answer: "Worth it", answer_reason: "The family uses it" });
    const again = await raise("idea:streamly-cancel", "Cancel Streamly to save $216 a year");
    expect(again.created).toBe(true);
    expect(again.earlier_answers).toMatchObject([{ key: "sub:streamly:2026", answer_reason: "The family uses it" }]);
    expect(again.warning).toContain('"Streamly went up to $17.99 a month" was dismissed on 2026-11-10 ("Worth it"; because: The family uses it)');
    expect(await one("idea:streamly-cancel")).toMatchObject({ status: "new" });
    // Refreshing it says nothing more, and neither does the answered one's own key.
    expect((await raise("idea:streamly-cancel", "Cancel Streamly")).warning).toBeUndefined();
    expect((await raise("sub:streamly:2026", "Streamly went up")).warning).toBeUndefined();
  });

  it("is quiet about another subject, one still open, and an answer from long ago", async () => {
    await raise("sub:tunebox:2026", "Tunebox went up to $11.99 a month");
    await raise("sub:cinebox:2026", "Cancel Cinebox?");
    await updateFinding(deps, "sub:tunebox:2026", { status: "dismissed" });
    expect((await raise("sub:streamly:2026", "Streamly went up to $17.99 a month")).warning).toBeUndefined();
    expect((await raise("idea:cinebox", "Is Cinebox still worth it?")).warning).toBeUndefined();
    setDay("2028-01-10");
    expect((await raise("sub:tunebox:2028", "Tunebox went up to $13.99 a month")).warning).toBeUndefined();
  });

  it("judges the subject by the words that name it", () => {
    const f = (key: string, title: string, kind = "subscription") => ({ key, title, kind });
    const water = f("bill:harbor-water:2026-11", "Harbor Water bill of $64 is due Nov 20", "deadline");
    expect(sameSubject(water, f("idea:water", "Harbor Water costs more than last year", "spending"))).toBe(true);
    expect(sameSubject(water, f("fraud:harbor-grill", "Harbor Grill charged twice", "fraud"))).toBe(false);
    expect(sameSubject(f("benefit:glasses:2026", "Use the glasses allowance", "use_it_or_lose_it"), f("fsa:glasses", "New glasses from the FSA before the deadline", "use_it_or_lose_it"))).toBe(true);
    // Nothing but common words names nothing.
    expect(sameSubject(f("a:2026", "Check the charges this month"), f("b:2026", "Check the charges this month"))).toBe(false);
  });
});

describe("the scorecard", () => {
  it("matches an example worked out by hand", async () => {
    // Six raised in November for the owner:
    //   A done, worked, came to $40.00 of an estimated $50.00
    //   B accepted, worked, worth not recorded
    //   C dismissed, wrong
    //   D accepted, not looked at yet
    //   E no answer, went away by itself, found to have been stale
    //   F still open
    // Accepted 3, dismissed 1; known outcomes among accepted 2, worth $40.00; checked A, B, C, E = 4 of 6.
    for (const [key, cents] of [["a", 5000], ["b", 9000], ["c", 2000], ["d", 3000], ["e", null], ["f", 700]] as const) await raise(`x:${key}`, `Finding ${key}`, { value_cents: cents });
    await updateFinding(deps, "x:a", { status: "done", outcome: "worked", outcome_value_cents: 4000 });
    await updateFinding(deps, "x:b", { status: "accepted", outcome: "worked" });
    await updateFinding(deps, "x:c", { status: "dismissed", outcome: "wrong" });
    await updateFinding(deps, "x:d", { status: "accepted" });
    await updateFinding(deps, "x:e", { outcome: "stale" });
    await db.run("UPDATE findings SET resolved_at = '2026-11-12T00:00:00.000Z' WHERE key = 'x:e'");
    // Not counted: an agent's own to-do, and one raised the month after.
    await raise("x:agent", "For Claude", { owner: "agent" });
    setDay("2026-12-01");
    await raise("x:later", "Later");
    expect(await adviceScorecard(db, "2026-11-01", "2026-11-30")).toEqual({
      from: "2026-11-01",
      to: "2026-11-30",
      raised: 6,
      accepted: 3,
      dismissed: 1,
      went_away: 1,
      open: 1,
      wrong: 1,
      stale: 1,
      accepted_known: { count: 2, value_cents: 4000, without_value: 1, estimated_cents: 5000 },
      checked: 4,
      checked_share: 4 / 6,
    });
    expect(await adviceScorecard(db, "2026-10-01", "2026-10-31")).toMatchObject({ raised: 0, checked_share: null });
    expect(await adviceScorecard(db, "2026-12-01", "2026-12-01")).toMatchObject({ raised: 1, open: 1 });
  });
});
