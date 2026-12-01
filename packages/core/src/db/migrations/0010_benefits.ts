/**
 * Benefits: what the household's insurance and benefit plans give each
 * person, and what has been used, so money that resets or runs out (a vision
 * allowance, free cleanings, an FSA) is flagged before it's lost.
 *
 * - `benefits` is one row per benefit per person: an allowance in dollars
 *   (`allowance`), a number of free visits (`visits`), a once-in-a-lifetime
 *   credit (`lifetime`), or a use-it-or-lose-it account like an FSA
 *   (`account`). `period` says when it resets; `starts_on`/`ends_on` bound a
 *   benefit that exists for one plan year only (an FSA election). `key` names
 *   it (`<person>|<plan>|<item>`), so reading the plan documents again updates
 *   the same row. `source` is `document` when the hub read it from a plan
 *   document; a row a person or Claude edited is never overwritten by one.
 *   `match` is a JSON list of words that, in a charge's description, suggest
 *   the benefit was used (a fully covered purchase leaves no charge at all).
 * - `benefit_uses` records what was used, when, and for how much.
 * - The `benefit` alert kind: SQLite can't change a CHECK constraint, so
 *   alerts is rebuilt.
 */
export const benefits = `
CREATE TABLE benefits (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  person TEXT NOT NULL,
  plan TEXT NOT NULL,
  provider TEXT,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('allowance', 'visits', 'lifetime', 'account')),
  amount_cents INTEGER,
  out_of_network_cents INTEGER,
  visits INTEGER,
  carryover_cents INTEGER,
  period TEXT NOT NULL CHECK (period IN ('calendar_year', 'lifetime')),
  starts_on TEXT,
  ends_on TEXT,
  claim_days INTEGER,
  match TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL CHECK (source IN ('document', 'user', 'claude')),
  document_id TEXT REFERENCES documents(id),
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX benefits_person ON benefits(person);

CREATE TABLE benefit_uses (
  id TEXT PRIMARY KEY,
  benefit_id TEXT NOT NULL REFERENCES benefits(id),
  used_on TEXT NOT NULL,
  amount_cents INTEGER,
  visits INTEGER,
  transaction_id TEXT REFERENCES transactions(id),
  note TEXT,
  source TEXT NOT NULL CHECK (source IN ('user', 'claude')),
  created_at TEXT NOT NULL
);
CREATE INDEX benefit_uses_benefit ON benefit_uses(benefit_id, used_on);

CREATE TABLE alerts_new (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN (
    'duplicate', 'large', 'new_merchant', 'fee', 'price_increase',
    'new_subscription', 'missed_recurring', 'connection', 'import', 'benefit')),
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
