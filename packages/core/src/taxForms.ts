import type { SqlDriver } from "./db/driver.ts";
import { getSetting } from "./db/seed.ts";
import type { CoreDeps } from "./deps.ts";
import { BOX_LABELS, type ParsedTaxForm, type TaxFormType } from "./documents/taxForms.ts";
import { PLAN_SUBTYPES } from "./retirementPlan.ts";
import { type FilingStatus, TAX_YEARS, taxParams } from "./tax/params.ts";

/**
 * Tax forms kept from documents, and what they tell the plan: the capital
 * loss carried into this year (from last year's 1099s) and the gains realized
 * so far this year (from a broker's tax summary).
 */

export interface TaxFormView {
  id: string;
  document_id: string;
  title: string;
  person: string | null;
  account_id: string | null;
  account_name: string | null;
  account_mask: string | null;
  account_label: string | null;
  form: TaxFormType;
  tax_year: number;
  year_to_date: boolean;
  as_of: string | null;
  payer: string | null;
  boxes: Record<string, number>;
  codes: string[];
}

interface Row extends Omit<TaxFormView, "boxes" | "codes" | "year_to_date"> {
  boxes: string;
  codes: string;
  year_to_date: number;
}

/** Keep a form read from a document, matched to an account when one fits. */
export async function saveTaxForm(deps: CoreDeps, documentId: string, person: string | null, f: ParsedTaxForm): Promise<{ account_id: string | null }> {
  const { db } = deps;
  let accountId: string | null = null;
  if (f.account_mask) {
    // Only investment accounts get these forms; a card can share the last four.
    const hits = await db.all<{ id: string; subtype: string | null }>("SELECT id, subtype FROM accounts WHERE mask = ? AND type = 'investment' AND closed_at IS NULL", [f.account_mask]);
    const hsa = f.form === "5498-SA" ? hits.filter((h) => (h.subtype ?? "").toLowerCase() === "hsa") : [];
    if (hsa.length === 1) accountId = hsa[0]!.id;
    else if (hits.length === 1) accountId = hits[0]!.id;
  } else if (f.form === "1099-R") {
    // A plan's 1099-R prints no account number: the person's workplace plan, when there's just one.
    const marks = PLAN_SUBTYPES.map(() => "?").join(", ");
    const plans = await db.all<{ id: string; owner_id: string }>(
      `SELECT id, owner_id FROM accounts WHERE type = 'investment' AND closed_at IS NULL AND LOWER(COALESCE(subtype, '')) IN (${marks})`,
      PLAN_SUBTYPES,
    );
    const theirs = person ? plans.filter((p) => p.owner_id === person) : [];
    const pool = theirs.length ? theirs : plans;
    if (pool.length === 1) accountId = pool[0]!.id;
  }
  await db.run(
    `INSERT INTO tax_forms (id, document_id, person, account_id, account_mask, account_label, form, tax_year, year_to_date, as_of, payer, boxes, codes, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      deps.newId(), documentId, person, accountId, f.account_mask, f.account_label, f.form, f.tax_year, f.year_to_date ? 1 : 0, f.as_of, f.payer,
      JSON.stringify(f.boxes), JSON.stringify(f.codes), deps.now().toISOString(),
    ],
  );
  return { account_id: accountId };
}

export async function listTaxForms(db: SqlDriver, filter: { year?: number } = {}): Promise<TaxFormView[]> {
  const rows = await db.all<Row>(
    `SELECT t.id, t.document_id, d.title, t.person, t.account_id, a.name AS account_name, t.account_mask, t.account_label, t.form, t.tax_year,
       t.year_to_date, t.as_of, t.payer, t.boxes, t.codes
     FROM tax_forms t JOIN documents d ON d.id = t.document_id LEFT JOIN accounts a ON a.id = t.account_id
     ${filter.year ? "WHERE t.tax_year = ?" : ""}
     ORDER BY t.tax_year DESC, t.form, COALESCE(t.as_of, '') DESC, d.title`,
    filter.year ? [filter.year] : [],
  );
  return rows.map((r) => ({ ...r, year_to_date: !!r.year_to_date, boxes: JSON.parse(r.boxes) as Record<string, number>, codes: JSON.parse(r.codes) as string[] }));
}

export interface FiledReturn {
  tax_year: number;
  document_id: string;
  total_tax_cents: number;
  /** Money coming back: refunded, or overpaid and applied to the next year. */
  refund_cents: number;
  /** Tax still owed at filing, without any penalty added to it. */
  owed_cents: number;
}

/** Federal returns on file, newest year first. A year with two keeps the one added last. */
export async function filedReturns(db: SqlDriver): Promise<FiledReturn[]> {
  const rows = await db.all<{ tax_year: number; document_id: string; boxes: string }>("SELECT tax_year, document_id, boxes FROM tax_forms WHERE form = '1040' ORDER BY tax_year DESC, created_at DESC, id DESC");
  const out: FiledReturn[] = [];
  for (const r of rows) {
    if (out.some((x) => x.tax_year === r.tax_year)) continue;
    const b = JSON.parse(r.boxes) as Record<string, number>;
    const tax = b.total_tax ?? 0;
    const payments = b.total_payments ?? 0;
    out.push({ tax_year: r.tax_year, document_id: r.document_id, total_tax_cents: tax, refund_cents: Math.max(0, payments - tax), owed_cents: Math.max(0, tax - payments) });
  }
  return out;
}

export interface Gains {
  short_term_cents: number;
  long_term_cents: number;
}

export interface CapitalGainsYear extends Gains {
  year: number;
  /** True when every account's numbers come from a final 1099 or a summary taken after the year ended. */
  final: boolean;
  /** The forms counted, one per account. */
  from: { document_id: string; account_id: string | null; title: string; account: string; short_term_cents: number; long_term_cents: number; year_to_date: boolean; as_of: string | null }[];
  /** Loss carried in from the year before; null when that year has no forms. */
  carry_in: Gains | null;
  /** Loss carried to the next year, when this year is final. */
  carry_out: Gains | null;
}

const net = (f: TaxFormView): Gains => ({
  // Stock plan sales: the basis adjusted for the pay already taxed, when the 1099 gives it.
  short_term_cents: f.boxes.short_term_gain_adjusted ?? f.boxes.short_term_gain ?? 0,
  // Capital gain distributions are long-term gains too.
  long_term_cents: (f.boxes.long_term_gain_adjusted ?? f.boxes.long_term_gain ?? 0) + (f.boxes.capital_gain_distributions ?? 0),
});

/**
 * The Schedule D capital loss carryover worksheet: what's left of a net loss
 * after the year's deduction (`limitCents`, $3,000 for most), kept as short-
 * or long-term. Assumes taxable income above zero.
 */
export function lossCarryover(g: Gains, limitCents: number): Gains {
  const total = g.short_term_cents + g.long_term_cents;
  if (total >= 0) return { short_term_cents: 0, long_term_cents: 0 };
  const deduction = Math.min(limitCents, -total);
  const stLoss = Math.max(0, -g.short_term_cents);
  const ltGain = Math.max(0, g.long_term_cents);
  const stCarry = Math.max(0, stLoss - (deduction + ltGain));
  const ltLoss = Math.max(0, -g.long_term_cents);
  const stGain = Math.max(0, g.short_term_cents);
  const ltCarry = Math.max(0, ltLoss - (stGain + Math.max(0, deduction - stLoss)));
  return { short_term_cents: stCarry ? -stCarry : 0, long_term_cents: ltCarry ? -ltCarry : 0 };
}

/**
 * Capital gains by year from the kept forms. Per account, a final 1099 wins
 * over a tax summary, and a summary taken after the year ended over one
 * taken during it. Losses beyond the yearly limit carry forward year to year.
 */
export async function capitalGainsByYear(db: SqlDriver, limitCents: number): Promise<CapitalGainsYear[]> {
  const forms = (await listTaxForms(db)).filter((f) => f.form === "1099" || f.form === "tax_summary");
  const years = [...new Set(forms.map((f) => f.tax_year))].sort((a, b) => a - b);
  const out: CapitalGainsYear[] = [];
  for (const year of years) {
    const best = new Map<string, TaxFormView>();
    const rank = (f: TaxFormView) => (f.form === "1099" ? 2 : f.year_to_date ? 0 : 1);
    for (const f of forms.filter((x) => x.tax_year === year)) {
      const key = f.account_id ?? `mask:${f.account_mask ?? f.document_id}`;
      const prior = best.get(key);
      if (!prior || rank(f) > rank(prior) || (rank(f) === rank(prior) && (f.as_of ?? "") > (prior.as_of ?? ""))) best.set(key, f);
    }
    const from = [...best.values()].map((f) => ({
      document_id: f.document_id,
      account_id: f.account_id,
      title: f.title,
      account: f.account_name ?? (f.account_mask ? `··${f.account_mask}` : "an account"),
      ...net(f),
      year_to_date: f.year_to_date,
      as_of: f.as_of,
    }));
    const realized: Gains = {
      short_term_cents: from.reduce((n, x) => n + x.short_term_cents, 0),
      long_term_cents: from.reduce((n, x) => n + x.long_term_cents, 0),
    };
    const before = out.find((y) => y.year === year - 1);
    const carryIn = before ? before.carry_out : null;
    const total: Gains = {
      short_term_cents: realized.short_term_cents + (carryIn?.short_term_cents ?? 0),
      long_term_cents: realized.long_term_cents + (carryIn?.long_term_cents ?? 0),
    };
    const final = from.every((x) => !x.year_to_date);
    out.push({ year, ...realized, final, from, carry_in: carryIn, carry_out: final ? lossCarryover(total, limitCents) : null });
  }
  return out;
}

const dollars = (c: number) => `$${Math.round(Math.abs(c) / 100).toLocaleString("en-US")}`;
const day = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const signed = (g: Gains) =>
  [
    g.short_term_cents ? `${dollars(g.short_term_cents)} short-term ${g.short_term_cents < 0 ? "loss" : "gain"}` : "",
    g.long_term_cents ? `${dollars(g.long_term_cents)} long-term ${g.long_term_cents < 0 ? "loss" : "gain"}` : "",
  ]
    .filter(Boolean)
    .join(" and ");

/**
 * Capital gains for this year's tax estimate: sales realized so far (from a
 * tax summary) plus any loss carried in from last year's forms. Null when no
 * form says anything about either.
 */
export async function capitalGainsForTax(
  db: SqlDriver,
  year: number,
  limitCents: number,
  /** ESPP sale income that's taxed as pay, from the pay stubs or worked out from the sales. */
  esppIncomeCents = 0,
  /** The part of it from shares held over a year, whose gain is long-term. */
  esppLongTermCents = 0,
): Promise<(Gains & { source: string }) | null> {
  const all = await capitalGainsByYear(db, limitCents);
  const found = all.find((y) => y.year === year);
  // A broker's tax summary uses the ESPP purchase price as basis, so its gain repeats the discount the
  // pay stubs already taxed. A final 1099 gives the adjusted basis instead; until then, take it out here.
  const summaries = found ? found.from.filter((f) => f.year_to_date) : [];
  const esppAdjust = summaries.length && esppIncomeCents > 0 ? esppIncomeCents : 0;
  const thisYear = found && esppAdjust ? { ...found, short_term_cents: found.short_term_cents - (esppAdjust - esppLongTermCents), long_term_cents: found.long_term_cents - esppLongTermCents } : found;
  const last = all.find((y) => y.year === year - 1);
  const carry = last?.carry_out ?? null;
  const hasCarry = !!carry && (carry.short_term_cents !== 0 || carry.long_term_cents !== 0);
  if (!thisYear && !hasCarry) return null;
  const parts: string[] = [];
  if (thisYear) {
    const sold = thisYear.from
      .map((f) => `${signed(f) || "no gain or loss"} in ${f.account}${f.year_to_date && f.as_of ? ` (tax summary to ${day(f.as_of)})` : ""}`)
      .join("; ");
    parts.push(`Sales so far this year: ${sold}. Accounts without a ${year} tax summary aren't counted.`);
    if (esppAdjust)
      parts.push(
        `Less ${dollars(esppAdjust)} of ESPP discount already taxed as pay: the tax summary uses the purchase price as basis, so its gain counts the discount twice. The 1099's adjusted basis replaces this in February.`,
      );
  }
  if (hasCarry) parts.push(`Carried in from ${year - 1}: a ${signed(carry!)}, from that year's 1099s after the ${dollars(limitCents)} deduction.`);
  else if (last?.final) parts.push(`Nothing carried in from ${year - 1}.`);
  return {
    short_term_cents: (thisYear?.short_term_cents ?? 0) + (carry?.short_term_cents ?? 0),
    long_term_cents: (thisYear?.long_term_cents ?? 0) + (carry?.long_term_cents ?? 0),
    source: parts.join(" "),
  };
}

/** The yearly capital loss deduction under the profile's filing status. */
export async function capitalLossLimitCents(db: SqlDriver, year: number): Promise<number> {
  const profile = await getSetting<{ filing_status?: FilingStatus } | null>(db, "plan_profile", null);
  const params = taxParams(TAX_YEARS.includes(year) ? year : Math.max(...TAX_YEARS));
  return params.capitalLossLimit[profile?.filing_status ?? "single"] * 100;
}

export interface TaxFormsOverview {
  forms: TaxFormView[];
  box_labels: Record<string, string>;
  capital_gains: CapitalGainsYear[];
  /** What the forms say that's worth a look, in words. */
  notes: string[];
}

/** Every kept form with the capital gains worked out from them, newest year first. */
export async function taxFormsOverview(db: SqlDriver, today: string, filter: { year?: number } = {}): Promise<TaxFormsOverview> {
  const year = Number(today.slice(0, 4));
  const forms = await listTaxForms(db, filter);
  const gains = (await capitalGainsByYear(db, await capitalLossLimitCents(db, year))).reverse();
  const notes: string[] = [];
  for (const f of forms) {
    if (f.form !== "1099-R") continue;
    const code = f.codes.join("");
    const taxable = f.boxes.taxable ?? 0;
    if (/G/.test(code) && taxable > 0) {
      notes.push(`${f.tax_year}: ${dollars(f.boxes.gross ?? 0)} moved from the ${f.account_label ?? "plan"} by direct rollover (code G), ${dollars(taxable)} of it taxable: earnings on after-tax money before it went to Roth. The ${year} amount isn't known until next year's 1099-R, so the estimate counts none.`);
    } else if (/P|8/.test(code)) {
      notes.push(`${f.tax_year}: ${dollars(f.boxes.gross ?? 0)} returned from the ${f.account_label ?? "plan"} as an excess contribution (code ${code})${taxable ? `, ${dollars(taxable)} taxable` : ""}.`);
    }
  }
  for (const g of gains) {
    const summaries = g.from.filter((x) => !x.year_to_date && /summary/i.test(x.title));
    if (g.final && summaries.length) notes.push(`${g.year}: ${summaries.map((x) => x.account).join(", ")} counts from the broker's tax summary; that year's 1099 would be exact.`);
  }
  return { forms, box_labels: BOX_LABELS, capital_gains: gains, notes };
}
