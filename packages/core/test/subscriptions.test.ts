import { beforeEach, describe, expect, it } from "vitest";
import { type CoreDeps, detectSeries, listAlerts, listFindings, listRecurring, needsYou, saveBill, settle, stepKind, updateFinding, updateRecurring, watchGaps } from "../src/index.ts";
import { makeDeps } from "./helpers.ts";

// Everything here is made up. Today is 2026-11-10.

let deps: CoreDeps;
let n: number;
let clock: number;
const setDay = (day: string) => {
  clock = Date.parse(`${day}T18:00:00Z`);
};
const today = () => new Date(clock).toISOString().slice(0, 10);

async function account(id: string, name: string, owner?: string) {
  await deps.db.run(
    "INSERT INTO accounts (id, owner_id, name, type, tax_treatment, currency, feed, created_at) VALUES (?, COALESCE(?, (SELECT id FROM owners ORDER BY id LIMIT 1)), ?, 'credit', 'none', 'USD', 'plaid', '2025-01-01T00:00:00Z')",
    [id, owner ?? null, name],
  );
}

beforeEach(async () => {
  ({ deps } = await makeDeps(undefined));
  n = 0;
  setDay("2026-11-10");
  deps.now = () => {
    clock += 1000;
    return new Date(clock);
  };
  await account("blue", "Harbor card");
  await account("red", "Summit card");
  // History goes back well before anything below.
  await charge("2024-01-02", -100, "Corner Diner", { category: "food.coffee" });
  await charge("2024-01-02", -100, "Corner Diner", { category: "food.coffee", account: "red" });
});

interface Options {
  category?: string;
  account?: string;
  printed?: string;
}
async function charge(date: string, cents: number, merchant: string, opts: Options = {}) {
  const id = `t${n++}`;
  await deps.db.run(
    `INSERT INTO transactions (id, account_id, source, external_id, pending, posted_date, amount_cents, description_raw, merchant_raw, category_id, category_source, reviewed_at, created_at, updated_at)
     VALUES (?, ?, 'plaid', ?, 0, ?, ?, ?, ?, ?, 'manual', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    [id, opts.account ?? "blue", id, date, cents, opts.printed ?? merchant.toUpperCase(), merchant, opts.category ?? "entertainment.streaming"],
  );
  return id;
}
/** One charge a month on `day`, from the first month to the last. */
async function monthly(merchant: string, day: string, from: string, to: string, cents: number, opts: Options = {}) {
  for (let m = from; m <= to; m = next(m)) await charge(`${m}-${day}`, cents, merchant, opts);
}
const next = (m: string) => {
  const [y, mm] = m.split("-").map(Number) as [number, number];
  return mm === 12 ? `${y + 1}-01` : `${y}-${String(mm + 1).padStart(2, "0")}`;
};
const raised = async () => {
  await settle(deps);
  return (await listFindings(deps.db, today())).filter((f) => /^watcher:(subscriptions|renewals|prices)$/.test(f.created_by ?? ""));
};
const titles = async () => (await raised()).map((f) => f.title);
const partner = async () => {
  await deps.db.run("INSERT INTO owners (id, name) VALUES ('zz-partner', 'Jordan')");
  await account("theirs", "Jordan's card", "zz-partner");
};

describe("the same subscription twice", () => {
  it("raises one that charges on two of a person's cards, with what the cheaper one costs a year", async () => {
    await monthly("Streamly", "05", "2025-11", "2026-11", -1799);
    await monthly("Streamly", "21", "2026-07", "2026-10", -1599, { account: "red" });
    const [f, ...rest] = await raised();
    expect(rest).toEqual([]);
    expect(f).toMatchObject({
      title: "Two Streamly subscriptions: $17.99 a month on Harbor card and $15.99 a month on Summit card",
      detail: "They last charged on Nov 5 and Oct 21. The second has been charging since Jul 21.",
      kind: "subscription",
      priority: "normal",
      due_on: "2026-11-21",
      value_cents: 1599 * 12,
      created_by: "watcher:subscriptions",
    });
    expect(f!.action).toMatch(/^Need both\? If not, cancel one: the next charges are due around Dec 5 and Nov 21\./);
    expect((await needsYou(deps.db, today(), new Date(clock))).map((i) => i.title)).toContain(f!.title);
    // The second one isn't also an alert about a new subscription.
    expect((await listAlerts(deps.db)).filter((a) => a.kind === "new_subscription").map((a) => a.message)).toEqual([expect.stringContaining("Streamly, $17.99")]);
  });

  it("keeps the answer when the months go on", async () => {
    await monthly("Streamly", "05", "2026-01", "2026-11", -1799);
    await monthly("Streamly", "08", "2026-05", "2026-11", -1799, { account: "red" });
    await updateFinding(deps, (await raised())[0]!.id, { status: "dismissed" });
    await charge("2026-12-05", -1799, "Streamly");
    await charge("2026-12-08", -1799, "Streamly", { account: "red" });
    setDay("2026-12-09");
    expect(await titles()).toEqual([]);
  });

  it("is quiet about two people's own accounts", async () => {
    await partner();
    await monthly("Streamly", "05", "2026-01", "2026-11", -1799);
    await monthly("Streamly", "08", "2026-01", "2026-11", -1799, { account: "theirs" });
    // And about two gym memberships that started the same day on one card.
    await monthly("Trailhead Gym", "03", "2026-01", "2026-11", -4000, { category: "health.fitness" });
    await monthly("Trailhead Gym", "03", "2026-01", "2026-11", -4000, { category: "health.fitness" });
    expect(await titles()).toEqual([]);
    expect((await listRecurring(deps.db, today())).filter((s) => s.label === "Trailhead Gym")).toHaveLength(2);
  });

  it("is quiet when a subscription moved to a new card, and when one was cancelled", async () => {
    await monthly("Streamly", "05", "2026-01", "2026-08", -1799);
    await monthly("Streamly", "05", "2026-09", "2026-11", -1799, { account: "red" });
    // Side by side until September.
    await monthly("Pixel Arcade", "06", "2026-01", "2026-09", -1499, { category: "entertainment.games" });
    await monthly("Pixel Arcade", "09", "2026-01", "2026-11", -1499, { category: "entertainment.games", account: "red" });
    expect(await titles()).toEqual([]);
  });

  it("finds two on one card, which used to hide each other", async () => {
    await monthly("Streamly", "05", "2026-01", "2026-11", -1799);
    await monthly("Streamly", "09", "2026-07", "2026-11", -1799);
    expect((await raised()).map((f) => [f.title, f.value_cents, f.due_on])).toEqual([["Two Streamly subscriptions at $17.99 a month, both on Harbor card", 1799 * 12, "2026-12-05"]]);
    expect((await listRecurring(deps.db, today())).map((s) => [s.label, s.cadence, s.charge_count, s.next_expected_date])).toEqual([
      ["Streamly", "monthly", 11, "2026-12-05"],
      ["Streamly", "monthly", 5, "2026-12-09"],
    ]);
  });

  it("is quiet about companies that bill for many things, by name or by what they charge", async () => {
    await monthly("Apple", "05", "2026-01", "2026-11", -299, { category: "software.subscriptions" });
    await monthly("Apple", "20", "2026-01", "2026-10", -999, { category: "software.subscriptions", account: "red" });
    await monthly("Rivermart", "05", "2026-01", "2026-11", -1200, { category: "entertainment.media" });
    await monthly("Rivermart", "12", "2026-01", "2026-10", -1200, { category: "entertainment.media", account: "red" });
    expect(await titles()).toHaveLength(1);
    await charge("2026-06-14", -4310, "Rivermart", { category: "entertainment.media" });
    await charge("2026-08-22", -2075, "Rivermart", { category: "entertainment.media" });
    expect(await titles()).toEqual([]);
  });

  it("is quiet about a plan and an extra on one card, and bills that aren't subscriptions", async () => {
    await monthly("Streamly", "05", "2026-01", "2026-11", -1799);
    await monthly("Streamly", "18", "2026-01", "2026-10", -499);
    await monthly("Clearwave Mobile", "05", "2026-01", "2026-11", -4500, { category: "utilities.mobile" });
    await monthly("Clearwave Mobile", "07", "2026-01", "2026-11", -4500, { category: "utilities.mobile", account: "red" });
    expect(await titles()).toEqual([]);
  });

  it("leaves a series someone marked as not theirs to judge alone", async () => {
    await monthly("Streamly", "05", "2026-01", "2026-11", -1799);
    await monthly("Streamly", "08", "2026-01", "2026-11", -1799, { account: "red" });
    expect(await titles()).toHaveLength(1);
    await updateRecurring(deps, (await listRecurring(deps.db, today()))[0]!.id, { status: "ignored" });
    expect(await titles()).toEqual([]);
  });
});

describe("two runs of one price on one card", () => {
  const c = (date: string, cents = -1799) => ({ id: date + cents, account_id: "a", merchant: "m", merchant_id: null, label: "Streamly", date, cents, category_id: null });
  const months = (day: string, from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => c(`2026-${String(from + i).padStart(2, "0")}-${day}`));

  it("holds at a month's end, and when a weekend moves a charge", () => {
    const end = ["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30", "2026-05-31"].map((d) => c(d));
    const mid = ["2026-02-10", "2026-03-10", "2026-04-12", "2026-05-11"].map((d) => c(d));
    expect(detectSeries([...end, ...mid]).map((s) => [s.cadence, s.charges.length])).toEqual([["monthly", 5], ["monthly", 4]]);
  });

  it("doesn't make two series of a shop's one price, or of six charges", () => {
    expect(detectSeries([...months("05", 1, 6), ...months("09", 1, 6), c("2026-04-20")])).toEqual([]);
    expect(detectSeries([...months("05", 1, 3), ...months("09", 1, 3)])).toEqual([]);
  });

  it("still reads half a month apart as every two weeks", () => {
    expect(detectSeries([...months("01", 1, 6), ...months("15", 1, 6)]).map((s) => s.cadence)).toEqual(["biweekly"]);
  });
});

describe("two subscriptions for the same job", () => {
  it("raises two music services once, as a question, and not two video services", async () => {
    await monthly("Tunebox Music", "05", "2026-01", "2026-11", -1099);
    await monthly("Larkspur", "12", "2026-01", "2026-10", -999, { printed: "LARKSPUR MUSIC PLUS", account: "red" });
    await monthly("Streamly", "05", "2026-01", "2026-11", -1799);
    await monthly("Cinebox", "08", "2026-01", "2026-11", -1299);
    const found = await raised();
    expect(found.map((f) => [f.title, f.priority, f.value_cents, f.due_on])).toEqual([["Larkspur and Tunebox Music both cover music", "low", 999 * 12, "2026-11-12"]]);
    expect(found[0]!.action).toBe("Would one do? Larkspur next charges around Nov 12, so cancel before then if you don't need it.");
  });

  it("is quiet when they're two people's, or one took over from the other", async () => {
    await partner();
    await monthly("Tunebox Music", "05", "2026-01", "2026-11", -1099);
    await monthly("Larkspur Music", "12", "2026-01", "2026-10", -999, { account: "theirs" });
    await monthly("Dropbox", "05", "2026-01", "2026-08", -1199, { category: "software.subscriptions" });
    await monthly("CloudNest Storage", "15", "2026-08", "2026-10", -299, { category: "software.subscriptions" });
    expect(await titles()).toEqual([]);
  });

  it("goes by the category too: a storage unit isn't cloud storage", async () => {
    await monthly("Dropbox", "05", "2026-01", "2026-11", -1199, { category: "software.subscriptions" });
    await monthly("Acorn Self Storage", "09", "2026-01", "2026-11", -9500, { category: "housing.maintenance" });
    expect(await titles()).toEqual([]);
    await monthly("CloudNest Storage", "15", "2026-06", "2026-10", -299, { category: "software.subscriptions" });
    expect(await titles()).toEqual(["CloudNest Storage and Dropbox both cover cloud storage"]);
  });
});

describe("trials that turned paid", () => {
  it("raises the first full charge, then says how often once a second one shows", async () => {
    await charge("2026-10-08", -99, "Pageturner", { category: "software.subscriptions" });
    expect(await titles()).toEqual([]);
    await charge("2026-11-07", -1499, "Pageturner", { category: "software.subscriptions" });
    const [f, ...rest] = await raised();
    expect(rest).toEqual([]);
    expect(f).toMatchObject({
      title: "Pageturner went from a $0.99 first price to $14.99",
      action: "Still want it? If not, cancel before Dec 7, when it would charge again if it's monthly.",
      due_on: "2026-12-07",
      value_cents: 1499,
    });
    await charge("2026-12-07", -1499, "Pageturner", { category: "software.subscriptions" });
    setDay("2026-12-08");
    const [later] = await raised();
    expect(later).toMatchObject({ id: f!.id, title: "Pageturner went from a $0.99 first price to $14.99 a month", value_cents: 1499 * 12, due_on: "2027-01-07" });
    // Old news after two months, whatever was answered.
    await charge("2027-01-07", -1499, "Pageturner", { category: "software.subscriptions" });
    setDay("2027-01-20");
    expect(await titles()).toEqual([]);
  });

  it("goes away when it was cancelled in time, and stays away when dismissed", async () => {
    await charge("2026-10-28", -100, "Pageturner", { category: "software.subscriptions" });
    await charge("2026-11-04", -1499, "Pageturner", { category: "software.subscriptions" });
    expect(await titles()).toHaveLength(1);
    setDay("2026-12-20");
    expect(await titles()).toEqual([]);
    setDay("2026-11-10");
    await updateFinding(deps, (await raised())[0]!.id, { status: "dismissed" });
    expect(await titles()).toEqual([]);
  });

  it("is one finding, not a price increase as well, after three low months", async () => {
    await monthly("Pageturner", "05", "2026-07", "2026-09", -99, { category: "software.subscriptions" });
    await monthly("Pageturner", "05", "2026-10", "2026-11", -1499, { category: "software.subscriptions" });
    expect(await titles()).toEqual(["Pageturner went from a $0.99 first price to $14.99 a month"]);
    expect((await listAlerts(deps.db)).filter((a) => ["price_increase", "new_subscription"].includes(a.kind))).toEqual([]);
  });

  it("doesn't come back as a price increase once it's old news, but a later rise is one", async () => {
    await monthly("Pageturner", "05", "2026-03", "2026-05", -100, { category: "software.subscriptions" });
    await charge("2026-06-05", -1199, "Pageturner", { category: "software.subscriptions" });
    setDay("2026-06-10");
    const [trial] = await raised();
    expect(trial!.title).toBe("Pageturner went from a $1 first price to $11.99");
    await updateFinding(deps, trial!.id, { status: "dismissed" });
    await monthly("Pageturner", "05", "2026-07", "2026-09", -1199, { category: "software.subscriptions" });
    setDay("2026-09-10");
    expect(await titles()).toEqual([]);
    expect((await listAlerts(deps.db)).filter((a) => a.kind === "price_increase")).toEqual([]);
    await monthly("Pageturner", "05", "2026-10", "2026-11", -1399, { category: "software.subscriptions" });
    setDay("2026-11-10");
    expect(await titles()).toEqual(["Pageturner went up from $11.99 to $13.99 a month"]);
  });

  it("is quiet about a bigger plan, a shop, a day pass years ago and purchases", async () => {
    // One person's plan became a family's.
    await charge("2026-10-08", -1199, "Tunebox");
    await charge("2026-11-08", -1999, "Tunebox");
    await charge("2026-10-02", -99, "Google Play", { category: "software.subscriptions" });
    await charge("2026-11-02", -1499, "Google Play", { category: "software.subscriptions" });
    await charge("2026-10-01", -499, "Pixel Arcade", { category: "entertainment.games" });
    await charge("2026-10-28", -5999, "Pixel Arcade", { category: "entertainment.games" });
    await charge("2025-03-01", -500, "Trailhead Gym", { category: "health.fitness" });
    await charge("2026-11-01", -4000, "Trailhead Gym", { category: "health.fitness" });
    await charge("2026-10-01", -400, "Corner Bakery", { category: "food.coffee" });
    await charge("2026-11-01", -2400, "Corner Bakery", { category: "food.coffee" });
    expect(await titles()).toEqual([]);
  });

  it("is quiet when the account's history starts with the low charge", async () => {
    await account("new", "New card");
    await charge("2026-10-08", -99, "Pageturner", { category: "software.subscriptions", account: "new" });
    await charge("2026-11-07", -1499, "Pageturner", { category: "software.subscriptions", account: "new" });
    expect(await titles()).toEqual([]);
  });
});

describe("a price change that isn't an increase", () => {
  it("tells a company's step from tax, a bigger plan and small change", () => {
    const kinds = (pairs: [number, number][], sub = true) => pairs.map(([a, b]) => stepKind(a, b, sub));
    // List price to list price, and tax included both times.
    expect(kinds([[1599, 1799], [699, 799], [1727, 1943], [1000, 1100], [7000, 7900]])).toEqual(["rise", "rise", "rise", "rise", "rise"]);
    // 8% and 10.25% on $17.99, 6% on $30.
    expect(kinds([[1799, 1943], [1799, 1983], [3000, 3180]])).toEqual(["tax", "tax", "tax"]);
    expect(kinds([[1099, 1699], [1199, 1999]])).toEqual(["plan", "plan"]);
    // Not a subscription: an internet deal that ended is a higher price.
    expect(kinds([[4000, 6000]], false)).toEqual(["rise"]);
    expect(kinds([[599, 1299], [1599, 1620], [1799, 1599]])).toEqual(["rise", "none", "none"]);
  });

  it("is quiet about tax on the same price, as a finding and as an alert", async () => {
    await monthly("Streamly", "05", "2026-01", "2026-09", -1799);
    await monthly("Streamly", "05", "2026-10", "2026-11", -1943);
    expect(await titles()).toEqual([]);
    expect((await listAlerts(deps.db)).filter((a) => a.kind === "price_increase")).toEqual([]);
    expect(await watchGaps(deps.db)).not.toContainEqual(expect.stringContaining("Streamly"));
  });

  it("is quiet about a family plan but says so, and speaks up when a notice announced the price", async () => {
    await monthly("Tunebox", "05", "2026-01", "2026-10", -1199);
    await charge("2026-11-05", -1999, "Tunebox");
    expect(await titles()).toEqual([]);
    expect(await watchGaps(deps.db)).toContainEqual("Tunebox went from $11.99 to $19.99 a month on Nov 5, which looks like a bigger plan, so it isn't raised as a price increase. If nobody changed the plan, ask for the old price.");
    await saveBill(deps, { kind: "renewal", payee: "Tunebox", due_on: "2026-11-05", amount_cents: 1999 });
    expect(await titles()).toEqual(["Tunebox went up from $11.99 to $19.99 a month"]);
  });

  it("still raises a real step up", async () => {
    await monthly("Streamly", "05", "2026-01", "2026-09", -1599);
    await monthly("Streamly", "05", "2026-10", "2026-11", -1799);
    expect(await titles()).toEqual(["Streamly went up from $15.99 to $17.99 a month"]);
  });

  it("is quiet about a bill that varies, wherever two months happen to be the same", async () => {
    const water = [3100, 3100, 4512, 3890, 5233, 4105, 3675, 4420];
    for (const [i, cents] of water.entries()) await charge(`2026-${String(i + 3).padStart(2, "0")}-14`, -cents, "Harbor Water", { category: "utilities.water" });
    // The two the same come right before the latest one.
    const power = [6100, 9800, 7300, 8800, 8800, 9900];
    for (const [i, cents] of power.entries()) await charge(`2026-${String(i + 6).padStart(2, "0")}-02`, -cents, "Harbor Power", { category: "utilities.energy" });
    expect(await titles()).toEqual([]);
    expect((await listRecurring(deps.db, today())).map((s) => [s.label, s.charge_count, s.previous_amount_cents])).toEqual([
      ["Harbor Water", 8, null],
      ["Harbor Power", 6, null],
    ]);
  });

  it("still sees a real rise with one odd month around it", async () => {
    const odd: [string, number[], string, string][] = [
      ["Clearwave", [5000, 5000, 5000, 5000, 5500, 6000, 6000, 6000, 6000, 6000], "$50 to $60", "Jun 5"],
      ["Fiberline", [5000, 5000, 5000, 5000, 6000, 5500, 6000, 6000, 6000, 6000], "$50 to $60", "May 5"],
      ["CloudNest", [1000, 1000, 1000, 1000, 1000, 1150, 1300, 1300, 1300, 1300], "$10 to $13", "Jul 5"],
    ];
    for (const [name, amounts] of odd) for (const [i, cents] of amounts.entries()) await charge(`2026-${String(i + 1).padStart(2, "0")}-05`, -cents, name, { category: "utilities.internet" });
    setDay("2026-10-06");
    const found = await raised();
    for (const [name, , change, since] of odd) {
      const f = found.find((x) => x.title.startsWith(name));
      expect(f?.title, name).toBe(`${name} went up from ${change} a month`);
      // The date is the first charge at the price it has now.
      expect(f?.detail, name).toContain(`The new price first charged on ${since}.`);
    }
  });

  it("raises a rise from a steady price as it charges, while it lasts, and again at the next one", async () => {
    const seen = async (day: string, cents: number) => {
      await charge(day, -cents, "Clearwave", { category: "utilities.internet" });
      setDay(day);
      return (await raised()).map((f) => [f.title, f.detail]);
    };
    await monthly("Clearwave", "05", "2026-01", "2026-03", -5000, { category: "utilities.internet" });
    const first = [["Clearwave went up from $50 to $60 a month", "The new price first charged on Apr 5. It comes to $120 more a year."]];
    expect(await seen("2026-04-05", 6000)).toEqual(first);
    // A few cents of tax on top is still the same price.
    expect(await seen("2026-05-05", 6012)).toEqual([["Clearwave went up from $50 to $60.12 a month", "The new price first charged on Apr 5. It comes to $121.44 more a year."]]);
    expect(await seen("2026-06-05", 6000)).toEqual(first);
    expect(await seen("2026-07-05", 6000)).toEqual(first);
    expect(await seen("2026-08-05", 6000)).toEqual(first);
    const second = [["Clearwave went up from $60 to $72 a month", "The new price first charged on Sep 5. It comes to $144 more a year."]];
    expect(await seen("2026-09-05", 7200)).toEqual(second);
    expect(await seen("2026-10-05", 7200)).toEqual(second);
  });
});

describe("yearly renewals with two charges behind them", () => {
  it("asks a month ahead, once the second year has charged", async () => {
    await charge("2024-12-04", -4500, "Trailhead Maps", { category: "software.subscriptions" });
    await charge("2025-12-04", -4800, "Trailhead Maps", { category: "software.subscriptions" });
    expect(await titles()).toEqual(["Trailhead Maps renews around Dec 4 for about $48"]);
    expect((await raised())[0]).toMatchObject({ action: "Still want it? If not, cancel before Dec 4.", due_on: "2026-12-04", value_cents: 4800, kind: "subscription" });
    // Its notice takes over, under the same answer.
    const before = (await raised())[0]!.id;
    await saveBill(deps, { kind: "renewal", payee: "Trailhead Maps", due_on: "2026-12-03", amount_cents: 4800 });
    expect((await raised()).map((f) => [f.id, f.title])).toEqual([[before, "Trailhead Maps renews Dec 3 for $48"]]);
  });

  it("is quiet about a yearly sale, a shop, other categories and one not due yet", async () => {
    await charge("2024-11-20", -4500, "Trailhead Maps", { category: "software.subscriptions" });
    await charge("2025-12-04", -4500, "Trailhead Maps", { category: "software.subscriptions" });
    await charge("2024-12-01", -2000, "Pixel Arcade", { category: "entertainment.games" });
    await charge("2025-12-01", -5900, "Pixel Arcade", { category: "entertainment.games" });
    await charge("2024-12-01", -6000, "Willow Vet", { category: "personal.pets" });
    await charge("2025-12-01", -6000, "Willow Vet", { category: "personal.pets" });
    await charge("2024-12-20", -1800, "DomainHost", { category: "software.subscriptions" });
    await charge("2025-12-20", -1800, "DomainHost", { category: "software.subscriptions" });
    expect(await titles()).toEqual([]);
  });
});
