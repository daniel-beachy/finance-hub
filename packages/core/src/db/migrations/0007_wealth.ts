/**
 * M7: what net worth and investments need beyond the M0 tables.
 *
 * - `securities.asset_class_set_by` and `accounts.tax_treatment_set_by` say a
 *   person (or Claude) set the class or tax treatment, so the automatic
 *   classifier never overrides it.
 * - `equity_grants` gains a label and timestamps. Its `details` JSON holds
 *   the vest schedule: `{ vests: [{ date, shares?, value_cents? }], price_cents? }`.
 * - `net_worth_snapshots` holds net worth by bucket on a date: imported from
 *   an old spreadsheet (`import`), or written by the app at each quarter's
 *   end from live balances (`close`). The Net worth chart shows them for
 *   dates before live balances begin.
 */
export const wealth = `
ALTER TABLE securities ADD COLUMN asset_class_set_by TEXT CHECK (asset_class_set_by IN ('user', 'claude'));
ALTER TABLE accounts ADD COLUMN tax_treatment_set_by TEXT CHECK (tax_treatment_set_by IN ('user', 'claude'));

ALTER TABLE equity_grants ADD COLUMN label TEXT;
ALTER TABLE equity_grants ADD COLUMN created_at TEXT;
ALTER TABLE equity_grants ADD COLUMN updated_at TEXT;

CREATE TABLE net_worth_snapshots (
  date TEXT NOT NULL,
  bucket TEXT NOT NULL,
  cents INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('import', 'close')),
  note TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (date, bucket)
);
`;
