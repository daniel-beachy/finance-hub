import { beforeEach, describe, expect, it } from "vitest";
import {
  budgetStatus,
  type CoreDeps,
  createApp,
  DEFAULT_PLAN_PROFILE,
  generateDemoData,
  getPlanProfile,
  listTransactions,
  overview,
  planInputs,
  runProjection,
  setPlanProfile,
  spendingBreakdown,
} from "../src/index.ts";
import { makeDeps } from "./helpers.ts";

const TODAY = "2026-11-10";
let deps: CoreDeps;

beforeEach(async () => {
  ({ deps } = await makeDeps(undefined));
  await generateDemoData(deps.db, { months: 6, asOf: TODAY });
  await deps.db.run("DELETE FROM settings WHERE key = 'plan_profile'");
});

describe("savings a year, partly typed", () => {
  it("keeps the pay stubs' figures for the kinds left out, and goes back when one is cleared", async () => {
    const data = (await planInputs(deps.db, TODAY)).retirement;
    const stubs = data.input.annualSavings;
    expect(stubs.traditionalCents).toBeGreaterThan(0);
    expect(stubs.taxableCents).toBeGreaterThan(0);

    await setPlanProfile(deps, { annual_savings: { hsaCents: 500_000 } });
    const typed = (await planInputs(deps.db, TODAY)).retirement;
    expect(typed.input.annualSavings).toEqual({ ...stubs, hsaCents: 500_000 });
    expect(typed.sources.annualSavings).toBe(`Entered in the profile: HSA. The rest: ${data.sources.annualSavings}`);
    // The page still knows what the data says, for the grey numbers.
    expect(typed.from_data).toEqual({ annualSavings: stubs, retirementSpendingCents: data.input.retirementSpendingCents });

    // A typed 0 is an answer. Nothing typed at all is the same as null.
    await setPlanProfile(deps, { annual_savings: { taxableCents: 0 } });
    expect((await planInputs(deps.db, TODAY)).retirement.input.annualSavings).toEqual({ ...stubs, taxableCents: 0 });
    await setPlanProfile(deps, { annual_savings: {} });
    expect((await planInputs(deps.db, TODAY)).retirement.input.annualSavings).toEqual(stubs);
    expect((await planInputs(deps.db, TODAY)).retirement.sources.annualSavings).toBe(data.sources.annualSavings);
  });

  it("counts what's left out as nothing when no stub says otherwise", async () => {
    await deps.db.run("DELETE FROM paycheck_lines");
    await deps.db.run("DELETE FROM paychecks");
    expect((await planInputs(deps.db, TODAY)).retirement.missing).toContain("annual_savings");
    await setPlanProfile(deps, { annual_savings: { hsaCents: 500_000 } });
    const r = (await planInputs(deps.db, TODAY)).retirement;
    expect(r.input.annualSavings).toEqual({ taxableCents: 0, traditionalCents: 0, rothCents: 0, hsaCents: 500_000 });
    expect(r.missing).not.toContain("annual_savings");
  });
});

describe("the profile refuses what isn't a number", () => {
  it("for returns and inflation, which JSON sends as null", async () => {
    const stocks = { realReturn: null, volatility: 0.17 } as never;
    await expect(setPlanProfile(deps, { returns: { stocks } as never })).rejects.toThrow(/returns.stocks/);
    for (const inflation of [null, "3", 3]) await expect(setPlanProfile(deps, { returns: { inflation } as never })).rejects.toThrow(/returns.inflation/);
    expect(await getPlanProfile(deps.db)).toEqual(DEFAULT_PLAN_PROFILE);
  });

  it("and reads a profile saved with one before as the default, not as 0", async () => {
    await deps.db.run("INSERT INTO settings (key, value) VALUES ('plan_profile', ?)", [
      JSON.stringify({ birth_year: 1990, returns: { ...DEFAULT_PLAN_PROFILE.returns, stocks: { realReturn: null, volatility: 0.2 }, inflation: null } }),
    ]);
    const p = await getPlanProfile(deps.db);
    expect(p.returns).toEqual({ ...DEFAULT_PLAN_PROFILE.returns, stocks: { realReturn: DEFAULT_PLAN_PROFILE.returns.stocks.realReturn, volatility: 0.2 } });
    // So the next save of something else goes through.
    await setPlanProfile(deps, { retirement_age: 61 });
  });
});

it("rent or buy needs at least one whole year", async () => {
  const house = { priceCents: 40_000_000, downPaymentCents: 8_000_000, annualRate: 0.065, propertyTaxRate: 0.012, insuranceAnnualCents: 180_000, rentMonthlyCents: 250_000 };
  for (const horizonYears of [0, -3, 2.5, 5000]) await expect(runProjection(deps.db, TODAY, "rent_vs_buy", { ...house, horizonYears })).rejects.toThrow(/horizonYears/);
  const one = (await runProjection(deps.db, TODAY, "rent_vs_buy", { ...house, horizonYears: 1 })).result as { years: unknown[] };
  expect(one.years).toHaveLength(1);
});

it("the plan says what day it is", async () => {
  const app = createApp(deps, { mode: "demo" });
  expect(((await (await app.request("/api/plan")).json()) as { today: string }).today).toBe("2026-11-10");
});

describe("a list of what a total counts", () => {
  it("adds up to the total: no pending charges, excluded ones or unfiled money in", async () => {
    const from = "2026-11-01";
    const [charge] = (await listTransactions(deps.db, { kind: "expense", from, to: TODAY, counted: true, limit: 1 })).rows;
    const add = (id: string, cents: number, extra: { pending?: number; excluded?: number; category?: string }) =>
      deps.db.run(
        `INSERT INTO transactions (id, external_id, account_id, posted_date, amount_cents, description_raw, pending, excluded, category_id, source, created_at, updated_at)
         VALUES (?, ?, ?, '2026-11-09', ?, ?, ?, ?, ?, 'file', '2026-11-09', '2026-11-09')`,
        [id, id, charge!.account_id, cents, id, extra.pending ?? 0, extra.excluded ?? 0, extra.category ?? "food.groceries"],
      );
    await add("waiting", -10_000, { pending: 1 });
    await add("left-out", -20_000, { excluded: 1 });
    await add("unfiled", 30_000, { category: "uncategorized.uncategorized" });

    const spent = (await overview(deps.db, TODAY)).month.spending_cents;
    expect((await spendingBreakdown(deps.db, from, TODAY)).spending_cents).toBe(spent);
    const all = await listTransactions(deps.db, { kind: "expense", from, to: TODAY });
    const counted = await listTransactions(deps.db, { kind: "expense", from, to: TODAY, counted: true });
    expect(counted.sum_cents).toBe(-spent);
    expect(all.sum_cents - counted.sum_cents).toBe(-10_000 - 20_000 + 30_000 + (await pendingInDemo(from)));

    // Only the categories with a budget that month.
    const budget = await budgetStatus(deps.db, "2026-11", TODAY);
    expect(budget.totals.unbudgeted_spent_cents).not.toBe(0);
    expect((await listTransactions(deps.db, { kind: "expense", from, to: TODAY, counted: true, budgetedIn: "2026-11" })).sum_cents).toBe(-budget.totals.budgeted_spent_cents);

    const app = createApp(deps, { mode: "demo" });
    const get = async (query: string) => ((await (await app.request(`/api/transactions?${query}`)).json()) as { sum_cents: number }).sum_cents;
    expect(await get(`kind=expense&from=${from}&to=${TODAY}&counted=1`)).toBe(-spent);
    expect(await get(`kind=expense&from=${from}&to=${TODAY}&counted=1&budgeted=2026-11`)).toBe(-budget.totals.budgeted_spent_cents);
  });

  /** What the demo itself has pending this month. */
  async function pendingInDemo(from: string): Promise<number> {
    const [r] = await deps.db.all<{ cents: number | null }>(
      "SELECT SUM(t.amount_cents) AS cents FROM transactions t JOIN categories c ON c.id = t.category_id WHERE t.pending = 1 AND t.id != 'waiting' AND t.removed_at IS NULL AND t.is_split_parent = 0 AND c.kind = 'expense' AND t.posted_date BETWEEN ? AND ?",
      [from, TODAY],
    );
    return r?.cents ?? 0;
  }
});
