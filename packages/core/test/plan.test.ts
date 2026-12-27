import { beforeEach, describe, expect, it } from "vitest";
import {
  type CoreDeps,
  createApp,
  createMcpServer,
  DEFAULT_OWNER_ID,
  DEFAULT_PLAN_PROFILE,
  generateDemoData,
  getPlanProfile,
  type McpServer,
  planInputs,
  runProjection,
  setPlanProfile,
  stateTaxFor,
  undo,
} from "../src/index.ts";
import { makeDeps } from "./helpers.ts";

const TODAY = "2026-06-30";
let deps: CoreDeps;
let server: McpServer;
let seq = 0;
let demoProfile: Awaited<ReturnType<typeof getPlanProfile>>;

beforeEach(async () => {
  ({ deps } = await makeDeps(undefined));
  await generateDemoData(deps.db, { months: 4, asOf: TODAY, payStubs: false });
  // Start from an empty profile; the demo's own is checked on its own below.
  demoProfile = await getPlanProfile(deps.db);
  await deps.db.run("DELETE FROM settings WHERE key = 'plan_profile'");
  server = createMcpServer({ read: deps.db, deps });
});

async function tool(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const res = (await server.handle({ jsonrpc: "2.0", id: ++seq, method: "tools/call", params: { name, arguments: args } })) as any;
  if (res.error) throw new Error(res.error.message);
  if (res.result.isError) throw new Error(res.result.content[0].text);
  return JSON.parse(res.result.content[0].text);
}

const earner = {
  label: "Me",
  regularPay: { toDateCents: 9_000_000, restOfYearCents: 9_000_000 },
  traditional401k: { toDateCents: 1_000_000, restOfYearCents: 1_000_000 },
  federalWithholdingToDateCents: 1_500_000,
};

describe("plan inputs", () => {
  it("reads balances, mix and spending from the data and says what's missing", async () => {
    const p = await planInputs(deps.db, TODAY);
    expect(p.profile).toEqual(DEFAULT_PLAN_PROFILE);
    const b = p.retirement.input.balances;
    expect(b.traditionalCents + b.rothCents + b.taxableCents + b.hsaCents).toBeGreaterThan(0);
    const weights = p.retirement.input.assetClasses.reduce((n, c) => n + c.weight, 0);
    expect(weights).toBeCloseTo(1, 6);
    expect(p.retirement.input.retirementSpendingCents).toBeGreaterThan(0);
    expect(p.retirement.sources.retirementSpendingCents).toMatch(/complete month/);
    expect(p.retirement.missing).toEqual(expect.arrayContaining(["birth_year", "annual_savings"]));
    expect(p.tax.input).toBeNull();
    expect(p.tax.missing.join(" ")).toMatch(/earners/);
    expect(Object.keys(p.states_without_wage_tax)).toContain("TX");
  });

  it("knows which states have no wage tax", () => {
    const ctx = { year: 2026, filingStatus: "mfj" as const, federalAgiCents: 1, wagesCents: 1, federalTaxableIncomeCents: 1, netCapitalGainCents: 0 };
    expect(stateTaxFor("tx").compute(ctx)).toMatchObject({ code: "TX", taxCents: 0 });
    expect(stateTaxFor("WA").compute(ctx).notes.join(" ")).toMatch(/capital gains/);
    expect(stateTaxFor("CA").compute(ctx).notes.join(" ")).toMatch(/isn't modeled/);
    expect(stateTaxFor(null).code).toBe("none");
  });

  it("saves the profile through the undo log and validates it", async () => {
    const r = await setPlanProfile(deps, { birth_year: 1990, state: "tx", returns: { inflation: 0.03 } as never });
    expect(r.profile.state).toBe("TX");
    expect(r.profile.returns.inflation).toBe(0.03);
    expect(r.profile.returns.stocks).toEqual(DEFAULT_PLAN_PROFILE.returns.stocks);
    await expect(setPlanProfile(deps, { favourite_colour: "blue" } as never)).rejects.toThrow(/favourite_colour/);
    await expect(setPlanProfile(deps, { retirement_age: 120 })).rejects.toThrow();
    await expect(setPlanProfile(deps, { birth_year: 1800 })).rejects.toThrow();
    const p = await planInputs(deps.db, TODAY);
    expect(p.retirement.input.currentAge).toBe(36);
    expect(p.retirement.missing).not.toContain("birth_year");
    await undo(deps, r.batch_id);
    expect(await getPlanProfile(deps.db)).toEqual(DEFAULT_PLAN_PROFILE);
  });
});

describe("projections on real inputs", () => {
  it("runs the tax estimate from the profile and adds RSU vests left this year", async () => {
    await expect(runProjection(deps.db, TODAY, "tax")).rejects.toThrow(/earners/);
    await setPlanProfile(deps, { state: "TX", tax: { earners: [earner] } });
    const run = await runProjection(deps.db, TODAY, "tax");
    const r = run.result as any;
    expect(r.tax.totalCents).toBeGreaterThan(0);
    expect(r.state).toMatchObject({ code: "TX", taxCents: 0 });
    expect(run.notice).toMatch(/estimate/i);
    expect((run.inputs as any).state).toBe("TX");
    // Withholding still to come wasn't entered: paced at 15,000 / 90,000 of the 90,000 still to be paid.
    expect((run.inputs as any).earners[0].restOfYearRegularWithholdingCents).toBe(1_500_000);
    expect(run.sources.restOfYearRegularWithholdingCents).toMatch(/same share/);
    const bonus = (await runProjection(deps.db, TODAY, "tax_whatif", { whatif: { type: "bonus", amountCents: 1_000_000 } })).result as any;
    expect(bonus.change.agiCents).toBe(1_000_000);
    expect(bonus.change.federalTaxCents).toBeGreaterThan(0);
    await expect(runProjection(deps.db, TODAY, "tax_whatif", { whatif: { type: "lottery" } })).rejects.toThrow(/sell_lot/);
  });

  it("runs retirement with overrides, deterministically for a seed", async () => {
    await setPlanProfile(deps, { birth_year: 1990, annual_savings: { taxableCents: 0, traditionalCents: 2_300_000, rothCents: 700_000, hsaCents: 400_000 } });
    const a = await runProjection(deps.db, TODAY, "retirement", { retirementAge: 55 }, { runs: 200, seed: 7 });
    const b = await runProjection(deps.db, TODAY, "retirement", { retirementAge: 55 }, { runs: 200, seed: 7 });
    expect((a.inputs as any).retirementAge).toBe(55);
    expect((a.result as any).monteCarlo.successProbability).toBe((b.result as any).monteCarlo.successProbability);
    expect((a.result as any).deterministic.rows.length).toBeGreaterThan(10);
    expect(a.missing).toEqual([]);
    // Nested objects merge: one savings field changes, the rest stay.
    const c = await runProjection(deps.db, TODAY, "retirement", { annualSavings: { rothCents: 0 } }, { runs: 50 });
    expect((c.inputs as any).annualSavings).toMatchObject({ rothCents: 0, traditionalCents: 2_300_000 });
  });

  it("takes house inputs in overrides and names what's missing", async () => {
    const house = { priceCents: 40_000_000, downPaymentCents: 8_000_000, annualRate: 0.065, propertyTaxRate: 0.012, insuranceAnnualCents: 180_000 };
    const cost = (await runProjection(deps.db, TODAY, "house_cost", house)).result as any;
    expect(cost.loanCents).toBe(32_000_000);
    await expect(runProjection(deps.db, TODAY, "house_cost", { priceCents: 1 })).rejects.toThrow(/downPaymentCents/);
    await setPlanProfile(deps, { tax: { earners: [earner] } });
    const afford = await runProjection(deps.db, TODAY, "house_affordability", { downPaymentCents: 8_000_000, annualRate: 0.065, propertyTaxRate: 0.012, insuranceAnnualCents: 180_000 });
    expect((afford.inputs as any).grossMonthlyIncomeCents).toBe(1_500_000);
    expect((afford.result as any).maxPriceCents).toBeGreaterThan(0);
  });
});

describe("Social Security in the retirement projection", () => {
  const record = async (birthYear: number, years: number[], extra: Record<string, unknown> = {}) => {
    await deps.db.run("DELETE FROM ss_earnings");
    for (const y of years) await deps.db.run("INSERT INTO ss_earnings (person, year, ss_cents) VALUES (?, ?, 6000000)", [DEFAULT_OWNER_ID, y]);
    await setPlanProfile(deps, {
      birth_year: birthYear, filing_status: "single", retirement_age: 65, annual_savings: { taxableCents: 0, traditionalCents: 2_000_000, rothCents: 0, hsaCents: 0 }, retirement_spending_cents: 4_000_000, ...extra,
    });
  };
  const span = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
  const benefit = (run: Awaited<ReturnType<typeof runProjection>>) => (run.inputs as any).socialSecurity;

  it("counts working years only until the retirement age being tried", async () => {
    await record(1990, span(2013, 2025));
    const at65 = benefit(await runProjection(deps.db, TODAY, "retirement", {}, { runs: 20 }));
    const at45run = await runProjection(deps.db, TODAY, "retirement", { retirementAge: 45 }, { runs: 20 });
    // The same as a profile that says 45, and well under working to 65.
    await setPlanProfile(deps, { retirement_age: 45 });
    const profile45 = benefit(await runProjection(deps.db, TODAY, "retirement", {}, { runs: 20 }));
    expect(benefit(at45run)).toEqual(profile45);
    expect(benefit(at45run).annualBenefitCents).toBeLessThan(at65.annualBenefitCents * 0.8);
    expect(at45run.sources.socialSecurity).toMatch(/until age 45/);
    // A benefit given with the run, or entered in the profile, stays as given.
    const given = await runProjection(deps.db, TODAY, "retirement", { retirementAge: 50, socialSecurity: { annualBenefitCents: 2_000_000 } }, { runs: 20 });
    expect(benefit(given)).toMatchObject({ annualBenefitCents: 2_000_000, startAge: 67 });
    await setPlanProfile(deps, { social_security: { annual_benefit_cents: 1_800_000, start_age: 66 } });
    expect(benefit(await runProjection(deps.db, TODAY, "retirement", { retirementAge: 50 }, { runs: 20 }))).toEqual({ annualBenefitCents: 1_800_000, startAge: 66 });
  });

  it("finds the same earliest age whatever the profile's retirement age, and it agrees with a run at that age", async () => {
    await record(1970, span(2000, 2025), { retirement_spending_cents: 3_600_000 });
    const search = async () => (await runProjection(deps.db, TODAY, "retirement_earliest", {}, { runs: 100 })).result as any;
    const from65 = await search();
    await setPlanProfile(deps, { retirement_age: 58 });
    const from58 = await search();
    expect(from65.tried).toEqual(from58.tried);
    expect(from65.age).not.toBeNull();
    const direct = (await runProjection(deps.db, TODAY, "retirement", { retirementAge: from65.age }, { runs: 100 })).result as any;
    expect(direct.monteCarlo.successProbability).toBe(from65.tried.at(-1).successProbability);
  });

  it("cuts a benefit already being paid when the trust fund runs short", async () => {
    // Turns 67 in 2030 and 71 in 2034.
    await record(1963, span(1990, 2025), { retirement_age: 67 });
    const run = await runProjection(deps.db, TODAY, "retirement", {}, { runs: 20 });
    const paid = new Map((run.result as any).deterministic.rows.map((r: any) => [r.age, r.socialSecurityCents]));
    const full = paid.get(67) as number;
    expect(full).toBeGreaterThan(0);
    expect(paid.get(70)).toBe(full);
    expect(paid.get(71)).toBe(Math.round(full * 0.83));
    expect(paid.get(94)).toBe(Math.round(full * 0.83));
    expect(run.sources.socialSecurity).toMatch(/83% from 2034/);
    // Claiming in 2034 or later is cut from the start, as before; with the switch off nothing is.
    const later = benefit(await runProjection(deps.db, TODAY, "retirement", { retirementAge: 68, socialSecurity: { annualBenefitCents: 2_400_000 } }, { runs: 20 }));
    expect(later.cut).toBeUndefined();
    await setPlanProfile(deps, { social_security_trust_fund_cut: false });
    const uncut = (await runProjection(deps.db, TODAY, "retirement", {}, { runs: 20 })).result as any;
    expect(uncut.deterministic.rows.find((r: any) => r.age === 94).socialSecurityCents).toBe(full);
  });
});

describe("the demo's profile", () => {
  it("is complete, so every card has numbers", async () => {
    // The demo as shipped, pay stubs included.
    ({ deps } = await makeDeps(undefined));
    await generateDemoData(deps.db, { months: 4, asOf: TODAY });
    await setPlanProfile(deps, demoProfile);
    const p = await planInputs(deps.db, TODAY);
    expect(p.retirement.missing).toEqual([]);
    expect(p.tax.missing).toEqual([]);
    const tax = (await runProjection(deps.db, TODAY, "tax")).result as any;
    expect(tax.tax.totalCents).toBeGreaterThan(1_000_000);
    expect(tax.rsu).not.toBeNull();
    expect(tax.state.notes.join(" ")).toMatch(/isn't modeled/);
    const ret = (await runProjection(deps.db, TODAY, "retirement", {}, { runs: 200 })).result as any;
    expect(ret.monteCarlo.successProbability).toBeGreaterThan(0.3);
  });
});

describe("plan tools and routes", () => {
  it("lets Claude read inputs, set the profile, run and save scenarios, all undoable", async () => {
    const inputs = await tool("plan_inputs");
    expect(inputs.retirement.missing).toContain("birth_year");
    const set = await tool("set_plan_profile", { birth_year: 1988, retirement_age: 58 });
    expect(set.profile.birth_year).toBe(1988);
    expect(set.batch_id).toBeTruthy();
    const run = await tool("run_projection", { kind: "retirement", overrides: { retirementAge: 60 } });
    expect(run.result.monteCarlo.runs).toBe(1000);
    const saved = await tool("save_scenario", { name: "Retire at 60", kind: "retirement", overrides: { retirementAge: 60 } });
    let list = await tool("list_scenarios");
    expect(list.scenarios).toHaveLength(1);
    expect(list.scenarios[0]).toMatchObject({ id: saved.id, kind: "retirement", name: "Retire at 60" });
    expect(list.scenarios[0].result).toBeUndefined();
    expect((await tool("list_scenarios", { include_results: true })).scenarios[0].result.monteCarlo).toBeTruthy();
    await tool("save_scenario", { id: saved.id, name: "Retire at 62", kind: "retirement", overrides: { retirementAge: 62 } });
    list = await tool("list_scenarios");
    expect(list.scenarios).toHaveLength(1);
    expect(list.scenarios[0].params.overrides.retirementAge).toBe(62);
    const del = await tool("delete_scenario", { id: saved.id });
    expect((await tool("list_scenarios")).scenarios).toHaveLength(0);
    await tool("undo", { id: del.batch_id });
    expect((await tool("list_scenarios")).scenarios).toHaveLength(1);
    await expect(tool("run_projection", { kind: "astrology" })).rejects.toThrow();
  });

  it("serves the Plan page's routes", async () => {
    const app = createApp(deps);
    const json = async (path: string, method = "GET", body?: unknown) => {
      const res = await app.request(path, { method, body: body ? JSON.stringify(body) : undefined, headers: body ? { "content-type": "application/json" } : {} });
      return { status: res.status, body: (await res.json()) as any };
    };
    const plan = await json("/api/plan");
    expect(plan.status).toBe(200);
    expect(plan.body.kinds).toContain("rent_vs_buy");
    expect((await json("/api/plan/profile", "PATCH", { birth_year: 1985 })).body.profile.birth_year).toBe(1985);
    expect((await json("/api/plan/profile", "PATCH", { nonsense: 1 })).status).toBe(400);
    const run = await json("/api/plan/run", "POST", { kind: "refinance", overrides: { balanceCents: 25_000_000, currentRate: 0.07, remainingMonths: 360, newRate: 0.06, closingCostsCents: 500_000 } });
    expect(run.body.result.breakEvenMonths).toBeGreaterThan(0);
    expect((await json("/api/plan/run", "POST", { kind: "nope" })).status).toBe(400);
    const saved = await json("/api/scenarios", "POST", { name: "Refi", kind: "refinance", overrides: run.body.inputs });
    expect(saved.body.id).toBeTruthy();
    expect((await json("/api/scenarios")).body.scenarios[0].kind).toBe("house");
    expect((await json(`/api/scenarios/${saved.body.id}`, "DELETE")).status).toBe(200);
    expect((await json("/api/scenarios/missing", "DELETE")).status).toBe(404);
  });
});
