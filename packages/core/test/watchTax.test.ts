import { beforeEach, describe, expect, it } from "vitest";
import { type CoreDeps, createIdFactory, type Finding, investmentIncome, listFindings, refreshFindings, type SqlDriver, updateFinding } from "../src/index.ts";
import { openWasmDb } from "./helpers.ts";

/**
 * The withholding and contribution-room watchers. Everything here is made up,
 * and every figure in a comment was worked out by hand from the 2026 brackets
 * and limits in tax/params/2026.json.
 */

let db: SqlDriver;
let deps: Pick<CoreDeps, "db" | "now" | "newId">;
let today: string;
let n = 0;

beforeEach(async () => {
  db = await openWasmDb();
  today = "2026-12-01";
  deps = { db, now: () => new Date(`${today}T20:00:00Z`), newId: createIdFactory(() => Date.parse(`${today}T20:00:00Z`), Math.random) };
  await db.run("INSERT INTO owners (id, name) VALUES ('jordan', 'Jordan')");
  await profile({ filing_status: "single" });
});

const profile = (p: Record<string, unknown>) => db.run("INSERT INTO settings (key, value) VALUES ('plan_profile', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [JSON.stringify(p)]);
async function document(kind: string) {
  const id = `d${n++}`;
  await db.run("INSERT INTO documents (id, sha256, kind, title, original_name, stored_path, bytes, status, imported_at) VALUES (?, ?, ?, 'A file', 'f.pdf', 'f.pdf', 1, 'parsed', '2026-01-01T00:00:00Z')", [id, id, kind]);
  return id;
}
/** One stub: [kind, this paycheck, year to date], in dollars. Deductions are negative, as stubs print them. */
async function stub(payDate: string, lines: [string, number, number, string?][], person = "owner-1") {
  const id = `p${n++}`;
  await db.run(
    "INSERT INTO paychecks (id, stub_key, document_id, person, employer, pay_date, period_start, period_end, gross_cents, net_cents, created_at) VALUES (?, ?, ?, ?, 'Contoso', ?, ?, ?, 1, 1, '2026-01-01T00:00:00Z')",
    [id, id, await document("paystub"), person, payDate, `${payDate.slice(0, 8)}16`, payDate],
  );
  for (const [i, [kind, current, ytd, label]] of lines.entries()) {
    await db.run("INSERT INTO paycheck_lines (paycheck_id, n, section, kind, label, current_cents, ytd_cents) VALUES (?, ?, 'x', ?, ?, ?, ?)", [id, i, kind, label ?? kind, current * 100, ytd * 100]);
  }
}
/** Twice a month at $5,000 with $500 to a pre-tax 401(k); the November 30 stub is the 22nd of 24. */
const steady = (withheld: number, extra: [string, number, number, string?][] = [], person?: string) =>
  stub("2026-11-30", [["regular", 5000, 110_000], ["401k_pretax", -500, -11_000], ["federal_tax", -withheld, -withheld * 22], ...extra], person);
const filed = async (year: number, tax: number, agi?: number) =>
  db.run("INSERT INTO tax_forms (id, document_id, form, tax_year, boxes, codes, created_at) VALUES (?, ?, '1040', ?, ?, '[]', '2026-04-10T00:00:00Z')", [
    `f${n++}`,
    await document("tax_return"),
    year,
    JSON.stringify({ total_tax: tax * 100, ...(agi ? { adjusted_gross_income: agi * 100 } : {}) }),
  ]);
async function account(id: string, subtype: string, owner = "jordan") {
  await db.run(
    "INSERT INTO accounts (id, owner_id, name, type, subtype, tax_treatment, currency, feed, created_at) VALUES (?, ?, ?, ?, ?, 'none', 'USD', 'plaid', '2020-01-01T00:00:00Z')",
    [id, owner, id, subtype === "checking" ? "depository" : "investment", subtype],
  );
}
const contribute = (id: string, date: string, dollars: number) =>
  db.run("INSERT INTO investment_transactions (id, account_id, external_id, date, type, subtype, amount_cents, description) VALUES (?, ?, ?, ?, 'cash', 'contribution', ?, 'CONTRIBUTION')", [`i${n}`, id, `x${n++}`, date, dollars * 100]);
const pay = (date: string, dollars: number, text = "IRS USATAXPYMT") =>
  db.run(
    `INSERT INTO transactions (id, external_id, account_id, source, posted_date, amount_cents, description_raw, needs_review, pending, created_at, updated_at)
     VALUES (?, ?, 'bank', 'plaid', ?, ?, ?, 0, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    [`t${n}`, `t${n++}`, date, -dollars * 100, text],
  );
async function found(watcher: string): Promise<Finding[]> {
  await refreshFindings(deps);
  return (await listFindings(db, today)).filter((f) => f.created_by === `watcher:${watcher}`);
}

describe("withholding", () => {
  // Pay $120,000, 401(k) $12,000: income $108,000, less $16,100 = $91,900.
  // Tax: 10% of 12,400 + 12% of 38,000 + 22% of 41,500 = 1,240 + 4,560 + 9,130 = $14,930. 90% is $13,437.
  it("finds a shortfall and what each paycheck left has to add", async () => {
    await steady(450); // $10,800 for the year: $4,130 owed, $2,637 short of 90%.
    const [f] = await found("withholding");
    expect(f).toMatchObject({ key: "tax:withholding:2026", title: "About $4,130 short on 2026 federal tax, with a penalty possible", priority: "high", due_on: "2026-12-31", value_cents: 413_000 });
    expect(f!.math).toMatchObject({ tax_cents: 1_493_000, paid_in_cents: 1_080_000, owed_cents: 413_000, safe_cents: 1_343_700, need_cents: 263_700, paychecks_left: 2 });
    expect(f!.action).toContain("Have $1,319 more withheld from each of the 2 paychecks left (Form W-4, line 4(c)), or pay $2,637 as an estimated payment by Jan 15, 2027");
    expect(f!.detail).toContain("90% of this year's tax (2025's return isn't saved here, and it could lower that)");
  });

  it("goes by last year's tax when that's the smaller mark", async () => {
    await steady(450);
    await filed(2025, 10_000, 100_000); // $10,800 paid in is past 100% of $10,000: safe, but $4,130 is still due.
    const [f] = await found("withholding");
    expect(f).toMatchObject({ title: "Expect to owe about $4,130 in federal tax for 2026", priority: "low", due_on: "2027-04-15" });
    expect(f!.action).toBe("Set aside about $4,130 by Apr 15, 2027.");
  });

  it("asks for 110% of last year's tax above $150,000 of income", async () => {
    await steady(450);
    await filed(2025, 10_000, 160_000); // $11,000 needed, $200 short.
    const [f] = await found("withholding");
    expect(f!.math).toMatchObject({ safe_cents: 1_100_000, need_cents: 20_000 });
    expect(f!.action).toContain("Have $100 more withheld from each of the 2 paychecks");
  });

  it("asks only for what leaves less than $1,000 owed when that's less", async () => {
    // Pay $72,000: 55,900 of taxable income, 1,240 + 4,560 + 22% of 5,500 = $7,010. Withheld $5,520: $1,490 owed.
    await stub("2026-11-30", [["regular", 3000, 66_000], ["federal_tax", -230, -5060]]);
    // 90% is $6,309, $789 away. $491 more leaves $999 owed.
    expect((await found("withholding"))[0]!.math).toMatchObject({ owed_cents: 149_000, safe_cents: 630_900, need_cents: 49_100 });
  });

  it("stays quiet when less than $1,000 is owed, or a refund is coming", async () => {
    await steady(600); // $14,400: $530 owed.
    expect(await found("withholding")).toEqual([]);
    await db.run("DELETE FROM paycheck_lines");
    await db.run("DELETE FROM paychecks");
    await steady(700);
    expect(await found("withholding")).toEqual([]);
  });

  // Two jobs at $96,000, each withheld as if it were the only one. Alone: 96,000 - 32,200 = 63,800, tax
  // 2,480 + 12% of 39,000 = $7,160, about what is withheld ($298 a paycheck, $7,152). Together: 159,800 of
  // taxable income, 2,480 + 9,120 + 22% of 59,000 = $24,580, with $14,304 withheld: $10,276 owed.
  it("adds two earners up on a joint return", async () => {
    await profile({ filing_status: "mfj" });
    const job: [string, number, number][] = [["regular", 4000, 88_000], ["federal_tax", -298, -298 * 22]];
    await stub("2026-11-30", job);
    // One job looks fine.
    expect(await found("withholding")).toEqual([]);
    await stub("2026-11-30", job, "jordan");
    const [f] = await found("withholding");
    // 90% of 24,580 is 22,122: $7,818 to add over four paychecks.
    expect(f!.math).toMatchObject({ tax_cents: 2_458_000, owed_cents: 1_027_600, need_cents: 781_800, paychecks_left: 4 });
    expect(f!.action).toContain("$1,955 more withheld from each of the 4 paychecks left");
  });

  it("counts estimated payments from the bank, but not an April balance for the year before", async () => {
    await account("bank", "checking");
    await steady(450);
    await pay("2026-04-14", 3_000);
    await pay("2026-06-12", 900);
    expect((await found("withholding"))[0]!.math).toMatchObject({ estimated_payments_cents: 90_000, need_cents: 173_700 });
    await pay("2026-04-15", 900);
    await pay("2026-09-14", 900);
    // $2,700 in: past 90%, so only the $1,430 balance is left.
    expect((await found("withholding"))[0]).toMatchObject({ title: "Expect to owe about $1,430 in federal tax for 2026", priority: "low" });
  });

  it("still looks at last year until the January payment, then leaves it", async () => {
    await steady(450);
    await stub("2026-12-31", [["regular", 5000, 120_000], ["401k_pretax", -500, -12_000], ["federal_tax", -450, -10_800]]);
    today = "2027-01-08";
    const [f] = await found("withholding");
    expect(f!.action).toBe("Pay $2,637 as an estimated payment by Jan 15, 2027, which keeps a penalty small rather than ruling it out.".replace("Jan 15, 2027", "Jan 15"));
    today = "2027-01-16";
    expect(await found("withholding")).toEqual([]);
  });

  it("leaves January's interest and dividends out of last year", async () => {
    await account("bank", "checking");
    await account("taxable", "brokerage");
    await db.run("UPDATE accounts SET tax_treatment = 'taxable' WHERE id = 'taxable'");
    const month = async (date: string) => {
      await pay(date, -300, "INTEREST PAID");
      for (const [subtype, dollars] of [["interest", 100], ["dividend", 50]] as const)
        await db.run("INSERT INTO investment_transactions (id, account_id, external_id, date, type, subtype, amount_cents, description) VALUES (?, 'taxable', ?, ?, 'cash', ?, ?, '')", [`i${n}`, `x${n++}`, date, subtype, dollars * 100]);
      await db.run("UPDATE transactions SET category_id = 'income.interest' WHERE description_raw = 'INTEREST PAID'");
    };
    for (let m = 1; m <= 12; m++) await month(`2026-${String(m).padStart(2, "0")}-02`);
    await steady(450);
    await stub("2026-12-31", [["regular", 5000, 120_000], ["401k_pretax", -500, -12_000], ["federal_tax", -450, -10_800]]);
    // 12 x 400 of interest at 22% is $1,056, and 12 x 50 of qualified dividends at 15% is $90, on top of the $14,930.
    const tax = 1_493_000 + 105_600 + 9_000;
    today = "2026-12-31";
    expect((await found("withholding"))[0]!.math).toMatchObject({ tax_cents: tax });
    await month("2027-01-02");
    today = "2027-01-04";
    expect((await found("withholding"))[0]!.math).toMatchObject({ tax_cents: tax });
    // The last 12 months on January 4 do have it: the February to January payments.
    expect(await investmentIncome(db, today)).toMatchObject({ interestCents: 480_000, ordinaryDividendsCents: 60_000, qualifiedDividendsCents: 60_000 });
  });

  it("doesn't guess from old stubs or the first weeks of a year", async () => {
    await stub("2026-09-15", [["regular", 5000, 85_000], ["federal_tax", -100, -1700]]);
    expect(await found("withholding")).toEqual([]);
    await db.run("DELETE FROM paycheck_lines");
    await db.run("DELETE FROM paychecks");
    await stub("2026-01-30", [["regular", 5000, 10_000], ["federal_tax", -100, -200]]);
    today = "2026-02-10";
    expect(await found("withholding")).toEqual([]);
  });
});

describe("401(k) room", () => {
  it("gives what the paychecks left can hold, and the tax it saves", async () => {
    await steady(600);
    const [f] = await found("contribution_room");
    // In: 11,000 + 2 x 500 = 12,000 of 24,500. Open: 12,500, but two paychecks have 4,500 each to spare.
    expect(f).toMatchObject({ key: "tax:room:401k:2026:owner-1", title: "You can still put $9,000 more in the 401(k) for 2026", value_cents: 900_000, due_on: "2026-12-31", priority: "normal" });
    // All of it comes off income taxed at 22%.
    expect(f!.math).toMatchObject({ limit_cents: 2_450_000, planned_cents: 1_200_000, room_cents: 1_250_000, tax_saved_cents: 198_000 });
    expect(f!.action).toContain("about $4,500 a paycheck through Dec 31");
  });

  /** Twice a month at $5,000 with $1,000 to a pre-tax 401(k): $21,000 in by November 13, the 21st payday of 24. */
  const lateStub = async () => {
    for (const [date, nth] of [["2026-10-15", 19], ["2026-10-30", 20], ["2026-11-13", 21]] as const)
      await stub(date, [["regular", 5000, 5000 * nth], ["401k_pretax", -1000, -1000 * nth], ["federal_tax", -600, -600 * nth]]);
  };

  it("counts a payday whose stub isn't in yet", async () => {
    await lateStub();
    // In: 21,000, 1,000 on November 30, and 2 x 1,000: 24,000 of 24,500. The 500 left is taxed at 22%.
    const expected = { planned_cents: 2_400_000, room_cents: 50_000, fits_cents: 50_000, paychecks_left: 2, tax_saved_cents: 11_000 };
    const [f] = await found("contribution_room");
    expect(f!.math).toMatchObject({ so_far_cents: 2_100_000, ...expected });
    expect(f!.detail).toContain("$21,000 is in so far. The Nov 30 paycheck, whose stub isn't in yet, and the 2 paychecks left would bring it to $24,000 of the $24,500 limit.");
    expect(f!.action).toContain("about $250 a paycheck through Dec 31");
    // The stub changes nothing when it comes.
    await stub("2026-11-30", [["regular", 5000, 110_000], ["401k_pretax", -1000, -22_000], ["federal_tax", -600, -13_200]]);
    const [g] = await found("contribution_room");
    expect(g!.math).toMatchObject({ so_far_cents: 2_200_000, ...expected });
    expect(g!.detail).toContain("$22,000 is in so far, and the 2 paychecks left would bring it to $24,000 of the $24,500 limit.");
  });

  it("counts every payday since the last stub when none has come for a while", async () => {
    for (const [date, nth] of [["2026-08-14", 15], ["2026-08-31", 16], ["2026-09-15", 17]] as const)
      await stub(date, [["regular", 5000, 5000 * nth], ["401k_pretax", -500, -500 * nth], ["federal_tax", -600, -600 * nth]]);
    // 8,500 in, five paydays since (Sep 30 to Nov 30) and two to come at 500: 12,000.
    const [f] = await found("contribution_room");
    expect(f!.math).toMatchObject({ so_far_cents: 850_000, planned_cents: 1_200_000, paychecks_left: 2 });
    expect(f!.detail).toContain("$8,500 is in so far. The last 5 paychecks, whose stubs aren't in yet, and the 2 paychecks left would bring it to $12,000");
  });

  it("doesn't count that payday again when a plan statement has it", async () => {
    await lateStub();
    await account("plan", "401k", "owner-1");
    const statement = async (end: string, dollars: number) => {
      await db.run("DELETE FROM retirement_statements");
      await db.run("INSERT INTO retirement_statements (id, account_id, document_id, period_start, period_end, summary, sources, investments, created_at) VALUES ('s', 'plan', ?, '2026-01-01', ?, '{}', ?, '[]', '2026-12-01T00:00:00Z')", [
        await document("retirement_statement"),
        end,
        JSON.stringify([{ name: "Pre-tax", kind: "deferral", treatment: "traditional", balance_cents: dollars * 100, period_cents: dollars * 100 }]),
      ]);
      return (await found("contribution_room"))[0]?.math;
    };
    // Through November 30: 22,000 is all of it, with 2 x 1,000 to come.
    expect(await statement("2026-11-30", 22_000)).toMatchObject({ planned_cents: 2_400_000 });
    // $400 from another job, through the last stub: 21,400 + 3 x 1,000 leaves $100.
    expect(await statement("2026-11-13", 21_400)).toMatchObject({ planned_cents: 2_440_000 });
  });

  it("counts the higher limit from age 50", async () => {
    await profile({ filing_status: "single", birth_year: 1970 });
    await steady(600);
    expect((await found("contribution_room"))[0]!.math).toMatchObject({ limit_cents: 3_250_000, room_cents: 2_050_000 });
  });

  it("doesn't count pre-tax savings on catch-up money, which may have to be Roth", async () => {
    await profile({ filing_status: "single", birth_year: 1970 });
    await stub("2026-11-30", [["regular", 9000, 198_000], ["401k_pretax", -1000, -22_000], ["federal_tax", -1700, -37_400]]);
    const [f] = await found("contribution_room");
    // In: 22,000 + 2 x 1,000 = 24,000. 500 more reaches 24,500; the other 8,000 up to 32,500 is catch-up.
    // Pay 216,000 less 24,000 and 16,100 = 175,900 of taxable income, so the 500 is taxed at 24%.
    expect(f!.math).toMatchObject({ room_cents: 850_000, fits_cents: 850_000, tax_saved_cents: 12_000 });
    expect(f!.detail).toContain("Up to $24,500 in all, put in pre-tax, it would lower 2026's federal tax by about $120.");
    expect(f!.detail).toContain("Anything over $24,500 has to go in as Roth, with no tax saved now, for someone paid more than $150,000 by this employer in 2025.");
  });

  it("stays quiet when it's on course to fill, was filled early, or there's no 401(k)", async () => {
    await stub("2026-11-30", [["regular", 5000, 110_000], ["401k_pretax", -1020, -22_460], ["federal_tax", -600, -13_200]]);
    expect(await found("contribution_room")).toEqual([]);
    for (const lines of [
      [["regular", 5000, 110_000], ["401k_pretax", 0, -24_500], ["federal_tax", -600, -13_200]],
      [["regular", 5000, 110_000], ["federal_tax", -600, -13_200]],
    ] as [string, number, number][][]) {
      await db.run("DELETE FROM paycheck_lines");
      await db.run("DELETE FROM paychecks");
      await stub("2026-11-30", lines);
      expect(await found("contribution_room")).toEqual([]);
    }
  });

  it("waits for October", async () => {
    await stub("2026-08-31", [["regular", 5000, 80_000], ["401k_pretax", -500, -8000], ["federal_tax", -600, -9600]]);
    today = "2026-09-05";
    expect(await found("contribution_room")).toEqual([]);
  });
});

describe("HSA room", () => {
  const hsa = (each: number, ytd: number, seed = 0): [string, number, number, string?][] => [["hsa", -each, -ytd], ...(seed ? [["hsa_employer", 0, seed, "HSA seed"] as [string, number, number, string]] : [])];
  const full: [string, number, number][] = [["regular", 5000, 110_000], ["federal_tax", -700, -15_400]];

  it("counts payroll and employer money against the family limit", async () => {
    await stub("2026-11-30", [...full, ...hsa(150, 3300, 1000)]);
    const [f] = await found("contribution_room");
    // 3,300 + 1,000 + 2 x 150 = 4,600 of 8,750: 4,150 left, 2,075 a paycheck.
    expect(f).toMatchObject({ key: "tax:room:hsa:2026:household", title: "You can still put $4,150 more in the HSA for 2026", value_cents: 415_000 });
    expect(f!.action).toContain("about $2,075 a paycheck through Dec 31, which skips Social Security and Medicare tax too, or add it directly by Apr 15, 2027");
  });

  it("stays quiet for an HSA filled early in the year, whatever the paychecks after it say", async () => {
    await stub("2026-11-30", [...full, ...hsa(0, 7750, 1000)]);
    expect(await found("contribution_room")).toEqual([]);
  });

  it("sees money added directly, and doesn't count payroll money twice", async () => {
    await account("hsa", "hsa", "owner-1");
    await stub("2026-11-30", [...full, ...hsa(150, 3300)]);
    await contribute("hsa", "2026-06-30", 3300); // The payroll money, as the account shows it.
    expect((await found("contribution_room"))[0]!.value_cents).toBe(515_000); // 8,750 - 3,600
    await contribute("hsa", "2026-07-15", 5150);
    expect(await found("contribution_room")).toEqual([]);
  });

  it("shares the family limit between two people, and gives each their own on self-only plans", async () => {
    await profile({ filing_status: "mfj" });
    await stub("2026-11-30", [...full, ...hsa(100, 2200)]);
    await stub("2026-11-30", [...full, ...hsa(100, 2200)], "jordan");
    expect((await found("contribution_room")).map((f) => f.value_cents)).toEqual([395_000]); // 8,750 - 4,800
    await db.run("INSERT INTO settings (key, value) VALUES ('hsa_coverage', '\"self\"')");
    expect((await found("contribution_room")).map((f) => f.value_cents)).toEqual([200_000, 200_000]); // 4,400 - 2,400
  });
});

describe("IRA room", () => {
  it("runs from October to the filing day under one key, so an answer holds", async () => {
    await account("roth", "roth ira");
    await contribute("roth", "2026-05-01", 6000);
    today = "2026-09-30";
    expect(await found("contribution_room")).toEqual([]);
    today = "2026-10-02";
    const [f] = await found("contribution_room");
    expect(f).toMatchObject({ title: "Jordan can still put $1,500 more in an IRA for 2026", value_cents: 150_000, due_on: "2027-04-15", priority: "low" });
    today = "2027-01-12";
    await contribute("roth", "2027-01-11", 1500);
    const [g] = await found("contribution_room");
    expect(g!.id).toBe(f!.id);
    expect(g!.detail).toContain("$1,500 went in since January; if that was marked for 2026, there's less room.");
    today = "2027-04-16";
    expect(await found("contribution_room")).toEqual([]);
    today = "2027-01-13";
    expect(await found("contribution_room")).toHaveLength(1);
    await updateFinding(deps, f!.id, { status: "dismissed" });
    today = "2027-03-20";
    expect(await found("contribution_room")).toEqual([]);
  });

  it("raises someone who skipped the year, not one who filled it or has only a rollover", async () => {
    await account("roth", "roth ira");
    await account("old", "rollover ira", "owner-1");
    await contribute("roth", "2025-03-01", 7000);
    expect((await found("contribution_room")).map((f) => f.value_cents)).toEqual([750_000]);
    await contribute("roth", "2026-03-01", 7500);
    expect(await found("contribution_room")).toEqual([]);
    // Turning 50 in the year adds $1,100.
    await db.run("INSERT INTO people (id, name, birth_date, updated_at) VALUES ('jordan', 'Jordan', '1976-12-30', '2026-01-01')");
    expect((await found("contribution_room")).map((f) => f.value_cents)).toEqual([110_000]);
  });
});
