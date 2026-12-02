import type { SqlDriver } from "./db/driver.ts";
import type { CoreDeps } from "./deps.ts";
import type { ParsedRetirementStatement, PlanInvestment, PlanSource } from "./documents/retirementStatement.ts";

/** Account subtypes that are workplace plans with sources (pre-tax, Roth, employer). */
export const PLAN_SUBTYPES = ["401k", "401(k)", "403b", "457b", "401a"];

export interface PlanStatement {
  id: string;
  document_id: string;
  account_id: string | null;
  plan: string | null;
  period_start: string;
  period_end: string;
  ending_cents: number | null;
  rate_of_return_pct: number | null;
  summary: Record<string, number>;
  sources: PlanSource[];
  investments: PlanInvestment[];
}

interface Row {
  id: string;
  document_id: string;
  account_id: string | null;
  plan: string | null;
  period_start: string;
  period_end: string;
  ending_cents: number | null;
  rate_of_return_pct: number | null;
  summary: string;
  sources: string;
  investments: string;
}

const view = (r: Row): PlanStatement => ({
  ...r,
  summary: JSON.parse(r.summary) as Record<string, number>,
  sources: JSON.parse(r.sources) as PlanSource[],
  investments: JSON.parse(r.investments) as PlanInvestment[],
});

const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Keep a statement read from a document, matched to its plan account when one fits. */
export async function saveRetirementStatement(
  deps: CoreDeps,
  documentId: string,
  person: string,
  s: ParsedRetirementStatement,
): Promise<{ account_id: string | null }> {
  const { db } = deps;
  const marks = PLAN_SUBTYPES.map(() => "?").join(", ");
  const plans = await db.all<{ id: string; name: string; owner_id: string }>(
    `SELECT id, name, owner_id FROM accounts WHERE type = 'investment' AND closed_at IS NULL AND LOWER(COALESCE(subtype, '')) IN (${marks})`,
    PLAN_SUBTYPES,
  );
  const theirs = plans.filter((p) => p.owner_id === person);
  const pool = theirs.length ? theirs : plans;
  const named = s.plan ? pool.filter((p) => words(p.name).includes(words(s.plan!))) : [];
  const account = named.length === 1 ? named[0]! : pool.length === 1 ? pool[0]! : null;
  await db.run(
    `INSERT INTO retirement_statements (id, document_id, account_id, person, plan, period_start, period_end, ending_cents,
       rate_of_return_pct, summary, sources, investments, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      deps.newId(), documentId, account?.id ?? null, person, s.plan, s.period_start, s.period_end,
      s.summary.ending ?? (s.sources.length ? s.sources.reduce((n, x) => n + x.balance_cents, 0) : null), s.rate_of_return_pct,
      JSON.stringify(s.summary), JSON.stringify(s.sources), JSON.stringify(s.investments), deps.now().toISOString(),
    ],
  );
  return { account_id: account?.id ?? null };
}

/** Each plan account's newest statement (latest period end; the shortest period on a tie). */
export async function latestPlanStatements(db: SqlDriver): Promise<Map<string, PlanStatement>> {
  const rows = await db.all<Row>(
    `SELECT id, document_id, account_id, plan, period_start, period_end, ending_cents, rate_of_return_pct, summary, sources, investments
     FROM retirement_statements WHERE account_id IS NOT NULL ORDER BY period_end DESC, period_start DESC`,
  );
  const out = new Map<string, PlanStatement>();
  for (const r of rows) if (!out.has(r.account_id!)) out.set(r.account_id!, view(r));
  return out;
}

/** The newest statement of an account that starts on January 1 of the year: what went in so far that year, by source. */
export async function yearToDateStatement(db: SqlDriver, accountId: string, year: number): Promise<PlanStatement | null> {
  const rows = await db.all<Row>(
    `SELECT id, document_id, account_id, plan, period_start, period_end, ending_cents, rate_of_return_pct, summary, sources, investments
     FROM retirement_statements WHERE account_id = ? AND period_start = ? AND period_end <= ? ORDER BY period_end DESC LIMIT 1`,
    [accountId, `${year}-01-01`, `${year}-12-31`],
  );
  return rows[0] ? view(rows[0]) : null;
}

/** Roth and pre-tax money in a statement's balances. After-tax money counts as pre-tax: its earnings are taxed when they come out. */
export function splitOf(s: Pick<PlanStatement, "sources">): { roth_cents: number; traditional_cents: number } {
  let roth = 0;
  let traditional = 0;
  for (const x of s.sources) {
    if (x.treatment === "roth") roth += x.balance_cents;
    else traditional += x.balance_cents;
  }
  return { roth_cents: roth, traditional_cents: traditional };
}

/** What went in during the period: the person's own deferrals (pre-tax and Roth), and everything that counts toward the plan's limit on all additions. */
export function contributionsOf(s: Pick<PlanStatement, "sources">): { deferral_cents: number; additions_cents: number; by_source: { name: string; kind: string; cents: number }[] } {
  let deferral = 0;
  let additions = 0;
  const bySource: { name: string; kind: string; cents: number }[] = [];
  for (const x of s.sources) {
    // Rollovers and conversions move money that was already in; they aren't new additions.
    if (x.kind === "rollover" || x.kind === "conversion") continue;
    additions += x.period_cents;
    if (x.kind === "deferral") deferral += x.period_cents;
    if (x.period_cents) bySource.push({ name: x.name, kind: x.kind, cents: x.period_cents });
  }
  return { deferral_cents: deferral, additions_cents: additions, by_source: bySource };
}
