/**
 * Gifts to charity and the employer match on each (docs/PLAN.md section 13,
 * F12). A gift may come before its charge or its receipt, so both links are
 * optional, and both clear if the row they point at is deleted. The match is
 * the employer's money: it is kept here and nowhere else, never as spending,
 * income or a deduction.
 */
export const gifts = `
CREATE TABLE gifts (
  id TEXT PRIMARY KEY,
  person TEXT NOT NULL,
  charity TEXT NOT NULL,
  date TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  ein TEXT,
  transaction_id TEXT REFERENCES transactions(id) ON DELETE SET NULL,
  document_id TEXT REFERENCES documents(id) ON DELETE SET NULL,
  match_status TEXT NOT NULL DEFAULT 'none' CHECK (match_status IN ('none', 'to_request', 'requested', 'paid', 'declined')),
  match_cents INTEGER,
  match_requested_on TEXT,
  match_paid_on TEXT,
  match_due_on TEXT,
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX gifts_date ON gifts(date);
CREATE INDEX gifts_transaction ON gifts(transaction_id);
`;
