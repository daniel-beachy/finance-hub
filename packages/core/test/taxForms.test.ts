import { beforeEach, describe, expect, it } from "vitest";
import {
  type CoreDeps,
  capitalGainsForTax,
  type DocumentStore,
  importDocument,
  lossCarryover,
  manualTasks,
  resolvePerson,
  taxFormParser,
  taxFormsOverview,
  yearEndStatementParser,
} from "../src/index.ts";
import { makeDeps } from "./helpers.ts";

/*
 * Synthetic tax forms laid out the way `pdftotext -layout` prints a broker's
 * PDFs. Every name, number and account is made up.
 */

const col = (left: string, at: number, right: string) => left.padEnd(at) + right;

/** A plan's 1099-R: box labels with their amounts on the lines below, in the same columns. Repeated per copy. */
function form1099R(o: { gross: string; taxable: string; box5: string; code: string }): string {
  const copy = [
    "                              CORRECTED (if checked)                                                                                   Distributions From",
    col("PAYER'S TIN                                   RECIPIENT'S TIN", 95, "1 Gross distribution                  OMB No. 1545-0119"),
    col("00-0000000                                    xxx-xx-1234", 95, `             ${o.gross}`),
    col("", 130, "2025                                 Profit-Sharing Plans,"),
    col("PAYER'S name, street address, city, state, and ZIP code", 95, "2a Taxable amount"),
    col("EXAMPLE RECORDKEEPER", 95, `           ${o.taxable}                    Form 1099-R`),
    "",
    col("00000                  1-800-555-0100", 95, "3 Capital gain (included in box 2a)   4 Federal income tax withheld"),
    col("EXAMPLE CO", 95, "                         $0.00                                 $0.00"),
    col("RECIPIENT'S name, street address (including apt. no.), city, state, and ZIP code", 95, "5 Employee contrib/desig Roth         6 Net unrealized appreciation"),
    col("eDelivery", 95, "  contrib or insurance premiums         in employer's securities"),
    col("", 95, `           ${o.box5}                                         $0.00`),
    col("       ALEX SAMPLE", 95, "7 Distribution code(s)   IRA/SEP/     8 Other"),
    col("       12 MAIN ST", 95, "                         SIMPLE"),
    col("       ANYTOWN, ST 00000", 95, `     ${o.code}                                                         $0.00`),
    "Form 1099-R                                                         Department of the Treasury - Internal Revenue Service",
  ].join("\n");
  return `${copy}\n${copy.replace("Copy B", "Copy C")}`;
}

const ROTH_5498 = [
  "                                                                          2025 Form 5498 IRA Contribution Information",
  "   EXAMPLE BROKERAGE LLC                                                  Account No.             Participant TIN              Page",
  "                                                                           000-001111                 ***-**-1234              1 of 2",
  "                                    eDelivered",
  "   ALEX Q SAMPLE",
  "   12 MAIN ST",
  "Account Number               000-001111",
  " 1.IRA contributions...............................................................$0.00",
  " 5.Fair market value of account...................................................$50,000.00",
  " 7.IRA Type.........................................................................ROTH IRA",
  "10.Roth IRA contributions..........................................................$7,000.00",
].join("\n");

const HSA_5498 = [
  "                                                                                2025 Form 5498-SA Health Savings Account",
  "                                                                              Account No.           Participant TIN             Page",
  "                                                                               000-002222              ***-**-1234            1 of 2",
  "                                         eDelivered",
  "        ALEX Q SAMPLE",
  " 2 Total HSA Contributions made in 2025................................................. 8,000.00",
  " 3 Total HSA Contributions made in 2026 for 2025............................................ 0.00",
  " 5 Fair Market Value of HSA ........................................................... 12,000.00",
].join("\n");

/** A consolidated 1099 for a taxable account, with a short-term loss and a small long-term gain. */
function consolidated(o: { year: number; account: string; stRow: string; ltRow: string; dividends: string; qualified: string; adjusted?: [string, string] }): string {
  return [
    `         EXAMPLE BROKERAGE LLC                                                                         ${o.year} TAX REPORTING STATEMENT`,
    `         PO BOX 1                                                                                      ALEX Q SAMPLE                     Account No.     ${o.account}`,
    "                                                       eDelivered",
    "",
    "         ALEX Q SAMPLE",
    "         12 MAIN ST",
    `Form 1099-DIV *                                                                                       ${o.year} Dividends and Distributions`,
    `1a Total Ordinary Dividends ..........................................................${o.dividends}               6 Investment Expenses ...............0.00`,
    `1b Qualified Dividends ...............................................................${o.qualified}           7 Foreign Tax Paid..................1.25`,
    "2a Total Capital Gain Distributions ..................................................0.00",
    " 4 Federal Income Tax Withheld .......................................................0.00",
    " 5 Section 199A Dividends ............................................................0.00",
    `Form 1099-INT *                                                                                                  ${o.year} Interest Income`,
    "  1 Interest Income ....................................................................12.34",
    "  4 Federal Income Tax Withheld ........................................................0.00",
    `                                                                             Summary of ${o.year} Proceeds From Broker and Barter Exchange Transactions`,
    "    1099-B Section                                     Total Proceeds  Total Cost Basis  Market Discount  Wash Sales  Gain/Loss  Withheld",
    `    Short-term transactions for which basis is reported to the IRS        ${o.stRow}`,
    "    Short-term transactions for which basis is not reported to the IRS    0.00      0.00     0.00     0.00      0.00      0.00",
    `    Long-term transactions for which basis is reported to the IRS         ${o.ltRow}`,
    "    Long-term transactions for which basis is not reported to the IRS     0.00      0.00     0.00     0.00      0.00      0.00",
    " Short-term transactions for which basis is reported to the IRS --report on Form 8949 with Box A checked",
    ...(o.adjusted
      ? [
          `                                                                                       Short-Term Adjusted Realized Gain          ${o.adjusted[0]}`,
          `                                                                                       Short-Term Adjusted Realized Loss          ${o.adjusted[1]}`,
        ]
      : []),
  ].join("\n");
}

const TAXABLE_2025 = consolidated({ year: 2025, account: "X00-005555", stRow: "50,000.00   56,000.00   0.00   100.00   -6,000.00   0.00", ltRow: "2,000.00   1,800.00   0.00   0.00   200.00   0.00", dividends: "900.00", qualified: "850.00" });
const STOCK_2025 = consolidated({ year: 2025, account: "X00-006666", stRow: "10,000.00   9,000.00   0.00   0.00   1,000.00   0.00", ltRow: "0.00   0.00   0.00   0.00   0.00   0.00", dividends: "0.00", qualified: "0.00", adjusted: ["50.00", "-20.00"] });

const SUMMARY_2026 = [
  "﻿Description,Amount",
  ",",
  '>> Total Income,"$1,000.00",',
  'Ordinary dividends,"$1,000.00",',
  "Qualified dividends,$40.00,",
  "Capital gain distributions,$0.00,",
  "> Interest income,$0.50,",
  ">> Total Realized Gain/Loss,\" -$1,500.00\",",
  'Net Short-Term," $2,500.00",',
  'Net Long-Term," -$4,000.00",',
  "",
  "Date downloaded Nov-20-2026 9:35 p.m. ET",
].join("\n");

const YEAR_END = [
  "                                                                                                           2025 YEAR-END INVESTMENT REPORT",
  "                                     Envelope # ABC",
  "           ALEX Q SAMPLE",
  "Accounts Included in This Report",
  "4      EXAMPLE ACCOUNT ALEX Q SAMPLE - INDIVIDUAL TOD                                         X00-005555          $40,000.00          $90,000.00",
  "6      EXAMPLE ROTH IRA ALEX Q SAMPLE - ROTH INDIVIDUAL RETIREMENT                            000-001111           45,000.00            50,000.00",
  "Form(s) 1099 and Form(s) 5498, which will be sent under separate cover.",
].join("\n");

const parse = (text: string, name = "form.pdf") => {
  expect(taxFormParser.detect(text, name)).toBe(true);
  return taxFormParser.parse(text.split("\f"), name);
};

describe("tax forms", () => {
  it("reads a plan 1099-R from the columns under each box, and its distribution code", () => {
    const d = parse(form1099R({ gross: "$20,000.00", taxable: "$4,000.00", box5: "$16,000.00", code: "G" }), "2025-PLAN-1099-R.pdf");
    expect(d.tax_form).toMatchObject({ form: "1099-R", tax_year: 2025, codes: ["G"], boxes: { gross: 2000000, taxable: 400000, capital_gain: 0, federal_withheld: 0, employee_contributions: 1600000 } });
    expect(d.person_name).toBe("ALEX SAMPLE");
    expect(d.title).toBe("1099-R 2025, Retirement plan: $20,000 (code G)");
  });

  it("reads a 5498 and a 5498-SA by their numbered lines", () => {
    const ira = parse(ROTH_5498);
    expect(ira.tax_form).toMatchObject({ form: "5498", tax_year: 2025, account_mask: "1111", account_label: "Roth IRA", boxes: { ira_contributions: 0, fair_market_value: 5000000, roth_contributions: 700000 } });
    const hsa = parse(HSA_5498);
    expect(hsa.tax_form).toMatchObject({ form: "5498-SA", account_mask: "2222", boxes: { hsa_contributions: 800000, hsa_contributions_next_year: 0, fair_market_value: 1200000 } });
    expect(hsa.person_name).toBe("ALEX Q SAMPLE");
  });

  it("reads a consolidated 1099: dividends, interest, the 1099-B summary and stock plan adjusted gains", () => {
    const t = parse(TAXABLE_2025);
    expect(t.tax_form!.boxes).toMatchObject({ ordinary_dividends: 90000, qualified_dividends: 85000, foreign_tax: 125, interest: 1234, proceeds: 5200000, cost_basis: 5780000, wash_sale_disallowed: 10000, short_term_gain: -600000, long_term_gain: 20000 });
    expect(t.tax_form!.account_mask).toBe("5555");
    const s = parse(STOCK_2025);
    expect(s.tax_form!.boxes).toMatchObject({ short_term_gain: 100000, short_term_gain_adjusted: 3000 });
  });

  it("reads a tax summary CSV as the year so far, negatives with a space inside the quotes", () => {
    const d = parse(SUMMARY_2026, "Tax_Summary_2026_Account_X00005555.csv");
    expect(d.tax_form).toMatchObject({ form: "tax_summary", tax_year: 2026, account_mask: "5555", year_to_date: true, as_of: "2026-11-20", boxes: { ordinary_dividends: 100000, qualified_dividends: 4000, interest: 50, short_term_gain: 250000, long_term_gain: -400000 } });
  });

  it("keeps a year-end report as a statement with each account's values, not as the forms it mentions", () => {
    expect(taxFormParser.detect(YEAR_END, "Statement.pdf")).toBe(false);
    const d = yearEndStatementParser.parse([YEAR_END], "Statement.pdf");
    expect(d.kind).toBe("brokerage_statement");
    expect(d.data).toEqual({ accounts: [
      { name: "EXAMPLE ACCOUNT ALEX Q SAMPLE - INDIVIDUAL TOD", mask: "5555", beginning_cents: 4000000, ending_cents: 9000000 },
      { name: "EXAMPLE ROTH IRA ALEX Q SAMPLE - ROTH INDIVIDUAL RETIREMENT", mask: "1111", beginning_cents: 4500000, ending_cents: 5000000 },
    ] });
  });

  it("works the Schedule D carryover worksheet", () => {
    // A short-term loss, part of it absorbed by a long-term gain and the $3,000 deduction.
    expect(lossCarryover({ short_term_cents: -812345, long_term_cents: 34567 }, 300000)).toEqual({ short_term_cents: -477778, long_term_cents: 0 });
    // A long-term loss with a short-term gain: the gain soaks up part of it first.
    expect(lossCarryover({ short_term_cents: 100000, long_term_cents: -900000 }, 300000)).toEqual({ short_term_cents: 0, long_term_cents: -500000 });
    // Both losses: short-term uses the deduction first.
    expect(lossCarryover({ short_term_cents: -200000, long_term_cents: -400000 }, 300000)).toEqual({ short_term_cents: 0, long_term_cents: -300000 });
    expect(lossCarryover({ short_term_cents: -100000, long_term_cents: 200000 }, 300000)).toEqual({ short_term_cents: 0, long_term_cents: 0 });
  });

  describe("importing", () => {
    let deps: CoreDeps;
    const pdf = (text: string) => new TextEncoder().encode(`%PDF-1.4\n${text}`);
    beforeEach(async () => {
      ({ deps } = await makeDeps(undefined));
      const files = new Map<string, Uint8Array>();
      const store: DocumentStore = {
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
      deps.documents = store;
      const now = "2026-01-01T00:00:00Z";
      await deps.db.run("INSERT INTO connections (id, source, institution_name, created_at) VALUES ('c1', 'file', 'Example Brokerage', ?)", [now]);
      await deps.db.run(
        "INSERT INTO accounts (id, connection_id, owner_id, name, mask, type, subtype, tax_treatment, feed, created_at) VALUES ('t', 'c1', 'owner-1', 'Individual', '5555', 'investment', 'brokerage', 'taxable', 'file', ?)",
        [now],
      );
    });

    it("files a middle-name variant under the same person, and matches an HSA form past a card with the same last four", async () => {
      const a = await resolvePerson(deps, "ALEX SAMPLE");
      expect(await resolvePerson(deps, "ALEX Q SAMPLE")).toBe(a);
      expect(await resolvePerson(deps, "JORDAN SAMPLE")).not.toBe(a);
      const now = "2026-01-01T00:00:00Z";
      await deps.db.run("INSERT INTO accounts (id, connection_id, owner_id, name, mask, type, subtype, tax_treatment, feed, created_at) VALUES ('card', 'c1', 'owner-1', 'Card', '2222', 'credit', 'credit card', 'none', 'file', ?)", [now]);
      await deps.db.run("INSERT INTO accounts (id, connection_id, owner_id, name, mask, type, subtype, tax_treatment, feed, created_at) VALUES ('h', 'c1', 'owner-1', 'HSA', '2222', 'investment', 'hsa', 'hsa', 'file', ?)", [now]);
      expect(await importDocument(deps, { name: "5498-SA.pdf", bytes: pdf(HSA_5498) })).toMatchObject({ tax_form: { account_id: "h" } });
    });

    it("matches forms to accounts, carries last year's loss into this year's gains, and keeps the tasks current", async () => {
      const a = await importDocument(deps, { name: "2025-TAXABLE-1099.pdf", bytes: pdf(TAXABLE_2025) });
      expect(a).toMatchObject({ status: "imported", kind: "1099", tax_form: { account_id: "t" } });
      await importDocument(deps, { name: "2025-STOCK-1099.pdf", bytes: pdf(STOCK_2025) });
      await importDocument(deps, { name: "Tax_Summary_2026_Account_X00005555.csv", bytes: new TextEncoder().encode(SUMMARY_2026) });

      // 2025: -6,000 + 30 short-term, +200 long-term = -5,770; $3,000 deducted; 2,770 short-term carries.
      const g = await capitalGainsForTax(deps.db, 2026, 300000);
      expect(g).toMatchObject({ short_term_cents: 250000 - 277000, long_term_cents: -400000 });
      expect(g!.source).toContain("Carried in from 2025: a $2,770 short-term loss");

      // ESPP discount on the stubs comes out of the summary's gain, which used the purchase price as basis.
      const adjusted = await capitalGainsForTax(deps.db, 2026, 300000, 120000);
      expect(adjusted).toMatchObject({ short_term_cents: 250000 - 120000 - 277000, long_term_cents: -400000 });
      expect(adjusted!.source).toContain("Less $1,200 of ESPP discount already taxed as pay");

      const overview = await taxFormsOverview(deps.db, "2026-11-25");
      expect(overview.forms).toHaveLength(3);
      expect(overview.capital_gains.map((y) => [y.year, y.final])).toEqual([[2026, false], [2025, true]]);

      const tasks = await manualTasks(deps.db, "2026-11-25");
      expect(tasks.find((t) => t.id === "tax_forms")).toMatchObject({ status: "ok", next_due: "2027-02-20" });
      expect(tasks.find((t) => t.id === "tax_summary")).toMatchObject({ status: "ok" });
      // A sale after the summary's date makes a new summary due.
      await deps.db.run("INSERT INTO investment_transactions (id, account_id, external_id, date, type, subtype, amount_cents) VALUES ('s1', 't', 'x1', '2026-11-22', 'sell', 'sell', 100000)");
      expect((await manualTasks(deps.db, "2026-11-25")).find((t) => t.id === "tax_summary")).toMatchObject({ status: "due", due_since: "2026-11-22" });
      // Next February the 2026 forms are expected.
      expect((await manualTasks(deps.db, "2027-02-21")).find((t) => t.id === "tax_forms")).toMatchObject({ status: "due", due_since: "2027-02-20" });
    });
  });
});
