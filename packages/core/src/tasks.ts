import { first, type SqlDriver } from "./db/driver.ts";
import { DEFAULT_OWNER_ID, getSetting } from "./db/seed.ts";
import { stockRoutine } from "./equity.ts";
import { payFrequency, remainingPayDates } from "./payroll.ts";
import { addDays } from "./util/money.ts";
import { MANUAL_STALE_DAYS, parseGrantDetails, parseTaxSplit } from "./wealth.ts";

/**
 * Manual tasks: the few things the hub can't fetch on its own, each worked
 * out from the data so it says when it's due and why. Nothing here is a
 * calendar entry; a task is due because something in the data says so (a
 * payday passed with no stub, a vest no known award explains), and it clears
 * itself when the file arrives. Files saved to Downloads are picked up by the
 * hourly scan, so "done" is just the download.
 */

export type TaskId = "stock_export" | "pay_stub" | "ss_statement" | "spouse_ss_statement" | "401k_split" | "manual_balances";

export interface ManualTask {
  id: TaskId;
  title: string;
  /** Why it's due, or what it's waiting for. */
  why: string;
  /** Where to get it. */
  how: string;
  status: "due" | "ok";
  /** The date it became due, when it is. */
  due_since: string | null;
  /** When it will next be due, when the data can tell. */
  next_due: string | null;
  last_done: string | null;
  /** How often it comes up, in words. */
  cadence: string;
  /** Due tasks with this set raise an alert (and a notification) rather than waiting for the quarterly update. */
  alert: boolean;
}

const short = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const addYears = (d: string, n: number) => `${Number(d.slice(0, 4)) + n}${d.slice(4)}`;

export async function manualTasks(db: SqlDriver, today: string): Promise<ManualTask[]> {
  const out: ManualTask[] = [];
  const stock = await stockExportTask(db, today);
  if (stock) out.push(stock);
  const stub = await payStubTask(db, today);
  if (stub) out.push(stub);
  out.push(...(await ssTasks(db, today)));
  const split = await splitTask(db, today);
  if (split) out.push(split);
  const manual = await manualBalanceTask(db, today);
  if (manual) out.push(manual);
  // Due first, longest overdue at the top; then by when each comes due.
  const when = (t: ManualTask) => (t.status === "due" ? t.due_since : t.next_due) ?? "9999";
  return out.sort((a, b) => (a.status === b.status ? when(a).localeCompare(when(b)) : a.status === "due" ? -1 : 1));
}

/** Days after an annual award's anniversary before the portal usually shows the new award. */
const AWARD_SHOWS_AFTER_DAYS = 14;
/** A vest this many days from any scheduled vest date isn't one the export knows. */
const VEST_MATCH_DAYS = 5;

async function stockExportTask(db: SqlDriver, today: string): Promise<ManualTask | null> {
  const grants = await db.all<{ grant_date: string; details: string; source: string | null }>("SELECT grant_date, details, source FROM equity_grants WHERE kind = 'rsu'");
  const stubStock = await first<{ n: number }>(db, "SELECT COUNT(*) AS n FROM paycheck_lines WHERE kind = 'stock' AND COALESCE(ytd_cents, current_cents, 0) <> 0");
  const routine = await stockRoutine(db, today);
  const vestLots = routine.lots.filter((l) => l.source === "vest" && l.arrived_on);
  if (!grants.length && !stubStock?.n && !vestLots.length) return null;

  const last = await first<{ imported_at: string; doc_date: string | null }>(
    db,
    "SELECT imported_at, doc_date FROM documents WHERE kind = 'stock_awards' ORDER BY COALESCE(doc_date, '') DESC, imported_at DESC LIMIT 1",
  );
  const lastDone = last?.imported_at.slice(0, 10) ?? null;
  const base = {
    id: "stock_export" as const,
    title: "Download the stock award export",
    how: "In your employer's rewards portal, open the stock awards page and download the Excel export. Save it to Downloads; the hub picks it up within the hour.",
    last_done: lastDone,
    cadence: "Once a year after the annual award, and after any new award (a promotion)",
    alert: true,
  };
  if (!last) {
    // Never fetched: listed, and raised in the quarterly update, but not an alert every day.
    return { ...base, alert: false, status: "due", due_since: today, next_due: null, why: "No export yet. It's the only place award schedules and vest prices appear." };
  }

  // A vest that landed in the account but matches no scheduled vest: a new award.
  const scheduled = grants.flatMap((g) => parseGrantDetails(g.details).vests.map((v) => v.date));
  const stray = vestLots
    .filter((l) => l.arrived_on! > (last.doc_date ?? lastDone!) && !scheduled.some((d) => Math.abs(Date.parse(d) - Date.parse(l.arrived_on!)) <= VEST_MATCH_DAYS * 86_400_000))
    .sort((a, b) => a.arrived_on!.localeCompare(b.arrived_on!))[0];
  if (stray) {
    return {
      ...base,
      status: "due",
      due_since: stray.arrived_on,
      next_due: null,
      why: `${stray.shares} shares vested on ${short(stray.arrived_on!)}, and no award in the last export vests then. It's likely a new award.`,
    };
  }

  // The yearly award: due a couple of weeks after its anniversary, until an export newer than it arrives.
  const annual = grants
    .filter((g) => g.source === "document")
    .map((g) => ({ date: g.grant_date, type: parseGrantDetails(g.details).award_type ?? "" }))
    .filter((g) => /annual/i.test(g.type))
    .sort((a, b) => b.date.localeCompare(a.date))[0];
  if (annual) {
    let anniversary = addYears(annual.date, 1);
    // An anniversary already covered by an export taken after it moves to the next year.
    while (lastDone && lastDone >= anniversary) anniversary = addYears(anniversary, 1);
    const due = addDays(anniversary, AWARD_SHOWS_AFTER_DAYS);
    if (today >= due) {
      return { ...base, status: "due", due_since: due, next_due: null, why: `The yearly award (last one dated ${short(annual.date)}) should be in the portal by now.` };
    }
    return { ...base, status: "ok", due_since: null, next_due: due, why: `Up to date as of ${short(lastDone!)}. Next after the yearly award, around ${short(due)}.` };
  }
  return { ...base, status: "ok", due_since: null, next_due: null, why: `Up to date as of ${short(lastDone!)}.` };
}

/** A payday passed a few days ago and its stub isn't in. */
async function payStubTask(db: SqlDriver, today: string): Promise<ManualTask | null> {
  const owner = DEFAULT_OWNER_ID;
  const stubs = await db.all<{ pay_date: string; period_start: string | null; period_end: string | null; employer: string }>(
    "SELECT pay_date, period_start, period_end, employer FROM paychecks WHERE person = ? ORDER BY pay_date DESC LIMIT 6",
    [owner],
  );
  const latest = stubs[0];
  if (!latest) return null;
  const same = stubs.filter((s) => s.employer === latest.employer).reverse();
  const frequency = payFrequency(same);
  const step = frequency === "weekly" ? 7 : frequency === "biweekly" ? 14 : 0;
  const next =
    remainingPayDates(latest.pay_date, frequency)[0] ??
    (step ? addDays(latest.pay_date, step) : (remainingPayDates(`${Number(latest.pay_date.slice(0, 4)) + 1}-01-01`, frequency)[0] ?? null));
  // Payroll sites post a stub by payday, so it's due the day after.
  const grace = 1;
  const base = {
    id: "pay_stub" as const,
    title: "Download the latest pay stub",
    how: "Download it from the payroll site (ADP or similar) and save it to Downloads.",
    last_done: latest.pay_date,
    cadence: `Each payday (${frequency.replace("semimonthly", "twice a month")})`,
    alert: true,
  };
  // Stubs older than two months mean the job ended or stubs are kept elsewhere: don't nag.
  if (latest.pay_date < addDays(today, -62)) return null;
  if (next && addDays(next, grace) <= today) {
    return { ...base, status: "due", due_since: addDays(next, grace), next_due: null, why: `The ${short(next)} pay stub isn't in yet (the last one is from ${short(latest.pay_date)}).` };
  }
  return { ...base, status: "ok", due_since: null, next_due: next ? addDays(next, grace) : null, why: `Latest stub: ${short(latest.pay_date)}.${next ? (next <= today ? ` The ${short(next)} stub is due tomorrow.` : ` Next payday ${short(next)}.`) : ""}` };
}

async function ssTasks(db: SqlDriver, today: string): Promise<ManualTask[]> {
  const people = await db.all<{ id: string; name: string | null; data: string | null }>("SELECT id, name, data FROM people");
  const out: ManualTask[] = [];
  const me = people.find((p) => p.id === DEFAULT_OWNER_ID);
  const statementDate = (p: { data: string | null } | undefined) => {
    try {
      return ((JSON.parse(p?.data ?? "{}") as { ss_statement?: { statement_date?: string } }).ss_statement?.statement_date ?? null) as string | null;
    } catch {
      return null;
    }
  };
  const mine = statementDate(me);
  if (mine) {
    const due = addYears(mine, 1);
    out.push({
      id: "ss_statement",
      title: "Download your Social Security Statement",
      how: "ssa.gov/myaccount → Download your Statement. Save it to Downloads.",
      status: today >= due ? "due" : "ok",
      due_since: today >= due ? due : null,
      next_due: today >= due ? null : due,
      last_done: mine,
      cadence: "Once a year, after a year of earnings is posted",
      why: today >= due ? `The last one is from ${short(mine)}; a new one adds last year's earnings.` : `Up to date (${short(mine)}).`,
      alert: false,
    });
  }
  // A spouse's own record replaces the spousal estimate.
  const profile = await getSetting<{ filing_status?: string } | null>(db, "plan_profile", null);
  if (profile?.filing_status === "mfj") {
    const owners = await db.all<{ id: string; name: string }>("SELECT id, name FROM owners WHERE id <> ?", [DEFAULT_OWNER_ID]);
    for (const o of owners) {
      const person = people.find((p) => p.id === o.id || (p.name ?? "").toLowerCase().startsWith(o.name.toLowerCase()));
      if (statementDate(person)) continue;
      out.push({
        id: "spouse_ss_statement",
        title: `${o.name}'s Social Security Statement`,
        how: `${o.name} downloads it at ssa.gov/myaccount; save it to Downloads.`,
        status: "due",
        due_since: null,
        next_due: null,
        last_done: null,
        cadence: "Once, then yearly",
        why: `The Plan uses a spousal estimate for ${o.name} until their own record is in.`,
        alert: false,
      });
      break;
    }
  }
  return out;
}

/** A 401(k) holding Roth and pre-tax money needs its split read each quarter. */
async function splitTask(db: SqlDriver, today: string): Promise<ManualTask | null> {
  const rows = await db.all<{ name: string; tax_split: string | null }>(
    "SELECT name, tax_split FROM accounts WHERE closed_at IS NULL AND LOWER(COALESCE(subtype, '')) IN ('401k', '401(k)', '403b', '457b')",
  );
  if (!rows.length) return null;
  const oldest = rows.map((r) => parseTaxSplit(r.tax_split)?.as_of ?? null).sort((a, b) => (a ?? "").localeCompare(b ?? ""))[0] ?? null;
  const due = oldest ? addDays(oldest, MANUAL_STALE_DAYS) : null;
  const isDue = !oldest || today >= due!;
  return {
    id: "401k_split",
    title: "Read the 401(k) balance by source",
    how: "On the plan's site, open the 401(k)'s statements, choose the year to date, and print the statement to PDF in Downloads. It carries the balance by source and this year's contributions by source, and sets the Roth and pre-tax split by itself within the hour. Part of the quarterly update.",
    status: isDue ? "due" : "ok",
    due_since: isDue ? (due ?? null) : null,
    next_due: isDue ? null : due,
    last_done: oldest,
    cadence: "Each quarter",
    why: oldest ? (isDue ? `Last read ${short(oldest)}.` : `Read ${short(oldest)}.`) : "Not read yet, so the whole 401(k) counts under one tax treatment. Importing the statement sets it.",
    alert: false,
  };
}

async function manualBalanceTask(db: SqlDriver, today: string): Promise<ManualTask | null> {
  const rows = await db.all<{ name: string; as_of: string | null }>(
    `SELECT a.name AS name, (SELECT MAX(as_of) FROM balances WHERE account_id = a.id) AS as_of
     FROM accounts a WHERE a.feed = 'manual' AND a.closed_at IS NULL AND a.include_in_net_worth = 1`,
  );
  if (!rows.length) return null;
  const staleBefore = addDays(today, -MANUAL_STALE_DAYS);
  const stale = rows.filter((r) => (r.as_of ?? "") < staleBefore);
  const oldest = rows.map((r) => r.as_of ?? "").sort()[0] || null;
  return {
    id: "manual_balances",
    title: "Update manual balances",
    how: "Cars, loans and anything else entered by hand: the Net worth page, or the quarterly update with Claude.",
    status: stale.length ? "due" : "ok",
    due_since: stale.length ? addDays(oldest!, MANUAL_STALE_DAYS) : null,
    next_due: stale.length ? null : oldest ? addDays(oldest, MANUAL_STALE_DAYS) : null,
    last_done: oldest,
    cadence: "Each quarter",
    why: stale.length ? `${stale.map((r) => r.name).join(", ")}: older than ${MANUAL_STALE_DAYS} days.` : `All ${rows.length} are current.`,
    alert: false,
  };
}

/** Alerts for due tasks that shouldn't wait for the quarterly update. A new due date raises a new alert. */
export async function taskAlerts(db: SqlDriver, today: string): Promise<{ key: string; message: string; data: Record<string, unknown> }[]> {
  return (await manualTasks(db, today))
    .filter((t) => t.status === "due" && t.alert)
    .map((t) => ({ key: `task:${t.id}:${t.due_since ?? "now"}`, message: `${t.title}. ${t.why}`, data: { task: t.id, how: t.how } }));
}

