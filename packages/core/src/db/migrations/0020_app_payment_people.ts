/**
 * Whose payment app each line belongs to. Two people in one household can each
 * have a Venmo: one person's balance payments must not count toward the
 * other's cash-out, and a payment between the two is a line in both
 * statements under the same ID. `person` is a person id, or '' when the
 * statement doesn't say (or was read before this column); the next statement
 * that covers such a line claims it. Matches are worked out again on the next
 * settle.
 */
export const appPaymentPeople = `
DELETE FROM app_payment_matches;
CREATE TABLE app_payments_new (
  id TEXT PRIMARY KEY,
  app TEXT NOT NULL,
  person TEXT NOT NULL DEFAULT '',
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
  UNIQUE (app, person, ref)
);
INSERT INTO app_payments_new (id, app, person, ref, happened_at, posted_on, type, status, note, counterparty, amount_cents, funding_mask, destination_mask, cashout_id, document_id, updated_at)
  SELECT id, app, '', ref, happened_at, posted_on, type, status, note, counterparty, amount_cents, funding_mask, destination_mask, cashout_id, document_id, updated_at FROM app_payments;
DROP TABLE app_payments;
ALTER TABLE app_payments_new RENAME TO app_payments;
CREATE INDEX app_payments_date ON app_payments(posted_on);
`;
