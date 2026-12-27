import { beforeEach, describe, expect, it } from "vitest";
import {
  briefDecision,
  type CoreDeps,
  createIdFactory,
  desiredAlerts,
  findingsToNotify,
  listAlerts,
  listFindings,
  needsYou,
  recordBenefitUse,
  refreshAlerts,
  refreshFindings,
  type SqlDriver,
  saveBenefit,
  saveBrief,
  saveFinding,
  undo,
  updateFinding,
  watchGaps,
} from "../src/index.ts";
import { openWasmDb } from "./helpers.ts";

// Everything here is made up.

type Deps = Pick<CoreDeps, "db" | "now" | "newId">;
let db: SqlDriver;
let deps: Deps;
let clock: number;
let n = 0;
const setDay = (day: string) => {
  clock = Date.parse(`${day}T15:00:00Z`);
};
const today = () => new Date(clock).toISOString().slice(0, 10);

beforeEach(async () => {
  db = await openWasmDb();
  setDay("2026-11-10");
  const now = () => {
    clock += 1000;
    return new Date(clock);
  };
  deps = { db, now, newId: createIdFactory(() => clock, Math.random) };
  await db.run("INSERT INTO owners (id, name) VALUES ('jordan', 'Jordan Sample')");
  await account("card", "Harbor card");
});

async function account(id: string, name: string, subtype = "credit card", owner = "jordan") {
  await db.run(
    "INSERT INTO accounts (id, owner_id, name, type, subtype, tax_treatment, currency, feed, created_at) VALUES (?, ?, ?, 'investment', ?, 'none', 'USD', 'plaid', '2020-01-01T00:00:00Z')",
    [id, owner, name, subtype],
  );
}
async function charge(date: string, cents: number, description: string, category: string | null = null) {
  const id = `t${n++}`;
  await db.run(
    `INSERT INTO transactions (id, external_id, account_id, source, posted_date, amount_cents, description_raw, category_id, category_source, needs_review, pending, created_at, updated_at)
     VALUES (?, ?, 'card', 'plaid', ?, ?, ?, ?, 'manual', 0, 0, '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z')`,
    [id, id, date, cents, description, category],
  );
}
async function yearly(id: string, label: string, next: string, opts: { cents?: number; category?: string; subscription?: boolean; cadence?: string; status?: string } = {}) {
  await db.run(
    `INSERT INTO recurring_series (id, account_id, label, cadence, typical_amount_cents, first_date, last_date, next_expected_date, status, is_subscription, category_id, charge_count, created_at)
     VALUES (?, 'card', ?, ?, ?, '2023-12-01', ?, ?, ?, ?, ?, 3, '2020-01-01T00:00:00Z')`,
    [id, label, opts.cadence ?? "yearly", opts.cents ?? -6000, `${Number(next.slice(0, 4)) - 1}${next.slice(4)}`, next, opts.status ?? "active", opts.subscription === false ? 0 : 1, opts.category ?? null],
  );
}
async function contribute(id: string, date: string, cents: number) {
  await db.run(
    "INSERT INTO investment_transactions (id, account_id, external_id, date, type, subtype, amount_cents, description) VALUES (?, ?, 'x' || ?, ?, 'cash', 'contribution', ?, 'CONTRIBUTION')",
    [`i${n}`, id, n++, date, cents],
  );
}
async function document(id: string, kind: string) {
  await db.run("INSERT INTO documents (id, sha256, kind, title, original_name, stored_path, bytes, status, imported_at) VALUES (?, ?, ?, 'A file', 'file.pdf', 'file.pdf', 1, 'parsed', '2020-01-01T00:00:00Z')", [id, id, kind]);
}
async function paycheck(date: string, person = "jordan") {
  const id = `p${n++}`;
  await document(id, "pay_stub");
  await db.run("INSERT INTO paychecks (id, stub_key, document_id, person, employer, pay_date, gross_cents, net_cents, created_at) VALUES (?, ?, ?, ?, 'Contoso', ?, 300000, 220000, '2020-01-01T00:00:00Z')", [id, id, id, person, date]);
}
const allowance = (extra: Record<string, unknown> = {}) =>
  saveBenefit(deps, { person_name: "Jordan", plan: "EyeMed vision", name: "Glasses", kind: "allowance", amount_cents: 30000, period: "calendar_year", ...extra });
const open = async () => (await listFindings(db, today())).filter((f) => f.created_by?.startsWith("watcher:"));
const titles = async () => {
  await refreshFindings(deps);
  return (await open()).map((f) => f.title);
};

describe("the frame", () => {
  it("shows a benefit as a finding or as an alert, never both", async () => {
    await allowance();
    // Before this, the same benefit was an open alert.
    const [was] = await desiredAlerts(db, today());
    await db.run("INSERT INTO alerts (id, kind, message, data, created_at, key) VALUES ('a', 'benefit', ?, '{}', '2026-11-01T00:00:00Z', ?)", [was!.message, was!.key]);
    expect(await listAlerts(db)).toHaveLength(1);
    await refreshAlerts(deps);
    expect(await open()).toHaveLength(1);
    expect(await listAlerts(db)).toHaveLength(0);
    const items = (await needsYou(db, today(), new Date(clock))).filter((i) => /glasses/i.test(i.title));
    expect(items.map((i) => i.source)).toEqual(["finding"]);
  });

  it("keeps a dismissed finding away on the next run, and its alert too", async () => {
    await allowance();
    await refreshAlerts(deps);
    const [f] = await open();
    await updateFinding(deps, f!.id, { status: "dismissed" });
    for (const day of ["2026-11-11", "2026-12-15", "2026-12-31"]) {
      setDay(day);
      await refreshAlerts(deps);
      expect(await open()).toHaveLength(0);
      expect(await listAlerts(db)).toHaveLength(0);
    }
    expect((await listFindings(db, today(), { all: true })).filter((x) => x.key === f!.key)).toHaveLength(1);
  });

  it("doesn't raise what was already dismissed as an alert", async () => {
    await allowance();
    await db.run("INSERT INTO alerts (id, kind, message, created_at, dismissed_at, key) VALUES ('a', 'benefit', 'x', '2026-10-01T00:00:00Z', '2026-10-02T00:00:00Z', 'benefit:jordan:eyemed-vision:2026-12-31:notice')");
    await refreshAlerts(deps);
    expect(await open()).toHaveLength(0);
    expect(await listAlerts(db)).toHaveLength(0);
  });

  it("goes away when the money is used, and comes back when that's undone", async () => {
    await allowance();
    const id = (await db.all<{ id: string }>("SELECT id FROM benefits"))[0]!.id;
    await refreshAlerts(deps);
    const use = await recordBenefitUse(deps, { benefit_id: id, used_on: "2026-11-09", amount_cents: 30000 });
    await refreshAlerts(deps);
    expect(await open()).toHaveLength(0);
    expect((await briefDecision(db, today(), new Date(clock))).needed).toBe(false);
    await undo(deps, use.batch_id!);
    await refreshAlerts(deps);
    expect((await open()).map((f) => f.status)).toEqual(["new"]);
  });

  it("goes in a brief once, and once more when it becomes important", async () => {
    await allowance();
    await refreshAlerts(deps);
    const [f] = await open();
    expect(f).toMatchObject({ priority: "normal", status: "new" });
    await saveBrief(deps, { kind: "morning", text: "Glasses", finding_ids: [f!.id] });
    setDay("2026-11-20");
    await refreshAlerts(deps);
    expect((await open())[0]!.status).toBe("briefed");
    setDay("2026-12-12");
    await refreshAlerts(deps);
    expect((await open())[0]).toMatchObject({ priority: "high", status: "new" });
  });

  it("undoes a dismissal although the wording moved since", async () => {
    await allowance();
    await refreshAlerts(deps);
    const accepted = await updateFinding(deps, (await open())[0]!.id, { status: "accepted" });
    setDay("2026-12-12");
    await refreshAlerts(deps);
    expect((await open())[0]).toMatchObject({ status: "accepted", priority: "high" });
    const r = await undo(deps, accepted.batch_id);
    expect(r.skipped).toEqual([]);
    expect((await open())[0]).toMatchObject({ status: "new", priority: "high" });
  });

  it("leaves findings it didn't raise alone, and a broken detector takes nothing away", async () => {
    await saveFinding(deps, { key: "idea:quotes", kind: "idea", title: "Get quotes" });
    await allowance();
    await refreshAlerts(deps);
    const log = console.error;
    console.error = () => {};
    try {
      await refreshFindings(deps, [
        {
          name: "benefits",
          detect: async () => {
            throw new Error("no");
          },
        },
      ]);
    } finally {
      console.error = log;
    }
    expect((await listFindings(db, today())).map((f) => f.key).sort()).toEqual(["benefit:jordan:eyemed-vision:2026-12-31", "idea:quotes"]);
  });

  it("lists a due download once in Needs you, and copes with an account that has no balance yet", async () => {
    await db.run("INSERT INTO accounts (id, owner_id, name, type, tax_treatment, currency, feed, created_at) VALUES ('car', 'jordan', 'Car', 'property', 'none', 'USD', 'manual', '2020-01-01T00:00:00Z')");
    await paycheck("2026-10-09", "owner-1");
    await paycheck("2026-10-23", "owner-1");
    await refreshAlerts(deps);
    expect((await listAlerts(db)).map((a) => a.kind)).toEqual(["task"]);
    expect((await needsYou(db, today(), new Date(clock))).map((i) => i.id).sort()).toEqual(["task:manual_balances", "task:pay_stub"]);
  });

  it("notifies once, and again when it becomes important", async () => {
    await allowance();
    await yearly("policy", "Acorn Insurance", "2026-11-25", { category: "transport.car-insurance", subscription: false });
    await refreshAlerts(deps);
    const first = await findingsToNotify(db, today(), []);
    // A low one waits on the Advisor page.
    expect(first.map((f) => f.finding.kind)).toEqual(["use_it_or_lose_it"]);
    const sent = first.map((f) => f.mark);
    expect(await findingsToNotify(db, today(), sent)).toEqual([]);
    setDay("2026-12-12");
    await refreshAlerts(deps);
    expect(await findingsToNotify(db, today(), sent)).toHaveLength(1);
  });
});

describe("benefits", () => {
  it("raises what is lost at year end, with its value; not what carries over or resets far off", async () => {
    await allowance();
    await saveBenefit(deps, { person_name: "Jordan", plan: "Health FSA", name: "2026 FSA money", kind: "account", amount_cents: 100000, carryover_cents: 64000, period: "calendar_year", ends_on: "2026-12-31", claim_days: 90 });
    await refreshFindings(deps);
    const found = await open();
    expect(found.map((f) => [f.title, f.value_cents, f.due_on])).toEqual([
      ["Jordan's EyeMed vision, by Dec 31: the whole $300 glasses allowance", 30000, "2026-12-31"],
      ["Jordan's Health FSA, by Dec 31: $360 of FSA money (beyond the $640 that carries over)", 36000, "2026-12-31"],
    ]);
    expect(found.find((f) => f.title.includes("FSA"))!.detail).toContain("Claims for it can be filed until Mar 31, 2027.");
  });

  it("stays quiet about FSA money that all carries over, and about a benefit reset months away", async () => {
    await saveBenefit(deps, { person_name: "Jordan", plan: "Health FSA", name: "2026 FSA money", kind: "account", amount_cents: 60000, carryover_cents: 64000, period: "calendar_year", ends_on: "2026-12-31" });
    expect(await titles()).toEqual([]);
    await allowance();
    setDay("2026-09-01");
    expect(await titles()).toEqual([]);
  });
});

describe("card credits on an anniversary", () => {
  const credit = (extra: Record<string, unknown> = {}) =>
    saveBenefit(deps, { person_name: "Jordan", plan: "Summit card", name: "Travel credit", kind: "allowance", amount_cents: 30000, period: "calendar_year", resets_on: "01-20", ...extra });

  it("goes by the card's year, not December 31", async () => {
    await credit();
    await refreshFindings(deps);
    expect((await open()).map((f) => [f.title, f.due_on, f.value_cents, f.created_by])).toEqual([
      ["Jordan's Summit card, by Jan 19, 2027: the whole $300 travel credit", "2027-01-19", 30000, "watcher:anniversary_credits"],
    ]);
    // The new card year starts a new finding, months ahead of its own end.
    setDay("2027-01-20");
    expect(await titles()).toEqual([]);
  });

  it("stays quiet when the credit renews months from now", async () => {
    await credit({ resets_on: "06-20" });
    expect(await titles()).toEqual([]);
  });

  it("stays quiet when it was used in this card year, but not for a use in the last one", async () => {
    await credit();
    const id = (await db.all<{ id: string }>("SELECT id FROM benefits"))[0]!.id;
    await recordBenefitUse(deps, { benefit_id: id, used_on: "2026-01-10", amount_cents: 30000 });
    expect(await titles()).toHaveLength(1);
    await recordBenefitUse(deps, { benefit_id: id, used_on: "2026-02-10", amount_cents: 30000 });
    expect(await titles()).toEqual([]);
  });
});

describe("renewals", () => {
  it("raises yearly subscriptions and policies due within a month", async () => {
    await yearly("club", "Trailhead Club", "2026-12-01", { cents: -9900 });
    await yearly("policy", "Acorn Insurance", "2026-12-05", { category: "transport.car-insurance", subscription: false, cents: -84050 });
    await refreshFindings(deps);
    expect((await open()).map((f) => [f.title, f.kind, f.priority, f.action])).toEqual([
      ["Trailhead Club renews around Dec 1 for about $99", "subscription", "normal", "Still want it? If not, cancel before Dec 1."],
      ["Acorn Insurance renews around Dec 5 for about $840.50", "deadline", "low", "Compare prices before Dec 5, while changing is easy."],
    ]);
    // Charged: the next one is a year off.
    await db.run("UPDATE recurring_series SET next_expected_date = '2027-12-01' WHERE id = 'club'");
    expect(await titles()).toHaveLength(1);
  });

  it("stays quiet on the look-alikes: monthly, months away, cancelled, or not a renewal", async () => {
    await yearly("music", "Wavelength Radio", "2026-11-20", { cadence: "monthly" });
    await yearly("later", "Domain Names Inc", "2027-02-20");
    await yearly("ended", "Old Magazine", "2026-11-20", { status: "ended" });
    await yearly("ignored", "Ignored Club", "2026-11-20", { status: "ignored" });
    await yearly("tax", "County Treasurer", "2026-11-20", { category: "housing.property-tax", subscription: false });
    expect(await titles()).toEqual([]);
  });
});

describe("tax dates", () => {
  it("raises the next estimated payment for a household that makes them", async () => {
    await charge("2026-04-14", -120000, "IRS USATAXPYMT");
    await charge("2026-06-14", -120000, "IRS USATAXPYMT");
    await charge("2026-09-12", -130000, "IRS USATAXPYMT");
    expect(await titles()).toEqual([]);
    setDay("2026-12-27");
    await refreshFindings(deps);
    const [f] = await open();
    expect(f).toMatchObject({ key: "tax:estimated:2026:4", title: "Estimated tax payment 4 of 4 for 2026 is due Jan 15, 2027", due_on: "2027-01-15", value_cents: 130000, priority: "normal" });
    expect(f!.sources[0]).toBe("IRS Form 1040-ES (2026), Payment Due Dates");
    setDay("2027-01-09");
    await refreshFindings(deps);
    expect((await open()).find((x) => x.key === "tax:estimated:2026:4")!.priority).toBe("high");
    // Paid: gone.
    setDay("2027-01-12");
    await charge("2027-01-10", -130000, "IRS USATAXPYMT");
    expect(await titles()).toEqual([]);
  });

  it("stays quiet for a balance paid in April, a June refund or a state payment", async () => {
    await charge("2026-04-14", -120000, "IRS USATAXPYMT");
    await charge("2026-06-14", 80000, "IRS TREAS 310 TAX REF");
    await charge("2026-09-12", -30000, "STATE DEPT OF REVENUE");
    await charge("2026-09-13", -3000, "FIRST STREET DINER");
    setDay("2026-12-27");
    expect(await titles()).toEqual([]);
  });

  it("raises the return until it's saved, and only for a year with pay", async () => {
    setDay("2027-02-20");
    await paycheck("2026-12-15");
    expect(await titles()).toEqual([]);
    setDay("2027-03-05");
    expect(await titles()).toEqual(["The 2026 federal tax return is due Apr 15"]);
    await document("ret", "tax_return");
    await db.run("INSERT INTO tax_forms (id, document_id, form, tax_year, boxes, codes, created_at) VALUES ('f', 'ret', '1040', 2026, '{}', '[]', '2027-03-06T00:00:00Z')");
    expect(await titles()).toEqual([]);
  });

  it("raises last year's IRA and HSA room until the filing day", async () => {
    await account("roth", "Roth IRA", "roth ira");
    await account("hsa", "HSA", "hsa");
    await account("k", "401(k)", "401k");
    await contribute("roth", "2026-05-01", 600000);
    await contribute("hsa", "2026-05-01", 875000);
    await contribute("k", "2026-05-01", 1000000);
    expect(await titles()).toEqual([]);
    setDay("2027-01-10");
    await refreshFindings(deps);
    // The HSA is full (family limit) and a 401(k) closes on December 31.
    expect((await open()).map((f) => [f.title, f.value_cents, f.due_on, f.priority])).toEqual([["Jordan can still put up to $1,500 in an IRA for 2026", 150000, "2027-04-15", "low"]]);
    await contribute("roth", "2027-01-12", 150000);
    await refreshFindings(deps);
    expect((await open())[0]!.detail).toContain("$1,500 went in since January; if that was marked for 2026, there's less room.");
    setDay("2027-04-16");
    expect(await titles()).toEqual([]);
  });

  it("raises someone who skipped the year, and not an account nobody pays into", async () => {
    await account("roth", "Roth IRA", "roth ira");
    await account("old", "Rollover IRA", "rollover ira");
    await contribute("roth", "2025-03-01", 700000);
    setDay("2027-01-10");
    await refreshFindings(deps);
    expect((await open()).map((f) => f.value_cents)).toEqual([750000]);
  });

  it("says so, and stays quiet, for a year whose IRS dates aren't on file", async () => {
    await account("roth", "Roth IRA", "roth ira");
    await contribute("roth", "2027-05-01", 600000);
    await paycheck("2027-12-15");
    setDay("2028-03-05");
    expect(await titles()).toEqual([]);
    expect(await watchGaps(db)).toEqual(["The due date of the 2027 return: the IRS date isn't on file.", "IRA and HSA room for 2027: the IRS limits or dates aren't on file."]);
  });
});
