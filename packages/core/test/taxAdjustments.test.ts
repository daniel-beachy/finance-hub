import { beforeEach, describe, expect, it } from "vitest";
import {
  type Adjustment,
  type CoreDeps,
  computeFederalTax,
  createIdFactory,
  type FederalTaxInput,
  type Finding,
  listFindings,
  refreshFindings,
  runProjection,
  saveGift,
  setPlanProfile,
  type SqlDriver,
  studentLoanInterest,
  taxDefaults,
  taxParams,
  undo,
} from "../src/index.ts";
import { makeDeps } from "./helpers.ts";

/** Made-up households; the deductions follow IRS Publication 970, Worksheet 4-1. */

const $ = (n: number) => Math.round(n * 100);
const all = (n: number) => ({ toDateCents: $(n), restOfYearCents: 0 });
const paid = (dollars: number, more: Partial<Adjustment> = {}): Adjustment => ({ kind: "student_loan_interest", paidCents: $(dollars), qualified: true, ...more });
const household = (pay: number, filingStatus: FederalTaxInput["filingStatus"] = "mfj", more: Partial<FederalTaxInput> = {}): FederalTaxInput => ({
  year: 2026,
  filingStatus,
  earners: [{ label: "A", regularPay: all(pay), federalWithholdingToDateCents: 0 }],
  ...more,
});

describe("student loan interest", () => {
  it("matches the two examples in Publication 970 for 2025", () => {
    // Chapter 4, "Phaseout": a joint return with MAGI of $185,000, $170,000 to $200,000 in 2025.
    const rule = { max: 2500, phaseOutFrom: { mfj: 170_000, single: 85_000, hoh: 85_000, mfs: 0 }, phaseOutTo: { mfj: 200_000, single: 100_000, hoh: 100_000, mfs: 0 } };
    expect(studentLoanInterest(rule, "mfj", paid(800), $(185_000)).allowedCents).toBe($(400));
    expect(studentLoanInterest(rule, "mfj", paid(2_750), $(185_000)).allowedCents).toBe($(1_250));
    expect(studentLoanInterest(rule, "mfj", paid(2_750), $(185_000), true).allowedCents).toBe($(1_250));
  });

  it("shrinks between 2026's incomes, line by line as in Worksheet 4-1", () => {
    const rule = taxParams(2026).studentLoanInterest;
    const at = (status: FederalTaxInput["filingStatus"], magi: number, interest = 3_000, form = false) => studentLoanInterest(rule, status, paid(interest), $(magi), form).allowedCents;
    // Joint: whole up to $175,000, none from $205,000.
    expect([at("mfj", 175_000), at("mfj", 190_000), at("mfj", 205_000), at("mfj", 300_000)]).toEqual([$(2_500), $(1_250), 0, 0]);
    // Single: $85,000 to $100,000. At $90,000 a third goes: 2,500 less 833.33.
    expect([at("single", 85_000), at("single", 90_000), at("hoh", 90_000), at("single", 100_000)]).toEqual([$(2_500), $(1_666.67), $(1_666.67), 0]);
    // On paper: 5,000 / 15,000 = 0.333, times 2,500 = 832.50, and 2,500 - 832.50 = 1,667.50.
    expect(at("single", 90_000, 3_000, true)).toBe($(1_667.5));
    expect(at("single", 50_000, 640)).toBe($(640));
  });

  it("allows none on a separate return, a relative's loan, another kind of loan, or for a dependent", () => {
    const why = (status: FederalTaxInput["filingStatus"], more: Partial<Adjustment>) => {
      const r = computeFederalTax(household(60_000, status, { adjustments: [paid(1_000, more)] })).adjustments[0]!;
      return [r.allowedCents, r.why];
    };
    expect(why("mfs", {})).toEqual([0, expect.stringContaining("separately")]);
    expect(why("single", { fromRelative: true })).toEqual([0, expect.stringContaining("relative")]);
    expect(why("single", { qualified: false })).toEqual([0, expect.stringContaining("education")]);
    expect(why("single", { claimedAsDependent: true })).toEqual([0, expect.stringContaining("dependent")]);
    expect(why("single", {})).toEqual([$(1_000), null]);
  });

  it("comes off income before AGI, with modified AGI worked out without it", () => {
    // Joint, $190,000 of pay less a $1,000 IRA deduction: modified AGI $189,000.
    // 14,000 / 30,000 of 2,500 goes: 1,166.67, leaving 1,333.33. AGI 187,666.67.
    // Taxable 187,666.67 - 32,200 = 155,466.67: 2,480 + 9,120 + 22% x 54,666.67 = 23,626.67.
    const r = computeFederalTax(household(190_000, "mfj", { otherAdjustmentsCents: $(1_000), adjustments: [paid(2_500)] }));
    expect(r.adjustments[0]).toMatchObject({ allowedCents: $(1_333.33), magiCents: $(189_000), why: "It shrinks between $175,000 and $205,000 of income." });
    expect(r.income).toMatchObject({ adjustmentsCents: $(2_333.33), agiCents: $(187_666.67) });
    expect(r.tax.totalCents).toBe($(23_626.67));
  });

  it("changes nothing for a household without any", () => {
    for (const status of ["single", "mfj", "hoh", "mfs"] as const)
      for (const pay of [40_000, 120_000, 260_000, 900_000]) {
        const input = household(pay, status, { interestCents: $(900), otherAdjustmentsCents: $(500) });
        const plain = computeFederalTax(input);
        expect(plain.adjustments).toEqual([]);
        expect(plain.income.agiCents).toBe($(pay + 900 - 500));
        expect(computeFederalTax({ ...input, adjustments: [] })).toEqual(plain);
        expect(computeFederalTax({ ...input, adjustments: [paid(0)] }).tax).toEqual(plain.tax);
      }
  });
});

describe("in the plan's tax estimate", () => {
  let deps: CoreDeps;
  let db: SqlDriver;
  let today: string;

  beforeEach(async () => {
    ({ deps } = await makeDeps(async () => new Response("{}")));
    db = deps.db;
    today = "2026-12-10";
    deps.now = () => new Date(`${today}T20:00:00Z`);
    deps.newId = createIdFactory(() => Date.parse(`${today}T20:00:00Z`), Math.random);
    await db.run("INSERT INTO owners (id, name) VALUES ('jordan', 'Jordan')");
    await setPlanProfile(deps, { filing_status: "single", state: "WA", tax: { earners: [{ label: "Me", regularPay: all(80_000), federalWithholdingToDateCents: $(9_000) }] } });
  });
  const tax = async () => (await runProjection(db, today, "tax")).result as ReturnType<typeof computeFederalTax>;

  it("uses the interest entered for this year only, and undo takes it off", async () => {
    const r = await setPlanProfile(deps, { student_loan_interest: { year: 2026, paid_cents: $(1_800), qualified: true } });
    // $80,000 is under $85,000: all of it, at 22%.
    expect((await tax()).adjustments).toMatchObject([{ allowedCents: $(1_800), why: null }]);
    expect((await tax()).income.agiCents).toBe($(78_200));
    expect((await taxDefaults(db, today)).sources.studentLoanInterest).toBeTruthy();
    await undo(deps, r.batch_id);
    expect((await tax()).adjustments).toEqual([]);
    await setPlanProfile(deps, { student_loan_interest: { year: 2025, paid_cents: $(1_800), qualified: true } });
    expect((await tax()).adjustments).toEqual([]);
  });

  it("refuses an entry that can't be right", async () => {
    const bad = (v: Record<string, unknown>) => expect(setPlanProfile(deps, { student_loan_interest: v } as never)).rejects.toThrow(/student_loan_interest/);
    await bad({ year: 2027, paid_cents: 100, qualified: true });
    await bad({ year: 2026, paid_cents: 1.5, qualified: true });
    await bad({ year: 2026, qualified: true });
    await bad({ year: 2026, paid_cents: 100 });
    await bad({ year: 2026, paid_cents: 100, qualified: true, from_relative: "no" });
  });

  it("asks for the interest when there's a student loan and the income leaves something to deduct", async () => {
    const asks = async () => (await taxDefaults(db, today)).missing.includes("student_loan_interest");
    expect(await asks()).toBe(false);
    await db.run("INSERT INTO accounts (id, owner_id, name, type, subtype, tax_treatment, feed, created_at) VALUES ('loan', 'owner-1', 'Loan', 'loan', 'student', 'none', 'manual', '2020-01-01T00:00:00Z')");
    expect(await asks()).toBe(true);
    await setPlanProfile(deps, { student_loan_interest: { year: 2026, paid_cents: 0, qualified: true } });
    expect(await asks()).toBe(false);
    await setPlanProfile(deps, { student_loan_interest: null, tax: { earners: [{ label: "Me", regularPay: all(130_000), federalWithholdingToDateCents: $(9_000) }] } });
    expect(await asks()).toBe(false);
  });

  it("counts recorded gifts, one person's on a single return and everyone's on a joint one", async () => {
    await saveGift(deps, { charity: "River Trust", date: "2026-07-01", amount_cents: $(400) });
    await saveGift(deps, { charity: "Open Hands", date: "2026-07-02", amount_cents: $(300), person_name: "Jordan" });
    await saveGift(deps, { charity: "Last year", date: "2025-07-02", amount_cents: $(5_000) });
    // Without itemizing, up to $1,000 of gifts comes on top of the $16,100.
    expect((await tax()).deduction).toMatchObject({ used: "standard", amountCents: $(16_500) });
    await setPlanProfile(deps, { filing_status: "mfj" });
    expect((await tax()).deduction.amountCents).toBe($(32_900));
  });

  describe("two years of gifts in one", () => {
    const found = async (): Promise<Finding[]> => {
      await refreshFindings(deps);
      return (await listFindings(db, today)).filter((f) => f.created_by === "watcher:bunching");
    };
    const pay = (itemized: Record<string, number> | undefined, more: Record<string, unknown> = {}) =>
      setPlanProfile(deps, { tax: { earners: [{ label: "Me", regularPay: all(100_000), federalWithholdingToDateCents: $(12_000) }], ...(itemized ? { itemized } : {}), ...more } } as never);
    const give = (dollars: number) => saveGift(deps, { charity: "River Trust", date: "2026-07-01", amount_cents: $(dollars) });

    it("finds what bunching saves", async () => {
      await pay({ stateAndLocalTaxesCents: $(8_000) });
      await give(8_000);
      // Income $100,000, so gifts count above $500 (0.5%).
      // Each year: 8,000 + 7,500 = 15,500 itemized, under the standard 16,100 + 1,000 = 17,100. Taxable 82,900.
      // Both in one: 8,000 + 15,500 = 23,500. Taxable 76,500. The year without: 16,100. Taxable 83,900.
      // Two years at 17,100 take off 34,200; 23,500 + 16,100 = 39,600. 5,400 more, at 22% = $1,188.
      const [f] = await found();
      expect(f).toMatchObject({ key: "tax:bunching:2026", kind: "tax", title: "Giving 2027's gifts in 2026 too could save about $1,188 in tax", value_cents: $(1_188), due_on: "2026-12-31", priority: "normal" });
      expect(f!.detail).toContain("$23,500 against $16,100");
      expect(f!.math!.sure).toContain("It counts $8,000 of other itemized deductions; others would change it.");
    });

    it("reads the state tax on pay stubs when nothing is entered", async () => {
      await setPlanProfile(deps, { tax: null });
      await db.run("INSERT INTO documents (id, sha256, kind, title, original_name, stored_path, bytes, status, imported_at) VALUES ('d', 'd', 'paystub', 'Stub', 'f.pdf', 'f.pdf', 1, 'parsed', '2026-12-01T00:00:00Z')");
      await db.run("INSERT INTO paychecks (id, stub_key, document_id, person, employer, pay_date, period_start, period_end, gross_cents, net_cents, created_at) VALUES ('p', 'p', 'd', 'owner-1', 'Contoso', '2026-11-30', '2026-11-01', '2026-11-30', 1, 1, '2026-12-01T00:00:00Z')");
      for (const [i, [kind, current, ytd]] of ([["regular", 8_000, 88_000], ["federal_tax", -1_000, -11_000], ["state_tax", -700, -7_300]] as const).entries())
        await db.run("INSERT INTO paycheck_lines (paycheck_id, n, section, kind, label, current_cents, ytd_cents) VALUES ('p', ?, 'x', ?, ?, ?, ?)", [i, kind, kind, $(current), $(ytd)]);
      await give(8_000);
      // One paycheck is left: $7,300 and $700 more.
      expect((await found())[0]!.math!.sure).toContain("$8,000 of other itemized deductions (state tax on pay stubs)");
    });

    it("is quiet for small gifts, for someone who itemizes anyway, and before October", async () => {
      await pay({ stateAndLocalTaxesCents: $(8_000) });
      await give(3_000);
      expect(await found()).toEqual([]); // two years' worth is still under the standard deduction
      await give(5_000);
      expect(await found()).toHaveLength(1);
      await pay({ stateAndLocalTaxesCents: $(8_000), mortgageInterestCents: $(12_000) });
      expect(await found()).toEqual([]);
      await pay({ stateAndLocalTaxesCents: $(8_000) });
      today = "2026-09-30";
      expect(await found()).toEqual([]);
    });

    it("is quiet when two years' gifts pass 60% of income, or the profile has its own figure", async () => {
      await pay({ stateAndLocalTaxesCents: $(16_000) });
      await give(31_000);
      expect(await found()).toEqual([]);
      await db.run("DELETE FROM gifts");
      await give(8_000);
      await pay({ stateAndLocalTaxesCents: $(8_000) }, { charitableCashCents: $(9_000) });
      expect(await found()).toEqual([]);
    });
  });
});
