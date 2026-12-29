import { beforeEach, describe, expect, it } from "vitest";
import { type CoreDeps, type DocumentStore, type FlowView, generateDemoData, importDocument, manualTasks, spendingBreakdown, taxFormParser, updateTransaction } from "../src/index.ts";
import { makeDeps } from "./helpers.ts";

/* Every name and number here is made up. */

const total = (items: { cents: number }[]) => items.reduce((n, i) => n + i.cents, 0);
const get = (v: FlowView | null, side: "sources" | "direct" | "bank", key: string) => v?.[side].find((i) => i.key === key)?.cents;
const balanced = (v: FlowView | null) => {
  expect(v).not.toBeNull();
  expect(total(v!.sources)).toBe(total(v!.direct) + total(v!.bank));
  expect([...v!.sources, ...v!.direct, ...v!.bank].every((i) => i.cents > 0)).toBe(true);
};

type Line = [kind: string, label: string, cents: number];
/** Regular pay of $5,000 that nets $3,200, with $200 of match on top. */
const STUB: Line[] = [
  ["regular", "Base Salary", 500_000],
  ["federal_tax", "Federal Income Tax", -80_000],
  ["ss_tax", "Social Security Tax", -31_000],
  ["medicare_tax", "Medicare Tax", -7_000],
  ["401k_pretax", "401K Pre Tax", -40_000],
  ["hsa", "HSA", -10_000],
  ["espp", "ESPP", -12_000],
  ["401k_match", "401K Employer Match", 20_000],
  ["net", "Net Pay", 320_000],
];

let deps: CoreDeps;
let n = 0;

async function tx(date: string, cents: number, category: string, account = "acct"): Promise<string> {
  const id = `t${++n}`;
  await deps.db.run(
    `INSERT INTO transactions (id, external_id, account_id, posted_date, amount_cents, description_raw, category_id, category_source, source, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'TEST', ?, 'manual', 'file', 'x', 'x')`,
    [id, id, account, date, cents, category],
  );
  return id;
}

async function stub(date: string, lines: Line[], transactionId: string | null): Promise<void> {
  const id = `p${++n}`;
  const net = lines.find((l) => l[0] === "net")![2];
  await deps.db.run(
    "INSERT INTO paychecks (id, document_id, stub_key, person, employer, pay_date, gross_cents, net_cents, transaction_id, created_at) VALUES (?, 'doc', ?, 'owner-1', 'Example Co', ?, 0, ?, ?, 'x')",
    [id, id, date, net, transactionId],
  );
  for (const [i, [kind, label, cents]] of lines.entries()) {
    await deps.db.run("INSERT INTO paycheck_lines (paycheck_id, n, section, label, kind, current_cents) VALUES (?, ?, 'S', ?, ?, ?)", [id, i, label, kind, cents]);
  }
}

const year = async (y = 2025) => (await spendingBreakdown(deps.db, `${y}-01-01`, `${y}-12-31`)).flow;

beforeEach(async () => {
  ({ deps } = await makeDeps(undefined));
  await deps.db.run("INSERT INTO documents (id, sha256, kind, title, original_name, stored_path, bytes, status, imported_at) VALUES ('doc', 'x', 'paystub', 'Stub', 'a.pdf', 'a', 1, 'parsed', 'x')");
  await deps.db.run("INSERT INTO accounts (id, name, type, subtype, owner_id, feed, created_at) VALUES ('acct', 'Checking', 'depository', 'checking', 'owner-1', 'file', 'x')");
});

describe("money flow", () => {
  it("shows pay before deductions, with the deposit counted once", async () => {
    const deposit = await tx("2025-06-13", 320_000, "income.paycheck");
    await stub("2025-06-13", STUB, deposit);
    await tx("2025-06-20", -100_000, "housing.rent");
    await tx("2025-06-30", 500, "income.interest");
    const flow = await year();
    balanced(flow.take_home);
    balanced(flow.full);
    expect(flow.take_home.total_cents).toBe(320_500);
    // $5,000 of pay, the $200 match and $5 of interest.
    expect(flow.full!.total_cents).toBe(520_500);
    expect(get(flow.full, "sources", "income.paycheck")).toBeUndefined();
    expect(get(flow.full, "direct", "federal")).toBe(80_000);
    expect(get(flow.full, "direct", "payroll_tax")).toBe(38_000);
    expect(get(flow.full, "direct", "401k")).toBe(60_000);
    expect(get(flow.full, "direct", "other_deductions")).toBeUndefined();
    // Both views agree on what was saved in the bank.
    expect(get(flow.full, "bank", "saved")).toBe(220_500);
    expect(get(flow.take_home, "bank", "saved")).toBe(220_500);
  });

  it("counts vested stock as pay, less the shares sold for tax", async () => {
    const lines: Line[] = [...STUB.filter((l) => l[0] !== "federal_tax"), ["federal_tax", "Federal Income Tax", -102_000], ["stock", "Stock Award Income", 100_000], ["offset", "Stock Award Income Offset", -100_000], ["offset", "Stock Award Taxes Offset", 22_000]];
    await stub("2025-06-13", lines, await tx("2025-06-13", 320_000, "income.paycheck"));
    const { full } = await year();
    balanced(full);
    expect(get(full, "sources", "stock")).toBe(100_000);
    expect(get(full, "direct", "stock_kept")).toBe(78_000);
    expect(get(full, "bank", "saved")).toBe(320_000);
    expect(get(full, "direct", "other_deductions")).toBeUndefined();
  });

  it("keeps a deduction it doesn't recognize, so the stub still adds up", async () => {
    await stub("2025-06-13", [...STUB.filter((l) => l[0] !== "net"), ["other_deduction", "Parking", -5_000], ["net", "Net Pay", 315_000]], await tx("2025-06-13", 315_000, "income.paycheck"));
    const { full } = await year();
    balanced(full);
    expect(get(full, "direct", "other_deductions")).toBe(5_000);
  });

  it("says which pay came before the bank data, and which has no stub", async () => {
    await stub("2025-02-14", STUB, null);
    await tx("2025-06-01", 100, "income.interest");
    await stub("2025-06-13", STUB, await tx("2025-06-13", 320_000, "income.paycheck"));
    await tx("2025-06-30", 300_000, "income.paycheck");
    const flow = await year();
    balanced(flow.full);
    expect(get(flow.full, "direct", "before")).toBe(320_000);
    expect(get(flow.full, "sources", "income.paycheck")).toBe(300_000);
    expect(get(flow.full, "bank", "saved")).toBe(620_100);
    expect(flow.notes.join(" ")).toContain("Jun 30 shows only take-home pay");
    expect(flow.notes.join(" ")).toContain("$3,200 of take-home pay came before Jun 1");
  });

  it("falls back to take-home pay for a period with no stubs", async () => {
    await tx("2025-06-13", 320_000, "income.paycheck");
    expect(await year()).toMatchObject({ full: null, has_stubs: false });
    await stub("2024-06-13", STUB, null);
    expect(await year()).toMatchObject({ full: null, has_stubs: true });
  });

  it("balances when a category has more refunds than charges, and when spending beats income", async () => {
    await tx("2025-06-13", 500_000, "income.paycheck");
    await tx("2025-06-14", -300_000, "food.groceries");
    await tx("2025-06-15", 50_000, "travel.flights");
    let flow = await year();
    balanced(flow.take_home);
    expect(get(flow.take_home, "sources", "refund:travel.flights")).toBe(50_000);
    expect(get(flow.take_home, "bank", "saved")).toBe(250_000);
    await tx("2025-06-16", -400_000, "travel.lodging");
    flow = await year();
    balanced(flow.take_home);
    expect(get(flow.take_home, "sources", "savings")).toBe(150_000);
  });

  it("balances every month and year of the demo household", async () => {
    ({ deps } = await makeDeps(undefined));
    await generateDemoData(deps.db);
    for (const [from, to] of [["2025-01-01", "2025-12-31"], ["2026-01-01", "2026-12-31"], ["2026-09-01", "2026-09-30"], ["2026-10-01", "2026-10-31"]] as const) {
      const s = await spendingBreakdown(deps.db, from, to);
      balanced(s.flow.take_home);
      balanced(s.flow.full);
      expect(get(s.flow.full, "direct", "other_deductions")).toBeUndefined();
      const saved = (v: FlowView | null) => (get(v, "bank", "saved") ?? 0) - (get(v, "sources", "savings") ?? 0);
      expect(saved(s.flow.take_home)).toBe(s.income_cents - s.spending_cents);
      expect(saved(s.flow.full)).toBe(saved(s.flow.take_home));
    }
  });
});

/** Form 1040 as `pdftotext -layout` prints it: the line's words, dot leaders, the line number, then whole dollars. */
function form1040(o: { year?: number; tax: string; payments: string; over?: string; owed?: string; mark?: string }): string {
  return [
    `Form 1040   U.S. Individual Income Tax Return   ${o.year ?? 2025}   OMB No. 1545-0074   IRS Use Only`,
    o.mark ?? "",
    "Your first name and middle initial        Last name                  Your social security number",
    "ALEX Q                                    SAMPLE                     000 00 0000",
    "   11a  Subtract line 10 from line 9. This is your adjusted gross income  .  .  .  .  .   11a        120,000.",
    "   15   Subtract line 14 from line 11b. If zero or less, enter -0-. This is your taxable income  .  .   15    88,500.",
    `   24   Add lines 22 and 23. This is your total tax   .  .  .  .  .  .  .  .  .  .  .   24        ${o.tax}`,
    `   33   Add lines 25d, 26, and 32. These are your total payments   .  .  .  .  .  .   33     ${o.payments}`,
    `   34   If line 33 is more than line 24, subtract line 24 from line 33. This is the amount you overpaid  .  .   34   ${o.over ?? ""}`,
    `   35a  Amount of line 34 you want refunded to you. If Form 8888 is attached, check here  .  .  .   35a   ${o.over ?? ""}`,
    `   37   Subtract line 33 from line 24. This is the amount you owe.  .  .  .  .  .   37   ${o.owed ?? ""}`,
    "Copy of Form 1099-R attached. 1 Gross distribution",
  ].join("\n");
}

describe("a filed return", () => {
  const add = (text: string, name = "return.pdf") => {
    const store: DocumentStore = { save: async (p) => p, read: async () => new Uint8Array(), pages: async () => [text] };
    return importDocument({ ...deps, documents: store }, { name, bytes: new TextEncoder().encode(text) });
  };

  it("reads the lines that matter, and leaves drafts and bad readings alone", () => {
    const text = form1040({ tax: "10,300.", payments: "12,000.", over: "1,700." });
    expect(taxFormParser.detect(text, "x.pdf")).toBe(true);
    const doc = taxFormParser.parse([text], "x.pdf");
    expect(doc).toMatchObject({ kind: "tax_return", title: "Federal tax return 2025", year: 2025, person_name: null });
    expect(doc.tax_form!.boxes).toEqual({ adjusted_gross_income: 12_000_000, taxable_income: 8_850_000, total_tax: 1_030_000, total_payments: 1_200_000, overpaid: 170_000, refund: 170_000 });
    expect(taxFormParser.detect(form1040({ tax: "10,300.", payments: "12,000.", mark: "DO NOT FILE" }), "x.pdf")).toBe(false);
    expect(taxFormParser.detect(form1040({ tax: "", payments: "" }), "x.pdf")).toBe(false);
    expect(() => taxFormParser.parse([form1040({ tax: "10,300.", payments: "12,000.", over: "900." })], "x.pdf")).toThrow(/don't add up/);
  });

  it("puts the actual tax in the year it belongs to, and the refund with it", async () => {
    await stub("2025-06-13", STUB, await tx("2025-06-13", 320_000, "income.paycheck"));
    await tx("2026-03-10", 25_000, "income.refunds");
    await stub("2026-06-12", STUB, await tx("2026-06-12", 320_000, "income.paycheck"));
    expect((await year()).notes.join(" ")).toContain("Taxes are what was withheld");
    expect(await add(form1040({ tax: "550.", payments: "800.", over: "250." }))).toMatchObject({ status: "imported", kind: "tax_return" });
    const filed = await year();
    balanced(filed.full);
    expect(get(filed.full, "direct", "federal")).toBe(55_000);
    expect(get(filed.full, "direct", "tax_refund")).toBe(25_000);
    expect(get(filed.full, "bank", "saved")).toBe(320_000);
    const next = await year(2026);
    balanced(next.full);
    expect(get(next.full, "sources", "income.refunds")).toBeUndefined();
    expect(next.notes.join(" ")).toContain("belongs to 2025");
  });

  it("leaves out an earlier year's refund or payment wherever it is filed, and says so only then", async () => {
    await stub("2025-06-13", STUB, await tx("2025-06-13", 320_000, "income.paycheck"));
    await stub("2026-06-12", STUB, await tx("2026-06-12", 320_000, "income.paycheck"));
    await add(form1040({ tax: "550.", payments: "800.", over: "250." }));
    // No refund seen yet: nothing to leave out, and nothing said.
    expect((await year(2026)).notes.join(" ")).not.toContain("belongs to 2025");
    // Filed under Taxes next to an estimated payment for 2026, more or less than it.
    await tx("2026-03-10", 25_000, "financial.taxes");
    const estimate = await tx("2026-04-15", -80_000, "financial.taxes");
    for (const paid of [80_000, 10_000]) {
      await deps.db.run("UPDATE transactions SET amount_cents = ? WHERE id = ?", [-paid, estimate]);
      const flow = await year(2026);
      balanced(flow.full);
      expect(flow.notes.join(" ")).toContain("The $250 refund on Mar 10 belongs to 2025, so it's left out here.");
      expect(get(flow.full, "sources", "refund:financial.taxes")).toBeUndefined();
      expect(get(flow.full, "bank", "financial")).toBe(paid);
      expect(get(flow.full, "bank", "saved")).toBe(320_000 - paid);
      // The take-home view is what the bank saw, refund and all.
      expect(get(flow.take_home, "bank", "saved")).toBe(320_000 + 25_000 - paid);
    }
  });

  it("counts tax still owed and estimated payments once", async () => {
    await stub("2025-06-13", STUB, await tx("2025-06-13", 320_000, "income.paycheck"));
    await tx("2025-09-15", -10_000, "financial.taxes");
    await tx("2025-09-16", -2_000, "financial.fees");
    await tx("2026-04-15", -30_000, "financial.taxes");
    await stub("2026-06-12", STUB, await tx("2026-06-12", 320_000, "income.paycheck"));
    // $800 withheld, $100 estimated, $50 withheld elsewhere: $950 paid, $300 owed.
    await add(form1040({ tax: "1,250.", payments: "950.", owed: "300." }));
    const { full } = await year();
    balanced(full);
    expect(get(full, "direct", "federal")).toBe(125_000);
    expect(get(full, "sources", "tax_owed")).toBe(30_000);
    expect(get(full, "sources", "tax_other")).toBe(5_000);
    expect(get(full, "bank", "financial")).toBe(2_000);
    expect(get(full, "bank", "saved")).toBe(308_000);
    const next = await year(2026);
    balanced(next.full);
    expect(get(next.full, "bank", "financial")).toBeUndefined();
  });

  it("asks for last year's return after April, until it's in", async () => {
    await stub("2025-06-13", STUB, null);
    const task = async (today: string) => (await manualTasks(deps.db, today)).find((t) => t.id === "tax_return");
    expect(await task("2026-02-01")).toMatchObject({ status: "ok", next_due: "2026-04-20" });
    expect(await task("2026-04-21")).toMatchObject({ status: "due" });
    await add(form1040({ tax: "550.", payments: "800.", over: "250." }));
    expect(await task("2026-04-21")).toMatchObject({ status: "ok" });
  });
});

describe("closing a charge in Review", () => {
  it("needs a note or a category when it has neither", async () => {
    const id = await tx("2025-06-13", -600, "uncategorized.uncategorized");
    await expect(updateTransaction(deps, id, { reviewed: true }, "user")).rejects.toThrow(/no category yet/);
    await updateTransaction(deps, id, { note: "coffee", reviewed: true, for_claude: true }, "user");
    const filed = await tx("2025-06-14", -600, "food.coffee");
    await updateTransaction(deps, filed, { reviewed: true }, "user");
    expect((await deps.db.all<{ n: number }>("SELECT COUNT(*) AS n FROM transactions WHERE reviewed_at IS NOT NULL"))[0]!.n).toBe(2);
  });
});
