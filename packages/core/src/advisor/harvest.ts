import type { SqlDriver } from "../db/driver.ts";
import { taxDefaults } from "../plan.ts";
import { TAX_YEARS } from "../tax/params.ts";
import { type TaxWhatIf, whatIfSellLot } from "../tax/whatif.ts";
import { capitalLossLimitCents } from "../taxForms.ts";
import { addDays, shortDay } from "../util/money.ts";
import { equityView, LATEST_POSITIONS } from "../wealth.ts";
import type { Detector, Watched } from "./types.ts";
import { wholeDollars } from "./withholding.ts";

/** Losses are raised from this day: late enough to know the year, early enough to wait out a recent purchase. */
const FIRST_DAY = "10-01";
/** With this little of the year left, it can't wait. */
const SOON_DAYS = 30;
/** A smaller loss in one holding isn't worth a sale. */
const SMALLEST_LOSS_CENTS = 50_000;
/** Neither is a smaller saving in all. */
const SMALLEST_SAVING_CENTS = 5_000;
/** IRS Publication 550, Wash Sales: a purchase this many days before or after the sale takes the loss away. */
const WASH_DAYS = 30;
/** Positions older than this say too little about today's price. */
const STALE_DAYS = 10;
/** How far back purchases are read, to see which ones come regularly. */
const LOOK_BACK_DAYS = 400;

interface Security {
  security_id: string | null;
  ticker: string | null;
  security: string | null;
}
interface Held extends Security {
  account: string;
  as_of: string;
  value: number;
  basis: number;
}
interface Buy extends Security {
  account: string;
  date: string;
  /** A dividend put back in: it can be turned off, unlike a payroll purchase. */
  reinvested: boolean;
}
interface Candidate {
  name: string;
  held: Held[];
  loss: number;
  /** The last day to sell with no known purchase within 30 days after. */
  sellBy: string;
  /** The purchase that sets `sellBy`, when it isn't the end of the year. */
  before: string | null;
  reinvests: boolean;
}

/**
 * Holdings in taxable accounts worth less than they cost, while a sale still
 * counts for this year. A purchase of the same security within 30 days before
 * or after the sale, in any account, would make it a wash sale, so a holding
 * with one stays quiet until its 30 days have passed, and the reason is listed
 * with what isn't watched.
 */
export const harvestDetector: Detector = {
  name: "harvest",
  async detect(db, today) {
    const year = Number(today.slice(0, 4));
    const end = weekday(`${year}-12-31`);
    if (today.slice(5) < FIRST_DAY || today > end) return { findings: [] };
    const losing = await losses(db, today);
    if (!losing.length) return { findings: [] };
    if (!TAX_YEARS.includes(year)) return { findings: [], gaps: [`Losses to harvest for ${year}: the IRS figures aren't on file.`] };
    const bought = await purchases(db, today);
    const vests = await vestDays(db, today);
    const clear: Candidate[] = [];
    const gaps: string[] = [];
    for (const group of losing) {
      const c = check(group, bought, vests, today, end);
      if (typeof c === "string") gaps.push(c);
      else clear.push(c);
    }
    return { findings: clear.length ? await finding(db, clear, today, end) : [], gaps };
  },
};

/** That day, or the Friday before a weekend. December 31 is a market day, and a sale counts on its trade date. */
function weekday(day: string): string {
  while ([0, 6].includes(new Date(`${day}T00:00:00Z`).getUTCDay())) day = addDays(day, -1);
  return day;
}

const plain = (s: string | null) => (s ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
/** One fund can be a separate security at each institution, so the ticker or the full name matches too. */
const same = (a: Security, b: Security) =>
  (a.security_id !== null && a.security_id === b.security_id) ||
  (plain(a.ticker) !== "" && plain(a.ticker) === plain(b.ticker)) ||
  (plain(a.security) !== "" && plain(a.security) === plain(b.security));

/** Holdings below cost in taxable accounts, one group per security. */
async function losses(db: SqlDriver, today: string): Promise<Held[][]> {
  const rows = await db.all<Held>(
    `SELECT h.security_id, s.ticker, s.name AS security, a.name AS account, h.as_of, h.value_cents AS value, h.cost_basis_cents AS basis
     FROM holdings h JOIN accounts a ON a.id = h.account_id JOIN securities s ON s.id = h.security_id
     WHERE a.closed_at IS NULL AND a.type = 'investment' AND a.tax_treatment = 'taxable' AND h.as_of = ${LATEST_POSITIONS}
       AND h.as_of >= ? AND h.quantity > 0 AND h.cost_basis_cents > h.value_cents
       AND s.asset_class <> 'cash' AND COALESCE(s.type, '') NOT IN ('cash', 'derivative')
     ORDER BY h.cost_basis_cents - h.value_cents DESC, a.name, s.id`,
    [addDays(today, -STALE_DAYS)],
  );
  const groups: Held[][] = [];
  for (const r of rows) {
    const group = groups.find((g) => same(g[0]!, r));
    if (group) group.push(r);
    else groups.push([r]);
  }
  return groups.filter((g) => lossOf(g) >= SMALLEST_LOSS_CENTS);
}
const lossOf = (group: Held[]) => group.reduce((n, h) => n + h.basis - h.value, 0);

/** Every purchase in every account, closed ones and those outside net worth too. */
async function purchases(db: SqlDriver, today: string): Promise<Buy[]> {
  const from = addDays(today, -LOOK_BACK_DAYS);
  const rows = await db.all<Security & { account: string; date: string; text: string }>(
    `SELECT i.security_id, s.ticker, s.name AS security, a.name AS account, i.date, COALESCE(i.subtype, '') || ' ' || COALESCE(i.description, '') AS text
     FROM investment_transactions i JOIN accounts a ON a.id = i.account_id JOIN securities s ON s.id = i.security_id
     WHERE i.removed_at IS NULL AND i.type = 'buy' AND i.date >= ?`,
    [from],
  );
  // Some plans report the money going in but not what it bought: count it as buying everything the plan holds.
  const unnamed = await db.all<Security & { account: string; date: string }>(
    `SELECT DISTINCT h.security_id, s.ticker, s.name AS security, a.name AS account, i.date
     FROM investment_transactions i JOIN accounts a ON a.id = i.account_id
     JOIN holdings h ON h.account_id = a.id AND h.as_of = ${LATEST_POSITIONS} JOIN securities s ON s.id = h.security_id
     WHERE i.removed_at IS NULL AND i.type = 'cash' AND i.subtype IN ('contribution', 'deposit') AND i.amount_cents > 0 AND i.date >= ?
       AND a.tax_treatment IN ('traditional', 'roth', 'hsa')
       AND NOT EXISTS (SELECT 1 FROM investment_transactions b WHERE b.account_id = a.id AND b.removed_at IS NULL AND b.type = 'buy' AND b.date >= ?)`,
    [from, from],
  );
  // An account known only from its positions: more shares than a month ago were bought.
  const grown = await db.all<Security & { account: string; date: string }>(
    `SELECT h.security_id, s.ticker, s.name AS security, a.name AS account, h.as_of AS date
     FROM accounts a JOIN holdings h ON h.account_id = a.id AND h.as_of = ${LATEST_POSITIONS} JOIN securities s ON s.id = h.security_id
     WHERE a.type = 'investment' AND h.as_of >= ?
       AND NOT EXISTS (SELECT 1 FROM investment_transactions i WHERE i.account_id = a.id AND i.removed_at IS NULL AND i.date >= ?)
       AND EXISTS (SELECT 1 FROM holdings o WHERE o.account_id = a.id AND o.as_of < ?)
       AND h.quantity > 1.0001 * COALESCE((SELECT o.quantity FROM holdings o WHERE o.account_id = a.id AND o.security_id = h.security_id
         AND o.as_of = (SELECT MAX(p.as_of) FROM holdings p WHERE p.account_id = a.id AND p.as_of < ?)), 0)`,
    [addDays(today, -WASH_DAYS), from, addDays(today, -WASH_DAYS), addDays(today, -WASH_DAYS)],
  );
  return [
    ...rows.map(({ text, ...r }) => ({ ...r, reinvested: /reinvest|dividend|\bdrip\b/i.test(text) })),
    ...[...unnamed, ...grown].map((r) => ({ ...r, reinvested: false })),
  ];
}

/** Stock awards, by ticker: shares that vest are acquired too (Publication 550, Wash Sales, Example 2). */
async function vestDays(db: SqlDriver, today: string): Promise<{ ticker: string; date: string }[]> {
  const { grants } = await equityView(db, today);
  return grants.flatMap((g) => [...g.vests, ...g.vest_events].map((v) => ({ ticker: plain(g.ticker), date: v.date })));
}

/** Either a loss that's free to take, or the sentence saying why it has to wait. */
function check(group: Held[], bought: Buy[], vests: { ticker: string; date: string }[], today: string, end: string): Candidate | string {
  const it = group[0]!;
  const name = it.ticker ?? it.security ?? "A holding";
  const loss = lossOf(group);
  const from = addDays(today, -WASH_DAYS);
  const mine = bought.filter((b) => same(b, it));
  const awards = it.ticker ? vests.filter((v) => v.ticker === plain(it.ticker)) : [];
  const past = [
    ...mine.map((b) => ({ date: b.date, what: `${b.account} bought it` })),
    ...awards.map((v) => ({ date: v.date, what: "shares vested" })),
  ].filter((p) => p.date >= from && p.date <= today);
  const last = past.sort((a, b) => a.date.localeCompare(b.date)).at(-1);
  const waits = `${name} is ${wholeDollars(loss)} below cost, but`;
  if (last) {
    const free = addDays(last.date, WASH_DAYS + 1);
    return `${waits} ${last.what} on ${shortDay(last.date, today)}, so selling before ${shortDay(free, today)} would be a wash sale${free > end ? ", too late for this year" : ""}.`;
  }
  const next = [
    ...regular(mine, today).map((r) => ({ date: r.date, what: `${r.account} usually buys more around ${shortDay(r.date, today)}` })),
    ...awards.filter((v) => v.date > today).map((v) => ({ date: v.date, what: `more shares vest on ${shortDay(v.date, today)}` })),
  ].sort((a, b) => a.date.localeCompare(b.date))[0];
  const latest = next ? weekday(addDays(next.date, -WASH_DAYS - 1)) : end;
  if (next && latest < today) return `${waits} ${next.what}, and selling within ${WASH_DAYS} days of that would be a wash sale.`;
  return {
    name,
    held: group,
    loss,
    sellBy: latest < end ? latest : end,
    before: next && latest < end ? next.what : null,
    reinvests: mine.some((b) => b.reinvested),
  };
}

/** When each account that buys this regularly should buy it next, going by its last two purchases. */
function regular(mine: Buy[], today: string): { account: string; date: string }[] {
  const out: { account: string; date: string }[] = [];
  for (const account of new Set(mine.map((b) => b.account))) {
    const days = [...new Set(mine.filter((b) => b.account === account && !b.reinvested).map((b) => b.date))].sort();
    if (days.length < 2) continue;
    const [a, b] = days.slice(-2) as [string, string];
    const gap = Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);
    const due = addDays(b, gap);
    // One that's late may still come; one missed by more than a week has stopped.
    if (due >= addDays(today, -7)) out.push({ account, date: due < today ? today : due });
  }
  return out;
}

/** Investment accounts whose purchases may be missing: kept by hand, never read, or not read lately. */
async function unseen(db: SqlDriver, today: string): Promise<string[]> {
  const rows = await db.all<{ name: string }>(
    `SELECT a.name FROM accounts a WHERE a.closed_at IS NULL AND a.type = 'investment' AND (a.feed = 'manual' OR
       MAX(COALESCE(substr(a.investments_synced_at, 1, 10), ''), COALESCE((SELECT MAX(h.as_of) FROM holdings h WHERE h.account_id = a.id), ''),
         COALESCE((SELECT MAX(i.date) FROM investment_transactions i WHERE i.account_id = a.id AND i.removed_at IS NULL), '')) < ?)
     ORDER BY a.name`,
    [addDays(today, -STALE_DAYS)],
  );
  return rows.map((r) => r.name);
}

const list = (items: string[]) => (items.length < 3 ? items.join(" and ") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

async function finding(db: SqlDriver, clear: Candidate[], today: string, end: string): Promise<Watched[]> {
  const year = Number(today.slice(0, 4));
  const loss = clear.reduce((n, c) => n + c.loss, 0);
  const { input } = await taxDefaults(db, today);
  // Positions don't say how long each share was held: work it out both ways and keep the smaller saving.
  const worth: TaxWhatIf | null = input
    ? [true, false].map((longTerm) => whatIfSellLot(input, { proceedsCents: 0, basisCents: loss, longTerm })).sort((a, b) => b.change.federalTaxCents - a.change.federalTaxCents)[0]!
    : null;
  const saved = worth ? -worth.change.federalTaxCents : null;
  if (saved !== null && saved < SMALLEST_SAVING_CENTS) return [];
  const carried = worth ? worth.after.income.capitalLossCarryforwardCents - worth.before.income.capitalLossCarryforwardCents : 0;
  const names = clear.map((c) => c.name);
  const what = clear.length === 1 ? names[0]! : `${clear.length} holdings`;
  const sellBy = clear.map((c) => c.sellBy).sort()[0]!;
  const early = clear.filter((c) => c.before);
  const reinvests = clear.filter((c) => c.reinvests).map((c) => c.name);
  const blind = await unseen(db, today);
  const asOf = clear.flatMap((c) => c.held.map((h) => h.as_of)).sort()[0]!;
  const limit = wholeDollars(await capitalLossLimitCents(db, year));
  const it = clear.length === 1 ? "it" : "any of them";
  return [
    {
      key: `tax:harvest:${year}`,
      kind: "tax",
      title: saved === null ? `Selling ${what} would give a ${wholeDollars(loss)} loss to use in ${year}` : `Selling ${what} at a loss could save about ${wholeDollars(saved)} in ${year} tax`,
      detail: `${clear
        .map((c) => `${c.name} in ${list(c.held.map((h) => h.account))} cost ${wholeDollars(c.held.reduce((n, h) => n + h.basis, 0))} and is worth ${wholeDollars(c.held.reduce((n, h) => n + h.value, 0))}, a loss of ${wholeDollars(c.loss)}.`)
        .join(" ")} Losses cancel gains first, then up to ${limit} of other income a year, and the rest carries forward${carried >= 100 ? ` (about ${wholeDollars(carried)} here)` : ""}. Part of the saving is only put off, because whatever replaces the shares starts at a lower cost.`,
      action: `Decide by ${shortDay(sellBy, today)} whether to sell.${early.map((c) => ` ${c.name} has to go by ${shortDay(c.sellBy, today)}, because ${c.before}.`).join("")}${
        reinvests.length ? ` Turn off reinvested dividends for ${list(reinvests)} first.` : ""
      } After a sale, don't buy ${it} for ${WASH_DAYS} days in any account, retirement accounts and a spouse's included, or the loss doesn't count. A replacement can't be "substantially identical". The IRS goes by the facts and names no rule for funds: one that follows a different index is safer than the same index from another company.`,
      sure: `No linked account shows a purchase in the last ${WASH_DAYS} days. Accounts that aren't linked can't be seen here, so check those yourself.${
        blind.length ? ` Purchases in ${list(blind)} may be missing too.` : ""
      } The IRS names IRAs and a spouse's purchases; a 401(k) or HSA is treated the same here, to be safe. Positions are from ${shortDay(asOf, today)} and give one cost for the whole holding, so the broker's figures by lot can differ.${
        saved === null ? " Without pay on file, the tax saved can't be worked out." : " The saving leaves out state tax and any sale this year that no form shows yet."
      }`,
      math: {
        loss_cents: loss,
        tax_saved_cents: saved,
        carried_forward_cents: carried,
        holdings: clear.map((c) => ({ name: c.name, loss_cents: c.loss, sell_by: c.sellBy })),
      },
      sources: ["IRS Publication 550 (2025), Wash Sales", "IRS Rev. Rul. 2008-5 (IRAs)", "IRS Topic 409, limit on capital losses", "Positions and purchases in linked accounts"],
      priority: end <= addDays(today, SOON_DAYS) || sellBy <= addDays(today, SOON_DAYS) ? "normal" : "low",
      due_on: sellBy,
      value_cents: saved === null ? null : Math.round(saved / 100) * 100,
    },
  ];
}
