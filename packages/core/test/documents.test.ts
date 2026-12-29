import { beforeEach, describe, expect, it } from "vitest";
import {
  type CoreDeps,
  claimFactor,
  classifyDocument,
  computeFederalTax,
  type DocumentStore,
  earnerFromPayroll,
  estimateSocialSecurity,
  importDocument,
  lineKind,
  listDocuments,
  parseSsStatement,
  parseStubPage,
  payFrequency,
  payrollYears,
  planInputs,
  processInbox,
  remainingPayDates,
  savingsFromPayroll,
  taxDefaults,
} from "../src/index.ts";
import { makeDeps } from "./helpers.ts";

/** One line of a two-column stub: left half padded to the split column, right half after it. */
const row = (left: string, right = "") => `${left.padEnd(80)}${right}`.trimEnd();

/** A synthetic ADP-style stub, laid out the way `pdftotext -layout` prints one. Every name and number is made up. */
function stub(o: { date: string; regular: string; regularYtd: string; fed: string; fedYtd: string; net: string; bonus?: [string, string]; adv: string; taxableYtd: string }): string {
  return [
    row("", "Earnings Statement"),
    row("Contoso Widgets Inc", `Period Beg/End: ${o.date.replace(/\d\d\/(\d{4})$/, "01/$1")} - ${o.date}`),
    row("1 Example Way", `Advice Date: ${o.date}`),
    row("Springfield, ZZ 00000", `Advice Number: ${o.adv}`),
    row("", "Batch Number: 0000001"),
    row("", "ALEX Q SAMPLE"),
    row("", "12 Main St"),
    row("", "Springfield, WA 98000"),
    row("Earnings            Rate      Hours     this period    year-to-date", "______________________________"),
    row("Base Salary                              " + `${o.regular.padStart(10)}     ${o.regularYtd.padStart(10)}`, "Retirement"),
    row(o.bonus ? `Spot Bonus                               ${o.bonus[0].padStart(10)}     ${o.bonus[1].padStart(10)}` : "", "401K Pre Tax          200.00-     2,000.00-"),
    row(`Total Earnings                           ${o.regular.padStart(10)}     ${o.regularYtd.padStart(10)}`, "401K Roth             100.00-     1,000.00-"),
    row("Taxes", "Net Pay Distribution"),
    row(`Federal Income Tax                       ${o.fed.padStart(10)}     ${o.fedYtd.padStart(10)}`, "Account XXXXXX1234          " + o.net),
    row("Social Security Tax                      248.00-      2,480.00-", "Net Pay               " + o.net + "     30,000.00"),
    row("Medicare Tax                              58.00-        580.00-", "Other Benefits and Information"),
    row("Benefits", "401K Employer Match                      1,500.00"),
    row("HSA EE Contribution                       50.00-        500.00-", "Federal taxable wages for the year:"),
    row("ESPP                                     100.00-      1,000.00-", `${o.taxableYtd}`),
  ].join("\n");
}

const STUB_OCT = stub({ date: "10/31/2026", regular: "4,000.00", regularYtd: "40,000.00", fed: "400.00-", fedYtd: "4,000.00-", net: "2,844.00", adv: "000000101", taxableYtd: "37,500.00" });

const SSA = `November 30, 2026
Your Social Security Statement
ALEX Q SAMPLE                                                     Prepared especially for you

Your date of birth: June 1, 1995
Your full retirement age is 67. You have 40 credits.
If you became disabled
  Your payment would be about $2,100 a month.
Minor child:                                  $1,500
Spouse, if benefits start at full retirement age:   $1,900
Total family benefits cannot be more than:     $3,600

Earnings Record
 Work Year     Taxed Social Security Earnings    Taxed Medicare Earnings
   2017              $12,000                        $12,000
   2018              $20,000                        $20,000
   2019              $30,000                        $30,000
   2020              $40,000                        $40,000
   2021              $50,000                        $50,000
   2022              $60,000                        $60,000
   2023              $70,000                        $70,000
   2024              $80,000                        $80,000
   2025              $90,000                        $90,000
   2026        Not yet recorded               Not yet recorded
In 2034, Social Security would still be able to pay about $830 for
every $1,000 of benefits scheduled.
`;

/** Documents kept in memory; each PDF's "text" is the bytes after the %PDF header. */
function memoryStore(): DocumentStore & { files: Map<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>();
  return {
    files,
    async pages(bytes) {
      return new TextDecoder().decode(bytes).replace(/^%PDF-1\.4\n/, "").split("\f");
    },
    async save(rel, bytes) {
      files.set(rel, bytes);
      return rel;
    },
    async read(rel) {
      return files.get(rel)!;
    },
  };
}
const pdf = (text: string) => new TextEncoder().encode(`%PDF-1.4\n${text}`);

describe("pay stub parser", () => {
  it("reads both columns, the deposit and the taxable wages", () => {
    const p = parseStubPage(STUB_OCT)!;
    expect(p.employer).toBe("Contoso Widgets Inc");
    expect(p.employee_name).toBe("ALEX Q SAMPLE");
    expect(p.home_state).toBe("WA");
    expect(p.pay_date).toBe("2026-10-31");
    expect(p.period_start).toBe("2026-10-01");
    expect(p.advice_number).toBe("000000101");
    expect(p.gross_cents).toBe(400_000);
    expect(p.net_cents).toBe(284_400);
    expect(p.deposit_mask).toBe("1234");
    expect(p.federal_taxable_ytd_cents).toBe(3_750_000);
    const by = (kind: string) => p.lines.filter((l) => l.kind === kind);
    expect(by("federal_tax")[0]).toMatchObject({ current_cents: -40_000, ytd_cents: -400_000 });
    expect(by("401k_pretax")[0]).toMatchObject({ current_cents: -20_000, ytd_cents: -200_000 });
    expect(by("401k_roth")[0]!.ytd_cents).toBe(-100_000);
    expect(by("401k_match")[0]).toMatchObject({ current_cents: null, ytd_cents: 150_000 });
    expect(by("hsa")[0]!.current_cents).toBe(-5_000);
    expect(by("espp")[0]!.current_cents).toBe(-10_000);
  });

  it("classifies common labels", () => {
    expect(lineKind("*401K Pre Tax", "Retirement")).toBe("401k_pretax");
    expect(lineKind("401K After Tax", "Retirement")).toBe("401k_aftertax");
    expect(lineKind("HSA ER Lump Sum", "Other Benefits and Information")).toBe("hsa_employer");
    expect(lineKind("ESPP Disq Disp", "Other Benefits and Information")).toBe("espp_income");
    expect(lineKind("WA Cares Fund LTC", "Taxes")).toBe("state_payroll_tax");
    expect(lineKind("Stock Award Income", "Earnings")).toBe("stock");
    expect(lineKind("Stock Award Taxes Offset", "Other")).toBe("offset");
    expect(lineKind("Imputed Life Ins", "Other Benefits and Information")).toBe("imputed");
  });

  it("tells life insurance paid out of the check from the employer's cover, which is taxed", () => {
    expect(lineKind("Voluntary Life Insurance", "After-Tax Deductions")).toBe("other_deduction");
    expect(lineKind("Spouse Life Ins", "Deductions")).toBe("other_deduction");
    expect(lineKind("Voluntary Life Insurance", "Benefits", true)).toBe("other_deduction");
    expect(lineKind("Life Insurance", "Before-Tax Deductions")).toBe("health"); // off taxable pay, like the other premiums there
    for (const section of ["Earnings", "Benefits", "Other Benefits and Information"]) expect(lineKind("Group Term Life", section)).toBe("imputed");
    expect(lineKind("GTL", "Other Benefits and Information")).toBe("imputed");
    expect(lineKind("Imputed Life Ins", "Deductions", true)).toBe("imputed");
    expect(lineKind("Group Term Life", "Earnings", true)).toBe("imputed"); // a correction
  });
});

describe("pay schedule", () => {
  it("tells semi-monthly from biweekly and moves weekend pay dates earlier", () => {
    expect(payFrequency([{ pay_date: "2026-10-15", period_start: null, period_end: null }, { pay_date: "2026-10-30", period_start: null, period_end: null }, { pay_date: "2026-11-13", period_start: null, period_end: null }])).toBe("semimonthly");
    expect(payFrequency([{ pay_date: "2026-10-02", period_start: null, period_end: null }, { pay_date: "2026-10-16", period_start: null, period_end: null }, { pay_date: "2026-10-30", period_start: null, period_end: null }])).toBe("biweekly");
    // Nov 15, 2026 is a Sunday, so it was paid Friday the 13th; next are Nov 30, Dec 15 and Dec 31.
    expect(remainingPayDates("2026-11-13", "semimonthly")).toEqual(["2026-11-30", "2026-12-15", "2026-12-31"]);
    expect(remainingPayDates("2026-12-04", "biweekly")).toEqual(["2026-12-18"]);
  });
});

describe("Social Security", () => {
  it("reads the statement", () => {
    const s = parseSsStatement(SSA);
    expect(s.birth_date).toBe("1995-06-01");
    expect(s.full_retirement_age).toBe(67);
    expect(s.credits).toBe(40);
    expect(s.disability_monthly_cents).toBe(210_000);
    expect(s.survivors_monthly_cents).toMatchObject({ minor_child: 150_000, spouse_at_full_retirement_age: 190_000 });
    expect(s.family_max_monthly_cents).toBe(360_000);
    expect(s.earnings).toHaveLength(9);
    expect(s.earnings[0]).toEqual({ year: 2017, ss_cents: 1_200_000, medicare_cents: 1_200_000 });
    expect(s.trust_fund).toEqual({ year: 2034, share: 0.83 });
  });

  it("follows SSA's formula", () => {
    // 35 years at the latest wage index: AIME is that wage over 12, PIA from the 2027 bend points.
    const earnings = Array.from({ length: 35 }, (_, i) => ({ year: 1991 + i, cents: 0 }));
    const est = estimateSocialSecurity({ birthYear: 1965, earnings: earnings.map((e) => ({ ...e, cents: e.year === 2025 ? 7_280_033 : 0 })), stopWorkingAge: 60, claimAge: 67, thisYear: 2025 });
    // One year counted: AIME = 72,800.33 / 420 = 173.
    expect(est.aimeCents).toBe(17_300);
    expect(est.piaMonthlyCents).toBe(Math.round(Math.floor(0.9 * 173 * 10) / 10 * 100));
    expect(claimFactor(62 * 12, 67 * 12)).toBeCloseTo(0.7, 6);
    expect(claimFactor(70 * 12, 67 * 12)).toBeCloseTo(1.24, 6);
  });

  it("needs 40 credits", () => {
    const est = estimateSocialSecurity({ birthYear: 2000, earnings: [{ year: 2024, cents: 5_000_000 }], stopWorkingAge: 26, claimAge: 67, thisYear: 2026 });
    expect(est.eligible).toBe(false);
    expect(est.annualCents).toBe(0);
  });
});

describe("classifier", () => {
  it("files tax forms and employment papers", () => {
    expect(classifyDocument("Form W-2 Wage and Tax Statement 2025", "w2.pdf")?.kind).toBe("w2");
    expect(classifyDocument("Form 3922 Transfer of Stock Acquired Through an Employee Stock Purchase Plan 2025", "x.pdf")?.kind).toBe("3922");
    expect(classifyDocument("We are pleased to offer you the position of Engineer", "offer.pdf")?.kind).toBe("employment");
    expect(classifyDocument("Residential Lease Agreement. Monthly rent is due", "lease.pdf")?.kind).toBe("housing");
    expect(classifyDocument("Hello there, here are my vacation photos", "photos.pdf")).toBeNull();
    expect(classifyDocument("Policy Declarations\nPolicy Period 01/01/2026 - 07/01/2026\nTotal premium $612", "auto.pdf")?.kind).toBe("insurance");
    expect(classifyDocument("Retail Installment Sale Contract - Simple Finance Charge", "car.pdf")?.kind).toBe("loan");
    expect(classifyDocument("Order Confirmation #123\nRay-Ban Meta\nOrder Total $0.00", "order.pdf")?.kind).toBe("receipt");
  });
});

describe("documents store", () => {
  let deps: CoreDeps;
  let store: ReturnType<typeof memoryStore>;
  beforeEach(async () => {
    ({ deps } = await makeDeps(undefined));
    store = memoryStore();
    deps.documents = store;
  });

  it("keeps a stub once, files it, and reads its paycheck", async () => {
    const first = await importDocument(deps, { name: "stub.pdf", bytes: pdf(STUB_OCT) });
    expect(first).toMatchObject({ status: "imported", kind: "paystub", paychecks_added: 1 });
    expect(store.files.has("paystubs/2026/2026-10-31 Contoso Widgets Inc pay stub " + (first as { stored_path: string }).stored_path.slice(-10))).toBe(true);
    const again = await importDocument(deps, { name: "copy.pdf", bytes: pdf(STUB_OCT) });
    expect(again.status).toBe("duplicate");
    const docs = await listDocuments(deps);
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({ kind: "paystub", paychecks: 1, person: "owner-1" });
  });

  it("leaves non-financial files alone when scanning", async () => {
    const out = await importDocument(deps, { name: "photos.pdf", bytes: pdf("Trip photos from the lake") }, { onlyFinancial: true });
    expect(out.status).toBe("skipped");
    expect(store.files.size).toBe(0);
  });

  it("previews a folder without keeping anything", async () => {
    await importDocument(deps, { name: "oct.pdf", bytes: pdf(STUB_OCT) });
    const before = store.files.size;
    const kept = await importDocument(deps, { name: "oct copy.pdf", bytes: pdf(STUB_OCT) }, { dryRun: true });
    expect(kept).toMatchObject({ status: "duplicate" });
    const w2 = await importDocument(deps, { name: "w2.pdf", bytes: pdf("Form W-2 Wage and Tax Statement 2025") }, { dryRun: true, onlyFinancial: true });
    expect(w2).toMatchObject({ status: "would_import", kind: "w2", title: "W-2", recognized: true });
    const photos = await importDocument(deps, { name: "photos.pdf", bytes: pdf("Trip photos from the lake") }, { dryRun: true, onlyFinancial: true });
    expect(photos).toMatchObject({ status: "skipped", text_preview: "Trip photos from the lake" });
    expect(store.files.size).toBe(before);
    expect(await listDocuments(deps)).toHaveLength(1);
  });

  it("keeps a file someone says matters, under the kind they give", async () => {
    const out = await importDocument(
      deps,
      { name: "scan.pdf", bytes: pdf("Thanks for your visit. Patient responsibility $45.00") },
      { onlyFinancial: true, kind: "receipt", title: "Dentist visit receipt 2026" },
    );
    expect(out).toMatchObject({ status: "imported", kind: "receipt", title: "Dentist visit receipt 2026" });
    // A parser's reading isn't overridden.
    const w2 = await importDocument(deps, { name: "w2.pdf", bytes: pdf("Form W-2 Wage and Tax Statement 2025") }, { kind: "receipt" });
    expect(w2).toMatchObject({ kind: "receipt" });
    const stub = await importDocument(deps, { name: "oct.pdf", bytes: pdf(STUB_OCT) }, { kind: "receipt" });
    expect(stub).toMatchObject({ kind: "paystub" });
  });

  it("flags another copy of a document it already has", async () => {
    await importDocument(deps, { name: "w2.pdf", bytes: pdf("Form W-2 Wage and Tax Statement 2025") });
    const again = await importDocument(deps, { name: "w2 (1).pdf", bytes: pdf("Form W-2 Wage and Tax Statement 2025\n(reprinted)") });
    expect(again).toMatchObject({ status: "imported", similar_to: { title: "W-2" } });
  });

  it("takes PDFs out of the inbox into the documents store", async () => {
    const inbox = new Map<string, Uint8Array>([["ssa.pdf", pdf(SSA)]]);
    deps.inbox = {
      list: async () => [...inbox].map(([name, bytes]) => ({ name, bytes })),
      put: async (name, bytes) => (inbox.set(name, bytes), name),
      archive: async (name) => void inbox.delete(name),
      discard: async (name) => void inbox.delete(name),
    };
    const outcomes = await processInbox(deps);
    expect(outcomes[0]).toMatchObject({ status: "document", document: { status: "imported", kind: "ss_statement" } });
    expect(inbox.size).toBe(0);
    const earnings = await deps.db.all<{ n: number }>("SELECT count(*) AS n FROM ss_earnings");
    expect(earnings[0]!.n).toBe(9);
  });

  it("keeps the newest statement's earnings, whatever order the statements come in", async () => {
    /** A statement whose record holds these years, in dollars. */
    const statement = (date: string, years: Record<number, string>) => {
      const rows = Object.entries(years).map(([y, d]) => `   ${y}              ${d}                        ${d}`);
      return pdf([...SSA.split("\n").filter((l) => !/^ {3}20\d\d /.test(l)).map((l) => (l === "November 30, 2026" ? date : l === " Work Year     Taxed Social Security Earnings    Taxed Medicare Earnings" ? [l, ...rows].join("\n") : l))].join("\n"));
    };
    const record = async () => (await deps.db.all<{ year: number; ss_cents: number; medicare_cents: number }>("SELECT year, ss_cents, medicare_cents FROM ss_earnings ORDER BY year")).map((r) => [r.year, r.ss_cents / 100, r.medicare_cents / 100]);
    await importDocument(deps, { name: "2026.pdf", bytes: statement("November 30, 2026", { 2023: "$70,000", 2024: "$100,000" }) });
    await importDocument(deps, { name: "2023.pdf", bytes: statement("November 30, 2023", { 2021: "$48,000", 2022: "$55,000", 2023: "$61,000" }) });
    // The older one still fills in years the newest leaves out.
    expect(await record()).toEqual([[2021, 48_000, 48_000], [2022, 55_000, 55_000], [2023, 70_000, 70_000], [2024, 100_000, 100_000]]);
    // One in between corrects the older one's years, and none of the newest's.
    await importDocument(deps, { name: "2025.pdf", bytes: statement("November 30, 2025", { 2022: "$60,000", 2023: "$69,000", 2024: "$62,000" }) });
    expect(await record()).toEqual([[2021, 48_000, 48_000], [2022, 60_000, 60_000], [2023, 70_000, 70_000], [2024, 100_000, 100_000]]);
    // A newer one corrects them all.
    await importDocument(deps, { name: "2027.pdf", bytes: statement("November 30, 2027", { 2023: "$71,000", 2024: "$101,000" }) });
    expect(await record()).toEqual([[2021, 48_000, 48_000], [2022, 60_000, 60_000], [2023, 71_000, 71_000], [2024, 101_000, 101_000]]);
  });

  it("fills the Plan from stubs and the statement", async () => {
    await importDocument(deps, { name: "ssa.pdf", bytes: pdf(SSA) });
    const sep = stub({ date: "09/30/2026", regular: "4,000.00", regularYtd: "36,000.00", fed: "400.00-", fedYtd: "3,600.00-", net: "2,844.00", adv: "000000100", taxableYtd: "33,750.00" });
    await importDocument(deps, { name: "sep.pdf", bytes: pdf(sep) });
    await importDocument(deps, { name: "oct.pdf", bytes: pdf(STUB_OCT) });
    const today = "2026-11-05";
    const years = await payrollYears(deps.db, today);
    expect(years).toHaveLength(1);
    const y = years[0]!;
    expect(y.frequency).toBe("monthly");
    expect(y.remaining_pay_dates).toEqual(["2026-11-30", "2026-12-31"]);
    const { earner, check } = earnerFromPayroll(y, 1995);
    expect(earner.regularPay).toEqual({ toDateCents: 4_000_000, restOfYearCents: 800_000 });
    expect(earner.traditional401k).toEqual({ toDateCents: 200_000, restOfYearCents: 40_000 });
    expect(earner.federalWithholdingToDateCents).toBe(400_000);
    expect(earner.restOfYearRegularWithholdingCents).toBe(80_000);
    // 40,000 - 2,000 pre-tax 401(k) - 500 HSA = 37,500, as printed.
    expect(check).toMatch(/to the cent/);
    expect(savingsFromPayroll(years).savings).toMatchObject({ traditionalCents: 240_000 + 150_000, rothCents: 120_000, hsaCents: 60_000, taxableCents: 120_000 });

    const plan = await planInputs(deps.db, today);
    expect(plan.retirement.input.currentAge).toBe(31);
    expect(plan.retirement.sources.birthYear).toMatch(/Social Security Statement/);
    expect(plan.retirement.input.socialSecurity?.startAge).toBe(67);
    expect(plan.retirement.input.socialSecurity!.annualBenefitCents).toBeGreaterThan(0);
    expect(plan.tax.input?.earners[0]?.label).toBe("Alex");
    expect(plan.tax.input?.state).toBe("WA");
    expect(plan.tax.missing).toEqual([]);
  });
});

describe("a year of pay from odd stubs", () => {
  type Line = [kind: string, label: string, current: number | null, ytd: number | null];
  let deps: CoreDeps;
  let n = 0;
  beforeEach(async () => {
    deps = (await makeDeps(undefined)).deps;
    n = 0;
    await deps.db.run(
      `INSERT INTO documents (id, sha256, kind, person, title, original_name, stored_path, pages, bytes, status, imported_at)
       VALUES ('d', 'd', 'paystub', 'owner-1', 'Stubs', 'stubs.pdf', '', 1, 0, 'parsed', 'x')`,
    );
  });
  const add = async (date: string, lines: Line[]) => {
    const id = `p${++n}`;
    await deps.db.run(
      `INSERT INTO paychecks (id, document_id, stub_key, person, employer, pay_date, gross_cents, net_cents, created_at)
       VALUES (?, 'd', ?, 'owner-1', 'Contoso', ?, 0, 0, 'x')`,
      [id, id, date],
    );
    for (const [i, [kind, label, current, ytd]] of lines.entries()) {
      await deps.db.run("INSERT INTO paycheck_lines (paycheck_id, n, section, label, kind, current_cents, ytd_cents) VALUES (?, ?, 'x', ?, ?, ?, ?)", [id, i, label, kind, current, ytd]);
    }
  };
  const year = async (today: string) => (await payrollYears(deps.db, today))[0]!;
  const same = (kind: string, label: string, cents: number): Line => [kind, label, cents, cents];

  it("counts a one-time employer HSA deposit once, and one on every stub every payday", async () => {
    await add("2026-01-15", [same("regular", "Salary", 300_000), same("hsa_employer", "HSA Employer Seed", 100_000)]);
    const once = await year("2026-01-20");
    expect(once.remaining_pay_dates).toHaveLength(23);
    expect(once.full_year.hsa_employer).toBe(100_000);
    expect(once.full_year.regular).toBe(24 * 300_000);
    expect(savingsFromPayroll([once]).savings.hsaCents).toBe(100_000);
    expect(earnerFromPayroll(once, null).earner.hsaEmployer).toEqual({ toDateCents: 100_000, restOfYearCents: 0 });
  });

  it("repeats a deposit that the last two regular stubs both show, whatever it's called", async () => {
    await add("2026-01-15", [same("regular", "Salary", 300_000), same("hsa_employer", "HSA ER lump", 5_000)]);
    await add("2026-01-30", [["regular", "Salary", 300_000, 600_000], ["hsa_employer", "HSA ER lump", 5_000, 10_000]]);
    expect((await year("2026-02-01")).full_year.hsa_employer).toBe(24 * 5_000);
  });

  it("doesn't repeat a second lump sum months after the first", async () => {
    await add("2026-01-15", [same("regular", "Salary", 300_000), same("hsa_employer", "HSA ER lump", 50_000)]);
    await add("2026-01-30", [["regular", "Salary", 300_000, 600_000], ["hsa_employer", "HSA ER lump", null, 50_000]]);
    await add("2026-02-13", [["regular", "Salary", 300_000, 900_000], ["hsa_employer", "HSA ER lump", 50_000, 100_000]]);
    expect((await year("2026-02-14")).full_year.hsa_employer).toBe(100_000);
  });

  it("repeats an ordinary employer deposit from one stub, but not a one-time earning", async () => {
    await add("2026-01-15", [
      same("regular", "Salary", 300_000),
      same("hsa_employer", "HSA ER Contribution", 5_000),
      same("other_earnings", "Wellness lump sum", 20_000),
      same("other_earnings", "Phone stipend", 1_000),
    ]);
    const y = await year("2026-01-20");
    expect(y.full_year.hsa_employer).toBe(24 * 5_000);
    expect(y.full_year.other_earnings).toBe(20_000 + 24 * 1_000);
  });

  it("subtracts corrections and refunds instead of adding them", async () => {
    await add("2026-12-31", [
      same("regular", "Regular", 300_000),
      same("regular", "Regular", -50_000),
      same("401k_pretax", "401K Pre Tax", -30_000),
      same("401k_pretax", "401K Pre Tax refund", 10_000),
      same("federal_tax", "Federal Income Tax", -40_000),
      same("401k_match", "401K Employer Match", 15_000),
    ]);
    const y = await year("2026-12-31");
    expect(y.ytd).toEqual({ regular: 250_000, "401k_pretax": 20_000, federal_tax: 40_000, "401k_match": 15_000 });
    expect(y.per_period.regular).toBe(250_000);
  });

  it.each([["After-Tax Deductions"], ["Benefits"]])("leaves life insurance paid under %s out of taxable pay, and counts the employer's cover", async (section) => {
    const page = stub({ date: "12/31/2026", regular: "4,000.00", regularYtd: "96,000.00", fed: "400.00-", fedYtd: "9,600.00-", net: "2,844.00", adv: "000000103", taxableYtd: "91,320.00" })
      .replace("2,000.00-", "4,800.00-")
      .replace("Benefits".padEnd(20), section.padEnd(20))
      .replace("HSA EE Contribution", "Voluntary Life Ins ");
    const lines = [...parseStubPage(page)!.lines, { kind: lineKind("Group Term Life", "Other Benefits and Information"), label: "Group Term Life", current_cents: 500, ytd_cents: 12_000 }];
    expect(lines.find((l) => l.label === "Voluntary Life Ins")).toMatchObject({ section, current_cents: -5_000, ytd_cents: -50_000 });
    await add("2026-12-31", lines.map((l) => [l.kind, l.label, l.current_cents, l.ytd_cents]));
    // $96,000 less $4,800 of pre-tax 401(k), plus $120 for the employer's cover.
    const { input } = await taxDefaults(deps.db, "2026-12-31");
    expect(computeFederalTax(input!).income.wagesCents).toBe(9_132_000);
  });

  it("reads a stub that prints its deductions without a minus", async () => {
    await add("2026-12-31", [same("regular", "Regular", 300_000), same("401k_pretax", "401K", 30_000), same("federal_tax", "Federal Income Tax", 40_000)]);
    expect((await year("2026-12-31")).ytd).toEqual({ regular: 300_000, "401k_pretax": 30_000, federal_tax: 40_000 });
  });

  it("takes the pace from a stub without corrections when there is one", async () => {
    await add("2026-11-30", [same("regular", "Regular", 300_000)]);
    await add("2026-12-15", [["regular", "Regular", 300_000, 600_000], ["regular", "Regular", -50_000, -50_000]]);
    const y = await year("2026-12-16");
    expect(y).toMatchObject({ per_period_from: "2026-11-30", per_period: { regular: 300_000 }, ytd: { regular: 550_000 } });
  });

  it.each([["regular first", false], ["bonus first", true]])("keeps the bonus when two checks share a day (%s)", async (_, bonusFirst) => {
    const checks: Line[][] = [
      [["regular", "Salary", 300_000, 600_000], ["bonus", "Bonus", null, null]],
      [["bonus", "Bonus", 500_000, 500_000], ["regular", "Salary", null, 600_000]],
    ];
    await add("2026-01-15", [same("regular", "Salary", 300_000)]);
    for (const lines of bonusFirst ? checks.reverse() : checks) await add("2026-01-30", lines);
    const y = await year("2026-02-01");
    expect(y.ytd).toEqual({ regular: 600_000, bonus: 500_000 });
    expect(y.per_period).toEqual({ regular: 300_000 });
  });
});

describe("Social Security for someone who works past 62", () => {
  const earnings = Array.from({ length: 9 }, (_, i) => ({ year: 2017 + i, cents: 5_000_000 }));
  const estimate = (birthYear: number, stopWorkingAge: number) => estimateSocialSecurity({ birthYear, earnings, stopWorkingAge, claimAge: 67, thisYear: 2026 });

  it("counts every working year until the stop age", () => {
    // Nine years on record and 2026 to 2040 (they turn 70 in 2041).
    const to70 = estimate(1971, 70);
    expect(to70.yearsCounted).toBe(9 + 15);
    expect(to70.notes[0]).toMatch(/^15 more working years/);
    expect(to70.monthlyCents).toBeGreaterThan(estimate(1971, 62).monthlyCents);
  });

  it("finds the 40th credit in a year of work after 62", () => {
    expect(estimate(1960, 66)).toMatchObject({ eligible: false, creditsByStop: 36 });
    expect(estimate(1960, 67)).toMatchObject({ eligible: true, creditsByStop: 40 });
  });
});
