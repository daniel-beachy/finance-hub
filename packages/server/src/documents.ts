import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import {
  AMAZON_FILES,
  type AmazonFile,
  baseName,
  type CoreDeps,
  type DocumentKind,
  type DocumentOutcome,
  type DocumentStore,
  getSetting,
  type ImportDocumentOptions,
  importDocument,
  importOrderExport,
  importVenmoStatement,
  isAmazonExport,
  isPdf,
  isVenmoStatement,
  looksLikeVenmoStatementName,
  isTaxSummaryCsv,
  isXlsx,
  NoPdfReader,
  readXlsx,
  sheetsToPages,
} from "@finance-hub/core";

const run = promisify(execFile);

/** Largest PDF the scan reads, and the largest zip it opens. */
export const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
export const MAX_ZIP_BYTES = 200 * 1024 * 1024;
/** How many scans try a file that can't be read before leaving it alone. */
const READ_TRIES = 3;

/** launchd's PATH is short, so look where Homebrew puts poppler too. */
function findTool(name: string): string | null {
  for (const dir of [...(process.env.PATH ?? "").split(":"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"]) {
    if (dir && existsSync(join(dir, name))) return join(dir, name);
  }
  return null;
}

/**
 * `<data>/documents/`, filed by kind and year. Text comes from poppler's
 * `pdftotext -layout`, which keeps a pay stub's columns where they were.
 */
export function createDocumentStore(dir: string): DocumentStore {
  return {
    async pages(bytes, filename) {
      if (isXlsx(bytes, filename)) return xlsxPages(bytes);
      if (isTaxSummaryCsv(filename) && !isPdf(bytes)) return [new TextDecoder().decode(bytes)];
      if (!isPdf(bytes)) return [];
      const pdftotext = findTool("pdftotext");
      if (!pdftotext) throw new NoPdfReader("pdftotext isn't installed (brew install poppler)");
      const tmp = await mkdtemp(join(tmpdir(), "fh-doc-"));
      try {
        const file = join(tmp, "in.pdf");
        await writeFile(file, bytes, { mode: 0o600 });
        const { stdout } = await run(pdftotext, ["-layout", "-enc", "UTF-8", file, "-"], { maxBuffer: 64 * 1024 * 1024, timeout: 120_000 });
        const pages = stdout.split("\f");
        if (pages.length > 1 && !pages.at(-1)!.trim()) pages.pop();
        return pages;
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    },
    async save(relPath, bytes) {
      const target = resolve(dir, relPath);
      if (!target.startsWith(resolve(dir) + sep)) throw new Error(`Bad document path: ${relPath}`);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      try {
        await writeFile(target, bytes, { flag: "wx", mode: 0o600 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
      return relative(dir, target);
    },
    async read(relPath) {
      const target = resolve(dir, relPath);
      if (!target.startsWith(resolve(dir) + sep)) throw new Error(`Bad document path: ${relPath}`);
      return new Uint8Array(await readFile(target));
    },
  };
}

/** An Excel workbook's sheets as text pages, read with the system's unzip. */
async function xlsxPages(bytes: Uint8Array): Promise<string[]> {
  const tmp = await mkdtemp(join(tmpdir(), "fh-xlsx-"));
  try {
    const file = join(tmp, "in.xlsx");
    await writeFile(file, bytes, { mode: 0o600 });
    const read = async (path: string) => {
      try {
        const { stdout } = await run("/usr/bin/unzip", ["-p", file, path], { maxBuffer: 64 * 1024 * 1024, encoding: "utf8" });
        return stdout || null;
      } catch {
        return null;
      }
    };
    return sheetsToPages(await readXlsx(read));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/** Folders the hub watches for documents. Dan can change them in the `document_sources` setting. */
export async function documentSources(deps: Pick<CoreDeps, "db">): Promise<string[]> {
  const configured = await getSetting<string[] | null>(deps.db, "document_sources", null);
  return (configured ?? ["~/Downloads"]).map((p) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p));
}

interface Candidate {
  path: string;
  size: number;
  mtimeMs: number;
  /** Named directly, rather than found in a folder. */
  named?: boolean;
}

/** What to say about one file named in an import: someone looked at it and knows what it is. */
export interface DocumentHint {
  path: string;
  kind?: DocumentKind;
  title?: string;
}

export interface ImportPathsOptions {
  /**
   * Which unrecognized files to keep: `financial` keeps none (the Downloads
   * scan), `named` keeps files named directly but not ones found in a folder,
   * `all` keeps everything.
   */
  keep: "financial" | "named" | "all";
  depth: number;
  /** Report what would happen and keep nothing. */
  dryRun?: boolean;
  /** A kind or title per file, by absolute path. */
  hints?: DocumentHint[];
  seenFile?: string;
  source?: string;
}

const SKIP_DIRS = new Set(["node_modules", ".git", "__MACOSX"]);

async function walk(root: string, depth: number, out: Candidate[]): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => null);
  if (!entries) return;
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    const path = join(root, e.name);
    if (e.isDirectory()) {
      if (depth > 0 && !SKIP_DIRS.has(e.name) && !e.name.endsWith(".app")) await walk(path, depth - 1, out);
    } else if (e.isFile() && (/\.(pdf|zip|xlsx)$/i.test(e.name) || isTaxSummaryCsv(e.name) || e.name === "Order History.csv" || looksLikeVenmoStatementName(e.name))) {
      const s = await stat(path).catch(() => null);
      if (s) out.push({ path, size: s.size, mtimeMs: s.mtimeMs });
    }
  }
}

export interface ScanResult {
  outcomes: DocumentOutcome[];
  /** Folders that couldn't be read (macOS privacy settings, missing). */
  unreadable: string[];
}

/**
 * Import documents from files and folders. A zip is opened and its PDFs read.
 * `keep` says which unrecognized PDFs are kept (see `ImportPathsOptions`).
 * `seen` remembers path, size and time so an unchanged file isn't read twice.
 */
export async function importDocumentPaths(deps: CoreDeps, paths: string[], options: ImportPathsOptions): Promise<ScanResult> {
  const seenFile = options.dryRun ? undefined : options.seenFile;
  const seen: Record<string, string> = seenFile ? await readJson(seenFile) : {};
  const hints = new Map((options.hints ?? []).map((h) => [h.path, h]));
  const docOptions = (c: Candidate) => {
    const hint = hints.get(c.path);
    const onlyFinancial = options.keep === "financial" || (options.keep === "named" && !c.named);
    return { onlyFinancial, dryRun: options.dryRun, kind: hint?.kind, title: hint?.title };
  };
  const result: ScanResult = { outcomes: [], unreadable: [] };
  const candidates: Candidate[] = [];
  for (const p of paths) {
    const s = await stat(p).catch(() => null);
    if (!s) {
      result.unreadable.push(p);
      continue;
    }
    if (s.isDirectory()) {
      try {
        await readdir(p);
      } catch {
        result.unreadable.push(p);
        continue;
      }
      await walk(p, options.depth, candidates);
    } else candidates.push({ path: p, size: s.size, mtimeMs: s.mtimeMs, named: true });
  }
  for (const c of candidates) {
    const stamp = `${c.size}:${Math.round(c.mtimeMs)}`;
    const before = seen[c.path];
    if (before === stamp) continue;
    const isZip = /\.zip$/i.test(c.path);
    if (c.size > (isZip ? MAX_ZIP_BYTES : MAX_DOCUMENT_BYTES)) {
      seen[c.path] = stamp;
      continue;
    }
    const already = result.outcomes.length;
    try {
      if (isZip) {
        // A zip's contents were found, not named: only a hint on the zip itself keeps them all.
        const o = docOptions(c);
        result.outcomes.push(...(await importZip(deps, c.path, { ...o, onlyFinancial: options.keep === "financial" || (options.keep === "named" && !o.kind) })));
      } else {
        const bytes = new Uint8Array(await readFile(c.path));
        if (/\.csv$/i.test(c.path) && isVenmoStatement(new TextDecoder().decode(bytes.subarray(0, 4000)))) {
          result.outcomes.push(await importVenmoStatement(deps, { name: basename(c.path), bytes, source: options.source ?? dirname(c.path) }, { dryRun: options.dryRun }));
        } else if (basename(c.path) === "Order History.csv") {
          const file = { name: basename(c.path), bytes, source: options.source ?? dirname(c.path) };
          result.outcomes.push(await importOrderExport(deps, file, await unzippedOrderFiles(c.path), { dryRun: options.dryRun }));
        } else result.outcomes.push(await importDocument(deps, { name: basename(c.path), bytes, source: options.source ?? dirname(c.path) }, docOptions(c)));
      }
      const unread = result.outcomes.slice(already).flatMap((o) => (o.status === "skipped" && o.unread ? [o.unread] : []));
      // With no PDF reader the file waits for one. A file that fails to read gets a few tries.
      if (unread.includes("no_reader")) continue;
      const tried = before?.startsWith(`${stamp} tried `) ? Number(before.split(" tried ")[1]) + 1 : 1;
      seen[c.path] = unread.length && tried < READ_TRIES ? `${stamp} tried ${tried}` : stamp;
    } catch (err) {
      result.outcomes.push({ file: basename(c.path), status: "error", message: (err as Error).message });
    }
  }
  if (seenFile) await writeFile(seenFile, JSON.stringify(seen), { mode: 0o600 });
  return result;
}

/** An order export someone (or Safari) already unzipped: the other files sit in the same folder or the one beside it. */
async function unzippedOrderFiles(history: string): Promise<Partial<Record<AmazonFile, string>>> {
  const files: Partial<Record<AmazonFile, string>> = {};
  const here = dirname(history);
  for (const want of AMAZON_FILES) {
    for (const dir of [here, join(here, "..", "Your Returns & Refunds")]) {
      const text = await readFile(join(dir, want), "utf8").catch(() => null);
      if (text !== null) {
        files[want] = text;
        break;
      }
    }
  }
  return files;
}

/** A zip's PDFs, extracted to a private temporary folder that is removed afterward. */
async function importZip(deps: CoreDeps, zip: string, options: ImportDocumentOptions): Promise<DocumentOutcome[]> {
  const { stdout } = await run("/usr/bin/unzip", ["-Z1", zip], { maxBuffer: 16 * 1024 * 1024 });
  const names = stdout.split("\n").filter((n) => n && !n.startsWith("__MACOSX/"));
  if (isAmazonExport(names)) {
    const files: Partial<Record<AmazonFile, string>> = {};
    for (const want of AMAZON_FILES) {
      const path = names.find((n) => baseName(n) === want);
      // unzip reads [ ] * ? in a name as a pattern; these exports have none, and a name that did is skipped.
      if (!path || /[[\]*?\\]/.test(path)) continue;
      files[want] = (await run("/usr/bin/unzip", ["-p", zip, path], { maxBuffer: 256 * 1024 * 1024, encoding: "utf8" })).stdout;
    }
    return [await importOrderExport(deps, { name: basename(zip), bytes: new Uint8Array(await readFile(zip)), source: dirname(zip) }, files, { dryRun: options.dryRun })];
  }
  const pdfs = stdout.split("\n").filter((n) => /\.pdf$/i.test(n) && !n.startsWith("__MACOSX/"));
  if (pdfs.length === 0) return [];
  const tmp = await mkdtemp(join(tmpdir(), "fh-zip-"));
  try {
    // unzip drops "../" parts of names, so nothing lands outside tmp.
    await run("/usr/bin/unzip", ["-qq", "-o", zip, "*.pdf", "*.PDF", "-x", "__MACOSX/*", "-d", tmp], { maxBuffer: 16 * 1024 * 1024 }).catch((err) => {
      // Exit code 11 means one of the two patterns matched nothing.
      if ((err as { code?: number }).code !== 11) throw err;
    });
    const found: Candidate[] = [];
    await walk(tmp, 8, found);
    const outcomes: DocumentOutcome[] = [];
    for (const f of found) {
      if (!/\.pdf$/i.test(f.path) || f.size > MAX_DOCUMENT_BYTES) continue;
      const bytes = new Uint8Array(await readFile(f.path));
      const inner = relative(tmp, f.path);
      outcomes.push(await importDocument(deps, { name: basename(f.path), bytes, source: `${basename(zip)}/${dirname(inner) === "." ? "" : dirname(inner)}` }, options));
    }
    return outcomes;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

async function readJson(path: string): Promise<Record<string, string>> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as Record<string, string>;
  } catch {
    return {};
  }
}

/** The watched folders: Downloads by default, two levels deep. */
export async function scanDocumentSources(deps: CoreDeps, seenFile: string): Promise<ScanResult> {
  return importDocumentPaths(deps, await documentSources(deps), { keep: "financial", depth: 2, seenFile });
}

export function describeDocumentOutcome(o: DocumentOutcome): string | null {
  switch (o.status) {
    case "imported":
      return `${o.file}: ${o.title}${o.paychecks_in_file ? ` (${o.paychecks_added} new of ${o.paychecks_in_file} pay stubs)` : ""}${o.stock_awards ? ` (${o.stock_awards.awards_added} new awards, ${o.stock_awards.vests_added} new vests)` : ""}${o.orders ? ` (${o.orders.orders_added} new orders, ${o.orders.charges_matched} charges explained)` : ""}${o.payments ? ` (${o.payments.payments_added} new payments, ${o.payments.bank_rows_matched} bank rows explained)` : ""} → documents/${o.stored_path}${o.similar_to ? `  (looks like another copy of "${o.similar_to.title}")` : ""}`;
    case "would_import":
      return `${o.file}: would keep as ${o.kind}, "${o.title}"${o.recognized ? "" : " (not recognized; kept only because it was named)"}${o.similar_to ? `, looks like another copy of "${o.similar_to.title}"` : ""}`;
    case "duplicate":
      return null;
    case "skipped":
      return null;
    case "error":
      return `${o.file}: ${o.message}`;
  }
}
