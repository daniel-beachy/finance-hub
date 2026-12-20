import type { DocumentFile, DocumentOutcome, ImportDocumentOptions } from "../documents/importer.ts";
import { settleQuietly } from "../categorize/settle.ts";
import { first } from "../db/driver.ts";
import type { CoreDeps } from "../deps.ts";
import { InvalidInput } from "../errors.ts";
import { sha256Hex } from "../util/hash.ts";
import { type AmazonFile, OrderExportError, parseAmazonExport } from "./amazon.ts";
import { saveOrders } from "./store.ts";

/**
 * Import a store's order export: the original goes to the private documents
 * store, the orders to the database, and settle matches them to charges.
 * `files` is the text of the CSVs inside, which the host reads out of the zip.
 */
export async function importOrderExport(
  deps: CoreDeps,
  file: DocumentFile,
  files: Partial<Record<AmazonFile, string>>,
  options: Pick<ImportDocumentOptions, "dryRun"> = {},
): Promise<DocumentOutcome> {
  const store = deps.documents;
  if (!store) throw new InvalidInput("Documents can't be imported here.");
  const { db } = deps;
  const sha = await sha256Hex(file.bytes);
  const seen = await first<{ id: string; title: string }>(db, "SELECT id, title FROM documents WHERE sha256 = ?", [sha]);
  if (seen) return { file: file.name, status: "duplicate", document_id: seen.id, title: seen.title };

  let parsed: ReturnType<typeof parseAmazonExport>;
  try {
    parsed = parseAmazonExport(files);
  } catch (err) {
    if (err instanceof OrderExportError) return { file: file.name, status: "error", message: err.message };
    throw err;
  }
  if (!parsed.orders.length) return { file: file.name, status: "error", message: "No orders in this export." };
  const dates = parsed.orders.map((o) => o.ordered_on).sort();
  const last = dates.at(-1)!;
  const title = `${parsed.store} orders to ${last}`;
  const year = Number(last.slice(0, 4));
  if (options.dryRun) {
    return { file: file.name, status: "would_import", kind: "order_history", title, year, person_name: null, recognized: true, parser: "amazon-orders" };
  }

  const ext = file.name.match(/\.[A-Za-z0-9]{1,5}$/)?.[0]?.toLowerCase() ?? ".zip";
  const stored = await store.save(`orders/${year}/${title} ${sha.slice(0, 6)}${ext}`, file.bytes);
  const id = deps.newId();
  const saved = await db.transaction(async () => {
    await db.run(
      `INSERT INTO documents (id, sha256, kind, parser, person, issuer, doc_date, year, title, original_name, source, stored_path,
         pages, bytes, text, data, status, message, imported_at)
       VALUES (?, ?, 'order_history', 'amazon-orders', NULL, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, 'parsed', NULL, ?)`,
      [
        id, sha, parsed.store, last, year, title, file.name, file.source ?? null, stored, file.bytes.byteLength,
        JSON.stringify({ orders: parsed.orders.length, first_order: dates[0], last_order: last }), deps.now().toISOString(),
      ],
    );
    return saveOrders(deps, parsed, id);
  });
  await settleQuietly(deps);
  const matched = await first<{ n: number }>(db, "SELECT COUNT(*) AS n FROM order_matches om JOIN orders o ON o.id = om.order_id WHERE o.store = ?", [parsed.store]);
  return {
    file: file.name,
    status: "imported",
    document_id: id,
    kind: "order_history",
    title,
    paychecks_added: 0,
    paychecks_in_file: 0,
    orders: { ...saved, charges_matched: matched?.n ?? 0 },
    stored_path: stored,
  };
}
