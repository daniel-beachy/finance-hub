/**
 * Payment apps (Venmo first): each payment's memo and who it was with, so a
 * bank charge that only says "VENMO" can say what it was for.
 *
 * - `app_payments`: one row per statement line, replaced line by line when a
 *   newer statement covers it. `amount_cents` is from the owner's side
 *   (negative is money out of the app or out of the bank that paid). A
 *   payment paid from a bank or card names it in `funding_mask`; a transfer
 *   to a bank names it in `destination_mask`. A payment in or out of the app
 *   balance has neither; `cashout_id` points at the transfer to a bank that
 *   carried it.
 * - `app_payment_matches`: which bank row each line explains, worked out
 *   again on every settle, so nothing here is logged.
 */
export const appPayments = `
CREATE TABLE app_payments (
  id TEXT PRIMARY KEY,
  app TEXT NOT NULL,
  ref TEXT NOT NULL,
  happened_at TEXT NOT NULL,
  posted_on TEXT NOT NULL,
  type TEXT NOT NULL,
  status TEXT NOT NULL,
  note TEXT,
  counterparty TEXT,
  amount_cents INTEGER NOT NULL,
  funding_mask TEXT,
  destination_mask TEXT,
  cashout_id TEXT,
  document_id TEXT REFERENCES documents(id),
  updated_at TEXT NOT NULL,
  UNIQUE (app, ref)
);
CREATE INDEX app_payments_date ON app_payments(posted_on);

CREATE TABLE app_payment_matches (
  transaction_id TEXT PRIMARY KEY REFERENCES transactions(id),
  payment_id TEXT NOT NULL REFERENCES app_payments(id),
  confidence TEXT NOT NULL CHECK (confidence IN ('exact', 'likely'))
);
CREATE INDEX app_payment_matches_payment ON app_payment_matches(payment_id);
`;
