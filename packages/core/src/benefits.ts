import { first, type SqlDriver, type SqlValue } from "./db/driver.ts";
import { DEFAULT_OWNER_ID, getSetting, setSetting } from "./db/seed.ts";
import { type CoreDeps, localDate } from "./deps.ts";
import type { PlanDocument } from "./documents/benefits.ts";
import { resolvePerson } from "./documents/importer.ts";

/**
 * Benefits (see migration 0010): what each person's plans give them, what's
 * been used, and what will be lost if it isn't used before it resets.
 *
 * Benefits are read from plan documents in the documents store: the newest
 * Summary Plan Description in force this year says what the vision, dental
 * and FSA plans give, and the newest enrollment summary says who is on each
 * plan and what was put in an FSA. Reading the documents again updates the
 * same rows; a row Dan or Claude edited is left alone.
 *
 * Uses are recorded by Dan or Claude. A purchase the plan paid for in full
 * leaves no charge on any card, so charges can only hint at a use: a charge
 * whose description has one of the benefit's match words is shown as a
 * possible use, never counted.
 */

export type BenefitKind = "allowance" | "visits" | "lifetime" | "account";

export const BENEFIT_DEFAULTS = {
  /** Start warning this many days before money or visits reset (about October for a calendar year). */
  noticeDays: 92,
  /** A second, last-call warning this many days before. */
  finalDays: 21,
} as const;

const VISION_MATCH = ["lenscrafters", "glasses.com", "target optical", "pearle", "ray-ban", "rayban", "eyemed", "contactsdirect", "1-800 contacts", "1800contacts", "warby", "optical", "optometr", "eyecare", "eye care"];
const DENTAL_MATCH = ["dental", "dentist", "orthodont", "oral surg", "periodont", "endodont"];
const SURGERY_MATCH = ["lasik", "laser vision", "prk"];

interface DesiredBenefit {
  key: string;
  person: string;
  plan: string;
  provider: string | null;
  name: string;
  kind: BenefitKind;
  amount_cents: number | null;
  out_of_network_cents: number | null;
  visits: number | null;
  carryover_cents: number | null;
  period: "calendar_year" | "lifetime";
  starts_on: string | null;
  ends_on: string | null;
  claim_days: number | null;
  match: string[] | null;
  document_id: string;
  note: string | null;
}

interface PlanDocRow {
  id: string;
  doc: PlanDocument;
}

/** The newest document in force for `year`, else the oldest one there is (a plan read before it starts). */
function inForce(docs: PlanDocRow[], year: number): PlanDocRow | null {
  const dated = docs.filter((d) => d.doc.plan_year !== null).sort((a, b) => a.doc.plan_year! - b.doc.plan_year!);
  return [...dated].reverse().find((d) => d.doc.plan_year! <= year) ?? dated[0] ?? docs[docs.length - 1] ?? null;
}

/** The year the documents were last read for. */
const BENEFITS_YEAR = "benefits_year";

/** On the first refresh of a new year, read the documents again: a plan imported in the fall takes over on January 1. */
export async function refreshPlanYear(deps: Pick<CoreDeps, "db" | "now" | "newId">): Promise<void> {
  const last = await getSetting<number | null>(deps.db, BENEFITS_YEAR, null);
  if (last === Number(localDate(deps.now()).slice(0, 4))) return;
  const kept = await first(deps.db, "SELECT 1 FROM documents WHERE kind = 'benefits' AND parser = 'benefits' AND status = 'parsed' AND data IS NOT NULL LIMIT 1");
  if (kept) await deriveBenefits(deps);
}

/**
 * Bring `benefits` in line with the plan documents kept. Returns how many
 * rows were added or changed.
 */
export async function deriveBenefits(deps: Pick<CoreDeps, "db" | "now" | "newId">): Promise<number> {
  const { db } = deps;
  const year = Number(localDate(deps.now()).slice(0, 4));
  await setSetting(db, BENEFITS_YEAR, year);
  const rows = await db.all<{ id: string; data: string }>(
    "SELECT id, data FROM documents WHERE kind = 'benefits' AND parser = 'benefits' AND status = 'parsed' AND data IS NOT NULL ORDER BY imported_at",
  );
  const docs: PlanDocRow[] = [];
  for (const r of rows) {
    const doc = (JSON.parse(r.data) as { plan_document?: PlanDocument }).plan_document;
    if (doc) docs.push({ id: r.id, doc });
  }
  const spd = inForce(docs.filter((d) => d.doc.type === "spd"), year);
  const enrollments = docs.filter((d) => d.doc.type === "enrollment");
  const enrollment = inForce(enrollments, year);

  const covered = async (type: "vision" | "dental"): Promise<string[]> => {
    const e = enrollment?.doc.enrollment;
    const names = e?.plans.find((p) => p.type === type)?.members ?? (e?.employee ? [e.employee] : []);
    if (names.length === 0) return [DEFAULT_OWNER_ID];
    const ids: string[] = [];
    for (const n of names) ids.push(await resolvePerson(deps, n));
    return [...new Set(ids)];
  };

  const desired: DesiredBenefit[] = [];
  const base = { carryover_cents: null, starts_on: null, ends_on: null, claim_days: null, note: null } as const;
  const v = spd?.doc.vision;
  if (spd && v) {
    const plan = `${v.provider ?? "Vision"} vision`;
    for (const person of await covered("vision")) {
      desired.push({
        ...base,
        key: `${person}|vision|materials`,
        person,
        plan,
        provider: v.provider,
        name: "Glasses and contacts",
        kind: "allowance",
        amount_cents: v.materials_cents,
        out_of_network_cents: v.materials_out_of_network_cents,
        visits: null,
        period: "calendar_year",
        match: VISION_MATCH,
        document_id: spd.id,
        note: "One allowance a year, spent across as many in-network purchases as you like; out of network you pay first and are paid back up to the lower amount, and that lower amount then caps the whole year.",
      });
      if (v.exams_per_year > 0) {
        desired.push({
          ...base,
          key: `${person}|vision|exam`,
          person,
          plan,
          provider: v.provider,
          name: "Eye exam",
          kind: "visits",
          amount_cents: null,
          out_of_network_cents: v.exam_out_of_network_cents,
          visits: v.exams_per_year,
          period: "calendar_year",
          match: VISION_MATCH,
          document_id: spd.id,
        });
      }
      if (v.surgery_cents) {
        desired.push({
          ...base,
          key: `${person}|vision|surgery`,
          person,
          plan,
          provider: v.provider,
          name: "LASIK or PRK",
          kind: "lifetime",
          amount_cents: v.surgery_cents,
          out_of_network_cents: v.surgery_out_of_network_cents,
          visits: null,
          period: "lifetime",
          match: SURGERY_MATCH,
          document_id: spd.id,
          note: "Once per lifetime, while on this plan.",
        });
      }
    }
  }
  const d = spd?.doc.dental;
  if (spd && d) {
    for (const person of await covered("dental")) {
      desired.push({
        ...base,
        key: `${person}|dental|cleanings`,
        person,
        plan: d.provider ?? "Dental",
        provider: d.provider,
        name: "Cleanings",
        kind: "visits",
        amount_cents: null,
        out_of_network_cents: null,
        visits: d.cleanings_per_year,
        period: "calendar_year",
        match: DENTAL_MATCH,
        document_id: spd.id,
      });
    }
  }
  // Each enrollment's FSA election is for its own plan year.
  for (const e of enrollments) {
    const en = e.doc.enrollment;
    if (!en || !e.doc.plan_year) continue;
    const terms = (docs.find((x) => x.doc.type === "spd" && x.doc.plan_year === e.doc.plan_year) ?? spd)?.doc.fsa;
    const person = await resolvePerson(deps, en.employee);
    for (const f of en.fsa) {
      const y = e.doc.plan_year;
      desired.push({
        key: `${person}|fsa|${y}`,
        person,
        plan: f.name,
        provider: e.doc.employer ?? spd?.doc.employer ?? null,
        name: `${y} FSA money`,
        kind: "account",
        amount_cents: f.annual_cents,
        out_of_network_cents: null,
        visits: null,
        carryover_cents: terms?.carryover_cents ?? null,
        period: "calendar_year",
        starts_on: f.effective ?? `${y}-01-01`,
        ends_on: `${y}-12-31`,
        claim_days: terms?.claim_days ?? null,
        match: null,
        document_id: e.id,
        note: f.limited_purpose ? "Limited purpose: dental and vision costs only (glasses, contacts, LASIK, dental work)." : null,
      });
    }
  }

  const now = deps.now().toISOString();
  const existing = new Map(
    (await db.all<{ id: string; key: string; source: string }>("SELECT id, key, source FROM benefits")).map((r) => [r.key, r]),
  );
  let changed = 0;
  for (const b of desired) {
    const row = existing.get(b.key);
    const values: SqlValue[] = [
      b.person, b.plan, b.provider, b.name, b.kind, b.amount_cents, b.out_of_network_cents, b.visits, b.carryover_cents, b.period,
      b.starts_on, b.ends_on, b.claim_days, b.match ? JSON.stringify(b.match) : null, b.document_id, b.note,
    ];
    if (!row) {
      await db.run(
        `INSERT INTO benefits (id, key, person, plan, provider, name, kind, amount_cents, out_of_network_cents, visits, carryover_cents, period,
           starts_on, ends_on, claim_days, match, document_id, note, active, source, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'document', ?, ?)`,
        [deps.newId(), b.key, ...values, now, now],
      );
      changed++;
    } else if (row.source === "document") {
      const res = await db.run(
        `UPDATE benefits SET person = ?, plan = ?, provider = ?, name = ?, kind = ?, amount_cents = ?, out_of_network_cents = ?, visits = ?,
           carryover_cents = ?, period = ?, starts_on = ?, ends_on = ?, claim_days = ?, match = ?, document_id = ?, note = ?, active = 1, updated_at = ?
         WHERE id = ? AND NOT (person IS ? AND plan IS ? AND provider IS ? AND name IS ? AND kind IS ? AND amount_cents IS ? AND out_of_network_cents IS ?
           AND visits IS ? AND carryover_cents IS ? AND period IS ? AND starts_on IS ? AND ends_on IS ? AND claim_days IS ? AND match IS ?
           AND document_id IS ? AND note IS ? AND active = 1)`,
        [...values, now, row.id, ...values],
      );
      changed += res.changes;
    }
  }
  // A plan no document gives any more (coverage dropped): keep its history, stop tracking it.
  const wanted = new Set(desired.map((b) => b.key));
  for (const [key, row] of existing) {
    if (row.source === "document" && !wanted.has(key)) {
      changed += (await db.run("UPDATE benefits SET active = 0, updated_at = ? WHERE id = ? AND active = 1", [now, row.id])).changes;
    }
  }
  return changed;
}

// --- reading -----------------------------------------------------------------

export type BenefitStatus = "active" | "upcoming" | "ended";

export interface BenefitUseView {
  id: string;
  used_on: string;
  amount_cents: number | null;
  visits: number | null;
  transaction_id: string | null;
  note: string | null;
  out_of_network: number;
  source: string;
}

export interface PossibleUse {
  transaction_id: string;
  date: string;
  amount_cents: number;
  description: string;
}

export interface BenefitView {
  id: string;
  person: string;
  person_name: string;
  plan: string;
  provider: string | null;
  name: string;
  kind: BenefitKind;
  amount_cents: number | null;
  out_of_network_cents: number | null;
  visits: number | null;
  carryover_cents: number | null;
  period: "calendar_year" | "lifetime";
  status: BenefitStatus;
  /** The period these numbers are for. `period_end` null: never resets. */
  period_start: string;
  period_end: string | null;
  days_left: number | null;
  /** Last day to file claims for the period, when the plan gives one (an FSA). */
  claims_by: string | null;
  used_cents: number;
  used_visits: number;
  left_cents: number | null;
  /** What's left if the rest is spent out of network, for an allowance with a lower out-of-network amount. */
  left_out_of_network_cents: number | null;
  left_visits: number | null;
  /** What's lost at `period_end` if nothing more is used: money (after any carryover) or visits. */
  at_risk_cents: number;
  at_risk_visits: number;
  uses: BenefitUseView[];
  possible_uses: PossibleUse[];
  source: string;
  document_id: string | null;
  document_title: string | null;
  note: string | null;
  /** "MM-DD" when the benefit year starts on a day other than January 1, as card credits do. */
  resets_on: string | null;
}

interface BenefitRow {
  id: string;
  person: string;
  person_name: string | null;
  plan: string;
  provider: string | null;
  name: string;
  kind: BenefitKind;
  amount_cents: number | null;
  out_of_network_cents: number | null;
  visits: number | null;
  carryover_cents: number | null;
  period: "calendar_year" | "lifetime";
  starts_on: string | null;
  ends_on: string | null;
  /** "MM-DD": the benefit year starts on this day instead of January 1. */
  resets_on: string | null;
  claim_days: number | null;
  match: string | null;
  source: string;
  document_id: string | null;
  document_title: string | null;
  note: string | null;
}

const dayNumber = (d: string) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10))) / 86_400_000;
const daysBetween = (from: string, to: string) => Math.round(dayNumber(to) - dayNumber(from));
const plusDays = (d: string, n: number) => new Date((dayNumber(d) + n) * 86_400_000).toISOString().slice(0, 10);
const maxDate = (a: string, b: string | null) => (b && b > a ? b : a);
const minDate = (a: string, b: string | null) => (b && b < a ? b : a);

/** A yearly period that starts on `resets` (MM-DD), clipped by starts_on and ends_on. */
function anniversaryPeriod(b: BenefitRow, today: string, resets: string): { status: BenefitStatus; start: string; end: string | null } {
  const y = Number(today.slice(0, 4));
  const thisYear = `${y}-${resets}`;
  const start = today >= thisYear ? thisYear : `${y - 1}-${resets}`;
  const end = plusDays(`${Number(start.slice(0, 4)) + 1}-${resets}`, -1);
  if (b.starts_on && b.starts_on > today) return { status: "upcoming", start: b.starts_on, end };
  if (b.ends_on && b.ends_on < today) return { status: "ended", start: maxDate(start, b.starts_on), end: b.ends_on };
  return { status: "active", start: maxDate(start, b.starts_on), end: minDate(end, b.ends_on) };
}

/** The period a benefit's numbers are for on `today`. */
function periodOf(b: BenefitRow, today: string): { status: BenefitStatus; start: string; end: string | null } {
  if (b.period === "lifetime") {
    const start = b.starts_on ?? "1900-01-01";
    return { status: b.starts_on && b.starts_on > today ? "upcoming" : b.ends_on && b.ends_on < today ? "ended" : "active", start, end: b.ends_on };
  }
  if (b.resets_on && /^\d{2}-\d{2}$/.test(b.resets_on)) return anniversaryPeriod(b, today, b.resets_on);
  if (b.starts_on && b.starts_on > today) {
    return { status: "upcoming", start: b.starts_on, end: minDate(`${b.starts_on.slice(0, 4)}-12-31`, b.ends_on) };
  }
  if (b.ends_on && b.ends_on < today) {
    return { status: "ended", start: maxDate(`${b.ends_on.slice(0, 4)}-01-01`, b.starts_on), end: b.ends_on };
  }
  const y = today.slice(0, 4);
  return { status: "active", start: maxDate(`${y}-01-01`, b.starts_on), end: minDate(`${y}-12-31`, b.ends_on) };
}

/** Everything tracked, with what's used and left in each benefit's current period. */
export async function listBenefits(db: SqlDriver, today: string, filter: { person?: string; includeInactive?: boolean } = {}): Promise<BenefitView[]> {
  const where = [filter.includeInactive ? "1 = 1" : "b.active = 1"];
  const args: SqlValue[] = [];
  if (filter.person) {
    where.push("(b.person = ? OR LOWER(COALESCE(pe.name, o.name)) LIKE ?)");
    args.push(filter.person, `%${filter.person.toLowerCase()}%`);
  }
  const rows = await db.all<BenefitRow>(
    `SELECT b.id, b.person, COALESCE(pe.name, o.name) AS person_name, b.plan, b.provider, b.name, b.kind, b.amount_cents,
       b.out_of_network_cents, b.visits, b.carryover_cents, b.period, b.starts_on, b.ends_on, b.resets_on, b.claim_days, b.match, b.source,
       b.document_id, d.title AS document_title, b.note
     FROM benefits b
     LEFT JOIN people pe ON pe.id = b.person
     LEFT JOIN owners o ON o.id = b.person
     LEFT JOIN documents d ON d.id = b.document_id
     WHERE ${where.join(" AND ")}
     ORDER BY b.person = '${DEFAULT_OWNER_ID}' DESC, person_name, b.plan, b.kind = 'lifetime', b.name`,
    args,
  );
  const out: BenefitView[] = [];
  for (const b of rows) {
    const p = periodOf(b, today);
    const uses = await db.all<BenefitUseView>(
      `SELECT id, used_on, amount_cents, visits, transaction_id, note, out_of_network, source FROM benefit_uses
       WHERE benefit_id = ? AND used_on >= ? AND (? IS NULL OR used_on <= ?) ORDER BY used_on, id`,
      [b.id, p.start, p.end, p.end],
    );
    const usedCents = uses.reduce((n, u) => n + (u.amount_cents ?? 0), 0);
    const usedVisits = uses.reduce((n, u) => n + (u.visits ?? 0), 0);
    const money = b.kind !== "visits" && b.amount_cents !== null;
    // One allowance a period: a purchase out of network caps the whole period at the lower out-of-network amount.
    const outCap = money && b.kind === "allowance" ? b.out_of_network_cents : null;
    const wentOut = outCap !== null && uses.some((u) => u.out_of_network);
    const leftCents = money ? Math.max(0, (wentOut ? Math.min(b.amount_cents!, outCap) : b.amount_cents!) - usedCents) : null;
    const leftOutCents = outCap !== null ? Math.max(0, Math.min(b.amount_cents!, outCap) - usedCents) : null;
    const leftVisits = b.kind === "visits" && b.visits !== null ? Math.max(0, b.visits - usedVisits) : null;
    const resets = b.kind !== "lifetime" && p.status === "active" && p.end !== null;
    const atRiskCents = resets && leftCents !== null ? Math.max(0, leftCents - (b.carryover_cents ?? 0)) : 0;
    const atRiskVisits = resets && leftVisits !== null ? leftVisits : 0;
    out.push({
      id: b.id,
      person: b.person,
      person_name: (b.person_name ?? "Someone").split(" ")[0]!,
      plan: b.plan,
      provider: b.provider,
      name: b.name,
      kind: b.kind,
      amount_cents: b.amount_cents,
      out_of_network_cents: b.out_of_network_cents,
      visits: b.visits,
      carryover_cents: b.carryover_cents,
      period: b.period,
      status: p.status,
      period_start: p.start,
      period_end: p.end,
      days_left: p.end && p.status !== "ended" ? daysBetween(today, p.end) : null,
      claims_by: p.end && b.claim_days ? plusDays(p.end, b.claim_days) : null,
      used_cents: usedCents,
      used_visits: usedVisits,
      left_cents: leftCents,
      left_out_of_network_cents: leftOutCents,
      left_visits: leftVisits,
      at_risk_cents: atRiskCents,
      at_risk_visits: atRiskVisits,
      uses,
      possible_uses: p.status === "upcoming" ? [] : await possibleUses(db, b, p.start, minDate(today, p.end)),
      source: b.source,
      document_id: b.document_id,
      document_title: b.document_title,
      note: b.note,
      resets_on: b.resets_on,
    });
  }
  return out;
}

/** Charges in the period that look like the benefit was used, and aren't recorded as a use yet. */
async function possibleUses(db: SqlDriver, b: BenefitRow, from: string, to: string): Promise<PossibleUse[]> {
  const words = b.match ? (JSON.parse(b.match) as string[]).filter((w) => w.trim()) : [];
  if (words.length === 0) return [];
  const text = "LOWER(t.description_raw || ' ' || COALESCE(t.merchant_raw, '') || ' ' || COALESCE(m.name, ''))";
  return db.all<PossibleUse>(
    `SELECT t.id AS transaction_id, t.posted_date AS date, t.amount_cents, COALESCE(m.name, t.merchant_raw, t.description_raw) AS description
     FROM transactions t
     JOIN accounts a ON a.id = t.account_id
     LEFT JOIN merchants m ON m.id = t.merchant_id
     WHERE t.removed_at IS NULL AND t.parent_id IS NULL AND t.amount_cents < 0
       AND t.posted_date BETWEEN ? AND ?
       AND (${words.map(() => `${text} LIKE ?`).join(" OR ")})
       AND t.id NOT IN (SELECT transaction_id FROM benefit_uses WHERE transaction_id IS NOT NULL)
     ORDER BY t.posted_date DESC LIMIT 5`,
    [from, to, ...words.map((w) => `%${w.toLowerCase()}%`)],
  );
}

// --- alerts --------------------------------------------------------------------

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
/** `$1,234.56`, or `$300` when it is whole dollars. */
export const dollarsShort = (cents: number) => usd.format(cents / 100).replace(/\.00$/, "");
const monthDay = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

export interface BenefitAlert {
  key: string;
  message: string;
  data: Record<string, unknown>;
}

/** What is left of one benefit, in words: "the eye exam", "$180 of the $300 glasses allowance". */
export function describeLeft(b: BenefitView): string {
  const name = b.name.toLowerCase();
  if (b.kind === "visits") {
    if (b.left_visits === b.visits) return b.visits === 1 ? `the ${name}` : b.visits === 2 ? `both ${name}` : `all ${b.visits} ${name}`;
    return `${b.left_visits} of ${b.visits} ${name}`;
  }
  if (b.kind === "account") {
    const carry = b.carryover_cents ? ` (beyond the ${dollarsShort(b.carryover_cents)} that carries over)` : "";
    return `${dollarsShort(b.at_risk_cents)} of FSA money${carry}`;
  }
  return b.left_cents === b.amount_cents ? `the whole ${dollarsShort(b.amount_cents ?? 0)} ${name} allowance` : `${dollarsShort(b.left_cents ?? 0)} of the ${dollarsShort(b.amount_cents ?? 0)} ${name} allowance`;
}

/** "Jordan's", or "Your" for the owner before any document gave a name. */
export const whose = (name: string) => (name === "Me" ? "Your" : `${name}'s`);

/** "a, b and c". */
export const wordList = (xs: string[]) => (xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

/** What a person's plan is known by in alerts and findings: `benefit:<person>:<plan>:<day it resets>`. */
export const benefitGroupKey = (b: BenefitView) => `benefit:${b.person}:${b.plan.toLowerCase().replace(/[^a-z0-9]+/g, "-")}:${b.period_end}`;

/** Benefits that reset within the notice days with something left to lose, grouped by person, plan and reset day; money before visits. */
export async function benefitsAtRisk(db: SqlDriver, today: string): Promise<BenefitView[][]> {
  const groups = new Map<string, BenefitView[]>();
  for (const b of await listBenefits(db, today)) {
    if (b.status !== "active" || b.period_end === null || b.days_left === null) continue;
    if (b.days_left < 0 || b.days_left > BENEFIT_DEFAULTS.noticeDays) continue;
    if (b.at_risk_cents <= 0 && b.at_risk_visits <= 0) continue;
    const k = `${b.person}|${b.plan}|${b.period_end}`;
    groups.set(k, [...(groups.get(k) ?? []), b]);
  }
  return [...groups.values()].map((g) => [...g].sort((a, b) => Number(a.kind === "visits") - Number(b.kind === "visits")));
}

/** Up to two charges that may have been a use nobody recorded: "$85 at Corner Optical on Nov 3". */
export function possibleUsesText(items: BenefitView[]): string {
  const uses = [...new Map(items.flatMap((b) => b.possible_uses).map((p) => [p.transaction_id, p])).values()].slice(0, 2);
  return uses.map((h) => `${dollarsShort(-h.amount_cents)} at ${h.description} on ${monthDay(h.date)}`).join(" and ");
}

/**
 * One alert per person and plan whose money or visits reset soon: a notice
 * from about three months out, and a last call in the final three weeks.
 */
export async function benefitAlerts(db: SqlDriver, today: string): Promise<BenefitAlert[]> {
  const out: BenefitAlert[] = [];
  for (const items of await benefitsAtRisk(db, today)) {
    const b0 = items[0]!;
    const final = b0.days_left! <= BENEFIT_DEFAULTS.finalDays;
    const stage = final ? "final" : "notice";
    const hints = possibleUsesText(items);
    const unused = items.map(describeLeft);
    const one = items.length === 1 && (b0.kind === "visits" ? b0.left_visits === 1 : !/^both|^all/.test(unused[0]!));
    const verb = one ? "is" : "are";
    const when = b0.days_left === 0 ? "today" : `on ${monthDay(b0.period_end!)} (${b0.days_left} day${b0.days_left === 1 ? "" : "s"})`;
    const claims = items.find((b) => b.kind === "account" && b.claims_by);
    let message = `${final ? "Last call: " : ""}${whose(b0.person_name)} ${b0.plan}: ${wordList(unused)} ${verb} still unused, and ${b0.kind === "account" ? "it runs out" : "it resets"} ${when}.`;
    if (claims?.claims_by) message += ` Claims for it can be filed until ${monthDay(claims.claims_by)}.`;
    if (hints) message += ` ${hints} may have used some; tell Claude what was used.`;
    out.push({
      key: `${benefitGroupKey(b0)}:${stage}`,
      message,
      data: {
        person: b0.person,
        plan: b0.plan,
        period_end: b0.period_end,
        stage,
        benefit_ids: items.map((b) => b.id),
        at_risk_cents: items.reduce((n, b) => n + b.at_risk_cents, 0),
        at_risk_visits: items.reduce((n, b) => n + b.at_risk_visits, 0),
      },
    });
  }
  return out;
}

/** Find a benefit by id, for checks before a write. */
export async function benefitById(db: SqlDriver, id: string): Promise<{ id: string; kind: BenefitKind; person: string; plan: string; name: string } | undefined> {
  return first(db, "SELECT id, kind, person, plan, name FROM benefits WHERE id = ?", [id]);
}
