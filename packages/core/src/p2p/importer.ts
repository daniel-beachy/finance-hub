import { settleQuietly } from "../categorize/settle.ts";
import { first } from "../db/driver.ts";
import type { CoreDeps } from "../deps.ts";
import { type DocumentFile, type DocumentOutcome, type ImportDocumentOptions, resolvePerson } from "../documents/importer.ts";
import { InvalidInput } from "../errors.ts";
import { sha256Hex } from "../util/hash.ts";
import { shortDay } from "../util/money.ts";
import { saveAppPayments } from "./store.ts";
import { AppStatementError, parseVenmoStatement } from "./venmo.ts";

/**
 * Import a Venmo statement: the original goes to the private documents store,
 * each line to the database, and settle matches them to bank rows. Statements
 * can overlap; a line already saved is updated, not added twice.
 */
export async function importVenmoStatement(deps: CoreDeps, file: DocumentFile, options: Pick<ImportDocumentOptions, "dryRun"> = {}): Promise<DocumentOutcome> {
  const store = deps.documents;
  if (!store) throw new InvalidInput("Documents can't be imported here.");
  const { db } = deps;
  const sha = await sha256Hex(file.bytes);
  const seen = await first<{ id: string; title: string }>(db, "SELECT id, title FROM documents WHERE sha256 = ?", [sha]);
  if (seen) return { file: file.name, status: "duplicate", document_id: seen.id, title: seen.title };

  let parsed: ReturnType<typeof parseVenmoStatement>;
  try {
    parsed = parseVenmoStatement(new TextDecoder().decode(file.bytes));
  } catch (err) {
    if (err instanceof AppStatementError) return { file: file.name, status: "error", message: err.message };
    throw err;
  }
  if (!parsed.payments.length) return { file: file.name, status: "error", message: "No payments in this statement." };
  const dates = parsed.payments.map((p) => p.posted_on).sort();
  const last = dates.at(-1)!;
  const whose = parsed.owner ? `${parsed.owner.split(" ")[0]}'s ` : "";
  const title = `${whose}${parsed.app} payments, ${shortDay(dates[0]!, "0000")} to ${shortDay(last, "0000")}`;
  const year = Number(last.slice(0, 4));
  if (options.dryRun) {
    return { file: file.name, status: "would_import", kind: "payment_history", title, year, person_name: parsed.owner, recognized: true, parser: "venmo-statement" };
  }

  const stored = await store.save(`payments/${year}/${title} ${sha.slice(0, 6)}.csv`, file.bytes);
  const person = parsed.owner ? await resolvePerson(deps, parsed.owner) : null;
  const id = deps.newId();
  const saved = await db.transaction(async () => {
    await db.run(
      `INSERT INTO documents (id, sha256, kind, parser, person, issuer, doc_date, year, title, original_name, source, stored_path,
         pages, bytes, text, data, status, message, imported_at)
       VALUES (?, ?, 'payment_history', 'venmo-statement', ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, 'parsed', NULL, ?)`,
      [
        id, sha, person, parsed.app, last, year, title, file.name, file.source ?? null, stored, file.bytes.byteLength,
        JSON.stringify({ payments: parsed.payments.length, first_payment: dates[0], last_payment: last }), deps.now().toISOString(),
      ],
    );
    return saveAppPayments(deps, parsed, id, person ?? "");
  });
  await settleQuietly(deps);
  const matched = await first<{ n: number }>(db, "SELECT COUNT(*) AS n FROM app_payment_matches m JOIN app_payments p ON p.id = m.payment_id WHERE p.app = ?", [parsed.app]);
  return {
    file: file.name,
    status: "imported",
    document_id: id,
    kind: "payment_history",
    title,
    paychecks_added: 0,
    paychecks_in_file: 0,
    payments: { ...saved, bank_rows_matched: matched?.n ?? 0 },
    stored_path: stored,
  };
}
