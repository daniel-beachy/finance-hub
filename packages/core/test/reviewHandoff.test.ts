import { beforeEach, describe, expect, it } from "vitest";
import { reviewHandoff } from "../src/db/migrations/0014_review_handoff.ts";
import {
  type CoreDeps,
  claudeInbox,
  createIdFactory,
  listAlwaysReview,
  listBenefits,
  listTransactions,
  merchantHistory,
  recordBenefitUse,
  refreshReviewQueue,
  reviewCounts,
  type SqlDriver,
  saveBenefit,
  setAlwaysReview,
  settle,
  splitTransaction,
  undo,
  updateTransaction,
} from "../src/index.ts";
import { openWasmDb } from "./helpers.ts";

// Everything here is made up.

type Deps = Pick<CoreDeps, "db" | "now" | "newId">;
let db: SqlDriver;
let deps: Deps;
let n = 0;

beforeEach(async () => {
  db = await openWasmDb();
  let tick = Date.parse("2026-11-10T12:00:00Z");
  const now = () => {
    tick += 1000;
    return new Date(tick);
  };
  deps = { db, now, newId: createIdFactory(() => tick, Math.random) };
  n = 0;
  await db.run("INSERT INTO connections (id, source, institution_name, status, created_at) VALUES ('c', 'file', 'Bank', 'ok', '2026-01-01T00:00:00Z')");
  await db.run(
    `INSERT INTO accounts (id, connection_id, owner_id, name, type, tax_treatment, feed, created_at)
     VALUES ('card', 'c', (SELECT id FROM owners LIMIT 1), 'Card', 'credit', 'none', 'file', '2026-01-01T00:00:00Z')`,
  );
});

async function tx(cents: number, description: string, date = "2026-11-05", note: string | null = null): Promise<string> {
  const id = `t${String(++n).padStart(3, "0")}`;
  await db.run(
    `INSERT INTO transactions (id, account_id, source, external_id, pending, posted_date, amount_cents, description_raw, note, created_at, updated_at)
     VALUES (?, 'card', 'plaid', ?, 0, ?, ?, ?, ?, 'x', 'x')`,
    [id, id, date, cents, description, note],
  );
  return id;
}

const row = async (id: string) => (await db.all<any>("SELECT * FROM transactions WHERE id = ?", [id]))[0];
const reasons = async (id: string) => JSON.parse((await row(id)).review_reasons ?? "[]") as string[];
const inReview = async () => (await listTransactions(db, { review: "all" })).rows.map((r) => r.id);

describe("Dan's notes go to Claude", () => {
  it("moves the weekly run's words out of Dan's note", async () => {
    const mixed = await tx(-500, "SQ *CORNER CAFE", "2026-11-05", "@Claude it was coffee Weekly run: coffee or a meal?");
    const only = await tx(-600, "SQ *BEES", "2026-11-05", "Weekly run: honey vendor?");
    const lower = await tx(-700, "SHOP", "2026-11-05", "the weekly run: should know this");
    const update = reviewHandoff.slice(reviewHandoff.indexOf("UPDATE"), reviewHandoff.indexOf("CREATE INDEX"));
    await db.exec(update);
    expect(await row(mixed)).toMatchObject({ note: "@Claude it was coffee", claude_note: "coffee or a meal?" });
    expect(await row(only)).toMatchObject({ note: null, claude_note: "honey vendor?" });
    expect(await row(lower)).toMatchObject({ note: "the weekly run: should know this", claude_note: null });
  });

  it("hands an answered charge to Claude, who files it, and undo brings the hand-over back", async () => {
    const id = await tx(-2400, "SQ *MYSTERY STORE");
    await settle(deps);
    expect(await inReview()).toContain(id);

    await updateTransaction(deps, id, { note: "stuffed bison for the shelf", for_claude: true, reviewed: true }, "user");
    expect(await inReview()).not.toContain(id);
    expect((await listTransactions(db, { review: "claude" })).rows.map((r) => r.id)).toEqual([id]);
    const inbox = await claudeInbox(db);
    expect(inbox.items.map((i) => [i.id, i.handed_over])).toEqual([[id, true]]);

    const filed = await updateTransaction(deps, id, { category_id: "shopping.general", note: "Stuffed bison", for_claude: false, reviewed: true }, "claude");
    expect(await row(id)).toMatchObject({ category_id: "shopping.general", category_source: "claude", note: "Stuffed bison", for_claude_at: null });
    expect((await claudeInbox(db)).count).toBe(0);

    await undo(deps, filed.batch_id!);
    expect((await row(id)).for_claude_at).not.toBeNull();
    expect((await row(id)).note).toBe("stuffed bison for the shelf");
  });

  it("lists other notes that mention @claude", async () => {
    const id = await tx(-1000, "SHOP", "2026-11-05", "@Claude please make a rule");
    await updateTransaction(deps, id, { reviewed: true }, "user");
    expect((await claudeInbox(db)).items.map((i) => [i.id, i.handed_over])).toEqual([[id, false]]);
  });

  it("puts a charge back in Dan's Review when Claude asks a question", async () => {
    const id = await tx(-1000, "PLAID SAYS SHOPPING");
    await updateTransaction(deps, id, { category_id: "shopping.general", reviewed: true }, "user");
    expect(await inReview()).not.toContain(id);
    await updateTransaction(deps, id, { claude_note: "Was this a gift?", reviewed: false, for_claude: false }, "claude");
    expect(await reasons(id)).toEqual(["question"]);
    expect(await inReview()).toContain(id);
  });
});

describe("what Review's tabs count", () => {
  const both = async () => {
    const c = await reviewCounts(db);
    const listed = async (review: "flagged" | "claude") => (await listTransactions(db, { review })).total;
    return { counted: [c.flagged, c.claude], listed: [await listed("flagged"), await listed("claude")] };
  };

  it("counts what the lists show when a flagged charge or one with Claude is split", async () => {
    const flagged = await tx(-9000, "HARBOR HARDWARE");
    const asked = await tx(-8000, "SQ *MYSTERY STORE");
    await updateTransaction(deps, flagged, { flag: "suspicious" }, "user");
    await updateTransaction(deps, asked, { note: "half was a gift", for_claude: true, reviewed: true }, "user");
    expect(await both()).toEqual({ counted: [1, 1], listed: [1, 1] });
    const halves = (cents: number) => [cents / 2, cents / 2].map((amount_cents) => ({ amount_cents, category_id: "shopping.general" }));
    const split = await splitTransaction(deps, flagged, halves(-9000));
    await splitTransaction(deps, asked, halves(-8000));
    expect(await both()).toEqual({ counted: [0, 0], listed: [0, 0] });
    // A part can be flagged itself, and a charge put back together has its flag still.
    await updateTransaction(deps, split.children[0]!, { flag: "suspicious" }, "user");
    expect(await both()).toEqual({ counted: [1, 0], listed: [1, 0] });
    await splitTransaction(deps, flagged, []);
    await splitTransaction(deps, asked, []);
    expect(await both()).toEqual({ counted: [1, 1], listed: [1, 1] });
  });
});

describe("what a merchant charged before", () => {
  it("counts only the charges before this one, each seen from its own day", async () => {
    const first = await tx(-1000, "HARBOR HARDWARE", "2026-08-07");
    const second = await tx(-3000, "HARBOR HARDWARE", "2026-09-07");
    // Two on one day: the second row came after the first.
    const third = await tx(-2000, "HARBOR HARDWARE", "2026-10-07");
    const sameDay = await tx(-2500, "HARBOR HARDWARE", "2026-10-07");
    await tx(-700, "CORNER CAFE", "2026-08-01");
    const before = async (id: string) => {
      const h = await merchantHistory(db, (await listTransactions(db, { limit: 50 })).rows.find((r) => r.id === id)!);
      return [h.count, h.first_date, h.median_cents, h.recent.map((r) => r.id)];
    };
    expect(await before(first)).toEqual([0, null, null, []]);
    expect(await before(second)).toEqual([1, "2026-08-07", -1000, [first]]);
    expect((await before(third)).slice(0, 2)).toEqual([2, "2026-08-07"]);
    // Of $10, $20 and $30 the middle one is $20, and the newest is listed first.
    expect(await before(sameDay)).toEqual([3, "2026-08-07", -2000, [third, second, first]]);
  });
});

describe("nothing slips through", () => {
  it("brings back a charge marked done with no category and no note, and gives Claude a noted one", async () => {
    const bare = await tx(-1500, "POS 4471 MISC");
    const noted = await tx(-1600, "POS 4472 MISC", "2026-11-05", "birthday card for a friend");
    const filed = await tx(-1700, "POS 4473 MISC");
    await db.run("UPDATE transactions SET reviewed_at = 'x'");
    await db.run("UPDATE transactions SET category_id = 'shopping.general' WHERE id = ?", [filed]);
    await refreshReviewQueue(db);
    expect(await inReview()).toEqual([bare]);
    expect(await reasons(bare)).toContain("uncategorized");
    const inbox = await claudeInbox(db);
    expect(inbox.items.map((i) => [i.id, i.handed_over])).toEqual([[noted, false]]);
  });
});

describe("always ask me", () => {
  it("queues a merchant's charges for Dan until it's turned off", async () => {
    const small = await tx(-1200, "AMAZON MKTPL*AB12");
    const older = await tx(-1300, "AMAZON MKTPL*CD34", "2026-10-01");
    await settle(deps);
    await updateTransaction(deps, small, { category_id: "shopping.general", reviewed: false }, "user");
    await updateTransaction(deps, older, { category_id: "shopping.general" }, "user");
    expect(await inReview()).not.toContain(small);

    const key = (await db.all<{ normalized_key: string }>("SELECT m.normalized_key FROM merchants m JOIN transactions t ON t.merchant_id = m.id WHERE t.id = ?", [small]))[0]!.normalized_key;
    await setAlwaysReview(db, key, "Amazon", true);
    expect(await listAlwaysReview(db)).toEqual([{ key, label: "Amazon" }]);
    expect(await reasons(small)).toEqual(["asked"]);

    await setAlwaysReview(db, key, "Amazon", false);
    expect(await listAlwaysReview(db)).toEqual([]);
    expect(await inReview()).not.toContain(small);
  });
});

describe("transactions sort", () => {
  it("orders by size, ignoring sign", async () => {
    await tx(-500, "A");
    await tx(9000, "B");
    await tx(-12000, "C");
    expect((await listTransactions(db, { sort: "amount" })).rows.map((r) => r.description_raw)).toEqual(["C", "B", "A"]);
    expect((await listTransactions(db, { sort: "amount_asc" })).rows.map((r) => r.description_raw)).toEqual(["A", "B", "C"]);
  });
});

describe("benefits on a card anniversary", () => {
  it("runs the benefit year from the reset day", async () => {
    const { benefit_id } = await saveBenefit(deps as CoreDeps, {
      plan: "Example Travel Card",
      name: "Annual travel credit",
      kind: "allowance",
      amount_cents: 30000,
      resets_on: "04-25",
    });
    await recordBenefitUse(deps as CoreDeps, { benefit_id, used_on: "2026-10-20", amount_cents: 30000 });
    const view = async (today: string) => (await listBenefits(db, today)).find((b) => b.id === benefit_id)!;
    expect(await view("2026-12-11")).toMatchObject({ period_start: "2026-04-25", period_end: "2027-04-24" });
    expect(await view("2026-03-01")).toMatchObject({ period_start: "2025-04-25", period_end: "2026-04-24" });
    expect(await view("2027-04-25")).toMatchObject({ period_start: "2027-04-25", period_end: "2028-04-24" });
    await expect(saveBenefit(deps as CoreDeps, { plan: "X", name: "Y", amount_cents: 1, resets_on: "4/25" })).rejects.toThrow(/resets_on/);
  });
});
