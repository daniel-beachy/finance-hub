import { beforeEach, describe, expect, it } from "vitest";
import { type CoreDeps, categoryFromWords, createApp, createRng, listTransactions, orderCharges, proposeSplit, saveReceipt, settle, shareOut, splitTransaction, undo, updateTransaction } from "../src/index.ts";
import { makeDeps } from "./helpers.ts";

// Everything here is made up.

const item = (name: string, total_cents: number, department: string | null = null) => ({ name, department, total_cents });
const byWords = (i: { name: string; department: string | null }) => categoryFromWords(i);

describe("the split an order suggests", () => {
  it("groups items by category and gives each its own total", () => {
    expect(proposeSplit(-6000, [item("Cast iron skillet", 2500), item("Wool socks", 1500), item("Bath towels", 2000)], byWords)).toEqual([
      { category_id: "shopping.home", amount_cents: -4500, items: ["Cast iron skillet", "Bath towels"] },
      { category_id: "shopping.clothing", amount_cents: -1500, items: ["Wool socks"] },
    ]);
  });

  it("shares tax out by price, to the cent", () => {
    // $30 of items and $2.71 of tax: 2.71 x 2/3 = 1.8067 and 2.71 x 1/3 = 0.9033.
    expect(proposeSplit(-3271, [item("Skillet", 2000), item("Socks", 1000)], byWords)!.map((p) => p.amount_cents)).toEqual([-2181, -1090]);
    // A discount works the same way.
    expect(proposeSplit(-2700, [item("Skillet", 2000), item("Socks", 1000)], byWords)!.map((p) => p.amount_cents)).toEqual([-1800, -900]);
  });

  it("proposes nothing when there's nothing to split, or the prices don't fit", () => {
    expect(proposeSplit(-3000, [item("Skillet", 3000)], byWords)).toBeNull();
    expect(proposeSplit(-3000, [item("Skillet", 2000), item("Towels", 1000)], byWords)).toBeNull();
    expect(proposeSplit(-3000, [item("Skillet", 2000), item("Socks", 0)], byWords)).toBeNull();
    // Items for $20 don't explain a $30 charge.
    expect(proposeSplit(-3000, [item("Skillet", 1000), item("Socks", 1000)], byWords)).toBeNull();
    expect(proposeSplit(-3000, [item("Thing one", 2000), item("Thing two", 1000)], byWords)).toBeNull();
  });

  it("leaves an item open rather than guess between two kinds", () => {
    expect(categoryFromWords(item("Dog shampoo", 1))).toBeNull();
    expect(categoryFromWords(item("Zyx 4000", 1))).toBeNull();
    // The department settles what the name leaves open.
    expect(categoryFromWords(item("Dog shampoo", 1, "Pet Supplies"))).toBe("personal.pets");
    expect(proposeSplit(-3000, [item("Zyx 4000", 2000), item("Socks", 1000)], byWords)).toEqual([
      { category_id: "shopping.clothing", amount_cents: -1000, items: ["Socks"] },
      { category_id: null, amount_cents: -2000, items: ["Zyx 4000"] },
    ]);
  });

  it("always adds up, whatever the prices", () => {
    const rng = createRng(7);
    const names = ["Skillet", "Socks", "Paperback", "Shampoo", "Laptop", "Zyx 4000"];
    let made = 0;
    for (let n = 0; n < 3000; n++) {
      const items = Array.from({ length: rng.int(1, 8) }, () => item(names[rng.int(0, names.length - 1)]!, rng.int(1, 20_000)));
      const listed = items.reduce((x, i) => x + i.total_cents, 0);
      const cents = -Math.max(1, Math.round((listed * rng.int(70, 130)) / 100));
      const parts = proposeSplit(cents, items, byWords);
      if (!parts) continue;
      made++;
      expect(parts.reduce((x, p) => x + p.amount_cents, 0)).toBe(cents);
      expect(parts.every((p) => p.amount_cents < 0 && Number.isInteger(p.amount_cents))).toBe(true);
      expect(parts.flatMap((p) => p.items)).toHaveLength(items.length);
    }
    expect(made).toBeGreaterThan(1500);
    expect(shareOut(100, [1, 1, 1])).toEqual([34, 33, 33]);
  });
});

describe("on a charge", () => {
  let deps: CoreDeps;
  let n = 0;
  beforeEach(async () => {
    ({ deps } = await makeDeps(undefined));
    n = 0;
    await deps.db.run("INSERT INTO accounts (id, owner_id, name, type, tax_treatment, currency, feed, mask, created_at) VALUES ('card', (SELECT id FROM owners LIMIT 1), 'Harbor card', 'credit', 'none', 'USD', 'plaid', '4321', '2026-01-01T00:00:00Z')");
  });
  const charge = async (date: string, cents: number) => {
    const id = `t${n++}`;
    await deps.db.run(
      "INSERT INTO transactions (id, account_id, source, external_id, pending, posted_date, amount_cents, description_raw, merchant_raw, created_at, updated_at) VALUES (?, 'card', 'plaid', ?, 0, ?, ?, 'HEARTH AND PINE', 'Hearth and Pine', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
      [id, id, date, cents],
    );
    return id;
  };
  const receipt = (ref: string, on: string, total_cents: number, items: [string, number][]) =>
    saveReceipt(deps, { store: "Hearth and Pine", order_ref: ref, ordered_on: on, total_cents, items: items.map(([name, cents]) => ({ name, total_cents: cents })) });
  const split = async (id: string) => {
    const t = (await listTransactions(deps.db, { limit: 200 })).rows.find((r) => r.id === id);
    return t?.order?.suggested_split?.map((p) => [p.category_id, p.amount_cents]) ?? null;
  };

  it("is proposed once the receipt finds its charge, can be accepted, and undone", async () => {
    const id = await charge("2026-10-06", -3271);
    await receipt("R1", "2026-10-05", 3271, [["Skillet", 2000], ["Wool socks", 1000]]);
    expect(await split(id)).toEqual([["shopping.home", -2181], ["shopping.clothing", -1090]]);
    // Claude sees the same thing.
    expect((await orderCharges(deps.db, { show: "to_file" })).charges[0]!.order!.suggested_split).toHaveLength(2);

    const post = async (body: unknown) => createApp(deps).request(`/api/transactions/${id}/split`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const off = await post({ parts: [{ category_id: "shopping.home", amount_cents: -2181 }, { category_id: "shopping.clothing", amount_cents: -1000 }] });
    expect(off.status).toBe(400);
    expect((await post({ parts: [{ category_id: "shopping.home" }] })).status).toBe(400);
    const r = await post({ parts: [{ category_id: "shopping.home", amount_cents: -2181, note: "Skillet" }, { category_id: "shopping.clothing", amount_cents: -1090, note: "Wool socks" }] });
    expect(r.status).toBe(200);
    const { batch_id } = (await r.json()) as { batch_id: string };
    const parts = await deps.db.all<{ amount_cents: number }>("SELECT amount_cents FROM transactions WHERE parent_id = ? ORDER BY amount_cents", [id]);
    expect(parts.map((p) => p.amount_cents)).toEqual([-2181, -1090]);
    // Neither the split charge nor its parts are asked about again.
    expect((await listTransactions(deps.db, { limit: 50 })).rows.every((t) => !t.order?.suggested_split)).toBe(true);
    await undo(deps, batch_id);
    expect(await split(id)).toHaveLength(2);
  });

  it("files an item the way it was filed before", async () => {
    const alone = await charge("2026-09-06", -1500);
    await receipt("R0", "2026-09-05", 1500, [["Zyx 4000", 1500]]);
    await updateTransaction(deps, alone, { category_id: "entertainment.games" });
    const id = await charge("2026-10-06", -2500);
    await receipt("R1", "2026-10-05", 2500, [["Zyx 4000", 1500], ["Wool socks", 1000]]);
    expect(await split(id)).toEqual([["entertainment.games", -1500], ["shopping.clothing", -1000]]);
    // Corrected in a split: the next one follows it, over the item's own words.
    await splitTransaction(deps, id, [{ amount_cents: -1500, category_id: "shopping.electronics", note: "Zyx 4000" }, { amount_cents: -1000, category_id: "shopping.gifts", note: "Wool socks" }]);
    const next = await charge("2026-11-06", -2500);
    await receipt("R2", "2026-11-05", 2500, [["zyx 4000", 1500], ["Wool socks", 1000]]);
    expect(await split(next)).toEqual([["shopping.electronics", -1500], ["shopping.gifts", -1000]]);
  });

  it("stays quiet for an order paid in several charges that its items can't be told apart in", async () => {
    const a = await charge("2026-10-07", -4000);
    const b = await charge("2026-10-20", -2500);
    await receipt("R1", "2026-10-05", 6500, [["Skillet", 4100], ["Wool socks", 2000]]);
    await settle(deps);
    expect([await split(a), await split(b)]).toEqual([null, null]);
    expect((await listTransactions(deps.db, { limit: 5 })).rows[0]!.order).not.toBeNull();
  });
});
