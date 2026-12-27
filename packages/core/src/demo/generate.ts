import { refreshAlerts } from "../alerts.ts";
import { normalizeMerchant } from "../categorize/normalize.ts";
import type { RuleMatch } from "../categorize/rules.ts";
import { settle } from "../categorize/settle.ts";
import type { SqlDriver } from "../db/driver.ts";
import { DEFAULT_OWNER_ID, setSetting } from "../db/seed.ts";
import { saveBill } from "../bills.ts";
import { type GiftInput, type GiftMatchInput, saveGift, updateGiftMatch } from "../gifts.ts";
import { saveOrders } from "../orders/store.ts";
import { saveAppPayments } from "../p2p/store.ts";
import type { ParsedAppPayment } from "../p2p/venmo.ts";
import type { ParsedOrder } from "../orders/amazon.ts";
import { DEFAULT_PLAN_PROFILE, PLAN_PROFILE_SETTING, type PlanProfile } from "../plan.ts";
import { addMonths } from "../recurring.ts";
import { UNCATEGORIZED } from "../seed/categories.ts";
import { createIdFactory } from "../util/ids.ts";
import { addDays } from "../util/money.ts";
import { createRng, type Rng } from "../util/rng.ts";

/**
 * Builds a complete synthetic household. Everything here is invented: the
 * institutions, merchants and amounts. It feeds the public demo, the tests
 * and every screenshot, so each milestone extends it to exercise its
 * features. The same seed and `asOf` always produce the same database.
 */

export interface DemoOptions {
  seed?: number;
  /** Last day of data, YYYY-MM-DD. */
  asOf?: string;
  months?: number;
  /** Pay stubs for the payroll deposits (default true). Off, it's a household whose stubs aren't in yet. */
  payStubs?: boolean;
}

export interface DemoSummary {
  accounts: number;
  transactions: number;
  from: string;
  to: string;
}

export const DEMO_DEFAULTS = { seed: 42, asOf: "2026-11-10", months: 26 } as const;

type AccountKey =
  | "checking"
  | "savings"
  | "harborCard"
  | "summitCard"
  | "meridianCard"
  | "brokerage"
  | "ira"
  | "roth"
  | "k401"
  | "hsa";

interface DemoAccount {
  key: AccountKey;
  connection: "harbor" | "summit" | "meridian" | "northstar";
  name: string;
  mask: string;
  type: "depository" | "credit" | "investment";
  subtype: string;
  tax: string;
  /** Starting balance in cents, signed by worth to the owner. */
  start: number;
}

const ACCOUNTS: DemoAccount[] = [
  { key: "checking", connection: "harbor", name: "Everyday Checking", mask: "4410", type: "depository", subtype: "checking", tax: "none", start: 620_000 },
  { key: "savings", connection: "harbor", name: "High-Yield Savings", mask: "7702", type: "depository", subtype: "savings", tax: "none", start: 1_850_000 },
  { key: "harborCard", connection: "harbor", name: "Harbor Rewards Card", mask: "3391", type: "credit", subtype: "credit card", tax: "none", start: 0 },
  { key: "summitCard", connection: "summit", name: "Summit Travel Card", mask: "9025", type: "credit", subtype: "credit card", tax: "none", start: 0 },
  { key: "meridianCard", connection: "meridian", name: "Meridian Cash Card", mask: "1187", type: "credit", subtype: "credit card", tax: "none", start: 0 },
  { key: "brokerage", connection: "northstar", name: "Individual Brokerage", mask: "5521", type: "investment", subtype: "brokerage", tax: "taxable", start: 4_200_000 },
  { key: "ira", connection: "northstar", name: "Rollover IRA", mask: "5522", type: "investment", subtype: "ira", tax: "traditional", start: 3_100_000 },
  { key: "roth", connection: "northstar", name: "Roth IRA", mask: "5523", type: "investment", subtype: "roth", tax: "roth", start: 2_400_000 },
  { key: "k401", connection: "northstar", name: "Nimbus Labs 401(k)", mask: "8840", type: "investment", subtype: "401k", tax: "traditional", start: 9_600_000 },
  { key: "hsa", connection: "northstar", name: "Health Savings Account", mask: "6603", type: "investment", subtype: "hsa", tax: "hsa", start: 780_000 },
];

const CONNECTIONS: Record<DemoAccount["connection"], string> = {
  harbor: "Harbor Bank",
  summit: "Summit Card Services",
  meridian: "Meridian Financial",
  northstar: "Northstar Investments",
};

const PAIRED_CATEGORIES = new Set(["transfers.internal", "transfers.card-payment"]);

interface Tx {
  account: AccountKey;
  date: string;
  cents: number;
  description: string;
  merchant: string | null;
  category: string;
  pending?: boolean;
  needsReview?: boolean;
}

/** A merchant that shows up at random: [description, merchant, category, min, max, account]. */
type Variable = readonly [string, string, string, number, number, AccountKey];

const GROCERIES: Variable[] = [
  ["FRESH BASKET MARKET #214", "Fresh Basket Market", "food.groceries", 2200, 9800, "meridianCard"],
  ["GREENWAY FOODS 0087", "Greenway Foods", "food.groceries", 1800, 7400, "meridianCard"],
  ["CORNER CO-OP", "Corner Co-op", "food.groceries", 900, 5200, "harborCard"],
];
const RESTAURANTS: Variable[] = [
  ["TST* LANTERN NOODLE HOUSE", "Lantern Noodle House", "food.restaurants", 1600, 5200, "harborCard"],
  ["SQ *TWO RIVERS TAQUERIA", "Two Rivers Taqueria", "food.restaurants", 1100, 3900, "harborCard"],
  ["OAK & EMBER GRILL", "Oak & Ember Grill", "food.restaurants", 3400, 11800, "summitCard"],
  ["BLUE DOOR PIZZA", "Blue Door Pizza", "food.restaurants", 1800, 4600, "harborCard"],
  ["SALAD THEORY", "Salad Theory", "food.restaurants", 1200, 2100, "harborCard"],
  ["DASHPLATE*ORDER", "Dashplate", "food.delivery", 1900, 5800, "harborCard"],
];
const COFFEE: Variable[] = [
  ["SQ *KETTLE & CROW COFFEE", "Kettle & Crow Coffee", "food.coffee", 425, 890, "harborCard"],
  ["NORTHWIND ROASTERS", "Northwind Roasters", "food.coffee", 375, 1250, "harborCard"],
];
const SHOPPING: Variable[] = [
  ["RIVERMART.COM*ORDER", "Rivermart", "shopping.general", 700, 5800, "meridianCard"],
  ["RIVERMART.COM*ORDER", "Rivermart", "shopping.home", 900, 4900, "meridianCard"],
  ["THREADLINE APPAREL", "Threadline Apparel", "shopping.clothing", 1800, 8800, "summitCard"],
  ["HOLLOWAY HARDWARE", "Holloway Hardware", "housing.maintenance", 800, 9600, "harborCard"],
  ["PAPER LANTERN BOOKS", "Paper Lantern Books", "entertainment.media", 1100, 4800, "harborCard"],
  ["VOLT ELECTRONICS", "Volt Electronics", "shopping.electronics", 1200, 7900, "summitCard"],
];
const TRANSPORT: Variable[] = [
  ["CEDAR FUEL 4471", "Cedar Fuel", "transport.fuel", 3400, 6200, "meridianCard"],
  ["HOPLINK RIDE", "Hoplink", "transport.transit", 900, 3400, "harborCard"],
  ["CITY PARKING METER", "City Parking", "transport.parking", 200, 1800, "harborCard"],
];
const SMALL: Variable[] = [
  ["QUICKSTOP CONVENIENCE 22", "Quickstop", "shopping.general", 250, 1400, "harborCard"],
  ["SQ *SUNRISE BAGELS", "Sunrise Bagels", "food.restaurants", 450, 1300, "harborCard"],
  ["VENDWELL SNACKS", "Vendwell", "food.restaurants", 150, 400, "harborCard"],
];
const OCCASIONAL: Variable[] = [
  ["WELLSPRING PHARMACY", "Wellspring Pharmacy", "health.pharmacy", 600, 4800, "harborCard"],
  ["BRIGHT SMILE DENTAL", "Bright Smile Dental", "health.dental-vision", 4000, 22000, "harborCard"],
  ["STARLIGHT CINEMAS", "Starlight Cinemas", "entertainment.events", 1400, 4200, "harborCard"],
  ["PAWS & CLAWS SUPPLY", "Paws & Claws Supply", "personal.pets", 1800, 7400, "meridianCard"],
  ["SHEAR STUDIO", "Shear Studio", "personal.care", 3000, 6500, "harborCard"],
  ["THE TAPROOM", "The Taproom", "food.alcohol", 1400, 5200, "harborCard"],
  ["OPEN HANDS FOOD BANK", "Open Hands Food Bank", "personal.charity", 2500, 10000, "summitCard"],
];

/** Fixed monthly charges: [day, description, merchant, category, cents, account]. */
type Monthly = readonly [number, string, string, string, number, AccountKey];
const SUBSCRIPTIONS: Monthly[] = [
  [3, "TUNEBOX PREMIUM", "Tunebox", "entertainment.streaming", 1099, "harborCard"],
  [7, "CLOUDNEST STORAGE", "CloudNest", "software.subscriptions", 299, "harborCard"],
  [11, "PIXEL ARCADE PASS", "Pixel Arcade", "entertainment.games", 1499, "harborCard"],
  [12, "FITLOOP GYM MEMBERSHIP", "FitLoop", "health.fitness", 3900, "meridianCard"],
  [15, "THE DAILY LEDGER", "The Daily Ledger", "entertainment.media", 1200, "harborCard"],
  [19, "LUMEN AI PRO", "Lumen AI", "software.cloud-ai", 2000, "summitCard"],
  [21, "FIBERLINE INTERNET", "Fiberline", "utilities.internet", 7000, "harborCard"],
  [24, "CLEARWAVE MOBILE", "Clearwave Mobile", "utilities.mobile", 4500, "harborCard"],
];

export async function generateDemoData(db: SqlDriver, options: DemoOptions = {}): Promise<DemoSummary> {
  const seed = options.seed ?? DEMO_DEFAULTS.seed;
  const asOf = options.asOf ?? DEMO_DEFAULTS.asOf;
  const months = options.months ?? DEMO_DEFAULTS.months;
  const rng = createRng(seed);
  const stamp = `${asOf}T12:00:00.000Z`;
  const newId = createIdFactory(() => Date.parse(stamp), rng.next);

  const start = `${shiftMonth(asOf.slice(0, 7), -months)}-01`;
  const txs = buildTransactions(rng, start, asOf);

  await db.transaction(async () => {
    const connectionIds = new Map<string, string>();
    for (const [key, name] of Object.entries(CONNECTIONS)) {
      const id = newId();
      connectionIds.set(key, id);
      await db.run(
        `INSERT INTO connections (id, source, institution_name, status, last_synced_at, created_at)
         VALUES (?, 'file', ?, 'ok', ?, ?)`,
        [id, name, stamp, stamp],
      );
    }
    const accountIds = new Map<AccountKey, string>();
    for (const a of ACCOUNTS) {
      const id = newId();
      accountIds.set(a.key, id);
      await db.run(
        `INSERT INTO accounts (id, connection_id, owner_id, name, mask, type, subtype, tax_treatment, feed, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'file', ?)`,
        [id, connectionIds.get(a.connection)!, DEFAULT_OWNER_ID, a.name, a.mask, a.type, a.subtype, a.tax, stamp],
      );
    }

    // Transactions go in bare, the way a bank sends them. The categorizer
    // below does the rest, exactly as it does for real data.
    let n = 0;
    for (const t of txs) {
      n++;
      await db.run(
        `INSERT INTO transactions (id, account_id, source, external_id, pending, posted_date, amount_cents,
           description_raw, merchant_raw, created_at, updated_at)
         VALUES (?, ?, 'file', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          newId(),
          accountIds.get(t.account)!,
          `demo-${String(n).padStart(6, "0")}`,
          t.pending ? 1 : 0,
          t.date,
          t.cents,
          t.description,
          t.merchant,
          stamp,
          stamp,
        ],
      );
    }

    // Merchant memory, as if the owner had categorized each merchant once.
    // Transfers and card payments are left out: the matcher has to find those.
    const byKey = new Map<string, { name: string; categories: Set<string> }>();
    for (const t of txs) {
      const { key, name } = normalizeMerchant(t.merchant, t.description);
      const entry = byKey.get(key) ?? { name, categories: new Set<string>() };
      entry.categories.add(t.category);
      byKey.set(key, entry);
    }
    for (const [key, { name, categories }] of byKey) {
      const only = categories.size === 1 ? [...categories][0]! : null;
      const remembered = only && only !== UNCATEGORIZED && !PAIRED_CATEGORIES.has(only) ? only : null;
      await db.run("INSERT INTO merchants (id, name, normalized_key, default_category_id) VALUES (?, ?, ?, ?)", [
        newId(),
        name,
        key,
        remembered,
      ]);
    }

    const finalBalance = new Map<AccountKey, number>();
    for (const [key, date, cents] of buildBalances(rng, txs, start, asOf)) {
      await db.run(
        "INSERT INTO balances (account_id, as_of, current_cents, source) VALUES (?, ?, ?, 'file')",
        [accountIds.get(key)!, date, cents],
      );
      finalBalance.set(key, cents);
    }
    await buildWealth(db, { newId, accountIds, finalBalance, start, asOf, stamp });
  });

  // The demo's clock is pinned to its last day of data, so "this month"
  // always has something in it however old the build is.
  // Rules for what merchant memory can't settle: one employer paying both
  // salary and bonus, and a store that sells everything.
  const rules: [number, RuleMatch, string][] = [
    [50, { description_contains: "PAYROLL", direction: "in" }, "income.paycheck"],
    [50, { description_contains: "BONUS", direction: "in" }, "income.bonus"],
    [200, { merchant_key: "RIVERMART" }, "shopping.general"],
  ];
  for (const [priority, match, category] of rules) {
    await db.run(
      `INSERT INTO rules (id, priority, enabled, match, actions, origin, created_at)
       VALUES (?, ?, 1, ?, ?, 'user', ?)`,
      [newId(), priority, JSON.stringify(match), JSON.stringify({ category_id: category }), stamp],
    );
  }

  // Budgets, set six months before asOf: monthly defaults for everyday
  // categories, rollover on shopping, and one month's extra for a trip.
  const budgetSince = shiftMonth(asOf.slice(0, 7), -6);
  const budgets: [string, string | null, number, number][] = [
    ["food.groceries", null, 95_000, 0],
    ["food.restaurants", null, 70_000, 0],
    ["food.coffee", null, 14_000, 0],
    ["food.delivery", null, 8_000, 0],
    ["shopping.general", null, 35_000, 1],
    ["transport.fuel", null, 22_000, 0],
    ["entertainment.streaming", null, 6_000, 0],
    ["utilities.energy", null, 12_000, 0],
    ["housing.rent", null, 215_000, 0],
    ["travel.lodging", shiftMonth(asOf.slice(0, 7), 1), 90_000, 0],
  ];
  for (const [category, month, cents, rollover] of budgets) {
    await db.run("INSERT INTO budgets (id, category_id, month, amount_cents, rollover, since_month) VALUES (?, ?, ?, ?, ?, ?)", [
      newId(),
      category,
      month,
      cents,
      rollover,
      budgetSince,
    ]);
  }

  // A made-up Plan profile, so the Plan page has something to work on. Pay is
  // split at asOf as a pay stub would show it.
  const done = Number(asOf.slice(5, 7)) / 12;
  const split = (yearly: number) => ({ toDateCents: Math.round(yearly * done), restOfYearCents: Math.round(yearly * (1 - done)) });
  // "Me" is paid by the same stubs buildPaychecks writes: 26 a year.
  const paid = txs.filter((t) => t.category === "income.paycheck" && t.date.startsWith(asOf.slice(0, 4)));
  const perStub = (cents: number) => ({ toDateCents: cents * paid.length, restOfYearCents: cents * (26 - paid.length) });
  await setSetting(db, PLAN_PROFILE_SETTING, {
    ...DEFAULT_PLAN_PROFILE,
    birth_year: 1991,
    filing_status: "mfj",
    state: "CO",
    retirement_age: 58,
    social_security: { annual_benefit_cents: 3_600_000, start_age: 67 },
    annual_savings: { taxableCents: 1_200_000, traditionalCents: 2_850_000, rothCents: 600_000, hsaCents: 475_000 },
    tax: {
      earners: [
        { label: "Me", regularPay: perStub(STUB_GROSS), traditional401k: perStub(-STUB_401K), hsaPayroll: perStub(-STUB_HSA), federalWithholdingToDateCents: paid.reduce((n, t) => n - stubFederal(t.cents), 0) },
        { label: "Jordan", regularPay: split(9_500_000), traditional401k: split(600_000), federalWithholdingToDateCents: Math.round(950_000 * done) },
      ],
      interestCents: 60_000,
      qualifiedDividendsCents: 90_000,
    },
  } satisfies PlanProfile);
  await setSetting(db, "demo_as_of", asOf);
  // Size and familiarity are judged over the last 45 days of the data.
  await setSetting(db, "review_since", addDays(asOf, -45));
  await buildOrders(db, seed, stamp);
  await buildReceipts(db, asOf, stamp);
  await buildVenmo(db, seed, stamp, asOf);
  await settle({ db, now: () => new Date(stamp), newId });
  // Claude's daily run has read everything but the last day's charges.
  await db.run("UPDATE transactions SET checked_at = ?, checked_category_id = category_id WHERE pending = 0 AND posted_date < ?", [stamp, addDays(asOf, -1)]);
  if (options.payStubs !== false) await buildPaychecks(db, newId, stamp);
  // Last, so the watchers see everything above.
  await buildAdvisor(db, asOf, newId);

  return { accounts: ACCOUNTS.length + 2, transactions: txs.length, from: start, to: asOf };
}

const STUB_GROSS = 720_000;
const STUB_401K = -57_600;
const STUB_HSA = -15_400;
/** Social Security, Medicare, state tax, the stock plan and medical. */
const STUB_REST = -43_500 - 10_200 - 29_800 - 21_600 - 9_400;
/** Federal tax on a stub: whatever is left between the fixed lines and the deposit. */
const stubFederal = (depositCents: number) => depositCents - STUB_GROSS - STUB_401K - STUB_HSA - STUB_REST;

/**
 * A pay stub for every payroll deposit, so the flow chart can show full pay.
 * Pay and deductions are fixed; federal tax takes up the deposit's variation,
 * so each stub adds up to the cent. The yearly bonus has no stub, as when one
 * hasn't been downloaded.
 */
async function buildPaychecks(db: SqlDriver, newId: () => string, stamp: string): Promise<void> {
  const deposits = await db.all<{ id: string; posted_date: string; amount_cents: number }>(
    "SELECT id, posted_date, amount_cents FROM transactions WHERE category_id = 'income.paycheck' AND parent_id IS NULL AND removed_at IS NULL ORDER BY posted_date, id",
  );
  if (!deposits.length) return;
  const documentId = newId();
  await db.run(
    `INSERT INTO documents (id, sha256, kind, parser, person, issuer, doc_date, year, title, original_name, source, stored_path, pages, bytes, text, data, status, message, imported_at)
     VALUES (?, 'demo-paystubs', 'paystub', 'demo', ?, 'Nimbus Labs', ?, ?, 'Nimbus Labs pay stubs, all in one file', 'nimbus-pay-stubs.pdf', NULL, '', ?, 0, NULL, NULL, 'parsed', NULL, ?)`,
    [documentId, DEFAULT_OWNER_ID, deposits.at(-1)!.posted_date, Number(deposits.at(-1)!.posted_date.slice(0, 4)), deposits.length, stamp],
  );
  const ytd = new Map<string, number>();
  let year = "";
  for (const d of deposits) {
    const first = d.posted_date.slice(0, 4) !== year;
    if (first) {
      year = d.posted_date.slice(0, 4);
      ytd.clear();
    }
    const fixed: [string, string, string, number][] = [
      ["Earnings", "Regular pay", "regular", STUB_GROSS],
      ["Taxes", "Social Security", "ss_tax", -43_500],
      ["Taxes", "Medicare", "medicare_tax", -10_200],
      ["Taxes", "State income tax", "state_tax", -29_800],
      ["Deductions", "401(k) pre-tax", "401k_pretax", STUB_401K],
      ["Deductions", "HSA", "hsa", STUB_HSA],
      ["Deductions", "Stock purchase plan", "espp", -21_600],
      ["Deductions", "Medical", "health", -9_400],
    ];
    const federal = stubFederal(d.amount_cents);
    const lines: [string, string, string, number][] = [
      ...fixed,
      ["Taxes", "Federal income tax", "federal_tax", federal],
      ["Company paid", "401(k) match", "401k_match", 28_800],
      ...(first ? ([["Company paid", "HSA contribution", "hsa_employer", 75_000]] as [string, string, string, number][]) : []),
      ["Net pay", "Net pay", "net", d.amount_cents],
    ];
    for (const [, label, , cents] of lines) ytd.set(label, (ytd.get(label) ?? 0) + cents);
    const taxable = STUB_GROSS + STUB_401K + STUB_HSA - 9_400;
    ytd.set("taxable", (ytd.get("taxable") ?? 0) + taxable);
    const id = newId();
    await db.run(
      `INSERT INTO paychecks (id, document_id, stub_key, person, employer, pay_date, period_start, period_end, gross_cents, net_cents, federal_taxable_cents, federal_taxable_ytd_cents, deposit_mask, transaction_id, created_at)
       VALUES (?, ?, ?, ?, 'Nimbus Labs', ?, ?, ?, ?, ?, ?, ?, '4410', ?, ?)`,
      [id, documentId, `demo-${d.posted_date}`, DEFAULT_OWNER_ID, d.posted_date, addDays(d.posted_date, -13), d.posted_date, STUB_GROSS, d.amount_cents, taxable, ytd.get("taxable")!, d.id, stamp],
    );
    for (const [n, [section, label, kind, cents]] of lines.entries()) {
      await db.run("INSERT INTO paycheck_lines (paycheck_id, n, section, label, kind, current_cents, ytd_cents) VALUES (?, ?, ?, ?, ?, ?, ?)", [id, n, section, label, kind, cents, ytd.get(label)!]);
    }
  }
}

// ---------------------------------------------------------------------------
// Net worth and investments (M7): positions, contributions, manual accounts,
// an RSU grant and the quarterly snapshots from before the data starts.

/** Prices per share; NMBS is the fictional employer, Nimbus Labs. */
const PRICES: Record<string, { name: string; type: string; price: number }> = {
  FSKAX: { name: "Fidelity Total Market Index Fund", type: "mutual fund", price: 171.42 },
  FXAIX: { name: "Fidelity 500 Index Fund", type: "mutual fund", price: 228.15 },
  FTIHX: { name: "Fidelity Total International Index Fund", type: "mutual fund", price: 16.08 },
  FXNAX: { name: "Fidelity U.S. Bond Index Fund", type: "mutual fund", price: 10.62 },
  SPAXX: { name: "Fidelity Government Money Market Fund", type: "cash", price: 1 },
  FDRXX: { name: "Fidelity Government Cash Reserves", type: "cash", price: 1 },
  NMBS: { name: "Nimbus Labs Inc", type: "equity", price: 84.3 },
  "": { name: "Nimbus Labs 2055 Target Date Trust", type: "mutual fund", price: 27.9 },
};

/** Each investment account's mix: [ticker, share of the balance]. The last takes the remainder. */
const MIXES: Partial<Record<AccountKey, [string, number][]>> = {
  brokerage: [["FSKAX", 0.52], ["FTIHX", 0.18], ["NMBS", 0.2], ["SPAXX", 0.1]],
  ira: [["FXAIX", 0.6], ["FXNAX", 0.3], ["FTIHX", 0.1]],
  roth: [["FSKAX", 0.7], ["FTIHX", 0.3]],
  k401: [["", 0.45], ["FXAIX", 0.4], ["FXNAX", 0.15]],
  hsa: [["FXAIX", 0.8], ["FDRXX", 0.2]],
};

/** Monthly contributions the plan reports, in cents, and the Roth's yearly lump sum. */
const MONTHLY_CONTRIBUTION: Partial<Record<AccountKey, number>> = { k401: 190_000, hsa: 30_000 };

async function buildWealth(
  db: SqlDriver,
  ctx: { newId: () => string; accountIds: Map<AccountKey, string>; finalBalance: Map<AccountKey, number>; start: string; asOf: string; stamp: string },
): Promise<void> {
  const { newId, accountIds, finalBalance, start, asOf, stamp } = ctx;

  // A second person, so contribution limits show per person.
  const partner = newId();
  await db.run("INSERT INTO owners (id, name) VALUES (?, ?)", [partner, "Jordan"]);
  await db.run("UPDATE accounts SET owner_id = ? WHERE id = ?", [partner, accountIds.get("roth")!]);

  const securityIds = new Map<string, string>();
  for (const [ticker, s] of Object.entries(PRICES)) {
    const id = newId();
    securityIds.set(ticker, id);
    await db.run("INSERT INTO securities (id, ticker, name, type) VALUES (?, ?, ?, ?)", [id, ticker || null, s.name, s.type]);
  }

  // Latest positions add up to each account's final balance exactly.
  for (const [key, mix] of Object.entries(MIXES) as [AccountKey, [string, number][]][]) {
    const balance = finalBalance.get(key)!;
    let left = balance;
    for (const [i, [ticker, share]] of mix.entries()) {
      const price = PRICES[ticker]!.price;
      const cents = i === mix.length - 1 ? left : Math.round(balance * share);
      left -= cents;
      const quantity = Math.round((cents / 100 / price) * 1000) / 1000;
      await db.run(
        "INSERT INTO holdings (account_id, security_id, as_of, quantity, price, value_cents, cost_basis_cents) VALUES (?, ?, ?, ?, ?, ?, ?)",
        // The international fund cost a little more in the taxable account, a loss the advisor can point at.
        [accountIds.get(key)!, securityIds.get(ticker)!, asOf, quantity, price, cents, Math.round(cents * (key === "brokerage" && ticker === "FTIHX" ? 1.08 : 0.82))],
      );
    }
  }

  // Contributions as the plan reports them (our sign: money in is positive).
  let n = 0;
  const contribute = async (key: AccountKey, date: string, cents: number) => {
    n++;
    await db.run(
      `INSERT INTO investment_transactions (id, account_id, external_id, date, type, subtype, amount_cents, description)
       VALUES (?, ?, ?, ?, 'cash', 'contribution', ?, 'CONTRIBUTION')`,
      [newId(), accountIds.get(key)!, `demo-inv-${n}`, date, cents],
    );
  };
  for (let month = start.slice(0, 7); `${month}-15` <= asOf; month = shiftMonth(month, 1)) {
    for (const [key, cents] of Object.entries(MONTHLY_CONTRIBUTION) as [AccountKey, number][]) await contribute(key, `${month}-15`, cents);
    if (month.endsWith("-02")) await contribute("roth", `${month}-20`, 600_000);
  }

  // Things no bank feeds: a car, its loan (left a while, so it shows as due for an update).
  const manual: [string, "property" | "loan", string, [number, number][]][] = [
    ["2021 Hatchback", "property", "vehicle", [[-400, 2_150_000], [-220, 1_980_000], [-40, 1_820_000]]],
    ["Hatchback loan", "loan", "auto", [[-400, -1_420_000], [-220, -1_060_000], [-130, -940_000]]],
  ];
  for (const [name, type, subtype, points] of manual) {
    const id = newId();
    await db.run(
      `INSERT INTO accounts (id, owner_id, name, type, subtype, tax_treatment, feed, created_at) VALUES (?, ?, ?, ?, ?, 'none', 'manual', ?)`,
      [id, DEFAULT_OWNER_ID, name, type, subtype, stamp],
    );
    for (const [days, cents] of points) {
      await db.run("INSERT INTO balances (account_id, as_of, current_cents, source) VALUES (?, ?, ?, 'manual')", [id, addDays(asOf, days), cents]);
    }
  }

  // An RSU grant at the fictional employer: 160 shares, quarterly over four years.
  const vests: { date: string; shares: number }[] = [];
  for (let i = 0; i < 16; i++) vests.push({ date: addMonths("2025-06-15", i * 3), shares: 10 });
  await db.run(
    "INSERT INTO equity_grants (id, owner_id, kind, ticker, grant_date, label, details, created_at, updated_at) VALUES (?, ?, 'rsu', 'NMBS', '2025-03-15', '2025 new-hire grant', ?, ?, ?)",
    [newId(), DEFAULT_OWNER_ID, JSON.stringify({ vests }), stamp, stamp],
  );

  // Two years of quarterly snapshots from before the data starts, as if
  // brought in from a spreadsheet: smaller the further back they go.
  const firstQuarter = quarterEndBefore(start);
  const base: Record<string, number> = { cash: 0, taxable: 0, roth: 0, traditional: 0, hsa: 0, credit: -320_000 };
  for (const a of ACCOUNTS) {
    if (a.type === "credit") continue;
    const bucket = a.type === "depository" ? "cash" : a.tax;
    base[bucket] = (base[bucket] ?? 0) + a.start;
  }
  for (let i = 0; i < 8; i++) {
    const date = shiftQuarter(firstQuarter, -i);
    const scale = 1 - 0.045 * (i + 1);
    for (const [bucket, cents] of Object.entries(base)) {
      if (cents === 0) continue;
      await db.run("INSERT INTO net_worth_snapshots (date, bucket, cents, source, note, created_at) VALUES (?, ?, ?, 'import', 'Spreadsheet', ?)", [
        date,
        bucket,
        bucket === "credit" ? Math.round(cents * (1 - 0.05 * i)) : Math.round(cents * scale),
        stamp,
      ]);
    }
  }
}

/** The last quarter end before a date. */
function quarterEndBefore(date: string): string {
  const y = Number(date.slice(0, 4));
  const md = date.slice(5);
  if (md > "09-30") return `${y}-09-30`;
  if (md > "06-30") return `${y}-06-30`;
  if (md > "03-31") return `${y}-03-31`;
  return `${y - 1}-12-31`;
}

function shiftQuarter(quarterEnd: string, delta: number): string {
  const month = shiftMonth(quarterEnd.slice(0, 7), delta * 3);
  return lastDayOfMonth(month);
}

function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const total = y * 12 + (m - 1) + delta;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, "0")}`;
}

function lastDayOfMonth(month: string): string {
  return addDays(`${shiftMonth(month, 1)}-01`, -1);
}

function buildTransactions(rng: Rng, start: string, asOf: string): Tx[] {
  const txs: Tx[] = [];
  const add = (t: Tx) => {
    if (t.date >= start && t.date <= asOf) txs.push(t);
  };
  const spend = (v: Variable, date: string) =>
    add({ account: v[5], date, cents: -rng.int(v[3], v[4]), description: v[0], merchant: v[1], category: v[2] });

  // Day-by-day variable spending.
  let payday = addDays(start, 4);
  for (let date = start; date <= asOf; date = addDays(date, 1)) {
    const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
    const weekend = dow === 0 || dow === 6;

    if (date === payday) {
      add({ account: "checking", date, cents: 448_000 + rng.int(-900, 900), description: "NIMBUS LABS PAYROLL DIRECT DEP", merchant: "Nimbus Labs", category: "income.paycheck" });
      payday = addDays(payday, 14);
    }
    if (rng.chance(weekend ? 0.7 : 0.45)) spend(rng.pick(GROCERIES), date);
    if (rng.chance(0.15)) spend(rng.pick(GROCERIES), date);
    const meals = rng.chance(weekend ? 0.85 : 0.6) ? 1 + (rng.chance(0.35) ? 1 : 0) : 0;
    for (let i = 0; i < meals; i++) spend(rng.pick(RESTAURANTS), date);
    if (rng.chance(weekend ? 0.5 : 0.85)) spend(rng.pick(COFFEE), date);
    if (rng.chance(0.55)) spend(rng.pick(SHOPPING), date);
    if (rng.chance(0.4)) spend(rng.pick(TRANSPORT), date);
    if (rng.chance(0.8)) spend(rng.pick(SMALL), date);
    if (rng.chance(0.2)) spend(rng.pick(COFFEE), date);
    if (rng.chance(0.25)) spend(rng.pick(OCCASIONAL), date);
    if (!weekend) {
      // The commute: a fare each way on most working days.
      const fares = rng.chance(0.85) ? 2 : 0;
      for (let i = 0; i < fares; i++) {
        add({ account: "harborCard", date, cents: -275, description: "METROLINE TRANSIT FARE", merchant: "Metroline Transit", category: "transport.transit" });
      }
    }
    if (rng.chance(0.012)) {
      add({ account: "harborCard", date, cents: -rng.int(900, 6400), description: `POS PURCHASE ${rng.int(100000, 999999)}`, merchant: null, category: UNCATEGORIZED });
    }
  }

  // Month-by-month fixed items.
  const firstMonth = start.slice(0, 7);
  const lastMonth = asOf.slice(0, 7);
  for (let month = firstMonth, index = 0; month <= lastMonth; month = shiftMonth(month, 1), index++) {
    const day = (d: number) => `${month}-${String(d).padStart(2, "0")}`;
    add({ account: "checking", date: day(1), cents: -215_000, description: "WILLOW CREEK APARTMENTS RENT", merchant: "Willow Creek Apartments", category: "housing.rent" });
    add({ account: "harborCard", date: day(18), cents: -rng.int(6100, 14200), description: "BRIGHTGRID ENERGY", merchant: "Brightgrid Energy", category: "utilities.energy" });
    add({ account: "checking", date: day(9), cents: -rng.int(3800, 5600), description: "CITY WATER & WASTE AUTOPAY", merchant: "City Water & Waste", category: "utilities.water" });
    for (const s of SUBSCRIPTIONS) {
      add({ account: s[5], date: day(s[0]), cents: -s[4], description: s[1], merchant: s[2], category: s[3] });
    }
    // A planted price increase: Streamly goes up the month before asOf.
    const streamly = shiftMonth(lastMonth, -1) <= month ? 1799 : 1599;
    add({ account: "harborCard", date: day(5), cents: -streamly, description: "STREAMLY.COM", merchant: "Streamly", category: "entertainment.streaming" });

    // Transfers: both sides are generated so the matcher has pairs to find.
    add({ account: "checking", date: day(2), cents: -60_000, description: "TRANSFER TO SAVINGS 7702", merchant: null, category: "transfers.internal" });
    add({ account: "savings", date: day(2), cents: 60_000, description: "TRANSFER FROM CHECKING 4410", merchant: null, category: "transfers.internal" });
    add({ account: "checking", date: day(6), cents: -50_000, description: "NORTHSTAR INVESTMENTS CONTRIB", merchant: "Northstar Investments", category: "transfers.investment" });
    add({ account: "savings", date: lastDayOfMonth(month), cents: rng.int(5800, 7400), description: "INTEREST PAYMENT", merchant: null, category: "income.interest" });

    if (index % 6 === 2) {
      add({ account: "checking", date: day(14), cents: -64_000, description: "IRONCLAD AUTO INSURANCE", merchant: "Ironclad Insurance", category: "transport.car-insurance" });
    }
    if (index % 12 === 4) {
      add({ account: "harborCard", date: day(22), cents: -1800, description: "DOMAINHOST ANNUAL RENEWAL", merchant: "DomainHost", category: "software.subscriptions" });
    }
    if (index % 7 === 3) {
      // A trip: flights booked mid-month, lodging and activities a week later.
      add({ account: "summitCard", date: day(10), cents: -rng.int(28_000, 64_000), description: "SKYLARK AIRLINES", merchant: "Skylark Airlines", category: "travel.flights" });
      add({ account: "summitCard", date: day(17), cents: -rng.int(42_000, 88_000), description: "HARBORVIEW HOTEL", merchant: "Harborview Hotel", category: "travel.lodging" });
      add({ account: "summitCard", date: day(18), cents: -rng.int(6000, 18_000), description: "COASTLINE KAYAK TOURS", merchant: "Coastline Kayak Tours", category: "travel.activities" });
      add({ account: "summitCard", date: day(18), cents: -312, description: "FOREIGN TRANSACTION FEE", merchant: null, category: "financial.fees" });
    }
    if (index % 12 === 2) {
      add({ account: "checking", date: day(15), cents: 620_000, description: "NIMBUS LABS BONUS", merchant: "Nimbus Labs", category: "income.bonus" });
    }
  }

  // Planted anomalies, placed relative to asOf so they are always recent.
  const recent = (daysAgo: number) => addDays(asOf, -daysAgo);
  add({ account: "summitCard", date: recent(23), cents: -189_900, description: "VOLT ELECTRONICS", merchant: "Volt Electronics", category: "shopping.electronics" });
  add({ account: "harborCard", date: recent(12), cents: -4250, description: "BLUE DOOR PIZZA", merchant: "Blue Door Pizza", category: "food.restaurants" });
  add({ account: "harborCard", date: recent(11), cents: -4250, description: "BLUE DOOR PIZZA", merchant: "Blue Door Pizza", category: "food.restaurants" });
  add({ account: "harborCard", date: recent(8), cents: -4999, description: "QK*ZRX HOLDINGS 8842", merchant: null, category: UNCATEGORIZED });
  // Look-alikes that are not duplicates: same merchant, same day, different amounts.
  add({ account: "harborCard", date: recent(6), cents: -475, description: "SQ *KETTLE & CROW COFFEE", merchant: "Kettle & Crow Coffee", category: "food.coffee" });
  add({ account: "harborCard", date: recent(6), cents: -1150, description: "SQ *KETTLE & CROW COFFEE", merchant: "Kettle & Crow Coffee", category: "food.coffee" });
  // Look-alikes that are not duplicates: the same amount five days apart, and
  // the same amount on the same day but on two different cards.
  add({ account: "harborCard", date: recent(20), cents: -1500, description: "SALAD THEORY", merchant: "Salad Theory", category: "food.restaurants" });
  add({ account: "harborCard", date: recent(15), cents: -1500, description: "SALAD THEORY", merchant: "Salad Theory", category: "food.restaurants" });
  add({ account: "meridianCard", date: recent(9), cents: -4500, description: "CEDAR FUEL 4471", merchant: "Cedar Fuel", category: "transport.fuel" });
  add({ account: "harborCard", date: recent(9), cents: -4500, description: "CEDAR FUEL 4471", merchant: "Cedar Fuel", category: "transport.fuel" });
  // A new subscription: its third monthly charge lands inside the last 45 days.
  for (const daysAgo of [74, 44, 14]) {
    add({ account: "harborCard", date: recent(daysAgo), cents: -899, description: "WAVELENGTH RADIO+", merchant: "Wavelength Radio", category: "entertainment.streaming" });
  }
  // The same subscription twice: a second Tunebox on another card for the last four months.
  for (let k = 0; k < 4; k++) {
    add({ account: "summitCard", date: addMonths(recent(20), -k), cents: -1099, description: "TUNEBOX PREMIUM", merchant: "Tunebox", category: "entertainment.streaming" });
  }
  // A trial that turned paid: a month at a dollar, then the full price.
  add({ account: "harborCard", date: recent(35), cents: -100, description: "PAGETURNER AUDIO TRIAL", merchant: "Pageturner Audio", category: "software.subscriptions" });
  add({ account: "harborCard", date: recent(5), cents: -1495, description: "PAGETURNER AUDIO", merchant: "Pageturner Audio", category: "software.subscriptions" });
  // A yearly subscription about to renew, with two years behind it.
  for (const years of [1, 2]) {
    add({ account: "harborCard", date: addMonths(addDays(asOf, 18), -12 * years), cents: -3600, description: "TRAILHEAD MAPS ANNUAL", merchant: "Trailhead Maps", category: "software.subscriptions" });
  }
  // A look-alike that is not a subscription: the same price, but no steady gap.
  for (const daysAgo of [70, 52, 9]) {
    add({ account: "harborCard", date: recent(daysAgo), cents: -1200, description: "SPARKWASH CAR WASH", merchant: "Sparkwash", category: "transport.maintenance" });
  }
  // A missed charge: pet insurance, monthly for eight months, last paid 40 days ago.
  for (let k = 0; k < 8; k++) {
    add({ account: "checking", date: addMonths(recent(40), -k), cents: -2450, description: "PETPAL INSURANCE", merchant: "PetPal Insurance", category: "personal.pets" });
  }
  // A bank fee.
  add({ account: "checking", date: recent(4), cents: -1200, description: "MONTHLY MAINTENANCE FEE", merchant: null, category: "financial.fees" });
  for (const [daysAgo, v] of [[1, RESTAURANTS[0]!], [0, COFFEE[0]!], [0, GROCERIES[0]!]] as const) {
    add({ account: v[5], date: recent(daysAgo), cents: -rng.int(v[3], v[4]), description: v[0], merchant: v[1], category: v[2], pending: true });
  }

  // Card payments: each month, pay last month's charges from checking.
  const cards: AccountKey[] = ["harborCard", "summitCard", "meridianCard"];
  const payee: Record<string, string> = { harborCard: "HARBOR CARD", summitCard: "SUMMIT CARD SVCS", meridianCard: "MERIDIAN FINANCIAL" };
  for (let month = shiftMonth(firstMonth, 1); month <= lastMonth; month = shiftMonth(month, 1)) {
    const previous = shiftMonth(month, -1);
    cards.forEach((card, i) => {
      const owed = -txs
        .filter((t) => t.account === card && t.date.startsWith(previous) && !t.pending && t.cents < 0)
        .reduce((sum, t) => sum + t.cents, 0);
      if (owed <= 0) return;
      const date = `${month}-${String(20 + i * 2).padStart(2, "0")}`;
      add({ account: "checking", date, cents: -owed, description: `${payee[card]} PAYMENT`, merchant: null, category: "transfers.card-payment" });
      add({ account: card, date, cents: owed, description: "PAYMENT THANK YOU", merchant: null, category: "transfers.card-payment" });
    });
  }

  txs.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return txs;
}

const ORDER_GOODS: [string, string][] = [
  ["Stoneware mug, set of 4", "Kitchen"],
  ["LED desk lamp with dimmer", "Furniture"],
  ["Merino hiking socks, 3 pair", "Apparel"],
  ["USB-C charging cable, 6 ft, 2 pack", "Electronics"],
  ["Cast iron skillet, 10 in", "Kitchen"],
  ["Unscented laundry detergent, 96 loads", "Household"],
  ["Cooperative board game for 2 to 4 players", "Toys"],
  ["Indoor plant potting mix, 8 qt", "Garden"],
  ["Resistance bands, set of 5", "Sports"],
  ["Cotton bath towels, pair", "Home"],
];

/**
 * A few Venmo payments from checking, each with its memo, plus cash-outs of
 * money people sent. One payment has no statement line yet, as when the
 * last statement is a few weeks old.
 */
async function buildVenmo(db: SqlDriver, seed: number, stamp: string, asOf: string): Promise<void> {
  const rng = createRng(seed + 19);
  const newId = createIdFactory(() => Date.parse(stamp), rng.next);
  const checking = await db.all<{ id: string; mask: string }>("SELECT id, mask FROM accounts WHERE name = 'Everyday Checking'");
  const account = checking[0];
  if (!account) return;
  // [days before asOf, who, memo, cents from the owner's side, how]
  const lines: [number, string, string, number, "bank" | "in" | "balance" | "cashout"][] = [
    [96, "Maya Ortiz", "Cabin weekend, our share", -18_500, "bank"],
    [81, "Leo Hart", "Fantasy league buy-in", -2_500, "bank"],
    [74, "Priya Shah", "Sold the old desk", 12_000, "in"],
    [73, "", "", -12_000, "cashout"],
    [52, "Sam Okafor", "Concert tickets 🎶", -6_400, "bank"],
    [37, "Nina Brooks", "Dinner 🍜", -3_150, "bank"],
    [29, "Theo Lane", "Thanks for the ride to the airport", 2_000, "in"],
    [28, "Theo Lane", "Coffee", -650, "balance"],
    [27, "", "", -1_350, "cashout"],
    [16, "Maya Ortiz", "Utilities, November", -4_820, "bank"],
  ];
  const payments: ParsedAppPayment[] = [];
  let n = 0;
  await db.transaction(async () => {
    for (const [days, who, memo, cents, how] of lines) {
      const on = addDays(asOf, -days);
      payments.push({
        ref: String(4_000_000_000_000_000_000n + BigInt(++n)),
        happened_at: `${on}T18:00:00`,
        posted_on: on,
        type: how === "cashout" ? "Standard Transfer" : "Payment",
        status: how === "cashout" ? "Issued" : "Complete",
        note: memo || null,
        counterparty: who || null,
        amount_cents: cents,
        funding_mask: how === "bank" ? account.mask : null,
        destination_mask: how === "cashout" ? account.mask : null,
      });
      if (how !== "bank" && how !== "cashout") continue;
      await db.run(
        `INSERT INTO transactions (id, account_id, source, external_id, pending, posted_date, amount_cents, description_raw, merchant_raw, created_at, updated_at)
         VALUES (?, ?, 'file', ?, 0, ?, ?, 'VENMO', 'Venmo', ?, ?)`,
        [newId(), account.id, `demo-venmo-${n}`, addDays(on, 1), how === "cashout" ? -cents : cents, stamp, stamp],
      );
    }
    // Paid after the last statement: the bank has it, the statement doesn't yet.
    await db.run(
      `INSERT INTO transactions (id, account_id, source, external_id, pending, posted_date, amount_cents, description_raw, merchant_raw, created_at, updated_at)
       VALUES (?, ?, 'file', 'demo-venmo-late', 0, ?, -1800, 'VENMO', 'Venmo', ?, ?)`,
      [newId(), account.id, addDays(asOf, -4), stamp, stamp],
    );
  });
  await saveAppPayments({ db, newId, now: () => new Date(stamp) }, { app: "Venmo", merchant_key: "VENMO", owner: null, payments }, null);
}

/** Rivermart's order history: what most of its charges bought. A few stay unexplained, as in real life. */
async function buildOrders(db: SqlDriver, seed: number, stamp: string): Promise<void> {
  // Its own random numbers, so the rest of the demo stays as it was.
  const rng = createRng(seed + 18);
  const newId = createIdFactory(() => Date.parse(stamp), rng.next);
  const charges = await db.all<{ posted_date: string; amount_cents: number; mask: string }>(
    `SELECT t.posted_date, t.amount_cents, a.mask FROM transactions t JOIN accounts a ON a.id = t.account_id
     WHERE t.merchant_raw = 'Rivermart' AND t.pending = 0 AND t.amount_cents < 0 ORDER BY t.posted_date, t.external_id`,
  );
  const orders: ParsedOrder[] = [];
  for (const [n, c] of charges.entries()) {
    if (rng.chance(0.1)) continue;
    const giftCard = rng.chance(0.08);
    const total = -c.amount_cents + (giftCard ? rng.int(300, 1200) : 0);
    const count = total > 2500 ? rng.int(1, 3) : 1;
    const first = rng.int(0, ORDER_GOODS.length - 1);
    let left = total;
    orders.push({
      order_ref: `RM-${String(n + 1).padStart(5, "0")}`,
      kind: "retail",
      ordered_on: addDays(c.posted_date, -1),
      card_mask: c.mask,
      gift_card: giftCard,
      items: Array.from({ length: count }, (_, i) => {
        const cents = i === count - 1 ? left : Math.round((left * rng.int(35, 60)) / 100);
        left -= cents;
        const [name, department] = ORDER_GOODS[(first + i) % ORDER_GOODS.length]!;
        return { name, product_ref: null, department, quantity: 1, total_cents: cents, shipped_on: c.posted_date, shipment: 0 };
      }),
    });
  }
  await saveOrders({ db, newId, now: () => new Date(stamp) }, { store: "Rivermart", merchant_key: "RIVERMART", orders, refunds: { retail: null, digital: null } }, null);
}

/** Two receipts: one whose charge is plain, and one that fits two equal charges, so Review asks. */
async function buildReceipts(db: SqlDriver, asOf: string, stamp: string): Promise<void> {
  const receipts: { id: string; store: string; key: string; ref: string; daysAgo: number; total: number; mask: string | null; items: [name: string, quantity: number, cents: number][] }[] = [
    { id: "receipt-laptop", store: "Volt Electronics", key: "VOLT ELECTRONICS", ref: "VE-20418", daysAgo: 23, total: 189_900, mask: null, items: [["Laptop, 14 inch, silver", 1, 174_900], ["USB-C dock", 1, 8_900]] },
    { id: "receipt-pizza", store: "Blue Door Pizza", key: "BLUE DOOR PIZZA", ref: "0117", daysAgo: 12, total: 4_250, mask: null, items: [["Large margherita", 1, 2_400], ["Garden salad", 1, 1_100]] },
  ];
  for (const r of receipts) {
    await db.run(
      `INSERT INTO orders (id, store, merchant_key, order_ref, kind, ordered_on, card_mask, gift_card, total_cents, source, updated_at) VALUES (?, ?, ?, ?, 'retail', ?, ?, 0, ?, 'receipt', ?)`,
      [r.id, r.store, r.key, r.ref, addDays(asOf, -r.daysAgo), r.mask, r.total, stamp],
    );
    for (const [n, [name, quantity, cents]] of r.items.entries()) {
      await db.run("INSERT INTO order_items (id, order_id, line, name, quantity, total_cents, shipment) VALUES (?, ?, ?, ?, ?, ?, 0)", [`${r.id}:${n}`, r.id, n, name, quantity, cents]);
    }
  }
}

/** Month-end balances for every account, plus one on the final day. */
function buildBalances(rng: Rng, txs: Tx[], start: string, asOf: string): [AccountKey, string, number][] {
  const out: [AccountKey, string, number][] = [];
  const dates: string[] = [];
  for (let month = start.slice(0, 7); month < asOf.slice(0, 7); month = shiftMonth(month, 1)) {
    dates.push(lastDayOfMonth(month));
  }
  if (dates[dates.length - 1] !== asOf) dates.push(asOf);

  for (const a of ACCOUNTS) {
    if (a.type === "investment") {
      // A random walk with drift, plus the monthly contribution for the
      // brokerage account and payroll deferrals for the 401(k).
      let value = a.start;
      const contribution = a.key === "brokerage" ? 50_000 : a.key === "k401" ? 190_000 : a.key === "hsa" ? 30_000 : 0;
      for (const date of dates) {
        value = Math.round(value * (1 + 0.006 + (rng.next() - 0.5) * 0.07)) + contribution;
        out.push([a.key, date, value]);
      }
      continue;
    }
    const mine = txs.filter((t) => t.account === a.key && !t.pending);
    let balance = a.start;
    let i = 0;
    for (const date of dates) {
      while (i < mine.length && mine[i]!.date <= date) balance += mine[i++]!.cents;
      out.push([a.key, date, balance]);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// The advisor's office (M10): what a few weeks of made-up runs would leave behind.

async function buildAdvisor(db: SqlDriver, asOf: string, newId: () => string): Promise<void> {
  const at = (days: number, time = "13:05:00") => `${addDays(asOf, days)}T${time}.000Z`;
  const facts: [string, string, string, string, number][] = [
    ["routine", "Payday", "Paid every other Thursday.", "dan_said", 1],
    ["preference", "Briefs", "Only on days something needs me; keep them to five lines.", "dan_said", 1],
    ["preference", "Gas", "Always on the Harbor card for the 3% back.", "dan_said", 1],
    ["merchant", "Pine Street Market", "Groceries, but the deli counter is lunch out.", "learned", 0],
    ["goal", "House fund", "Build the down payment to $60,000 by the end of 2027.", "dan_said", 1],
    ["person", "Jordan", "Handles the utilities and the internet bill.", "learned", 1],
  ];
  for (const [i, [kind, subject, value, source, confirmed]] of facts.entries()) {
    await db.run(
      "INSERT INTO facts (id, kind, subject, value, source, confirmed, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [newId(), kind, subject, value, source, confirmed, at(-30 + i * 3), at(-30 + i * 3)],
    );
  }

  const runs: [string, number, string, number, number, string][] = [
    ["weekly", -9, "ok", 31.2, 33.0, "Filed 23 charges, asked about 2. Raised the FSA balance before the year ends."],
    ["morning", -6, "quiet", 38.4, 38.9, "Filed 4 charges. Nothing needed you."],
    ["morning", -5, "quiet", 40.1, 40.5, "Filed 2 charges. Nothing needed you."],
    ["morning", -4, "ok", 41.0, 41.8, "Filed 6 charges and found a possible double charge at Clearwave Mobile. Wrote a brief."],
    ["morning", -3, "quiet", 43.2, 43.6, "Filed 3 charges. Nothing needed you."],
    ["weekly", -2, "ok", 46.0, 47.9, "Filed 18 charges. Weekly brief: spending under pace, cash building up in checking, the FSA deadline is close."],
    ["morning", -1, "quiet", 49.3, 49.7, "Filed 5 charges. Nothing needed you."],
  ];
  const runIds: string[] = [];
  for (const [kind, day, status, from, to, summary] of runs) {
    const id = newId();
    runIds.push(id);
    await db.run(
      `INSERT INTO agent_runs (id, kind, started_at, finished_at, status, trigger, usage_start_pct, usage_end_pct, counts, summary)
       VALUES (?, ?, ?, ?, ?, 'schedule', ?, ?, ?, ?)`,
      [id, kind, at(day), at(day, "13:11:00"), status, from, to, JSON.stringify({ filed: 4 }), summary],
    );
  }

  const findings: { key: string; kind: string; title: string; detail: string; action: string; priority: string; due_on?: string; value_cents?: number; owner?: string; status: string; sources?: string[]; day: number; answered?: { on: number; answer?: string; reason?: string; outcome?: string; came_to?: number; checked?: number; note?: string } }[] = [
    // Answered earlier in the year, so the scorecard has something to count.
    {
      key: "cash:savings-rate:2026",
      kind: "cash",
      title: "Your savings account pays less than the house fund",
      detail: "The same bank's other account pays more for the same money.",
      action: "Move all but one month of spending.",
      priority: "normal",
      value_cents: 18_000,
      status: "done",
      day: -160,
      answered: { on: -158, answer: "Yes, moved it", outcome: "worked", came_to: 7_400, checked: -20, note: "Interest since the move, against the old rate." },
    },
    {
      key: "sub:pixel-arcade:2026",
      kind: "subscription",
      title: "Still want Pixel Arcade?",
      detail: "It charges $14.99 a month.",
      action: "Cancel it if nobody plays.",
      priority: "low",
      value_cents: 17_988,
      status: "dismissed",
      day: -95,
      answered: { on: -94, answer: "Keep it", reason: "We play together on weekends." },
    },
    {
      key: "fraud:harborview:deposit",
      kind: "fraud",
      title: "Harborview Hotel charged a deposit twice",
      detail: "Two charges of the same amount on the day of arrival.",
      action: "Ask the hotel to release one.",
      priority: "high",
      value_cents: 15_000,
      status: "dismissed",
      day: -70,
      answered: { on: -69, outcome: "wrong", checked: -60, note: "One was a hold that dropped off by itself." },
    },
    {
      key: "bill:clearwave-plan",
      kind: "spending",
      title: "A smaller Clearwave plan would cover your use",
      detail: "The plan has more data than the last three bills used.",
      action: "Ask for the smaller plan.",
      priority: "low",
      value_cents: 12_000,
      status: "accepted",
      day: -30,
      answered: { on: -28, answer: "I'll call them" },
    },
    {
      key: "fraud:clearwave:dup",
      kind: "fraud",
      title: "Clearwave Mobile charged twice this month",
      detail: "Two $45.00 charges three days apart; every other month has one.",
      action: "Check the Clearwave account; if it's a mistake, ask for a refund.",
      priority: "normal",
      value_cents: 4_500,
      status: "briefed",
      sources: ["Harbor card, two charges"],
      day: -4,
    },
    {
      key: "cash:checking-buffer",
      kind: "cash",
      title: "More in checking than your bills need",
      detail: "Checking has held well over a month of spending for three months, earning nothing.",
      action: "Keep two months of bills and move the rest to the house fund, which earns 4%.",
      priority: "low",
      status: "new",
      sources: ["Everyday Checking balances", "Spending, last 3 months"],
      day: -2,
    },
    {
      key: "idea:car-insurance",
      kind: "idea",
      title: "Compare car insurance before the renewal",
      detail: "The policy renews in February; the premium rose 11% last year.",
      action: "Claude will pull quotes in January.",
      priority: "low",
      owner: "agent",
      status: "new",
      day: -2,
    },
  ];
  const findingIds = await demoBenefits(db, asOf, newId);
  for (const f of findings) {
    const id = newId();
    findingIds.set(f.key, id);
    await db.run(
      `INSERT INTO findings (id, key, kind, title, detail, action, sources, priority, due_on, owner, status, value_cents, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'agent', ?, ?)`,
      [
        id,
        f.key,
        f.kind,
        f.title,
        f.detail,
        f.action,
        f.sources ? JSON.stringify(f.sources) : null,
        f.priority,
        f.due_on ?? null,
        f.owner ?? "dan",
        f.status,
        f.value_cents ?? null,
        at(f.day),
        at(f.answered?.on ?? f.day),
      ],
    );
    if (f.answered) {
      const day = (n: number | undefined) => (n === undefined ? null : addDays(asOf, n));
      const a = f.answered;
      await db.run(
        "UPDATE findings SET decided_at = ?, answer = ?, answer_reason = ?, outcome = ?, outcome_value_cents = ?, checked_at = ?, check_note = ? WHERE id = ?",
        [day(a.on), a.answer ?? null, a.reason ?? null, a.outcome ?? null, a.came_to ?? null, day(a.checked), a.note ?? null, id],
      );
    }
  }

  const briefs: [string, number, string, string[], number][] = [
    [
      "weekly",
      -2,
      `## Needs you
- **$410 left in the health FSA** by December 31. New glasses or a dental visit would use it.
- **Clearwave charged twice** this month ($45). Worth a call.

## The week
- Spending is **$180 under** the usual pace for this point in the month; groceries are the only group running high.
- Streamly went up $2.00 a month.
- Checking holds well over a month of bills; the house fund could take the rest.

## Next
- I'll compare car insurance quotes in January, before the February renewal.`,
      ["fsa", "fraud:clearwave:dup"],
      5,
    ],
    [
      "morning",
      -4,
      `- **Clearwave Mobile charged twice** this month: two $45.00 charges three days apart. Check the account and ask for a refund if it's a mistake.
- Still open: **$410 in the health FSA** by December 31.`,
      ["fraud:clearwave:dup"],
      3,
    ],
  ];
  for (const [kind, day, text, keys, run] of briefs) {
    await db.run("INSERT INTO briefs (id, kind, date, text, finding_ids, run_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [
      newId(),
      kind,
      addDays(asOf, day),
      text,
      JSON.stringify(keys.map((k) => findingIds.get(k)).filter(Boolean)),
      runIds[run] ?? null,
      at(day, "13:10:00"),
    ]);
  }

  await db.run("INSERT INTO hub_notes (id, text, created_at, handled_at, run_id, reply) VALUES (?, ?, ?, ?, ?, ?)", [
    newId(),
    "Jordan pays the internet and the phone bill now",
    at(-7, "02:30:00"),
    at(-6),
    runIds[1] ?? null,
    "Saved: Jordan handles the utilities and the internet bill.",
  ]);
}

/**
 * Benefits with something left to lose, so the hub's own watchers have work:
 * FSA money, and a card credit whose year ends in January. Another card's
 * credit renews in summer and stays quiet. Returns the FSA finding's id.
 */
async function demoBenefits(db: SqlDriver, asOf: string, newId: () => string): Promise<Map<string, string>> {
  const year = asOf.slice(0, 4);
  const at = (days: number) => `${addDays(asOf, days)}T13:05:00.000Z`;
  const rows: { plan: string; provider: string; name: string; kind: string; cents: number; carry?: number; resets?: string; ends?: string; claims?: number; used: number }[] = [
    { plan: "Health FSA", provider: "Contoso", name: `${year} FSA money`, kind: "account", cents: 150_000, carry: 64_000, ends: `${year}-12-31`, claims: 90, used: 45_000 },
    { plan: "Summit card", provider: "Summit", name: "Travel credit", kind: "allowance", cents: 30_000, resets: "01-20", used: 18_000 },
    { plan: "Harbor card", provider: "Harbor", name: "Streaming credit", kind: "allowance", cents: 12_000, resets: "07-01", used: 2_000 },
  ];
  for (const b of rows) {
    const id = newId();
    await db.run(
      `INSERT INTO benefits (id, key, person, plan, provider, name, kind, amount_cents, carryover_cents, period, resets_on, starts_on, ends_on, claim_days, source, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'calendar_year', ?, ?, ?, ?, 'user', ?, ?)`,
      [id, `demo:${b.plan}`, DEFAULT_OWNER_ID, b.plan, b.provider, b.name, b.kind, b.cents, b.carry ?? null, b.resets ?? null, b.ends ? `${year}-01-01` : null, b.ends ?? null, b.claims ?? null, at(-60), at(-60)],
    );
    await db.run("INSERT INTO benefit_uses (id, benefit_id, used_on, amount_cents, source, created_at) VALUES (?, ?, ?, ?, 'user', ?)", [newId(), id, addDays(asOf, -40), b.used, at(-39)]);
  }
  await demoBills(db, asOf, newId);
  await demoGifts(db, asOf, newId);
  await refreshAlerts({ db, now: () => new Date(`${asOf}T12:00:00.000Z`), newId });
  const [fsa] = await db.all<{ id: string }>("SELECT id FROM findings WHERE created_by = 'watcher:benefits' AND title LIKE '%FSA%'");
  if (!fsa) return new Map();
  await db.run("UPDATE findings SET status = 'briefed', created_at = ? WHERE id = ?", [at(-9), fsa.id]);
  return new Map([["fsa", fsa.id]]);
}

/** A bill to pay by hand, one that pays itself, and a notice that the internet plan is about to cost more. */
async function demoBills(db: SqlDriver, asOf: string, newId: () => string): Promise<void> {
  const deps = { db, now: () => new Date(`${asOf}T12:00:00.000Z`), newId };
  await saveBill(deps, { kind: "bill", payee: "Bright Smile Dental", due_on: addDays(asOf, 6), amount_cents: 21_450, autopay: false });
  await saveBill(deps, { kind: "bill", payee: "Brightgrid Energy", due_on: addDays(asOf, 8), amount_cents: 11_815, autopay: true });
  await saveBill(deps, { kind: "renewal", payee: "Fiberline", due_on: addDays(asOf, 11), amount_cents: 7_900, autopay: true });
}

/** Gifts at every stage of an employer match: some from charges, one entered before its charge has posted. */
async function demoGifts(db: SqlDriver, asOf: string, newId: () => string): Promise<void> {
  const year = asOf.slice(0, 4);
  const deps = (day: string) => ({ db, now: () => new Date(`${day}T12:00:00.000Z`), newId });
  const old = (days: number) => addDays(asOf, -days);
  const receipt = newId();
  await db.run(
    `INSERT INTO documents (id, sha256, kind, title, original_name, stored_path, bytes, status, doc_date, year, imported_at)
     VALUES (?, ?, 'receipt', 'Bramble Hill Library thank-you letter', 'thank-you-letter.pdf', 'demo/thank-you-letter.pdf', 0, 'stored', ?, ?, ?)`,
    [receipt, `demo:${receipt}`, old(118), Number(old(118).slice(0, 4)), `${old(118)}T12:00:00.000Z`],
  );
  const add = async (input: GiftInput, ...steps: [number, Omit<GiftMatchInput, "id">][]) => {
    const { gift_id: id } = await saveGift(deps(asOf), input);
    if (!steps.length) await updateGiftMatch(deps(asOf), { id, status: "none" });
    for (const [days, step] of steps) await updateGiftMatch(deps(old(days)), { id, ...step });
  };
  // Not from this household's cards, so there's no charge to find.
  await add({ charity: "Bramble Hill Library", date: old(125), amount_cents: 30_000, document_id: receipt, note: "Paid by check" }, [120, { status: "requested" }], [80, { status: "paid", match_cents: 30_000 }]);
  await add({ charity: "Lantern River Trust", date: old(110), amount_cents: 25_000 }, [100, { status: "requested" }]);
  await add({ charity: "Cedar Street Shelter", date: old(4), amount_cents: 12_000 }, [0, { status: "to_request", due_on: addDays(asOf, 60) }]);
  // Two charges filed under Charity; the rest wait as proposals.
  const charges = await db.all<{ id: string }>(
    `SELECT id FROM transactions WHERE category_id = 'personal.charity' AND removed_at IS NULL AND pending = 0 AND posted_date LIKE ? ORDER BY posted_date DESC LIMIT 2`,
    [`${year}-%`],
  );
  if (charges[0]) await add({ transaction_id: charges[0].id }, [0, { status: "declined" }]);
  if (charges[1]) await add({ transaction_id: charges[1].id });
  // Nobody has edited anything yet, so there is nothing to undo.
  await db.run("DELETE FROM changes");
}
