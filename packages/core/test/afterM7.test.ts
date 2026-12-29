import { describe, expect, it } from "vitest";
import {
  allocation,
  closeQuarter,
  type CoreDeps,
  createApp,
  createMcpServer,
  desiredAlerts,
  divideBySplit,
  generateDemoData,
  createManualAccount,
  listAccounts,
  netWorthBreakdown,
  netWorthHistory,
  recordNetWorthSnapshot,
  setTaxSplit,
  syncHistory,
  undo,
  updateAccount,
} from "../src/index.ts";
import { makeDeps } from "./helpers.ts";

const TODAY = "2026-11-10";

async function demo(): Promise<CoreDeps> {
  const { deps } = await makeDeps(undefined);
  await generateDemoData(deps.db);
  return deps;
}

const accountId = async (deps: CoreDeps, name: string) => (await deps.db.all<{ id: string }>("SELECT id FROM accounts WHERE name = ?", [name]))[0]!.id;

describe("tax split", () => {
  it("divides a balance exactly to the cent, keeping the sign", () => {
    const split = { as_of: TODAY, parts: { roth: 2, traditional: 1 } };
    expect(divideBySplit(100, split)).toEqual([
      { treatment: "roth", cents: 67 },
      { treatment: "traditional", cents: 33 },
    ]);
    expect(divideBySplit(-100, split).reduce((n, p) => n + p.cents, 0)).toBe(-100);
    expect(divideBySplit(12_345_679, { as_of: TODAY, parts: { roth: 1 } })).toEqual([{ treatment: "roth", cents: 12_345_679 }]);
    expect(divideBySplit(500, { as_of: TODAY, parts: {} })).toEqual([]);
  });

  it("moves part of a 401(k) into the Roth bucket, and the total stays the same", async () => {
    const deps = await demo();
    const id = await accountId(deps, "Nimbus Labs 401(k)");
    const before = await netWorthBreakdown(deps.db, TODAY);
    const k401 = before.accounts.find((a) => a.id === id)!;
    const bucket = (b: typeof before, name: string) => b.buckets.find((x) => x.bucket === name)?.cents ?? 0;

    const r = await setTaxSplit(deps, id, { roth_cents: 3_000_000, traditional_cents: 1_000_000, as_of: "2026-09-30" }, { actor: "claude" });
    const after = await netWorthBreakdown(deps.db, TODAY);
    expect(after.net_cents).toBe(before.net_cents);
    const moved = bucket(after, "roth") - bucket(before, "roth");
    expect(moved).toBe(Math.round(k401.current_cents * 0.75));
    expect(bucket(before, "traditional") - bucket(after, "traditional")).toBe(moved);
    const parts = after.accounts.find((a) => a.id === id)!.parts!;
    expect(parts.map((p) => p.bucket)).toEqual(["roth", "traditional"]);
    expect(parts.reduce((n, p) => n + p.cents, 0)).toBe(k401.current_cents);

    const alloc = await allocation(deps.db);
    expect(alloc.accounts.find((a) => a.id === id)!.tax_split?.parts.roth).toBe(3_000_000);
    expect(alloc.by_tax_treatment.reduce((n, s) => n + s.value_cents, 0)).toBe(alloc.total_cents);

    await undo(deps, r.batch_id);
    expect(bucket(await netWorthBreakdown(deps.db, TODAY), "roth")).toBe(bucket(before, "roth"));
  });

  it("applies to quarter-end snapshots too", async () => {
    const deps = await demo();
    const id = await accountId(deps, "Nimbus Labs 401(k)");
    await setTaxSplit(deps, id, { roth_cents: 1, traditional_cents: 1 });
    await deps.db.run("DELETE FROM net_worth_snapshots WHERE date = '2026-09-30'");
    expect(await closeQuarter(deps, TODAY)).toBe("2026-09-30");
    const roth = await deps.db.all<{ cents: number }>("SELECT cents FROM net_worth_snapshots WHERE date = '2026-09-30' AND bucket = 'roth'");
    expect(roth[0]!.cents).toBeGreaterThan(0);
  });

  it("refuses non-investment accounts, negatives, all zero and future dates", async () => {
    const deps = await demo();
    const id = await accountId(deps, "Nimbus Labs 401(k)");
    const checking = (await deps.db.all<{ id: string }>("SELECT id FROM accounts WHERE type = 'depository' LIMIT 1"))[0]!.id;
    await expect(setTaxSplit(deps, checking, { roth_cents: 1 })).rejects.toThrow(/investment/);
    await expect(setTaxSplit(deps, id, { roth_cents: -1, traditional_cents: 5 })).rejects.toThrow(/zero or more/);
    await expect(setTaxSplit(deps, id, { roth_cents: 0 })).rejects.toThrow(/above zero/);
    await expect(setTaxSplit(deps, id, { roth_cents: 1, as_of: "2099-01-01" })).rejects.toThrow(/future/);
  });

  it("is reachable over HTTP and MCP", async () => {
    const deps = await demo();
    const id = await accountId(deps, "Nimbus Labs 401(k)");
    const app = createApp(deps);
    const res = await app.request(`/api/accounts/${id}/tax-split`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roth_cents: 100, traditional_cents: 300 }),
    });
    expect(res.status).toBe(200);
    const mcp = createMcpServer({ deps, read: deps.db });
    const out = (await mcp.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "set_tax_split", arguments: { account_id: id, clear: true } } })) as {
      result: { isError?: boolean };
    };
    expect(out.result.isError).toBeFalsy();
    const row = await deps.db.all<{ tax_split: string | null }>("SELECT tax_split FROM accounts WHERE id = ?", [id]);
    expect(row[0]!.tax_split).toBeNull();
  });
});

describe("the holdings tool", () => {
  it("agrees with the Investments page on tax splits and accounts left out of net worth", async () => {
    const { deps } = await makeDeps(undefined);
    await deps.db.run("INSERT INTO securities (id, ticker, name, type, asset_class) VALUES ('f', 'EXTMX', 'Example Total Market', 'mutual fund', 'us_stock')");
    const add = async (id: string, treatment: string, dollars: number, more: { split?: object; counted?: number; hidden?: number; positions?: boolean } = {}) => {
      await deps.db.run(
        "INSERT INTO accounts (id, owner_id, name, type, feed, tax_treatment, include_in_net_worth, hidden, tax_split, created_at) VALUES (?, 'owner-1', ?, 'investment', 'plaid', ?, ?, ?, ?, '2026-01-01T00:00:00Z')",
        [id, id, treatment, more.counted ?? 1, more.hidden ?? 0, more.split ? JSON.stringify(more.split) : null],
      );
      await deps.db.run("INSERT INTO balances (account_id, as_of, current_cents, source) VALUES (?, ?, ?, 'plaid')", [id, TODAY, dollars * 100]);
      if (more.positions !== false) await deps.db.run("INSERT INTO holdings (account_id, security_id, as_of, quantity, price, value_cents) VALUES (?, 'f', ?, ?, 1, ?)", [id, TODAY, dollars, dollars * 100]);
    };
    await add("Work plan", "traditional", 160_000, { split: { as_of: TODAY, parts: { roth: 3, traditional: 1 } } }); // 120,000 Roth, 40,000 pre-tax
    await add("Roth IRA", "roth", 40_000, { hidden: 1 }); // off the lists, still in net worth
    await add("Old plan", "traditional", 50_000, { positions: false });
    await add("Brokerage", "taxable", 70_000, { counted: 0 });
    const mcp = createMcpServer({ deps, read: deps.db });
    const out = (await mcp.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "holdings", arguments: {} } })) as { result: { content: { text: string }[] } };
    const r = JSON.parse(out.result.content[0]!.text);
    expect(r.total_cents).toBe(25_000_000);
    const slices = (list: { key: string; value_cents: number; share: number }[]) => list.map((s) => [s.key, s.value_cents, s.share]);
    expect(slices(r.by_tax_treatment)).toEqual([["roth", 16_000_000, 0.64], ["traditional", 9_000_000, 0.36]]);
    expect(slices(r.by_asset_class)).toEqual([["us_stock", 20_000_000, 0.8], ["other", 5_000_000, 0.2]]);
    expect(r.positions.map((p: { account_name: string }) => p.account_name)).toEqual(["Roth IRA", "Work plan"]);
  });
});

describe("hidden accounts", () => {
  it("hides from lists without leaving net worth, and undoes", async () => {
    const deps = await demo();
    const id = await accountId(deps, "Nimbus Labs 401(k)");
    const before = await netWorthBreakdown(deps.db, TODAY);
    const r = await updateAccount(deps, id, { hidden: true });
    expect((await listAccounts(deps.db)).find((a) => a.id === id)!.hidden).toBe(1);
    const after = await netWorthBreakdown(deps.db, TODAY);
    expect(after.net_cents).toBe(before.net_cents);
    expect(after.accounts.find((a) => a.id === id)!.hidden).toBe(true);
    await undo(deps, r.batch_id);
    expect((await listAccounts(deps.db)).find((a) => a.id === id)!.hidden).toBe(0);
  });
});

describe("sync history", () => {
  async function withConnection() {
    const { deps } = await makeDeps(undefined);
    await deps.db.run(
      "INSERT INTO connections (id, source, plaid_env, institution_name, status, created_at) VALUES ('c1', 'plaid', 'sandbox', 'Test Bank', 'ok', '2026-11-01T00:00:00Z')",
    );
    let n = 0;
    const run = (startedAt: string, status: string, error: string | null = null) =>
      deps.db.run(
        "INSERT INTO sync_runs (id, started_at, finished_at, trigger, connection_id, status, added, error_code, error_message) VALUES (?, ?, ?, 'schedule', 'c1', ?, 1, ?, ?)",
        [`r${++n}`, startedAt, startedAt, status, error ? "INTERNAL" : null, error],
      );
    return { deps, run };
  }

  it("gives each local day one state", async () => {
    const { deps, run } = await withConnection();
    // Noon UTC keeps these on the same local date in any US time zone.
    await run("2026-11-07T12:00:00Z", "ok");
    await run("2026-11-08T12:00:00Z", "error", "fetch failed");
    await run("2026-11-08T13:00:00Z", "ok");
    await run("2026-11-09T12:00:00Z", "error", "fetch failed");
    await run("2026-11-10T12:00:00Z", "login_required");
    const [row] = await syncHistory(deps.db, TODAY, 5);
    expect(row!.institution_name).toBe("Test Bank");
    expect(row!.days.map((d) => [d.date, d.status])).toEqual([
      ["2026-11-06", "none"],
      ["2026-11-07", "ok"],
      ["2026-11-08", "recovered"],
      ["2026-11-09", "error"],
      ["2026-11-10", "login_required"],
    ]);
    expect(row!.days[3]!.last_error).toBe("fetch failed");
    expect(row!.days[2]).toMatchObject({ runs: 2, failed: 1, added: 2 });
  });

  it("only alerts on a failed sync after a day without a good one", async () => {
    const { deps } = await withConnection();
    await deps.db.run("UPDATE connections SET status = 'error', last_error = 'fetch failed', last_synced_at = '2026-11-09T14:00:00Z' WHERE id = 'c1'");
    expect((await desiredAlerts(deps.db, TODAY)).some((a) => a.kind === "connection")).toBe(false);
    await deps.db.run("UPDATE connections SET last_synced_at = '2026-11-08T14:00:00Z' WHERE id = 'c1'");
    expect((await desiredAlerts(deps.db, TODAY)).some((a) => a.kind === "connection")).toBe(true);
    await deps.db.run("UPDATE connections SET status = 'login_required', last_synced_at = '2026-11-10T14:00:00Z' WHERE id = 'c1'");
    expect((await desiredAlerts(deps.db, TODAY)).some((a) => a.kind === "connection")).toBe(true);
  });
});

describe("net worth history with backdated manual values", () => {
  it("starts the live line at the first bank balance, not a car entered with an older date", async () => {
    const { deps } = await makeDeps(undefined);
    const owner = (await deps.db.all<{ id: string }>("SELECT id FROM owners LIMIT 1"))[0]!.id;
    await deps.db.run(
      "INSERT INTO accounts (id, owner_id, name, type, feed, tax_treatment, include_in_net_worth, created_at) VALUES ('bank', ?, 'Bank', 'depository', 'plaid', 'none', 1, '2026-11-01T00:00:00Z')",
      [owner],
    );
    await deps.db.run("INSERT INTO balances (account_id, as_of, current_cents, source) VALUES ('bank', '2026-11-05', 50000000, 'plaid')");
    await createManualAccount(deps, { name: "Car", type: "property", subtype: "vehicle", balance_cents: 2_000_000, as_of: "2026-08-01" });
    await recordNetWorthSnapshot(deps, { date: "2026-10-01", buckets: { cash: 45_000_000, vehicles: 2_000_000 } });
    const points = await netWorthHistory(deps.db, TODAY, 6);
    expect(points.map((p) => [p.date, p.source])).toEqual([
      ["2026-10-01", "snapshot"],
      [TODAY, "live"],
    ]);
    expect(points[1]!.net_cents).toBe(52_000_000);
  });
});
