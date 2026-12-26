import type { SqlDriver } from "./db/driver.ts";
import type { PayLineKind } from "./documents/types.ts";
import type { CategoryTotal } from "./insights.ts";
import { COUNTED_SQL } from "./queries.ts";
import { type FiledReturn, filedReturns } from "./taxForms.ts";
import { shortDay } from "./util/money.ts";

/**
 * Where the money came from and where it went, for the Spending page's flow
 * chart. Two views of the same period:
 *
 * - take-home: what reached the bank, and what it was spent on.
 * - full pay: pay before deductions, from the pay stubs, with the employer's
 *   contributions. Taxes, retirement, the HSA and stock come off first; the
 *   part paid to the bank then splits into spending and saving.
 *
 * Both sides of each view always add up. Whatever the named lines don't
 * explain is shown as saved (or as drawn from savings), never dropped.
 */

export interface FlowItem {
  key: string;
  label: string;
  cents: number;
  /** What the item links to: a category, a category group, or the pay stubs. */
  category_id?: string;
  group_id?: string;
  from_stubs?: boolean;
}

export interface FlowView {
  sources: FlowItem[];
  /** Paid out before the money reached the bank. Empty in the take-home view. */
  direct: FlowItem[];
  /** What the money in the bank went to, saving included. */
  bank: FlowItem[];
  total_cents: number;
  bank_cents: number;
}

export interface MoneyFlow {
  take_home: FlowView;
  /** Null when no pay stub falls in the period. */
  full: FlowView | null;
  /** True when some pay stub is on file, for any period. */
  has_stubs: boolean;
  /** What the full view leaves uncertain, in plain sentences. */
  notes: string[];
}

const dollars = (c: number) => `$${Math.round(Math.abs(c) / 100).toLocaleString("en-US")}`;
const PAYCHECK = "income.paycheck";
const TAXES_PAID = "financial.taxes";
const sum = (items: { cents: number }[]) => items.reduce((n, i) => n + i.cents, 0);
const positive = (items: FlowItem[]) => items.filter((i) => i.cents > 0);

/** Bank totals as money in and money out. A category with more refunds than charges is money in. */
function bankSides(categories: CategoryTotal[]): { sources: FlowItem[]; spending: FlowItem[] } {
  const sources: FlowItem[] = [];
  const groups = new Map<string, FlowItem>();
  const reversed: FlowItem[] = [];
  for (const c of categories) {
    if (c.kind === "income") {
      if (c.total_cents > 0) sources.push({ key: c.category_id, label: c.name, cents: c.total_cents, category_id: c.category_id });
      else if (c.total_cents < 0) reversed.push({ key: c.category_id, label: `${c.name} paid back`, cents: -c.total_cents, category_id: c.category_id });
    } else if (c.total_cents > 0) {
      sources.push({ key: `refund:${c.category_id}`, label: `${c.name} refunds`, cents: c.total_cents, category_id: c.category_id });
    } else if (c.total_cents < 0) {
      const g = groups.get(c.group_id) ?? { key: c.group_id, label: c.group_name, cents: 0, group_id: c.group_id };
      g.cents -= c.total_cents;
      groups.set(c.group_id, g);
    }
  }
  const largest = (a: FlowItem, b: FlowItem) => b.cents - a.cents;
  return { sources: sources.sort(largest), spending: [...[...groups.values()].sort(largest), ...reversed] };
}

/** Close the view: what's left over was saved, and a shortfall came from savings. */
function balance(sources: FlowItem[], direct: FlowItem[], spending: FlowItem[], savedLabel: string): FlowView {
  const left = sum(sources) - sum(direct) - sum(spending);
  const ins = left < 0 ? [...sources, { key: "savings", label: "From savings", cents: -left }] : sources;
  const bank = left > 0 ? [...spending, { key: "saved", label: savedLabel, cents: left }] : spending;
  return { sources: ins, direct, bank, total_cents: sum(ins), bank_cents: sum(bank) };
}

interface StubRow {
  id: string;
  pay_date: string;
  net_cents: number;
  transaction_id: string | null;
}

/** A stub belongs to the day its deposit arrived, so it lines up with the bank; without one, to its pay date. */
const STUB_DAY = "COALESCE((SELECT x.posted_date FROM transactions x WHERE x.id = p.transaction_id), p.pay_date)";

async function stubTotals(db: SqlDriver, from: string, to: string) {
  const stubs = await db.all<StubRow>(`SELECT p.id, p.pay_date, p.net_cents, p.transaction_id FROM paychecks p WHERE ${STUB_DAY} BETWEEN ? AND ? ORDER BY p.pay_date`, [from, to]);
  const lines = await db.all<{ kind: PayLineKind; stock: number; cents: number }>(
    `SELECT l.kind, (LOWER(l.label) LIKE '%stock%' OR LOWER(l.label) LIKE '%rsu%') AS stock, SUM(l.current_cents) AS cents
     FROM paycheck_lines l JOIN paychecks p ON p.id = l.paycheck_id
     WHERE ${STUB_DAY} BETWEEN ? AND ? AND l.current_cents IS NOT NULL GROUP BY 1, 2`,
    [from, to],
  );
  // Earnings as printed; deductions print negative, so they flip to a positive amount.
  const earned = (...kinds: PayLineKind[]) => lines.filter((l) => kinds.includes(l.kind)).reduce((n, l) => n + l.cents, 0);
  // Company contributions print as plain amounts, whatever their sign.
  const company = (kind: PayLineKind) => Math.abs(earned(kind));
  const taken = (...kinds: PayLineKind[]) => -earned(...kinds);
  // Vested shares count as pay and then come back off, less the shares sold for tax: what's left is stock kept.
  const stockKept = Math.max(0, -lines.filter((l) => l.kind === "offset" && l.stock).reduce((n, l) => n + l.cents, 0));
  return { stubs, earned, company, taken, stockKept };
}

export async function moneyFlow(db: SqlDriver, from: string, to: string, categories: CategoryTotal[]): Promise<MoneyFlow> {
  const { sources, spending } = bankSides(categories);
  const takeHome = balance(sources, [], spending, "Saved");
  const { stubs, earned, company, taken, stockKept } = await stubTotals(db, from, to);
  const hasStubs = stubs.length > 0 || (await db.all("SELECT 1 FROM paychecks LIMIT 1")).length > 0;
  if (!stubs.length) return { take_home: takeHome, full: null, has_stubs: hasStubs, notes: [] };

  const notes: string[] = [];
  const wholeYear = from.endsWith("-01-01") && to === `${from.slice(0, 4)}-12-31`;
  const year = Number(from.slice(0, 4));

  // Money in: pay from the stubs, then what else reached the bank. The stubs' own deposits aren't counted twice.
  const match = company("401k_match");
  const hsaCompany = company("hsa_employer");
  const stub = (key: string, label: string, cents: number): FlowItem => ({ key, label, cents, from_stubs: true });
  const pay = positive([
    stub("salary", "Salary", earned("regular", "other_earnings")),
    stub("bonus", "Bonus", earned("bonus")),
    stub("stock", "Stock vests", earned("stock")),
    stub("match", "Employer 401(k) match", match),
    stub("hsa_employer", "Employer HSA money", hsaCompany),
  ]);
  const deposits = await db.all<{ category_id: string; cents: number }>(
    `SELECT t.category_id, SUM(t.amount_cents) AS cents FROM transactions t JOIN categories c ON c.id = t.category_id
     WHERE ${COUNTED_SQL} AND c.kind = 'income' AND t.posted_date BETWEEN ? AND ?
       AND COALESCE(t.parent_id, t.id) IN (SELECT transaction_id FROM paychecks WHERE transaction_id IS NOT NULL) GROUP BY 1`,
    [from, to],
  );
  const onStubs = new Map(deposits.map((d) => [d.category_id, d.cents]));
  let other = positive(sources.map((s) => ({ ...s, cents: s.cents - (onStubs.get(s.key) ?? 0) })));
  const loose = other.find((s) => s.key === PAYCHECK);
  if (loose) {
    loose.label = "Take-home pay, no stub";
    const days = await db.all<{ d: string }>(
      `SELECT DISTINCT t.posted_date AS d FROM transactions t WHERE ${COUNTED_SQL} AND t.category_id = ? AND t.amount_cents > 0 AND t.posted_date BETWEEN ? AND ?
         AND COALESCE(t.parent_id, t.id) NOT IN (SELECT transaction_id FROM paychecks WHERE transaction_id IS NOT NULL) ORDER BY 1`,
      [PAYCHECK, from, to],
    );
    const which = days.length <= 3 ? days.map((x) => shortDay(x.d)).join(" and ").replace(/ and (?=.* and )/g, ", ") : `${days.length} paychecks`;
    notes.push(`${which} ${days.length === 1 ? "shows" : "show"} only take-home pay, because ${days.length === 1 ? "its pay stub isn't" : "their pay stubs aren't"} in yet.`);
  }

  // Money that never reached the bank.
  const federal = taken("federal_tax");
  const direct: FlowItem[] = [
    stub("federal", "Federal tax withheld", federal),
    stub("payroll_tax", "Social Security, Medicare, state", taken("ss_tax", "medicare_tax", "state_tax", "state_payroll_tax", "local_tax", "other_tax")),
    stub("401k", match ? "401(k), match included" : "401(k)", taken("401k_pretax", "401k_roth", "401k_aftertax") + match),
    stub("hsa", "HSA", taken("hsa") + hsaCompany),
    stub("espp", "Stock plan (ESPP)", taken("espp")),
    stub("stock_kept", "Vested stock kept", stockKept),
    stub("health_insurance", "Health insurance", taken("health")),
    stub("fsa", "FSA", taken("fsa")),
  ];
  // Take-home pay the bank data never shows, because it begins later or the money went to another account.
  const start = (await db.all<{ d: string | null }>("SELECT MIN(t.posted_date) AS d FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE t.removed_at IS NULL AND a.type = 'depository'"))[0]?.d ?? null;
  const unseen = stubs.filter((s) => !s.transaction_id);
  const early = unseen.filter((s) => !start || s.pay_date < start).reduce((n, s) => n + s.net_cents, 0);
  const elsewhere = unseen.reduce((n, s) => n + s.net_cents, 0) - early;
  const untracked = [stub("before", "Before tracking began", early), stub("elsewhere", "Paid to another account", elsewhere)];
  if (early > 0) notes.push(`${dollars(early)} of take-home pay came before ${start ? `${shortDay(start)}, when your bank history starts` : "your bank history starts"}, so the hub can't say where it went.`);
  if (elsewhere > 0) notes.push(`${dollars(elsewhere)} of take-home pay has no matching deposit in the accounts tracked here.`);
  // Whatever the stubs take off (or add) under a line this doesn't know, so each stub adds up to its net pay.
  const net = stubs.reduce((n, s) => n + s.net_cents, 0);
  let unexplained = sum(pay) - sum(direct) - net;

  let out = spending;
  if (wholeYear) {
    const returns = await filedReturns(db);
    const filed = returns.find((r) => r.tax_year === year);
    if (filed) {
      ({ other, out, unexplained } = settleTaxes(filed, federal, direct, other, out, categories, unexplained));
      notes.push(`Federal tax is the actual figure from your ${year} return.`);
    } else {
      notes.push(`Taxes are what was withheld from pay. Once your ${year} return is in, its actual tax replaces the federal part.`);
    }
    // A refund or balance for an earlier year is already counted in that year.
    for (const r of returns.filter((x) => x.tax_year < year)) {
      const moved = await settledLater(db, r, from, to);
      for (const m of moved) {
        if (m.cents > 0) other = positive(other.map((s) => (s.key === m.category_id ? { ...s, cents: s.cents - m.cents } : s)));
        else out = positive(out.map((s) => (s.key === m.group_id ? { ...s, cents: s.cents + m.cents } : s)));
        notes.push(`The ${dollars(m.cents)} ${m.cents > 0 ? "refund" : "tax payment"} on ${shortDay(m.posted_date)} belongs to ${r.tax_year}, so it's left out here.`);
      }
    }
  }
  const extra: FlowItem[] = unexplained < 0 ? [stub("other_pay", "Other pay", -unexplained)] : [];
  const rest: FlowItem[] = [stub("other_deductions", "Other deductions", Math.max(0, unexplained)), ...untracked];
  return {
    take_home: takeHome,
    full: balance([...pay, ...extra, ...other], positive([...direct, ...rest]), out, "Saved in the bank"),
    has_stubs: true,
    notes,
  };
}

/**
 * The year's federal tax as filed, in place of what was withheld. The return's
 * own sum holds: tax = payments + owed - refund. Payments beyond the stubs'
 * withholding came from the bank (taken out of spending, or it would count
 * twice) or from somewhere the hub doesn't see, such as another W-2.
 */
function settleTaxes(filed: FiledReturn, withheld: number, direct: FlowItem[], other: FlowItem[], out: FlowItem[], categories: CategoryTotal[], unexplained: number) {
  const line = direct.find((d) => d.key === "federal")!;
  line.label = "Federal income tax";
  line.cents = filed.total_tax_cents;
  if (filed.refund_cents > 0) direct.splice(1, 0, { key: "tax_refund", label: "Tax refund to come", cents: filed.refund_cents });
  const beyond = filed.total_tax_cents + filed.refund_cents - filed.owed_cents - withheld;
  const paid = categories.find((c) => c.category_id === TAXES_PAID && c.total_cents < 0);
  const fromBank = Math.min(paid ? -paid.total_cents : 0, Math.max(0, beyond));
  const spending = fromBank && paid ? positive(out.map((s) => (s.key === paid.group_id ? { ...s, cents: s.cents - fromBank } : s))) : out;
  const added = positive([
    { key: "tax_owed", label: "Tax paid after filing", cents: filed.owed_cents },
    { key: "tax_other", label: "Other tax payments and credits", cents: beyond - fromBank },
  ]);
  // Withheld on the stubs but not on the return.
  return { other: [...other, ...added], out: spending, unexplained: unexplained + Math.max(0, -beyond) };
}

/** Bank rows that settled an earlier year's return: the refund, or the balance paid, to the dollar. */
async function settledLater(db: SqlDriver, r: FiledReturn, from: string, to: string) {
  const cents = r.refund_cents || -r.owed_cents;
  if (!cents) return [];
  return db.all<{ posted_date: string; cents: number; category_id: string; group_id: string }>(
    `SELECT t.posted_date, t.amount_cents AS cents, t.category_id, c.group_id FROM transactions t JOIN categories c ON c.id = t.category_id
     WHERE ${COUNTED_SQL} AND t.amount_cents = ? AND t.posted_date BETWEEN ? AND ? AND (c.kind = 'income' OR c.id = ?) ORDER BY 1 LIMIT 1`,
    [cents, from, to, TAXES_PAID],
  );
}
