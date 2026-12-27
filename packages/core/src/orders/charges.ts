import type { SqlDriver } from "../db/driver.ts";
import { LABEL_SQL } from "../queries.ts";
import { addDays } from "../util/money.ts";
import { ordersFor, type TransactionOrder } from "./store.ts";

export interface OrderChargeOptions {
  /** `to_file`: the order is known and nobody has categorized the charge. `unexplained`: no order found. */
  show: "to_file" | "unexplained" | "all";
  from?: string;
  to?: string;
  limit?: number;
}

interface PossibleOrder {
  order_ref: string;
  ordered_on: string;
  shipped_on: string | null;
  total_cents: number;
  gift_card: boolean;
  items: string[];
}

export interface OrderCharge {
  id: string;
  posted_date: string;
  amount_cents: number;
  label: string;
  account_name: string;
  account_mask: string | null;
  category_id: string | null;
  category_source: string | null;
  is_split: boolean;
  note: string | null;
  order: TransactionOrder | null;
  possible_orders?: PossibleOrder[];
}

/** Charges at stores with imported orders, and any charge with a receipt, with what each bought. Originals only: a split charge shows once. */
export async function orderCharges(db: SqlDriver, opts: OrderChargeOptions): Promise<{ total: number; charges: OrderCharge[] }> {
  const where = [
    "t.removed_at IS NULL AND t.parent_id IS NULL AND t.pending = 0",
    // A store with only a receipt or two has no history to compare its other charges with.
    "(om.transaction_id IS NOT NULL OR EXISTS (SELECT 1 FROM orders o WHERE o.source = 'export' AND (m.normalized_key = o.merchant_key OR m.normalized_key LIKE o.merchant_key || ' %')))",
  ];
  const params: string[] = [];
  if (opts.show === "to_file") where.push("om.transaction_id IS NOT NULL AND t.is_split_parent = 0 AND COALESCE(t.category_source, '') NOT IN ('manual', 'claude', 'rule')");
  if (opts.show === "unexplained") where.push("om.transaction_id IS NULL");
  if (opts.from) {
    where.push("t.posted_date >= ?");
    params.push(opts.from);
  }
  if (opts.to) {
    where.push("t.posted_date <= ?");
    params.push(opts.to);
  }
  const from = `FROM transactions t JOIN accounts a ON a.id = t.account_id JOIN merchants m ON m.id = t.merchant_id
     LEFT JOIN order_matches om ON om.transaction_id = t.id WHERE ${where.join(" AND ")}`;
  const total = (await db.all<{ n: number }>(`SELECT COUNT(*) AS n ${from}`, params))[0]?.n ?? 0;
  const rows = await db.all<Omit<OrderCharge, "is_split" | "order"> & { is_split: number; date: string }>(
    `SELECT t.id, t.posted_date, COALESCE(t.authorized_date, t.posted_date) AS date, t.amount_cents, ${LABEL_SQL} AS label, a.name AS account_name, a.mask AS account_mask,
       t.category_id, t.category_source, t.is_split_parent AS is_split, t.note ${from} ORDER BY t.posted_date DESC, t.id DESC LIMIT ?`,
    [...params, Math.min(Math.max(opts.limit ?? 50, 1), 200)],
  );
  const orders = await ordersFor(db, rows.map((r) => r.id));
  const charges: OrderCharge[] = [];
  for (const { date, is_split, ...r } of rows) {
    const order = orders.get(r.id) ?? null;
    const charge: OrderCharge = { ...r, is_split: is_split === 1, order };
    if (!order && r.amount_cents < 0 && r.account_mask) charge.possible_orders = await possibleOrders(db, r.account_mask, date, -r.amount_cents);
    charges.push(charge);
  }
  return { total, charges };
}

/** Orders on that card shipped around then and not explained by another charge. Hints for a person or Claude, never a match. */
async function possibleOrders(db: SqlDriver, mask: string, date: string, cents: number): Promise<PossibleOrder[]> {
  const rows = await db.all<{ order_ref: string; ordered_on: string; shipped_on: string | null; total_cents: number; gift_card: number; items: string }>(
    `SELECT o.order_ref, o.ordered_on, MIN(i.shipped_on) AS shipped_on, o.total_cents, o.gift_card, json_group_array(i.name) AS items
     FROM orders o JOIN order_items i ON i.order_id = o.id
     WHERE o.card_mask = ? AND o.total_cents >= ? AND COALESCE(i.shipped_on, o.ordered_on) BETWEEN ? AND ?
       AND NOT EXISTS (SELECT 1 FROM order_matches om WHERE om.order_id = o.id AND om.kind = 'charge' AND om.confidence = 'exact' AND om.item_ids LIKE '%"' || i.id || '"%')
     GROUP BY o.id ORDER BY o.ordered_on LIMIT 5`,
    [mask, cents, addDays(date, -3), addDays(date, 3)],
  );
  return rows.map((r) => ({ ...r, gift_card: r.gift_card === 1, items: (JSON.parse(r.items) as string[]).slice(0, 8) }));
}
