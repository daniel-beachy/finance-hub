import { beforeEach, describe, expect, it } from "vitest";
import {
  type CoreDeps,
  checkTransactions,
  createMcpServer,
  generateDemoData,
  getTransaction,
  type McpServer,
  reviewCounts,
  uncheckedCount,
  undo,
  updateTransaction,
} from "../src/index.ts";
import { makeDeps } from "./helpers.ts";

let deps: CoreDeps;
let server: McpServer;

beforeEach(async () => {
  ({ deps } = await makeDeps(undefined));
  await generateDemoData(deps.db, { months: 3, asOf: "2026-06-30" });
  server = createMcpServer({ read: deps.db, deps });
});

async function tool(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const res = (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })) as any;
  if (res.result.isError) throw new Error(res.result.content[0].text);
  return JSON.parse(res.result.content[0].text);
}

/** Three posted charges filed by a rule, the bank feed and transfer pairing, all unread. */
async function unread(): Promise<{ id: string; category_id: string }[]> {
  await deps.db.run("UPDATE transactions SET checked_at = '2026-06-30T00:00:00Z', checked_category_id = category_id");
  const rows = await deps.db.all<{ id: string; category_id: string }>(
    "SELECT id, category_id FROM transactions WHERE removed_at IS NULL AND is_split_parent = 0 AND pending = 0 AND category_id NOT IN ('uncategorized.uncategorized', 'income.rewards') ORDER BY id LIMIT 3",
  );
  expect(rows).toHaveLength(3);
  for (const [i, source] of ["rule", "plaid", "transfer"].entries()) {
    await deps.db.run("UPDATE transactions SET category_source = ?, checked_at = NULL, checked_category_id = NULL WHERE id = ?", [source, rows[i]!.id]);
  }
  return rows;
}

describe("Claude reads every transaction", () => {
  it("lists what was filed automatically, whoever filed it, until it's checked", async () => {
    const rows = await unread();
    const queue = await tool("unchecked_transactions");
    expect(queue.total).toBe(3);
    expect(queue.transactions.map((t: any) => t.id).sort()).toEqual(rows.map((r) => r.id).sort());
    expect(queue.transactions.map((t: any) => t.set_by).sort()).toEqual(["plaid", "rule", "transfer"]);
    expect(queue.transactions[0]).toHaveProperty("bank_label");
    expect((await reviewCounts(deps.db)).unchecked).toBe(3);

    const r = await tool("check_transactions", { checks: rows.map((x) => ({ category_id: x.category_id, ids: [x.id] })) });
    expect(r).toEqual({ checked: 3, skipped: [], remaining: 0 });
    expect((await getTransaction(deps.db, rows[0]!.id))!.checked_at).toBeTruthy();
  });

  it("skips one refiled since Claude looked, and asks again when a category changes later", async () => {
    const [a] = await unread();
    const r = await checkTransactions(deps, [{ category_id: "income.rewards", ids: [a!.id, "nope"] }]);
    expect(r.checked).toBe(0);
    expect(r.skipped.map((s) => s.id)).toEqual([a!.id, "nope"]);

    await checkTransactions(deps, [{ category_id: a!.category_id, ids: [a!.id] }]);
    expect(await uncheckedCount(deps.db)).toBe(2);
    await deps.db.run("UPDATE transactions SET category_id = 'income.rewards' WHERE id = ?", [a!.id]);
    expect(await uncheckedCount(deps.db)).toBe(3);
    expect((await getTransaction(deps.db, a!.id))!.checked_at).toBeNull();
  });

  it("counts Claude's own decisions as checked, but not a note on its own", async () => {
    const [a, b] = await unread();
    await updateTransaction(deps, a!.id, { claude_note: "Looks odd" }, "claude");
    expect(await uncheckedCount(deps.db)).toBe(3);
    await updateTransaction(deps, a!.id, { reviewed: false, claude_note: "What was this?" }, "claude");
    expect(await uncheckedCount(deps.db)).toBe(2);
    const fix = await updateTransaction(deps, b!.id, { category_id: "income.rewards" }, "claude", { remember: false });
    expect(await uncheckedCount(deps.db)).toBe(1);
    // Undoing the correction puts the old category back, and it waits again.
    await undo(deps, fix.batch_id!);
    expect(await uncheckedCount(deps.db)).toBe(2);
  });

  it("asks again for the charges a new merchant default refiled", async () => {
    await unread();
    const row = (
      await deps.db.all<{ id: string; merchant_id: string }>(
        `SELECT MIN(id) AS id, merchant_id FROM transactions WHERE category_source IN ('plaid', 'memory') AND pending = 0 AND checked_at IS NOT NULL
         AND merchant_id IS NOT NULL GROUP BY merchant_id HAVING COUNT(*) > 3 ORDER BY merchant_id LIMIT 1`,
      )
    )[0]!;
    await updateTransaction(deps, row.id, { category_id: "income.rewards" }, "claude");
    const moved = await deps.db.all<{ checked: string | null }>(
      "SELECT CASE WHEN checked_category_id IS category_id THEN checked_at END AS checked FROM transactions WHERE merchant_id = ? AND category_source = 'memory' AND id != ?",
      [row.merchant_id, row.id],
    );
    expect(moved.length).toBeGreaterThan(0);
    expect(moved.every((m) => m.checked === null)).toBe(true);
  });

  it("leaves pending charges until they post", async () => {
    const [a] = await unread();
    await deps.db.run("UPDATE transactions SET pending = 1 WHERE id = ?", [a!.id]);
    expect(await uncheckedCount(deps.db)).toBe(2);
  });

  it("won't let a daily run end quietly with some unread", async () => {
    const rows = await unread();
    const { run } = await tool("start_run", { kind: "morning" });
    await expect(tool("finish_run", { run_id: run.id, status: "quiet" })).rejects.toThrow(/3 transactions haven't been checked/);
    await expect(tool("finish_run", { run_id: run.id })).rejects.toThrow(/unchecked_transactions/);
    expect((await tool("finish_run", { run_id: run.id, status: "failed" })).unchecked_transactions).toBe(3);
    await tool("check_transactions", { checks: rows.map((x) => ({ category_id: x.category_id, ids: [x.id] })) });
    expect((await tool("finish_run", { run_id: run.id, status: "quiet" })).run.status).toBe("quiet");
  });
});
