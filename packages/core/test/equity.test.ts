import { beforeEach, describe, expect, it } from "vitest";
import {
  type CoreDeps,
  type DocumentStore,
  equityAlerts,
  deleteEquityGrant,
  equityView,
  excelDate,
  importDocument,
  manualTasks,
  parseStockAwards,
  readXlsx,
  saveEquityGrant,
  type Sheet,
  sheetsToPages,
  stockRoutine,
  undo,
} from "../src/index.ts";
import { makeDeps } from "./helpers.ts";

// Every name, ticker, account and number here is made up.

const TODAY = "2026-12-01";

const SUMMARY: Sheet = {
  name: "Award Summary",
  rows: [
    ["Awardee ID", "First Name", "Last Name", "Award ID", "Award Date", "Award Type", "Award Price", "Awarded", "Vested", "Unvested", "Expiration Date"],
    ["9999", "Alex", "Sample", "A100", "2025-03-01", "On-Hire", "0", "80", "20", "60", ""],
    ["9999", "Alex", "Sample", "A200", "2026-08-31", "FY26 Annual SA", "0", "40", "2", "38", ""],
  ],
};
const SCHEDULE: Sheet = {
  name: "Vest Schedules",
  rows: [
    ["Award ID", "Award Date", "Vest Date", "Vest Shares"],
    ["A100", "2025-03-01", "2026-06-01", "10"],
    ["A100", "2025-03-01", "2026-11-30", "10"],
    ["A100", "2025-03-01", "2027-05-31", "60"],
    ["A200", "2026-08-31", "2026-11-30", "2"],
    ["A200", "2026-08-31", "2027-02-28", "38"],
  ],
};
const TRANSACTIONS: Sheet = {
  name: "Transactions",
  rows: [
    [
      "Award ID", "Transaction Date", "Transaction Type", "Transaction Amt", "Fair Market Value", "Taxable Spread", "Federal Tax Amt",
      "Medicare Tax Amt", "Social Security Tax Amt", "US Other Tax Amt", "Total Taxes", "Shares For Taxes", "Net Shares", "SA Broker/Trustee Name",
    ],
    ["A100", "2026-06-01", "Vest", "10", "400.00", "4,000.00", "880.00", "58.00", "248.00", "14.00", "1,200.00", "3", "7", "Example Brokerage"],
    ["A100", "2026-11-30", "Vest", "10", "500.00", "5,000.00", "1,100.00", "72.50", "310.00", "17.50", "1,500.00", "3", "7", "Example Brokerage"],
    ["A200", "2026-11-30", "Vest", "2", "500.00", "1,000.00", "220.00", "14.50", "62.00", "3.50", "300.00", "0.6", "1.4", "Example Brokerage"],
  ],
};

/** Stands in for the server's unzip: the test "xlsx" is a zip header and the sheets as pages. */
function memoryStore(): DocumentStore {
  const files = new Map<string, Uint8Array>();
  return {
    async pages(bytes) {
      return new TextDecoder().decode(bytes.slice(4)).split("\f");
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
const xlsx = (sheets: Sheet[]) => {
  const text = new TextEncoder().encode(sheetsToPages(sheets).join("\f"));
  const out = new Uint8Array(text.length + 4);
  out.set([0x50, 0x4b, 0x03, 0x04]);
  out.set(text, 4);
  return out;
};

describe("xlsx reader", () => {
  it("reads shared strings, inline strings and numbers into rows, keeping empty cells in place", async () => {
    const files: Record<string, string> = {
      "xl/workbook.xml": `<workbook><sheets><sheet name="Award Summary" sheetId="1" r:id="rId1"/><sheet name="Notes &amp; more" sheetId="2" r:id="rId2"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/></Relationships>`,
      "xl/sharedStrings.xml": `<sst><si><t>Award ID</t></si><si><r><t>Award </t></r><r><t>Date</t></r></si><si><t>A&lt;1&gt;</t></si></sst>`,
      "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" t="inlineStr"><is><t>x</t></is></c><c r="C2"><v>45000</v></c></row></sheetData></worksheet>`,
      "xl/worksheets/sheet2.xml": `<worksheet><sheetData/></worksheet>`,
    };
    const sheets = await readXlsx(async (p) => files[p] ?? null);
    expect(sheets.map((s) => s.name)).toEqual(["Award Summary", "Notes & more"]);
    expect(sheets[0]!.rows).toEqual([
      ["Award ID", "", "Award Date"],
      ["A<1>", "x", "45000"],
    ]);
    expect(excelDate("45000")).toBe("2023-03-15");
    expect(excelDate("11/30/2026")).toBe("2026-11-30");
    expect(excelDate("2026-11-30")).toBe("2026-11-30");
  });
});

describe("stock award export", () => {
  it("reads awards, schedules and each vest's price, taxes and shares kept", () => {
    const s = parseStockAwards(sheetsToPages([SUMMARY, SCHEDULE, TRANSACTIONS]));
    expect(s.person_name).toBe("Alex Sample");
    expect(s.as_of).toBe("2026-11-30");
    expect(s.awards.map((a) => [a.award_id, a.award_type, a.awarded_shares, a.vested_shares, a.schedule.length])).toEqual([
      ["A100", "On-Hire", 80, 20, 3],
      ["A200", "FY26 Annual SA", 40, 2, 2],
    ]);
    const v = s.vests.find((x) => x.award_id === "A200")!;
    expect(v).toMatchObject({ date: "2026-11-30", shares: 2, fmv_cents: 50000, income_cents: 100000, federal_tax_cents: 22000, total_tax_cents: 30000, shares_withheld: 0.6, net_shares: 1.4 });
    expect(v.other_tax_cents).toBe(350);
  });
});

describe("stock awards in the hub", () => {
  let deps: CoreDeps;
  let store: DocumentStore;

  beforeEach(async () => {
    deps = (await makeDeps(async () => new Response("{}"))).deps;
    store = memoryStore();
    deps.documents = store;
    const db = deps.db;
    const now = "2026-01-01T00:00:00Z";
    await db.run("INSERT INTO connections (id, source, institution_name, created_at) VALUES ('c1', 'file', 'Example Brokerage', ?)", [now]);
    await db.run(
      "INSERT INTO accounts (id, connection_id, owner_id, name, mask, type, subtype, tax_treatment, feed, created_at) VALUES ('plan', 'c1', 'owner-1', 'Stock plan', '1111', 'investment', 'stock plan', 'taxable', 'file', ?), ('brk', 'c1', 'owner-1', 'Brokerage', '2222', 'investment', 'brokerage', 'taxable', 'file', ?)",
      [now, now],
    );
    await db.run("INSERT INTO securities (id, ticker, name, type) VALUES ('s1', 'CNTS', 'Contoso Widgets', 'equity'), ('s2', 'IDXF', 'Example Index Fund', 'mutual fund')");
    const tx = [
      ["t1", "2026-06-02", "s1", "transfer", null, 7, null, 0, "CONVERSION SHARES DEPOSITED"],
      ["t2", "2026-06-03", "s1", "sell", "sell", -7, 410, 287000, "YOU SOLD"],
      ["t3", "2026-06-03", "s2", "buy", "buy", 10, 287, -287000, "YOU BOUGHT"],
      ["t4", "2026-06-05", "s2", "transfer", null, -10, null, 0, "TRANSFERRED TO VS X00-002222-1"],
    ] as const;
    for (const t of tx) {
      await db.run(
        "INSERT INTO investment_transactions (id, account_id, external_id, date, security_id, type, subtype, quantity, price, amount_cents, description) VALUES (?, 'plan', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [t[0], t[0], t[1], t[2], t[3], t[4], t[5], t[6], t[7], t[8]],
      );
    }
  });

  const importExport = (sheets: Sheet[], name = "StockExport.xlsx") => importDocument(deps, { name, bytes: xlsx(sheets), source: "test" });

  it("fills grants from the export, once, and adds only new vests from a later one", async () => {
    const first = await importExport([SUMMARY, SCHEDULE, TRANSACTIONS]);
    expect(first).toMatchObject({ status: "imported", kind: "stock_awards", stock_awards: { awards_added: 2, vests_added: 3 } });
    expect((await importExport([SUMMARY, SCHEDULE, TRANSACTIONS])).status).toBe("duplicate");

    const eq = await equityView(deps.db, TODAY);
    expect(eq.grants.map((g) => [g.label, g.ticker, g.award_id, g.source, g.vest_events.length])).toEqual(
      expect.arrayContaining([
        ["On-hire award", "CNTS", "A100", "document", 2],
        ["FY26 annual stock award", "CNTS", "A200", "document", 1],
      ]),
    );
    // Priced from the latest vest, since nothing newer is on file.
    expect(eq.grants[0]!.price).toMatchObject({ price_cents: 50000, source: "vest" });

    const later = [...TRANSACTIONS.rows, ["A200", "2027-02-28", "Vest", "38", "520.00", "19,760.00", "4,347.20", "286.52", "1,225.12", "0", "5,858.84", "11.4", "26.6", "Example Brokerage"]];
    const second = await importExport([SUMMARY, SCHEDULE, { ...TRANSACTIONS, rows: later }], "StockExport (1).xlsx");
    expect(second).toMatchObject({ status: "imported", stock_awards: { awards_added: 0, vests_added: 1 } });
    const [n] = await deps.db.all<{ n: number }>("SELECT count(*) AS n FROM equity_grants");
    expect(n!.n).toBe(2);
  });

  it("changes only what was given on a grant from an export, and undo puts it back", async () => {
    await importExport([SUMMARY, SCHEDULE, TRANSACTIONS]);
    const row = async () => (await deps.db.all<any>("SELECT * FROM equity_grants WHERE award_id = 'A100'"))[0];
    const before = await row();
    const stored = JSON.parse(before.details);
    expect(stored.vests).toHaveLength(3);

    const noted = await saveEquityGrant(deps, { id: before.id, note: "Hire grant" });
    expect(JSON.parse((await row()).details)).toEqual({ ...stored, note: "Hire grant" });
    const renamed = await saveEquityGrant(deps, { id: before.id, label: "First grant", price_cents: 45_000 });
    expect(await row()).toMatchObject({ label: "First grant", kind: "rsu", ticker: before.ticker, grant_date: before.grant_date });
    expect(JSON.parse((await row()).details)).toEqual({ ...stored, note: "Hire grant", price_cents: 45_000 });

    const vests = [{ date: "2027-05-31", shares: 50 }];
    const replaced = await saveEquityGrant(deps, { id: before.id, vests });
    expect(JSON.parse((await row()).details)).toEqual({ ...stored, note: "Hire grant", price_cents: 45_000, vests });
    const cleared = await saveEquityGrant(deps, { id: before.id, vests: [], note: null });
    const { note: _, ...rest } = JSON.parse((await row()).details);
    expect(_).toBeUndefined();
    expect(rest).toEqual({ ...stored, price_cents: 45_000, vests: [] });

    for (const edit of [cleared, replaced, renamed, noted]) expect((await undo(deps, edit.batch_id)).skipped).toEqual([]);
    expect({ ...(await row()), updated_at: null }).toEqual({ ...before, updated_at: null });
    await expect(saveEquityGrant(deps, { ticker: "X", grant_date: "2026-01-01" })).rejects.toThrow(/kind/);
  });

  it("removes a grant with its recorded vests, and undo brings back both and the award number", async () => {
    await importExport([SUMMARY, SCHEDULE, TRANSACTIONS]);
    const all = async () => ({
      grants: await deps.db.all<any>("SELECT * FROM equity_grants ORDER BY id"),
      vests: await deps.db.all<any>("SELECT * FROM equity_vests ORDER BY id"),
    });
    const before = await all();
    const a100 = before.grants.find((g) => g.award_id === "A100").id;
    const removed = await deleteEquityGrant(deps, a100);
    expect(removed.vests_removed).toBe(2);
    expect((await all()).grants).toHaveLength(1);
    expect((await all()).vests).toHaveLength(1);
    expect((await undo(deps, removed.batch_id)).skipped).toEqual([]);
    expect(await all()).toEqual(before);
  });

  it("follows each vest through the usual sell, buy and move, and flags the one still on its way", async () => {
    await importExport([SUMMARY, SCHEDULE, TRANSACTIONS]);
    const r = await stockRoutine(deps.db, TODAY);
    expect(r.ticker).toBe("CNTS");
    expect(r.usual_fund).toBe("IDXF");
    expect(r.usual_destination).toBe("Brokerage");
    expect(r.steps).toBe("sell the CNTS, buy IDXF, then move it to Brokerage");
    expect(r.lots.map((l) => [l.date, l.stage, l.shares, l.sold_on, l.sold_cents, l.reinvested_in, l.moved_to])).toEqual([
      ["2026-11-30", "waiting", 8.4, null, null, null, null],
      ["2026-06-01", "done", 7, "2026-06-03", 287000, "IDXF", "Brokerage"],
    ]);
    expect(r.lots[0]!.labels).toEqual(["On-hire award", "FY26 annual stock award"]);
    expect(r.lots[0]!.value_cents).toBe(420000);

    const alerts = await equityAlerts(deps.db, TODAY);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.key).toBe("equity:vest:2026-11-30");
    expect(alerts[0]!.message).toContain("should land in Stock plan");
    expect(alerts[0]!.message).toContain("sell the CNTS, buy IDXF, then move it to Brokerage");

    // The shares arrive: now they're waiting to be sold.
    await deps.db.run(
      "INSERT INTO investment_transactions (id, account_id, external_id, date, security_id, type, quantity, amount_cents, description) VALUES ('t5', 'plan', 't5', '2026-12-02', 's1', 'transfer', 8.4, 0, 'CONVERSION SHARES DEPOSITED')",
    );
    const after = await stockRoutine(deps.db, "2026-12-02");
    expect(after.lots[0]).toMatchObject({ date: "2026-11-30", stage: "to_sell", arrived_on: "2026-12-02" });
  });

  it("matches a deposit per award when same-day vests arrive separately, and alerts once for the day", async () => {
    await importExport([SUMMARY, SCHEDULE, TRANSACTIONS]);
    await deps.db.run(
      "INSERT INTO investment_transactions (id, account_id, external_id, date, security_id, type, quantity, amount_cents, description) VALUES ('t7', 'plan', 't7', '2026-12-01', 's1', 'transfer', 1.4, 0, 'CONVERSION SHARES DEPOSITED'), ('t8', 'plan', 't8', '2026-12-01', 's1', 'transfer', 7, 0, 'CONVERSION SHARES DEPOSITED')",
    );
    const r = await stockRoutine(deps.db, TODAY);
    const open = r.lots.filter((l) => l.date === "2026-11-30");
    expect(open.map((l) => [l.shares, l.stage, l.labels.join()]).sort()).toEqual([
      [1.4, "to_sell", "FY26 annual stock award"],
      [7, "to_sell", "On-hire award"],
    ]);
    const alerts = await equityAlerts(deps.db, TODAY);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.message).toMatch(/^Vest on Nov 30: 8\.4 CNTS shares \(about \$4,200\) are in Stock plan\./);
  });

  it("doesn't take a reinvested dividend for an ESPP purchase", async () => {
    await importExport([SUMMARY, SCHEDULE, TRANSACTIONS]);
    const buy = (id: string, subtype: string, quantity: number, description: string) =>
      deps.db.run(
        "INSERT INTO investment_transactions (id, account_id, external_id, date, security_id, type, subtype, quantity, price, amount_cents, description) VALUES (?, 'plan', ?, '2026-12-01', 's1', 'buy', ?, ?, 500, ?, ?)",
        [id, id, subtype, quantity, Math.round(-quantity * 50_000), description],
      );
    await buy("d1", "dividend reinvestment", 0.12, "CONTOSO WIDGETS");
    await buy("d2", "buy", 0.13, "REINVESTMENT CONTOSO WIDGETS (CNTS)");
    const espp = async () => (await stockRoutine(deps.db, "2026-12-02")).lots.filter((l) => l.source === "espp").map((l) => l.shares);
    expect(await espp()).toEqual([]);
    expect((await equityAlerts(deps.db, "2026-12-02")).filter((a) => /ESPP/.test(a.message))).toEqual([]);
    await buy("e1", "buy", 12, "YOU BOUGHT ESPP");
    expect(await espp()).toEqual([12]);
  });

  it("still asks for the yearly export when the last one was taken before the new award showed", async () => {
    await importExport([SUMMARY, SCHEDULE, TRANSACTIONS]);
    const task = async (day: string) => (await manualTasks(deps.db, day)).find((t) => t.id === "stock_export")!;
    // The award's anniversary is August 31, 2027. An export five days after it doesn't have the new award yet.
    await deps.db.run("UPDATE documents SET imported_at = '2027-09-05T12:00:00Z' WHERE kind = 'stock_awards'");
    expect(await task("2027-09-06")).toMatchObject({ status: "ok", next_due: "2027-09-14" });
    expect(await task("2027-09-15")).toMatchObject({ status: "due", due_since: "2027-09-14" });
    // One taken after the two weeks counts, whatever it shows.
    await deps.db.run("UPDATE documents SET imported_at = '2027-09-14T12:00:00Z' WHERE kind = 'stock_awards'");
    expect(await task("2027-09-15")).toMatchObject({ status: "ok", next_due: "2028-09-14" });
    // So does an early one that already has the new annual award.
    await deps.db.run("UPDATE documents SET imported_at = '2027-09-05T12:00:00Z' WHERE kind = 'stock_awards'");
    await deps.db.run("UPDATE equity_grants SET grant_date = '2027-08-31' WHERE award_id = 'A200'");
    expect(await task("2027-09-15")).toMatchObject({ status: "ok", next_due: "2028-09-14" });
  });

  it("asks for the export only after award season or when shares arrive that no award explains", async () => {
    // Shares landed but no export yet.
    let task = (await manualTasks(deps.db, TODAY)).find((t) => t.id === "stock_export")!;
    expect(task.status).toBe("due");

    await importExport([SUMMARY, SCHEDULE, TRANSACTIONS]);
    task = (await manualTasks(deps.db, TODAY)).find((t) => t.id === "stock_export")!;
    expect(task.status).toBe("ok");
    expect(task.next_due).toBe("2027-09-14");
    expect(task.alert).toBe(true);

    // A year on, past the annual award's anniversary: due again.
    task = (await manualTasks(deps.db, "2027-09-20")).find((t) => t.id === "stock_export")!;
    expect(task).toMatchObject({ status: "due", due_since: "2027-09-14" });

    // Shares that no scheduled vest explains (a new award, say from a promotion).
    await deps.db.run(
      "INSERT INTO investment_transactions (id, account_id, external_id, date, security_id, type, quantity, amount_cents, description) VALUES ('t6', 'plan', 't6', '2027-01-20', 's1', 'transfer', 3, 0, 'CONVERSION SHARES DEPOSITED')",
    );
    task = (await manualTasks(deps.db, "2027-01-25")).find((t) => t.id === "stock_export")!;
    expect(task.status).toBe("due");
  });
});
