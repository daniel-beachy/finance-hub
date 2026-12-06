/**
 * Tax forms read box by box from brokerage and plan documents.
 *
 * - One row per form: 1099-R, 5498, 5498-SA, a broker's consolidated 1099,
 *   or a broker's tax summary export (`year_to_date` when it was downloaded
 *   before the year ended).
 * - `boxes` is JSON of named amounts in cents; `codes` the 1099-R
 *   distribution codes. `account_id` is the account the form was matched to
 *   by its number's last four, or the person's plan account for a 1099-R.
 * - Last year's 1099s give the capital loss carried into this year; this
 *   year's tax summary gives the gains realized so far.
 */
export const taxForms = `
CREATE TABLE tax_forms (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL UNIQUE REFERENCES documents(id),
  person TEXT,
  account_id TEXT REFERENCES accounts(id),
  account_mask TEXT,
  account_label TEXT,
  form TEXT NOT NULL,
  tax_year INTEGER NOT NULL,
  year_to_date INTEGER NOT NULL DEFAULT 0,
  as_of TEXT,
  payer TEXT,
  boxes TEXT NOT NULL,
  codes TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX tax_forms_year ON tax_forms(tax_year, form);
`;
