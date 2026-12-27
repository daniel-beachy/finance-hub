import { beforeEach, describe, expect, it } from "vitest";
import {
  addDays,
  allocation,
  classifySecurity,
  closeQuarter,
  contributions,
  type CoreDeps,
  createApp,
  createManualAccount,
  createMcpServer,
  deleteEquityGrant,
  equityView,
  evenVests,
  generateDemoData,
  lastQuarterEnd,
  listSnapshots,
  localDate,
  netWorth,
  netWorthBreakdown,
  netWorthHistory,
  recordNetWorthSnapshot,
  refreshSecurityClasses,
  remember,
  saveEquityGrant,
  setManualBalance,
  setSecurityClass,
  shares,
  taxParams,
  undo,
  updateAccount,
} from "../src/index.ts";
import { makeDeps } from "./helpers.ts";

const TODAY = "2026-11-10";
let deps: CoreDeps;

async function demo() {
  ({ deps } = await makeDeps(undefined));
  await generateDemoData(deps.db);
}

const accountId = async (name: string) => (await deps.db.all<{ id: string }>("SELECT id FROM accounts WHERE name = ?", [name]))[0]!.id;
const securityId = async (ticker: string) => (await deps.db.all<{ id: string }>("SELECT id FROM securities WHERE ticker = ?", [ticker]))[0]!.id;

describe("asset classes", () => {
  it("knows common funds, then reads names, then types", () => {
    expect(classifySecurity("FXAIX", "Fidelity 500 Index", "mutual fund")).toBe("us_stock");
    expect(classifySecurity("SPAXX", null, null)).toBe("cash");
    expect(classifySecurity("FTIHX", null, null)).toBe("intl_stock");
    expect(classifySecurity(null, "VANGUARD TOTAL INTL STOCK INDEX", "mutual fund")).toBe("intl_stock");
    expect(classifySecurity(null, "Fidelity Freedom 2055 Fund", "mutual fund")).toBe("other");
    expect(classifySecurity("XBND", "Core Bond Fund", "etf")).toBe("bond");
    expect(classifySecurity("BRK.B", "Berkshire Hathaway Inc", "equity")).toBe("us_stock");
    expect(classifySecurity("ZZZZX", "Mystery Fund", "mutual fund")).toBe("other");
    expect(classifySecurity(null, "Anything", "cash")).toBe("cash");
  });

  it("splits shares that always add to exactly one", () => {
    expect(shares([1, 1, 1])).toEqual([0.334, 0.333, 0.333]);
    expect(shares([0, 0])).toEqual([0, 0]);
    const s = shares([123_457, 98_765, 3, 55_555_555]);
    expect(Math.round(s.reduce((a, b) => a + b, 0) * 1000)).toBe(1000);
  });
});

describe("dates that can't be right", () => {
  it("refuses a day that isn't in the calendar, everywhere a date goes in", async () => {
    const deps = (await makeDeps(undefined)).deps;
    const server = createMcpServer({ read: deps.db, deps });
    const { account_id } = await createManualAccount(deps, { name: "Car", type: "property", balance_cents: 100 });
    const bad = "2026-02-30";
    for (const date of [bad, "2062-13-41", "2026-00-10", "2025-02-29", "20261121", ""]) {
      await expect(setManualBalance(deps, account_id, 100, date)).rejects.toThrow(/date|look like/);
    }
    await expect(createManualAccount(deps, { name: "Boat", type: "property", balance_cents: 100, as_of: bad })).rejects.toThrow(/look like/);
    await expect(recordNetWorthSnapshot(deps, { date: bad, buckets: { cash: 100 } })).rejects.toThrow(/look like/);
    await expect(saveEquityGrant(deps, { kind: "rsu", ticker: "ACME", grant_date: bad, vests: [] })).rejects.toThrow(/grant_date/);
    await expect(saveEquityGrant(deps, { kind: "rsu", ticker: "ACME", grant_date: "2026-01-15", vests: [{ date: bad, shares: 1 }] })).rejects.toThrow(/vest/);
    await expect(remember(deps, { kind: "goal", subject: "x", value: "y", valid_until: bad })).rejects.toThrow(/date/);
    const call = async (name: string, args: Record<string, unknown>) => ((await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })) as any).result;
    for (const [name, args] of [
      ["set_manual_balance", { account_id, balance_cents: 100, as_of: bad }],
      ["query_transactions", { from: bad }],
      ["order_charges", { from: bad }],
    ] as const) {
      const r = await call(name, args);
      expect([name, r.isError, r.content[0].text]).toEqual([name, true, expect.stringMatching(/must be a date/)]);
    }
    // A leap day is a real day.
    await setManualBalance(deps, account_id, 100, "2024-02-29");
  });

  it("refuses a balance dated after today, and takes a vest that's still to come", async () => {
    const deps = (await makeDeps(undefined)).deps;
    const { account_id } = await createManualAccount(deps, { name: "Car", type: "property", balance_cents: 100 });
    const today = localDate(deps.now());
    const tomorrow = addDays(today, 1);
    await expect(setManualBalance(deps, account_id, 200, tomorrow)).rejects.toThrow(/future/);
    await expect(createManualAccount(deps, { name: "Boat", type: "property", balance_cents: 100, as_of: tomorrow })).rejects.toThrow(/future/);
    await expect(recordNetWorthSnapshot(deps, { date: tomorrow, buckets: { cash: 100 } })).rejects.toThrow(/future/);
    await setManualBalance(deps, account_id, 200, today);
    await saveEquityGrant(deps, { kind: "rsu", ticker: "ACME", grant_date: "2026-01-15", vests: [{ date: tomorrow, shares: 1 }] });
  });
});

describe("M7 on the demo household", () => {
  beforeEach(demo);

  it("allocates every invested dollar, matching a hand count from the positions", async () => {
    const a = await allocation(deps.db);
    const balances = await deps.db.all<{ cents: number }>(
      `SELECT b.current_cents AS cents FROM accounts a JOIN balances b ON b.account_id = a.id
       AND b.as_of = (SELECT MAX(as_of) FROM balances WHERE account_id = a.id) WHERE a.type = 'investment'`,
    );
    const invested = balances.reduce((n, b) => n + b.cents, 0);
    expect(a.total_cents).toBe(invested);
    for (const breakdown of [a.by_asset_class, a.by_tax_treatment]) {
      expect(breakdown.reduce((n, s) => n + s.value_cents, 0)).toBe(invested);
      expect(Math.round(breakdown.reduce((n, s) => n + s.share, 0) * 1000)).toBe(1000);
    }
    const byHand = await deps.db.all<{ cls: string; cents: number }>(
      `SELECT s.asset_class AS cls, SUM(h.value_cents) AS cents FROM holdings h JOIN securities s ON s.id = h.security_id GROUP BY s.asset_class`,
    );
    const cls = Object.fromEntries(a.by_asset_class.map((s) => [s.key, s.value_cents]));
    for (const r of byHand) expect(cls[r.cls]).toBe(r.cents);
    // The target-date trust has no ticker and a mixed name: it's "other".
    expect(cls.other).toBeGreaterThan(0);
    expect(a.positions.find((p) => p.security_name?.includes("Target Date"))?.asset_class).toBe("other");
    const roth = (await deps.db.all<{ cents: number }>(
      `SELECT b.current_cents AS cents FROM balances b WHERE b.account_id = ? ORDER BY as_of DESC LIMIT 1`,
      [await accountId("Roth IRA")],
    ))[0]!.cents;
    expect(a.by_tax_treatment.find((s) => s.key === "roth")?.value_cents).toBe(roth);
  });

  it("adds net worth up from the latest balances, leaves unvested RSUs out, and flags stale manual balances", async () => {
    const b = await netWorthBreakdown(deps.db, TODAY);
    const total = await netWorth(deps.db);
    expect(b.net_cents).toBe(total.net_cents);
    expect(b.buckets.reduce((n, l) => n + l.cents, 0)).toBe(b.net_cents);
    expect(b.accounts.reduce((n, l) => n + l.current_cents, 0)).toBe(b.net_cents);
    const equity = await equityView(deps.db, TODAY);
    expect(equity.unvested_cents).toBe(100 * 8430);
    expect(b.buckets.map((l) => l.bucket)).toContain("vehicles");
    expect(b.accounts.find((a) => a.name === "Hatchback loan")).toMatchObject({ stale: true, bucket: "loans" });
    expect(b.accounts.find((a) => a.name === "2021 Hatchback")).toMatchObject({ stale: false, bucket: "vehicles" });
  });

  it("values an RSU grant's vests at the latest price and lists the next year's", async () => {
    const { grants, upcoming } = await equityView(deps.db, TODAY);
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ ticker: "NMBS", vested_shares: 60, unvested_shares: 100 });
    expect(grants[0]!.price).toMatchObject({ price_cents: 8430, source: "holdings" });
    expect(upcoming.map((v) => v.date)).toEqual(["2026-12-15", "2027-03-15", "2027-06-15", "2027-09-15"]);
    expect(upcoming[0]!.est_value_cents).toBe(84_300);
  });

  it("counts contributions per person against the year's limits", async () => {
    const lines = await contributions(deps.db, 2026);
    const p = taxParams(2026);
    const k401 = lines.find((l) => l.kind === "401k")!;
    expect(k401).toMatchObject({ owner_name: "Me", cents: 10 * 190_000, limit_cents: p.retirementPlans.annualAdditions * 100 });
    expect(lines.find((l) => l.kind === "ira")).toMatchObject({ owner_name: "Jordan", cents: 600_000, limit_cents: 750_000, room_cents: 150_000 });
    // A rollover between IRAs isn't new money.
    const iraTotal = (ls: typeof lines) => ls.filter((l) => l.kind === "ira").reduce((n, l) => n + l.cents, 0);
    await deps.db.run(
      `INSERT INTO investment_transactions (id, account_id, external_id, date, type, subtype, quantity, price, amount_cents, fees_cents, description, source)
       VALUES ('rollover-1', ?, 'rollover-1', '2026-04-06', 'cash', 'deposit', 0, 0, 137, 0, 'ROLLOVER CASH VS 000-000000-1 (Cash)', 'plaid')`,
      [await accountId("Roth IRA")],
    );
    expect(iraTotal(await contributions(deps.db, 2026))).toBe(iraTotal(lines));
    expect(lines.find((l) => l.kind === "hsa")).toMatchObject({ cents: 300_000, limit_cents: p.hsa.family * 100 });
    await deps.db.run("UPDATE investment_transactions SET date = '2031' || substr(date, 5) WHERE date LIKE '2026-%'");
    expect((await contributions(deps.db, 2031))[0]).toMatchObject({ limit_cents: null, room_cents: null, note: "No 2031 limits on file." });
  });

  it("draws imported snapshots before live balances begin, then the live line", async () => {
    const history = await netWorthHistory(deps.db, TODAY, 60);
    const past = history.filter((p) => p.source === "snapshot");
    expect(past).toHaveLength(8);
    expect(past[0]!.date).toBe("2022-09-30");
    expect(past[7]!.date).toBe("2024-06-30");
    const firstLive = history.findIndex((p) => p.source === "live");
    expect(firstLive).toBe(8);
    expect(history.slice(firstLive).every((p) => p.source === "live")).toBe(true);
    expect([...history].map((p) => p.date)).toEqual([...history].map((p) => p.date).sort());
    // A short range leaves the old snapshots out.
    expect((await netWorthHistory(deps.db, TODAY, 12)).every((p) => p.source === "live")).toBe(true);
  });

  it("closes the last quarter once, from the balances at its end", async () => {
    expect(lastQuarterEnd("2026-11-10")).toBe("2026-09-30");
    expect(lastQuarterEnd("2026-01-01")).toBe("2025-12-31");
    expect(lastQuarterEnd("2026-03-31")).toBe("2025-12-31");
    const close = (await listSnapshots(deps.db)).find((s) => s.date === "2026-09-30")!;
    expect(close.source).toBe("close");
    const point = (await netWorthHistory(deps.db, TODAY, 12)).find((p) => p.date === "2026-09-30")!;
    expect(close.net_cents).toBe(point.net_cents);
    expect(await closeQuarter(deps, TODAY)).toBeNull();
  });

  it("doesn't close a quarter that ended before live data began", async () => {
    const { deps: fresh } = await makeDeps(undefined);
    await fresh.db.run("INSERT INTO connections (id, source, institution_name, status, created_at) VALUES ('c', 'file', 'Bank', 'ok', 'x')");
    await fresh.db.run("INSERT INTO accounts (id, connection_id, owner_id, name, type, tax_treatment, feed, created_at) VALUES ('a', 'c', 'owner-1', 'Checking', 'depository', 'none', 'file', 'x')");
    await fresh.db.run("INSERT INTO balances (account_id, as_of, current_cents, source) VALUES ('a', '2026-10-15', 1000, 'file')");
    expect(await closeQuarter(fresh, TODAY)).toBeNull();
    await fresh.db.run("INSERT INTO balances (account_id, as_of, current_cents, source) VALUES ('a', '2026-09-01', 900, 'file')");
    expect(await closeQuarter(fresh, TODAY)).toBe("2026-09-30");
    expect((await listSnapshots(fresh.db))[0]).toMatchObject({ net_cents: 900, source: "close" });
  });
});

describe("M7 edits and undo", () => {
  beforeEach(demo);

  it("sets a 401(k) to Roth and back, moving it between buckets", async () => {
    const id = await accountId("Nimbus Labs 401(k)");
    const before = await netWorthBreakdown(deps.db, TODAY);
    const r = await updateAccount(deps, id, { tax_treatment: "roth" });
    const after = await netWorthBreakdown(deps.db, TODAY);
    expect(after.accounts.find((a) => a.id === id)?.bucket).toBe("roth");
    expect(after.net_cents).toBe(before.net_cents);
    const row = (await deps.db.all<{ tax_treatment: string; tax_treatment_set_by: string }>("SELECT tax_treatment, tax_treatment_set_by FROM accounts WHERE id = ?", [id]))[0];
    expect(row).toEqual({ tax_treatment: "roth", tax_treatment_set_by: "user" });
    expect((await undo(deps, r.batch_id)).skipped).toEqual([]);
    expect((await netWorthBreakdown(deps.db, TODAY)).accounts.find((a) => a.id === id)?.bucket).toBe("traditional");
  });

  it("gives an account a new owner, and undo removes the owner it added", async () => {
    const id = await accountId("Rollover IRA");
    const r = await updateAccount(deps, id, { owner_name: "Riley" });
    expect((await contributions(deps.db, 2026)).map((l) => l.owner_name)).toContain("Jordan");
    const owners = async () => (await deps.db.all<{ name: string }>("SELECT name FROM owners ORDER BY name")).map((o) => o.name);
    expect(await owners()).toEqual(["Jordan", "Me", "Riley"]);
    // The same name again reuses the owner.
    await updateAccount(deps, await accountId("Individual Brokerage"), { owner_name: "riley" });
    expect(await owners()).toEqual(["Jordan", "Me", "Riley"]);
    const u = await undo(deps, r.batch_id);
    // The brokerage still points at Riley, so the owner row stays and that step is skipped.
    expect(u.skipped.map((x) => x.reason)).toEqual(["the owner is still in use"]);
    expect(await owners()).toEqual(["Jordan", "Me", "Riley"]);
    expect((await deps.db.all<{ owner_id: string }>("SELECT owner_id FROM accounts WHERE id = ?", [id]))[0]!.owner_id).toBe("owner-1");
  });

  it("adds a manual home and loan, updates them, and undoes", async () => {
    const before = (await netWorth(deps.db)).net_cents;
    const home = await createManualAccount(deps, { name: "House", type: "property", subtype: "home", balance_cents: 50_000_000 });
    const loan = await createManualAccount(deps, { name: "Mortgage", type: "loan", subtype: "mortgage", balance_cents: 38_000_000 });
    expect((await netWorth(deps.db)).net_cents).toBe(before + 12_000_000);
    await setManualBalance(deps, loan.account_id, 37_500_000);
    const b = await netWorthBreakdown(deps.db, TODAY);
    expect(b.accounts.find((a) => a.id === loan.account_id)).toMatchObject({ current_cents: -37_500_000, bucket: "loans" });
    expect(b.accounts.find((a) => a.id === home.account_id)).toMatchObject({ bucket: "property", stale: false });
    await expect(setManualBalance(deps, await accountId("Everyday Checking"), 1)).rejects.toThrow(/only manual accounts/);
    expect((await undo(deps, home.batch_id)).skipped).toEqual([]);
    expect((await deps.db.all("SELECT 1 FROM accounts WHERE id = ?", [home.account_id])).length).toBe(0);
    expect((await netWorth(deps.db)).net_cents).toBe(before - 37_500_000);
  });

  it("keeps a hand-set asset class through reclassifying, and hands it back with null", async () => {
    const id = await securityId("FTIHX");
    const r = await setSecurityClass(deps, id, "bond");
    await refreshSecurityClasses(deps.db);
    expect((await allocation(deps.db)).positions.find((p) => p.security_id === id)).toMatchObject({ asset_class: "bond", asset_class_set_by: "user" });
    await setSecurityClass(deps, id, null);
    expect((await allocation(deps.db)).positions.find((p) => p.security_id === id)).toMatchObject({ asset_class: "intl_stock", asset_class_set_by: null });
    // The first edit was changed since, so undoing it is skipped rather than overwriting.
    expect((await undo(deps, r.batch_id)).skipped).toHaveLength(1);
  });

  it("saves a grant from an even schedule, and deleting it can be undone", async () => {
    expect(evenVests({ start: "2027-01-31", every_months: 1, count: 3, total_shares: 10 })).toEqual([
      { date: "2027-01-31", shares: 3.333 },
      { date: "2027-02-28", shares: 3.333 },
      { date: "2027-03-31", shares: 3.334 },
    ]);
    expect(evenVests({ start: "2027-02-15", every_months: 12, count: 4, total_value_cents: 1_000_001 }).map((v) => v.value_cents)).toEqual([250_000, 250_000, 250_000, 250_001]);
    const g = await saveEquityGrant(deps, { kind: "rsu", ticker: "nmbs", grant_date: "2026-11-01", label: "Refresh", schedule: { start: "2027-02-15", every_months: 3, count: 8, total_shares: 80 } });
    let view = await equityView(deps.db, TODAY);
    expect(view.grants.find((x) => x.id === g.grant_id)).toMatchObject({ ticker: "NMBS", unvested_shares: 80, unvested_cents: 80 * 8430 });
    const del = await deleteEquityGrant(deps, g.grant_id);
    expect((await equityView(deps.db, TODAY)).grants).toHaveLength(1);
    await undo(deps, del.batch_id);
    view = await equityView(deps.db, TODAY);
    expect(view.grants).toHaveLength(2);
    await expect(saveEquityGrant(deps, { kind: "rsu", ticker: "X", grant_date: "2026-01-01", vests: [{ date: "2027-01-01" }] })).rejects.toThrow(/shares or value_cents/);
  });

  it("records a snapshot, replaces it, refuses debts given as positive, and undoes", async () => {
    const r1 = await recordNetWorthSnapshot(deps, { date: "2021-12-31", buckets: { cash: 1_000_000, taxable: 2_000_000, loans: -500_000 }, note: "Sheet" });
    let s = (await listSnapshots(deps.db)).find((x) => x.date === "2021-12-31")!;
    expect(s).toMatchObject({ net_cents: 2_500_000, assets_cents: 3_000_000, liabilities_cents: -500_000, source: "import", note: "Sheet" });
    const r2 = await recordNetWorthSnapshot(deps, { date: "2021-12-31", buckets: { cash: 1_200_000 } });
    s = (await listSnapshots(deps.db)).find((x) => x.date === "2021-12-31")!;
    expect(s.buckets.map((b) => b.bucket)).toEqual(["cash"]);
    await undo(deps, r2.batch_id);
    s = (await listSnapshots(deps.db)).find((x) => x.date === "2021-12-31")!;
    expect(s.net_cents).toBe(2_500_000);
    await undo(deps, r1.batch_id);
    expect((await listSnapshots(deps.db)).find((x) => x.date === "2021-12-31")).toBeUndefined();
    await expect(recordNetWorthSnapshot(deps, { date: "2021-12-31", buckets: { loans: 5 } })).rejects.toThrow(/negative/);
    await expect(recordNetWorthSnapshot(deps, { date: "2030-01-01", buckets: { cash: 5 } })).rejects.toThrow(/future/);
    await expect(recordNetWorthSnapshot(deps, { date: "2021-12-31", buckets: { yachts: 5 } })).rejects.toThrow(/Unknown bucket/);
  });
});

describe("M7 through Claude and the API", () => {
  beforeEach(demo);

  async function tool(name: string, args: Record<string, unknown> = {}): Promise<any> {
    const server = createMcpServer({ read: deps.db, deps });
    const r = (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })) as any;
    if (r.result.isError) throw new Error(r.result.content[0].text);
    return JSON.parse(r.result.content[0].text);
  }

  it("answers investment and net worth questions and makes logged, undoable edits", async () => {
    const inv = await tool("investments");
    expect(inv.allocation.by_asset_class.length).toBeGreaterThan(2);
    expect(inv.contributions.year).toBe(2026);
    const nw = await tool("net_worth");
    expect(nw.unvested_rsu_cents).toBe(843_000);
    expect(nw.snapshots.length).toBe(9);
    const car = nw.accounts.find((a: any) => a.name === "2021 Hatchback");
    const r = await tool("set_manual_balance", { account_id: car.id, balance_cents: 1_750_000 });
    const actors = await deps.db.all<{ actor: string; tool: string }>("SELECT actor, tool FROM changes WHERE batch_id = ?", [r.batch_id]);
    expect(actors).toEqual([{ actor: "claude", tool: "set_manual_balance" }]);
    const added = await tool("add_manual_account", { name: "Kayak", type: "other", balance_cents: 90_000 });
    expect(added.account_id).toBeTruthy();
    const snap = await tool("record_net_worth_snapshot", { date: "2022-06-30", buckets: { cash: 100, taxable: 200 }, note: "test" });
    expect(snap.batch_id).toBeTruthy();
    const grants = await tool("equity_grants");
    expect(grants.grants[0].ticker).toBe("NMBS");
    await expect(tool("set_security_class", { security_id: "nope", asset_class: "bond" })).rejects.toThrow(/No security/);
  });

  it("serves the quarterly-update prompt", async () => {
    const server = createMcpServer({ read: deps.db, deps });
    const r = (await server.handle({ jsonrpc: "2.0", id: 1, method: "prompts/get", params: { name: "quarterly-update" } })) as any;
    expect(r.result.messages[0].content.text).toContain("set_manual_balance");
  });

  it("serves the pages' routes", async () => {
    const app = createApp(deps);
    const json = async (path: string, method = "GET", body?: unknown) => {
      const res = await app.request(path, { method, body: body ? JSON.stringify(body) : undefined, headers: body ? { "content-type": "application/json" } : {} });
      return { status: res.status, body: (await res.json()) as any };
    };
    const inv = await json("/api/investments?year=2026");
    expect(inv.status).toBe(200);
    expect(inv.body.hsa_coverage).toBe("family");
    const nw = await json("/api/net-worth?months=60");
    expect(nw.body.breakdown.net_cents).toBe(nw.body.now.net_cents);
    expect(nw.body.history[0].source).toBe("snapshot");
    const k401 = nw.body.accounts.find((a: any) => a.name === "Nimbus Labs 401(k)");
    expect(k401).toMatchObject({ owner_name: "Me", include_in_net_worth: 1 });
    expect((await json(`/api/accounts/${k401.id}`, "PATCH", { tax_treatment: "roth" })).status).toBe(200);
    expect((await json(`/api/accounts/${k401.id}`, "PATCH", { tax_treatment: "magic" })).status).toBe(400);
    expect((await json(`/api/accounts/${k401.id}`, "PATCH", { name: "Renamed" })).status).toBe(400);
    const manual = await json("/api/accounts/manual", "POST", { name: "Boat", type: "property", subtype: "boat", balance_cents: 1_000_000 });
    expect(manual.status).toBe(200);
    expect((await json(`/api/accounts/${manual.body.account_id}/balance`, "POST", { balance_cents: 900_000 })).status).toBe(200);
    expect((await json("/api/investments/hsa-coverage", "POST", { coverage: "self" })).status).toBe(200);
    expect((await json("/api/investments")).body.hsa_coverage).toBe("self");
    const grant = await json("/api/equity-grants", "POST", { kind: "rsu", ticker: "NMBS", grant_date: "2026-01-01", vests: [{ date: "2027-01-01", shares: 5 }] });
    expect((await json(`/api/equity-grants/${grant.body.grant_id}`, "DELETE")).status).toBe(200);
    expect((await json("/api/net-worth/snapshots", "POST", { date: "2022-03-31", buckets: { cash: 5 } })).status).toBe(200);
    expect((await json("/api/net-worth/snapshots/2022-03-31", "DELETE")).status).toBe(200);
    expect((await json("/api/net-worth/snapshots/1999-03-31", "DELETE")).status).toBe(404);
    const fx = (await json("/api/investments")).body.allocation.positions.find((p: any) => p.ticker === "FTIHX");
    expect((await json(`/api/securities/${fx.security_id}`, "PATCH", { asset_class: "bond" })).status).toBe(200);
  });
});
