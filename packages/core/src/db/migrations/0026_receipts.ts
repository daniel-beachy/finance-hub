/**
 * Receipts from any store (docs/PLAN.md section 13, F8), kept as `orders`.
 *
 * - `orders.source`: `export` is a store's own order history, `receipt` is one
 *   order read from a receipt. An export that covers the same order replaces it.
 *   Only a receipt's fields are kept: there is no column for an email's text.
 * - `order_matches.note`: the note the match wrote on the charge, so it can be
 *   taken back if the match goes away and nobody changed it.
 * - `receipt_links`: a person's or Claude's answer to which charge a receipt is
 *   for. It always wins over the matcher. Logged and undoable.
 * - `receipt_rivals`: charges a receipt fits equally well, worked out again on
 *   every settle. They wait in Review; nothing is guessed.
 */
export const receipts = `
ALTER TABLE orders ADD COLUMN source TEXT NOT NULL DEFAULT 'export' CHECK (source IN ('export', 'receipt'));
ALTER TABLE order_matches ADD COLUMN note TEXT;

CREATE TABLE receipt_links (
  transaction_id TEXT PRIMARY KEY REFERENCES transactions(id),
  order_id TEXT NOT NULL REFERENCES orders(id)
);
CREATE INDEX receipt_links_order ON receipt_links(order_id);

CREATE TABLE receipt_rivals (
  order_id TEXT NOT NULL REFERENCES orders(id),
  transaction_id TEXT NOT NULL REFERENCES transactions(id),
  PRIMARY KEY (order_id, transaction_id)
);
CREATE INDEX receipt_rivals_transaction ON receipt_rivals(transaction_id);
`;
