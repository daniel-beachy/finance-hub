import { normalizeMerchant } from "../categorize/normalize.ts";
import { settle } from "../categorize/settle.ts";
import { first, type SqlDriver, type SqlValue } from "../db/driver.ts";
import { type CoreDeps, localDate } from "../deps.ts";
import { InvalidInput, NotFound } from "../errors.ts";
import { type Actor, type EditResult, editRows } from "../mutations.ts";
import { LABEL_SQL } from "../queries.ts";
import { addDays, isDay } from "../util/money.ts";

/**
 * One receipt or order confirmation, from any store. These fields are all the
 * hub ever takes from a mail: anything else is refused, and every text is one
 * short line, so a message's own words can't be kept by mistake.
 */
export interface ReceiptInput {
  store: string;
  /** The store's order or receipt number, or the message's id when it has none. The same one again changes the receipt. */
  order_ref: string;
  ordered_on: string;
  /** What was paid, tax, shipping and tip included. */
  total_cents: number;
  /** Last four digits of the card it names. */
  card_mask?: string | null;
  items?: ReceiptItem[];
  refunds?: ReceiptRefund[];
}
export interface ReceiptItem {
  name: string;
  quantity?: number;
  /** The line's price. Left out when the receipt doesn't say. */
  total_cents?: number;
  shipped_on?: string | null;
  /** Items sent together share a number. */
  shipment?: number;
}
export interface ReceiptRefund {
  refunded_on: string;
  amount_cents: number;
}

export type ReceiptResult = EditResult & { order_id: string; status: "saved" | "unchanged" | "in_order_history" };

const FIELDS = ["store", "order_ref", "ordered_on", "total_cents", "card_mask", "items", "refunds"];
const ITEM_FIELDS = ["name", "quantity", "total_cents", "shipped_on", "shipment"];
const REFUND_FIELDS = ["refunded_on", "amount_cents"];
const MOST_ITEMS = 100;

function object(v: unknown, what: string, fields: string[]): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new InvalidInput(`${what} must be an object`);
  const extra = Object.keys(v).filter((k) => !fields.includes(k));
  if (extra.length) throw new InvalidInput(`${what} takes only ${fields.join(", ")}. Leave out ${extra.map((k) => k.slice(0, 30)).join(", ")}: the text of a message is never kept.`);
  return v as Record<string, unknown>;
}
/** One short line. The words themselves aren't repeated in the error, since errors get logged. */
function line(v: unknown, what: string, most: number): string {
  if (typeof v !== "string" || !v.trim()) throw new InvalidInput(`${what} is required`);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: line breaks and control characters are what this refuses
  if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(v.trim())) throw new InvalidInput(`${what} must be a single line`);
  const text = v.trim().replace(/\s+/g, " ");
  if (text.length > most) throw new InvalidInput(`${what} can be at most ${most} characters`);
  return text;
}
function whole(v: unknown, what: string, least: number, most = 100_000_000): number {
  const n = typeof v === "string" && /^\d{1,12}$/.test(v.trim()) ? Number(v) : v;
  if (typeof n !== "number" || !Number.isInteger(n) || n < least || n > most) throw new InvalidInput(`${what} must be a whole number, ${least} or more`);
  return n;
}
function date(v: unknown, what: string, today?: string): string {
  if (!isDay(v)) throw new InvalidInput(`${what} must be a date like 2026-12-05`);
  if (today && v > today) throw new InvalidInput(`${what} can't be after today`);
  return v;
}
function rows(v: unknown, what: string): unknown[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new InvalidInput(`${what} must be a list`);
  if (v.length > MOST_ITEMS) throw new InvalidInput(`${what} can hold at most ${MOST_ITEMS}`);
  return v;
}

/** Check everything before anything is written. */
function checked(raw: unknown, today: string) {
  const r = object(raw, "A receipt", FIELDS);
  const ref = line(r.order_ref, "order_ref", 100);
  if (/\s/.test(ref)) throw new InvalidInput("order_ref must be a number or an id, with no spaces");
  const mask = r.card_mask === undefined || r.card_mask === null || r.card_mask === "" ? null : String(r.card_mask).trim();
  if (mask !== null && !/^\d{4}$/.test(mask)) throw new InvalidInput("card_mask must be the card's last four digits");
  // A date a store prints can be a day ahead of the owner's.
  const latest = addDays(today, 1);
  return {
    store: line(r.store, "store", 80),
    order_ref: ref,
    ordered_on: date(r.ordered_on, "ordered_on", latest),
    total_cents: whole(r.total_cents, "total_cents", 0),
    card_mask: mask,
    items: rows(r.items, "items").map((x) => {
      const i = object(x, "An item", ITEM_FIELDS);
      return {
        name: line(i.name, "An item's name", 200),
        quantity: i.quantity === undefined ? 1 : whole(i.quantity, "quantity", 1, 10_000),
        total_cents: i.total_cents === undefined || i.total_cents === null ? 0 : whole(i.total_cents, "An item's total_cents", 0),
        shipped_on: i.shipped_on ? date(i.shipped_on, "shipped_on") : null,
        shipment: i.shipment === undefined ? 0 : whole(i.shipment, "shipment", 0, 1000),
      };
    }),
    refunds: rows(r.refunds, "refunds").map((x) => {
      const f = object(x, "A refund", REFUND_FIELDS);
      return { refunded_on: date(f.refunded_on, "refunded_on", latest), amount_cents: whole(f.amount_cents, "A refund's amount_cents", 1) };
    }),
  };
}

type Deps = Pick<CoreDeps, "db" | "now" | "newId">;
type Row = Record<string, SqlValue>;
const ORDER_COLUMNS = ["store", "merchant_key", "order_ref", "kind", "ordered_on", "card_mask", "gift_card", "total_cents", "document_id", "source", "updated_at"];
const ITEM_COLUMNS = ["order_id", "line", "name", "product_ref", "department", "quantity", "total_cents", "shipped_on", "shipment"];
const REFUND_COLUMNS = ["order_id", "line", "refunded_on", "amount_cents", "reason"];

/** Save a receipt, or change the one with that number, then look for its charge. Undoable. */
export async function saveReceipt(deps: Deps, input: ReceiptInput, options: { actor?: Actor; tool?: string } = {}): Promise<ReceiptResult> {
  const { db } = deps;
  const r = checked(input, localDate(deps.now()));
  const key = normalizeMerchant(null, r.store).key;
  // The same order may be known under another spelling of the store's name.
  const same = await first<Row>(db, "SELECT * FROM orders WHERE order_ref = ? AND (merchant_key = ? OR store = ? COLLATE NOCASE)", [r.order_ref, key, r.store]);
  if (same?.source === "export") return { order_id: same.id as string, status: "in_order_history", batch_id: "", change_ids: [] };
  const id = (same?.id as string | undefined) ?? deps.newId();
  const now = deps.now().toISOString();
  const next: Row = { store: r.store, merchant_key: key, order_ref: r.order_ref, kind: "retail", ordered_on: r.ordered_on, card_mask: r.card_mask, gift_card: 0, total_cents: r.total_cents, document_id: null, source: "receipt" };
  const unchanged = same && ORDER_COLUMNS.every((c) => c === "updated_at" || (same[c] ?? null) === (next[c] ?? null));
  const saved = await editRows(deps, options.actor ?? "user", options.tool ?? "save_receipt", async (change) => {
    await change("orders", { id }, ORDER_COLUMNS, { ...next, updated_at: unchanged ? same.updated_at! : now });
    const old = await db.all<{ id: string; line: number }>("SELECT id, line FROM order_items WHERE order_id = ?", [id]);
    for (const [n, i] of r.items.entries()) await change("order_items", { id: `${id}:${n}` }, ITEM_COLUMNS, { order_id: id, line: n, product_ref: null, department: null, ...i });
    for (const o of old) if (o.line >= r.items.length) await change("order_items", { id: o.id }, ITEM_COLUMNS, null);
    const back = await db.all<{ id: string; line: number }>("SELECT id, line FROM order_refunds WHERE order_id = ?", [id]);
    for (const [n, f] of r.refunds.entries()) await change("order_refunds", { id: `${id}:r${n}` }, REFUND_COLUMNS, { order_id: id, line: n, reason: null, ...f });
    for (const o of back) if (o.line >= r.refunds.length) await change("order_refunds", { id: o.id }, REFUND_COLUMNS, null);
    return { order_id: id };
  });
  if (saved.change_ids.length) await settle(deps);
  return { ...saved, status: saved.change_ids.length ? "saved" : "unchanged" };
}

async function receiptRow(db: SqlDriver, id: string): Promise<Row> {
  const row = await first<Row>(db, "SELECT * FROM orders WHERE id = ?", [id]);
  if (!row) throw new NotFound(`No receipt with id ${id}`);
  if (row.source !== "receipt") throw new InvalidInput("That order comes from the store's own order history, which its next export replaces. Only a receipt can be changed here.");
  return row;
}

/** Take a receipt away, with its items and its links. Undoable. */
export async function removeReceipt(deps: Deps, id: string, options: { actor?: Actor; tool?: string } = {}): Promise<ReceiptResult> {
  const { db } = deps;
  await receiptRow(db, id);
  const saved = await editRows(deps, options.actor ?? "user", options.tool ?? "save_receipt", async (change) => {
    for (const l of await db.all<{ transaction_id: string }>("SELECT transaction_id FROM receipt_links WHERE order_id = ?", [id])) await change("receipt_links", l, ["order_id"], null);
    for (const i of await db.all<{ id: string }>("SELECT id FROM order_items WHERE order_id = ?", [id])) await change("order_items", i, ITEM_COLUMNS, null);
    for (const f of await db.all<{ id: string }>("SELECT id FROM order_refunds WHERE order_id = ?", [id])) await change("order_refunds", f, REFUND_COLUMNS, null);
    await change("orders", { id }, ORDER_COLUMNS, null);
    return { order_id: id };
  });
  await settle(deps);
  return { ...saved, status: "saved" };
}

/** Say which charge or refund a receipt is for, or take that back. The answer wins over the matcher. Undoable. */
export async function linkReceipt(deps: Deps, orderId: string, transactionId: string, options: { actor?: Actor; tool?: string; remove?: boolean } = {}): Promise<ReceiptResult> {
  const { db } = deps;
  await receiptRow(db, orderId);
  const t = await first<{ parent_id: string | null; pending: number; removed_at: string | null; transfer_group_id: string | null }>(db, "SELECT parent_id, pending, removed_at, transfer_group_id FROM transactions WHERE id = ?", [transactionId]);
  if (!t || t.removed_at !== null) throw new NotFound(`No transaction with id ${transactionId}`);
  if (t.parent_id) throw new InvalidInput("That is one part of a split. Link the receipt to the whole charge.");
  if (t.pending) throw new InvalidInput("That charge is still pending. Link it once it has posted.");
  if (t.transfer_group_id) throw new InvalidInput("That is a transfer between accounts, not a purchase.");
  const had = await first<{ order_id: string }>(db, "SELECT order_id FROM receipt_links WHERE transaction_id = ?", [transactionId]);
  if (options.remove && had?.order_id !== orderId) throw new InvalidInput("That charge isn't linked to this receipt by hand.");
  const saved = await editRows(deps, options.actor ?? "user", options.tool ?? "link_receipt", async (change) => {
    await change("receipt_links", { transaction_id: transactionId }, ["order_id"], options.remove ? null : { order_id: orderId });
    return { order_id: orderId };
  });
  await settle(deps);
  return { ...saved, status: saved.change_ids.length ? "saved" : "unchanged" };
}

export interface ReceiptView {
  order_id: string;
  store: string;
  order_ref: string;
  ordered_on: string;
  total_cents: number;
  card_mask: string | null;
  items: string[];
  /** `unsure`: more than one charge fits, so a person has to say. */
  status: "matched" | "unsure" | "unmatched";
  /** What it's matched to, what it could be, or, unmatched, charges of the same size around that day. */
  charges: { transaction_id: string; date: string; amount_cents: number; label: string; account_name: string; confidence?: "exact" | "likely" }[];
}

const RECEIPT_STATUS = `CASE WHEN EXISTS (SELECT 1 FROM receipt_rivals r WHERE r.order_id = o.id) THEN 'unsure'
  WHEN EXISTS (SELECT 1 FROM order_matches m WHERE m.order_id = o.id) THEN 'matched' ELSE 'unmatched' END`;

/** Saved receipts, newest first, with their charges. */
export async function listReceipts(db: SqlDriver, opts: { status?: ReceiptView["status"]; order_id?: string; limit?: number } = {}): Promise<{ total: number; receipts: ReceiptView[] }> {
  const filter = [...(opts.status ? [opts.status] : []), ...(opts.order_id ? [opts.order_id] : [])];
  const where = `o.source = 'receipt'${opts.status ? ` AND ${RECEIPT_STATUS} = ?` : ""}${opts.order_id ? " AND o.id = ?" : ""}`;
  const total = (await first<{ n: number }>(db, `SELECT COUNT(*) AS n FROM orders o WHERE ${where}`, filter))?.n ?? 0;
  const found = await db.all<Omit<ReceiptView, "items" | "charges"> & { items: string }>(
    `SELECT o.id AS order_id, o.store, o.order_ref, o.ordered_on, o.total_cents, o.card_mask, ${RECEIPT_STATUS} AS status,
       (SELECT json_group_array(name) FROM (SELECT name FROM order_items i WHERE i.order_id = o.id ORDER BY line)) AS items
     FROM orders o WHERE ${where} ORDER BY o.ordered_on DESC, o.id DESC LIMIT ?`,
    [...filter, Math.min(Math.max(opts.limit ?? 50, 1), 200)],
  );
  const columns = `t.id AS transaction_id, t.posted_date AS date, t.amount_cents, COALESCE(mm.name, ${LABEL_SQL}) AS label, a.name AS account_name`;
  const tables = "transactions t JOIN accounts a ON a.id = t.account_id LEFT JOIN merchants mm ON mm.id = t.merchant_id";
  const receipts: ReceiptView[] = [];
  for (const r of found) {
    const charges = await db.all<ReceiptView["charges"][number]>(
      r.status === "matched"
        ? `SELECT ${columns}, om.confidence FROM order_matches om JOIN ${tables.replace("transactions t", "transactions t ON t.id = om.transaction_id")} WHERE om.order_id = ? ORDER BY t.posted_date, t.id`
        : r.status === "unsure"
          ? `SELECT ${columns} FROM receipt_rivals v JOIN ${tables.replace("transactions t", "transactions t ON t.id = v.transaction_id")} WHERE v.order_id = ? ORDER BY t.posted_date, t.id`
          : `SELECT ${columns} FROM orders o JOIN ${tables.replace("transactions t", "transactions t ON t.amount_cents = -o.total_cents")} WHERE o.id = ? AND o.total_cents > 0
               AND t.removed_at IS NULL AND t.parent_id IS NULL AND t.posted_date BETWEEN date(o.ordered_on, '-1 day') AND date(o.ordered_on, '+10 days')
               AND NOT EXISTS (SELECT 1 FROM order_matches x WHERE x.transaction_id = t.id) ORDER BY t.posted_date, t.id LIMIT 5`,
      [r.order_id],
    );
    receipts.push({ ...r, items: JSON.parse(r.items) as string[], charges });
  }
  return { total, receipts };
}
