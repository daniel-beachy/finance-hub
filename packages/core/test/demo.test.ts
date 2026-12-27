import initSqlJs from "sql.js";
import { describe, expect, it } from "vitest";
import { adviceScorecard, createWasmDriver, generateDemoData, listFindings, listReceipts, migrate } from "../src/index.ts";

async function build(seed: number): Promise<{ bytes: Uint8Array; transactions: number }> {
  const SQL = await initSqlJs();
  const database = new SQL.Database();
  const db = createWasmDriver(database);
  await migrate(db, () => new Date("2026-11-01T12:00:00Z"));
  const summary = await generateDemoData(db, { seed });
  return { bytes: database.export(), transactions: summary.transactions };
}

describe("synthetic data", () => {
  it("produces at least 5,000 transactions, byte-identical for the same seed", async () => {
    const a = await build(42);
    const b = await build(42);
    const c = await build(43);
    expect(a.transactions).toBeGreaterThanOrEqual(5000);
    expect(Buffer.from(a.bytes).equals(Buffer.from(b.bytes))).toBe(true);
    expect(Buffer.from(a.bytes).equals(Buffer.from(c.bytes))).toBe(false);
  });

  it("keeps the household solvent and the transfers paired", async () => {
    const SQL = await initSqlJs();
    const db = createWasmDriver(new SQL.Database());
    await migrate(db);
    await generateDemoData(db);
    const low = await db.all<{ low: number }>(
      `SELECT MIN(b.current_cents) AS low FROM balances b JOIN accounts a ON a.id = b.account_id
       WHERE a.type = 'depository'`,
    );
    expect(low[0]!.low).toBeGreaterThan(0);
    const transfers = await db.all<{ total: number }>(
      `SELECT SUM(amount_cents) AS total FROM transactions
       WHERE category_id IN ('transfers.internal', 'transfers.card-payment')`,
    );
    expect(transfers[0]!.total).toBe(0);
    const real = await db.all<{ n: number }>(
      "SELECT COUNT(*) AS n FROM connections WHERE source = 'plaid'",
    );
    expect(real[0]!.n).toBe(0);
  });

  it("shows the year-end tax moves on the Advisor page, each with its IRS source", async () => {
    const SQL = await initSqlJs();
    const db = createWasmDriver(new SQL.Database());
    await migrate(db);
    const { to } = await generateDemoData(db);
    const tax = (await listFindings(db, to)).filter((f) => f.created_by?.startsWith("watcher:") && f.kind === "tax");
    expect([...new Set(tax.map((f) => f.created_by))].sort()).toEqual(["watcher:contribution_room", "watcher:harvest", "watcher:withholding"]);
    for (const f of tax) expect(f.sources.some((s) => s.startsWith("IRS ")), f.title).toBe(true);
  });

  it("shows a subscription charged twice, a trial that turned paid, a price increase and a yearly renewal", async () => {
    const SQL = await initSqlJs();
    const db = createWasmDriver(new SQL.Database());
    await migrate(db);
    const { to } = await generateDemoData(db);
    const found = (await listFindings(db, to)).filter((f) => f.created_by?.startsWith("watcher:") && f.kind === "subscription");
    expect(found.map((f) => f.title).sort()).toEqual([
      "Fiberline goes up from $70 to $79 on Nov 21",
      "Pageturner Audio went from a $1 first price to $14.95",
      "Streamly went up from $15.99 to $17.99 a month",
      "Trailhead Maps renews around Nov 28 for about $36",
      "Two Tunebox subscriptions at $10.99 a month, on Harbor Rewards Card and Summit Travel Card",
    ]);
  });

  it("shows how earlier advice turned out", async () => {
    const SQL = await initSqlJs();
    const db = createWasmDriver(new SQL.Database());
    await migrate(db);
    const { to } = await generateDemoData(db);
    expect(await adviceScorecard(db, "2025-11-11", to)).toMatchObject({ accepted: 2, dismissed: 2, wrong: 1, checked: 2, accepted_known: { count: 1, value_cents: 7400, estimated_cents: 18000 } });
  });

  it("shows a receipt on its charge, and one that waits for an answer", async () => {
    const SQL = await initSqlJs();
    const db = createWasmDriver(new SQL.Database());
    await migrate(db);
    await generateDemoData(db);
    expect((await listReceipts(db)).receipts.map((r) => [r.store, r.status, r.charges.length])).toEqual([
      ["Blue Door Pizza", "unsure", 2],
      ["Volt Electronics", "matched", 1],
    ]);
  });
});
