/**
 * Clicks through the built dashboard and checks the page bugs found in
 * docs/bugs-found.md stay fixed. Needs Playwright, which this repo doesn't
 * install: run it where `require("playwright")` works.
 *
 *   npm run build && node packages/server/bin/fh.js demo-db
 *   npm run check:pages [-- --dist DIR --only 5,7]
 *
 * Every check gets its own copy of the demo database, with the clock on its
 * last day, and its own server. `fail` makes chosen API calls fail.
 */
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { createApp, createIdFactory, createMemoryArchive, createMemorySecretStore, getSetting } from "@finance-hub/core";
import { Hono } from "hono";
import { openNodeDatabase } from "../packages/server/src/nodeDriver.ts";

const root = join(import.meta.dirname, "..");
const { values: args } = parseArgs({ options: { dist: { type: "string", default: join(root, "packages/web/dist") }, only: { type: "string" }, jobs: { type: "string", default: "3" } } });
const { chromium } = createRequire(import.meta.url)("playwright");
const DEMO_DB = join(root, "packages/web/public/demo.sqlite");
if (!existsSync(join(args.dist, "index.html")) || !existsSync(DEMO_DB)) {
  console.error("Build the page and the demo database first (see the top of this file).");
  process.exit(2);
}

const checks = [];
/** `entry` is the bug's number in docs/bugs-found.md. */
const check = (entry, title, run, page = {}) => checks.push({ entry, title, run, page });

const ok = (value, message) => {
  if (!value) throw new Error(message);
};
const equal = (got, want, message) => ok(got === want, `${message}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
/** Wait for something to become true; the message says what never did. */
async function until(test, message, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const got = await test().catch(() => false);
    if (got) return got;
    if (Date.now() > end) throw new Error(message);
    await new Promise((r) => setTimeout(r, 60));
  }
}
const text = (loc) => loc.innerText();
const main = (page) => page.locator("main");
const cents = (s) => Math.round(Number(s.replace(/[^0-9.]/g, "")) * 100) * (/^\s*[−-]/.test(s) ? -1 : 1);

// ─── Plan ───────────────────────────────────────────────────────────────────

const openProfile = async (page) => {
  await page.goto("/plan");
  const card = page.locator("section", { has: page.locator("h2", { hasText: /^Profile$/ }) });
  await card.locator("summary").first().waitFor();
  if (!(await card.locator("details").first().evaluate((d) => d.open))) await card.locator("summary").first().click();
  return card;
};
const box = (card, label) => card.locator("label", { hasText: label }).locator("input").first();
const profile = async (page) => (await page.evaluate(() => fetch("/api/plan").then((r) => r.json()))).profile;

check(1, "0 in Years you'd stay asks for a year or more", async (page) => {
  await page.goto("/plan");
  await page.getByRole("tab", { name: "Rent or buy" }).click();
  await until(async () => /After 10 years/.test(await text(main(page))), "no result to begin with");
  const years = page.locator("label", { hasText: "Years you'd stay" }).locator("input");
  for (const typed of ["0", "0.4"]) {
    await years.fill(typed);
    await page.waitForTimeout(500);
    ok(/1 or more/.test(await text(main(page))), `nothing says it has to be 1 or more after ${typed}`);
  }
  await years.fill("7");
  await until(async () => /After 7 years/.test(await text(main(page))), "7 doesn't work after 0");
});

check(2, "a return typed as 5% is 5, and what isn't a number is refused", async (page) => {
  const card = await openProfile(page);
  await box(card, "Stocks").fill("6%");
  await card.getByRole("button", { name: "Save profile" }).click();
  await until(async () => (await profile(page)).returns.stocks.realReturn === 0.06, "6% isn't saved as 6%");
  for (const [label, typed] of [["Stocks", ""], ["Inflation", "x"], ["Birth year", "199o"], ["Retire at", "sixty"]]) {
    const before = await box(card, label).inputValue();
    await box(card, label).fill(typed);
    ok(await card.getByRole("button", { name: "Save profile" }).isDisabled(), `${label} "${typed}" can be saved`);
    equal(await box(card, label).getAttribute("aria-invalid"), "true", `${label} isn't marked`);
    await box(card, label).fill(before);
  }
  ok(await card.getByRole("button", { name: "Save profile" }).isEnabled(), "a correct form can't be saved");
});

check(3, "one savings figure typed over leaves the others to the data", async (page) => {
  await page.goto("/");
  await page.evaluate(() => fetch("/api/plan/profile", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ annual_savings: null }) }));
  const card = await openProfile(page);
  const input = async () => (await page.evaluate(() => fetch("/api/plan").then((r) => r.json()))).retirement.input.annualSavings;
  const before = await input();
  ok(before.traditionalCents > 0 && before.taxableCents > 0, "the demo has no savings from the data");
  await box(card, /^HSA/).fill("5,000");
  await card.getByRole("button", { name: "Save profile" }).click();
  await until(async () => (await input()).hsaCents === 500000, "HSA isn't saved");
  const after = await input();
  for (const k of ["traditionalCents", "rothCents", "taxableCents"]) equal(after[k], before[k], k);
  equal(await box(card, "Brokerage").getAttribute("placeholder"), `$${Math.round(before.taxableCents / 100).toLocaleString("en-US")}`, "Brokerage's grey number");
  await box(card, /^HSA/).fill("");
  await card.getByRole("button", { name: "Save profile" }).click();
  await until(async () => (await input()).hsaCents === before.hsaCents, "clearing HSA doesn't go back");
  // A typed 0 is a 0, and still shows.
  await box(card, "Brokerage").fill("0");
  await card.getByRole("button", { name: "Save profile" }).click();
  await until(async () => (await input()).taxableCents === 0, "0 isn't saved");
  await page.reload();
  equal(await box(await openProfile(page), "Brokerage").inputValue(), "0", "Brokerage after a reload");
});

check(8, "a visitor's January doesn't retitle last year's figures", async (page) => {
  await page.clock.setFixedTime(new Date("2027-01-03T12:00:00"));
  await page.goto("/plan");
  await until(async () => /Federal tax, 20\d\d/i.test(await text(main(page))), "no tax card");
  ok(/Federal tax, 2026/i.test(await text(main(page))), "the tax card isn't titled 2026");
  const card = await openProfile(page);
  await box(card, "Student loan interest paid in 2026").fill("400");
  await card.getByRole("button", { name: "Save profile" }).click();
  await until(async () => (await profile(page)).student_loan_interest?.year === 2026, "the interest isn't saved for 2026");
  await page.goto("/investments");
  await until(async () => /Contributions 2026/i.test(await text(main(page))), "Investments doesn't open on 2026");
});

check(20, "a budget that fits no house says so", async (page) => {
  await page.goto("/plan");
  await page.getByRole("tab", { name: "Afford" }).click();
  await page.locator("label", { hasText: "Gross income a month" }).locator("input").fill("3,000");
  await page.locator("label", { hasText: "Other debt payments" }).locator("input").fill("1,200");
  await page.locator("label", { hasText: "Down payment" }).locator("input").fill("100,000");
  await until(async () => /nothing fits|no house fits|no price fits/i.test(await text(main(page))), "it doesn't say that nothing fits");
  ok(!/most you could pay/.test(await text(main(page))), "it still gives a most you could pay");
  ok(/Other debts leave no room/.test(await text(main(page))), "the reason isn't the debts");
  await page.locator("label", { hasText: "Other debt payments" }).locator("input").fill("0");
  await page.locator("label", { hasText: "HOA a month" }).locator("input").fill("900");
  await until(async () => /insurance and HOA alone cost more than the \$840/.test(await text(main(page))), "the reason isn't the HOA");
  await page.locator("label", { hasText: "Gross income a month" }).locator("input").fill("0");
  await until(async () => /no income to go by/.test(await text(main(page))), "the reason isn't the income");
});

check(25, "an undone profile change stays undone at the next save", async (page) => {
  const card = await openProfile(page);
  const age = await box(card, "Plan to age").inputValue();
  await box(card, "Plan to age").fill("90");
  await card.getByRole("button", { name: "Save profile" }).click();
  await page.getByRole("status").getByRole("button", { name: "Undo" }).click();
  await until(async () => String((await profile(page)).end_age) === age, "undo didn't work");
  await until(async () => (await box(card, "Plan to age").inputValue()) === age, "the form still shows 90");
  await box(card, "Retire at").fill("61");
  await card.getByRole("button", { name: "Save profile" }).click();
  await until(async () => (await profile(page)).retirement_age === 61, "the next save didn't work");
  equal(String((await profile(page)).end_age), age, "plan to age after the next save");
});

check(40, "recent spending is the data's, not the typed amount", async (page) => {
  const card = await openProfile(page);
  const line = async () => (await text(card)).match(/recent spending, (\$[\d,]+)/)?.[1];
  await box(card, "Spending a year").fill("");
  await card.getByRole("button", { name: "Save profile" }).click();
  await page.waitForTimeout(400);
  const recent = await line();
  ok(recent, "no line about recent spending");
  await box(card, "Spending a year").fill("40,000");
  await card.getByRole("button", { name: "Save profile" }).click();
  await until(async () => (await profile(page)).retirement_spending_cents === 4000000, "not saved");
  await page.waitForTimeout(300);
  equal(await line(), recent, "recent spending");
});

check(41, "refinancing to a higher rate reads the right way round", async (page) => {
  await page.goto("/plan");
  await page.getByRole("tab", { name: "Refinance" }).click();
  await page.locator("label", { hasText: "New rate" }).locator("input").fill("9");
  await until(async () => /more a month/.test(await text(main(page))), "no result");
  ok(!/−\$[\d,]+\s+more a month/.test(await text(main(page))), "a double negative");
  await page.waitForTimeout(400);
  await page.locator("section", { has: page.locator("h2", { hasText: "A house" }) }).getByRole("button", { name: "Save as scenario" }).click();
  await until(async () => /\$[\d,]+\/mo more/.test(await text(main(page))), "the saved scenario doesn't say more");
});

// ─── Transactions, Review, undo ─────────────────────────────────────────────

check(5, "the search box keeps every letter", async (page) => {
  await page.goto("/transactions");
  const search = page.getByLabel("Search transactions");
  for (const gaps of [[250], [260], [280], [150, 330, 240, 270, 190, 310]]) {
    await search.fill("");
    await page.waitForTimeout(500);
    let i = 0;
    for (const ch of "coffee shop") {
      await search.press(ch === " " ? "Space" : ch);
      await page.waitForTimeout(gaps[i++ % gaps.length]);
    }
    await page.waitForTimeout(500);
    equal(await search.inputValue(), "coffee shop", `typed with gaps of ${gaps.join(", ")} ms`);
    equal(new URL(page.url()).searchParams.get("q"), "coffee shop", "the address");
  }
  await page.getByRole("button", { name: "Clear filters" }).click();
  await until(async () => (await search.inputValue()) === "", "Clear filters leaves the text");
  await page.waitForTimeout(400);
  equal(new URL(page.url()).searchParams.get("q"), null, "the address after clearing");
});

check(6, "an edit that fails says it wasn't saved", async (page, { fail }) => {
  await page.goto("/transactions");
  await page.locator("main li button[aria-expanded]").first().click();
  fail((m) => m !== "GET");
  const says = (what) => until(async () => /not saved/i.test((await page.getByRole("alert").allInnerTexts()).join(" ")), `${what} fails without a word`);
  const close = async () => {
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await until(async () => (await page.getByRole("alert").count()) === 0, "the message doesn't close");
  };
  await page.getByLabel("Note").fill("lunch");
  await page.getByLabel("Note").press("Enter");
  await says("a note");
  await close();
  const pick = page.locator("main li select").first();
  await pick.selectOption({ index: 5 });
  await says("a category");
  await close();
  await page.locator("main li input[type=checkbox]").nth(1).check();
  await page.getByLabel("Move selected to category").selectOption({ index: 3 });
  await says("moving several");
  await page.goto("/review");
  await page.getByLabel("Note").first().fill("a present");
  await page.getByLabel("Note").first().press("Enter");
  await says("a note on Review");
  await page.goto("/rules");
  await page.getByRole("button", { name: "Turn off" }).first().click();
  await says("turning off a rule");
  await page.goto("/recurring");
  await page.locator("main li button[aria-expanded]").first().click();
  await page.getByRole("button", { name: "Not recurring" }).click();
  await says("a change on Recurring");
  // A retry that works takes the message away, also when it has nothing to undo.
  await page.goto("/review");
  const always = page.locator("label", { hasText: "Always ask me" }).locator("input");
  await always.click();
  await says("always asking");
  fail(() => false);
  await always.click();
  await until(async () => (await always.isChecked()) && (await page.getByRole("alert").count()) === 0, "the message stays after it was saved");
});

check(7, "Enter opens links on Review", async (page) => {
  await page.goto("/review");
  await page.getByLabel("Note").first().waitFor();
  await page.locator("aside").getByRole("link", { name: "Spending" }).focus();
  await page.keyboard.press("Enter");
  await until(async () => new URL(page.url()).pathname === "/spending", "Enter on Spending does nothing");
  await page.goto("/review");
  await page.getByLabel("Note").first().waitFor();
  await page.locator("body").press("Enter");
  ok(await page.getByLabel("Note").first().evaluate((el) => el === document.activeElement), "Enter elsewhere no longer opens the note");
});

check(18, "an undo that did nothing says so, and the next edit starts clean", async (page, { fail }) => {
  await page.goto("/transactions");
  const pick = page.locator("main li select").first();
  const label = await page.locator("main li button[aria-expanded]").first().innerText();
  const toast = page.locator("[role=status], [role=alert]").filter({ has: page.getByRole("button", { name: "Close", exact: true }) });
  await pick.selectOption({ index: 5 });
  await toast.waitFor();
  const { rows } = await page.evaluate(() => fetch("/api/transactions?limit=1").then((r) => r.json()));
  ok(label.includes(rows[0].label), "not the same charge");
  const other = await pick.locator("option").nth(9).getAttribute("value");
  await page.evaluate(([id, category_id]) => fetch(`/api/transactions/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ category_id }) }), [rows[0].id, other]);
  await toast.getByRole("button", { name: "Undo" }).click();
  await until(async () => /nothing (was )?undone|couldn't undo/i.test(await text(toast)), "it closes as if it had worked");
  fail((m, p) => p === "/api/undo");
  await pick.selectOption({ index: 7 });
  await until(async () => /Moved to/.test(await text(toast)), "no message for the next edit");
  await toast.getByRole("button", { name: "Undo" }).click();
  await until(async () => /Couldn't undo/.test(await text(toast)), "a failed undo says nothing");
  await pick.selectOption({ index: 6 });
  await until(async () => /Moved to/.test(await text(toast)), "the next edit still says Couldn't undo");
});

check(19, "All categories clears the category filter", async (page) => {
  await page.goto("/transactions?kind=expense");
  const filter = page.getByLabel("Filter by category");
  await until(async () => (await filter.locator("option").count()) > 5, "no categories");
  await filter.selectOption({ index: 4 });
  await until(async () => new URL(page.url()).searchParams.get("category_id"), "the filter doesn't work");
  await filter.selectOption("");
  await until(async () => !new URL(page.url()).searchParams.get("category_id"), "All categories does nothing");
  equal(new URL(page.url()).searchParams.get("kind"), "expense", "the other filter");
});

check(24, "a page that empties goes back to the last one there is", async (page, { db }) => {
  await db.driver.run("UPDATE transactions SET note = 'zebra' WHERE id IN (SELECT id FROM transactions WHERE is_split_parent = 0 AND removed_at IS NULL ORDER BY posted_date LIMIT 51)");
  await page.goto("/transactions?q=zebra&page=1");
  const rows = page.locator("main li button[aria-expanded]");
  await until(async () => /Page 2 of 2/.test(await text(main(page))) && (await rows.count()) === 1, "no second page with one row");
  await rows.first().click();
  await page.getByLabel("Note").fill("");
  await page.getByLabel("Note").press("Enter");
  await until(async () => /^50 transactions/m.test(await text(main(page))) && (await rows.count()) === 50, "the page stays empty");
  await page.goto("/transactions?page=9999");
  await until(async () => (await rows.count()) > 0, "page 9999 stays empty");
});

check(37, "clearing a note on Review with Enter saves it", async (page) => {
  await page.goto("/review");
  const note = page.getByLabel("Note").first();
  await note.fill("a note");
  await note.press("Tab");
  const stored = () => page.evaluate(() => fetch("/api/review?tab=all").then((r) => r.json()).then((r) => r.items[0].transaction));
  await until(async () => (await stored()).note === "a note", "the note isn't saved to begin with");
  const { id } = await stored();
  await page.waitForTimeout(500);
  await note.fill("");
  await note.press("Enter");
  await until(async () => (await stored()).note === null, "the note is still stored");
  const now = await stored();
  equal(now.id, id, "the charge at the top: an empty Enter sent it");
  equal(now.for_claude_at, null, "handed to Claude");
});

check(38, "earlier charges on Review are earlier", async (page) => {
  await page.goto("/review");
  await page.getByLabel("Note").first().waitFor();
  const { items } = await page.evaluate(() => fetch("/api/review?tab=all").then((r) => r.json()));
  for (const { transaction: t, history } of items) for (const r of history.recent) ok(r.posted_date <= t.posted_date, `${t.label} of ${t.posted_date} counts one of ${r.posted_date}`);
  const link = page.getByRole("link", { name: /earlier charges?$/ }).first();
  if (await link.count()) {
    const n = Number((await text(link)).match(/\d+/)[0]);
    await link.click();
    // The charge itself is in the list too.
    await until(async () => new RegExp(`^${n + 1} transactions`, "m").test(await text(main(page))), `${n} earlier charges open another number`);
  }
});

// ─── Money pages ────────────────────────────────────────────────────────────

check(23, "a shorter span under a resting mouse keeps the net worth chart", async (page) => {
  await page.goto("/net-worth");
  await page.getByRole("button", { name: "2Y" }).click();
  const chart = page.locator("svg[aria-label^='Line chart']").first();
  await page.waitForTimeout(400);
  const b = await chart.boundingBox();
  await page.mouse.move(b.x + b.width - 14, b.y + b.height / 2);
  await page.getByRole("button", { name: "6M" }).focus();
  await page.keyboard.press("Enter");
  await page.waitForTimeout(500);
  ok(await chart.isVisible(), "the page is gone");
});

check(39, "with the server down every money page says so", async (page, { fail }) => {
  fail(() => true);
  for (const path of ["/spending", "/budget", "/accounts"]) {
    await page.goto(path);
    await until(async () => (await main(page).getByRole("alert").count()) > 0, `${path} says nothing`);
  }
  fail((_, p) => p === "/api/status");
  await page.goto("/spending");
  await until(async () => (await main(page).getByRole("alert").count()) > 0, "/spending is blank when only the status fails");
});

check(42, "Rules and Recurring can be read on a tablet", async (page) => {
  for (const width of [768, 820, 900, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/rules");
    await page.getByRole("button", { name: "Edit" }).first().waitFor();
    const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    equal(over, 0, `Rules scrolls sideways at ${width}`);
    const narrow = await page.evaluate(() => Math.min(...[...document.querySelectorAll("main li .break-words")].map((el) => el.getBoundingClientRect().width)));
    ok(narrow >= 150, `the condition is ${Math.round(narrow)} px wide at ${width}`);
    await page.goto("/recurring");
    await page.locator("main li button[aria-expanded]").first().waitFor();
    const cut = await page.evaluate(() => [...document.querySelectorAll("main li span.truncate, main li span.break-words")].filter((el) => el.getBoundingClientRect().width < 90).map((el) => el.textContent));
    equal(cut.join(", "), "", `names squeezed on Recurring at ${width}`);
  }
});

check(43, "more refunds than spending shows an empty bar", async (page, { db }) => {
  const { today } = await (await page.request.get("/api/status")).json();
  await db.driver.run("UPDATE transactions SET amount_cents = ABS(amount_cents) WHERE posted_date >= ? AND category_id IN (SELECT id FROM categories WHERE kind = 'expense')", [`${today.slice(0, 7)}-01`]);
  await page.goto("/");
  const bar = page.locator("main section div.relative.mt-4.h-2 > div").first();
  await until(async () => bar.count(), "no bar");
  const width = await bar.evaluate((el) => el.getBoundingClientRect().width);
  equal(width, 0, "the bar's width");
});

check(44, "a total and the list behind it agree", async (page) => {
  const agrees = async (where, link) => {
    const shown = cents(await text(link));
    await link.click();
    const net = main(page).locator("p", { hasText: "net" }).locator("span.text-ink");
    await net.waitFor();
    await page.waitForTimeout(400);
    const listed = Math.abs(cents(await text(net)));
    ok(Math.abs(listed - shown) < 100, `${where}: ${shown / 100} opens a list of ${listed / 100}`);
  };
  for (const [where, path, link] of [
    ["Home", "/", (p) => p.locator("main section", { hasText: "spent so far" }).locator("a.font-serif")],
    ["Spending", "/spending", (p) => p.locator("main div.bg-panel", { hasText: /^Spent/i }).locator("a")],
    ["Spending, October", "/spending?p=2026-10", (p) => p.locator("main div.bg-panel", { hasText: /^Spent/i }).locator("a")],
    ["Income, October", "/spending?p=2026-10", (p) => p.locator("main div.bg-panel", { hasText: /^Income/i }).locator("a")],
    ["Budget", "/budget", (p) => p.locator("main div.bg-panel", { hasText: /^Spent/i }).locator("a")],
    ["Budget, October", "/budget?m=2026-10", (p) => p.locator("main div.bg-panel", { hasText: /^Spent/i }).locator("a")],
  ]) {
    await page.goto(path);
    await link(page).first().waitFor();
    await page.waitForTimeout(300);
    await agrees(where, link(page).first());
  }
});

check(45, "changing the month closes the budget editor", async (page) => {
  await page.goto("/budget");
  await page.getByRole("button", { name: /^Edit the/ }).first().click();
  await page.locator("main form input[inputmode=decimal]").fill("999");
  await page.getByRole("button", { name: "Later month" }).click();
  await page.waitForTimeout(500);
  equal(await page.locator("main form").count(), 0, "editors open in the next month");
});

check(46, "an evening run is dated the evening it ran", async (page, { db }) => {
  await db.driver.run("UPDATE agent_runs SET started_at = '2026-11-10T03:30:00.000Z', finished_at = '2026-11-10T03:40:00.000Z'");
  await page.goto("/advisor");
  const runs = page.locator("section", { has: page.locator("h2", { hasText: "Recent runs" }) }).locator("li");
  await runs.first().waitFor();
  ok(/Nov 9/.test(await text(runs.first())), `it says ${(await text(runs.first())).split("\n")[0]}`);
}, { timezoneId: "America/Los_Angeles" });

// ─── Running them ───────────────────────────────────────────────────────────

const wanted = args.only ? new Set(args.only.split(",").map(Number)) : null;
const queue = checks.filter((c) => !wanted || wanted.has(c.entry)).sort((a, b) => a.entry - b.entry);
const tmp = mkdtempSync(join(tmpdir(), "fh-check-pages-"));
const browser = await chromium.launch();
let failed = 0;

async function runOne({ entry, title, run, page: options }) {
  const file = join(tmp, `${entry}.db`);
  copyFileSync(DEMO_DB, file);
  const db = openNodeDatabase(file);
  const asOf = await getSetting(db.driver, "demo_as_of", null);
  let fails = () => false;
  const api = createApp(
    { db: db.driver, secrets: createMemorySecretStore(), archive: createMemoryArchive(), now: () => new Date(`${asOf}T12:00:00`), newId: createIdFactory(() => Date.now(), Math.random) },
    { mode: "local" },
  );
  const app = new Hono();
  app.all("/api/*", (c) => (fails(c.req.method, new URL(c.req.url).pathname) ? c.json({ error: "The server failed on purpose" }, 500) : api.fetch(c.req.raw)));
  app.use("*", serveStatic({ root: args.dist }));
  app.get("*", serveStatic({ path: join(args.dist, "index.html") }));
  const server = await new Promise((resolve) => {
    const s = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolve(s));
  });
  const context = await browser.newContext({ baseURL: `http://127.0.0.1:${server.address().port}`, viewport: { width: 1280, height: 900 }, ...options });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const crashes = [];
  page.on("pageerror", (e) => crashes.push(e.message));
  let problem = null;
  try {
    await run(page, { db, fail: (test) => (fails = test) });
  } catch (err) {
    problem = err.message.split("\n").slice(0, 3).join(" ");
  }
  if (crashes.length) problem = `${problem ? `${problem}; ` : ""}the page threw: ${crashes[0]}`;
  if (problem) failed++;
  console.log(`${problem ? "FAIL" : "ok  "} ${String(entry).padStart(2)} ${title}${problem ? `\n        ${problem}` : ""}`);
  await context.close();
  await new Promise((r) => server.close(r));
  db.close();
}

await Promise.all(
  Array.from({ length: Number(args.jobs) }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) await runOne(next);
  }),
);
await browser.close();
rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `${failed} failed` : "All page checks passed");
process.exit(failed ? 1 : 0);
