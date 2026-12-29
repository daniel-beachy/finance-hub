import type { SqlDriver } from "./db/driver.ts";
import { DEFAULT_OWNER_ID, getSetting } from "./db/seed.ts";
import type { CoreDeps } from "./deps.ts";
import { addDays } from "./util/money.ts";
import { TAX_YEARS, taxParams } from "./tax/params.ts";
import { deferralLimitCents } from "./tax/federal.ts";
import { contributionsOf, latestPlanStatements, yearToDateStatement } from "./retirementPlan.ts";

/**
 * Net worth and investments (docs/PLAN.md M7): asset classes, allocation,
 * contributions against the year's limits, RSU vest calendars, net worth by
 * bucket, and quarterly snapshots. Everything here reads; the edits are in
 * mutations.ts so they share the change log and undo.
 */

export type AssetClass = "us_stock" | "intl_stock" | "bond" | "cash" | "real_estate" | "other";

export const ASSET_CLASSES: readonly AssetClass[] = ["us_stock", "intl_stock", "bond", "cash", "real_estate", "other"];

export const ASSET_CLASS_LABELS: Record<AssetClass, string> = {
  us_stock: "US stocks",
  intl_stock: "International stocks",
  bond: "Bonds",
  cash: "Cash",
  real_estate: "Real estate",
  other: "Other or mixed",
};

export const TAX_TREATMENTS = ["taxable", "traditional", "roth", "hsa", "fsa", "espp", "rsu", "none"] as const;
export type TaxTreatment = (typeof TAX_TREATMENTS)[number];

// ---------------------------------------------------------------------------
// Asset classes

/** Widely held funds whose class the name alone doesn't make clear. */
const KNOWN_TICKERS: Record<string, AssetClass> = {};
for (const [cls, tickers] of [
  ["us_stock", "FXAIX FSKAX FZROX FNILX FSMAX FSMDX FSSNX VFIAX VFFSX VTSAX VTSMX VTI VOO SPY IVV ITOT SCHB SCHX SWPPX SWTSX VIIIX VINIX VTV VUG QQQ VXF VO VB IJH IJR RSP"],
  ["intl_stock", "FTIHX FZILX FSPSX FSGGX VTIAX VXUS VEA VWO IXUS IEFA IEMG VTMGX SWISX VFWAX"],
  ["bond", "FXNAX FUAMX FBND VBTLX VBMFX BND AGG BIV BSV TLT SCHZ VTEB VGIT VGSH BNDX"],
  ["cash", "SPAXX FDRXX FZFXX FCASH VMFXX VMRXX SWVXX SPRXX FTEXX"],
  ["real_estate", "VNQ FREL VGSLX SCHH XLRE"],
] as const) {
  for (const t of tickers.split(" ")) KNOWN_TICKERS[t] = cls;
}

const NAME_RULES: [RegExp, AssetClass][] = [
  [/\b(MONEY MARKET|CASH RESERVES?|GOVERNMENT CASH|CORE POSITION|TREASURY MONEY)\b/, "cash"],
  [/\b(TARGET|FREEDOM 20\d\d|RETIREMENT 20\d\d|BALANCED|LIFECYCLE|ALLOCATION)\b/, "other"],
  [/\b(INTERNATIONAL|INTL|EMERGING|DEVELOPED|EX[ -]US|WORLD EX|PACIFIC|EUROPE)\b/, "intl_stock"],
  [/\b(BOND|TREASURY|AGGREGATE|FIXED INCOME|TIPS|MUNICIPAL)\b/, "bond"],
  [/\b(REIT|REAL ESTATE)\b/, "real_estate"],
  [/\b(500|TOTAL (STOCK|MARKET)|S ?& ?P|EXTENDED MARKET|LARGE CAP|MID CAP|SMALL CAP|GROWTH|VALUE|NASDAQ|DOW)\b/, "us_stock"],
];

/**
 * The asset class of a security, from a list of well-known funds, then its
 * name, then its type. A single stock counts as US stock. Anything unclear
 * is `other`, which the Investments page lets a person fix.
 */
export function classifySecurity(ticker: string | null, name: string | null, type: string | null): AssetClass {
  const t = (ticker ?? "").toUpperCase().trim();
  if (KNOWN_TICKERS[t]) return KNOWN_TICKERS[t]!;
  if ((type ?? "").toLowerCase() === "cash") return "cash";
  const text = `${name ?? ""} ${t.replace(/[._]/g, " ")}`.toUpperCase();
  for (const [re, cls] of NAME_RULES) if (re.test(text)) return cls;
  const kind = (type ?? "").toLowerCase();
  if (kind === "equity") return "us_stock";
  if (kind === "fixed income") return "bond";
  return "other";
}

/** Reclassify every security nobody has set by hand. Returns how many changed. */
export async function refreshSecurityClasses(db: SqlDriver): Promise<number> {
  const rows = await db.all<{ id: string; ticker: string | null; name: string | null; type: string | null; asset_class: string }>(
    "SELECT id, ticker, name, type, asset_class FROM securities WHERE asset_class_set_by IS NULL",
  );
  let changed = 0;
  for (const r of rows) {
    const cls = classifySecurity(r.ticker, r.name, r.type);
    if (cls === r.asset_class) continue;
    await db.run("UPDATE securities SET asset_class = ? WHERE id = ?", [cls, r.id]);
    changed++;
  }
  return changed;
}

// ---------------------------------------------------------------------------
// Tax split: one account holding money under more than one tax treatment

/** The treatments one account's balance can be split across (a 401(k)'s Roth and pre-tax sources). */
export const SPLIT_TREATMENTS = ["roth", "traditional"] as const;
export type SplitTreatment = (typeof SPLIT_TREATMENTS)[number];

export interface TaxSplit {
  /** When the amounts were read off the plan's "balance by source" page. */
  as_of: string;
  /** Cents by treatment on that date. Only the proportions are used afterwards. */
  parts: Partial<Record<SplitTreatment, number>>;
}

export function parseTaxSplit(text: string | null | undefined): TaxSplit | null {
  if (!text) return null;
  try {
    const v = JSON.parse(text) as TaxSplit;
    const total = Object.values(v.parts ?? {}).reduce((n, c) => n + (c ?? 0), 0);
    return total > 0 ? v : null;
  } catch {
    return null;
  }
}

export interface TaxSplitPart {
  treatment: SplitTreatment;
  cents: number;
}

/**
 * Divide a balance across a split's parts in proportion, exact to the cent:
 * each part is rounded down, then leftover cents go to the largest remainders.
 */
export function divideBySplit(cents: number, split: TaxSplit): TaxSplitPart[] {
  const parts = SPLIT_TREATMENTS.filter((t) => (split.parts[t] ?? 0) > 0).map((t) => ({ treatment: t, weight: split.parts[t]! }));
  const total = parts.reduce((n, p) => n + p.weight, 0);
  if (total <= 0) return [];
  const sign = cents < 0 ? -1 : 1;
  const abs = Math.abs(cents);
  const raw = parts.map((p) => (abs * p.weight) / total);
  const out = raw.map((r) => Math.floor(r));
  let left = abs - out.reduce((n, v) => n + v, 0);
  const order = raw.map((r, i) => ({ i, rem: r - Math.floor(r) })).sort((a, b) => b.rem - a.rem);
  for (const { i } of order) {
    if (left <= 0) break;
    out[i]! += 1;
    left--;
  }
  return parts.map((p, i) => ({ treatment: p.treatment, cents: sign * out[i]! }));
}

// ---------------------------------------------------------------------------
// Allocation

export interface Position {
  account_id: string;
  account_name: string;
  tax_treatment: string;
  security_id: string;
  ticker: string | null;
  security_name: string | null;
  asset_class: AssetClass;
  asset_class_set_by: string | null;
  as_of: string;
  quantity: number;
  price: number | null;
  value_cents: number;
  cost_basis_cents: number | null;
}

export interface AllocationSlice {
  key: string;
  label: string;
  value_cents: number;
  /** A fraction to three places; the slices of one breakdown always add to exactly 1. */
  share: number;
}

export interface InvestmentAccount {
  id: string;
  name: string;
  mask: string | null;
  subtype: string | null;
  tax_treatment: string;
  tax_treatment_set_by: string | null;
  owner_name: string;
  balance_cents: number;
  balance_as_of: string | null;
  /** What the latest positions add up to, or null when the account reports none. */
  positions_cents: number | null;
  positions_as_of: string | null;
  /** How the balance divides between Roth and pre-tax, when set. */
  tax_split: TaxSplit | null;
  /** The newest plan statement read from a document: its period, return, and balance by source. */
  plan_statement: {
    document_id: string;
    period_start: string;
    period_end: string;
    rate_of_return_pct: number | null;
    ending_cents: number | null;
    sources: { name: string; balance_cents: number; treatment: string; kind: string }[];
  } | null;
  hidden: boolean;
}

export interface Allocation {
  total_cents: number;
  by_asset_class: AllocationSlice[];
  by_tax_treatment: AllocationSlice[];
  positions: Position[];
  accounts: InvestmentAccount[];
}

export const TAX_TREATMENT_LABELS: Record<string, string> = {
  taxable: "Taxable",
  traditional: "Traditional (pre-tax)",
  roth: "Roth",
  hsa: "HSA",
  fsa: "FSA",
  espp: "ESPP",
  rsu: "RSU",
  none: "None",
};

/**
 * Shares that add to exactly 1.000: each value's share to three places,
 * with the rounding left over handed to the largest remainders.
 */
export function shares(values: number[]): number[] {
  const total = values.reduce((n, v) => n + v, 0);
  if (total <= 0) return values.map(() => 0);
  const raw = values.map((v) => (v / total) * 1000);
  const floors = raw.map(Math.floor);
  let left = 1000 - floors.reduce((n, v) => n + v, 0);
  const order = raw.map((r, i) => ({ i, rem: r - floors[i]! })).sort((a, b) => b.rem - a.rem || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) break;
    floors[i]!++;
    left--;
  }
  return floors.map((f) => f / 1000);
}

function slices(sums: Map<string, number>, label: (key: string) => string): AllocationSlice[] {
  const entries = [...sums].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const s = shares(entries.map(([, v]) => v));
  return entries.map(([key, value_cents], i) => ({ key, label: label(key), value_cents, share: s[i]! }));
}

/**
 * The day of an account's current positions, for a query over `accounts a`.
 * None when the bank feed has since listed the account as empty.
 */
export const LATEST_POSITIONS =
  "(SELECT MAX(x.as_of) FROM holdings x WHERE x.account_id = a.id AND (a.positions_empty_on IS NULL OR x.as_of > a.positions_empty_on))";

/**
 * Allocation of invested money by asset class and tax treatment, from each
 * account's latest positions. An investment account that reports a balance
 * but no positions counts as `other` for its whole balance, so the total
 * always equals the investment accounts' balances.
 */
export async function allocation(db: SqlDriver): Promise<Allocation> {
  const positions = await db.all<Position>(
    `SELECT h.account_id, a.name AS account_name, a.tax_treatment, h.security_id, s.ticker, s.name AS security_name,
       s.asset_class, s.asset_class_set_by, h.as_of, h.quantity, h.price, h.value_cents, h.cost_basis_cents
     FROM holdings h
     JOIN accounts a ON a.id = h.account_id
     JOIN securities s ON s.id = h.security_id
     WHERE a.closed_at IS NULL AND a.include_in_net_worth = 1 AND a.type = 'investment'
       AND h.as_of = ${LATEST_POSITIONS}
     ORDER BY a.name, h.value_cents DESC`,
  );
  const rawAccounts = await db.all<Omit<InvestmentAccount, "tax_split" | "hidden" | "plan_statement"> & { tax_split: string | null; hidden: number }>(
    `SELECT a.id, a.name, a.mask, a.subtype, a.tax_treatment, a.tax_treatment_set_by, o.name AS owner_name, a.tax_split, a.hidden,
       COALESCE(b.current_cents, 0) AS balance_cents, b.as_of AS balance_as_of,
       (SELECT SUM(h.value_cents) FROM holdings h WHERE h.account_id = a.id AND h.as_of = ${LATEST_POSITIONS}) AS positions_cents,
       ${LATEST_POSITIONS} AS positions_as_of
     FROM accounts a
     JOIN owners o ON o.id = a.owner_id
     LEFT JOIN balances b ON b.account_id = a.id AND b.as_of = (SELECT MAX(as_of) FROM balances WHERE account_id = a.id)
     WHERE a.closed_at IS NULL AND a.include_in_net_worth = 1 AND a.type = 'investment'
     ORDER BY balance_cents DESC, a.name`,
  );
  const statements = await latestPlanStatements(db);
  const accounts: InvestmentAccount[] = rawAccounts.map((a) => {
    const st = statements.get(a.id);
    return {
      ...a,
      tax_split: parseTaxSplit(a.tax_split),
      plan_statement: st
        ? {
            document_id: st.document_id,
            period_start: st.period_start,
            period_end: st.period_end,
            rate_of_return_pct: st.rate_of_return_pct,
            ending_cents: st.ending_cents,
            sources: st.sources.filter((x) => x.balance_cents !== 0).map((x) => ({ name: x.name, balance_cents: x.balance_cents, treatment: x.treatment, kind: x.kind })),
          }
        : null,
      hidden: a.hidden === 1,
    };
  });
  const splits = new Map(accounts.filter((a) => a.tax_split).map((a) => [a.id, a.tax_split!]));
  const byClass = new Map<string, number>();
  const byTreatment = new Map<string, number>();
  const add = (m: Map<string, number>, k: string, v: number) => m.set(k, (m.get(k) ?? 0) + v);
  const addTreatment = (accountId: string, treatment: string, v: number) => {
    const split = splits.get(accountId);
    if (!split) return add(byTreatment, treatment, v);
    for (const part of divideBySplit(v, split)) add(byTreatment, part.treatment, part.cents);
  };
  for (const p of positions) add(byClass, p.asset_class, p.value_cents);
  // Tax treatment is a property of the account, so it follows balances, as net worth does; the two pages then agree to the cent.
  for (const a of accounts) {
    if (a.balance_cents <= 0) continue;
    if (a.positions_cents === null) add(byClass, "other", a.balance_cents);
    addTreatment(a.id, a.tax_treatment, a.balance_cents);
  }
  const total = [...byTreatment.values()].reduce((n, v) => n + v, 0);
  return {
    total_cents: total,
    by_asset_class: slices(byClass, (k) => ASSET_CLASS_LABELS[k as AssetClass] ?? k),
    by_tax_treatment: slices(byTreatment, (k) => TAX_TREATMENT_LABELS[k] ?? k),
    positions,
    accounts,
  };
}

// ---------------------------------------------------------------------------
// Contributions against limits

export type LimitKind = "401k" | "ira" | "hsa";

const PLAN_KIND: Record<string, LimitKind> = {
  "401k": "401k",
  "403b": "401k",
  "457b": "401k",
  "401a": "401k",
  ira: "ira",
  roth: "ira",
  "roth ira": "ira",
  "traditional ira": "ira",
  "rollover ira": "ira",
  hsa: "hsa",
};

export interface ContributionLine {
  kind: LimitKind;
  label: string;
  owner_id: string;
  owner_name: string;
  accounts: { id: string; name: string; cents: number }[];
  /** Money in so far this year. */
  cents: number;
  /** The year's limit, or null when there are no limits on file for the year. */
  limit_cents: number | null;
  room_cents: number | null;
  note: string;
  /**
   * For a 401(k) with a statement for the year: the person's own deferrals
   * (pre-tax and Roth) against their lower limit, and the year's money by
   * source, as of the statement's end.
   */
  deferral?: { cents: number; limit_cents: number | null; room_cents: number | null; as_of: string; by_source: { name: string; kind: string; cents: number }[] };
}

const KIND_LABEL: Record<LimitKind, string> = { "401k": "401(k)", ira: "IRAs", hsa: "HSA" };

/**
 * Money put into retirement accounts and HSAs in a year, by owner and kind,
 * against that year's limits. Counts the cash contributions and deposits the
 * institution reports, in its feed or its files (not rollovers,
 * recharacterizations, or conversions between accounts, which aren't new
 * money), in the year before when they say so. They can't tell employee from
 * employer money, so a 401(k) is measured against the limit on all additions. A plan statement
 * for the year adds the split: the person's own deferrals against their
 * lower limit.
 */

export async function contributions(db: SqlDriver, year: number): Promise<ContributionLine[]> {
  const said = "(' ' || upper(COALESCE(i.description, '')) || ' ')";
  const rows = await db.all<{ id: string; name: string; subtype: string | null; owner_id: string; owner_name: string; cents: number }>(
    `SELECT a.id, a.name, a.subtype, a.owner_id, o.name AS owner_name, SUM(i.amount_cents) AS cents
     FROM investment_transactions i
     JOIN accounts a ON a.id = i.account_id
     JOIN owners o ON o.id = a.owner_id
     WHERE i.removed_at IS NULL AND i.type IN ('cash', 'transfer') AND i.amount_cents > 0
       AND (i.subtype = 'contribution' OR (i.type = 'cash' AND i.subtype = 'deposit')
         -- A brokerage history file only says it in words.
         OR (i.subtype IS NULL AND (${said} LIKE '%CONTRIBUTION%' OR ${said} LIKE '% CONTR %')))
       AND CAST(substr(i.date, 1, 4) AS INTEGER) - (${said} LIKE '% PRIOR Y%') = ?
       AND ${said} NOT LIKE '%ROLLOVER%' AND ${said} NOT LIKE '%RECHARACTER%' AND ${said} NOT LIKE '%CONVERSION%'
     GROUP BY a.id
     ORDER BY a.name`,
    [year],
  );
  const params = TAX_YEARS.includes(year) ? taxParams(year) : null;
  const coverage = await getSetting<string>(db, "hsa_coverage", "family");
  const lines = new Map<string, ContributionLine>();
  for (const r of rows) {
    const kind = PLAN_KIND[(r.subtype ?? "").toLowerCase()];
    if (!kind) continue;
    const key = `${r.owner_id}|${kind}`;
    let line = lines.get(key);
    if (!line) {
      const limit = !params
        ? null
        : kind === "401k"
          ? params.retirementPlans.annualAdditions
          : kind === "ira"
            ? params.ira.limit
            : coverage === "self"
              ? params.hsa.selfOnly
              : params.hsa.family;
      const note = !params
        ? `No ${year} limits on file.`
        : kind === "401k"
          ? "Against the limit on all additions (your money and your employer's), since the feed doesn't split them. Your own deferrals have a lower limit of their own."
          : kind === "ira"
            ? "The limit is per person, across their traditional and Roth IRAs. Catch-up at 50 isn't counted."
            : `The ${coverage === "self" ? "self-only" : "family"} limit, including employer money. Catch-up at 55 isn't counted.`;
      line = {
        kind,
        label: KIND_LABEL[kind],
        owner_id: r.owner_id,
        owner_name: r.owner_name,
        accounts: [],
        cents: 0,
        limit_cents: limit === null ? null : limit * 100,
        room_cents: null,
        note,
      };
      lines.set(key, line);
    }
    line.accounts.push({ id: r.id, name: r.name, cents: r.cents });
    line.cents += r.cents;
  }
  // Plan statements for the year: the person's deferrals, and the year's money where the feed has none.
  const plans = await db.all<{ id: string; name: string; owner_id: string; owner_name: string; birth_date: string | null }>(
    `SELECT DISTINCT a.id, a.name, a.owner_id, o.name AS owner_name, p.birth_date
     FROM retirement_statements r JOIN accounts a ON a.id = r.account_id JOIN owners o ON o.id = a.owner_id LEFT JOIN people p ON p.id = a.owner_id
     WHERE r.period_start = ? ORDER BY a.name`,
    [`${year}-01-01`],
  );
  const profile = await getSetting<{ birth_year?: number | null }>(db, "plan_profile", {});
  for (const a of plans) {
    const st = await yearToDateStatement(db, a.id, year);
    if (!st) continue;
    const c = contributionsOf(st);
    const key = `${a.owner_id}|401k`;
    let line = lines.get(key);
    if (!line) {
      line = {
        kind: "401k",
        label: KIND_LABEL["401k"],
        owner_id: a.owner_id,
        owner_name: a.owner_name,
        accounts: [],
        cents: 0,
        limit_cents: params ? params.retirementPlans.annualAdditions * 100 : null,
        room_cents: null,
        note: "",
      };
      lines.set(key, line);
    }
    if (!line.accounts.some((x) => x.id === a.id)) {
      line.accounts.push({ id: a.id, name: a.name, cents: c.additions_cents });
      line.cents += c.additions_cents;
    }
    const birthYear = a.birth_date ? Number(a.birth_date.slice(0, 4)) : a.owner_id === DEFAULT_OWNER_ID ? (profile.birth_year ?? null) : null;
    const limit = params ? deferralLimitCents(params, birthYear ? year - birthYear : undefined) : null;
    const prior = line.deferral;
    const cents = (prior?.cents ?? 0) + c.deferral_cents;
    line.deferral = {
      cents,
      limit_cents: limit,
      room_cents: limit === null ? null : Math.max(0, limit - cents),
      as_of: prior && prior.as_of < st.period_end ? prior.as_of : st.period_end,
      by_source: [...(prior?.by_source ?? []), ...c.by_source],
    };
    line.note = params ? "All additions: your deferrals, after-tax money and your employer's." : `No ${year} limits on file.`;
  }

  const out = [...lines.values()];
  for (const l of out) l.room_cents = l.limit_cents === null ? null : Math.max(0, l.limit_cents - l.cents);
  const order: LimitKind[] = ["401k", "ira", "hsa"];
  return out.sort((a, b) => a.owner_name.localeCompare(b.owner_name) || order.indexOf(a.kind) - order.indexOf(b.kind));
}

// ---------------------------------------------------------------------------
// Equity grants

export interface Vest {
  date: string;
  shares?: number;
  /** For a grant set in dollars when the share count isn't known. */
  value_cents?: number;
  /** For an ESPP purchase, a share's market price that day and the price paid (Form 3922, boxes 4 and 5). */
  fmv_cents?: number;
  paid_cents?: number;
}

export interface GrantDetails {
  /** For an ESPP offering, its purchases. */
  vests: Vest[];
  /** For an ESPP offering: a share's market price on its first day (Form 3922, box 3), and the plan's discount as a fraction. */
  offering_fmv_cents?: number;
  discount_rate?: number;
  /** A price to use when no feed has one for the ticker. */
  price_cents?: number;
  note?: string;
  /** From the employer's export: how the award is named, its size and terms. */
  award_type?: string;
  awarded_shares?: number;
  award_price_cents?: number;
  expiration_date?: string;
  /** The last vest the export knew about, so an older export never overwrites a newer one. */
  as_of?: string;
  document_id?: string;
}

export interface GrantRow {
  id: string;
  award_id: string | null;
  source: string | null;
  owner_id: string;
  kind: "rsu" | "espp";
  ticker: string;
  grant_date: string;
  label: string | null;
  details: string;
  created_at: string | null;
  updated_at: string | null;
}

export interface Price {
  price_cents: number;
  as_of: string;
  source: "holdings" | "trades" | "vest" | "entered";
}

export interface VestView extends Vest {
  vested: boolean;
  /** Shares times the latest price, or the dollar amount set for it. */
  est_value_cents: number | null;
}

/** A vest that happened, from the employer's export: the price that day, the income it added, the taxes withheld and the shares kept. */
export interface VestEvent {
  date: string;
  shares: number;
  fmv_cents: number;
  income_cents: number;
  federal_tax_cents: number;
  total_tax_cents: number;
  shares_withheld: number;
  net_shares: number;
}

export interface GrantView {
  id: string;
  award_id: string | null;
  award_type: string | null;
  awarded_shares: number | null;
  /** "document" when read from the employer's export. */
  source: string | null;
  vest_events: VestEvent[];
  kind: "rsu" | "espp";
  ticker: string;
  label: string;
  grant_date: string;
  note: string | null;
  vests: VestView[];
  price: Price | null;
  vested_shares: number;
  unvested_shares: number;
  unvested_cents: number;
  next_vest: VestView | null;
}

export interface EquityView {
  grants: GrantView[];
  /** Not part of net worth: shown on its own. */
  unvested_cents: number;
  /** Vests in the next 12 months, soonest first. */
  upcoming: (VestView & { grant_id: string; label: string; ticker: string })[];
}

/** The latest price the data has for a ticker: positions first, then trades. */
export async function latestPrice(db: SqlDriver, ticker: string): Promise<Price | null> {
  const held = await db.all<{ price: number; as_of: string }>(
    `SELECT h.price, h.as_of FROM holdings h JOIN securities s ON s.id = h.security_id
     WHERE UPPER(s.ticker) = UPPER(?) AND h.price IS NOT NULL AND h.price > 0 ORDER BY h.as_of DESC LIMIT 1`,
    [ticker],
  );
  const traded = await db.all<{ price: number; date: string }>(
    `SELECT i.price, i.date FROM investment_transactions i JOIN securities s ON s.id = i.security_id
     WHERE UPPER(s.ticker) = UPPER(?) AND i.removed_at IS NULL AND i.price IS NOT NULL AND i.price > 0 ORDER BY i.date DESC LIMIT 1`,
    [ticker],
  );
  const h = held[0];
  const t = traded[0];
  if (h && (!t || h.as_of >= t.date)) return { price_cents: Math.round(h.price * 100), as_of: h.as_of, source: "holdings" };
  if (t) return { price_cents: Math.round(t.price * 100), as_of: t.date, source: "trades" };
  return null;
}

export function parseGrantDetails(text: string): GrantDetails {
  try {
    const d = JSON.parse(text) as Partial<GrantDetails>;
    return { ...d, vests: Array.isArray(d.vests) ? d.vests : [] };
  } catch {
    return { vests: [] };
  }
}

export async function equityView(db: SqlDriver, today: string): Promise<EquityView> {
  const rows = await db.all<GrantRow>("SELECT * FROM equity_grants ORDER BY grant_date, id");
  const events = await db.all<VestEvent & { grant_id: string }>(
    `SELECT grant_id, date, shares, fmv_cents, income_cents, federal_tax_cents, total_tax_cents, shares_withheld, net_shares
     FROM equity_vests ORDER BY date`,
  );
  const prices = new Map<string, Price | null>();
  const grants: GrantView[] = [];
  for (const g of rows) {
    const d = parseGrantDetails(g.details);
    if (!prices.has(g.ticker)) {
      // The price on the latest vest is a price too, and often the newest one for a stock that's sold right away.
      const feed = await latestPrice(db, g.ticker);
      const vest = (
        await db.all<{ fmv_cents: number; date: string }>(
          "SELECT v.fmv_cents, v.date FROM equity_vests v JOIN equity_grants e ON e.id = v.grant_id WHERE e.ticker = ? ORDER BY v.date DESC LIMIT 1",
          [g.ticker],
        )
      )[0];
      prices.set(g.ticker, vest && (!feed || vest.date > feed.as_of) ? { price_cents: Math.round(vest.fmv_cents), as_of: vest.date, source: "vest" } : feed);
    }
    const fed = prices.get(g.ticker) ?? null;
    const price: Price | null = fed ?? (d.price_cents ? { price_cents: d.price_cents, as_of: g.updated_at?.slice(0, 10) ?? g.grant_date, source: "entered" } : null);
    const vests = [...d.vests]
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((v): VestView => ({
        ...v,
        vested: v.date <= today,
        est_value_cents:
          v.shares !== undefined && price ? Math.round(v.shares * price.price_cents) : v.value_cents !== undefined ? v.value_cents : null,
      }));
    const unvested = vests.filter((v) => !v.vested);
    grants.push({
      id: g.id,
      award_id: g.award_id ?? null,
      award_type: d.award_type ?? null,
      awarded_shares: d.awarded_shares ?? null,
      source: g.source ?? null,
      vest_events: events.filter((e) => e.grant_id === g.id).map(({ grant_id: _, ...e }) => e),
      kind: g.kind,
      ticker: g.ticker,
      label: g.label ?? `${g.ticker} ${g.kind.toUpperCase()} ${g.grant_date}`,
      grant_date: g.grant_date,
      note: d.note ?? null,
      vests,
      price,
      vested_shares: vests.filter((v) => v.vested).reduce((n, v) => n + (v.shares ?? 0), 0),
      unvested_shares: unvested.reduce((n, v) => n + (v.shares ?? 0), 0),
      unvested_cents: unvested.reduce((n, v) => n + (v.est_value_cents ?? 0), 0),
      next_vest: unvested[0] ?? null,
    });
  }
  const horizon = addDays(today, 365);
  const upcoming = grants
    .flatMap((g) => g.vests.filter((v) => !v.vested && v.date <= horizon).map((v) => ({ ...v, grant_id: g.id, label: g.label, ticker: g.ticker })))
    .sort((a, b) => a.date.localeCompare(b.date));
  return { grants, unvested_cents: grants.reduce((n, g) => n + g.unvested_cents, 0), upcoming };
}

// ---------------------------------------------------------------------------
// Net worth by bucket

export const BUCKETS = ["cash", "taxable", "roth", "traditional", "hsa", "property", "vehicles", "other", "credit", "loans"] as const;
export type Bucket = (typeof BUCKETS)[number];

export const BUCKET_LABELS: Record<string, string> = {
  cash: "Cash",
  taxable: "Taxable investments",
  roth: "Roth",
  traditional: "Traditional (pre-tax)",
  hsa: "HSA",
  property: "Home and property",
  vehicles: "Vehicles",
  other: "Other assets",
  credit: "Credit cards",
  loans: "Loans",
};

/** Which net worth bucket an account belongs to. */
export function bucketOf(a: { type: string; subtype: string | null; tax_treatment: string }): Bucket {
  switch (a.type) {
    case "depository":
      return "cash";
    case "credit":
      return "credit";
    case "loan":
      return "loans";
    case "property":
      return /vehicle|car|auto|truck|boat|motorcycle/i.test(a.subtype ?? "") ? "vehicles" : "property";
    case "investment":
      if (a.tax_treatment === "roth") return "roth";
      if (a.tax_treatment === "traditional") return "traditional";
      if (a.tax_treatment === "hsa") return "hsa";
      if (a.tax_treatment === "fsa") return "other";
      return "taxable";
    default:
      return "other";
  }
}

export interface BucketLine {
  bucket: string;
  label: string;
  cents: number;
}

export interface NetWorthAccount {
  id: string;
  name: string;
  mask: string | null;
  type: string;
  subtype: string | null;
  tax_treatment: string;
  feed: string;
  bucket: Bucket;
  current_cents: number;
  as_of: string | null;
  /** Manual accounts whose latest balance is more than a quarter old. */
  stale: boolean;
  hidden: boolean;
  tax_split: TaxSplit | null;
  /** The balance by bucket when a tax split divides it; null otherwise. */
  parts: { bucket: Bucket; cents: number }[] | null;
}

export interface NetWorthBreakdown {
  assets_cents: number;
  liabilities_cents: number;
  net_cents: number;
  buckets: BucketLine[];
  accounts: NetWorthAccount[];
}

/** How old a manual balance can get before the page asks for a new one. */
export const MANUAL_STALE_DAYS = 92;

/**
 * Net worth from each account's latest balance, by bucket. The total is the
 * same sum `netWorth` gives; unvested equity is never in it.
 */
export async function netWorthBreakdown(db: SqlDriver, today: string): Promise<NetWorthBreakdown> {
  const rows = await db.all<Omit<NetWorthAccount, "bucket" | "stale" | "hidden" | "tax_split" | "parts"> & { hidden: number; tax_split: string | null }>(
    `SELECT a.id, a.name, a.mask, a.type, a.subtype, a.tax_treatment, a.feed, a.hidden, a.tax_split, b.current_cents, b.as_of
     FROM accounts a
     JOIN balances b ON b.account_id = a.id AND b.as_of = (SELECT MAX(as_of) FROM balances WHERE account_id = a.id)
     WHERE a.include_in_net_worth = 1 AND a.closed_at IS NULL
     ORDER BY a.name`,
  );
  const staleBefore = addDays(today, -MANUAL_STALE_DAYS);
  const accounts: NetWorthAccount[] = rows.map((r) => {
    const split = parseTaxSplit(r.tax_split);
    return {
      ...r,
      bucket: bucketOf(r),
      stale: r.feed === "manual" && (r.as_of ?? "") < staleBefore,
      hidden: r.hidden === 1,
      tax_split: split,
      parts: bucketParts(r, split),
    };
  });
  const sums = new Map<string, number>();
  let assets = 0;
  let liabilities = 0;
  for (const a of accounts) {
    for (const p of a.parts ?? [{ bucket: a.bucket, cents: a.current_cents }]) sums.set(p.bucket, (sums.get(p.bucket) ?? 0) + p.cents);
    if (a.current_cents >= 0) assets += a.current_cents;
    else liabilities += a.current_cents;
  }
  const buckets = BUCKETS.filter((b) => sums.has(b)).map((b) => ({ bucket: b, label: BUCKET_LABELS[b]!, cents: sums.get(b)! }));
  return { assets_cents: assets, liabilities_cents: liabilities, net_cents: assets + liabilities, buckets, accounts };
}

/** An investment account's balance by bucket under its tax split, or null when it has none. */
function bucketParts(a: { type: string; current_cents: number }, split: TaxSplit | null): { bucket: Bucket; cents: number }[] | null {
  if (!split || a.type !== "investment") return null;
  const parts = divideBySplit(a.current_cents, split);
  return parts.length ? parts.map((p) => ({ bucket: p.treatment, cents: p.cents })) : null;
}

// ---------------------------------------------------------------------------
// Snapshots

export interface Snapshot {
  date: string;
  source: "import" | "close";
  net_cents: number;
  assets_cents: number;
  liabilities_cents: number;
  buckets: BucketLine[];
  note: string | null;
}

export async function listSnapshots(db: SqlDriver): Promise<Snapshot[]> {
  const rows = await db.all<{ date: string; bucket: string; cents: number; source: "import" | "close"; note: string | null }>(
    "SELECT date, bucket, cents, source, note FROM net_worth_snapshots ORDER BY date, bucket",
  );
  const byDate = new Map<string, Snapshot>();
  for (const r of rows) {
    let s = byDate.get(r.date);
    if (!s) {
      s = { date: r.date, source: r.source, net_cents: 0, assets_cents: 0, liabilities_cents: 0, buckets: [], note: r.note };
      byDate.set(r.date, s);
    }
    s.buckets.push({ bucket: r.bucket, label: BUCKET_LABELS[r.bucket] ?? r.bucket, cents: r.cents });
    s.net_cents += r.cents;
    if (r.cents >= 0) s.assets_cents += r.cents;
    else s.liabilities_cents += r.cents;
    if (r.note && !s.note) s.note = r.note;
  }
  return [...byDate.values()];
}

/**
 * The day live balances begin, or null: the first from a bank or a file. Values
 * entered by hand don't count, whatever their date. Nor does an old file where
 * recorded snapshots, which hold everything, already cover the time before a
 * bank was linked: then it's the first balance from the bank.
 */
export async function liveSince(db: SqlDriver): Promise<string | null> {
  const [row] = await db.all<{ bank: string | null; first: string | null; recorded: string | null }>(
    `SELECT MIN(CASE WHEN b.source = 'plaid' THEN b.as_of END) AS bank, MIN(b.as_of) AS first,
       (SELECT MIN(date) FROM net_worth_snapshots WHERE source = 'import') AS recorded
     FROM balances b JOIN accounts a ON a.id = b.account_id WHERE a.feed != 'manual' AND a.include_in_net_worth = 1`,
  );
  if (!row) return null;
  return row.bank && row.recorded && row.recorded < row.bank ? row.bank : row.first;
}

/** The last quarter end strictly before `today`. */
export function lastQuarterEnd(today: string): string {
  const y = Number(today.slice(0, 4));
  const md = today.slice(5);
  if (md > "09-30") return `${y}-09-30`;
  if (md > "06-30") return `${y}-06-30`;
  if (md > "03-31") return `${y}-03-31`;
  return `${y - 1}-12-31`;
}

/**
 * Write the last quarter's net worth by bucket from live balances, once,
 * the way Dan's spreadsheet kept a snapshot each quarter. Skipped when live
 * balances began after that quarter ended, or a snapshot for the date exists.
 */
export async function closeQuarter(deps: Pick<CoreDeps, "db" | "now">, today: string): Promise<string | null> {
  const { db } = deps;
  const date = lastQuarterEnd(today);
  const exists = await db.all<{ n: number }>("SELECT COUNT(*) AS n FROM net_worth_snapshots WHERE date = ?", [date]);
  if ((exists[0]?.n ?? 0) > 0) return null;
  // Live data must reach back to the quarter's end: a backdated balance, by
  // hand or from an old file, doesn't make a snapshot.
  const first = await liveSince(db);
  if (!first || first > date) return null;
  const rows = await db.all<{ type: string; subtype: string | null; tax_treatment: string; tax_split: string | null; current_cents: number }>(
    `SELECT a.type, a.subtype, a.tax_treatment, a.tax_split, b.current_cents
     FROM accounts a
     JOIN balances b ON b.account_id = a.id AND b.as_of = (SELECT MAX(as_of) FROM balances WHERE account_id = a.id AND as_of <= ?)
     WHERE a.include_in_net_worth = 1 AND (a.closed_at IS NULL OR a.closed_at > ?)`,
    [date, date],
  );
  if (rows.length === 0) return null;
  const sums = new Map<string, number>();
  for (const r of rows) {
    for (const p of bucketParts(r, parseTaxSplit(r.tax_split)) ?? [{ bucket: bucketOf(r), cents: r.current_cents }]) {
      sums.set(p.bucket, (sums.get(p.bucket) ?? 0) + p.cents);
    }
  }
  const at = deps.now().toISOString();
  for (const [bucket, cents] of sums) {
    await db.run("INSERT INTO net_worth_snapshots (date, bucket, cents, source, note, created_at) VALUES (?, ?, ?, 'close', NULL, ?)", [
      date,
      bucket,
      cents,
      at,
    ]);
  }
  return date;
}
