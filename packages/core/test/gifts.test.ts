import { beforeEach, describe, expect, it } from "vitest";
import {
  type CoreDeps,
  createApp,
  createMcpServer,
  listFindings,
  listGifts,
  overview,
  refreshAlerts,
  saveGift,
  settle,
  spendingBreakdown,
  splitTransaction,
  type SqlDriver,
  taxDefaults,
  undo,
  updateGiftMatch,
} from "../src/index.ts";
import { makeDeps } from "./helpers.ts";

// Everything here is made up.

let deps: CoreDeps;
let db: SqlDriver;
let clock: string;
let n = 0;
const today = () => clock.slice(0, 10);

beforeEach(async () => {
  ({ deps } = await makeDeps(async () => new Response("{}")));
  db = deps.db;
  clock = "2026-11-10T20:00:00Z";
  deps.now = () => new Date(clock);
  await db.run(
    "INSERT INTO accounts (id, owner_id, name, type, subtype, tax_treatment, currency, feed, created_at) VALUES ('card', 'owner-1', 'Harbor card', 'credit', 'credit card', 'none', 'USD', 'plaid', '2020-01-01T00:00:00Z')",
  );
});

async function charge(date: string, cents: number, description: string, category: string | null = "personal.charity") {
  const id = `t${n++}`;
  await db.run(
    `INSERT INTO transactions (id, external_id, account_id, source, posted_date, amount_cents, description_raw, category_id, category_source, needs_review, pending, created_at, updated_at)
     VALUES (?, ?, 'card', 'plaid', ?, ?, ?, ?, ?, 0, 0, '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z')`,
    [id, id, date, cents, description, category, category ? "manual" : null],
  );
  return id;
}
const document = (id: string, title: string) =>
  db.run("INSERT INTO documents (id, sha256, kind, title, original_name, stored_path, bytes, status, imported_at) VALUES (?, ?, 'receipt', ?, 'file.pdf', 'file.pdf', 1, 'stored', '2026-11-01T00:00:00Z')", [id, id, title]);
const view = () => listGifts(db, today());
const matches = async () => {
  await refreshAlerts(deps);
  return (await listFindings(db, today())).filter((f) => f.created_by === "watcher:gift_matches").map((f) => [f.title, f.priority, f.due_on]);
};

describe("gifts and their charges", () => {
  it("proposes a charge filed under Charity, and nothing else", async () => {
    const id = await charge("2026-10-02", -5000, "OPEN HANDS FOOD BANK");
    await charge("2026-10-03", -5000, "CORNER DINER", "food.restaurants");
    await charge("2026-10-04", 2000, "OPEN HANDS FOOD BANK REFUND");
    expect((await view()).proposed.map((p) => [p.transaction_id, p.amount_cents])).toEqual([[id, 5000]]);

    const r = await saveGift(deps, { transaction_id: id });
    const v = await view();
    expect(v.proposed).toEqual([]);
    expect(v.gifts[0]).toMatchObject({ charity: "OPEN HANDS FOOD BANK", date: "2026-10-02", amount_cents: 5000, transaction_id: id, match_status: "none" });
    await undo(deps, r.batch_id);
    expect((await view()).proposed).toHaveLength(1);
  });

  it("dates a card gift by the day it's charged, and one from the bank by the day the bank pays", async () => {
    await db.run("INSERT INTO accounts (id, owner_id, name, type, subtype, tax_treatment, currency, feed, created_at) VALUES ('bank', 'owner-1', 'Harbor checking', 'depository', 'checking', 'none', 'USD', 'plaid', '2020-01-01T00:00:00Z')");
    clock = "2027-01-05T20:00:00Z";
    const card = await charge("2027-01-02", -50_000, "RIVER TRUST");
    const bank = await charge("2027-01-02", -7000, "OPEN HANDS FOOD BANK");
    await charge("2027-01-03", -1000, "SMALL CAUSE"); // no other date on file
    await db.run("UPDATE transactions SET authorized_date = '2026-12-31' WHERE id IN (?, ?)", [card, bank]);
    await db.run("UPDATE transactions SET account_id = 'bank' WHERE id = ?", [bank]);
    const year = async (y: number) => (await listGifts(db, today(), { year: y })).proposed.map((p) => [p.amount_cents, p.date]);
    expect(await year(2026)).toEqual([[50_000, "2026-12-31"]]);
    expect(await year(2027)).toEqual([[1000, "2027-01-03"], [7000, "2027-01-02"]]);
    expect((await view()).years).toEqual([2027, 2026]);

    await saveGift(deps, { transaction_id: card });
    await saveGift(deps, { transaction_id: bank });
    expect((await listGifts(db, today(), { year: 2026 })).gifts.map((g) => [g.charity, g.date])).toEqual([["RIVER TRUST", "2026-12-31"]]);
    // $500 of the $2,000 a couple can deduct for 2026 without itemizing.
    expect((await listGifts(db, today(), { year: 2026 })).deduction).toMatchObject({ limit_cents: 200_000, used_cents: 50_000 });
    expect((await view()).gifts.map((g) => [g.charity, g.date])).toEqual([["OPEN HANDS FOOD BANK", "2027-01-02"]]);
  });

  it("links a gift entered first to its charge when that posts", async () => {
    const r = await saveGift(deps, { charity: "Open Hands Food Bank", date: "2026-11-05", amount_cents: 5000 });
    expect((await view()).gifts[0]!.transaction_id).toBeNull();
    await charge("2026-11-07", -5100, "OPEN HANDS FOOD BANK");
    await charge("2026-10-20", -5000, "OPEN HANDS FOOD BANK");
    await settle(deps);
    expect((await view()).gifts[0]!.transaction_id).toBeNull();
    const id = await charge("2026-11-09", -5000, "OPEN HANDS FOOD BANK");
    // Same amount, another merchant and category: not a gift.
    await charge("2026-11-09", -5000, "CORNER DINER", "food.restaurants");
    await settle(deps);
    expect((await view()).gifts[0]!.transaction_id).toBe(id);
    // The link isn't a change by a person, so the gift can still be undone.
    expect((await undo(deps, r.batch_id)).skipped).toEqual([]);
    expect((await view()).gifts).toEqual([]);
  });

  it("doesn't link a gift back to a charge someone took it off, and still links the right one", async () => {
    const wrong = await charge("2026-11-04", -5000, "RIVER TRUST");
    const { gift_id } = await saveGift(deps, { charity: "Open Hands Food Bank", date: "2026-11-05", amount_cents: 5000 });
    const link = async () => (await view()).gifts.find((g) => g.id === gift_id)!.transaction_id;
    expect(await link()).toBe(wrong);
    const off = await saveGift(deps, { id: gift_id, transaction_id: null });
    expect(await link()).toBeNull();
    await settle(deps);
    expect(await link()).toBeNull();
    // That charge is free again, for a gift of its own.
    expect((await view()).proposed.map((p) => p.transaction_id)).toEqual([wrong]);

    // Undo is a change of mind: the link is back, and it can be taken off again.
    expect((await undo(deps, off.batch_id)).skipped).toEqual([]);
    expect(await link()).toBe(wrong);
    await saveGift(deps, { id: gift_id, transaction_id: null });
    const note = await saveGift(deps, { id: gift_id, note: "In memory of Fern" });
    await undo(deps, note.batch_id);
    expect(await link()).toBeNull();

    // The right charge posts later, and the gift finds it as any other would.
    const right = await charge("2026-11-09", -5000, "OPEN HANDS FOOD BANK");
    await settle(deps);
    expect(await link()).toBe(right);
    // The charge taken off this gift can still be another one's.
    const other = await saveGift(deps, { charity: "River Trust", date: "2026-11-04", amount_cents: 5000 });
    expect((await view()).gifts.find((g) => g.id === other.gift_id)!.transaction_id).toBe(wrong);
  });

  it("doesn't go back to the first charge when a gift was moved to another and off that", async () => {
    const first = await charge("2026-11-04", -5000, "RIVER TRUST");
    const { gift_id } = await saveGift(deps, { charity: "River Trust", date: "2026-11-05", amount_cents: 5000 });
    const second = await charge("2026-11-06", -5000, "GIVING SITE");
    await saveGift(deps, { id: gift_id, transaction_id: second });
    await saveGift(deps, { id: gift_id, transaction_id: null });
    expect((await view()).gifts[0]!.transaction_id).toBeNull();
    // By hand, either can still be chosen.
    await saveGift(deps, { id: gift_id, transaction_id: first });
    await settle(deps);
    expect((await view()).gifts[0]!.transaction_id).toBe(first);
  });

  it("finds a charge that isn't filed yet by its name", async () => {
    await saveGift(deps, { charity: "Open Hands Food Bank", date: "2026-11-05", amount_cents: 5000 });
    const id = await charge("2026-11-06", -5000, "OPEN HANDS WEB DONATION", null);
    await settle(deps);
    expect((await view()).gifts[0]!.transaction_id).toBe(id);
  });

  it("leaves two charges that fit, or two gifts for one charge, to a person", async () => {
    const g = await saveGift(deps, { charity: "River Trust", date: "2026-11-05", amount_cents: 5000 });
    const a = await charge("2026-11-05", -5000, "RIVER TRUST");
    const b = await charge("2026-11-07", -5000, "OTHER CAUSE");
    await settle(deps);
    const v = await view();
    expect(v.gifts[0]!.transaction_id).toBeNull();
    expect(v.gifts[0]!.possible_charges.map((c) => c.transaction_id)).toEqual([a, b]);
    // They're offered there, not as new gifts that would count it twice.
    expect(v.proposed).toEqual([]);
    await saveGift(deps, { id: g.gift_id, transaction_id: a });
    expect((await view()).gifts[0]!.transaction_id).toBe(a);
    expect((await view()).proposed.map((p) => p.transaction_id)).toEqual([b]);

    await saveGift(deps, { transaction_id: b });
    await saveGift(deps, { charity: "Twin One", date: "2026-09-01", amount_cents: 700 });
    await saveGift(deps, { charity: "Twin Two", date: "2026-09-01", amount_cents: 700 });
    await charge("2026-09-02", -700, "GIVING SITE");
    await settle(deps);
    expect((await view()).gifts.filter((x) => x.charity.startsWith("Twin")).map((x) => x.transaction_id)).toEqual([null, null]);
  });

  it("survives a split of its charge being taken apart, and a charge the bank removed", async () => {
    const id = await charge("2026-10-02", -9000, "MARKET AND GOOD CAUSE", "food.groceries");
    await splitTransaction(deps, id, [
      { amount_cents: -4000, category_id: "food.groceries" },
      { amount_cents: -5000, category_id: "personal.charity" },
    ]);
    const part = (await view()).proposed[0]!;
    expect(part.amount_cents).toBe(5000);
    await saveGift(deps, { transaction_id: part.transaction_id, charity: "Good Cause" });
    await splitTransaction(deps, id, []);
    expect((await view()).gifts[0]).toMatchObject({ charity: "Good Cause", transaction_id: null });

    const whole = await charge("2026-10-05", -2500, "RIVER TRUST");
    await saveGift(deps, { transaction_id: whole });
    await db.run("UPDATE transactions SET removed_at = '2026-11-01T00:00:00Z' WHERE id = ?", [whole]);
    expect((await view()).gifts.find((g) => g.charity === "RIVER TRUST")!.transaction_id).toBeNull();
  });

  it("attaches a receipt, offers likely ones, and says when one is needed", async () => {
    await document("d1", "River Trust thank-you letter");
    await document("d2", "Blender receipt");
    const g = await saveGift(deps, { charity: "River Trust", date: "2026-11-05", amount_cents: 25000 });
    await saveGift(deps, { charity: "Small Cause", date: "2026-11-05", amount_cents: 24900 });
    const [small, big] = (await view()).gifts.sort((x, y) => x.amount_cents - y.amount_cents);
    expect(big).toMatchObject({ receipt_needed: true, possible_receipts: [{ id: "d1", title: "River Trust thank-you letter" }] });
    expect(small).toMatchObject({ receipt_needed: false, possible_receipts: [] });
    await saveGift(deps, { id: g.gift_id, document_id: "d1" });
    expect((await view()).gifts.find((x) => x.id === g.gift_id)).toMatchObject({ receipt_needed: false, document_title: "River Trust thank-you letter" });
  });

  it("refuses what can't be a gift", async () => {
    await expect(saveGift(deps, { charity: "X", date: "2026-11-11", amount_cents: 100 })).rejects.toThrow(/after today/);
    await expect(saveGift(deps, { charity: "X", date: "2026-02-30", amount_cents: 100 })).rejects.toThrow(/date/);
    await expect(saveGift(deps, { charity: "X", date: "2026-11-01", amount_cents: 0 })).rejects.toThrow(/more than 0/);
    await expect(saveGift(deps, { charity: " ", date: "2026-11-01", amount_cents: 100 })).rejects.toThrow(/charity/);
    await expect(saveGift(deps, { charity: "X", date: "2026-11-01", amount_cents: 100, ein: "12" })).rejects.toThrow(/nine digits/);
    await expect(saveGift(deps, { transaction_id: await charge("2026-10-01", 500, "REFUND") })).rejects.toThrow(/money in/);
    await expect(saveGift(deps, { charity: "X", date: "2026-11-01", amount_cents: 100, transaction_id: "nope" })).rejects.toThrow(/No transaction/);
    expect((await saveGift(deps, { charity: "X", date: "2026-11-01", amount_cents: 100, ein: "123456789" })).gift_id).toBeTruthy();
    expect((await view()).gifts[0]!.ein).toBe("12-3456789");
  });
});

describe("the employer match", () => {
  it("goes from asked for to paid, showing in Needs you only while it waits", async () => {
    const { gift_id: id } = await saveGift(deps, { charity: "River Trust", date: "2026-07-01", amount_cents: 20000 });
    expect(await matches()).toEqual([]);

    await updateGiftMatch(deps, { id, status: "to_request", due_on: "2027-01-31" });
    expect(await matches()).toEqual([["Ask your employer to match your $200 gift to River Trust", "normal", "2027-01-31"]]);

    const asked = await updateGiftMatch(deps, { id, status: "requested" });
    expect((await view()).gifts[0]).toMatchObject({ match_status: "requested", match_requested_on: "2026-11-10" });
    expect(await matches()).toEqual([]);

    // Undo puts the stage and the item back.
    await undo(deps, asked.batch_id);
    expect(await matches()).toHaveLength(1);
    await updateGiftMatch(deps, { id, status: "requested" });

    clock = "2027-02-07T20:00:00Z"; // 89 days
    expect(await matches()).toEqual([]);
    clock = "2027-02-08T20:00:00Z"; // 90 days
    expect(await matches()).toEqual([["The employer match on your $200 gift to River Trust hasn't come", "normal", null]]);

    const paid = await updateGiftMatch(deps, { id, status: "paid", match_cents: 20000 });
    expect(await matches()).toEqual([]);
    const v = await listGifts(db, today(), { year: 2026 });
    expect(v.gifts[0]).toMatchObject({ match_status: "paid", match_requested_on: "2026-11-10", match_paid_on: "2027-02-08" });
    expect(v.totals).toEqual({ given_cents: 20000, matched_cents: 20000, paid_without_amount: 0, waiting: 0 });
    await undo(deps, paid.batch_id);
    expect(await matches()).toHaveLength(1);
    await updateGiftMatch(deps, { id, status: "declined" });
    expect(await matches()).toEqual([]);
  });

  it("clears the later dates when a stage goes back, and refuses impossible ones", async () => {
    const { gift_id: id } = await saveGift(deps, { charity: "River Trust", date: "2026-07-01", amount_cents: 20000 });
    await updateGiftMatch(deps, { id, status: "paid", requested_on: "2026-08-01", paid_on: "2026-09-01" });
    expect((await view()).totals.paid_without_amount).toBe(1);
    await updateGiftMatch(deps, { id, status: "requested" });
    expect((await view()).gifts[0]).toMatchObject({ match_requested_on: "2026-08-01", match_paid_on: null });
    await updateGiftMatch(deps, { id, status: "to_request" });
    expect((await view()).gifts[0]).toMatchObject({ match_requested_on: null, match_paid_on: null });
    await expect(updateGiftMatch(deps, { id, status: "paid", requested_on: "2026-09-02", paid_on: "2026-09-01" })).rejects.toThrow(/before/);
    await expect(updateGiftMatch(deps, { id, status: "later" })).rejects.toThrow(/status must be/);
    await expect(updateGiftMatch(deps, { id, match_cents: -5 })).rejects.toThrow(/match_cents/);
  });

  it("starts the next gift with a match to ask for once the employer has matched one", async () => {
    const one = await saveGift(deps, { charity: "River Trust", date: "2026-07-01", amount_cents: 20000 });
    await updateGiftMatch(deps, { id: one.gift_id, status: "paid" });
    await saveGift(deps, { charity: "Open Hands", date: "2026-08-01", amount_cents: 5000 });
    const no = (await view()).gifts.find((g) => g.charity === "Open Hands")!;
    expect(no.match_status).toBe("to_request");
    // The employer turned this charity down: don't ask again next time.
    await updateGiftMatch(deps, { id: no.id, status: "declined" });
    await saveGift(deps, { charity: "open hands", date: "2026-09-01", amount_cents: 5000 });
    expect((await view()).gifts.find((g) => g.charity === "open hands")!.match_status).toBe("none");
  });

  it("stays out of spending, income and the tax estimate", async () => {
    await charge("2026-10-02", -5000, "RIVER TRUST");
    const read = async () => JSON.stringify([await overview(db, today()), await spendingBreakdown(db, "2026-01-01", "2026-12-31"), await taxDefaults(db, today())]);
    const before = await read();
    const { gift_id: id } = await saveGift(deps, { transaction_id: (await view()).proposed[0]!.transaction_id });
    await updateGiftMatch(deps, { id, status: "paid", match_cents: 5000 });
    expect(await read()).toBe(before);
  });
});

describe("the yearly deduction", () => {
  it("counts a joint return's gifts up to the limit, and one person's on a single return", async () => {
    await db.run("INSERT INTO owners (id, name) VALUES ('jordan', 'Jordan')");
    await saveGift(deps, { charity: "River Trust", date: "2026-07-01", amount_cents: 80000 });
    await saveGift(deps, { charity: "Open Hands", date: "2026-07-02", amount_cents: 60000, person_name: "Jordan" });
    await saveGift(deps, { charity: "Last year", date: "2025-07-02", amount_cents: 60000 });
    expect((await view()).deduction).toEqual({
      limit_cents: 200000,
      used_cents: 140000,
      filing_status: "mfj",
      source: "IRS Form 1040-ES (2026), Charitable contribution deductions for non-itemizers",
    });
    await saveGift(deps, { charity: "Big Cause", date: "2026-08-01", amount_cents: 100000 });
    expect((await view()).deduction!.used_cents).toBe(200000);
    await db.run("INSERT INTO settings (key, value) VALUES ('plan_profile', '{\"filing_status\":\"single\"}')");
    expect((await view()).deduction).toMatchObject({ limit_cents: 100000, used_cents: 100000 });
    expect((await listGifts(db, today(), { year: 2025 })).deduction).toBeNull();
  });
});

describe("through the tools and the API", () => {
  it("takes numbers and numeric text, and undoes", async () => {
    const call = async (name: string, args: unknown) => {
      const res = (await createMcpServer({ read: db, deps }).handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })) as unknown as { result: { isError?: boolean; content: { text: string }[] } };
      const text = res.result.content[0]!.text;
      return res.result.isError ? { error: text } : JSON.parse(text);
    };
    const a = await call("save_gift", { charity: "River Trust", date: "2026-11-01", amount_cents: 5000 });
    const b = await call("save_gift", { charity: "Open Hands", date: "2026-11-02", amount_cents: "2500" });
    await call("update_gift_match", { id: a.gift_id, status: "paid", match_cents: "5000" });
    let v = await call("gifts", { year: "2026" });
    expect(v.totals).toMatchObject({ given_cents: 7500, matched_cents: 5000 });
    expect((await call("save_gift", { charity: "X", date: "2026-11-02", amount_cents: "lots" })).error).toMatch(/whole number/);
    const gone = await call("save_gift", { id: b.gift_id, remove: true });
    expect((await call("gifts", {})).gifts).toHaveLength(1);
    await call("undo", { id: gone.batch_id });
    v = await call("gifts", {});
    expect(v.gifts).toHaveLength(2);
  });

  it("adds a gift and moves its match from the dashboard", async () => {
    const app = createApp(deps);
    const send = async (method: string, path: string, body: unknown) => {
      const res = await app.request(path, { method, body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
      return { status: res.status, body: (await res.json()) as Record<string, string> };
    };
    const id = await charge("2026-10-02", -5000, "RIVER TRUST");
    const added = await send("POST", "/api/gifts", { transaction_id: id });
    expect(added.status).toBe(200);
    expect((await send("PATCH", `/api/gifts/${added.body.gift_id}/match`, { status: "requested" })).status).toBe(200);
    expect((await send("PATCH", `/api/gifts/${added.body.gift_id}`, { charity: "" })).status).toBe(400);
    const got = (await (await app.request("/api/gifts")).json()) as { today: string; gifts: { match_status: string }[] };
    expect(got).toMatchObject({ today: "2026-11-10", gifts: [{ match_status: "requested" }] });
  });
});
