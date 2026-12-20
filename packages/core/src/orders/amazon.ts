import { localDate } from "../deps.ts";
import { columnIndex, parseCents, parseCsv } from "../import/csv.ts";

/**
 * Amazon's "Your Orders" data export (amazon.com/hz/privacy-central/data-requests),
 * a zip of CSV files. Only what explains a charge is read: addresses, gift
 * messages, serial numbers, tracking numbers and delivery photos are left out.
 *
 * What the files mean, checked against a real export (2026-12):
 * - `Order History.csv` has one row per item. `Total Amount` is the item's
 *   share of the order with tax, shipping and discounts in it, so a shipment's
 *   rows add up to its charge. The shipment subtotal repeats on every row.
 * - `Payment Method Type` names the card ("Visa - 1234"). "Gift
 *   Certificate/Card and Visa - 1234" means a gift card balance paid part of
 *   it, and nothing in the export says how much.
 * - Digital orders (a Prime fee, an ebook) have a price row and a tax row,
 *   and don't name the card.
 * - A digital return repeats its whole refund on the price row and the tax row.
 * - Times are UTC. Discounts come wrapped in quotes ('-2').
 */

export interface ParsedOrderItem {
  name: string;
  product_ref: string | null;
  department: string | null;
  quantity: number;
  total_cents: number;
  shipped_on: string | null;
  /** Items that shipped together share a number, counted from 0 within the order. */
  shipment: number;
}

export interface ParsedOrder {
  order_ref: string;
  kind: "retail" | "digital";
  ordered_on: string;
  card_mask: string | null;
  gift_card: boolean;
  items: ParsedOrderItem[];
}

export interface ParsedRefund {
  order_ref: string;
  refunded_on: string;
  amount_cents: number;
  reason: string | null;
}

export interface ParsedOrderExport {
  store: string;
  /** The normalized merchant its charges carry (a prefix: AMAZON also covers AMAZON PRIME). */
  merchant_key: string;
  orders: ParsedOrder[];
  /** Null when the export didn't include them, so refunds already known are kept. */
  refunds: { retail: ParsedRefund[] | null; digital: ParsedRefund[] | null };
}

/** The export's files this reads, by file name. Folders differ between exports. */
export const AMAZON_FILES = ["Order History.csv", "Digital Content Orders.csv", "Refund Details.csv", "Digital Returns.csv"] as const;
export type AmazonFile = (typeof AMAZON_FILES)[number];

export const baseName = (path: string): string => path.split("/").at(-1) ?? path;

/** Is this an Amazon order export, going by the names of the files in it? */
export const isAmazonExport = (names: string[]): boolean => names.some((n) => baseName(n) === "Order History.csv");

/** Is this CSV Amazon's order history, going by its header? */
export function isAmazonOrderHistory(text: string): boolean {
  const header = parseCsv(text.slice(0, 4000).split(/\r?\n/, 1)[0] ?? "")[0] ?? [];
  return ["Order ID", "Order Date", "Product Name", "Total Amount", "Payment Method Type"].every((c) => columnIndex(header, c) >= 0);
}

export class OrderExportError extends Error {}

const BLANK = /^(not available|not applicable|)$/i;

function table(text: string, file: string, required: string[]) {
  const rows = parseCsv(text).filter((r) => r.some((c) => c.trim()));
  const header = rows.shift() ?? [];
  for (const name of required) {
    if (columnIndex(header, name) < 0) throw new OrderExportError(`${file} has no "${name}" column; Amazon may have changed its export.`);
  }
  return rows.map((row) => (name: string): string | null => {
    const i = columnIndex(header, name);
    const value = i < 0 ? "" : (row[i] ?? "").trim().replace(/^'(.*)'$/, "$1");
    return BLANK.test(value) ? null : value;
  });
}

/** The calendar day a UTC timestamp fell on where the user is. */
function day(stamp: string | null): string | null {
  if (!stamp) return null;
  const t = Date.parse(stamp);
  return Number.isNaN(t) ? null : localDate(new Date(t));
}

const tidy = (name: string): string => name.replace(/\s+/g, " ").trim().slice(0, 300);

export function parseAmazonExport(files: Partial<Record<AmazonFile, string>>): ParsedOrderExport {
  const orders = new Map<string, ParsedOrder>();

  const history = files["Order History.csv"];
  if (history) {
    const shipments = new Map<string, Map<string, number>>();
    for (const get of table(history, "Order History.csv", ["Order ID", "Order Date", "Product Name", "Total Amount", "Payment Method Type"])) {
      const ref = get("Order ID");
      const ordered = day(get("Order Date"));
      // A cancelled item was never charged.
      if (!ref || !ordered || /^cancell?ed$/i.test(get("Order Status") ?? "")) continue;
      const cents = parseCents(get("Total Amount") ?? undefined);
      if (cents === null) throw new OrderExportError(`Order History.csv: order ${ref} has an amount that can't be read.`);
      const payment = get("Payment Method Type") ?? "";
      let order = orders.get(ref);
      if (!order) {
        order = { order_ref: ref, kind: "retail", ordered_on: ordered, card_mask: payment.match(/-\s*(\d{4})\s*$/)?.[1] ?? null, gift_card: /gift/i.test(payment), items: [] };
        orders.set(ref, order);
        shipments.set(ref, new Map());
      }
      const seen = shipments.get(ref)!;
      // The carrier's number only tells shipments apart here; it isn't kept.
      const key = `${get("Ship Date")}|${get("Carrier Name & Tracking Number")}`;
      if (!seen.has(key)) seen.set(key, seen.size);
      order.items.push({
        name: tidy(get("Product Name") ?? "Unnamed item"),
        product_ref: get("ASIN"),
        department: get("Department"),
        quantity: Math.max(Number.parseInt(get("Original Quantity") ?? "1", 10) || 1, 1),
        total_cents: cents,
        shipped_on: day(get("Ship Date")),
        shipment: seen.get(key)!,
      });
    }
  }

  const digital = files["Digital Content Orders.csv"];
  if (digital) {
    const lines = new Map<string, ParsedOrderItem>();
    for (const get of table(digital, "Digital Content Orders.csv", ["Order ID", "Order Date", "Product Name", "Transaction Amount"])) {
      const ref = get("Order ID");
      const ordered = day(get("Order Date"));
      if (!ref || !ordered) continue;
      let order = orders.get(ref);
      if (!order) {
        order = { order_ref: ref, kind: "digital", ordered_on: ordered, card_mask: null, gift_card: false, items: [] };
        orders.set(ref, order);
      }
      const cents = parseCents(get("Transaction Amount") ?? undefined) ?? 0;
      const key = `${ref}|${get("Digital Order Item ID") ?? get("ASIN")}`;
      const line = lines.get(key);
      if (line) line.total_cents += cents;
      else {
        const item = { name: tidy(get("Product Name") ?? "Digital item"), product_ref: get("ASIN"), department: null, quantity: 1, total_cents: cents, shipped_on: ordered, shipment: 0 };
        lines.set(key, item);
        order.items.push(item);
      }
    }
  }

  // Free downloads ($0 apps and ebooks) explain no charge.
  const kept = [...orders.values()].filter((o) => o.kind === "retail" || o.items.some((i) => i.total_cents > 0));

  let retail: ParsedRefund[] | null = null;
  const details = files["Refund Details.csv"];
  if (details) {
    retail = [];
    for (const get of table(details, "Refund Details.csv", ["Order ID", "Refund Amount", "Refund Date"])) {
      const ref = get("Order ID");
      const on = day(get("Refund Date")) ?? day(get("Creation Date"));
      const cents = parseCents(get("Refund Amount") ?? undefined);
      if (ref && on && cents) retail.push({ order_ref: ref, refunded_on: on, amount_cents: cents, reason: get("Reversal Reason") });
    }
  }
  let digitalRefunds: ParsedRefund[] | null = null;
  const returns = files["Digital Returns.csv"];
  if (returns) {
    const byLine = new Map<string, ParsedRefund>();
    for (const get of table(returns, "Digital Returns.csv", ["Order ID", "Amount Refunded", "Return Date"])) {
      const ref = get("Order ID");
      const on = day(get("Return Date"));
      const cents = parseCents(get("Amount Refunded") ?? undefined);
      if (ref && on && cents) byLine.set(`${ref}|${get("Digital Order Item ID")}`, { order_ref: ref, refunded_on: on, amount_cents: cents, reason: get("Reason Code") });
    }
    digitalRefunds = [...byLine.values()];
  }

  return { store: "Amazon", merchant_key: "AMAZON", orders: kept, refunds: { retail, digital: digitalRefunds } };
}
