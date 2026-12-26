import { localDate } from "../deps.ts";
import { columnIndex, parseCents, parseCsv } from "../import/csv.ts";

/**
 * Venmo's account statement CSV (Statements, then Download CSV; any range).
 *
 * Built from a real statement; the fixture copies its layout with made-up rows.
 * - A title line ("Account Statement - (@handle)"), "Account Activity", then
 *   the header, which starts with an empty column. A balance row with no ID
 *   follows, and summary lines with no ID come after the activity. Lines
 *   without an ID are skipped.
 * - `Amount (total)` is from the statement owner's side: "- $1,600.00" is
 *   money out, "+ $50.00" money in. A "Charge" is someone requesting money,
 *   so the owner sits in `To` and still pays.
 * - `Funding Source` names the bank or card that paid ("CAPITAL ONE N.A.
 *   Personal Checking *1234", "Mastercard *5678") or "Venmo balance".
 *   `Destination` names the bank a transfer went to, or "Venmo balance".
 * - `Datetime` has no zone and is read as UTC.
 *
 * The owner isn't labeled, but each line's type and sign tell: a payment out
 * is From them, a charge they paid is To them. It says whose Venmo this is, so two people's statements stay apart.
 * Handles, addresses and terminal locations are never kept.
 */

export interface ParsedAppPayment {
  ref: string;
  happened_at: string;
  posted_on: string;
  type: string;
  status: string;
  note: string | null;
  counterparty: string | null;
  amount_cents: number;
  funding_mask: string | null;
  destination_mask: string | null;
}

export interface ParsedAppStatement {
  app: "Venmo";
  merchant_key: "VENMO";
  /** The account holder's name, or null when the statement has no payments between people. */
  owner: string | null;
  payments: ParsedAppPayment[];
}

export class AppStatementError extends Error {}

const COLUMNS = ["ID", "Datetime", "Type", "Status", "Note", "From", "To", "Amount (total)"];

/** The header row's position, or -1 when this isn't a Venmo statement. */
function headerAt(rows: string[][]): number {
  return rows.slice(0, 10).findIndex((r) => COLUMNS.every((c) => columnIndex(r, c) >= 0));
}

/** Is this CSV a Venmo statement, going by its first lines? */
export function isVenmoStatement(text: string): boolean {
  const start = text.slice(0, 4000);
  return /^\uFEFF?"?Account Statement/i.test(start) && headerAt(parseCsv(start.split(/\r?\n/).slice(0, 6).join("\n"))) >= 0;
}

/** A Venmo statement's usual file name. Content still decides. */
export const looksLikeVenmoStatementName = (name: string): boolean => /^venmo.*statement.*\.csv$|^venmostatement.*\.csv$/i.test(name);

/** "BANK N.A. Personal Checking *1234" → "1234"; "Venmo balance" → null. */
function maskOf(cell: string): string | null {
  return cell.match(/\*\s?(\d{4})\s*$/)?.[1] ?? null;
}

/** "- $1,600.00" → -160000. */
function cents(cell: string): number | null {
  const s = cell.replace(/\s+/g, "");
  const n = parseCents(s.replace(/^[+-]/, ""));
  if (n === null) return null;
  return s.startsWith("-") ? -n : n;
}

function day(stamp: string): string | null {
  const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(stamp) ? stamp : `${stamp}Z`);
  return Number.isNaN(t) ? null : localDate(new Date(t));
}

const tidy = (s: string): string | null => {
  const t = s.replace(/\s+/g, " ").trim().slice(0, 300);
  return t || null;
};

export function parseVenmoStatement(text: string): ParsedAppStatement {
  const rows = parseCsv(text.replace(/^\uFEFF/, ""));
  const at = headerAt(rows);
  if (at < 0) throw new AppStatementError("This doesn't look like a Venmo statement: no ID, Datetime, Type, Note, From, To and Amount columns.");
  const header = rows[at]!;
  const col = (row: string[], name: string) => (row[columnIndex(header, name)] ?? "").trim();
  // Most IDs are digits; some are letters and digits.
  const lines = rows.slice(at + 1).filter((r) => /^[0-9A-Za-z]{6,}$/.test(col(r, "ID")));

  // A payment goes From payer To payee; a charge goes From payee To payer. The sign says which one the owner is.
  const counts = new Map<string, number>();
  for (const r of lines) {
    const type = col(r, "Type").toLowerCase();
    const amount = cents(col(r, "Amount (total)"));
    if ((type !== "payment" && type !== "charge") || !amount) continue;
    const name = col(r, (type === "payment") === amount < 0 ? "From" : "To");
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const owner = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

  const payments: ParsedAppPayment[] = [];
  for (const r of lines) {
    const ref = col(r, "ID");
    const stamp = col(r, "Datetime");
    const posted = day(stamp);
    const amount = cents(col(r, "Amount (total)"));
    if (!posted || amount === null) throw new AppStatementError(`Venmo statement line ${ref} has a date or amount that can't be read.`);
    const from = col(r, "From");
    const to = col(r, "To");
    const other = owner ? [from, to].find((n) => n && n !== owner) : null;
    payments.push({
      ref,
      happened_at: stamp,
      posted_on: posted,
      type: tidy(col(r, "Type")) ?? "Unknown",
      status: tidy(col(r, "Status")) ?? "",
      note: tidy(col(r, "Note")),
      counterparty: tidy(other ?? (amount < 0 ? to : from)),
      amount_cents: amount,
      funding_mask: maskOf(col(r, "Funding Source")),
      destination_mask: maskOf(col(r, "Destination")),
    });
  }
  return { app: "Venmo", merchant_key: "VENMO", owner, payments };
}
