import { refreshAlerts } from "../alerts.ts";
import { deriveBenefits } from "../benefits.ts";
import { first, type SqlValue } from "../db/driver.ts";
import { DEFAULT_OWNER_ID, getSetting, setSetting } from "../db/seed.ts";
import type { CoreDeps } from "../deps.ts";
import { InvalidInput } from "../errors.ts";
import { sha256Hex } from "../util/hash.ts";
import { benefitsParser } from "./benefits.ts";
import { classifyDocument } from "./classify.ts";
import { paystubParser } from "./paystub.ts";
import { ssStatementParser } from "./ssa.ts";
import { retirementStatementParser } from "./retirementStatement.ts";
import { stockAwardsParser } from "./stockAwards.ts";
import { taxFormParser, yearEndStatementParser } from "./taxForms.ts";
import { saveTaxForm } from "../taxForms.ts";
import { latestPlanStatements, saveRetirementStatement, splitOf } from "../retirementPlan.ts";
import { setTaxSplit } from "../mutations.ts";
import { parseTaxSplit } from "../wealth.ts";
import { saveStockAwards } from "../equity.ts";
import { isXlsx } from "../util/xlsx.ts";
import { type DocumentKind, DocumentParseError, type DocumentParser, type ParsedDocument, type ParsedPaycheck, type ParsedSsStatement } from "./types.ts";

/** In detection order. Anything no parser reads may still be recognized by `classifyDocument`. */
export const DOCUMENT_PARSERS: DocumentParser[] = [stockAwardsParser, retirementStatementParser, taxFormParser, yearEndStatementParser, paystubParser, ssStatementParser, benefitsParser];

export interface DocumentFile {
  name: string;
  bytes: Uint8Array;
  /** Where it was found: `inbox`, `downloads`, a folder path, `upload`. */
  source?: string;
}

/** A kept document that a new file seems to be another copy of: same kind, title and date, different bytes (a statement downloaded twice). */
export interface SimilarDocument {
  document_id: string;
  title: string;
}

export type DocumentOutcome =
  | {
      file: string;
      status: "imported";
      document_id: string;
      kind: DocumentKind;
      title: string;
      paychecks_added: number;
      paychecks_in_file: number;
      /** Awards and vests that were new, for a stock award export. */
      stock_awards?: { awards_added: number; vests_added: number };
      /** For a retirement plan statement: the account it was matched to, and whether it set that account's Roth and pre-tax split. */
      plan_statement?: { account_id: string | null; split_set: boolean };
      /** For a tax form: the account it was matched to. */
      tax_form?: { account_id: string | null };
      /** For a store's order export: what was saved, and how many charges now say what was bought. */
      orders?: { orders_added: number; orders_updated: number; items: number; refunds: number; charges_matched: number };
      /** For a payment app's statement: what was saved, and how many bank rows now say what they were for. */
      payments?: { payments_added: number; payments_updated: number; bank_rows_matched: number };
      stored_path: string;
      similar_to?: SimilarDocument;
    }
  | { file: string; status: "duplicate"; document_id: string; title: string }
  | { file: string; status: "skipped"; message: string; text_preview?: string }
  | { file: string; status: "error"; message: string; document_id?: string }
  | {
      /** A preview: what importing would do, with nothing written. */
      file: string;
      status: "would_import";
      kind: DocumentKind;
      title: string;
      year: number | null;
      person_name: string | null;
      /** True when a parser or the classifier knew the document; false means it would be kept only because it was named or given a kind. */
      recognized: boolean;
      parser: string;
      similar_to?: SimilarDocument;
      /** The start of the text, for an unrecognized file, so an agent can judge it. */
      text_preview?: string;
    };

export interface ImportDocumentOptions {
  /** Leave a file nothing recognizes alone (the Downloads scan). */
  onlyFinancial?: boolean;
  /** Report what would happen without keeping anything. */
  dryRun?: boolean;
  /**
   * Someone (often Claude) has looked at the file and says what it is. Used
   * when no parser read it, and it keeps the file even under `onlyFinancial`.
   */
  kind?: DocumentKind;
  title?: string;
}

const FOLDERS: Record<DocumentKind, string> = {
  paystub: "paystubs",
  pay_summary: "paystubs",
  ss_statement: "social-security",
  w2: "tax-forms",
  "1099": "tax-forms",
  "1098": "tax-forms",
  "5498": "tax-forms",
  "1095": "tax-forms",
  "3922": "tax-forms",
  tax_form: "tax-forms",
  tax_return: "tax-returns",
  brokerage_statement: "statements",
  bank_statement: "statements",
  benefits: "benefits",
  employment: "employment",
  housing: "housing",
  insurance: "insurance",
  loan: "loans",
  receipt: "receipts",
  stock_awards: "equity",
  order_history: "orders",
  payment_history: "payments",
  other: "other",
};

function safePart(s: string): string {
  return s.replace(/[/\\:*?"<>|]+/g, "-").replace(/\s+/g, " ").trim().slice(0, 120) || "document";
}

/** A broker's tax summary export: a CSV the documents store keeps, rather than a transaction file. */
export function isTaxSummaryCsv(name: string): boolean {
  return /\.csv$/i.test(name) && /tax[_ -]?summary/i.test(name);
}

export function isPdf(bytes: Uint8Array): boolean {
  return bytes.length > 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46;
}

/** "ALEX Q. SAMPLE" and "Alex Sample" are the same person. */
export function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z\s'-]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1)
    .join(" ");
}

const PEOPLE_MAP = "document_people";

/**
 * Which household member (an `owners` row) a document is about. A name seen
 * before maps the same way. A new name goes to the owner whose first name it
 * shares, else to the primary owner if no other name has claimed them.
 */
export async function resolvePerson(deps: Pick<CoreDeps, "db" | "now">, name: string | null): Promise<string> {
  const { db } = deps;
  if (!name) return DEFAULT_OWNER_ID;
  const key = normalizeName(name);
  const map = await getSetting<Record<string, string>>(db, PEOPLE_MAP, {});
  // The same first and last name is the same person: "Alex Sample" and "Alex Quinn Sample".
  const words = key.split(" ");
  let id = map[key] ?? Object.entries(map).find(([k]) => {
    const w = k.split(" ");
    return words.length > 1 && w.length > 1 && w[0] === words[0] && w.at(-1) === words.at(-1);
  })?.[1];
  if (id && !map[key]) {
    map[key] = id;
    await setSetting(db, PEOPLE_MAP, map);
  }
  if (!id) {
    const owners = await db.all<{ id: string; name: string }>("SELECT id, name FROM owners ORDER BY id = ? DESC, id", [DEFAULT_OWNER_ID]);
    const firstName = key.split(" ")[0];
    id =
      owners.find((o) => normalizeName(o.name).split(" ")[0] === firstName)?.id ??
      (Object.values(map).includes(DEFAULT_OWNER_ID) ? null : DEFAULT_OWNER_ID) ??
      // Someone new who isn't an owner yet: keep them apart rather than mixing them in.
      `person:${key.replace(/\s+/g, "-")}`;
    map[key] = id;
    await setSetting(db, PEOPLE_MAP, map);
  }
  const pretty = name
    .toLowerCase()
    .replace(/\b([a-z])/g, (c) => c.toUpperCase())
    .replace(/\s+/g, " ")
    .trim();
  const existing = await first<{ name: string }>(db, "SELECT name FROM people WHERE id = ?", [id]);
  if (!existing) await db.run("INSERT INTO people (id, name, updated_at) VALUES (?, ?, ?)", [id, pretty, deps.now().toISOString()]);
  return id;
}

async function readDocument(pages: string[], filename: string): Promise<{ parsed: ParsedDocument | null; error: string | null }> {
  const text = pages.join("\n\f");
  const parser = DOCUMENT_PARSERS.find((p) => p.detect(text, filename));
  if (parser) {
    try {
      return { parsed: parser.parse(pages, filename), error: null };
    } catch (err) {
      const message = err instanceof DocumentParseError ? err.message : `Could not read it: ${(err as Error).message}`;
      return { parsed: { ...(classifyDocument(text, filename) ?? fallback(filename)), parser: parser.id }, error: message };
    }
  }
  return { parsed: classifyDocument(text, filename), error: null };
}

function fallback(filename: string): ParsedDocument {
  const y = filename.match(/(20\d\d)/);
  return { parser: "none", kind: "other", title: filename.replace(/\.[^.]+$/, ""), issuer: null, person_name: null, doc_date: null, year: y ? Number(y[1]) : null };
}

/**
 * Keep a document and read what's in it. Repeats (same SHA-256) are skipped.
 * With `onlyFinancial`, a file nothing recognizes is left alone: that's how
 * the Downloads scan avoids filing every PDF on the Mac.
 */
export async function importDocument(deps: CoreDeps, file: DocumentFile, options: ImportDocumentOptions = {}): Promise<DocumentOutcome> {
  const store = deps.documents;
  if (!store) throw new InvalidInput("Documents can't be imported here.");
  const { db } = deps;
  const sha = await sha256Hex(file.bytes);
  const seen = await first<{ id: string; title: string }>(db, "SELECT id, title FROM documents WHERE sha256 = ?", [sha]);
  if (seen) return { file: file.name, status: "duplicate", document_id: seen.id, title: seen.title };

  let pages: string[];
  try {
    pages = await store.pages(file.bytes, file.name);
  } catch (err) {
    if (options.onlyFinancial) return { file: file.name, status: "skipped", message: `Couldn't read text: ${(err as Error).message}` };
    pages = [];
  }
  const read = pages.some((p) => p.trim()) ? await readDocument(pages, file.name) : { parsed: null, error: null };
  const preview = () => pages.join("\n").replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim().slice(0, 600) || undefined;
  if (!read.parsed && options.onlyFinancial && !options.kind) {
    return { file: file.name, status: "skipped", message: "Not a financial document.", ...(options.dryRun ? { text_preview: preview() } : {}) };
  }
  let parsed = read.parsed ?? fallback(file.name);
  // A parser's reading wins; otherwise what the person or Claude said it is.
  const byParser = read.parsed !== null && parsed.parser !== "classify" && parsed.parser !== "none";
  if (!byParser && (options.kind || options.title)) parsed = { ...parsed, kind: options.kind ?? parsed.kind, title: options.title?.trim() || parsed.title };
  const noText = !pages.some((p) => p.trim());
  const similar =
    parsed.kind === "other"
      ? undefined
      : await first<SimilarDocument>(
          db,
          `SELECT id AS document_id, title FROM documents
           WHERE kind = ? AND title = ? AND COALESCE(doc_date, '') = COALESCE(?, '') AND COALESCE(year, 0) = COALESCE(?, 0) ORDER BY imported_at LIMIT 1`,
          [parsed.kind, parsed.title, parsed.doc_date, parsed.year],
        );

  if (options.dryRun) {
    return {
      file: file.name,
      status: "would_import",
      kind: parsed.kind,
      title: parsed.title,
      year: parsed.year,
      person_name: parsed.person_name,
      recognized: read.parsed !== null,
      parser: parsed.parser,
      ...(similar ? { similar_to: similar } : {}),
      ...(read.parsed ? {} : { text_preview: noText ? "(no text: a scan or photo; open the file to judge it)" : preview() }),
    };
  }

  const person = parsed.person_name || parsed.kind === "paystub" || parsed.kind === "ss_statement" || parsed.kind === "stock_awards" || parsed.retirement_statement ? await resolvePerson(deps, parsed.person_name) : null;
  const ext = file.name.match(/\.[A-Za-z0-9]{1,5}$/)?.[0]?.toLowerCase() ?? (isPdf(file.bytes) ? ".pdf" : isXlsx(file.bytes, "x.xlsx") ? ".xlsx" : "");
  const label = parsed.doc_date ? `${parsed.doc_date} ${parsed.title.replace(` ${parsed.doc_date}`, "")}` : parsed.title;
  const rel = `${FOLDERS[parsed.kind]}/${parsed.year ?? "undated"}/${safePart(label)} ${sha.slice(0, 6)}${ext}`;
  const stored = await store.save(rel, file.bytes);
  const now = deps.now().toISOString();
  const id = deps.newId();
  const status = read.error ? "error" : read.parsed && parsed.parser !== "classify" && parsed.parser !== "none" ? "parsed" : "stored";
  const data = parsed.ss_statement
    ? { ss_statement: parsed.ss_statement }
    : parsed.paychecks
      ? { paychecks: parsed.paychecks.length }
      : parsed.stock_awards
        ? { awards: parsed.stock_awards.awards.length, vests: parsed.stock_awards.vests.length, as_of: parsed.stock_awards.as_of }
        : parsed.retirement_statement
          ? { period_start: parsed.retirement_statement.period_start, period_end: parsed.retirement_statement.period_end, ending_cents: parsed.retirement_statement.summary.ending ?? null }
          : parsed.tax_form
            ? { form: parsed.tax_form.form, tax_year: parsed.tax_form.tax_year, boxes: parsed.tax_form.boxes, codes: parsed.tax_form.codes }
            : (parsed.data ?? null);

  let added = 0;
  let equity: { awards_added: number; vests_added: number } | null = null;
  let planStatement: { account_id: string | null; split_set: boolean } | null = null;
  let taxForm: { account_id: string | null } | null = null;
  await db.transaction(async () => {
    await db.run(
      `INSERT INTO documents (id, sha256, kind, parser, person, issuer, doc_date, year, title, original_name, source, stored_path,
         pages, bytes, text, data, status, message, imported_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id, sha, parsed.kind, parsed.parser, person, parsed.issuer, parsed.doc_date, parsed.year, parsed.title, file.name,
        file.source ?? null, stored, pages.length || null, file.bytes.byteLength, noText ? null : pages.join("\n\f"),
        data ? JSON.stringify(data) : null, status, read.error ?? (noText ? "No text in the file (a scan?)." : null), now,
      ],
    );
    if (parsed.paychecks && !read.error) added = await savePaychecks(deps, id, person ?? DEFAULT_OWNER_ID, parsed.paychecks);
    if (parsed.ss_statement && !read.error) await saveSsStatement(deps, id, person ?? DEFAULT_OWNER_ID, parsed.ss_statement);
    if (parsed.stock_awards && !read.error) equity = await saveStockAwards(deps, id, person ?? DEFAULT_OWNER_ID, parsed.stock_awards);
    if (parsed.tax_form && !read.error) taxForm = await saveTaxForm(deps, id, person, parsed.tax_form);
    if (parsed.retirement_statement && !read.error) planStatement = { ...(await saveRetirementStatement(deps, id, person ?? DEFAULT_OWNER_ID, parsed.retirement_statement)), split_set: false };
  });
  // Assigned inside the transaction's callback, which TypeScript can't follow.
  const plan = planStatement as { account_id: string | null; split_set: boolean } | null;
  if (plan?.account_id) plan.split_set = await splitFromStatement(deps, plan.account_id);
  // New vests and awards change the routine reminders and the stock export task.
  if (equity) await refreshAlerts(deps);
  if (added) await linkPaycheckDeposits(deps);
  // A plan document changes what benefits there are, and so the alerts about them.
  if (status === "parsed" && parsed.parser === "benefits") {
    await deriveBenefits(deps);
    await refreshAlerts(deps);
  }
  if (read.error) return { file: file.name, status: "error", message: read.error, document_id: id };
  return {
    file: file.name,
    status: "imported",
    document_id: id,
    kind: parsed.kind,
    title: parsed.title,
    paychecks_added: added,
    paychecks_in_file: parsed.paychecks?.length ?? 0,
    ...(equity ? { stock_awards: equity } : {}),
    ...(plan ? { plan_statement: plan } : {}),
    ...(taxForm ? { tax_form: taxForm as { account_id: string | null } } : {}),
    stored_path: stored,
    ...(similar ? { similar_to: similar } : {}),
  };
}

/**
 * Set a plan account's Roth and pre-tax split from its newest statement, when
 * that statement is newer than the split on file. Undoable like any edit; a
 * split entered by hand after the statement stays.
 */
export async function splitFromStatement(deps: CoreDeps, accountId: string): Promise<boolean> {
  const latest = (await latestPlanStatements(deps.db)).get(accountId);
  if (!latest) return false;
  const rows = await deps.db.all<{ tax_split: string | null }>("SELECT tax_split FROM accounts WHERE id = ?", [accountId]);
  const current = parseTaxSplit(rows[0]?.tax_split);
  if (current && current.as_of >= latest.period_end) return false;
  const split = splitOf(latest);
  if (split.roth_cents + split.traditional_cents <= 0) return false;
  await setTaxSplit(deps, accountId, { ...split, as_of: latest.period_end }, { actor: "user", tool: "plan_statement" });
  return true;
}

async function savePaychecks(deps: CoreDeps, documentId: string, person: string, paychecks: ParsedPaycheck[]): Promise<number> {
  const { db } = deps;
  let added = 0;
  for (const p of paychecks) {
    const id = deps.newId();
    const key = `${normalizeName(p.employer)}|${person}|${p.pay_date}|${p.advice_number ?? p.net_cents}`;
    const res = await db.run(
      `INSERT INTO paychecks (id, document_id, stub_key, person, employer, pay_date, period_start, period_end, advice_number,
         gross_cents, net_cents, federal_taxable_cents, federal_taxable_ytd_cents, deposit_mask, work_state, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(stub_key) DO NOTHING`,
      [id, documentId, key, person, p.employer, p.pay_date, p.period_start, p.period_end, p.advice_number, p.gross_cents, p.net_cents,
        p.federal_taxable_cents, p.federal_taxable_ytd_cents, p.deposit_mask, p.home_state, deps.now().toISOString()],
    );
    if (!res.changes) continue;
    added++;
    let n = 0;
    for (const l of p.lines) {
      await db.run(
        `INSERT INTO paycheck_lines (paycheck_id, n, section, label, kind, current_cents, ytd_cents, hours, rate) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, n++, l.section, l.label, l.kind, l.current_cents, l.ytd_cents, l.hours, l.rate],
      );
    }
  }
  return added;
}

async function saveSsStatement(deps: CoreDeps, documentId: string, person: string, s: ParsedSsStatement): Promise<void> {
  const { db } = deps;
  const now = deps.now().toISOString();
  const existing = await first<{ data: string | null; birth_date: string | null }>(db, "SELECT data, birth_date FROM people WHERE id = ?", [person]);
  const data = existing?.data ? (JSON.parse(existing.data) as Record<string, unknown>) : {};
  const prior = data.ss_statement as { statement_date?: string } | undefined;
  // Keep the newest statement's facts.
  if (!prior?.statement_date || (s.statement_date ?? "") >= prior.statement_date) {
    data.ss_statement = { ...s, earnings: undefined, document_id: documentId };
    await db.run("UPDATE people SET birth_date = COALESCE(?, birth_date), data = ?, updated_at = ? WHERE id = ?", [s.birth_date, JSON.stringify(data), now, person]);
  }
  for (const e of s.earnings) {
    await db.run(
      `INSERT INTO ss_earnings (person, year, ss_cents, medicare_cents, document_id) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(person, year) DO UPDATE SET ss_cents = excluded.ss_cents, medicare_cents = excluded.medicare_cents, document_id = excluded.document_id`,
      [person, e.year, e.ss_cents, e.medicare_cents, documentId],
    );
  }
}

/**
 * Link each paycheck to the deposit its net pay became: same last four on a
 * bank account, the exact amount, within a few days of the pay date.
 */
export async function linkPaycheckDeposits(deps: Pick<CoreDeps, "db">): Promise<number> {
  const { db } = deps;
  const open = await db.all<{ id: string; pay_date: string; net_cents: number; deposit_mask: string | null }>(
    "SELECT id, pay_date, net_cents, deposit_mask FROM paychecks WHERE transaction_id IS NULL AND net_cents > 0",
  );
  let linked = 0;
  for (const p of open) {
    const tx = await first<{ id: string }>(
      db,
      `SELECT t.id FROM transactions t JOIN accounts a ON a.id = t.account_id
       WHERE t.removed_at IS NULL AND a.type = 'depository' AND t.amount_cents = ?
         AND t.posted_date BETWEEN date(?, '-3 days') AND date(?, '+5 days')
         AND (? IS NULL OR a.mask = ?)
         AND t.id NOT IN (SELECT transaction_id FROM paychecks WHERE transaction_id IS NOT NULL)
       ORDER BY abs(julianday(t.posted_date) - julianday(?)) LIMIT 1`,
      [p.net_cents, p.pay_date, p.pay_date, p.deposit_mask, p.deposit_mask, p.pay_date],
    );
    if (!tx) continue;
    await db.run("UPDATE paychecks SET transaction_id = ? WHERE id = ?", [tx.id, p.id]);
    linked++;
  }
  return linked;
}

export interface DocumentView {
  id: string;
  kind: DocumentKind;
  title: string;
  person: string | null;
  person_name: string | null;
  issuer: string | null;
  doc_date: string | null;
  year: number | null;
  original_name: string;
  stored_path: string;
  pages: number | null;
  status: string;
  message: string | null;
  imported_at: string;
  paychecks: number;
}

export async function listDocuments(deps: Pick<CoreDeps, "db">, filter: { kind?: string; year?: number; q?: string; limit?: number } = {}): Promise<DocumentView[]> {
  const where: string[] = [];
  const args: SqlValue[] = [];
  if (filter.kind) {
    where.push("d.kind = ?");
    args.push(filter.kind);
  }
  if (filter.year) {
    where.push("d.year = ?");
    args.push(filter.year);
  }
  if (filter.q) {
    where.push("(d.title LIKE ? OR d.text LIKE ? OR d.original_name LIKE ?)");
    args.push(`%${filter.q}%`, `%${filter.q}%`, `%${filter.q}%`);
  }
  return deps.db.all<DocumentView>(
    `SELECT d.id, d.kind, d.title, d.person, pe.name AS person_name, d.issuer, d.doc_date, d.year, d.original_name, d.stored_path,
       d.pages, d.status, d.message, d.imported_at, (SELECT count(*) FROM paychecks p WHERE p.document_id = d.id) AS paychecks
     FROM documents d LEFT JOIN people pe ON pe.id = d.person
     ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY COALESCE(d.doc_date, d.year || '-12-31', d.imported_at) DESC LIMIT ?`,
    [...args, Math.min(Math.max(filter.limit ?? 200, 1), 1000)],
  );
}

/** A document's text, a page range at a time, for Claude. */
export async function documentText(deps: Pick<CoreDeps, "db">, id: string, maxChars = 30_000): Promise<{ id: string; title: string; text: string | null; truncated: boolean } | null> {
  const row = await first<{ id: string; title: string; text: string | null }>(deps.db, "SELECT id, title, text FROM documents WHERE id = ?", [id]);
  if (!row) return null;
  const text = row.text ?? null;
  return { id: row.id, title: row.title, text: text ? text.slice(0, maxChars) : null, truncated: !!text && text.length > maxChars };
}
