import { beforeEach, describe, expect, it } from "vitest";
import { type CoreDeps, computeFederalTax, esppDisposition, esppSales, type GrantInput, payrollYears, saveEquityGrant, savingsFromPayroll, setPlanProfile, type SqlDriver, taxDefaults, undo } from "../src/index.ts";
import { makeDeps } from "./helpers.ts";

// Everything here is made up, or an example from IRS Publication 525.

const $ = (n: number) => Math.round(n * 100);
let deps: CoreDeps;
let db: SqlDriver;
let n = 0;
const today = "2026-12-10";

beforeEach(async () => {
  ({ deps } = await makeDeps(async () => new Response("{}")));
  db = deps.db;
  deps.now = () => new Date(`${today}T20:00:00Z`);
  for (const [id, treatment] of [["Stock plan", "taxable"], ["Brokerage", "taxable"], ["IRA", "traditional"]])
    await db.run("INSERT INTO accounts (id, owner_id, name, type, subtype, tax_treatment, feed, created_at) VALUES (?, 'owner-1', ?, 'investment', ?, ?, 'plaid', '2020-01-01T00:00:00Z')", [id!, id!, id === "Stock plan" ? "stock plan" : "brokerage", treatment!]);
  await db.run("INSERT INTO securities (id, ticker, name, type) VALUES ('w', 'WLLW', 'Willow Corporation', 'equity')");
});
const move = (date: string, type: string, quantity: number, price: number, more: { account?: string; subtype?: string } = {}) =>
  db.run("INSERT INTO investment_transactions (id, account_id, external_id, date, security_id, type, subtype, quantity, price, amount_cents, description) VALUES (?, ?, ?, ?, 'w', ?, ?, ?, ?, ?, '')", [
    `i${n}`, more.account ?? "Stock plan", `x${n++}`, date, type, more.subtype ?? type, quantity, price, type === "transfer" ? 0 : $(-quantity * price),
  ]);
/** The offering in Publication 525's Examples 10 and 11: $22 when granted, $20 paid, $23 at purchase. */
const willow = (input: Partial<GrantInput> = {}) =>
  saveEquityGrant(deps, {
    kind: "espp",
    ticker: "WLLW",
    grant_date: "2023-10-01",
    label: "2023 offering",
    offering_fmv_cents: $(22),
    discount_rate: 2 / 22,
    vests: [{ date: "2025-04-01", shares: 100, fmv_cents: $(23), paid_cents: $(20) }],
    ...input,
  });

describe("ESPP sales from grants and sales", () => {
  it("matches Publication 525's Example 10, a qualifying sale", async () => {
    await willow();
    await move("2025-04-02", "buy", 100, 20);
    await move("2026-06-01", "sell", -100, 30); // 14 months after the purchase
    const { sales, incomplete } = await esppSales(db, 2026);
    expect(incomplete).toEqual([]);
    expect(sales).toHaveLength(1);
    expect(sales[0]).toMatchObject({ account_name: "Stock plan", sale: { shares: 100, purchaseDate: "2025-04-01", saleDate: "2026-06-01" } });
    // $200 as wages, $800 capital gain.
    expect(sales[0]!.result).toMatchObject({ qualifying: true, ordinaryIncomeCents: $(200), capitalGainCents: $(800), longTerm: true });
  });

  it("matches Example 11, sold six months after the purchase", async () => {
    await willow({ grant_date: "2024-07-01", vests: [{ date: "2026-01-02", shares: 100, fmv_cents: $(23), paid_cents: $(20) }] });
    await move("2026-01-02", "buy", 100, 20);
    await move("2026-07-02", "sell", -100, 30);
    // $300 as wages, $700 capital gain.
    expect((await esppSales(db, 2026)).sales[0]!.result).toMatchObject({ qualifying: false, ordinaryIncomeCents: $(300), capitalGainCents: $(700), longTerm: false });
  });

  it("sells the oldest shares first, splits a sale across purchases, and leaves other years out", async () => {
    await willow({
      grant_date: "2025-01-01",
      vests: [
        { date: "2025-06-30", shares: 50, fmv_cents: $(24), paid_cents: $(20) },
        { date: "2025-12-31", shares: 60, fmv_cents: $(26), paid_cents: $(21) },
      ],
    });
    await move("2025-06-30", "buy", 50, 20);
    await move("2025-08-15", "transfer", 10, 25); // vested shares, not from the ESPP
    await move("2025-10-01", "sell", -20, 25);
    await move("2026-01-02", "buy", 60, 21);
    await move("2026-03-01", "sell", -70, 30);
    // 30 left of the first purchase, then the 10 vested, then 30 of the second.
    const { sales } = await esppSales(db, 2026);
    expect(sales.map((s) => [s.sale.purchaseDate, s.sale.shares, s.result.ordinaryIncomeCents, s.result.capitalGainCents])).toEqual([
      ["2025-06-30", 30, $(120), $(180)], // 30 x (24 - 20), and 30 x (30 - 24)
      ["2025-12-31", 30, $(150), $(120)], // 30 x (26 - 21), and 30 x (30 - 26)
    ]);
    expect((await esppSales(db, 2025)).sales.map((s) => s.sale.shares)).toEqual([20]);
  });

  it("counts shares from before the history as the oldest", async () => {
    await willow({ vests: [{ date: "2026-02-01", shares: 100, fmv_cents: $(23), paid_cents: $(20) }] });
    await move("2026-02-01", "buy", 100, 20);
    await move("2026-03-01", "sell", -40, 30);
    // 90 are left after buying 100 and selling 40: 30 were there before.
    await db.run("INSERT INTO holdings (account_id, security_id, as_of, quantity, price, value_cents) VALUES ('Stock plan', 'w', '2026-12-01', 90, 30, 270000)");
    expect((await esppSales(db, 2026)).sales.map((s) => s.sale.shares)).toEqual([10]);
  });

  it("keeps last year's sale when January brings another purchase", async () => {
    await willow({
      grant_date: "2026-01-01",
      vests: [
        { date: "2026-06-30", shares: 100, fmv_cents: $(23), paid_cents: $(20) },
        { date: "2026-12-31", shares: 100, fmv_cents: $(26), paid_cents: $(21) },
      ],
    });
    await move("2026-06-30", "buy", 100, 20);
    await move("2026-09-15", "sell", -100, 30);
    // $300 as wages (100 x (23 - 20)) and $700 of gain, before and after the new year.
    const sale = async () => (await esppSales(db, 2026)).sales.map((s) => [s.sale.shares, s.result.ordinaryIncomeCents, s.result.capitalGainCents]);
    expect(await sale()).toEqual([[100, $(300), $(700)]]);
    await move("2027-01-04", "buy", 100, 21);
    const position = async (day: string, quantity: number) => db.run("INSERT INTO holdings (account_id, security_id, as_of, quantity, price, value_cents) VALUES ('Stock plan', 'w', ?, ?, 30, ?)", [day, quantity, $(quantity * 30)]);
    await position("2027-01-04", 100);
    expect(await sale()).toEqual([[100, $(300), $(700)]]);
    await move("2027-01-06", "sell", -40, 30);
    await position("2027-01-06", 60);
    expect(await sale()).toEqual([[100, $(300), $(700)]]);
    // Ten more than the records explain were there before them, so they were sold first: 90 of the purchase.
    await position("2027-01-07", 70);
    expect(await sale()).toEqual([[90, $(270), $(630)]]);
  });

  it("doesn't take a reinvested dividend, an IRA's trades or an RSU's shares for an ESPP purchase", async () => {
    await willow({ vests: [{ date: "2026-02-01", shares: 5, fmv_cents: $(23), paid_cents: $(20) }] });
    await move("2026-02-01", "buy", 5, 23, { subtype: "dividend reinvestment" });
    await move("2026-02-01", "buy", 5, 23, { account: "IRA" });
    await move("2026-02-20", "buy", 5, 23, { account: "Brokerage" });
    await move("2026-03-01", "sell", -5, 30);
    await move("2026-03-01", "sell", -5, 30, { account: "IRA" });
    await move("2026-03-01", "sell", -5, 30, { account: "Brokerage" });
    expect(await esppSales(db, 2026)).toEqual({ sales: [], incomplete: [] });
  });

  it("names the prices it lacks, takes the price paid from the account, and says when shares moved away", async () => {
    const { grant_id: id } = await willow({ offering_fmv_cents: undefined, discount_rate: undefined, vests: [{ date: "2026-02-01", shares: 100 }] });
    await move("2026-02-02", "buy", 100, 20);
    await move("2026-03-01", "sell", -40, 30);
    await move("2026-04-01", "transfer", -60, 0);
    const texts = async () => (await esppSales(db, 2026)).incomplete.map((x) => x.text);
    expect(await texts()).toEqual([
      "40 WLLW from the purchase on Feb 1, sold on Mar 1, needs the market price when the offering began, the plan's discount and the market price on the purchase day (Form 3922).",
      "60 WLLW from the purchase on Feb 1 left Stock plan on Apr 1; a sale after that isn't followed.",
    ]);
    await saveEquityGrant(deps, { id, offering_fmv_cents: $(22), discount_rate: 0.1, vests: [{ date: "2026-02-01", shares: 100, fmv_cents: $(23) }] });
    expect(await texts()).toHaveLength(1);
    expect((await esppSales(db, 2026)).sales[0]!.sale.purchasePriceCents).toBe($(20));
    // Recorded at the market price: that isn't what was paid.
    await db.run("UPDATE investment_transactions SET amount_cents = -230000 WHERE type = 'buy'");
    expect((await texts())[0]).toContain("needs the price paid");
  });

  it("checks what's entered, and undo takes it back", async () => {
    await expect(willow({ discount_rate: 0.2 })).rejects.toThrow(/discount_rate/);
    await expect(willow({ offering_fmv_cents: 0 })).rejects.toThrow(/offering_fmv_cents/);
    await expect(willow({ vests: [{ date: "2025-04-01", shares: 1, fmv_cents: 100, paid_cents: 200 }] })).rejects.toThrow(/more than fmv_cents/);
    await expect(willow({ kind: "rsu" })).rejects.toThrow(/only for an ESPP/);
    const a = await willow();
    const b = await saveEquityGrant(deps, { id: a.grant_id, note: "Kept" });
    const stored = async () => JSON.parse((await db.all<{ details: string }>("SELECT details FROM equity_grants"))[0]!.details);
    expect(await stored()).toMatchObject({ note: "Kept", offering_fmv_cents: $(22), vests: [{ paid_cents: $(20) }] });
    await undo(deps, b.batch_id);
    expect((await stored()).note).toBeUndefined();
  });
});

describe("ESPP sales in the tax estimate", () => {
  const all = (dollars: number) => ({ toDateCents: $(dollars), restOfYearCents: 0 });
  const document = (id: string, kind: string) =>
    db.run("INSERT INTO documents (id, sha256, kind, title, original_name, stored_path, bytes, status, imported_at) VALUES (?, ?, ?, 'A file', 'f.pdf', 'f.pdf', 1, 'parsed', '2026-12-01T00:00:00Z')", [id, id, kind]);
  const estimate = async () => {
    const { input, sources, missing } = await taxDefaults(db, today);
    return { ...computeFederalTax(input!), sources, missing };
  };
  /** Example 11: $300 as pay and a $700 short-term gain, together $1,000. */
  beforeEach(async () => {
    await setPlanProfile(deps, { filing_status: "single" });
    await willow({ grant_date: "2024-07-01", vests: [{ date: "2026-01-02", shares: 100, fmv_cents: $(23), paid_cents: $(20) }] });
    await move("2026-01-02", "buy", 100, 20);
    await move("2026-07-02", "sell", -100, 30);
  });
  const entered = (tax: Record<string, unknown> = {}) => setPlanProfile(deps, { tax: { earners: [{ label: "Me", regularPay: all(100_000), federalWithholdingToDateCents: 0 }], ...tax } } as never);
  const stub = async (espp: number) => {
    await document("d", "paystub");
    await db.run("INSERT INTO paychecks (id, stub_key, document_id, person, employer, pay_date, period_start, period_end, gross_cents, net_cents, created_at) VALUES ('p', 'p', 'd', 'owner-1', 'Willow', '2026-11-30', '2026-11-01', '2026-11-30', 1, 1, '2026-12-01T00:00:00Z')");
    for (const [i, [kind, ytd]] of ([["regular", 100_000], ["federal_tax", -15_000], ["espp_income", espp]] as const).entries())
      if (ytd) await db.run("INSERT INTO paycheck_lines (paycheck_id, n, section, kind, label, current_cents, ytd_cents) VALUES ('p', ?, 'x', ?, ?, 0, ?)", [i, kind, kind, $(ytd)]);
  };
  const summary = async (shortTerm: number, asOf: string) => {
    await document("s", "tax_form");
    await db.run("INSERT INTO tax_forms (id, document_id, account_id, form, tax_year, year_to_date, as_of, boxes, codes, created_at) VALUES ('s', 's', 'Stock plan', 'tax_summary', 2026, 1, ?, ?, '[]', '2026-12-01T00:00:00Z')", [asOf, JSON.stringify({ short_term_gain: $(shortTerm) })]);
  };

  it("adds the income and the gain when nothing else has them", async () => {
    await entered();
    const r = await estimate();
    expect(r.income).toMatchObject({ esppOrdinaryCents: $(300), netShortTermCents: $(700), agiCents: $(101_000) });
    expect(r.sources.esppSales).toBe("1 sale of ESPP shares this year, first in first out: $300 counts as pay and $700 as gain.");
  });

  for (const [name, onStub, form] of [
    ["the pay stubs have the income", 300, null],
    ["the tax summary has the gain", 0, "2026-11-30"],
    ["both do", 300, "2026-11-30"],
    ["the tax summary is from before the sale", 300, "2026-06-01"],
  ] as const)
    it(`counts $1,000 once when ${name}`, async () => {
      await stub(onStub);
      // The summary measures the gain from the price paid: $1,000, or nothing before the sale.
      if (form) await summary(form > "2026-07-02" ? 1_000 : 0, form);
      const r = await estimate();
      expect(r.income.agiCents).toBe($(101_000));
      expect(r.income.netShortTermCents).toBe($(700));
    });

  it("keeps income on the stubs from a sale it can't see", async () => {
    await stub(450);
    expect((await estimate()).income.agiCents).toBe($(100_000 + 450 + 700));
  });

  it("leaves a profile that has its own gains or ESPP income alone", async () => {
    await entered({ shortTermGainsCents: $(50) });
    expect((await estimate()).income.agiCents).toBe($(100_050));
    await entered({ otherOrdinaryIncomeCents: $(80) });
    expect((await estimate()).income.agiCents).toBe($(100_080));
  });

  it("asks for the prices when they're missing", async () => {
    await db.run("UPDATE equity_grants SET details = json_remove(details, '$.offering_fmv_cents')");
    await entered();
    const r = await estimate();
    expect(r.income.agiCents).toBe($(100_000));
    expect(r.missing).toContain("espp_prices");
    expect(r.sources.esppSales).toContain("needs the market price when the offering began");
  });

  it("gives the same tax as the sale worked out alone", () => {
    const sale = { shares: 100, offeringDate: "2024-07-01", purchaseDate: "2026-01-02", saleDate: "2026-07-02", fmvAtOfferingCents: $(22), fmvAtPurchaseCents: $(23), purchasePriceCents: $(20), salePriceCents: $(30), discountRate: 2 / 22 };
    expect(esppDisposition(sale)).toMatchObject({ basisCents: $(2_300), proceedsCents: $(3_000) });
  });
});

// A purchase in a qualified plan brings no income: that comes with the sale (Publication 525, Employee stock purchase plan).
describe("ESPP purchases still held", () => {
  /** $240,000 of pay and $10,000 of stock income through November 30, with a share at $30 now. */
  beforeEach(async () => {
    await setPlanProfile(deps, { filing_status: "single" });
    await db.run("INSERT INTO documents (id, sha256, kind, title, original_name, stored_path, bytes, status, imported_at) VALUES ('d', 'd', 'paystub', 'A file', 'f.pdf', 'f.pdf', 1, 'parsed', '2026-12-01T00:00:00Z')");
    await db.run("INSERT INTO paychecks (id, stub_key, document_id, person, employer, pay_date, period_start, period_end, gross_cents, net_cents, created_at) VALUES ('p', 'p', 'd', 'owner-1', 'Willow', '2026-11-30', '2026-11-01', '2026-11-30', 1, 1, '2026-12-01T00:00:00Z')");
    for (const [i, [kind, ytd]] of ([["regular", 240_000], ["stock", 10_000], ["federal_tax", -50_000]] as const).entries())
      await db.run("INSERT INTO paycheck_lines (paycheck_id, n, section, kind, label, current_cents, ytd_cents) VALUES ('p', ?, 'x', ?, ?, 0, ?)", [i, kind, kind, $(ytd)]);
    await db.run("INSERT INTO holdings (account_id, security_id, as_of, quantity, price, value_cents) VALUES ('Stock plan', 'w', '2026-12-01', 1000, 30, 3000000)");
  });
  const purchase = (date: string) => willow({ grant_date: "2026-01-01", vests: [{ date, shares: 1000, fmv_cents: $(28), paid_cents: $(20) }] });
  const rsu = (vests: { date: string; shares: number }[]) => saveEquityGrant(deps, { kind: "rsu", ticker: "WLLW", grant_date: "2025-01-01", label: "RSU", vests });
  const stillToCome = async () => (await payrollYears(db, today))[0]!.rsu_rest_of_year_cents;

  it("adds no stock income after the last recorded vest, or to the savings", async () => {
    const { grant_id } = await rsu([{ date: "2026-05-15", shares: 400 }]);
    await db.run("INSERT INTO equity_vests (id, grant_id, date, shares, fmv_cents, income_cents, net_shares, created_at) VALUES ('v', ?, '2026-05-15', 400, 2500, 1000000, 400, '2026-05-16T00:00:00Z')", [grant_id]);
    await purchase("2026-06-30");
    expect(await stillToCome()).toBe(0);
    // 78% of the $10,000 of vested stock is kept.
    expect(savingsFromPayroll(await payrollYears(db, today)).savings.taxableCents).toBe($(7_800));
    expect(computeFederalTax((await taxDefaults(db, today)).input!).income.wagesCents).toBe($(250_000));
    // A vest after the last recorded one still counts: 50 at $30.
    await rsu([{ date: "2026-12-04", shares: 50 }]);
    expect(await stillToCome()).toBe($(1_500));
  });

  it("adds none when no vest is recorded and the purchase is after the latest stub", async () => {
    await purchase("2026-12-04");
    expect(await stillToCome()).toBe(0);
    await rsu([{ date: "2026-12-04", shares: 50 }]);
    expect(await stillToCome()).toBe($(1_500));
  });

  it("adds none to pay entered by hand, where RSU vests still count", async () => {
    await setPlanProfile(deps, { tax: { earners: [{ label: "Me", regularPay: { toDateCents: $(240_000), restOfYearCents: 0 }, federalWithholdingToDateCents: 0 }] } } as never);
    await purchase("2026-12-31");
    const vests = async () => (await taxDefaults(db, today)).input!.earners[0]!.rsuVests;
    expect(await vests()).toBeUndefined();
    await rsu([{ date: "2026-12-15", shares: 50 }]);
    expect(await vests()).toEqual({ toDateCents: 0, restOfYearCents: $(1_500) });
  });
});
