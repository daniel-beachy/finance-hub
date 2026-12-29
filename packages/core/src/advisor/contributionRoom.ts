import type { SqlDriver } from "../db/driver.ts";
import { DEFAULT_OWNER_ID, getSetting } from "../db/seed.ts";
import { getPlanProfile, taxDefaults } from "../plan.ts";
import { type PayrollYear, payrollYears } from "../payroll.ts";
import { type TaxDates, taxDates } from "../tax/dates.ts";
import { deferralLimitCents } from "../tax/federal.ts";
import { TAX_YEARS, type TaxParams, taxParams } from "../tax/params.ts";
import { whatIfChange401k } from "../tax/whatif.ts";
import { addDays, shortDay } from "../util/money.ts";
import { type ContributionLine, contributions } from "../wealth.ts";
import type { Detector, Watched, WatchResult } from "./types.ts";
import { wholeDollars } from "./withholding.ts";

/** The room is worth raising from this day of its year: enough paychecks left to use it. */
const FIRST_DAY = "10-01";
const SOON_DAYS = 45;
const LAST_PAYCHECKS = 3;
/** Less than this isn't worth a change in payroll. */
const SMALLEST_CENTS = 10_000;

/**
 * Room left this year in a 401(k), an HSA and IRAs, for people already putting
 * money in them. A 401(k) closes with the last paycheck of the year; HSA and
 * IRA money can still count until the filing day, so those stay, under the
 * same key, into April.
 */
export const contributionRoomDetector: Detector = {
  name: "contribution_room",
  async detect(db, today) {
    const thisYear = Number(today.slice(0, 4));
    if (today.slice(5) >= FIRST_DAY) return room(db, thisYear, today);
    return today.slice(5) < "05-01" ? room(db, thisYear - 1, today) : { findings: [] };
  },
};

interface Year {
  year: number;
  today: string;
  by: string;
  dates: TaxDates & { filing: string };
  params: TaxParams;
  payroll: PayrollYear[];
  lines: ContributionLine[];
  before: ContributionLine[];
  since: ContributionLine[];
  /** Age at the end of the year, where a birth date is known. */
  age: (person: string) => number | undefined;
}

async function room(db: SqlDriver, year: number, today: string): Promise<WatchResult> {
  const over = today > `${year}-12-31`;
  const payroll = await payrollYears(db, over ? `${year}-12-31` : today);
  const [lines, before] = [await contributions(db, year), await contributions(db, year - 1)];
  const saves = payroll.some((p) => amount(p.ytd, "401k_pretax", "401k_roth", "hsa", "hsa_employer") > 0);
  if (!saves && !lines.length && !before.length) return { findings: [] };
  const dates = taxDates(year);
  if (!dates?.filing || !TAX_YEARS.includes(year)) return { findings: [], gaps: [`401(k), IRA and HSA room for ${year}: the IRS limits or dates aren't on file.`] };
  if (today > dates.filing) return { findings: [] };
  const people = new Map((await db.all<{ id: string; birth_date: string | null }>("SELECT id, birth_date FROM people")).map((p) => [p.id, p.birth_date ? Number(p.birth_date.slice(0, 4)) : null]));
  const own = (await getPlanProfile(db)).birth_year;
  const y: Year = {
    year,
    today,
    by: shortDay(dates.filing, today),
    dates: { ...dates, filing: dates.filing },
    params: taxParams(year),
    payroll,
    lines,
    before,
    since: over ? await contributions(db, year + 1) : [],
    age: (person) => {
      const born = (person === DEFAULT_OWNER_ID ? own : null) ?? people.get(person);
      return born ? year - born : undefined;
    },
  };
  return { findings: [...(over ? [] : await plans(db, y)), ...(await hsas(db, y)), ...iras(y)] };
}

/** The IRS document a limit was read from, as the year's file names it: "IRS Notice 2025-67 (2026 limits)". */
const limitSource = (p: TaxParams, group: "retirementPlans" | "hsa") => `IRS ${p[group].cite.replace(/^IRS /, "").split(/[:,]/)[0]} (${p.year} limits)`;
const amount = (a: Partial<Record<string, number>>, ...kinds: string[]) => kinds.reduce((n, k) => n + (a[k] ?? 0), 0);
const first = (name: string | null) => (name ?? "").split(" ")[0]!;
const whoCan = (name: string) => (name === "Me" || !name ? "You" : first(name));
const paydays = (p: PayrollYear, today: string) => p.remaining_pay_dates.filter((d) => d > today);
const soon = (y: Year, left: string[]) => (left.length ? left.length <= LAST_PAYCHECKS : y.dates.filing <= addDays(y.today, SOON_DAYS));
const perPaycheck = (cents: number, n: number) => wholeDollars(Math.ceil(cents / n / 100) * 100);

/** What each person can still defer into a 401(k) with the paychecks left. */
async function plans(db: SqlDriver, y: Year): Promise<Watched[]> {
  const out: Watched[] = [];
  const { input } = await taxDefaults(db, y.today);
  const entered = !!(await getPlanProfile(db)).tax?.earners.length;
  for (const [i, p] of y.payroll.entries()) {
    const left = paydays(p, y.today);
    const kinds = ["401k_pretax", "401k_roth"];
    if (!left.length || amount(p.ytd, ...kinds) <= 0) continue;
    // A plan statement can know of money no stub on file shows, such as a job left earlier this year.
    const statement = y.lines.find((l) => l.kind === "401k" && l.owner_id === p.person)?.deferral;
    const each = amount(p.per_period, ...kinds);
    // Paydays since the last stub took their share too, though nothing on file shows it yet.
    const unseen = p.remaining_pay_dates.filter((d) => d <= y.today);
    const [byStubs, byStatement] = [
      { cents: amount(p.ytd, ...kinds), unseen },
      { cents: statement?.cents ?? 0, unseen: unseen.filter((d) => d > (statement?.as_of ?? "")) },
    ];
    const withUnseen = (x: typeof byStubs) => x.cents + each * x.unseen.length;
    const known = withUnseen(byStatement) > withUnseen(byStubs) ? byStatement : byStubs;
    const soFar = known.cents;
    const planned = withUnseen(known) + each * left.length;
    const age = y.age(p.person);
    const limit = deferralLimitCents(y.params, age);
    const open = limit - planned;
    if (open < SMALLEST_CENTS) continue;
    // Deferrals come out of pay, so what's left of each paycheck before tax is the most they can take.
    const spare = Math.max(0, amount(p.per_period, "regular", "other_earnings") - amount(p.per_period, "401k_pretax", "401k_roth", "401k_aftertax", "hsa", "health", "fsa", "espp"));
    const fits = Math.min(open, spare * left.length);
    if (fits < SMALLEST_CENTS) continue;
    const last = shortDay(left.at(-1)!, y.today);
    // Catch-up money has to be Roth above a certain pay last year, which isn't known here, so no saving is counted on it.
    const base = y.params.retirementPlans.electiveDeferral * 100;
    const preTax = Math.min(fits, Math.max(0, base - planned));
    const saved = input && !entered && input.earners[i] ? -whatIfChange401k(input, { earner: i, traditionalRestOfYearCents: (input.earners[i]!.traditional401k?.restOfYearCents ?? 0) + preTax }).change.federalTaxCents : 0;
    const catchUp = preTax < fits;
    const n = known.unseen.length;
    const late = n === 1 ? `The ${shortDay(known.unseen[0]!, y.today)} paycheck, whose stub isn't in yet,` : `The last ${n} paychecks, whose stubs aren't in yet,`;
    out.push({
      key: `tax:room:401k:${y.year}:${p.person}`,
      kind: "tax",
      title: `${whoCan(p.person_name ?? "")} can still put ${wholeDollars(fits)} more in the 401(k) for ${y.year}`,
      detail: `${wholeDollars(soFar)} is in so far${n ? `. ${late}` : ","} and the ${left.length} paycheck${left.length === 1 ? "" : "s"} left would bring it to ${wholeDollars(planned)} of the ${wholeDollars(limit)} limit.${
        fits < open ? ` That leaves ${wholeDollars(open)}, more than those paychecks can carry.` : ""
      }${saved >= 100 ? ` ${catchUp ? `Up to ${wholeDollars(base)} in all, put in pre-tax,` : "Put in pre-tax,"} it would lower ${y.year}'s federal tax by about ${wholeDollars(saved)}.` : ""}${
        catchUp ? ` Anything over ${wholeDollars(base)} has to go in as Roth, with no tax saved now, for someone paid more than ${wholeDollars(y.params.retirementPlans.rothCatchUpWages * 100)} by this employer in ${y.year - 1}.` : ""
      }`,
      action: `To use it, raise the contribution by about ${perPaycheck(fits, left.length)} a paycheck through ${last}. Changes can take a paycheck or two to start.`,
      sure: `The limit is the IRS's; the rest assumes paychecks like the one on ${shortDay(p.per_period_from ?? p.latest_pay_date, y.today)}.${age === undefined ? " No birth date is known, so the higher limit from age 50 isn't counted." : ""} A plan at another job shares the limit.`,
      math: { limit_cents: limit, so_far_cents: soFar, planned_cents: planned, room_cents: open, fits_cents: fits, paychecks_left: left.length, tax_saved_cents: saved },
      sources: [limitSource(y.params, "retirementPlans"), `Pay stubs through ${shortDay(p.latest_pay_date, y.today)}`],
      priority: soon(y, left) ? "normal" : "low",
      due_on: left.at(-1)!,
      value_cents: fits,
    });
  }
  return out;
}

/** HSA room: one limit for a household on a family plan, or one each. Payroll and employer money counts, and so does what was added directly. */
async function hsas(db: SqlDriver, y: Year): Promise<Watched[]> {
  const family = (await getSetting<string>(db, "hsa_coverage", "family")) !== "self";
  const line = (list: ContributionLine[], person: string) => list.find((l) => l.kind === "hsa" && l.owner_id === person);
  const people = new Map<string, string>();
  for (const p of y.payroll) if (amount(p.ytd, "hsa", "hsa_employer") > 0) people.set(p.person, p.person_name ?? "Me");
  for (const l of [...y.lines, ...y.before]) if (l.kind === "hsa" && !people.has(l.owner_id)) people.set(l.owner_id, l.owner_name);
  if (!people.size) return [];
  const groups = family ? [{ key: "household", who: [...people.keys()], name: "" }] : [...people].map(([id, name]) => ({ key: id, who: [id], name }));
  const limit = (family ? y.params.hsa.family : y.params.hsa.selfOnly) * 100;
  const out: Watched[] = [];
  for (const g of groups) {
    let soFar = 0;
    let planned = 0;
    let recent = 0;
    const left: string[] = [];
    let pays = false;
    for (const id of g.who) {
      const p = y.payroll.find((x) => x.person === id);
      const stubs = p ? amount(p.ytd, "hsa", "hsa_employer") : 0;
      // The account shows payroll money too, a little later. Anything beyond the stubs was added directly.
      const here = Math.max(stubs, line(y.lines, id)?.cents ?? 0);
      const days = p ? p.remaining_pay_dates : [];
      soFar += here;
      planned += here + (p ? amount(p.per_period, "hsa", "hsa_employer") * days.length : 0);
      recent += line(y.since, id)?.cents ?? 0;
      if (stubs > 0) {
        pays = true;
        left.push(...days.filter((d) => d > y.today));
      }
    }
    const open = limit - planned;
    if (open < SMALLEST_CENTS) continue;
    left.sort();
    const ended = y.today > `${y.year}-12-31`;
    out.push({
      key: `tax:room:hsa:${y.year}:${g.key}`,
      kind: "tax",
      title: `${g.name ? whoCan(g.name) : "You"} can still put ${wholeDollars(open)} more in the HSA for ${y.year}`,
      detail: `${
        ended ? `${wholeDollars(planned)} of the ${wholeDollars(limit)} limit went in for ${y.year}` : `${wholeDollars(soFar)} is in so far${left.length ? `, and the paychecks left would bring it to ${wholeDollars(planned)}` : ""} of the ${wholeDollars(limit)} limit`
      }. Money added by ${y.by} can still count for ${y.year}.${recent && !pays ? ` ${wholeDollars(recent)} went in since January; if that was marked for ${y.year}, there's less room.` : ""}`,
      action: left.length
        ? `Raise the payroll amount by about ${perPaycheck(open, left.length)} a paycheck through ${shortDay(left.at(-1)!, y.today)}, which skips Social Security and Medicare tax too, or add it directly by ${y.by}.`
        : `Decide by ${y.by} whether to add more, and tell the provider it's for ${y.year}.`,
      sure: `The limit and the date are the IRS's. It's for a full year on a ${family ? "family" : "self-only"} high-deductible plan and leaves out the extra allowed from age 55; an HSA that isn't linked wouldn't show.`,
      math: { limit_cents: limit, so_far_cents: soFar, planned_cents: planned, room_cents: open, paychecks_left: left.length },
      sources: [limitSource(y.params, "hsa"), y.dates.hsaSource, ...(left.length ? [`IRS Publication 15-B (${y.year}), Health Savings Accounts`] : []), ...(pays ? ["Pay stubs"] : ["Contributions in linked accounts"])],
      priority: soon(y, left) ? "normal" : "low",
      due_on: left.at(-1) ?? y.dates.filing,
      value_cents: open,
    });
  }
  return out;
}

/** IRA room for each person who put money in one this year or the year before. */
function iras(y: Year): Watched[] {
  const people = new Map([...y.before, ...y.lines].filter((l) => l.kind === "ira").map((l) => [l.owner_id, l.owner_name]));
  const cents = (list: ContributionLine[], id: string) => list.find((l) => l.kind === "ira" && l.owner_id === id)?.cents ?? 0;
  const out: Watched[] = [];
  for (const [id, name] of people) {
    const age = y.age(id);
    const limit = (y.params.ira.limit + (age !== undefined && age >= 50 ? y.params.ira.catchUp50 : 0)) * 100;
    const put = cents(y.lines, id);
    const recent = cents(y.since, id);
    const open = limit - put;
    if (open < SMALLEST_CENTS) continue;
    out.push({
      key: `tax:room:ira:${y.year}:${id}`,
      kind: "tax",
      title: `${whoCan(name)} can still put ${wholeDollars(open)} more in an IRA for ${y.year}`,
      detail: `${put ? wholeDollars(put) : "Nothing"} of the ${wholeDollars(limit)} limit has gone in, and money added by ${y.by} can still count for ${y.year}.${
        recent ? ` ${wholeDollars(recent)} went in since January; if that was marked for ${y.year}, there's less room.` : ""
      }`,
      action: `Decide by ${y.by} whether to add more, and tell the provider it's for ${y.year}.`,
      sure: `The limit and the date are the IRS's; the room is only what linked accounts show. Income can lower what's allowed in a Roth IRA or deductible in a traditional one, and that isn't checked.${
        age === undefined ? " No birth date is known, so the higher limit from age 50 isn't counted." : ""
      }`,
      math: { limit_cents: limit, contributed_cents: put, contributed_since_january_cents: recent, room_cents: open },
      sources: [limitSource(y.params, "retirementPlans"), y.dates.iraSource, y.dates.filingSource, "Contributions in linked accounts"],
      priority: y.dates.filing <= addDays(y.today, SOON_DAYS) ? "normal" : "low",
      due_on: y.dates.filing,
      value_cents: open,
    });
  }
  return out;
}
