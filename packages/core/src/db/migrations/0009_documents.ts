/**
 * Documents: pay stubs, Social Security statements, tax forms and anything
 * else financial, kept as originals in `<data>/documents/` and read into
 * tables so the Plan page fills itself in.
 *
 * - `documents` is one row per original file, found by its SHA-256. `text` is
 *   the extracted text, so Claude can read any document without the file.
 *   `data` is what the parser pulled out, as JSON.
 * - `paychecks` and `paycheck_lines` hold every pay stub, line by line, with
 *   this period and year to date. A combined PDF of many stubs gives many
 *   paychecks; the same stub from two files is kept once (`stub_key`).
 *   `transaction_id` is the deposit the net pay landed as.
 * - `people` holds facts about the household that no account reports: birth
 *   date, and later anything else a document states about a person.
 * - `ss_earnings` is the Social Security earnings record, by person and year.
 */
export const documents = `
CREATE TABLE documents (
  id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  parser TEXT,
  person TEXT,
  issuer TEXT,
  doc_date TEXT,
  year INTEGER,
  title TEXT NOT NULL,
  original_name TEXT NOT NULL,
  source TEXT,
  stored_path TEXT NOT NULL,
  pages INTEGER,
  bytes INTEGER NOT NULL,
  text TEXT,
  data TEXT,
  status TEXT NOT NULL CHECK (status IN ('parsed', 'stored', 'error')),
  message TEXT,
  imported_at TEXT NOT NULL
);
CREATE INDEX documents_kind ON documents(kind, doc_date);

CREATE TABLE paychecks (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id),
  stub_key TEXT NOT NULL UNIQUE,
  person TEXT NOT NULL,
  employer TEXT NOT NULL,
  pay_date TEXT NOT NULL,
  period_start TEXT,
  period_end TEXT,
  advice_number TEXT,
  gross_cents INTEGER NOT NULL,
  net_cents INTEGER NOT NULL,
  federal_taxable_cents INTEGER,
  federal_taxable_ytd_cents INTEGER,
  deposit_mask TEXT,
  work_state TEXT,
  transaction_id TEXT REFERENCES transactions(id),
  created_at TEXT NOT NULL
);
CREATE INDEX paychecks_date ON paychecks(person, pay_date);

CREATE TABLE paycheck_lines (
  paycheck_id TEXT NOT NULL REFERENCES paychecks(id) ON DELETE CASCADE,
  n INTEGER NOT NULL,
  section TEXT NOT NULL,
  label TEXT NOT NULL,
  kind TEXT NOT NULL,
  current_cents INTEGER,
  ytd_cents INTEGER,
  hours REAL,
  rate REAL,
  PRIMARY KEY (paycheck_id, n)
);
CREATE INDEX paycheck_lines_kind ON paycheck_lines(kind);

CREATE TABLE people (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  birth_date TEXT,
  data TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE ss_earnings (
  person TEXT NOT NULL,
  year INTEGER NOT NULL,
  ss_cents INTEGER NOT NULL,
  medicare_cents INTEGER,
  document_id TEXT REFERENCES documents(id),
  PRIMARY KEY (person, year)
);
`;
