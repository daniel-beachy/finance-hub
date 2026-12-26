import type { SqlDriver } from "../db/driver.ts";
import type { CoreDeps } from "../deps.ts";
import type { ParsedAppStatement } from "./venmo.ts";

/** One line of a payment app's statement, as a transaction shows it. */
export interface AppPaymentPart {
  posted_on: string;
  counterparty: string | null;
  note: string | null;
  amount_cents: number;
}

/** What a payment app says about a bank row: a payment's memo, or the payments a cash-out carried. */
export interface TransactionAppPayment extends AppPaymentPart {
  app: string;
  /** First name of whose account it is, when the statement says. */
  person_name: string | null;
  type: string;
  confidence: "exact" | "likely";
  /** For a transfer to the bank: the payments in and out of the app balance since the last one. */
  parts: AppPaymentPart[];
}

/** A bank can post a few days after the app. */
const BEFORE = 1;
const AFTER = 5;
const DONE = /^(complete|issued)$/i;

const dayNumber = (d: string): number => Math.round(Date.parse(`${d}T00:00:00Z`) / 86_400_000);

/**
 * Save a statement: new lines are added, lines already saved are updated (a
 * pending payment completes). Then each balance line is tied to the transfer
 * to the bank that carried it.
 */
export async function saveAppPayments(
  deps: Pick<CoreDeps, "db" | "newId" | "now">,
  parsed: ParsedAppStatement,
  documentId: string | null,
  /** Whose account it is: a person id, or '' when unknown. */
  person = "",
): Promise<{ payments_added: number; payments_updated: number }> {
  const { db } = deps;
  const now = deps.now().toISOString();
  const rows = await db.all<{ id: string; ref: string; person: string }>("SELECT id, ref, person FROM app_payments WHERE app = ? ORDER BY person", [parsed.app]);
  const known = [...new Set(rows.map((r) => r.person).filter(Boolean))];
  // A statement that doesn't say whose it is belongs to the one person known so far.
  const holder = person || (known.length === 1 ? known[0]! : "");
  // Their own lines, and lines no one has claimed yet (their own win: '' sorts first).
  const existing = new Map(rows.filter((r) => r.person === "" || r.person === holder).map((r) => [r.ref, r.id]));
  let added = 0;
  let updated = 0;
  await db.transaction(async () => {
    for (const p of parsed.payments) {
      const values = [holder, p.happened_at, p.posted_on, p.type, p.status, p.note, p.counterparty, p.amount_cents, p.funding_mask, p.destination_mask];
      const id = existing.get(p.ref);
      if (id) {
        await db.run(
          `UPDATE app_payments SET person = ?, happened_at = ?, posted_on = ?, type = ?, status = ?, note = ?, counterparty = ?, amount_cents = ?, funding_mask = ?, destination_mask = ?,
             document_id = COALESCE(?, document_id), updated_at = ? WHERE id = ?`,
          [...values, documentId, now, id],
        );
        updated++;
      } else {
        const newId = deps.newId();
        await db.run(
          `INSERT INTO app_payments (id, app, ref, person, happened_at, posted_on, type, status, note, counterparty, amount_cents, funding_mask, destination_mask, document_id, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [newId, parsed.app, p.ref, ...values, documentId, now],
        );
        existing.set(p.ref, newId);
        added++;
      }
    }
    await linkCashouts(db, parsed.app);
  });
  return { payments_added: added, payments_updated: updated };
}

/** Each payment in or out of a person's app balance belongs to their next transfer to a bank. */
async function linkCashouts(db: SqlDriver, app: string): Promise<void> {
  const rows = await db.all<{ id: string; person: string; status: string; funding_mask: string | null; destination_mask: string | null; cashout_id: string | null }>(
    "SELECT id, person, status, funding_mask, destination_mask, cashout_id FROM app_payments WHERE app = ? ORDER BY happened_at, ref",
    [app],
  );
  const waiting = new Map<string, string[]>();
  const next = new Map<string, string | null>();
  for (const r of rows) {
    if (!DONE.test(r.status)) continue;
    if (r.destination_mask) {
      for (const id of waiting.get(r.person) ?? []) next.set(id, r.id);
      waiting.delete(r.person);
    } else if (!r.funding_mask) waiting.set(r.person, [...(waiting.get(r.person) ?? []), r.id]);
  }
  for (const r of rows) {
    const want = next.get(r.id) ?? null;
    if (want !== r.cashout_id) await db.run("UPDATE app_payments SET cashout_id = ? WHERE id = ?", [want, r.id]);
  }
}

interface BankLine {
  id: string;
  posted_on: string;
  /** What the bank shows: negative when the bank paid, positive for a transfer in. */
  bank_cents: number;
  mask: string;
}

interface LedgerRow {
  id: string;
  date: string;
  amount_cents: number;
  mask: string | null;
}

/**
 * Which statement line explains which bank row: same account, same amount to
 * the cent, posted within a few days, closest first. When another line or
 * row fits just as well the match is only likely.
 */
export function matchAppPayments(lines: BankLine[], rows: LedgerRow[]): { transaction_id: string; payment_id: string; confidence: "exact" | "likely" }[] {
  const options: { line: BankLine; row: LedgerRow; gap: number }[] = [];
  const byKey = new Map<string, LedgerRow[]>();
  for (const r of rows) if (r.mask) byKey.set(`${r.mask}|${r.amount_cents}`, [...(byKey.get(`${r.mask}|${r.amount_cents}`) ?? []), r]);
  for (const line of lines) {
    const day = dayNumber(line.posted_on);
    for (const row of byKey.get(`${line.mask}|${line.bank_cents}`) ?? []) {
      const gap = dayNumber(row.date) - day;
      if (gap >= -BEFORE && gap <= AFTER) options.push({ line, row, gap: Math.abs(gap) });
    }
  }
  options.sort((a, b) => a.gap - b.gap || a.line.posted_on.localeCompare(b.line.posted_on) || a.line.id.localeCompare(b.line.id) || a.row.id.localeCompare(b.row.id));
  const usedLines = new Set<string>();
  const usedRows = new Set<string>();
  const out: { transaction_id: string; payment_id: string; confidence: "exact" | "likely" }[] = [];
  // Rivals are judged among equally close pairs, before any of them is taken;
  // a pair a closer match already used up is no rival.
  for (let i = 0; i < options.length; ) {
    const gap = options[i]!.gap;
    const group: typeof options = [];
    for (; i < options.length && options[i]!.gap === gap; i++) if (!usedLines.has(options[i]!.line.id) && !usedRows.has(options[i]!.row.id)) group.push(options[i]!);
    for (const o of group) {
      if (usedLines.has(o.line.id) || usedRows.has(o.row.id)) continue;
      const rival = group.some((x) => x !== o && (x.row === o.row || x.line === o.line));
      usedLines.add(o.line.id);
      usedRows.add(o.row.id);
      out.push({ transaction_id: o.row.id, payment_id: o.line.id, confidence: rival ? "likely" : "exact" });
    }
  }
  return out;
}

/** Work out again which statement line explains which bank row. Writes only when something differs. Returns how many rows are explained. */
export async function refreshAppPaymentMatches(db: SqlDriver): Promise<number> {
  const lines = await db.all<BankLine & { amount_cents: number; funding_mask: string | null; destination_mask: string | null; status: string }>(
    "SELECT id, posted_on, amount_cents, funding_mask, destination_mask, status FROM app_payments WHERE funding_mask IS NOT NULL OR destination_mask IS NOT NULL ORDER BY id",
  );
  let matches: ReturnType<typeof matchAppPayments> = [];
  if (lines.length) {
    const bank: BankLine[] = lines
      .filter((l) => DONE.test(l.status))
      .map((l) => (l.destination_mask ? { id: l.id, posted_on: l.posted_on, bank_cents: Math.abs(l.amount_cents), mask: l.destination_mask } : { id: l.id, posted_on: l.posted_on, bank_cents: -Math.abs(l.amount_cents), mask: l.funding_mask! }));
    const masks = [...new Set(bank.map((b) => b.mask))];
    const rows = await db.all<LedgerRow>(
      `SELECT t.id, COALESCE(t.authorized_date, t.posted_date) AS date, t.amount_cents, a.mask
       FROM transactions t JOIN accounts a ON a.id = t.account_id LEFT JOIN merchants m ON m.id = t.merchant_id
       WHERE t.removed_at IS NULL AND t.parent_id IS NULL AND t.pending = 0 AND a.mask IN (${masks.map(() => "?").join(",")})
         AND (m.normalized_key = 'VENMO' OR m.normalized_key LIKE 'VENMO %' OR UPPER(t.description_raw) LIKE '%VENMO%')
       ORDER BY t.posted_date, t.id`,
      masks,
    );
    matches = matchAppPayments(bank, rows);
  }
  matches.sort((a, b) => (a.transaction_id < b.transaction_id ? -1 : 1));
  const before = await db.all<(typeof matches)[number]>("SELECT transaction_id, payment_id, confidence FROM app_payment_matches ORDER BY transaction_id");
  const key = (m: (typeof matches)[number]) => `${m.transaction_id}\t${m.payment_id}\t${m.confidence}`;
  if (matches.length === before.length && matches.every((m, i) => key(m) === key(before[i]!))) return matches.length;
  await db.transaction(async () => {
    await db.run("DELETE FROM app_payment_matches");
    for (const m of matches) await db.run("INSERT INTO app_payment_matches (transaction_id, payment_id, confidence) VALUES (?, ?, ?)", [m.transaction_id, m.payment_id, m.confidence]);
  });
  return matches.length;
}

/** The statement line behind each of these transactions. A split row's parts share their original's line. */
export async function appPaymentsFor(db: SqlDriver, transactionIds: string[]): Promise<Map<string, TransactionAppPayment>> {
  const out = new Map<string, TransactionAppPayment>();
  for (let at = 0; at < transactionIds.length; at += 400) {
    const ids = transactionIds.slice(at, at + 400);
    const rows = await db.all<Omit<TransactionAppPayment, "parts"> & { transaction_id: string; payment_id: string; is_cashout: number }>(
      `SELECT t.id AS transaction_id, p.id AS payment_id, p.app, COALESCE(pe.name, o.name) AS person_name, p.type, p.posted_on, p.counterparty, p.note, p.amount_cents, m.confidence,
         p.destination_mask IS NOT NULL AS is_cashout
       FROM transactions t JOIN app_payment_matches m ON m.transaction_id = COALESCE(t.parent_id, t.id) JOIN app_payments p ON p.id = m.payment_id
         LEFT JOIN people pe ON pe.id = p.person LEFT JOIN owners o ON o.id = p.person
       WHERE t.id IN (${ids.map(() => "?").join(",")})`,
      ids,
    );
    if (!rows.length) continue;
    const cashouts = rows.filter((r) => r.is_cashout).map((r) => r.payment_id);
    const parts = new Map<string, AppPaymentPart[]>();
    if (cashouts.length) {
      const carried = await db.all<AppPaymentPart & { cashout_id: string }>(
        `SELECT cashout_id, posted_on, counterparty, note, amount_cents FROM app_payments WHERE cashout_id IN (${cashouts.map(() => "?").join(",")}) ORDER BY happened_at, ref`,
        cashouts,
      );
      for (const { cashout_id, ...p } of carried) parts.set(cashout_id, [...(parts.get(cashout_id) ?? []), p]);
    }
    for (const { transaction_id, payment_id, is_cashout, ...r } of rows) out.set(transaction_id, { ...r, person_name: r.person_name?.split(" ")[0] ?? null, parts: is_cashout ? (parts.get(payment_id) ?? []) : [] });
  }
  return out;
}
