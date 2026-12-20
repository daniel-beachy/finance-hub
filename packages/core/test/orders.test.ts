import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  AMAZON_FILES,
  type AmazonFile,
  type CoreDeps,
  type DocumentStore,
  findOrderItems,
  type InboxFile,
  importOrderExport,
  listTransactions,
  manualTasks,
  type MatchCharge,
  type MatchOrder,
  matchOrders,
  orderCharges,
  orderCoverage,
  parseAmazonExport,
  processInbox,
  setAlwaysReview,
  settle,
  splitTransaction,
} from "../src/index.ts";
import { makeDeps } from "./helpers.ts";

const ROOT = join(import.meta.dirname, "fixtures/amazon-orders");
const read = (name: AmazonFile) => readFileSync(join(ROOT, /Refund Details/.test(name) ? "Your Returns & Refunds" : "Your Amazon Orders", name), "utf8");
const FILES = Object.fromEntries(AMAZON_FILES.map((n) => [n, read(n)])) as Record<AmazonFile, string>;

describe("Amazon export", () => {
  const parsed = parseAmazonExport(FILES);
  const order = (ref: string) => parsed.orders.find((o) => o.order_ref === ref)!;

  it("reads items, shipments, the card and gift cards", () => {
    expect(order("111-0000001-0000001")).toMatchObject({ kind: "retail", card_mask: "4321", gift_card: false, ordered_on: "2026-09-01" });
    expect(order("111-0000001-0000001").items.map((i) => [i.total_cents, i.shipment])).toEqual([[2522, 0], [999, 0]]);
    expect(order("111-0000002-0000002").items.map((i) => i.shipment)).toEqual([0, 1]);
    expect(order("111-0000003-0000003")).toMatchObject({ card_mask: "4321", gift_card: true });
    expect(order("111-0000004-0000004")).toMatchObject({ card_mask: null, gift_card: true });
    expect(order("111-0000006-0000006").items[0]).toMatchObject({ name: 'Standing desk, "Summit" 60 in, oak', total_cents: 104_900 });
  });

  it("leaves out cancelled items and free downloads, and adds a digital order's tax to its price", () => {
    expect(order("111-0000005-0000005")).toBeUndefined();
    expect(order("D01-0000003-0000003")).toBeUndefined();
    expect(order("D01-0000001-0000001").items).toMatchObject([{ name: "Prime Monthly Fee", total_cents: 815 }]);
    expect(parsed.refunds.digital).toEqual([{ order_ref: "D01-0000002-0000002", refunded_on: "2026-09-18", amount_cents: 815, reason: "Unwanted" }]);
  });

  it("never returns addresses, gift messages, serial numbers or tracking numbers", () => {
    const text = JSON.stringify(parsed);
    for (const secret of ["SECRET", "Main St", "Robin", "Alex"]) expect(text).not.toContain(secret);
  });

  it("says which column is missing when the format changes", () => {
    expect(() => parseAmazonExport({ "Order History.csv": "Order ID,Order Date\n1,2026-01-01\n" })).toThrow(/Product Name/);
  });
});

describe("matching", () => {
  const charge = (id: string, date: string, cents: number, o: Partial<MatchCharge> = {}): MatchCharge => ({ id, date, amount_cents: cents, card_mask: "4321", merchant_key: "AMAZON", ...o });
  let n = 0;
  const order = (id: string, on: string, items: [name: string, cents: number, shipped: string, shipment?: number][], o: Partial<MatchOrder> = {}): MatchOrder => ({
    id, merchant_key: "AMAZON", kind: "retail", ordered_on: on, card_mask: "4321", gift_card: false, refunds: [],
    items: items.map(([name, total_cents, shipped_on, shipment = 0]) => ({ id: `${id}-${n++}`, name, total_cents, shipped_on, shipment })),
    ...o,
  });
  const brief = (c: MatchCharge[], o: MatchOrder[]) => Object.fromEntries(matchOrders(c, o).map((m) => [m.transaction_id, [m.order_id, m.confidence, m.item_ids.length]]));

  it("matches a shipment, a whole order and separate shipments", () => {
    const two = order("A", "2026-09-10", [["lamp", 4250, "2026-09-11", 0], ["socks", 1800, "2026-09-14", 1]]);
    expect(brief([charge("1", "2026-09-11", -4250), charge("2", "2026-09-14", -1800)], [two])).toEqual({ 1: ["A", "exact", 1], 2: ["A", "exact", 1] });
    expect(brief([charge("3", "2026-09-11", -6050)], [two])).toEqual({ 3: ["A", "exact", 2] });
  });

  it("never matches another card, another store, or a charge before the order or long after", () => {
    const o = order("A", "2026-09-10", [["lamp", 4250, "2026-09-11"]]);
    expect(brief([charge("card", "2026-09-11", -4250, { card_mask: "9999" })], [o])).toEqual({});
    expect(brief([charge("store", "2026-09-11", -4250, { merchant_key: "AMAZONIA CAFE" })], [o])).toEqual({});
    expect(brief([charge("early", "2026-09-08", -4250)], [o])).toEqual({});
    expect(brief([charge("late", "2026-09-17", -4250)], [o])).toEqual({});
  });

  it("uses each item once, so two equal charges need two orders", () => {
    const a = order("A", "2026-09-10", [["lamp", 999, "2026-09-11"]]);
    expect(Object.keys(brief([charge("1", "2026-09-11", -999), charge("2", "2026-09-12", -999)], [a]))).toEqual(["1"]);
  });

  it("calls it likely when different orders fit equally well, and exact when they're the same thing", () => {
    const a = order("A", "2026-09-10", [["lamp", 999, "2026-09-11"]]);
    const b = order("B", "2026-09-10", [["socks", 999, "2026-09-11"]]);
    expect(brief([charge("1", "2026-09-11", -999)], [a, b])["1"]![1]).toBe("likely");
    const c = order("C", "2026-09-10", [["lamp", 999, "2026-09-11"]]);
    expect(brief([charge("1", "2026-09-11", -999)], [a, c])["1"]![1]).toBe("exact");
  });

  it("prefers a whole shipment to one item of a bigger one", () => {
    const big = order("A", "2026-09-10", [["kettle", 2999, "2026-09-11"], ["mug", 998, "2026-09-11"]]);
    const own = order("B", "2026-09-10", [["scale", 2999, "2026-09-12"]]);
    expect(brief([charge("1", "2026-09-11", -2999)], [big, own])).toEqual({ 1: ["B", "exact", 1] });
  });

  it("claims a part-gift-card order only when it's the one order and the one charge that fit", () => {
    const gift = (id: string) => order(id, "2026-09-20", [["game", 3995, "2026-09-21"]], { gift_card: true });
    expect(brief([charge("1", "2026-09-21", -2000)], [gift("A")])).toEqual({ 1: ["A", "likely", 1] });
    expect(brief([charge("1", "2026-09-21", -2000)], [gift("A"), gift("B")])).toEqual({});
    expect(brief([charge("1", "2026-09-21", -2000), charge("2", "2026-09-21", -1500)], [gift("A")])).toEqual({});
    expect(brief([charge("1", "2026-09-21", -5000)], [gift("A")])).toEqual({});
    // No gift card: a smaller charge proves nothing.
    expect(brief([charge("1", "2026-09-21", -2000)], [order("C", "2026-09-20", [["game", 3995, "2026-09-21"]])])).toEqual({});
  });

  it("matches refunds by amount and date, on cards the store's orders used", () => {
    const o = order("A", "2026-10-01", [["desk", 5000, "2026-10-02"], ["mat", 1500, "2026-10-02"]], { refunds: [{ id: "r", refunded_on: "2026-10-09", amount_cents: 1500 }] });
    expect(brief([charge("1", "2026-10-10", 1500), charge("2", "2026-10-10", 1500, { card_mask: "9999" }), charge("3", "2026-11-10", 1500)], [o])).toEqual({ 1: ["A", "exact", 1] });
  });

  it("gives the same answer whatever order things come in", () => {
    const orders = [order("A", "2026-09-10", [["lamp", 999, "2026-09-11"]]), order("B", "2026-09-12", [["socks", 999, "2026-09-13"]]), order("C", "2026-09-10", [["mug", 999, "2026-09-12"]])];
    const charges = [charge("1", "2026-09-11", -999), charge("2", "2026-09-13", -999), charge("3", "2026-09-12", -999)];
    expect(brief([...charges].reverse(), [...orders].reverse())).toEqual(brief(charges, orders));
  });
});

describe("importing an export", () => {
  let deps: CoreDeps;
  let saved: Map<string, Uint8Array>;
  const bytes = (s: string) => new TextEncoder().encode(s);
  const tx = async (id: string, date: string, cents: number, description = "AMAZON MKTPL*AB12CD34E", account = "card") => {
    await deps.db.run(
      `INSERT INTO transactions (id, account_id, source, external_id, posted_date, amount_cents, description_raw, created_at, updated_at)
       VALUES (?, ?, 'file', ?, ?, ?, ?, '2026-10-01', '2026-10-01')`,
      [id, account, id, date, cents, description],
    );
  };
  beforeEach(async () => {
    ({ deps } = await makeDeps(undefined));
    saved = new Map();
    deps.documents = {
      pages: async () => [],
      save: async (path, b) => {
        saved.set(path, b);
        return path;
      },
      read: async (path) => saved.get(path)!,
    } satisfies DocumentStore;
    await deps.db.run("INSERT INTO connections (id, source, institution_name, status, created_at) VALUES ('c', 'file', 'Bank', 'ok', '2026-01-01')");
    for (const [id, mask] of [["card", "4321"], ["other", "9999"]] as const) {
      await deps.db.run(
        "INSERT INTO accounts (id, connection_id, owner_id, name, mask, type, tax_treatment, feed, created_at) VALUES (?, 'c', 'owner-1', ?, ?, 'credit', 'none', 'file', '2026-01-01')",
        [id, id, mask],
      );
    }
    await tx("board", "2026-09-03", -3521);
    await tx("lamp", "2026-09-12", -4250);
    await tx("game", "2026-09-22", -2500);
    await tx("prime", "2026-09-16", -815, "AMAZON PRIME*XY12ZW34V");
    await tx("primeback", "2026-09-19", 815, "AMAZON PRIME PMTS");
    await tx("desk", "2026-10-03", -104_900);
    await tx("deskback", "2026-10-11", 104_900, "AMAZON MKTPLACE PMTS");
    await tx("theirs", "2026-09-12", -4250, "AMAZON MKTPL*ZZ99YY88X", "other");
  });
  const run = () => importOrderExport(deps, { name: "Your Orders.zip", bytes: bytes("zip") }, FILES);

  it("keeps the original, explains the charges, and does nothing the second time", async () => {
    const out = await run();
    expect(out).toMatchObject({ status: "imported", kind: "order_history", orders: { orders_added: 7, orders_updated: 0, charges_matched: 7 } });
    expect([...saved.keys()][0]).toMatch(/^orders\/2026\/Amazon orders to 2026-10-01 /);
    const { rows } = await listTransactions(deps.db, { limit: 50 });
    const by = Object.fromEntries(rows.map((r) => [r.id, r.order && [r.order.kind, r.order.confidence, r.order.items.map((i) => i.name)]]));
    expect(by).toEqual({
      board: ["charge", "exact", ["Walnut cutting board, large", "Silicone spatula set"]],
      lamp: ["charge", "exact", ["Desk lamp, matte black"]],
      game: ["charge", "likely", ["Board game: Harbor Lights"]],
      prime: ["charge", "exact", ["Prime Monthly Fee"]],
      primeback: ["refund", "exact", ["Prime Monthly Fee"]],
      desk: ["charge", "exact", ['Standing desk, "Summit" 60 in, oak']],
      deskback: ["refund", "exact", ['Standing desk, "Summit" 60 in, oak']],
      theirs: null,
    });
    expect((await run()).status).toBe("duplicate");
    const dump = JSON.stringify(await Promise.all(["orders", "order_items", "order_refunds", "documents"].map((t) => deps.db.all(`SELECT * FROM ${t}`))));
    for (const secret of ["SECRET", "Main St", "Robin"]) expect(dump).not.toContain(secret);
  });

  it("replaces orders a newer export covers and keeps the rest", async () => {
    await run();
    const newer = FILES["Order History.csv"].split("\n").filter((l, i) => i === 0 || l.includes("111-0000001-0000001")).join("\n");
    const out = await importOrderExport(deps, { name: "new.zip", bytes: bytes("newer") }, { "Order History.csv": newer });
    expect(out).toMatchObject({ orders: { orders_added: 0, orders_updated: 1, charges_matched: 7 } });
    expect(await deps.db.all("SELECT COUNT(*) AS n FROM order_refunds")).toEqual([{ n: 2 }]);
  });

  it("finds charges by what was bought, through a split too", async () => {
    await run();
    expect((await listTransactions(deps.db, { q: "spatula" })).rows.map((r) => r.id)).toEqual(["board"]);
    const { children } = await splitTransaction(deps, "board", [{ amount_cents: -2522, category_id: "shopping.home" }, { amount_cents: -999, category_id: "shopping.general" }]);
    const found = await listTransactions(deps.db, { q: "spatula" });
    expect(found.rows.map((r) => r.id).sort()).toEqual([...children].sort());
    expect(found.rows[0]!.order?.items).toHaveLength(2);
    expect(await findOrderItems(deps.db, { text: "desk oak" })).toMatchObject({ total: 1, items: [{ transaction_id: "desk", order_refunded_cents: 104_900 }] });
  });

  it("lists what to file and what has no order", async () => {
    await run();
    const file = await orderCharges(deps.db, { show: "to_file" });
    expect(file.total).toBe(7);
    await splitTransaction(deps, "board", [{ amount_cents: -2522, category_id: "shopping.home" }, { amount_cents: -999, category_id: "shopping.general" }]);
    await deps.db.run("UPDATE transactions SET category_source = 'claude' WHERE id = 'lamp'");
    expect((await orderCharges(deps.db, { show: "to_file" })).charges.map((c) => c.id).sort()).toEqual(["desk", "deskback", "game", "prime", "primeback"]);
    expect((await orderCharges(deps.db, { show: "unexplained" })).charges.map((c) => c.id)).toEqual(["theirs"]);
    expect(await orderCoverage(deps.db)).toMatchObject([{ store: "Amazon", charges: 7, exact: 6, likely: 1 }]);
  });

  it("offers nearby orders as hints when nothing matches", async () => {
    await tx("odd", "2026-09-15", -1111);
    await run();
    const odd = (await orderCharges(deps.db, { show: "unexplained" })).charges.find((c) => c.id === "odd")!;
    expect(odd.order).toBeNull();
    expect(odd.possible_orders).toMatchObject([{ order_ref: "111-0000002-0000002", items: ["Trail running socks, 3 pair"] }]);
  });

  it("stops asking Dan about an always-ask charge once its order is known", async () => {
    await deps.db.run("INSERT INTO settings (key, value) VALUES ('review_since', '\"2026-01-01\"') ON CONFLICT(key) DO UPDATE SET value = excluded.value");
    await settle(deps);
    await setAlwaysReview(deps.db, "AMAZON", "Amazon", true);
    const asked = async () => (await deps.db.all<{ id: string }>("SELECT id FROM transactions WHERE review_reasons LIKE '%asked%' ORDER BY id")).map((r) => r.id);
    expect(await asked()).toEqual(["board", "desk", "game", "lamp", "theirs"]);
    await run();
    expect(await asked()).toEqual(["game", "theirs"]);
  });

  it("asks for a new export once the last is a quarter old and new charges need it", async () => {
    const task = async (today: string) => (await manualTasks(deps.db, today)).find((t) => t.id === "order_history");
    expect(await task("2026-11-10")).toBeUndefined();
    await run();
    expect(await task("2026-11-10")).toMatchObject({ status: "ok", next_due: "2027-02-08" });
    expect(await task("2027-03-01")).toMatchObject({ status: "ok" });
    await tx("new", "2026-12-20", -1200);
    await tx("new-theirs", "2026-12-20", -1300, "AMAZON MKTPL*QQ11WW22E", "other");
    await settle(deps);
    expect(await task("2027-03-01")).toMatchObject({ status: "due", due_since: "2027-02-08", why: expect.stringMatching(/^1 Amazon charge since/) });
  });

  it("previews without keeping anything, and reads the CSV alone from the inbox", async () => {
    expect((await importOrderExport(deps, { name: "x.zip", bytes: bytes("zip") }, FILES, { dryRun: true })).status).toBe("would_import");
    expect(saved.size).toBe(0);
    let waiting: InboxFile[] = [{ name: "Order History.csv", bytes: bytes(FILES["Order History.csv"]) }];
    deps.inbox = {
      list: async () => waiting,
      put: async (name) => name,
      archive: async () => {},
      discard: async () => {
        waiting = [];
      },
    };
    expect(await processInbox(deps)).toMatchObject([{ status: "document", document: { status: "imported", kind: "order_history" } }]);
    expect(waiting).toEqual([]);
  });
});
