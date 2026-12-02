/**
 * Retirement plan statements read from the plan's PDF.
 *
 * - One row per statement: the period, the account summary, the funds, and
 *   the contribution summary by source (each source's money in during the
 *   period and its balance). JSON columns, since plans name their sources
 *   their own way.
 * - `account_id` is the plan account the statement was matched to, or null
 *   when no account matched. The newest statement of an account sets its tax
 *   split; a YTD statement splits the year's contributions into the
 *   person's deferrals and everything else.
 */
export const retirementStatements = `
CREATE TABLE retirement_statements (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL UNIQUE REFERENCES documents(id),
  account_id TEXT REFERENCES accounts(id),
  person TEXT,
  plan TEXT,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  ending_cents INTEGER,
  rate_of_return_pct REAL,
  summary TEXT NOT NULL,
  sources TEXT NOT NULL,
  investments TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX retirement_statements_account ON retirement_statements(account_id, period_end);
`;
