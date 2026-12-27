import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  allocation,
  completeLink,
  disconnect,
  dismissAlerts,
  ESPP_ACCOUNTS_SETTING,
  holdingsReport,
  importFile,
  inEsppPurchaseWindow,
  listTransactions,
  markTransfer,
  type PlaidTransaction,
  setSetting,
  settle,
  SlotConfirmationRequired,
  slotsUsed,
  splitTransaction,
  syncAll,
  syncConnection,
  undo,
  updateTransaction,
} from "../src/index.ts";
import { FakePlaidFailure, fakePlaid, makeDeps } from "./helpers.ts";

/** Responses recorded from the Plaid Sandbox, trimmed. */
const recorded = JSON.parse(readFileSync(new URL("./fixtures/plaid-sandbox.json", import.meta.url), "utf8"));
const checking = recorded.accounts.accounts.find((a: any) => a.subtype === "checking").account_id as string;
const template = recorded.transactions_sync.added[0] as PlaidTransaction;

function tx(id: string, overrides: Partial<PlaidTransaction> = {}): PlaidTransaction {
  return {
    ...template,
    transaction_id: id,
    account_id: checking,
    pending: false,
    pending_transaction_id: null,
    amount: 12.34,
    date: "2026-11-05",
    name: `Test ${id}`,
    original_description: null,
    ...overrides,
  };
}

const page = (p: Partial<{ added: any[]; modified: any[]; removed: any[]; next_cursor: string; has_more: boolean }>) => ({
  added: [],
  modified: [],
  removed: [],
  next_cursor: "c1",
  has_more: false,
  request_id: "r",
  ...p,
});

const noInvestments = {
  "/investments/holdings/get": () => {
    throw new FakePlaidFailure("PRODUCTS_NOT_SUPPORTED");
  },
};

/** Handlers for a healthy Item, with the transaction pages supplied by the test. */
function healthy(sync: (body: Record<string, any>, n: number) => unknown) {
  return {
    "/item/public_token/exchange": () => ({ access_token: "access-sandbox-test", item_id: recorded.item.item.item_id }),
    "/item/get": () => recorded.item,
    "/accounts/get": () => recorded.accounts,
    "/transactions/sync": sync,
    ...noInvestments,
  };
}

async function linked(handlers: Record<string, any>) {
  const plaid = fakePlaid(handlers);
  const ctx = await makeDeps(plaid.fetch);
  const { connectionId, sync } = await completeLink(ctx.deps, {
    publicToken: "public-sandbox-test",
    institution: { id: "ins_109508", name: "First Platypus Bank" },
  });
  return { ...ctx, plaid, connectionId, firstSync: sync };
}

const count = async (db: any, where = "1=1") =>
  (await db.all(`SELECT COUNT(*) AS n FROM transactions WHERE ${where}`))[0].n as number;

describe("syncing against recorded Sandbox responses", () => {
  it("loads accounts, transactions, holdings and investment activity", async () => {
    const { deps, firstSync, connectionId } = await linked({
      ...healthy(() => recorded.transactions_sync),
      "/investments/holdings/get": () => recorded.holdings,
      "/investments/transactions/get": () => recorded.investment_transactions,
    });
    expect(firstSync).toMatchObject({ status: "ok", added: recorded.transactions_sync.added.length });

    const accounts = await deps.db.all<any>("SELECT * FROM accounts");
    expect(accounts).toHaveLength(recorded.accounts.accounts.length);
    expect(accounts.every((a) => a.feed === "plaid" && a.connection_id === connectionId)).toBe(true);

    // Plaid: positive is money out. Ours: negative is money out.
    const first = recorded.transactions_sync.added[0];
    const row = (await deps.db.all<any>("SELECT * FROM transactions WHERE external_id = ?", [first.transaction_id]))[0];
    expect(row.amount_cents).toBe(-Math.round(first.amount * 100));
    expect(row.plaid_pfc_detailed).toBe(first.personal_finance_category.detailed);

    // What is owed on a credit card is a negative balance.
    const card = recorded.accounts.accounts.find((a: any) => a.type === "credit");
    const balance = await deps.db.all<any>(
      "SELECT b.current_cents FROM balances b JOIN accounts a ON a.id = b.account_id WHERE a.plaid_account_id = ?",
      [card.account_id],
    );
    expect(balance[0].current_cents).toBe(-Math.round(card.balances.current * 100));

    expect((await deps.db.all<any>("SELECT COUNT(*) AS n FROM holdings"))[0].n).toBe(recorded.holdings.holdings.length);
    const inv = await deps.db.all<any>("SELECT * FROM investment_transactions");
    expect(inv).toHaveLength(recorded.investment_transactions.investment_transactions.length);
    const conn = (await deps.db.all<any>("SELECT * FROM connections"))[0];
    expect(conn).toMatchObject({ status: "ok", transactions_cursor: recorded.transactions_sync.next_cursor, days_requested: 730 });
  });

  describe("investment activity after a gap", () => {
    const ira = recorded.accounts.accounts.find((a: any) => a.subtype === "ira").account_id as string;
    const plan = recorded.accounts.accounts.find((a: any) => a.subtype === "401k").account_id as string;
    /** A connection whose accounts and activity the test can change between syncs, and the start date each fetch asked for. */
    async function investing(options: { accounts?: any[]; activity?: any[] } = {}) {
      const state = { accounts: options.accounts ?? recorded.accounts.accounts, activity: options.activity ?? recorded.investment_transactions.investment_transactions, down: false };
      let clock = "2026-11-10T12:00:00.000Z";
      const t = await linked({
        ...healthy(() => page({})),
        "/accounts/get": () => ({ ...recorded.accounts, accounts: state.accounts }),
        "/investments/holdings/get": () => {
          if (state.down) throw new FakePlaidFailure("PRODUCTS_NOT_SUPPORTED");
          return recorded.holdings;
        },
        "/investments/transactions/get": () => ({ ...recorded.investment_transactions, investment_transactions: state.activity, total_investment_transactions: state.activity.length }),
      });
      t.deps.now = () => new Date(clock);
      const sync = async (on: string) => {
        clock = `${on}T12:00:00.000Z`;
        const before = t.plaid.calls.length;
        expect((await syncConnection(t.deps, t.connectionId)).status).toBe("ok");
        return t.plaid.calls.slice(before).find((c) => c.endpoint === "/investments/transactions/get")?.body.start_date;
      };
      return { ...t, state, sync };
    }
    const days = (from: string, n: number) => new Date(Date.parse(from) + n * 86_400_000).toISOString().slice(0, 10);

    it("starts a month before the last good sync, however long ago that was", async () => {
      const t = await investing();
      await t.sync("2026-11-10");
      expect(await t.sync("2026-11-11")).toBe(days("2026-11-10", -30));
      // 90 days without a sync.
      expect(await t.sync("2027-02-09")).toBe(days("2026-11-11", -30));
      // Never more than Plaid keeps.
      expect(await t.sync("2030-02-09")).toBe(days("2030-02-09", -730));
    });

    it("goes back as far when only the investment part was failing", async () => {
      const t = await investing();
      await t.sync("2026-11-10");
      t.state.down = true;
      await t.sync("2026-12-20");
      t.state.down = false;
      expect(await t.sync("2027-02-09")).toBe(days("2026-11-10", -30));
    });

    it("asks for everything once when the rows on file came from a file, or the account is new", async () => {
      const t = await investing({ accounts: recorded.accounts.accounts.filter((a: any) => a.account_id !== plan), activity: [] });
      const id = (await t.deps.db.all<any>("SELECT id FROM accounts WHERE plaid_account_id = ?", [ira]))[0].id;
      await t.deps.db.run("UPDATE accounts SET investments_synced_at = NULL");
      await t.deps.db.run("INSERT INTO investment_transactions (id, account_id, external_id, date, type, amount_cents, source) VALUES ('f', ?, 'f', '2026-06-01', 'cash', 5000, 'file')", [id]);
      expect(await t.sync("2026-11-20")).toBe(days("2026-11-20", -730));
      // It really has no activity: no need to ask for two years again.
      expect(await t.sync("2026-11-21")).toBe(days("2026-11-20", -30));
      t.state.accounts = recorded.accounts.accounts;
      expect(await t.sync("2026-11-22")).toBe(days("2026-11-22", -730));
      expect(await t.sync("2026-11-23")).toBe(days("2026-11-22", -30));
    });
  });

  describe("positions that were sold", () => {
    const ira = recorded.accounts.accounts.find((a: any) => a.subtype === "ira").account_id as string;
    const plan = recorded.accounts.accounts.find((a: any) => a.subtype === "401k").account_id as string;
    async function holding() {
      const state = { holdings: recorded.holdings.holdings as any[], accounts: recorded.holdings.accounts as any[] };
      let clock = "2026-11-10T12:00:00.000Z";
      const t = await linked({
        ...healthy(() => page({})),
        "/investments/holdings/get": () => ({ ...recorded.holdings, ...state }),
        "/investments/transactions/get": () => recorded.investment_transactions,
      });
      t.deps.now = () => new Date(clock);
      const sync = async (on: string) => {
        clock = `${on}T12:00:00.000Z`;
        expect((await syncConnection(t.deps, t.connectionId)).status).toBe("ok");
      };
      await sync("2026-11-10");
      const id = async (plaidId: string) => (await t.deps.db.all<any>("SELECT id FROM accounts WHERE plaid_account_id = ?", [plaidId]))[0].id as string;
      const [iraId, planId] = [await id(ira), await id(plan)];
      const held = async (account: string) => {
        const shown = (await allocation(t.deps.db)).positions.filter((p) => p.account_id === account).length;
        expect((await holdingsReport(t.deps.db)).positions.filter((p) => p.account_id === account)).toHaveLength(shown);
        return shown;
      };
      return { ...t, state, sync, held, iraId, planId };
    }

    it("drops one sold between two syncs on the same day", async () => {
      const t = await holding();
      expect(await t.held(t.iraId)).toBe(2);
      const sold = t.state.holdings.find((h) => h.account_id === ira);
      t.state.holdings = t.state.holdings.filter((h) => h !== sold);
      await t.sync("2026-11-10");
      expect([await t.held(t.iraId), await t.held(t.planId)]).toEqual([1, 3]);
    });

    it("shows none once an account is empty, keeps the history, and shows new ones again", async () => {
      const t = await holding();
      const all = t.state.holdings;
      t.state.holdings = all.filter((h) => h.account_id !== plan);
      await t.sync("2026-11-12");
      expect([await t.held(t.iraId), await t.held(t.planId)]).toEqual([2, 0]);
      const account = (await allocation(t.deps.db)).accounts.find((a) => a.id === t.planId)!;
      expect(account).toMatchObject({ positions_cents: null, positions_as_of: null });
      expect((await t.deps.db.all<any>("SELECT COUNT(*) AS n FROM holdings WHERE account_id = ?", [t.planId]))[0].n).toBe(3);
      t.state.holdings = all;
      await t.sync("2026-11-12");
      expect(await t.held(t.planId)).toBe(3);
    });

    it("keeps the positions of an account the answer leaves out", async () => {
      const t = await holding();
      t.state.holdings = t.state.holdings.filter((h) => h.account_id !== plan);
      t.state.accounts = t.state.accounts.filter((a) => a.account_id !== plan);
      await t.sync("2026-11-12");
      expect(await t.held(t.planId)).toBe(3);
    });
  });

  it("adds nothing on a second run", async () => {
    const { deps, connectionId, plaid } = await linked(
      healthy((body) => (body.cursor ? page({ next_cursor: body.cursor }) : recorded.transactions_sync)),
    );
    const before = await count(deps.db);
    const again = await syncConnection(deps, connectionId);
    expect(again).toMatchObject({ status: "ok", added: 0, modified: 0, removed: 0 });
    expect(await count(deps.db)).toBe(before);
    const cursors = plaid.calls.filter((c) => c.endpoint === "/transactions/sync").map((c) => c.body.cursor);
    expect(cursors).toEqual([undefined, recorded.transactions_sync.next_cursor]);
  });

  it("archives every response before it reaches the database", async () => {
    const plaid = fakePlaid(healthy(() => page({ added: [tx("a1")] })));
    const ctx = await makeDeps(plaid.fetch);
    const seenAtArchiveTime: number[] = [];
    const inner = ctx.deps.archive;
    ctx.deps.archive = {
      write: async (entry) => {
        if (entry.endpoint === "/transactions/sync") seenAtArchiveTime.push(await count(ctx.deps.db));
        await inner.write(entry);
      },
    };
    await completeLink(ctx.deps, { publicToken: "p", institution: { name: "Bank" } });
    expect(seenAtArchiveTime).toEqual([0]);
    expect(await count(ctx.deps.db)).toBe(1);
    expect(ctx.archive.entries.map((e) => e.endpoint)).toEqual([
      "/item/get",
      "/accounts/get",
      "/transactions/sync",
      "/investments/holdings/get",
    ]);
    // Plaid's error answers are archived too, so a replay fails where the live sync did.
    expect(ctx.archive.entries[3]).toMatchObject({ response: null, error: { error_code: "PRODUCTS_NOT_SUPPORTED" } });
    // Request metadata is kept for replay, but never the keys or the token.
    const text = JSON.stringify(ctx.archive.entries);
    expect(text).not.toContain("access-sandbox-test");
    expect(text).not.toContain("test-sandbox-secret");
  });

  it("stores the access token before writing the connection row", async () => {
    const plaid = fakePlaid(healthy(() => page({})));
    const ctx = await makeDeps(plaid.fetch);
    const order: string[] = [];
    const set = ctx.deps.secrets.set;
    ctx.deps.secrets.set = async (name, value) => {
      order.push(`secret:${(await ctx.deps.db.all<any>("SELECT COUNT(*) AS n FROM connections"))[0].n}`);
      await set(name, value);
    };
    const { connectionId } = await completeLink(ctx.deps, { publicToken: "p", institution: { name: "Bank" } });
    expect(order).toEqual(["secret:0"]);
    expect(await ctx.secrets.get(`plaid-token-${connectionId}`)).toBe("access-sandbox-test");
    expect(JSON.stringify(await ctx.deps.db.all("SELECT * FROM connections"))).not.toContain("access-sandbox-test");
  });

  it("carries manual work from a pending transaction to its posted version", async () => {
    const { deps, connectionId } = await linked(
      healthy((_body, n) =>
        n === 0
          ? page({ added: [tx("pend-1", { pending: true, amount: 20 })], next_cursor: "c1" })
          : page({
              added: [tx("post-1", { pending_transaction_id: "pend-1", amount: 23.5 })],
              removed: [{ transaction_id: "pend-1" }],
              next_cursor: "c2",
            }),
      ),
    );
    const pending = (await deps.db.all<any>("SELECT id FROM transactions WHERE external_id = 'pend-1'"))[0];
    await deps.db.run(
      "UPDATE transactions SET category_id = 'food.coffee', category_source = 'manual', note = 'team coffee', reviewed_at = 'x', flag = 'suspicious' WHERE id = ?",
      [pending.id],
    );
    await deps.db.run("INSERT INTO tags (id, name) VALUES ('tag1', 'work')");
    await deps.db.run("INSERT INTO transaction_tags (transaction_id, tag_id) VALUES (?, 'tag1')", [pending.id]);

    const result = await syncConnection(deps, connectionId);
    expect(result).toMatchObject({ status: "ok", added: 1 });

    const posted = (await deps.db.all<any>("SELECT * FROM transactions WHERE external_id = 'post-1'"))[0];
    expect(posted).toMatchObject({
      category_id: "food.coffee",
      category_source: "manual",
      note: "team coffee",
      flag: "suspicious",
      amount_cents: -2350,
      pending: 0,
      removed_at: null,
    });
    expect(await deps.db.all("SELECT transaction_id FROM transaction_tags")).toEqual([{ transaction_id: posted.id }]);
    expect(await count(deps.db, "removed_at IS NULL")).toBe(1);
    expect(await count(deps.db, "external_id = 'pend-1' AND removed_at IS NOT NULL")).toBe(1);
  });

  it("keeps a pending charge's message to Claude and its hand-made pair when it posts, at another amount too", async () => {
    const savings = recorded.accounts.accounts.find((a: any) => a.subtype === "savings").account_id as string;
    const { deps, connectionId } = await linked(
      healthy((_body, n) =>
        n === 0
          ? page({ added: [tx("out", { pending: true, amount: 20 }), tx("in", { account_id: savings, amount: -20 })], next_cursor: "c1" })
          : page({ added: [tx("out-posted", { pending_transaction_id: "out", amount: 21 })], removed: [{ transaction_id: "out" }], next_cursor: "c2" }),
      ),
    );
    const row = async (id: string) => (await deps.db.all<any>("SELECT * FROM transactions WHERE external_id = ?", [id]))[0];
    const [out, into] = [await row("out"), await row("in")];
    await markTransfer(deps, [out.id, into.id]);
    await updateTransaction(deps, out.id, { note: "What was this?", claude_note: "Looking into it", for_claude: true });
    const asked = (await row("out")).for_claude_at;
    expect(asked).not.toBeNull();
    await syncConnection(deps, connectionId);
    await settle(deps);

    const posted = await row("out-posted");
    expect(posted).toMatchObject({ note: "What was this?", claude_note: "Looking into it", for_claude_at: asked, amount_cents: -2100 });
    expect(posted.transfer_group_id).not.toBeNull();
    expect((await row("in")).transfer_group_id).toBe(posted.transfer_group_id);
    expect((await row("out")).transfer_group_id).toBeNull();
    expect(await count(deps.db, "transfer_group_id IS NOT NULL")).toBe(2);
    expect(await count(deps.db, "transfer_group_id IS NOT NULL AND removed_at IS NULL")).toBe(2);
  });

  it("links a pay stub to its deposit when the deposit comes later, and only once it has posted", async () => {
    const { deps, connectionId } = await linked(
      healthy((_body, n) =>
        page(
          n === 0
            ? { added: [tx("other")], next_cursor: "c1" }
            : n === 1
              ? { added: [tx("pay-pending", { pending: true, amount: -1500, date: "2026-11-05" })], next_cursor: "c2" }
              : { added: [tx("pay", { amount: -1500, date: "2026-11-06", pending_transaction_id: "pay-pending" })], removed: [{ transaction_id: "pay-pending" }], next_cursor: "c3" },
        ),
      ),
    );
    await deps.db.run("INSERT INTO documents (id, sha256, kind, title, original_name, stored_path, bytes, status, imported_at) VALUES ('d', 'x', 'paystub', 'Stub', 's.pdf', 's.pdf', 1, 'parsed', '2026-11-05')");
    await deps.db.run(
      `INSERT INTO paychecks (id, document_id, stub_key, person, employer, pay_date, gross_cents, net_cents, created_at) VALUES ('p', 'd', 'k', 'owner-1', 'Acme', '2026-11-05', 200000, 150000, '2026-11-05')`,
    );
    const link = async () => (await deps.db.all<any>("SELECT t.external_id AS id FROM paychecks p LEFT JOIN transactions t ON t.id = p.transaction_id"))[0].id;
    await syncAll(deps);
    expect(await count(deps.db, "external_id = 'pay-pending'")).toBe(1);
    expect(await link()).toBeNull();
    // A link made to the pending row by an earlier version moves to the posted one.
    await deps.db.run("UPDATE paychecks SET transaction_id = (SELECT id FROM transactions WHERE external_id = 'pay-pending')");
    await syncConnection(deps, connectionId);
    expect(await link()).toBe("pay");
    // One left on a removed row is found again.
    await deps.db.run("UPDATE paychecks SET transaction_id = (SELECT id FROM transactions WHERE external_id = 'pay-pending')");
    await settle(deps);
    expect(await link()).toBe("pay");
    // And a stub that was never linked gets its deposit.
    await deps.db.run("UPDATE paychecks SET transaction_id = NULL");
    await settle(deps);
    expect(await link()).toBe("pay");
  });

  it("moves a benefit use to the posted charge", async () => {
    const { deps, connectionId } = await linked(
      healthy((_body, n) =>
        n === 0
          ? page({ added: [tx("glasses", { pending: true, amount: 150 })], next_cursor: "c1" })
          : page({ added: [tx("glasses-posted", { pending_transaction_id: "glasses", amount: 150 })], removed: [{ transaction_id: "glasses" }], next_cursor: "c2" }),
      ),
    );
    await deps.db.run("INSERT INTO benefits (id, key, person, plan, name, kind, period, source, created_at, updated_at) VALUES ('b', 'b', 'p', 'P', 'B', 'allowance', 'calendar_year', 'user', 'x', 'x')");
    await deps.db.run("INSERT INTO benefit_uses (id, benefit_id, used_on, transaction_id, source, created_at) VALUES ('u', 'b', '2026-11-05', (SELECT id FROM transactions WHERE external_id = 'glasses'), 'user', 'x')");
    await syncConnection(deps, connectionId);
    expect((await deps.db.all<any>("SELECT t.external_id AS id FROM benefit_uses u JOIN transactions t ON t.id = u.transaction_id"))[0].id).toBe("glasses-posted");
  });

  it("undoes a change made while a charge was pending on the row that posted", async () => {
    const { deps, connectionId } = await linked(
      healthy((_body, n) =>
        n === 0
          ? page({ added: [tx("pend-1", { pending: true, amount: 20 })], next_cursor: "c1" })
          : page({ added: [tx("post-1", { pending_transaction_id: "pend-1", amount: 23.5 })], removed: [{ transaction_id: "pend-1" }], next_cursor: "c2" }),
      ),
    );
    const row = async (id: string) => (await deps.db.all<any>("SELECT * FROM transactions WHERE external_id = ?", [id]))[0];
    const pending = await row("pend-1");
    const edit = await updateTransaction(deps, pending.id, { category_id: "food.coffee", tags: ["work"] }, "user", { remember: false });
    const note = await updateTransaction(deps, pending.id, { note: "team coffee" });
    await syncConnection(deps, connectionId);
    expect(await row("post-1")).toMatchObject({ category_id: "food.coffee", note: "team coffee" });

    expect((await undo(deps, note.batch_id!)).skipped).toEqual([]);
    expect(await row("post-1")).toMatchObject({ category_id: "food.coffee", category_source: "manual", note: null });
    expect((await undo(deps, edit.batch_id!)).skipped).toEqual([]);
    const posted = await row("post-1");
    expect(posted.category_source).not.toBe("manual");
    expect(posted.category_id).toBe(pending.category_id);
    expect(await deps.db.all("SELECT * FROM transaction_tags")).toEqual([]);
    expect((await row("pend-1")).removed_at).not.toBeNull();
    expect(await count(deps.db, "removed_at IS NULL")).toBe(1);
  });

  it("applies modified and removed, and never overwrites a manual category", async () => {
    const { deps, connectionId } = await linked(
      healthy((_body, n) =>
        n === 0
          ? page({ added: [tx("m1", { amount: 10 }), tx("m2"), tx("m3")] })
          : page({ modified: [tx("m1", { amount: 11, name: "Renamed" })], removed: [{ transaction_id: "m2" }], next_cursor: "c2" }),
      ),
    );
    await deps.db.run("UPDATE transactions SET category_id = 'food.groceries', category_source = 'manual' WHERE external_id = 'm1'");
    const result = await syncConnection(deps, connectionId);
    expect(result).toMatchObject({ added: 0, modified: 1, removed: 1 });
    const m1 = (await deps.db.all<any>("SELECT * FROM transactions WHERE external_id = 'm1'"))[0];
    expect(m1).toMatchObject({ amount_cents: -1100, description_raw: "Renamed", category_id: "food.groceries", category_source: "manual" });
    expect(await count(deps.db, "external_id = 'm2' AND removed_at IS NOT NULL")).toBe(1);
    expect(await count(deps.db, "removed_at IS NULL")).toBe(2);
  });

  it("restarts from the original cursor when data changes mid-pagination", async () => {
    let attempt = 0;
    const { deps, plaid, firstSync } = await linked(
      healthy((body) => {
        if (!body.cursor) {
          attempt++;
          return page({ added: [tx(`p1-try${attempt}`)], next_cursor: `mid-${attempt}`, has_more: true });
        }
        if (body.cursor === "mid-1") throw new FakePlaidFailure("TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION");
        return page({ added: [tx("p2")], next_cursor: "final" });
      }),
    );
    expect(firstSync).toMatchObject({ status: "ok", added: 2 });
    const cursors = plaid.calls.filter((c) => c.endpoint === "/transactions/sync").map((c) => c.body.cursor);
    expect(cursors).toEqual([undefined, "mid-1", undefined, "mid-2"]);
    // Pages from the abandoned attempt are discarded.
    const ids = (await deps.db.all<any>("SELECT external_id FROM transactions ORDER BY external_id")).map((r) => r.external_id);
    expect(ids).toEqual(["p1-try2", "p2"]);
    expect((await deps.db.all<any>("SELECT transactions_cursor FROM connections"))[0].transactions_cursor).toBe("final");
  });

  it("keeps the old cursor and writes nothing when a later page fails", async () => {
    let fail = false;
    const { deps, connectionId } = await linked(
      healthy((body) => {
        if (!fail) return page({ added: [tx("ok-1")], next_cursor: "c1" });
        if (body.cursor === "c1") return page({ added: [tx("lost-1")], next_cursor: "c2", has_more: true });
        throw new FakePlaidFailure("INTERNAL_SERVER_ERROR", 500);
      }),
    );
    fail = true;
    const result = await syncConnection(deps, connectionId);
    expect(result).toMatchObject({ status: "error", errorCode: "INTERNAL_SERVER_ERROR", added: 0 });
    expect(await count(deps.db)).toBe(1);
    const conn = (await deps.db.all<any>("SELECT * FROM connections"))[0];
    expect(conn).toMatchObject({ transactions_cursor: "c1", status: "error" });
    const runs = await deps.db.all<any>("SELECT status, error_code FROM sync_runs ORDER BY started_at");
    expect(runs).toEqual([
      { status: "ok", error_code: null },
      { status: "error", error_code: "INTERNAL_SERVER_ERROR" },
    ]);
  });

  it("marks a connection login_required, alerts once, and recovers with the same connection", async () => {
    let broken = false;
    const { deps, connectionId } = await linked({
      ...healthy(() => page({})),
      "/item/get": () =>
        broken
          ? { item: { ...recorded.item.item, error: { error_code: "ITEM_LOGIN_REQUIRED", error_message: "login" } } }
          : recorded.item,
    });
    broken = true;
    expect((await syncConnection(deps, connectionId)).status).toBe("login_required");
    expect((await syncConnection(deps, connectionId)).status).toBe("login_required");
    expect((await deps.db.all<any>("SELECT status FROM connections"))[0].status).toBe("login_required");
    const open = () => deps.db.all<any>("SELECT * FROM alerts WHERE kind = 'connection' AND dismissed_at IS NULL");
    expect(await open()).toHaveLength(1);

    broken = false; // the user re-authenticated in update mode: same Item, same token
    expect((await syncConnection(deps, connectionId)).status).toBe("ok");
    expect(await deps.db.all("SELECT id, status FROM connections")).toEqual([{ id: connectionId, status: "ok" }]);
    expect(await open()).toHaveLength(0);
  });

  it("raises one alert per outage, and dismissing it lasts until a new outage", async () => {
    let problem: "login" | "error" | null = null;
    let clock = "2026-11-10T12:00:00.000Z";
    const { deps, connectionId } = await linked({
      ...healthy(() => page({})),
      "/item/get": () => {
        if (problem === "error") throw new FakePlaidFailure("INTERNAL_SERVER_ERROR", 500);
        return problem === "login" ? { item: { ...recorded.item.item, error: { error_code: "ITEM_LOGIN_REQUIRED", error_message: "login" } } } : recorded.item;
      },
    });
    deps.now = () => new Date(clock);
    const sync = async (on: string) => {
      clock = `${on}T12:00:00.000Z`;
      await syncConnection(deps, connectionId);
      await settle(deps);
      return deps.db.all<any>("SELECT id, message FROM alerts WHERE kind = 'connection' AND dismissed_at IS NULL");
    };
    for (const [kind, month] of [["login", "2026-12"], ["error", "2027-02"]] as const) {
      problem = null;
      expect(await sync(`${month}-01`)).toEqual([]);
      problem = kind;
      await sync(`${month}-04`);
      const open = await sync(`${month}-05`);
      expect(open).toHaveLength(1);
      await dismissAlerts(deps, [open[0].id]);
      expect(await sync(`${month}-06`)).toEqual([]);
      expect(await sync(`${month}-09`)).toEqual([]);
      // A good sync, then the same trouble again.
      problem = null;
      expect(await sync(`${month}-10`)).toEqual([]);
      problem = kind;
      await sync(`${month}-13`);
      expect(await sync(`${month}-14`)).toHaveLength(1);
    }
  });

  it("raises the sign-in alert as soon as a sync fails", async () => {
    let broken = false;
    const { deps, connectionId } = await linked({
      ...healthy(() => page({})),
      "/item/get": () => (broken ? { item: { ...recorded.item.item, error: { error_code: "ITEM_LOGIN_REQUIRED", error_message: "login" } } } : recorded.item),
    });
    broken = true;
    await syncConnection(deps, connectionId);
    const open = await deps.db.all<any>("SELECT key, message FROM alerts WHERE kind = 'connection' AND dismissed_at IS NULL");
    expect(open).toHaveLength(1);
    expect(open[0].key).toMatch(/^connection:/);
  });

  it("keeps syncing other connections when one fails", async () => {
    const plaid = fakePlaid({
      ...healthy(() => page({})),
      "/item/public_token/exchange": (_b: any, n: number) => ({ access_token: `access-${n}`, item_id: `item-${n}` }),
      "/item/get": (body: any) => {
        if (body.access_token === "access-0") throw new FakePlaidFailure("INTERNAL_SERVER_ERROR", 500);
        return recorded.item;
      },
      "/accounts/get": (body: any) =>
        body.access_token === "access-1" ? recorded.accounts : { accounts: [], item: recorded.item.item },
    });
    const { deps } = await makeDeps(plaid.fetch);
    await completeLink(deps, { publicToken: "a", institution: { name: "A" } });
    await completeLink(deps, { publicToken: "b", institution: { name: "B" } });
    const results = await syncAll(deps);
    expect(results.map((r) => r.status)).toEqual(["error", "ok"]);
  });
});

describe("protecting Plaid's lifetime connection limit", () => {
  it("requires confirmation in production and counts every slot, even disconnected ones", async () => {
    const plaid = fakePlaid({
      ...healthy(() => page({})),
      "/item/public_token/exchange": (_b: any, n: number) => ({ access_token: `access-${n}`, item_id: `item-${n}` }),
    });
    const { deps } = await makeDeps(plaid.fetch);
    await completeLink(deps, { publicToken: "sandbox", institution: { name: "Sandbox Bank" } });
    expect(await slotsUsed(deps)).toBe(0);

    await setSetting(deps.db, "plaid_env", "production");
    await expect(completeLink(deps, { publicToken: "p", institution: { name: "Real Bank" } })).rejects.toBeInstanceOf(
      SlotConfirmationRequired,
    );
    expect(plaid.endpoints().filter((e) => e === "/item/public_token/exchange")).toHaveLength(1);

    const { connectionId } = await completeLink(deps, { publicToken: "p", institution: { name: "Real Bank" }, confirmSlot: true });
    expect(await slotsUsed(deps)).toBe(1);
    await disconnect(deps, connectionId);
    expect(await slotsUsed(deps)).toBe(1);
    expect((await syncConnection(deps, connectionId)).status).toBe("skipped");
    expect(plaid.endpoints()).not.toContain("/item/remove");
  });

  it("uses each environment's own secret", async () => {
    const plaid = fakePlaid(healthy(() => page({})));
    const { deps } = await makeDeps(plaid.fetch);
    await completeLink(deps, { publicToken: "s", institution: { name: "S" } });
    expect(new Set(plaid.calls.map((c) => c.body.secret))).toEqual(new Set(["test-sandbox-secret"]));
  });
});

describe("an ESPP account that blinks to $0", () => {
  const esppAccount = (current: number) => ({
    account_id: "espp-1",
    name: "ESPP",
    official_name: null,
    mask: "0001",
    type: "investment",
    subtype: "stock plan",
    balances: { available: null, current, limit: null, iso_currency_code: "USD", unofficial_currency_code: null },
  });

  async function setup(listed: boolean) {
    let espp = 2580;
    const ctx = await linked({
      ...healthy((body) => (body.cursor ? page({ next_cursor: body.cursor }) : recorded.transactions_sync)),
      "/accounts/get": () => ({ ...recorded.accounts, accounts: [...recorded.accounts.accounts, esppAccount(espp)] }),
    });
    const { deps } = ctx;
    const id = (await deps.db.all<{ id: string }>("SELECT id FROM accounts WHERE plaid_account_id = 'espp-1'"))[0]!.id;
    if (listed) await setSetting(deps.db, ESPP_ACCOUNTS_SETTING, [id]);
    const latest = async () =>
      (await deps.db.all<{ current_cents: number }>("SELECT current_cents FROM balances WHERE account_id = ? ORDER BY as_of DESC LIMIT 1", [id]))[0]!.current_cents;
    const syncOn = async (date: string, balance: number) => {
      espp = balance;
      deps.now = () => new Date(`${date}T12:00:00`);
      await syncConnection(deps, ctx.connectionId);
    };
    return { latest, syncOn };
  }

  it("skips a mid-quarter $0 for a listed ESPP and believes the $0 at the purchase", async () => {
    const { latest, syncOn } = await setup(true);
    await syncOn("2026-11-17", 2580);
    await syncOn("2026-11-18", 0);
    expect(await latest()).toBe(258_000);
    await syncOn("2026-11-27", 3440);
    expect(await latest()).toBe(344_000);
    await syncOn("2026-12-31", 0);
    expect(await latest()).toBe(0);
  });

  it("stores $0 as reported for any account not listed", async () => {
    const { latest, syncOn } = await setup(false);
    await syncOn("2026-11-17", 2580);
    await syncOn("2026-11-18", 0);
    expect(await latest()).toBe(0);
  });

  it("knows the purchase window", () => {
    expect(["2026-12-25", "2026-12-31", "2027-01-02", "2027-01-15", "2026-03-31", "2026-07-10"].every(inEsppPurchaseWindow)).toBe(true);
    expect(["2026-11-18", "2026-12-24", "2027-01-16", "2027-02-28"].some(inEsppPurchaseWindow)).toBe(false);
  });
});

describe("bank history that arrives after a file import", () => {
  const investmentAccount = recorded.investment_transactions.investment_transactions[0].account_id as string;

  /** One bank file for an account, by its last four digits. */
  const ofx = (mask: string, rows: [date: string, amount: string, name: string][]) => ({
    name: `bank-${rows.length}-${rows[0]![0]}.qfx`,
    bytes: new TextEncoder().encode(
      `OFXHEADER:100\nDATA:OFXSGML\n\n<OFX><SIGNONMSGSRSV1><SONRS><FI><ORG>Harbor Bank<FID>1</FI></SONRS></SIGNONMSGSRSV1>
<BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD<BANKACCTFROM><BANKID>0<ACCTID>99999${mask}<ACCTTYPE>CHECKING</BANKACCTFROM>
<BANKTRANLIST>${rows
        .map(([date, amount, name], i) => `<STMTTRN><TRNTYPE>OTHER<DTPOSTED>${date.replaceAll("-", "")}<TRNAMT>${amount}<FITID>F${i}<NAME>${name}</STMTTRN>`)
        .join("\n")}</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`,
    ),
  });
  const maskOf = (id: string) => recorded.accounts.accounts.find((a: any) => a.account_id === id).mask as string;

  /** First sync reaches back to Oct 20, a file fills in October 1 to 19, then `later` arrives. */
  async function overlapping(rows: [string, string, string][], later: PlaidTransaction[]) {
    const ctx = await linked(
      healthy((body) => (body.cursor ? page({ added: later, next_cursor: "c2" }) : page({ added: [tx("recent", { date: "2026-10-20", amount: 9 })] }))),
    );
    const out = await importFile(ctx.deps, ofx(maskOf(checking), rows));
    expect(out).toMatchObject({ status: "imported", rows_added: rows.length });
    const accountId = (await ctx.deps.db.all<any>("SELECT id FROM accounts WHERE plaid_account_id = ?", [checking]))[0].id as string;
    const fileRow = async (cents: number) =>
      (await ctx.deps.db.all<any>("SELECT * FROM transactions WHERE source = 'file' AND amount_cents = ? ORDER BY posted_date", [cents]))[0];
    const bankRow = async (id: string) => (await ctx.deps.db.all<any>("SELECT * FROM transactions WHERE external_id = ?", [id]))[0];
    const total = async () =>
      (
        await ctx.deps.db.all<any>(
          "SELECT COALESCE(SUM(amount_cents), 0) AS n FROM transactions WHERE account_id = ? AND removed_at IS NULL AND is_split_parent = 0 AND excluded = 0",
          [accountId],
        )
      )[0].n as number;
    const boundary = async () => (await ctx.deps.db.all<any>("SELECT file_backfill_before AS b FROM accounts WHERE id = ?", [accountId]))[0].b;
    return { ...ctx, accountId, fileRow, bankRow, total, boundary };
  }

  it("counts a deposit once when the bank sends it after the file did", async () => {
    const t = await overlapping([["2026-10-15", "2500.00", "EXAMPLE PAYROLL"]], [tx("pay", { date: "2026-10-15", amount: -2500 })]);
    expect(await t.boundary()).toBe("2026-10-20");
    expect(await t.total()).toBe(250_000 - 900);
    await syncConnection(t.deps, t.connectionId);
    expect(await t.total()).toBe(250_000 - 900);
    expect(await t.boundary()).toBe("2026-10-15");
    expect((await t.fileRow(250_000)).removed_at).not.toBeNull();
  });

  it("keeps file rows from before the bank's new first date, and never moves the date later", async () => {
    const t = await overlapping(
      [["2026-10-03", "-40.00", "OLD SHOP"], ["2026-10-15", "-25.00", "CORNER CAFE"]],
      [tx("cafe", { date: "2026-10-15", amount: 25 })],
    );
    await syncConnection(t.deps, t.connectionId);
    expect((await t.fileRow(-4000)).removed_at).toBeNull();
    expect(await t.total()).toBe(-4000 - 2500 - 900);
    await t.deps.db.run("UPDATE transactions SET removed_at = 'x' WHERE external_id = 'cafe'");
    await syncConnection(t.deps, t.connectionId);
    expect(await t.boundary()).toBe("2026-10-15");
  });

  it("moves everything a person did to the bank's row", async () => {
    const t = await overlapping([["2026-10-15", "-25.00", "CORNER CAFE"]], [tx("first", { date: "2026-10-10", amount: 1 }), tx("cafe", { date: "2026-10-16", amount: 25 })]);
    const file = await t.fileRow(-2500);
    await updateTransaction(t.deps, file.id, { category_id: "food.restaurants", note: "Lunch with Sam", tags: ["team"], flag: "suspicious", reviewed: true });
    await updateTransaction(t.deps, file.id, { claude_note: "Was this work?" }, "claude");
    const before = await t.fileRow(-2500);
    await syncConnection(t.deps, t.connectionId);
    const bank = await t.bankRow("cafe");
    expect(bank).toMatchObject({
      category_id: "food.restaurants",
      category_source: "manual",
      note: "Lunch with Sam",
      claude_note: "Was this work?",
      flag: "suspicious",
      reviewed_at: before.reviewed_at,
      removed_at: null,
    });
    expect(bank.reviewed_at).not.toBeNull();
    expect((await t.deps.db.all<any>("SELECT transaction_id AS id FROM transaction_tags"))).toEqual([{ id: bank.id }]);
    expect(await t.total()).toBe(-2500 - 900 - 100);
  });

  it("moves a split, and undoing the split afterwards says why it can't", async () => {
    const t = await overlapping([["2026-10-15", "-25.00", "CORNER CAFE"]], [tx("first", { date: "2026-10-10", amount: 1 }), tx("cafe", { date: "2026-10-16", amount: 25 })]);
    const split = await splitTransaction(t.deps, (await t.fileRow(-2500)).id, [
      { amount_cents: -2000, category_id: "food.restaurants" },
      { amount_cents: -500, category_id: "food.groceries" },
    ]);
    await syncConnection(t.deps, t.connectionId);
    const bank = await t.bankRow("cafe");
    expect(bank.is_split_parent).toBe(1);
    const parts = await t.deps.db.all<any>("SELECT amount_cents, posted_date, removed_at FROM transactions WHERE parent_id = ? ORDER BY amount_cents", [bank.id]);
    expect(parts).toEqual([
      { amount_cents: -2000, posted_date: "2026-10-16", removed_at: null },
      { amount_cents: -500, posted_date: "2026-10-16", removed_at: null },
    ]);
    expect(await t.total()).toBe(-2500 - 900 - 100);
    const undone = await undo(t.deps, split.batch_id);
    expect(undone.undone).toEqual([]);
    expect(undone.skipped[0]!.reason).toMatch(/bank/);
    expect(await t.total()).toBe(-2500 - 900 - 100);
  });

  it("moves a transfer paired by hand, and a benefit recorded against the charge", async () => {
    const t = await overlapping([["2026-10-15", "-25.00", "CORNER CAFE"]], [tx("cafe", { date: "2026-10-15", amount: 25 })]);
    const { db } = t.deps;
    const other = (await db.all<any>("SELECT id FROM accounts WHERE id != ? LIMIT 1", [t.accountId]))[0].id;
    await db.run(
      `INSERT INTO transactions (id, account_id, source, external_id, posted_date, amount_cents, description_raw, created_at, updated_at)
       VALUES ('other-side', ?, 'plaid', 'other-side', '2026-10-15', 2500, 'IN', 'x', 'x')`,
      [other],
    );
    const file = await t.fileRow(-2500);
    await markTransfer(t.deps, [file.id, "other-side"]);
    await db.run(
      "INSERT INTO benefits (id, key, person, plan, name, kind, period, source, created_at, updated_at) VALUES ('b', 'b', 'p', 'P', 'B', 'allowance', 'calendar_year', 'user', 'x', 'x')",
    );
    await db.run("INSERT INTO benefit_uses (id, benefit_id, used_on, transaction_id, source, created_at) VALUES ('u', 'b', '2026-10-15', ?, 'user', 'x')", [file.id]);
    await syncConnection(t.deps, t.connectionId);
    const bank = await t.bankRow("cafe");
    const pair = await db.all<any>("SELECT id FROM transactions WHERE transfer_group_id = ? ORDER BY id", [bank.transfer_group_id]);
    expect(pair.map((r) => r.id).sort()).toEqual([bank.id, "other-side"].sort());
    expect(bank.category_source).toBe("manual");
    expect((await db.all<any>("SELECT transaction_id AS id FROM benefit_uses"))[0].id).toBe(bank.id);
  });

  it("keeps a row with hand work that fits no single bank row, and asks about it in Review", async () => {
    const t = await overlapping(
      [["2026-10-15", "-5.00", "CORNER CAFE"], ["2026-10-16", "-30.00", "BOOK SHOP"], ["2026-10-17", "-8.00", "PLAIN"]],
      // Two rows of $5 are close enough, and nothing matches the $30 one.
      [tx("a", { date: "2026-10-14", amount: 5 }), tx("b", { date: "2026-10-16", amount: 5 })],
    );
    for (const cents of [-500, -3000]) {
      await updateTransaction(t.deps, (await t.fileRow(cents)).id, { category_id: "food.restaurants", note: "Mine", reviewed: true });
    }
    await syncConnection(t.deps, t.connectionId);
    expect((await t.fileRow(-800)).removed_at).not.toBeNull();
    for (const cents of [-500, -3000]) {
      const row = await t.fileRow(cents);
      expect(row).toMatchObject({ removed_at: null, reviewed_at: null, note: "Mine" });
      expect(JSON.parse(row.review_reasons)).toContain("overlap");
    }
    const waiting = (await listTransactions(t.deps.db, { review: "all" })).rows.map((r) => r.amount_cents);
    expect(waiting).toEqual(expect.arrayContaining([-500, -3000]));

    // Answered: it stays as it is, and later syncs leave it alone.
    await updateTransaction(t.deps, (await t.fileRow(-3000)).id, { reviewed: true });
    await updateTransaction(t.deps, (await t.fileRow(-500)).id, { excluded: true });
    await syncConnection(t.deps, t.connectionId);
    expect(await t.fileRow(-3000)).toMatchObject({ removed_at: null });
    expect((await t.fileRow(-3000)).reviewed_at).not.toBeNull();
    expect(JSON.parse((await t.fileRow(-500)).review_reasons ?? "[]")).not.toContain("overlap");
  });

  it("gives an account at an investment-only connection a first date, so older files can fill in", async () => {
    const item = structuredClone(recorded.item);
    item.item.products = ["investments"];
    item.item.billed_products = ["investments"];
    let history = recorded.investment_transactions.investment_transactions.filter((t: any) => t.account_id === investmentAccount);
    const early = structuredClone(history[0]);
    history = [{ ...history[0], date: "2026-10-20" }];
    const t = await linked({
      ...healthy(() => page({})),
      "/item/get": () => item,
      "/investments/holdings/get": () => recorded.holdings,
      "/investments/transactions/get": () => ({ ...recorded.investment_transactions, investment_transactions: history, total_investment_transactions: history.length }),
    });
    expect(t.plaid.endpoints()).not.toContain("/transactions/sync");
    const { db } = t.deps;
    const account = async () => (await db.all<any>("SELECT * FROM accounts WHERE plaid_account_id = ?", [investmentAccount]))[0];
    expect((await account()).file_backfill_before).toBe("2026-10-20");
    expect(await importFile(t.deps, ofx(maskOf(investmentAccount), [["2026-10-03", "12.00", "DIVIDEND"], ["2026-10-25", "13.00", "DIVIDEND"]]))).toMatchObject({
      status: "imported",
      rows_added: 1,
    });

    // The same for investment activity from a file that Plaid later sends itself.
    const id = (await account()).id;
    for (const [n, date] of [["old", "2026-09-01"], ["double", "2026-10-10"]]) {
      await db.run(
        "INSERT INTO investment_transactions (id, account_id, external_id, date, type, subtype, amount_cents, source) VALUES (?, ?, ?, ?, 'cash', 'contribution', 5000, 'file')",
        [n!, id, n!, date!],
      );
    }
    history = [...history, { ...early, investment_transaction_id: "sent-later", date: "2026-10-10" }];
    await syncConnection(t.deps, t.connectionId);
    expect((await account()).file_backfill_before).toBe("2026-10-10");
    const live = await db.all<any>("SELECT id FROM investment_transactions WHERE source = 'file' AND removed_at IS NULL");
    expect(live).toEqual([{ id: "old" }]);
  });
});

describe("the parts of a split follow the original", () => {
  /** A $50 charge split 20 + 30, then one page of news about it per further sync. */
  async function split(first: Partial<PlaidTransaction>, ...news: Parameters<typeof page>[0][]) {
    const t = await linked(healthy((_, n) => (n === 0 ? page({ added: [tx("shop", { amount: 50, ...first })] }) : page({ next_cursor: `c${n + 1}`, ...news[n - 1] }))));
    const { db } = t.deps;
    const row = async (id: string) => (await db.all<any>("SELECT * FROM transactions WHERE external_id = ?", [id]))[0];
    const done = await splitTransaction(t.deps, (await row("shop")).id, [
      { amount_cents: -2000, category_id: "food.groceries", note: "Snacks" },
      { amount_cents: -3000, category_id: "food.restaurants" },
    ]);
    const parts = () =>
      db.all<any>("SELECT amount_cents, pending, posted_date, review_reasons, reviewed_at FROM transactions WHERE parent_id IS NOT NULL AND removed_at IS NULL ORDER BY amount_cents DESC");
    const total = async () => (await listTransactions(db, {})).sum_cents;
    return { ...t, row, parts, total, batch: done.batch_id, next: () => syncConnection(t.deps, t.connectionId) };
  }

  it("goes when the bank removes the charge, and comes back with it", async () => {
    const t = await split({}, { removed: [{ transaction_id: "shop" }] }, { added: [tx("shop", { amount: 50 })] });
    expect(await t.total()).toBe(-5000);
    await t.next();
    expect(await t.parts()).toHaveLength(0);
    expect(await t.total()).toBe(0);
    await t.next();
    expect((await t.parts()).map((p) => p.amount_cents)).toEqual([-2000, -3000]);
    expect(await t.total()).toBe(-5000);
  });

  it("puts a changed amount on the largest part and asks about it", async () => {
    const t = await split({}, { modified: [tx("shop", { amount: 60 })] });
    await t.next();
    const parts = await t.parts();
    expect(parts.map((p) => p.amount_cents)).toEqual([-2000, -4000]);
    for (const p of parts) {
      expect(p.reviewed_at).toBeNull();
      expect(JSON.parse(p.review_reasons)).toContain("split_changed");
    }
    expect(await t.total()).toBe(-6000);
    // The reason lasts through later syncs until someone marks the part reviewed.
    await t.next();
    expect(JSON.parse((await t.parts())[0].review_reasons)).toContain("split_changed");
  });

  it("follows a pending charge that posts at another amount", async () => {
    const t = await split(
      { pending: true, date: "2026-11-04" },
      { added: [tx("posted", { amount: 60, date: "2026-11-06", pending_transaction_id: "shop" })], removed: [{ transaction_id: "shop" }] },
    );
    await t.next();
    expect(await t.parts()).toMatchObject([
      { amount_cents: -2000, pending: 0, posted_date: "2026-11-06" },
      { amount_cents: -4000, pending: 0, posted_date: "2026-11-06" },
    ]);
    expect((await t.row("posted")).is_split_parent).toBe(1);
    expect(await t.total()).toBe(-6000);
  });

  it("comes off the posted charge when it's undone", async () => {
    const t = await split(
      { pending: true },
      { added: [tx("posted", { amount: 50, pending_transaction_id: "shop" })], removed: [{ transaction_id: "shop" }] },
    );
    await t.next();
    expect((await undo(t.deps, t.batch)).skipped).toEqual([]);
    expect(await t.parts()).toEqual([]);
    expect((await t.row("posted")).is_split_parent).toBe(0);
    expect(await t.total()).toBe(-5000);
  });

  it("puts earlier parts back on the posted charge", async () => {
    const t = await split(
      { pending: true },
      { added: [tx("posted", { amount: 50, pending_transaction_id: "shop" })], removed: [{ transaction_id: "shop" }] },
    );
    const again = await splitTransaction(t.deps, (await t.row("shop")).id, [
      { amount_cents: -1000, category_id: "food.groceries" },
      { amount_cents: -4000, category_id: "food.restaurants" },
    ]);
    await t.next();
    expect((await undo(t.deps, again.batch_id)).skipped).toEqual([]);
    expect((await t.parts()).map((p) => [p.amount_cents, p.pending])).toEqual([[-2000, 0], [-3000, 0]]);
    expect(await t.total()).toBe(-5000);
  });

  it("follows it too when the pending charge is removed a sync before it posts", async () => {
    const t = await split(
      { pending: true },
      { removed: [{ transaction_id: "shop" }] },
      { added: [tx("posted", { amount: 50, pending_transaction_id: "shop" })] },
    );
    await t.next();
    await t.next();
    expect((await t.parts()).map((p) => [p.amount_cents, p.pending])).toEqual([[-2000, 0], [-3000, 0]]);
    expect((await t.parts()).every((p) => p.reviewed_at !== null)).toBe(true);
  });

  it("takes the split off when no part can hold the difference, and asks about the whole charge", async () => {
    const t = await split({}, { modified: [tx("shop", { amount: 5 })] });
    await t.next();
    expect(await t.parts()).toHaveLength(0);
    const shop = await t.row("shop");
    expect(shop).toMatchObject({ is_split_parent: 0, reviewed_at: null, amount_cents: -500 });
    expect(JSON.parse(shop.review_reasons)).toContain("split_changed");
    expect(await t.total()).toBe(-500);
    // Splitting it again starts clean.
    await splitTransaction(t.deps, shop.id, [{ amount_cents: -200, category_id: "food.groceries" }, { amount_cents: -300, category_id: "food.restaurants" }]);
    expect(await t.total()).toBe(-500);
  });

  it("still adds up when an older split is put back after the amount changed", async () => {
    const t = await split({}, { modified: [tx("shop", { amount: 60 })] });
    const again = await splitTransaction(t.deps, (await t.row("shop")).id, [
      { amount_cents: -1000, category_id: "food.groceries" },
      { amount_cents: -4000, category_id: "food.restaurants" },
    ]);
    await t.next();
    expect((await undo(t.deps, again.batch_id)).skipped).toEqual([]);
    expect((await t.parts()).map((p) => p.amount_cents)).toEqual([-2000, -4000]);
    expect(await t.total()).toBe(-6000);
  });
});
