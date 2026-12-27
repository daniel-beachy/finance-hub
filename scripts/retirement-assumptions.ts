/**
 * How much each retirement assumption matters.
 *
 * Runs the 12 made-up households of retirement-check.py through a simulator
 * that can switch one assumption at a time, and prints the change in the
 * chance the money lasts and in the earliest age at 90%. The results and
 * their sources are in docs/reviews/retirement-math.md (R2).
 *
 *     node scripts/retirement-assumptions.ts            # about 40 seconds on four cores; the review used --lives 6000
 *     node scripts/retirement-assumptions.ts --lives 2000
 *
 * With nothing switched it must match the hub: to the dollar at a constant
 * return, and within 2 points in the simulation. It stops with an error if not.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import {
  type Balances, createRng, portfolioOf, projectRetirement, type RetirementInput, retirementYearTaxCents, simulateRetirement, taxParams,
} from "../packages/core/src/index.ts";

type Household = RetirementInput & { name: string };
type Life = { at: (life: number, year: number, retireYear: number) => number };

const HERE = dirname(fileURLToPath(import.meta.url));
const HISTORY = (JSON.parse(readFileSync(join(HERE, "us-real-returns.json"), "utf8")) as { years: number[][] }).years;
const KEYS = ["taxableCents", "traditionalCents", "rothCents", "hsaCents"] as const;
type Key = (typeof KEYS)[number];
const DOLLARS = 100;

// ---------------------------------------------------------------------------
// Yearly returns. Every kind of life is made ahead, so each switch is compared
// on the same draws.

const normal = (rng: { next(): number }) => Math.sqrt(-2 * Math.log(1 - rng.next())) * Math.cos(2 * Math.PI * rng.next());
const logParams = (mean: number, vol: number) => {
  const s2 = Math.log(1 + (vol / (1 + mean)) ** 2);
  return { mu: Math.log(1 + mean) - s2 / 2, sigma: Math.sqrt(s2) };
};
const mean = (x: number[]) => x.reduce((a, b) => a + b, 0) / x.length;
const sd = (x: number[]) => Math.sqrt(mean(x.map((v) => (v - mean(x)) ** 2)));

/** What the hub does: one lognormal draw a year for the whole portfolio. */
function lognormalLives(h: Household, lives: number, years: number, shocks: Float64Array): Float64Array {
  const p = portfolioOf(h);
  const { mu, sigma } = logParams(p.meanRealReturn, p.volatility);
  return Float64Array.from({ length: lives * years }, (_, i) => Math.exp(mu + sigma * (shocks[i] as number)) - 1);
}

function shocksFor(kind: "normal" | "fat", lives: number, years: number, seed: number): Float64Array {
  const rng = createRng(seed);
  const out = new Float64Array(lives * years);
  for (let i = 0; i < out.length; i++) {
    const z = normal(rng);
    if (kind === "normal") out[i] = z;
    else {
      // Student's t with 4 degrees of freedom, scaled back to a standard deviation of 1.
      let chi = 0;
      for (let k = 0; k < 4; k++) chi += normal(rng) ** 2;
      out[i] = Math.max(-6, Math.min(6, (z / Math.sqrt(chi / 4)) / Math.SQRT2));
    }
  }
  return out;
}

/**
 * The portfolio's return in each year of market history. `as` says whether to
 * stretch it to the household's own average and swings, so only the shape and
 * the order of the years differ from the hub's draws.
 */
function historyFor(h: Household, as: "hub" | "history"): number[] {
  const column: Record<string, number> = { Stocks: 1, Bonds: 2, Cash: 3 };
  const raw = HISTORY.map((y) => h.assetClasses.reduce((s, a) => s + a.weight * (y[column[a.name] as number] as number), 0));
  if (as === "history") return raw;
  const p = portfolioOf(h);
  const { mu, sigma } = logParams(p.meanRealReturn, p.volatility);
  const logs = raw.map((r) => Math.log(1 + r));
  const m = mean(logs);
  const s = sd(logs);
  return logs.map((x) => Math.exp(mu + (sigma * (x - m)) / s) - 1);
}

/** Lives stitched from blocks of real years in their real order (wrapping at the end). Block 1 shuffles the years. */
function blockLives(series: number[], block: number, lives: number, years: number, seed: number): Float64Array {
  const rng = createRng(seed);
  const out = new Float64Array(lives * years);
  for (let n = 0; n < lives; n++) {
    let at = 0;
    for (let y = 0; y < years; y++) {
      if (y % block === 0) at = Math.floor(rng.next() * series.length);
      out[n * years + y] = series[(at + (y % block)) % series.length] as number;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// One life, with switches.

interface Switches {
  /** Change the household before anything else. */
  household?: (h: Household) => Household;
  /** Where returns come from. */
  returns?: "fat" | "shuffled" | "blocks" | "history";
  /** The first ten years of retirement are the real ones from this year on, at the household's own mix. */
  retireInto?: number;
  /** The portfolio's mix from retirement on. */
  retiredStocks?: number;
  /** Taken off the taxable account's return each year, for tax on dividends and interest. */
  taxDrag?: number;
  /** Required withdrawals from this age. */
  rmdFrom?: number;
  /** Yearly change in spending after retirement. */
  spendingGrowth?: number;
  /** Extra yearly spending by age, in dollars per person. */
  extra?: (age: number) => number;
  order?: Key[];
  /** Tax the share of Social Security the IRS worksheet gives, not 85% always. */
  worksheet?: boolean;
  noEarlyTax?: boolean;
  /** Couples only: from this age one person is left. */
  aloneFrom?: number;
  /** Keep benefits that start before retirement, saving them. */
  benefitWhileWorking?: boolean;
  /** Multiply the benefit. */
  benefit?: (h: Household) => number;
}

/** IRS Pub. 590-B, Table III (Uniform Lifetime), from age 73. */
const RMD = [26.5, 25.5, 24.6, 23.7, 22.9, 22.0, 21.1, 20.2, 19.4, 18.5, 17.7, 16.8, 16.0, 15.2, 14.4, 13.7, 12.9, 12.2, 11.5, 10.8, 10.1, 9.5, 8.9, 8.4, 7.8, 7.3, 6.8, 6.4];

/** IRS Pub. 915, worksheet 1. The two thresholds are fixed in law, so in today's dollars they shrink. */
function taxableBenefit(status: string, benefit: number, other: number, deflator: number): number {
  const base = ((status === "mfj" ? 32_000 : 25_000) * 100) / deflator;
  const second = ((status === "mfj" ? 12_000 : 9_000) * 100) / deflator;
  const over = Math.max(0, benefit / 2 + other - base);
  const lower = Math.min(benefit / 2, Math.min(over, second) / 2);
  return Math.min(0.85 * benefit, lower + 0.85 * Math.max(0, over - second));
}

const params = taxParams(2026);

/** True when every year's spending was met. Returns the end balance too. `within` is how closely tax and withdrawal must agree, in cents. */
function live(h: Household, sw: Switches, r: (year: number) => number, within = 100): { ok: boolean; end: number } {
  const b: Balances = { ...h.balances };
  let basis = Math.min(h.taxableBasisCents ?? b.taxableCents, b.taxableCents);
  const order = sw.order ?? KEYS;
  const ss = h.socialSecurity;
  const factor = sw.benefit?.(h) ?? 1;
  const people = h.filingStatus === "mfj" ? 2 : 1;
  let tax = 0;
  let ok = true;
  for (let age = h.currentAge; age < h.endAge; age++) {
    const i = age - h.currentAge;
    const retired = age >= h.retirementAge;
    const alone = people === 2 && sw.aloneFrom !== undefined && age >= sw.aloneFrom;
    const benefit = ss && age >= ss.startAge ? ss.annualBenefitCents * factor * (alone ? 2 / 3 : 1) : 0;
    if (retired) {
      const status = alone ? "single" : h.filingStatus;
      let spend = h.retirementSpendingCents * (1 + (sw.spendingGrowth ?? 0)) ** (age - h.retirementAge) * (alone ? 0.8 : 1);
      if (sw.extra) spend += sw.extra(age) * DOLLARS * (alone ? 1 : people);
      const gainShare = b.taxableCents > 0 ? Math.max(0, 1 - basis / b.taxableCents) : 0;
      const least = sw.rmdFrom !== undefined && age >= sw.rmdFrom ? b.traditionalCents / (RMD[Math.min(age - 73, RMD.length - 1)] as number) : 0;
      const w = { taxableCents: 0, traditionalCents: 0, rothCents: 0, hsaCents: 0 };
      let short = 0;
      // The withdrawal has to cover the tax it causes. Straight-line steps between
      // the last two tries get there in about three, instead of ten by repeating.
      let lastTax = 0;
      let lastNext = 0;
      for (let pass = 0; pass < 60; pass++) {
        w.taxableCents = w.traditionalCents = w.rothCents = w.hsaCents = 0;
        let need = Math.max(0, spend + tax - benefit - least);
        w.traditionalCents = least;
        for (const k of order) {
          const x = Math.min(b[k] - w[k], need);
          w[k] += x;
          need -= x;
        }
        short = need;
        const gain = w.taxableCents * gainShare;
        const counted = sw.worksheet ? taxableBenefit(status, benefit, w.traditionalCents + gain, (1 + h.inflation) ** i) / 0.85 : benefit;
        const next = retirementYearTaxCents(params, status, {
          age: sw.noEarlyTax ? Math.max(age, 60) : age, traditionalCents: w.traditionalCents, realizedGainCents: gain, socialSecurityCents: counted,
        });
        if (Math.abs(next - tax) < within) {
          tax = next;
          break;
        }
        const slope = pass > 0 && pass < 8 && tax !== lastTax ? (next - lastNext) / (tax - lastTax) : 0;
        lastTax = tax;
        lastNext = next;
        tax = slope > 0 && slope < 0.9 ? tax + (next - tax) / (1 - slope) : next;
      }
      if (b.taxableCents > 0) basis *= 1 - w.taxableCents / b.taxableCents;
      for (const k of KEYS) b[k] -= w[k];
      const spare = benefit + least - tax - spend;
      if (spare > 0) {
        b.taxableCents += spare;
        basis += spare;
      }
      if (short >= 100) ok = false;
    }
    const ret = r(i);
    for (const k of KEYS) b[k] *= 1 + ret - (k === "taxableCents" ? (sw.taxDrag ?? 0) : 0);
    basis /= 1 + h.inflation;
    if (!retired) {
      const g = (1 + (h.savingsGrowth ?? 0)) ** i;
      for (const k of KEYS) b[k] += h.annualSavings[k] * g;
      basis += h.annualSavings.taxableCents * g;
      if (sw.benefitWhileWorking && benefit > 0) {
        b.taxableCents += benefit * 0.8;
        basis += benefit * 0.8;
      }
    } else if (!ok) return { ok, end: 0 };
  }
  return { ok, end: b.taxableCents + b.traditionalCents + b.rothCents + b.hsaCents };
}

// ---------------------------------------------------------------------------
// The switches. Sources are in the review.

const returnsBy = (stocks: number, bonds: number, cash = 0) => (h: Household): Household => ({
  ...h,
  assetClasses: h.assetClasses.map((a) => ({ ...a, realReturn: a.realReturn + (a.name === "Stocks" ? stocks : a.name === "Bonds" ? bonds : cash) })),
});
const swingsBy = (stocks: number, bonds: number) => (h: Household): Household => ({
  ...h,
  assetClasses: h.assetClasses.map((a) => ({ ...a, volatility: a.name === "Stocks" ? stocks : a.name === "Bonds" ? bonds : a.volatility })),
});
/** KFF, 2026 benchmark silver plan without subsidies: $625 a month at 40, $15,914 a year at 60; straight line between. */
const insurance = (age: number) => (age >= 65 ? 0 : age <= 40 ? 7_500 : Math.min(15_914, 7_500 + ((age - 40) / 20) * 8_414));
const PART_B = 209.4 * 12;

export const CASES: { id: string; label: string; sw: Switches }[] = [
  { id: "returns-down", label: "Stocks and bonds 1 point lower", sw: { household: returnsBy(-0.01, -0.01) } },
  { id: "returns-up", label: "Stocks and bonds 1 point higher", sw: { household: returnsBy(0.01, 0.01) } },
  { id: "stocks-history", label: "Stocks at their 1928 to 2025 average (8.6%, swings of 19%)", sw: { household: (h) => swingsBy(0.193, 0.06)(returnsBy(0.036, 0)(h)) } },
  { id: "bonds-now", label: "Bonds at today's real yield (2.9%)", sw: { household: returnsBy(0, 0.014) } },
  { id: "bond-swings", label: "Bond swings of 9% (10-year Treasury, since 1928)", sw: { household: (h) => ({ ...h, assetClasses: h.assetClasses.map((a) => (a.name === "Bonds" ? { ...a, volatility: 0.0886 } : a)) }) } },
  { id: "stock-swings", label: "Stock swings of 19%, same average", sw: { household: swingsBy(0.193, 0.06) } },
  { id: "correlation", label: "Stocks and bonds move together a little (0.3)", sw: { household: (h) => ({ ...h, correlation: 0.3 }) } },
  { id: "inflation-low", label: "Inflation 2.0%", sw: { household: (h) => ({ ...h, inflation: 0.02 }) } },
  { id: "inflation-high", label: "Inflation 3.5%", sw: { household: (h) => ({ ...h, inflation: 0.035 }) } },
  { id: "end-90", label: "Plan to 90", sw: { household: (h) => ({ ...h, endAge: h.endAge - 5 }) } },
  { id: "end-100", label: "Plan to 100", sw: { household: (h) => ({ ...h, endAge: h.endAge + 5 }) } },
  { id: "fat", label: "Fatter tails (Student's t, 4 degrees), same average and swings", sw: { returns: "fat" } },
  { id: "shuffled", label: "Real years, shuffled, same average and swings", sw: { returns: "shuffled" } },
  { id: "blocks", label: "Real 10-year runs, same average and swings", sw: { returns: "blocks" } },
  { id: "history", label: "Real 10-year runs as they were", sw: { returns: "history" } },
  { id: "into-1929", label: "First ten years of retirement as in 1929 to 1938", sw: { retireInto: 1929 } },
  { id: "into-1966", label: "First ten years of retirement as in 1966 to 1975", sw: { retireInto: 1966 } },
  { id: "into-2000", label: "First ten years of retirement as in 2000 to 2009", sw: { retireInto: 2000 } },
  { id: "glide", label: "Half stocks, half bonds from retirement", sw: { retiredStocks: 0.5 } },
  { id: "tax-drag", label: "Tax on dividends and interest while held (0.4% a year of the taxable account)", sw: { taxDrag: 0.004 } },
  { id: "rmd", label: "Required withdrawals from 73", sw: { rmdFrom: 73 } },
  { id: "spend-1", label: "Spending falls 1% a year in retirement", sw: { spendingGrowth: -0.01 } },
  { id: "spend-2", label: "Spending falls 2% a year in retirement", sw: { spendingGrowth: -0.02 } },
  { id: "medicare", label: "Medicare Part B premium on top of spending, from 65", sw: { extra: (a) => (a >= 65 ? PART_B : 0) } },
  { id: "insurance", label: "Full-price health insurance on top of spending, until 65", sw: { extra: insurance } },
  { id: "trad-first", label: "Pre-tax money first, then taxable", sw: { order: ["traditionalCents", "taxableCents", "rothCents", "hsaCents"] } },
  { id: "worksheet", label: "Social Security taxed by the IRS worksheet", sw: { worksheet: true } },
  { id: "no-early-tax", label: "No 10% early-withdrawal tax", sw: { noEarlyTax: true } },
  { id: "savings-growth", label: "Savings grow 1% a year more", sw: { household: (h) => ({ ...h, savingsGrowth: (h.savingsGrowth ?? 0) + 0.01 }) } },
  { id: "ss-83", label: "Benefits cut to 83%", sw: { benefit: () => 0.83 } },
  { id: "ss-78", label: "Benefits cut to 78%", sw: { benefit: () => 0.78 } },
  { id: "ss-none", label: "No Social Security at all", sw: { benefit: () => 0 } },
  { id: "ss-wages", label: "Benefits grow with wages (1.2% a year over prices) until 60", sw: { benefit: (h) => 1.012 ** Math.max(0, 60 - h.currentAge) } },
  { id: "ss-working", label: "Benefits that start before retirement are saved, not dropped", sw: { benefitWhileWorking: true } },
  {
    id: "together",
    label: "Together: bonds at 2.9%, spending falling 1% a year, benefits growing with wages, both health costs, tax on dividends",
    sw: {
      household: returnsBy(0, 0.014), spendingGrowth: -0.01, benefit: (h) => 1.012 ** Math.max(0, 60 - h.currentAge),
      extra: (a) => (a >= 65 ? PART_B : insurance(a)), taxDrag: 0.004,
    },
  },
  { id: "alone", label: "Couples: one person left from 85 (two thirds of the benefit, 80% of spending)", sw: { aloneFrom: 85 } },
];

// ---------------------------------------------------------------------------

const YEARS = 75;
const LAST_AGE = 85;

function livesFor(h: Household, sw: Switches, lives: number): Life {
  const seed = 11;
  const table =
    sw.returns === "shuffled" ? blockLives(historyFor(h, "hub"), 1, lives, YEARS, seed)
    : sw.returns === "blocks" ? blockLives(historyFor(h, "hub"), 10, lives, YEARS, seed)
    : sw.returns === "history" ? blockLives(historyFor(h, "history"), 10, lives, YEARS, seed)
    : lognormalLives(h, lives, YEARS, shocksFor(sw.returns === "fat" ? "fat" : "normal", lives, YEARS, seed));
  const stocks = h.assetClasses.find((a) => a.name === "Stocks");
  // Never more stock than the household already holds.
  const share = Math.min(sw.retiredStocks ?? 1, stocks?.weight ?? 0);
  const later = sw.retiredStocks === undefined ? null : lognormalLives(
    { ...h, assetClasses: [{ name: "Stocks", weight: share, realReturn: 0.05, volatility: 0.17 }, { name: "Bonds", weight: 1 - share, realReturn: 0.015, volatility: 0.06 }] },
    lives, YEARS, shocksFor("normal", lives, YEARS, seed),
  );
  const first = sw.retireInto === undefined ? -1 : HISTORY.findIndex((y) => y[0] === sw.retireInto);
  const decade = first < 0 ? null : historyFor(h, "history").slice(first, first + 10);
  return {
    at: (n, y, retireYear) => {
      if (decade && y >= retireYear && y < retireYear + 10) return decade[y - retireYear] as number;
      return (later && y >= retireYear ? later : table)[n * YEARS + y] as number;
    },
  };
}

function chance(h: Household, sw: Switches, life: Life, lives: number): number {
  const retireYear = h.retirementAge - h.currentAge;
  let n = 0;
  for (let i = 0; i < lives; i++) if (live(h, sw, (y) => life.at(i, y, retireYear)).ok) n++;
  return n / lives;
}

/** The age, with a fraction, at which the chance crosses 90%. Null outside the ages tried. */
function ageAt90(h: Household, sw: Switches, life: Life, lives: number, near: number): number | null {
  const seen = new Map<number, number>();
  const p = (age: number) => {
    if (!seen.has(age)) seen.set(age, chance({ ...h, retirementAge: age }, sw, life, lives));
    return seen.get(age) as number;
  };
  const top = Math.min(LAST_AGE, h.endAge - 1);
  let age = Math.min(top, Math.max(h.currentAge, near));
  while (age < top && p(age) < 0.9) age++;
  if (p(age) < 0.9) return null;
  while (age > h.currentAge && p(age - 1) >= 0.9) age--;
  if (age === h.currentAge) return null;
  return age - 1 + (0.9 - p(age - 1)) / (p(age) - p(age - 1));
}

interface Row { household: string; id: string; chance: number; age: number | null }

function work(h: Household, lives: number): { rows: Row[]; gap: number; hub: number } {
  const fewer = Math.min(lives, Math.max(500, Math.round(lives * 0.4)));
  // Check the simulator against the hub before trusting any difference.
  const m = portfolioOf(h).meanRealReturn;
  const theirs = projectRetirement(h);
  const ours = live(h, {}, () => m, 0.5);
  const gap = theirs.depletedAtAge === null ? Math.abs(ours.end - theirs.endBalanceCents) / 100 : ours.ok ? Number.POSITIVE_INFINITY : 0;
  const hub = simulateRetirement(h, { runs: lives, seed: 7 }).successProbability;
  const run = (id: string, sw: Switches, near: number): Row => {
    const changed = sw.household ? sw.household(h) : h;
    const life = livesFor(changed, sw, lives);
    return { household: h.name, id, chance: chance(changed, sw, life, lives), age: ageAt90(changed, sw, life, fewer, near) };
  };
  const base = run("base", {}, h.retirementAge);
  const near = Math.round(base.age ?? h.retirementAge);
  return { rows: [base, ...CASES.map((c) => run(c.id, c.sw, near))], gap, hub };
}

const median = (x: number[]) => {
  const s = [...x].sort((a, b) => a - b);
  const k = s.length >> 1;
  return s.length % 2 ? (s[k] as number) : ((s[k - 1] as number) + (s[k] as number)) / 2;
};

async function main(): Promise<void> {
  const flag = process.argv.indexOf("--lives");
  const lives = flag > 0 ? Number(process.argv[flag + 1]) : 1500;
  const households = JSON.parse(execFileSync("python3", [join(HERE, "retirement-check.py"), "--households"], { encoding: "utf8" })) as Household[];
  const queue = [...households];
  const results: ReturnType<typeof work>[] = [];
  await Promise.all(Array.from({ length: Math.min(availableParallelism(), queue.length) }, async () => {
    for (let h = queue.shift(); h; h = queue.shift()) {
      results.push(await new Promise((resolve, reject) => {
        const w = new Worker(fileURLToPath(import.meta.url), { workerData: { h, lives } });
        w.once("message", resolve);
        w.once("error", reject);
      }));
    }
  }));
  if (process.argv.includes("--json")) return console.log(JSON.stringify(results));

  const bad = results.filter((r) => r.gap > 1 || Math.abs((r.rows[0] as Row).chance - r.hub) > 0.02);
  console.log("| Household | Chance: this script / hub | Age at 90% | Gap at a constant return |\n|---|---|---|---|");
  for (const h of households) {
    const r = results.find((x) => x.rows[0]?.household === h.name) as ReturnType<typeof work>;
    const b = r.rows[0] as Row;
    console.log(`| ${h.name} | ${(b.chance * 100).toFixed(1)}% / ${(r.hub * 100).toFixed(1)}% | ${b.age?.toFixed(1) ?? "outside the ages tried"} | $${r.gap.toFixed(2)} |`);
  }
  const sign = (n: number, d = 1) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n).toFixed(d)}`;
  const span = (x: number[]) => (x.length ? `${sign(median(x))} (${sign(Math.min(...x))} to ${sign(Math.max(...x))})` : "none");
  console.log("\n| Switch | Points of chance: middle household (lowest to highest) | Years of retirement age | Households counted |\n|---|---|---|---|");
  for (const c of CASES) {
    const chances: number[] = [];
    const ages: number[] = [];
    for (const r of results) {
      const b = r.rows[0] as Row;
      const x = r.rows.find((y) => y.id === c.id) as Row;
      if (c.id === "alone" && !households.find((h) => h.name === b.household && h.filingStatus === "mfj")) continue;
      // A chance near 0% or 100% can't move, so those two households say nothing here.
      if (b.chance > 0.02 && b.chance < 0.98) chances.push((x.chance - b.chance) * 100);
      if (b.age !== null && x.age !== null) ages.push(x.age - b.age);
    }
    console.log(`| ${c.label} | ${span(chances)} | ${span(ages)} | ${chances.length} / ${ages.length} |`);
  }
  if (bad.length) {
    console.log(`\nDoesn't match the hub: ${bad.map((r) => r.rows[0]?.household).join("; ")}`);
    process.exitCode = 1;
  }
}

if (isMainThread) await main();
else parentPort?.postMessage(work((workerData as { h: Household; lives: number }).h, (workerData as { h: Household; lives: number }).lives));
