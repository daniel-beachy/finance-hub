import { beforeEach, describe, expect, it } from "vitest";
import {
  type BillInput, comingCharges, type CoreDeps, createMcpServer, isRise, listAlerts, listBills, listFindings, listRecurring, needsYou, removeBill, saveBill, settle, undo, upcomingCharges, updateFinding, withBills,
} from "../src/index.ts";
import { makeDeps } from "./helpers.ts";

// Everything here is made up. Today is 2026-11-10.

let deps: CoreDeps;
let n: number;
let clock: number;
const setDay = (day: string) => {
  clock = Date.parse(`${day}T18:00:00Z`);
};
const today = () => new Date(clock).toISOString().slice(0, 10);

beforeEach(async () => {
  ({ deps } = await makeDeps(undefined));
  n = 0;
  setDay("2026-11-10");
  deps.now = () => {
    clock += 1000;
    return new Date(clock);
  };
  await deps.db.run("INSERT INTO accounts (id, owner_id, name, type, tax_treatment, currency, feed, mask, created_at) VALUES ('bank', (SELECT id FROM owners LIMIT 1), 'Harbor checking', 'depository', 'none', 'USD', 'plaid', '4321', '2025-01-01T00:00:00Z')");
});

async function charge(date: string, cents: number, merchant: string, opts: { category?: string; pending?: boolean } = {}) {
  const id = `t${n++}`;
  await deps.db.run(
    `INSERT INTO transactions (id, account_id, source, external_id, pending, posted_date, amount_cents, description_raw, merchant_raw, category_id, category_source, reviewed_at, created_at, updated_at)
     VALUES (?, 'bank', 'plaid', ?, ?, ?, ?, ?, ?, ?, 'manual', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    [id, id, opts.pending ? 1 : 0, date, cents, merchant.toUpperCase(), merchant, opts.category ?? "utilities.internet"],
  );
  return id;
}
const monthly = async (merchant: string, day: string, amounts: [month: string, cents: number][], category?: string) => {
  for (const [month, cents] of amounts) await charge(`${month}-${day}`, cents, merchant, { category });
};
const bill = (extra: Partial<BillInput> = {}) => saveBill(deps, { kind: "bill", payee: "Harbor Water", due_on: "2026-11-20", amount_cents: 6400, autopay: false, ...extra });
const renewal = (extra: Partial<BillInput> = {}) => saveBill(deps, { kind: "renewal", payee: "Trailhead Club", due_on: "2026-12-20", amount_cents: 9900, ...extra });
/** The hub's own open findings about bills, renewals and prices, after a settle. */
const raised = async () => {
  await settle(deps);
  return (await listFindings(deps.db, today())).filter((f) => /^watcher:(bills|renewals|prices)$/.test(f.created_by ?? ""));
};
const titles = async () => (await raised()).map((f) => f.title);

describe("bills as deadlines", () => {
  it("raises a bill to pay by hand two weeks ahead, until its payment shows", async () => {
    await bill({ due_on: "2026-11-30" });
    expect(await titles()).toEqual([]);
    setDay("2026-11-17");
    const [f] = await raised();
    expect(f).toMatchObject({ title: "Harbor Water bill of $64 is due Nov 30", kind: "deadline", priority: "normal", due_on: "2026-11-30", action: "Pay it by Nov 30." });
    expect((await needsYou(deps.db, today(), new Date(clock))).map((i) => i.title)).toContain(f!.title);
    setDay("2026-11-27");
    expect((await raised())[0]!.priority).toBe("high");
    // A look-alike: the right amount at another company.
    await charge("2026-11-27", -6400, "Corner Diner");
    expect(await titles()).toHaveLength(1);
    await charge("2026-11-28", -6400, "Harbor Water", { pending: true });
    expect(await titles()).toEqual([]);
    expect((await listBills(deps.db))[0]!.paid).toMatchObject({ date: "2026-11-28", amount_cents: -6400 });
  });

  it("says nothing about one that pays itself, unless the day passes without a charge", async () => {
    await bill({ autopay: true });
    await bill({ payee: "Fernway Gas", autopay: true });
    expect(await titles()).toEqual([]);
    await charge("2026-11-21", -6400, "Harbor Water");
    setDay("2026-11-23");
    expect(await titles()).toEqual([]);
    setDay("2026-11-24");
    const [f, ...rest] = await raised();
    expect(rest).toEqual([]);
    expect(f).toMatchObject({ title: "No payment seen for the Fernway Gas bill of $64, due Nov 20", priority: "high" });
    // Two weeks on it isn't news any more.
    setDay("2026-12-05");
    expect(await titles()).toEqual([]);
  });

  it("doesn't take last month's payment, or one payment twice", async () => {
    await monthly("Harbor Water", "19", [["2026-08", -6400], ["2026-09", -6400], ["2026-10", -6400]]);
    await bill();
    await bill({ due_on: "2026-11-21", account_mask: "77" });
    expect((await listBills(deps.db)).map((b) => b.paid)).toEqual([null, null]);
    await charge("2026-11-19", -6400, "Harbor Water");
    expect((await listBills(deps.db)).map((b) => b.paid?.date ?? null)).toEqual(["2026-11-19", null]);
  });

  it("counts a charge with tax or a card fee on top, and not a bigger one", async () => {
    await bill();
    await charge("2026-11-18", -9000, "Harbor Water");
    expect(await titles()).toHaveLength(1);
    await charge("2026-11-19", -6560, "Harbor Water");
    expect(await titles()).toEqual([]);
  });

  it("with no amount, takes the one charge that day brings, and doesn't choose between two", async () => {
    await bill({ amount_cents: undefined });
    expect(await titles()).toEqual(["Harbor Water bill is due Nov 20"]);
    await charge("2026-11-19", -5000, "Harbor Water");
    expect(await titles()).toEqual([]);
    await charge("2026-11-19", -7000, "Harbor Water");
    expect(await titles()).toHaveLength(1);
  });

  it("stands in for the late-charge alert of the same bill", async () => {
    await monthly("Harbor Water", "05", [["2026-07", -6400], ["2026-08", -6400], ["2026-09", -6400]]);
    await settle(deps);
    const late = async () => (await listAlerts(deps.db)).filter((a) => a.kind === "missed_recurring").length;
    expect(await late()).toBe(1);
    await bill({ due_on: "2026-11-05" });
    expect(await titles()).toEqual(["No payment seen for the Harbor Water bill of $64, due Nov 5"]);
    expect(await late()).toBe(0);
  });

  it("keeps a bill marked done away", async () => {
    await bill();
    const [f] = await raised();
    await updateFinding(deps, f!.id, { status: "done" });
    for (const day of ["2026-11-18", "2026-11-25"]) {
      setDay(day);
      expect(await titles()).toEqual([]);
    }
  });
});

describe("renewal notices", () => {
  const club = () => monthly("Trailhead Club", "20", [["2023-12", -9900], ["2024-12", -9900], ["2025-12", -9900]], "health.fitness");

  it("raises a notice two months ahead, with the day and price it gives", async () => {
    await renewal({ due_on: "2027-01-20" });
    expect(await titles()).toEqual([]);
    setDay("2026-11-25");
    expect((await raised()).map((f) => [f.title, f.kind, f.due_on, f.value_cents, f.action])).toEqual([
      ["Trailhead Club renews Jan 20, 2027 for $99", "subscription", "2027-01-20", 9900, "Still want it? If not, cancel before Jan 20, 2027."],
    ]);
    // Charged, with the tax the notice left out.
    setDay("2027-01-21");
    await charge("2027-01-20", -10890, "Trailhead Club");
    expect(await titles()).toEqual([]);
  });

  it("takes the place of the yearly charge's own finding, and keeps its answer", async () => {
    await club();
    setDay("2026-11-28");
    const [guess] = await raised();
    expect(guess!.title).toBe("Trailhead Club renews around Dec 20 for about $99");
    await renewal({ due_on: "2026-12-18" });
    const [now, ...rest] = await raised();
    expect(rest).toEqual([]);
    expect(now).toMatchObject({ id: guess!.id, title: "Trailhead Club renews Dec 18 for $99" });
    await updateFinding(deps, now!.id, { status: "dismissed" });
    expect(await titles()).toEqual([]);
  });

  it("raises a higher price instead, even after the renewal itself was dismissed", async () => {
    await club();
    setDay("2026-11-28");
    await updateFinding(deps, (await raised())[0]!.id, { status: "dismissed" });
    await renewal({ amount_cents: 12900 });
    const [f, ...rest] = await raised();
    expect(rest).toEqual([]);
    expect(f).toMatchObject({ title: "Trailhead Club goes up from $99 to $129 on Dec 20", created_by: "watcher:prices", value_cents: 3000, due_on: "2026-12-20", priority: "normal" });
    expect(f!.detail).toBe("Last time it was $99, on Dec 20, 2025. That is $30 more.");
  });
});

describe("a price above last time", () => {
  it("compares with the last charge when the price is steady, and calls it one thing before and after it charges", async () => {
    await monthly("Fernway Internet", "18", [["2026-08", -7000], ["2026-09", -7000], ["2026-10", -7000]]);
    await saveBill(deps, { kind: "renewal", payee: "Fernway Internet", due_on: "2026-11-18", amount_cents: 7900 });
    const [before] = await raised();
    expect(before).toMatchObject({ title: "Fernway Internet goes up from $70 to $79 on Nov 18", value_cents: 10800 });
    await updateFinding(deps, before!.id, { status: "dismissed" });
    setDay("2026-11-20");
    await charge("2026-11-18", -7900, "Fernway Internet");
    // Known and dismissed, so the charge isn't news, as a finding or as an alert.
    expect(await titles()).toEqual([]);
    expect((await listAlerts(deps.db)).filter((a) => a.kind === "price_increase")).toEqual([]);
    expect((await listRecurring(deps.db, today()))[0]).toMatchObject({ amount_cents: -7900, previous_amount_cents: -7000 });
  });

  it("still knows a year and more later that a rise was announced, and raises the next one", async () => {
    setDay("2025-11-10");
    await monthly("Fernway Internet", "05", [["2025-09", -1500], ["2025-10", -1500], ["2025-11", -1500]]);
    await saveBill(deps, { kind: "renewal", payee: "Fernway Internet", due_on: "2025-12-05", amount_cents: 1800 });
    const [announced] = await raised();
    expect(announced!.title).toBe("Fernway Internet goes up from $15 to $18 on Dec 5");
    await updateFinding(deps, announced!.id, { status: "dismissed" });
    await monthly("Fernway Internet", "05", ["2025-12", ...Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, "0")}`), "2027-01"].map((m) => [m, -1800]));
    // 401 days after the notice's day.
    setDay("2027-01-10");
    expect(await titles()).toEqual([]);
    await charge("2027-02-05", -2100, "Fernway Internet");
    setDay("2027-02-06");
    expect(await titles()).toEqual(["Fernway Internet went up from $18 to $21 a month"]);
  });

  it("puts the notice's day and price in the coming charges, once", async () => {
    await monthly("Fernway Internet", "18", [["2026-08", -7000], ["2026-09", -7000], ["2026-10", -7000]]);
    await saveBill(deps, { kind: "renewal", payee: "Fernway Internet", due_on: "2026-11-19", amount_cents: 7900 });
    await settle(deps);
    const coming = async () => withBills(upcomingCharges(await listRecurring(deps.db, today()), today(), 40), await listBills(deps.db), today()).map((u) => [u.date, u.amount_cents]);
    expect(await coming()).toEqual([["2026-11-19", -7900], ["2026-12-18", -7000]]);
  });

  it("puts a bill in place of one coming charge, the nearest", async () => {
    const coming = async (days = 30) => withBills(upcomingCharges(await listRecurring(deps.db, today()), today(), days), await listBills(deps.db), today()).map((u) => [u.date, u.amount_cents / 100]);
    for (const day of ["2026-10-01", "2026-10-15", "2026-10-29"]) await charge(day, -8000, "Fernway Internet");
    await settle(deps);
    expect(await coming()).toEqual([["2026-11-12", -80], ["2026-11-26", -80], ["2026-12-10", -80]]);
    // As far from one as from the other: it's the first one that comes late.
    const { bill_id } = await saveBill(deps, { kind: "bill", payee: "Fernway Internet", due_on: "2026-11-19", amount_cents: 9000 });
    expect(await coming()).toEqual([["2026-11-19", -90], ["2026-11-26", -80], ["2026-12-10", -80]]);
    await saveBill(deps, { id: bill_id, due_on: "2026-11-25" });
    expect(await coming()).toEqual([["2026-11-12", -80], ["2026-11-25", -90], ["2026-12-10", -80]]);
    // A second bill takes the charge nearest to it, not one that is taken.
    await saveBill(deps, { kind: "bill", payee: "Fernway Internet", due_on: "2026-12-09", amount_cents: 8500 });
    expect(await coming()).toEqual([["2026-11-12", -80], ["2026-11-25", -90], ["2026-12-09", -85]]);
  });

  it("puts a bill in place of a weekly charge due the same day, and leaves the weeks around it", async () => {
    for (const day of ["2026-10-20", "2026-10-27", "2026-11-03", "2026-11-10"]) await charge(day, -2500, "Trailhead Lessons", { category: "personal.education" });
    await saveBill(deps, { kind: "bill", payee: "Trailhead Lessons", due_on: "2026-11-24", amount_cents: 3000 });
    await settle(deps);
    const coming = withBills(upcomingCharges(await listRecurring(deps.db, today()), today(), 28), await listBills(deps.db), today());
    expect(coming.map((u) => [u.date, u.amount_cents])).toEqual([["2026-11-17", -2500], ["2026-11-24", -3000], ["2026-12-01", -2500], ["2026-12-08", -2500]]);
  });

  it("doesn't lose a charge to a bill that belongs to one just past the end", async () => {
    for (const day of ["2026-10-20", "2026-10-27", "2026-11-03", "2026-11-10"]) await charge(day, -2500, "Trailhead Lessons", { category: "personal.education" });
    await saveBill(deps, { kind: "bill", payee: "Trailhead Lessons", due_on: "2026-11-24", amount_cents: 3000 });
    await settle(deps);
    const coming = async (days: number) => comingCharges(await listRecurring(deps.db, today()), await listBills(deps.db), today(), days).map((u) => [u.date, u.amount_cents]);
    const all = [["2026-11-17", -2500], ["2026-11-24", -3000], ["2026-12-01", -2500], ["2026-12-08", -2500], ["2026-12-15", -2500], ["2026-12-22", -2500]];
    // Today is November 11 or 12: the 24th is outside 7 days, inside 14.
    expect(await coming(7)).toEqual(all.slice(0, 1));
    expect(await coming(14)).toEqual(all.slice(0, 2));
    expect(await coming(30)).toEqual(all.slice(0, 4));
    expect(await coming(42)).toEqual(all);
  });

  it("raises a step up nobody announced, once, with its yearly cost", async () => {
    await monthly("Fernway Internet", "08", [["2026-07", -7000], ["2026-08", -7000], ["2026-09", -7000], ["2026-10", -7000], ["2026-11", -8000]]);
    const found = await raised();
    expect(found.map((f) => [f.title, f.value_cents, f.priority, f.due_on])).toEqual([["Fernway Internet went up from $70 to $80 a month", 12000, "normal", null]]);
    expect((await listAlerts(deps.db)).filter((a) => a.kind === "price_increase")).toEqual([]);
  });

  it("is quiet when the price went down, or stayed", async () => {
    await monthly("Fernway Internet", "08", [["2026-07", -8000], ["2026-08", -8000], ["2026-09", -8000], ["2026-10", -8000], ["2026-11", -7000]]);
    await monthly("Trailhead Club", "20", [["2026-08", -9900], ["2026-09", -9900], ["2026-10", -9900]]);
    await renewal({ due_on: "2026-11-20" });
    expect(await titles()).toEqual(["Trailhead Club renews Nov 20 for $99"]);
  });

  it("holds a bill that varies against the most in a year, not against last month", async () => {
    await monthly("Lantern Power", "15", [["2026-02", -14000], ["2026-03", -11000], ["2026-04", -9000], ["2026-05", -8000], ["2026-06", -7500], ["2026-07", -7600], ["2026-08", -8200], ["2026-09", -8000], ["2026-10", -9000]], "utilities.energy");
    const power = (cents: number) => saveBill(deps, { kind: "bill", payee: "Lantern Power", due_on: "2026-11-15", amount_cents: cents, autopay: true });
    // Up a third on October, as autumn does.
    await power(12000);
    expect(await titles()).toEqual([]);
    expect((await listBills(deps.db))[0]!.last).toEqual({ cents: 14000, on: "2026-02-15", from: "most" });
    await power(16500);
    expect((await raised()).map((f) => [f.title, f.detail, f.value_cents])).toEqual([["Lantern Power's $165 bill is its highest in a year", "The most in the past year was $140, on Feb 15. This one is $25 more.", 2500]]);
  });

  it("takes the notice's own word for the old price, then an earlier bill", async () => {
    const { bill_id } = await renewal({ payee: "Acorn Insurance", amount_cents: 90000, last_amount_cents: 84000 });
    expect((await listBills(deps.db))[0]).toMatchObject({ last: { cents: 84000, on: null, from: "notice" }, rise_cents: 6000 });
    await removeBill(deps, bill_id);
    await renewal({ due_on: "2026-06-20", amount_cents: 5000 });
    await renewal({ due_on: "2026-12-20", amount_cents: 6000 });
    expect((await listBills(deps.db, { from: "2026-11-01" }))[0]).toMatchObject({ last: { cents: 5000, on: "2026-06-20", from: "last" }, rise_cents: 1000 });
  });

  it("never compares with something else the same store sells", async () => {
    await charge("2025-12-20", -1500, "Trailhead Club");
    await charge("2026-10-20", -2100, "Trailhead Club");
    await monthly("Trailhead Club", "03", [["2026-08", -1499], ["2026-09", -1499], ["2026-10", -1499], ["2026-11", -1499]]);
    await renewal();
    expect((await listBills(deps.db))[0]).toMatchObject({ last: null, rise_cents: null, series: null });
  });

  it("doesn't call a cent or a tax rate a rise", () => {
    expect([isRise(1000, 1049), isRise(1000, 1050), isRise(10000, 10150), isRise(10000, 10200)]).toEqual([false, true, false, true]);
  });
});

describe("saving", () => {
  it("changes the entry a reminder repeats, keeps what it leaves out, and undoes", async () => {
    const first = await bill();
    const again = await saveBill(deps, { kind: "bill", payee: "HARBOR WATER", due_on: "2026-11-20", amount_cents: 6500 });
    expect(again.bill_id).toBe(first.bill_id);
    expect(await listBills(deps.db)).toMatchObject([{ amount_cents: 6500, autopay: false }]);
    expect((await saveBill(deps, { kind: "bill", payee: "HARBOR WATER", due_on: "2026-11-20", amount_cents: 6500 })).change_ids).toEqual([]);
    await undo(deps, again.batch_id);
    expect(await listBills(deps.db)).toMatchObject([{ payee: "Harbor Water", amount_cents: 6400 }]);
    const gone = await removeBill(deps, first.bill_id);
    expect(await listBills(deps.db)).toEqual([]);
    await undo(deps, gone.batch_id);
    await saveBill(deps, { id: first.bill_id, due_on: "2026-11-25" });
    expect(await listBills(deps.db)).toMatchObject([{ due_on: "2026-11-25", amount_cents: 6400 }]);
    const other = await bill();
    await expect(saveBill(deps, { id: other.bill_id, due_on: "2026-11-25" })).rejects.toThrow(/already due that day/);
  });

  it("refuses anything but its fields, so a message's words can't be kept", async () => {
    const words = "Dear customer, your statement is ready";
    await expect(bill({ body: words } as never)).rejects.toThrow(/never kept/);
    await expect(bill({ payee: `Harbor Water\n${words}` })).rejects.toThrow(/single line/);
    await expect(bill({ payee: "x".repeat(81) })).rejects.toThrow(/at most 80/);
    for (const bad of [{ due_on: "2026-02-30" }, { amount_cents: 0 }, { amount_cents: 12.5 }, { kind: "letter" }, { autopay: "maybe" }, { account_mask: "a b c" }]) await expect(bill(bad as never), JSON.stringify(bad)).rejects.toThrow();
    await expect(saveBill(deps, { kind: "bill", payee: "Harbor Water" })).rejects.toThrow(/due_on is required/);
    expect(await listBills(deps.db)).toEqual([]);
  });

  it("works through Claude's tools, with numbers sent as text too", async () => {
    const tool = async (name: string, args: Record<string, unknown> = {}) => {
      const res = (await createMcpServer({ read: deps.db, deps }).handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })) as any;
      if (res.result.isError) throw new Error(res.result.content[0].text);
      return JSON.parse(res.result.content[0].text);
    };
    const saved = await tool("save_bill", { kind: "bill", payee: "Harbor Water", due_on: "2026-11-20", amount_cents: "6400", autopay: "false" });
    expect(saved.bill).toMatchObject({ payee: "Harbor Water", amount_cents: 6400, autopay: false, paid: null });
    expect((await listFindings(deps.db, today())).map((f) => f.title)).toEqual(["Harbor Water bill of $64 is due Nov 20"]);
    expect((await tool("bills")).bills).toHaveLength(1);
    await expect(tool("save_bill", { kind: "bill", payee: "Harbor Water", due_on: "2026-11-20", subject: "Your bill" })).rejects.toThrow(/never kept/);
    await tool("save_bill", { id: saved.bill_id, remove: true });
    expect(await listFindings(deps.db, today())).toEqual([]);
  });
});
