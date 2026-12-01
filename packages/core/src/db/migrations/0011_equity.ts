/**
 * Stock awards read from the employer's export, and manual tasks.
 *
 * - `equity_grants.award_id` is the employer's award number, so reading a
 *   newer export updates the same grant. `source` is `document` for a grant
 *   read from an export; a grant entered by hand has none.
 * - `equity_vests` is each vest that happened: shares, the price that day,
 *   the income it added to wages, the taxes withheld, and the shares kept.
 *   This is what the vest schedule can't say, and it is each lot's cost basis.
 * - Alert kinds `equity` (vested shares waiting for the usual sell and move)
 *   and `task` (something only a person can fetch is due). SQLite can't
 *   change a CHECK constraint, so alerts is rebuilt.
 */
export const equity = `
ALTER TABLE equity_grants ADD COLUMN award_id TEXT;
ALTER TABLE equity_grants ADD COLUMN source TEXT;
CREATE UNIQUE INDEX equity_grants_award ON equity_grants(owner_id, award_id) WHERE award_id IS NOT NULL;

CREATE TABLE equity_vests (
  id TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES equity_grants(id),
  date TEXT NOT NULL,
  shares REAL NOT NULL,
  fmv_cents REAL NOT NULL,
  income_cents INTEGER NOT NULL,
  federal_tax_cents INTEGER NOT NULL DEFAULT 0,
  medicare_tax_cents INTEGER NOT NULL DEFAULT 0,
  ss_tax_cents INTEGER NOT NULL DEFAULT 0,
  state_tax_cents INTEGER NOT NULL DEFAULT 0,
  other_tax_cents INTEGER NOT NULL DEFAULT 0,
  total_tax_cents INTEGER NOT NULL DEFAULT 0,
  shares_withheld REAL NOT NULL DEFAULT 0,
  net_shares REAL NOT NULL,
  broker TEXT,
  document_id TEXT REFERENCES documents(id),
  created_at TEXT NOT NULL,
  UNIQUE (grant_id, date)
);
CREATE INDEX equity_vests_date ON equity_vests(date);

CREATE TABLE alerts_new (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN (
    'duplicate', 'large', 'new_merchant', 'fee', 'price_increase',
    'new_subscription', 'missed_recurring', 'connection', 'import', 'benefit', 'equity', 'task')),
  transaction_id TEXT REFERENCES transactions(id),
  series_id TEXT REFERENCES recurring_series(id),
  connection_id TEXT REFERENCES connections(id),
  message TEXT NOT NULL,
  data TEXT,
  created_at TEXT NOT NULL,
  dismissed_at TEXT,
  key TEXT
);
INSERT INTO alerts_new (id, kind, transaction_id, series_id, connection_id, message, data, created_at, dismissed_at, key)
  SELECT id, kind, transaction_id, series_id, connection_id, message, data, created_at, dismissed_at, key FROM alerts;
DROP TABLE alerts;
ALTER TABLE alerts_new RENAME TO alerts;
CREATE INDEX alerts_open ON alerts(dismissed_at) WHERE dismissed_at IS NULL;
CREATE UNIQUE INDEX alerts_key ON alerts(key);
`;
