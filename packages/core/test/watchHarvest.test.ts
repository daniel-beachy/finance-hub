import { beforeEach, describe, expect, it } from "vitest";
import { type CoreDeps, createIdFactory, type Finding, listFindings, refreshFindings, type SqlDriver } from "../src/index.ts";
import { watchGaps } from "../src/advisor/watch.ts";
import { openWasmDb } from "./helpers.ts";

/**
 * The watcher for losses to harvest. Made up, with the savings worked out by
 * hand: $120,000 of pay less $12,000 of 401(k) and the $16,100 standard
 * deduction is $91,900, inside the 22% bracket of a single filer in 2026
 * ($50,400 to $105,700).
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
  await profile({});
  await account("Brokerage", "taxable");
  await account("Roth IRA", "roth", "jordan");
  await account("Work plan", "traditional");
  await security("intl", "FTIHX", "Total International Fund");
  await security("us", "FSKAX", "Total Market Fund");
});

const split = (dollars: number) => ({ toDateCents: dollars * 100, restOfYearCents: 0 });
const profile = (tax: Record<string, unknown>) =>
  db.run("INSERT INTO settings (key, value) VALUES ('plan_profile', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [
    JSON.stringify({
      filing_status: "single",
      tax: { earners: [{ label: "Me", regularPay: split(120_000), traditional401k: split(12_000), federalWithholdingToDateCents: 1_500_000 }], ...tax },
    }),
  ]);
async function account(id: string, treatment: string, owner = "owner-1", feed = "plaid") {
  await db.run(
    "INSERT INTO accounts (id, owner_id, name, type, subtype, tax_treatment, currency, feed, created_at) VALUES (?, ?, ?, 'investment', 'brokerage', ?, 'USD', ?, '2020-01-01T00:00:00Z')",
    [id, owner, id, treatment, feed],
  );
}
const security = (id: string, ticker: string | null, name: string, type = "mutual fund", cls = "intl_stock") =>
  db.run("INSERT INTO securities (id, ticker, name, type, asset_class) VALUES (?, ?, ?, ?, ?)", [id, ticker, name, type, cls]);
const hold = (acct: string, sec: string, value: number, cost: number | null, asOf = today, quantity = value / 10) =>
  db.run("INSERT INTO holdings (account_id, security_id, as_of, quantity, price, value_cents, cost_basis_cents) VALUES (?, ?, ?, ?, 10, ?, ?)", [acct, sec, asOf, quantity, value * 100, cost === null ? null : cost * 100]);
const trade = (acct: string, sec: string | null, date: string, type = "buy", subtype = "buy", dollars = -500) =>
  db.run("INSERT INTO investment_transactions (id, account_id, external_id, date, security_id, type, subtype, quantity, amount_cents, description) VALUES (?, ?, ?, ?, ?, ?, ?, 50, ?, '')", [
    `i${n}`,
    acct,
    `x${n++}`,
    date,
    sec,
    type,
    subtype,
    dollars * 100,
  ]);
async function found(): Promise<Finding[]> {
  await refreshFindings(deps);
  return (await listFindings(db, today)).filter((f) => f.created_by === "watcher:harvest");
}
const waiting = async () => (await watchGaps(db)).join(" ");

describe("losses to harvest", () => {
  it("finds a loss, what it saves, and what not to do after", async () => {
    await hold("Brokerage", "intl", 15_000, 15_900);
    await hold("Brokerage", "us", 40_000, 25_000); // a gain
    const [f, ...rest] = await found();
    expect(rest).toEqual([]);
    // $900 at 22% = $198.
    expect(f).toMatchObject({ key: "tax:harvest:2026", kind: "tax", title: "Selling FTIHX at a loss could save about $198 in 2026 tax", due_on: "2026-12-31", value_cents: 19_800, priority: "normal" });
    expect(f!.detail).toContain("FTIHX in Brokerage cost $15,900 and is worth $15,000, a loss of $900.");
    expect(f!.action).toContain("don't buy it for 30 days in any account, retirement accounts and a spouse's included");
    expect(f!.math!.sure).toContain("Accounts that aren't linked can't be seen here, so check those yourself.");
    expect(f!.sources).toContain("IRS Publication 550 (2025), Wash Sales");
  });

  it("uses $3,000 against other income and carries the rest", async () => {
    await hold("Brokerage", "intl", 10_000, 15_000);
    const [f] = await found();
    // $3,000 at 22% = $660; $2,000 left.
    expect(f).toMatchObject({ value_cents: 66_000 });
    expect(f!.math).toMatchObject({ loss_cents: 500_000, tax_saved_cents: 66_000, carried_forward_cents: 200_000 });
    expect(f!.detail).toContain("up to $3,000 of other income a year, and the rest carries forward (about $2,000 here)");
  });

  it("sets a loss against a long-term gain at the gain's lower rate", async () => {
    await profile({ longTermGainsCents: 200_000 });
    await hold("Brokerage", "intl", 13_500, 15_000);
    // $1,500 less of a gain taxed at 15% = $225.
    expect((await found())[0]).toMatchObject({ value_cents: 22_500 });
  });

  it("is quiet when a loss carried in already uses up the year's limit", async () => {
    await profile({ longTermGainsCents: -800_000 });
    await hold("Brokerage", "intl", 13_500, 15_000);
    expect(await found()).toEqual([]);
  });

  it("is quiet about small losses, gains, unknown costs, cash, retirement accounts and old positions", async () => {
    await security("cash", "SPAXX", "Money Market", "cash", "cash");
    await security("other", "FXNAX", "Bond Fund", "mutual fund", "bond");
    await hold("Brokerage", "intl", 15_000, 15_499);
    await hold("Brokerage", "us", 15_000, 14_000);
    await hold("Brokerage", "cash", 9_000, 10_000);
    await hold("Brokerage", "other", 9_000, null);
    await hold("Roth IRA", "intl", 5_000, 9_000);
    await account("Old brokerage", "taxable");
    await hold("Old brokerage", "intl", 5_000, 9_000, "2026-11-01");
    expect(await found()).toEqual([]);
    expect(await waiting()).toBe("");
  });

  it("raises it only from October to the last weekday of the year", async () => {
    today = "2026-09-30";
    await hold("Brokerage", "intl", 15_000, 15_900);
    expect(await found()).toEqual([]);
    today = "2026-10-01";
    expect((await found())[0]).toMatchObject({ priority: "low" });
  });

  it("says so for a year without IRS figures", async () => {
    today = "2027-12-01";
    await hold("Brokerage", "intl", 15_000, 15_900);
    expect(await found()).toEqual([]);
    expect(await waiting()).toContain("Losses to harvest for 2027: the IRS figures aren't on file.");
  });
});

describe("the wash-sale window", () => {
  beforeEach(() => hold("Brokerage", "intl", 15_000, 15_900));

  for (const acct of ["Roth IRA", "Work plan", "Brokerage"]) {
    it(`waits while the ${acct} bought it 30 days ago, and not at 31`, async () => {
      await trade(acct, "intl", "2026-11-01");
      expect(await found()).toEqual([]);
      expect(await waiting()).toContain(`FTIHX is $900 below cost, but ${acct} bought it on Nov 1, so selling before Dec 2 would be a wash sale.`);
      today = "2026-12-02";
      expect(await found()).toHaveLength(1);
      expect(await waiting()).toBe("");
    });
  }

  it("takes an open finding away when an IRA buys the fund", async () => {
    expect(await found()).toHaveLength(1);
    await trade("Roth IRA", "intl", "2026-12-01");
    expect(await found()).toEqual([]);
    expect(await waiting()).toContain("so selling before Jan 1, 2027 would be a wash sale, too late for this year.");
  });

  it("knows the same fund under another institution's id, by ticker or by name", async () => {
    await security("intl2", "FTIHX", "Fidelity Total Intl", "mutual fund");
    await trade("Work plan", "intl2", "2026-11-20");
    expect(await found()).toEqual([]);
    await db.run("DELETE FROM investment_transactions");
    await security("intl3", null, "TOTAL INTERNATIONAL FUND");
    await trade("Work plan", "intl3", "2026-11-20");
    expect(await found()).toEqual([]);
  });

  it("doesn't mind another fund, a sale, or a purchase that was taken back", async () => {
    await trade("Roth IRA", "us", "2026-11-20");
    await trade("Roth IRA", "intl", "2026-11-20", "sell", "sell", 500);
    await trade("Roth IRA", "intl", "2026-11-20");
    await db.run("UPDATE investment_transactions SET removed_at = '2026-11-21' WHERE type = 'buy' AND security_id = 'intl'");
    expect(await found()).toHaveLength(1);
  });

  it("counts a purchase in an account since closed or left out of net worth", async () => {
    await trade("Roth IRA", "intl", "2026-11-20");
    await db.run("UPDATE accounts SET closed_at = '2026-11-25', include_in_net_worth = 0 WHERE id = 'Roth IRA'");
    expect(await found()).toEqual([]);
  });

  it("counts a plan's contribution as buying what the plan holds, when the plan doesn't say", async () => {
    await hold("Work plan", "intl", 5_000, null);
    await trade("Work plan", null, "2026-11-15", "cash", "contribution", 500);
    expect(await found()).toEqual([]);
    // Another plan that holds something else isn't in the way.
    await db.run("UPDATE holdings SET security_id = 'us' WHERE account_id = 'Work plan'");
    expect(await found()).toHaveLength(1);
  });

  it("counts more shares in an account known only from its positions", async () => {
    await hold("Work plan", "intl", 5_000, null, "2026-10-20", 500);
    await hold("Work plan", "intl", 5_000, null, "2026-12-01", 500);
    expect(await found()).toHaveLength(1);
    await db.run("UPDATE holdings SET quantity = 520 WHERE account_id = 'Work plan' AND as_of = '2026-12-01'");
    expect(await found()).toEqual([]);
  });

  it("looks 30 days ahead: a regular purchase about to come", async () => {
    // Every 40 days: the last one is 35 days back, the next is on Dec 6.
    await trade("Work plan", "intl", "2026-09-17");
    await trade("Work plan", "intl", "2026-10-27");
    expect(await found()).toEqual([]);
    expect(await waiting()).toContain("Work plan usually buys more around Dec 6, and selling within 30 days of that would be a wash sale.");
    // By Dec 14 it's over a week late, so it has stopped.
    today = "2026-12-14";
    await hold("Brokerage", "intl", 15_000, 15_900);
    expect(await found()).toHaveLength(1);
  });

  it("looks 30 days ahead: shares about to vest", async () => {
    await security("nmbs", "NMBS", "Nimbus Labs", "equity", "us_stock");
    await db.run("DELETE FROM holdings");
    await hold("Brokerage", "nmbs", 9_000, 10_000);
    const vest = (date: string) =>
      db.run("INSERT INTO equity_grants (id, owner_id, kind, ticker, grant_date, label, details, created_at, updated_at) VALUES (?, 'owner-1', 'rsu', 'NMBS', '2025-01-01', 'Grant', ?, '2025-01-01', '2025-01-01')", [
        `g${n++}`,
        JSON.stringify({ vests: [{ date, shares: 10 }] }),
      ]);
    // Vests on Jan 20: 31 days before is Sunday, Dec 20.
    await vest("2027-01-20");
    const [f] = await found();
    expect(f).toMatchObject({ due_on: "2026-12-18" });
    expect(f!.action).toContain("NMBS has to go by Dec 18, because more shares vest on Jan 20, 2027.");
    await vest("2026-12-31");
    expect(await found()).toEqual([]);
    expect(await waiting()).toContain("NMBS is $1,000 below cost, but more shares vest on Dec 31");
  });

  it("asks to turn off reinvested dividends rather than waiting for them", async () => {
    await trade("Roth IRA", "intl", "2026-06-20", "buy", "dividend reinvestment");
    await trade("Roth IRA", "intl", "2026-09-19", "buy", "dividend reinvestment");
    const [f] = await found();
    expect(f!.action).toContain("Turn off reinvested dividends for FTIHX first.");
  });

  it("raises the holding that's free and explains the one that has to wait", async () => {
    await hold("Brokerage", "us", 20_000, 22_000);
    await trade("Roth IRA", "intl", "2026-11-20");
    const [f] = await found();
    // $2,000 at 22% = $440.
    expect(f).toMatchObject({ title: "Selling FSKAX at a loss could save about $440 in 2026 tax", value_cents: 44_000 });
    expect(await waiting()).toContain("FTIHX is $900 below cost");
  });

  it("names accounts whose purchases it can't see", async () => {
    await account("Old plan", "traditional", "jordan", "manual");
    await hold("Roth IRA", "us", 100, null);
    await hold("Work plan", "us", 100, null, "2026-10-01");
    expect((await found())[0]!.math!.sure).toContain("Purchases in Old plan and Work plan may be missing too.");
  });
});
