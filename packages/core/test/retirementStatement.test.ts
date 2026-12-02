import { beforeEach, describe, expect, it } from "vitest";
import {
  type CoreDeps,
  contributions,
  type DocumentStore,
  allocation,
  importDocument,
  manualTasks,
  parseRetirementStatement,
  setTaxSplit,
  statementSpan,
} from "../src/index.ts";
import { makeDeps } from "./helpers.ts";

/**
 * A synthetic plan statement laid out the way `pdftotext -layout` prints a
 * browser-printed NetBenefits "Statement Details" page. Every name and number
 * is made up. Source names wrap around their numbers, and one wraps across a
 * page break, as the real layout does.
 */
function statement(o: { start: string; end: string; period: string[]; balance: string[]; summary: [string, string][]; rate: string }): string {
  const pad = (s: string) => " ".repeat(34) + s;
  const nums = (i: number) => `${o.period[i]!.padStart(12)}  ${"$9,999.00".padStart(14)}   100%   ${o.balance[i]!.padStart(14)}  ${o.balance[i]!.padStart(14)}`;
  const page1 = [
    "Fidelity NetBenefits - Statement Details                                                     10/2/26, 9:15 AM",
    "",
    pad("Statement Details"),
    "",
    pad("Example Co"),
    pad("                                       Retirement Savings Statement"),
    pad("Example Co Retirement 401(k) Plan"),
    "",
    pad("ALEX Q SAMPLE                                    Customer Service: (800) 555-0100"),
    pad("12 MAIN ST                                       Example Recordkeeper"),
    "",
    pad(`Your Account Summary                         Statement Period: ${o.start} to ${o.end}`),
    "",
    ...o.summary.map(([label, amount]) => pad(`${label.padEnd(60)}${amount}`)),
    "",
    pad("  Your Personal Rate of Return"),
    pad(`  This Period                                ${o.rate}`),
    "",
    pad(`Market Value of Your Account                 Statement Period: ${o.start} to ${o.end}`),
    pad("Investment"),
    pad("Bond                                                          $1,000.00     $1,200.00"),
    pad("Example Total"),
    pad("Bond Index        10.000     11.000     $100.00   $109.09     $1,000.00     $1,200.00"),
    pad("Stock                                                         $9,000.00    $10,000.00"),
    pad("Large Cap"),
    pad("Example 500"),
    pad("Index Trust       90.000     95.000     $100.00   $105.26     $9,000.00    $10,000.00"),
    "",
    pad(`Your Contribution Summary                    Statement Period: ${o.start} to ${o.end}`),
    "",
    pad("                 Period to   Inception to   Vested Total Account   Total Vested"),
    pad("Contributions"),
    pad("                      date           Date  Percent      Balance        Balance"),
    "",
    pad("Employee"),
    pad(`         ${nums(0)}`),
    pad("Pre-Tax"),
    "",
    pad("Employer"),
    pad(`         ${nums(1)}`),
    pad("Match"),
    "",
    pad(`Rollover ${nums(2)}`),
    "",
    pad("Employee"),
    pad(`         ${nums(3)}`),
    pad("After-Tax"),
    "",
    pad("Employee"),
    pad(`         ${nums(4)}`),
    pad("Roth"),
    "",
    pad("Roth in-"),
    pad(`Plan     ${nums(5)}`),
    pad("Conversion"),
    "",
    pad("Roth IPC"),
    "",
    "https://example.invalid/statement/detail                                                    Page 1 of 2",
  ].join("\n");
  const page2 = [
    "Fidelity NetBenefits - Statement Details                                                     10/2/26, 9:15 AM",
    "",
    pad(`ER       ${nums(6)}`),
    "",
    pad(`Your Account Activity                        Statement Period: ${o.start} to ${o.end}`),
    "",
    "https://example.invalid/statement/detail                                                    Page 2 of 2",
  ].join("\n");
  return `${page1}\f${page2}`;
}

const YTD = statement({
  start: "01/01/2026",
  end: "09/30/2026",
  period: ["$2,000.00", "$3,000.00", "$0.00", "$8,000.00", "$5,500.00", "$0.00", "$0.00"],
  balance: ["$1,000.00", "$2,000.00", "$0.00", "$0.00", "$3,200.00", "$4,000.00", "$1,000.00"],
  summary: [
    ["Beginning Balance", "$1,000.00"],
    ["Your Contributions", "$15,500.00"],
    ["Employer Contributions", "$3,000.00"],
    ["Withdrawals", "-$10.00"],
    ["Change on Market Value", "-$8,290.00"],
    ["Ending Balance", "$11,200.00"],
    ["Vested Balance", "$11,200.00"],
  ],
  rate: "4.5%",
});

const Q2 = statement({
  start: "04/01/2026",
  end: "06/30/2026",
  period: ["$700.00", "$1,000.00", "$0.00", "$2,500.00", "$1,800.00", "$0.00", "$0.00"],
  balance: ["$900.00", "$1,500.00", "$0.00", "$0.00", "$2,000.00", "$3,000.00", "$600.00"],
  summary: [
    ["Beginning Balance", "$5,000.00"],
    ["Ending Balance", "$8,000.00"],
  ],
  rate: "-1.2%",
});

function memoryStore(): DocumentStore {
  const files = new Map<string, Uint8Array>();
  return {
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

describe("retirement plan statement", () => {
  it("reads the summary, funds, and sources split around their numbers and across a page", () => {
    const s = parseRetirementStatement(YTD.split("\f"));
    expect(s.plan).toBe("Example Co Retirement 401(k) Plan");
    expect(s.person_name).toBe("ALEX Q SAMPLE");
    expect([s.period_start, s.period_end]).toEqual(["2026-01-01", "2026-09-30"]);
    expect(s.summary).toMatchObject({ beginning: 100000, employee: 1550000, employer: 300000, withdrawals: -1000, ending: 1120000 });
    expect(s.rate_of_return_pct).toBe(4.5);
    expect(s.sources.map((x) => [x.name, x.treatment, x.kind])).toEqual([
      ["Employee Pre-Tax", "traditional", "deferral"],
      ["Employer Match", "traditional", "employer"],
      ["Rollover", "traditional", "rollover"],
      ["Employee After-Tax", "after_tax", "after_tax"],
      ["Employee Roth", "roth", "deferral"],
      ["Roth in-Plan Conversion", "roth", "conversion"],
      ["Roth IPC ER", "roth", "conversion"],
    ]);
    expect(s.sources[4]).toMatchObject({ period_cents: 550000, inception_cents: 999900, balance_cents: 320000, vested_pct: 100 });
    expect(s.investments.map((f) => [f.name, f.shares_end, f.value_end_cents])).toEqual([
      ["Example Total Bond Index", 11, 120000],
      ["Example 500 Index Trust", 95, 1000000],
    ]);
  });

  it("names the span a statement covers", () => {
    expect(statementSpan("2026-07-01", "2026-09-30")).toBe("Q3 2026");
    expect(statementSpan("2026-10-01", "2026-12-31")).toBe("Q4 2026");
    expect(statementSpan("2026-01-01", "2026-11-30")).toBe("2026 to date");
    expect(statementSpan("2025-01-01", "2025-12-31")).toBe("2025");
    expect(statementSpan("2016-12-01", "2026-11-30")).toBe("since 2016");
  });

  describe("importing", () => {
    let deps: CoreDeps;
    beforeEach(async () => {
      ({ deps } = await makeDeps(undefined));
      deps.documents = memoryStore();
      const now = "2026-01-01T00:00:00Z";
      await deps.db.run("INSERT INTO connections (id, source, institution_name, created_at) VALUES ('c1', 'file', 'Example Recordkeeper', ?)", [now]);
      await deps.db.run(
        "INSERT INTO accounts (id, connection_id, owner_id, name, mask, type, subtype, tax_treatment, feed, created_at) VALUES ('k', 'c1', 'owner-1', 'EXAMPLE CO RETIREMENT 401(K) PLAN', '0001', 'investment', '401k', 'traditional', 'file', ?)",
        [now],
      );
      await deps.db.run("INSERT INTO balances (account_id, as_of, current_cents, source) VALUES ('k', '2026-10-01', 1130000, 'file')");
    });

    it("matches the plan account, sets its Roth and pre-tax split from the newest statement, and leaves a newer hand-set split", async () => {
      const q2 = await importDocument(deps, { name: "q2.pdf", bytes: pdf(Q2) });
      expect(q2).toMatchObject({ status: "imported", kind: "brokerage_statement", title: "401(k) statement, Q2 2026", plan_statement: { account_id: "k", split_set: true } });
      const ytd = await importDocument(deps, { name: "ytd.pdf", bytes: pdf(YTD) });
      expect(ytd).toMatchObject({ title: "401(k) statement, 2026 to date", plan_statement: { account_id: "k", split_set: true } });

      const inv = await allocation(deps.db);
      const k = inv.accounts.find((a) => a.id === "k")!;
      // Roth 3,200 + 4,000 + 1,000; pre-tax 1,000 + 2,000 (after-tax money counts as pre-tax).
      expect(k.tax_split).toEqual({ as_of: "2026-09-30", parts: { roth: 820000, traditional: 300000 } });
      expect(k.plan_statement).toMatchObject({ period_end: "2026-09-30", period_start: "2026-01-01", rate_of_return_pct: 4.5 });
      expect(k.plan_statement!.sources.map((x) => x.name)).toEqual(["Employee Pre-Tax", "Employer Match", "Employee Roth", "Roth in-Plan Conversion", "Roth IPC ER"]);

      // The quarterly task is done until the next quarter.
      const task = (await manualTasks(deps.db, "2026-11-10")).find((t) => t.id === "401k_split")!;
      expect(task.status).toBe("ok");

      // An older statement imported later doesn't replace a newer split, nor does a statement older than a split set by hand.
      await setTaxSplit(deps, "k", { roth_cents: 1, traditional_cents: 1, as_of: "2026-10-15" });
      const again = await importDocument(deps, { name: "ytd2.pdf", bytes: pdf(YTD.replace("4.5%", "4.6%")) });
      expect(again).toMatchObject({ plan_statement: { split_set: false } });
    });

    it("splits the year's 401(k) money into deferrals against their own limit", async () => {
      await importDocument(deps, { name: "ytd.pdf", bytes: pdf(YTD) });
      const lines = await contributions(deps.db, 2026);
      const k = lines.find((l) => l.kind === "401k")!;
      // No feed contributions here, so the statement's additions stand in: 2,000 + 3,000 + 8,000 + 5,500.
      expect(k.cents).toBe(1850000);
      expect(k.deferral).toMatchObject({ cents: 750000, as_of: "2026-09-30" });
      expect(k.deferral!.limit_cents).toBeGreaterThan(2000000);
      expect(k.deferral!.by_source.map((x) => x.name)).toEqual(["Employee Pre-Tax", "Employer Match", "Employee After-Tax", "Employee Roth"]);
    });
  });
});
