/**
 * Store order history (Amazon's data export first), so a charge can say what
 * was bought.
 *
 * - `orders`, `order_items`, `order_refunds`: what an export says, replaced
 *   order by order when a newer export covers the same order. No addresses,
 *   gift messages, serial numbers or tracking numbers: the parser never
 *   returns them.
 * - `order_matches`: which charge or refund each order explains. Worked out
 *   again on every settle, so nothing here is logged or undoable. `exact`
 *   means the items add up to the charge to the cent; `likely` means a gift
 *   card paid an unknown part, and this is the only order it could be.
 */
export const orders = `
CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  store TEXT NOT NULL,
  merchant_key TEXT NOT NULL,
  order_ref TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('retail', 'digital')),
  ordered_on TEXT NOT NULL,
  card_mask TEXT,
  gift_card INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER NOT NULL,
  document_id TEXT REFERENCES documents(id),
  updated_at TEXT NOT NULL,
  UNIQUE (store, order_ref)
);
CREATE INDEX orders_date ON orders(ordered_on);

CREATE TABLE order_items (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  line INTEGER NOT NULL,
  name TEXT NOT NULL,
  product_ref TEXT,
  department TEXT,
  quantity INTEGER NOT NULL DEFAULT 1,
  total_cents INTEGER NOT NULL,
  shipped_on TEXT,
  shipment INTEGER NOT NULL,
  UNIQUE (order_id, line)
);

CREATE TABLE order_refunds (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  line INTEGER NOT NULL,
  refunded_on TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  reason TEXT,
  UNIQUE (order_id, line)
);

CREATE TABLE order_matches (
  transaction_id TEXT PRIMARY KEY REFERENCES transactions(id),
  order_id TEXT NOT NULL REFERENCES orders(id),
  kind TEXT NOT NULL CHECK (kind IN ('charge', 'refund')),
  confidence TEXT NOT NULL CHECK (confidence IN ('exact', 'likely')),
  item_ids TEXT NOT NULL
);
CREATE INDEX order_matches_order ON order_matches(order_id);
`;
