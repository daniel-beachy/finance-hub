import type { SqlDriver } from "../db/driver.ts";
import type { CoreDeps } from "../deps.ts";
import type { ParsedOrderExport, ParsedRefund } from "./amazon.ts";
import { type MatchCharge, type MatchOrder, matchOrders, type OrderMatch } from "./match.ts";
import { type MatchReceipt, matchReceipts } from "./matchReceipts.ts";
import { type SplitCandidate, type SuggestedPart, suggestSplits } from "./split.ts";
import { addDays } from "../util/money.ts";

/** What was bought, as a charge or refund shows it. */
export interface TransactionOrder {
  order_id: string;
  store: string;
  /** The store's own order number. */
  order_ref: string;
  ordered_on: string;
  kind: "charge" | "refund";
  /** `likely` when a gift card paid an unknown part, or another order fit as well. */
  confidence: "exact" | "likely";
  order_total_cents: number;
  gift_card: boolean;
  /** Where it came from: the store's own order history, or one receipt. */
  source: "export" | "receipt";
  /** How many charges paid for the order, as far as they're known. */
  charges: number;
  /** Whether the items add up to this charge. A receipt's may leave out tax, or the order may have been charged in parts. */
  items_add_up: boolean;
  /** The charge's note is the one its receipt filled in. */
  in_note: boolean;
  /** The items this charge paid for. Empty for a refund whose item isn't known, and for a receipt that lists none. */
  items: OrderItemView[];
  /** Parts by category that add up to the charge, when its items are of more than one kind and it isn't split yet. A proposal, never applied by itself. */
  suggested_split: SuggestedPart[] | null;
}

export interface OrderItemView {
  name: string;
  department: string | null;
  quantity: number;
  /** With tax, shipping and discounts. */
  total_cents: number;
  shipped_on: string | null;
}

export interface SavedOrders {
  orders_added: number;
  orders_updated: number;
  items: number;
  refunds: number;
}

/** Save an export. An order it covers is replaced; orders it doesn't mention stay. */
export async function saveOrders(deps: Pick<CoreDeps, "db" | "newId" | "now">, parsed: ParsedOrderExport, documentId: string | null): Promise<SavedOrders> {
  const { db } = deps;
  const now = deps.now().toISOString();
  return db.transaction(async () => {
    const known = new Map((await db.all<{ id: string; order_ref: string; kind: string }>("SELECT id, order_ref, kind FROM orders WHERE store = ? OR merchant_key = ?", [parsed.store, parsed.merchant_key])).map((o) => [o.order_ref, o]));
    const result: SavedOrders = { orders_added: 0, orders_updated: 0, items: 0, refunds: 0 };
    // Matches point at items about to be replaced; settle works them out again.
    if (parsed.orders.length) await db.run("DELETE FROM order_matches WHERE order_id IN (SELECT id FROM orders WHERE source = 'export')");
    for (const o of parsed.orders) {
      const total = o.items.reduce((n, i) => n + i.total_cents, 0);
      const id = known.get(o.order_ref)?.id ?? deps.newId();
      if (known.has(o.order_ref)) result.orders_updated++;
      else result.orders_added++;
      await db.run(
        `INSERT INTO orders (id, store, merchant_key, order_ref, kind, ordered_on, card_mask, gift_card, total_cents, document_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET store = excluded.store, merchant_key = excluded.merchant_key, kind = excluded.kind, source = 'export', ordered_on = excluded.ordered_on, card_mask = excluded.card_mask, gift_card = excluded.gift_card,
           total_cents = excluded.total_cents, document_id = excluded.document_id, updated_at = excluded.updated_at`,
        [id, parsed.store, parsed.merchant_key, o.order_ref, o.kind, o.ordered_on, o.card_mask, o.gift_card ? 1 : 0, total, documentId, now],
      );
      known.set(o.order_ref, { id, order_ref: o.order_ref, kind: o.kind });
      await db.run("DELETE FROM order_items WHERE order_id = ?", [id]);
      for (const [line, i] of o.items.entries()) {
        await db.run(
          `INSERT INTO order_items (id, order_id, line, name, product_ref, department, quantity, total_cents, shipped_on, shipment)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [`${id}:${line}`, id, line, i.name, i.product_ref, i.department, i.quantity, i.total_cents, i.shipped_on, i.shipment],
        );
        result.items++;
      }
    }
    const refunds = async (list: ParsedRefund[] | null) => {
      const byOrder = new Map<string, ParsedRefund[]>();
      for (const r of list ?? []) byOrder.set(r.order_ref, [...(byOrder.get(r.order_ref) ?? []), r]);
      for (const [ref, rows] of byOrder) {
        const order = known.get(ref);
        if (!order) continue;
        await db.run("DELETE FROM order_refunds WHERE order_id = ?", [order.id]);
        for (const [line, r] of rows.entries()) {
          await db.run("INSERT INTO order_refunds (id, order_id, line, refunded_on, amount_cents, reason) VALUES (?, ?, ?, ?, ?, ?)", [
            `${order.id}:r${line}`, order.id, line, r.refunded_on, r.amount_cents, r.reason,
          ]);
          result.refunds++;
        }
      }
    };
    await refunds(parsed.refunds.retail);
    await refunds(parsed.refunds.digital);
    return result;
  });
}

function groupByOrder<T extends { order_id: string }>(rows: T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const list = out.get(row.order_id);
    if (list) list.push(row);
    else out.set(row.order_id, [row]);
  }
  return out;
}

const CHARGE_COLUMNS = "t.id, COALESCE(t.authorized_date, t.posted_date) AS date, t.amount_cents, a.mask AS card_mask, m.normalized_key AS merchant_key";
const CHARGE_TABLES = `transactions t JOIN accounts a ON a.id = t.account_id LEFT JOIN merchants m ON m.id = t.merchant_id
  WHERE t.removed_at IS NULL AND t.parent_id IS NULL AND t.pending = 0`;

type StoredOrder = MatchReceipt & { store: string; order_ref: string; source: "export" | "receipt" };

async function loadOrders(db: SqlDriver): Promise<StoredOrder[]> {
  const orders = await db.all<Omit<StoredOrder, "gift_card" | "items" | "refunds"> & { gift_card: number }>(
    "SELECT id, store, order_ref, source, merchant_key, kind, ordered_on, card_mask, gift_card, total_cents FROM orders ORDER BY id",
  );
  if (!orders.length) return [];
  const itemsOf = groupByOrder(await db.all<MatchOrder["items"][number] & { order_id: string }>("SELECT id, order_id, name, total_cents, shipped_on, shipment FROM order_items ORDER BY order_id, line"));
  const refundsOf = groupByOrder(await db.all<MatchOrder["refunds"][number] & { order_id: string }>("SELECT id, order_id, refunded_on, amount_cents FROM order_refunds ORDER BY order_id, line"));
  return orders.map((o) => ({ ...o, gift_card: o.gift_card === 1, items: itemsOf.get(o.id) ?? [], refunds: refundsOf.get(o.id) ?? [] }));
}

/** The charges at stores with an order history. */
async function storeCharges(db: SqlDriver, orders: StoredOrder[]): Promise<MatchCharge[]> {
  const keys = [...new Set(orders.map((o) => o.merchant_key))];
  if (!keys.length) return [];
  return db.all<MatchCharge>(
    `SELECT ${CHARGE_COLUMNS} FROM ${CHARGE_TABLES} AND (${keys.map(() => "(m.normalized_key = ? OR m.normalized_key LIKE ?)").join(" OR ")}) ORDER BY t.posted_date, t.id`,
    keys.flatMap((k) => [k, `${k} %`]),
  );
}

/** Any charge or refund around the time of a receipt, except transfers and what an order history already explains. */
async function receiptCharges(db: SqlDriver, receipts: StoredOrder[], explained: Set<string>): Promise<MatchCharge[]> {
  if (!receipts.length) return [];
  const days = receipts.flatMap((r) => [r.ordered_on, ...r.items.flatMap((i) => i.shipped_on ?? []), ...r.refunds.map((x) => x.refunded_on)]).sort();
  const rows = await db.all<MatchCharge>(
    `SELECT ${CHARGE_COLUMNS} FROM ${CHARGE_TABLES} AND t.transfer_group_id IS NULL
       AND (t.posted_date BETWEEN ? AND ? OR t.id IN (SELECT transaction_id FROM receipt_links)) ORDER BY t.posted_date, t.id`,
    [addDays(days[0]!, -5), addDays(days.at(-1)!, 45)],
  );
  return rows.filter((c) => !explained.has(c.id));
}

/** The note a receipt puts on its charge: what was bought, on one line. Store text can't call Claude, so "@" is taken out. */
function noteFor(order: StoredOrder, m: OrderMatch, charges: number): string | null {
  if (order.source !== "receipt" || m.confidence !== "exact") return null;
  const names = order.items.filter((i) => m.item_ids.includes(i.id)).map((i) => (i.name.length > 60 ? `${i.name.slice(0, 59).trimEnd()}…` : i.name));
  const list = names.length ? `${names.slice(0, 4).join("; ")}${names.length > 4 ? ` and ${names.length - 4} more` : ""}` : `${order.store} order ${order.order_ref}`;
  const shared = m.kind === "charge" && charges > 1 && names.length === order.items.length;
  return `${m.kind === "refund" ? "Refund: " : shared ? "Part of: " : ""}${list}`.replace(/@/g, "");
}

/**
 * Work out again which order explains which charge, and keep each receipt's
 * note on its charge. Writes only when something differs. Returns how many
 * charges are explained. An empty note is filled once, when the match is made;
 * a note anyone wrote or changed is never touched.
 */
export async function refreshOrderMatches(db: SqlDriver): Promise<number> {
  const all = await loadOrders(db);
  const byId = new Map(all.map((o) => [o.id, o]));
  const history = all.filter((o) => o.source === "export");
  const receipts = all.filter((o) => o.source === "receipt");
  const links = await db.all<{ order_id: string; transaction_id: string }>("SELECT order_id, transaction_id FROM receipt_links");
  // A person's answer about a receipt comes before what an order history would say about the same charge.
  const answered = new Set(links.filter((l) => byId.get(l.order_id)?.source === "receipt").map((l) => l.transaction_id));
  const known = matchOrders((await storeCharges(db, history)).filter((c) => !answered.has(c.id)), history);
  const found = matchReceipts(await receiptCharges(db, receipts, new Set(known.map((m) => m.transaction_id))), receipts, links);

  const paid = new Map<string, number>();
  for (const m of found.matches) if (m.kind === "charge") paid.set(m.order_id, (paid.get(m.order_id) ?? 0) + 1);
  const rows = [...known, ...found.matches]
    .map((m) => ({ ...m, item_ids: JSON.stringify(m.item_ids), note: noteFor(byId.get(m.order_id)!, m, paid.get(m.order_id) ?? 1) }))
    .sort((a, b) => (a.transaction_id < b.transaction_id ? -1 : 1));
  type Stored = Omit<(typeof rows)[number], "note"> & { note: string | null; now: string | null };
  const before = new Map(
    (
      await db.all<Stored>("SELECT om.transaction_id, om.order_id, om.kind, om.confidence, om.item_ids, om.note, t.note AS now FROM order_matches om JOIN transactions t ON t.id = om.transaction_id")
    ).map((m) => [m.transaction_id, m]),
  );
  const key = (m: Pick<Stored, "order_id" | "kind" | "confidence" | "item_ids" | "note">) => [m.order_id, m.kind, m.confidence, m.item_ids, m.note].join("\t");
  const wanted = new Set(rows.map((r) => r.transaction_id));
  const stale = [...before.values()].filter((m) => !wanted.has(m.transaction_id));
  /** What goes in `order_matches.note`: null when the note on the charge isn't the match's. */
  const next: (typeof rows)[number][] = [];
  const notes: [id: string, note: string | null][] = [];
  const current = new Map(
    (rows.some((r) => r.note) ? await db.all<{ id: string; note: string | null }>("SELECT id, note FROM transactions WHERE note IS NOT NULL OR is_split_parent = 1") : []).map((t) => [t.id, t.note]),
  );
  for (const r of rows) {
    const old = before.get(r.transaction_id);
    const mine = old?.note != null && old.note === old.now;
    // Filled before for this order and since cleared or rewritten: leave it so.
    const fresh = !old || old.order_id !== r.order_id || old.confidence !== r.confidence;
    const free = mine || (fresh && !current.get(r.transaction_id)?.trim() && !(current.has(r.transaction_id) && current.get(r.transaction_id) === null));
    const note = r.note && free ? r.note : null;
    if (mine && note !== old.note) notes.push([r.transaction_id, note]);
    else if (!mine && note) notes.push([r.transaction_id, note]);
    next.push({ ...r, note: note ?? (old?.order_id === r.order_id && old.note !== null && r.note ? old.note : null) });
  }
  for (const m of stale) if (m.note !== null && m.note === m.now) notes.push([m.transaction_id, null]);

  const rivals = found.rivals;
  const rivalKey = (r: { order_id: string; transaction_id: string }) => `${r.order_id}|${r.transaction_id}`;
  const rivalsBefore = await db.all<{ order_id: string; transaction_id: string }>("SELECT order_id, transaction_id FROM receipt_rivals");
  const sameRivals = rivalsBefore.length === rivals.length && new Set([...rivalsBefore, ...rivals].map(rivalKey)).size === rivals.length;
  const sameMatches = !stale.length && next.every((r) => before.has(r.transaction_id) && key(before.get(r.transaction_id)!) === key(r));
  if (sameMatches && sameRivals && !notes.length) return next.length;
  await db.transaction(async () => {
    if (!sameMatches) {
      await db.run("DELETE FROM order_matches");
      for (const m of next) {
        await db.run("INSERT INTO order_matches (transaction_id, order_id, kind, confidence, item_ids, note) VALUES (?, ?, ?, ?, ?, ?)", [m.transaction_id, m.order_id, m.kind, m.confidence, m.item_ids, m.note]);
      }
    }
    if (!sameRivals) {
      await db.run("DELETE FROM receipt_rivals");
      for (const r of rivals) await db.run("INSERT INTO receipt_rivals (order_id, transaction_id) VALUES (?, ?)", [r.order_id, r.transaction_id]);
    }
    for (const [id, note] of notes) await db.run("UPDATE transactions SET note = ? WHERE id = ?", [note, id]);
  });
  return next.length;
}

/** Take away what was worked out from an order before the order itself goes: its matches, and the notes they filled. */
export async function releaseOrder(db: SqlDriver, orderId: string): Promise<void> {
  await db.run("UPDATE transactions SET note = NULL WHERE EXISTS (SELECT 1 FROM order_matches om WHERE om.transaction_id = transactions.id AND om.order_id = ? AND om.note = transactions.note)", [orderId]);
  await db.run("DELETE FROM order_matches WHERE order_id = ?", [orderId]);
  await db.run("DELETE FROM receipt_rivals WHERE order_id = ?", [orderId]);
}

/** The order behind each of these transactions. A split charge's parts share their original's order. */
export async function ordersFor(db: SqlDriver, transactionIds: string[]): Promise<Map<string, TransactionOrder>> {
  const out = new Map<string, TransactionOrder>();
  const splittable: SplitCandidate[] = [];
  for (let at = 0; at < transactionIds.length; at += 400) {
    const ids = transactionIds.slice(at, at + 400);
    const rows = await db.all<Omit<TransactionOrder, "items" | "gift_card" | "items_add_up" | "in_note" | "suggested_split"> & { transaction_id: string; gift_card: number; item_ids: string; in_note: number; amount_cents: number; category_id: string | null; whole: number }>(
      `SELECT t.id AS transaction_id, om.order_id, o.store, o.order_ref, o.ordered_on, om.kind, om.confidence, o.total_cents AS order_total_cents, o.gift_card, om.item_ids, o.source,
         (SELECT COUNT(*) FROM order_matches x WHERE x.order_id = om.order_id AND x.kind = 'charge') AS charges,
         (om.note IS NOT NULL AND om.note = t.note) AS in_note, p.amount_cents, t.category_id,
         (t.parent_id IS NULL AND t.is_split_parent = 0 AND t.transfer_group_id IS NULL) AS whole
       FROM transactions t JOIN order_matches om ON om.transaction_id = COALESCE(t.parent_id, t.id) JOIN orders o ON o.id = om.order_id
         JOIN transactions p ON p.id = om.transaction_id
       WHERE t.id IN (${ids.map(() => "?").join(",")})`,
      ids,
    );
    if (!rows.length) continue;
    const orderIds = [...new Set(rows.map((r) => r.order_id))];
    const items = new Map(
      (
        await db.all<OrderItemView & { id: string }>(
          `SELECT id, name, department, quantity, total_cents, shipped_on FROM order_items WHERE order_id IN (${orderIds.map(() => "?").join(",")})`,
          orderIds,
        )
      ).map(({ id, ...item }) => [id, item]),
    );
    for (const { transaction_id, item_ids, gift_card, in_note, amount_cents, category_id, whole, ...r } of rows) {
      const bought = (JSON.parse(item_ids) as string[]).flatMap((id) => items.get(id) ?? []).sort((a, b) => b.total_cents - a.total_cents);
      const add_up = bought.reduce((n, i) => n + i.total_cents, 0) === Math.abs(amount_cents);
      // Paid in several charges, the items only say what this one bought when they add up to it.
      if (whole && r.kind === "charge" && r.confidence === "exact" && (add_up || r.charges === 1)) splittable.push({ transaction_id, amount_cents, category_id, items: bought });
      out.set(transaction_id, {
        ...r,
        gift_card: gift_card === 1,
        items_add_up: add_up,
        in_note: in_note === 1,
        items: bought,
        suggested_split: null,
      });
    }
  }
  for (const [id, parts] of await suggestSplits(db, splittable)) out.get(id)!.suggested_split = parts;
  return out;
}

/** For charges in Review: the receipts each could be for, and how many other charges fit as well. */
export interface PossibleReceipt {
  order_id: string;
  store: string;
  ordered_on: string;
  total_cents: number;
  items: string[];
  other_charges: number;
}

export async function possibleReceiptsFor(db: SqlDriver, transactionIds: string[]): Promise<Map<string, PossibleReceipt[]>> {
  const out = new Map<string, PossibleReceipt[]>();
  for (let at = 0; at < transactionIds.length; at += 400) {
    const ids = transactionIds.slice(at, at + 400);
    const rows = await db.all<Omit<PossibleReceipt, "items"> & { transaction_id: string; items: string }>(
      `SELECT v.transaction_id, o.id AS order_id, o.store, o.ordered_on, o.total_cents,
         (SELECT COUNT(*) FROM receipt_rivals x WHERE x.order_id = o.id) - 1 AS other_charges,
         (SELECT json_group_array(name) FROM (SELECT name FROM order_items i WHERE i.order_id = o.id ORDER BY line)) AS items
       FROM receipt_rivals v JOIN orders o ON o.id = v.order_id WHERE v.transaction_id IN (${ids.map(() => "?").join(",")}) ORDER BY o.ordered_on, o.id`,
      ids,
    );
    for (const { transaction_id, items, ...r } of rows) out.set(transaction_id, [...(out.get(transaction_id) ?? []), { ...r, items: JSON.parse(items) as string[] }]);
  }
  return out;
}

export interface OrderSearch {
  text?: string;
  from?: string;
  to?: string;
  limit?: number;
}

/** Search what was bought, newest first, matched to a charge or not. */
export async function findOrderItems(db: SqlDriver, opts: OrderSearch = {}) {
  const where = ["1 = 1"];
  const params: string[] = [];
  for (const word of opts.text?.trim().split(/\s+/).filter(Boolean) ?? []) {
    where.push("(i.name LIKE ? ESCAPE '\\' OR i.department LIKE ? ESCAPE '\\')");
    const like = `%${word.replace(/[\\%_]/g, "\\$&")}%`;
    params.push(like, like);
  }
  if (opts.from) {
    where.push("o.ordered_on >= ?");
    params.push(opts.from);
  }
  if (opts.to) {
    where.push("o.ordered_on <= ?");
    params.push(opts.to);
  }
  const clause = where.join(" AND ");
  const totals = await db.all<{ n: number; cents: number | null }>(`SELECT COUNT(*) AS n, SUM(i.total_cents) AS cents FROM order_items i JOIN orders o ON o.id = i.order_id WHERE ${clause}`, params);
  const items = await db.all(
    `SELECT o.store, o.order_ref, o.ordered_on, i.name, i.department, i.quantity, i.total_cents, i.shipped_on, o.card_mask, o.gift_card,
       (SELECT SUM(amount_cents) FROM order_refunds r WHERE r.order_id = o.id) AS order_refunded_cents,
       (SELECT om.transaction_id FROM order_matches om WHERE om.order_id = o.id AND om.kind = 'charge' AND om.item_ids LIKE '%"' || i.id || '"%' LIMIT 1) AS transaction_id
     FROM order_items i JOIN orders o ON o.id = i.order_id WHERE ${clause} ORDER BY o.ordered_on DESC, o.id, i.line LIMIT ?`,
    [...params, Math.min(Math.max(opts.limit ?? 50, 1), 200)],
  );
  return { total: totals[0]?.n ?? 0, total_cents: totals[0]?.cents ?? 0, returned: items.length, items };
}

/** How many of a store's charges have an order behind them, for the cards its orders name. Only stores with an order history: a few receipts say nothing about the rest. */
export async function orderCoverage(db: SqlDriver) {
  return db.all<{ store: string; orders: number; first_order: string; last_order: string; charges: number; exact: number; likely: number }>(
    `SELECT o.store, COUNT(DISTINCT o.id) AS orders, MIN(o.ordered_on) AS first_order, MAX(o.ordered_on) AS last_order,
       (SELECT COUNT(*) FROM transactions t JOIN accounts a ON a.id = t.account_id JOIN merchants m ON m.id = t.merchant_id
         WHERE t.removed_at IS NULL AND t.parent_id IS NULL AND t.pending = 0 AND (m.normalized_key = o.merchant_key OR m.normalized_key LIKE o.merchant_key || ' %')
           AND a.mask IN (SELECT card_mask FROM orders WHERE store = o.store)) AS charges,
       (SELECT COUNT(*) FROM order_matches om JOIN orders x ON x.id = om.order_id WHERE x.store = o.store AND om.confidence = 'exact') AS exact,
       (SELECT COUNT(*) FROM order_matches om JOIN orders x ON x.id = om.order_id WHERE x.store = o.store AND om.confidence = 'likely') AS likely
     FROM orders o WHERE o.source = 'export' GROUP BY o.store`,
  );
}
