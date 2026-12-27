/**
 * Bills and renewal notices (docs/PLAN.md section 13, M12, F9): what a message
 * said was due, when and how much. There is no column for the message's text.
 * One row per payee, kind, due date and account; a reminder changes the same
 * row. Which charge paid it, and what it cost last time, are worked out when
 * read, so nothing here goes stale.
 */
export const bills = `
CREATE TABLE bills (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('bill', 'renewal')),
  payee TEXT NOT NULL,
  merchant_key TEXT NOT NULL,
  account_mask TEXT NOT NULL DEFAULT '',
  due_on TEXT NOT NULL,
  amount_cents INTEGER CHECK (amount_cents > 0),
  last_amount_cents INTEGER CHECK (last_amount_cents > 0),
  autopay INTEGER CHECK (autopay IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (merchant_key, kind, due_on, account_mask)
);
CREATE INDEX bills_due ON bills(due_on);
`;
