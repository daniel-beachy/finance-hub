import type { SqlDriver } from "../db/driver.ts";
import type { CoreDeps } from "../deps.ts";
import type { ParsedOrderExport, ParsedRefund } from "./amazon.ts";
import { type MatchCharge, type MatchOrder, matchOrders } from "./match.ts";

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
  /** The items this charge paid for. Empty for a refund whose item the export doesn't say. */
  items: OrderItemView[];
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
    const known = new Map((await db.all<{ id: string; order_ref: string; kind: string }>("SELECT id, order_ref, kind FROM orders WHERE store = ?", [parsed.store])).map((o) => [o.order_ref, o]));
    const result: SavedOrders = { orders_added: 0, orders_updated: 0, items: 0, refunds: 0 };
    // Matches point at items about to be replaced; settle works them out again.
    if (parsed.orders.length) await db.run("DELETE FROM order_matches");
    for (const o of parsed.orders) {
      const total = o.items.reduce((n, i) => n + i.total_cents, 0);
      const id = known.get(o.order_ref)?.id ?? deps.newId();
      if (known.has(o.order_ref)) result.orders_updated++;
      else result.orders_added++;
      await db.run(
        `INSERT INTO orders (id, store, merchant_key, order_ref, kind, ordered_on, card_mask, gift_card, total_cents, document_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET ordered_on = excluded.ordered_on, card_mask = excluded.card_mask, gift_card = excluded.gift_card,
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

/** Everything the matcher needs: the charges at stores with orders, and the orders. */
async function matchInputs(db: SqlDriver): Promise<{ charges: MatchCharge[]; orders: MatchOrder[] }> {
  const orders = await db.all<Omit<MatchOrder, "gift_card" | "items" | "refunds"> & { gift_card: number }>(
    "SELECT id, merchant_key, kind, ordered_on, card_mask, gift_card FROM orders ORDER BY id",
  );
  if (!orders.length) return { charges: [], orders: [] };
  const items = await db.all<MatchOrder["items"][number] & { order_id: string }>("SELECT id, order_id, name, total_cents, shipped_on, shipment FROM order_items ORDER BY order_id, line");
  const refunds = await db.all<MatchOrder["refunds"][number] & { order_id: string }>("SELECT id, order_id, refunded_on, amount_cents FROM order_refunds ORDER BY order_id, line");
  const itemsOf = groupByOrder(items);
  const refundsOf = groupByOrder(refunds);
  const keys = [...new Set(orders.map((o) => o.merchant_key))];
  const charges = await db.all<MatchCharge>(
    `SELECT t.id, COALESCE(t.authorized_date, t.posted_date) AS date, t.amount_cents, a.mask AS card_mask, m.normalized_key AS merchant_key
     FROM transactions t JOIN accounts a ON a.id = t.account_id JOIN merchants m ON m.id = t.merchant_id
     WHERE t.removed_at IS NULL AND t.parent_id IS NULL AND t.pending = 0
       AND (${keys.map(() => "(m.normalized_key = ? OR m.normalized_key LIKE ?)").join(" OR ")})
     ORDER BY t.posted_date, t.id`,
    keys.flatMap((k) => [k, `${k} %`]),
  );
  return {
    charges,
    orders: orders.map((o) => ({ ...o, gift_card: o.gift_card === 1, items: itemsOf.get(o.id) ?? [], refunds: refundsOf.get(o.id) ?? [] })),
  };
}

/** Work out again which order explains which charge. Writes only when something differs. Returns how many charges are explained. */
export async function refreshOrderMatches(db: SqlDriver): Promise<number> {
  const { charges, orders } = await matchInputs(db);
  const rows = matchOrders(charges, orders)
    .map((m) => ({ ...m, item_ids: JSON.stringify(m.item_ids) }))
    .sort((a, b) => (a.transaction_id < b.transaction_id ? -1 : 1));
  const before = await db.all<(typeof rows)[number]>("SELECT transaction_id, order_id, kind, confidence, item_ids FROM order_matches ORDER BY transaction_id");
  const key = (m: (typeof rows)[number]) => [m.transaction_id, m.order_id, m.kind, m.confidence, m.item_ids].join("\t");
  if (rows.length === before.length && rows.every((r, i) => key(r) === key(before[i]!))) return rows.length;
  await db.transaction(async () => {
    await db.run("DELETE FROM order_matches");
    for (const m of rows) {
      await db.run("INSERT INTO order_matches (transaction_id, order_id, kind, confidence, item_ids) VALUES (?, ?, ?, ?, ?)", [m.transaction_id, m.order_id, m.kind, m.confidence, m.item_ids]);
    }
  });
  return rows.length;
}

/** The order behind each of these transactions. A split charge's parts share their original's order. */
export async function ordersFor(db: SqlDriver, transactionIds: string[]): Promise<Map<string, TransactionOrder>> {
  const out = new Map<string, TransactionOrder>();
  for (let at = 0; at < transactionIds.length; at += 400) {
    const ids = transactionIds.slice(at, at + 400);
    const rows = await db.all<Omit<TransactionOrder, "items" | "gift_card"> & { transaction_id: string; gift_card: number; item_ids: string }>(
      `SELECT t.id AS transaction_id, om.order_id, o.store, o.order_ref, o.ordered_on, om.kind, om.confidence, o.total_cents AS order_total_cents, o.gift_card, om.item_ids
       FROM transactions t JOIN order_matches om ON om.transaction_id = COALESCE(t.parent_id, t.id) JOIN orders o ON o.id = om.order_id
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
    for (const { transaction_id, item_ids, gift_card, ...r } of rows) {
      out.set(transaction_id, {
        ...r,
        gift_card: gift_card === 1,
        items: (JSON.parse(item_ids) as string[]).flatMap((id) => items.get(id) ?? []).sort((a, b) => b.total_cents - a.total_cents),
      });
    }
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

/** How many of a store's charges have an order behind them, for the cards its orders name. */
export async function orderCoverage(db: SqlDriver) {
  return db.all<{ store: string; orders: number; first_order: string; last_order: string; charges: number; exact: number; likely: number }>(
    `SELECT o.store, COUNT(DISTINCT o.id) AS orders, MIN(o.ordered_on) AS first_order, MAX(o.ordered_on) AS last_order,
       (SELECT COUNT(*) FROM transactions t JOIN accounts a ON a.id = t.account_id JOIN merchants m ON m.id = t.merchant_id
         WHERE t.removed_at IS NULL AND t.parent_id IS NULL AND t.pending = 0 AND (m.normalized_key = o.merchant_key OR m.normalized_key LIKE o.merchant_key || ' %')
           AND a.mask IN (SELECT card_mask FROM orders WHERE store = o.store)) AS charges,
       (SELECT COUNT(*) FROM order_matches om JOIN orders x ON x.id = om.order_id WHERE x.store = o.store AND om.confidence = 'exact') AS exact,
       (SELECT COUNT(*) FROM order_matches om JOIN orders x ON x.id = om.order_id WHERE x.store = o.store AND om.confidence = 'likely') AS likely
     FROM orders o GROUP BY o.store`,
  );
}
