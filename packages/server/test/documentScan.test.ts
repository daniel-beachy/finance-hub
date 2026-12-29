import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CoreDeps, createMemoryArchive, createMemorySecretStore, createWasmDriver, type DocumentStore, migrate, NoPdfReader, processInbox } from "@finance-hub/core";
import initSqlJs from "sql.js";
import { describe, expect, it } from "vitest";
import { importDocumentPaths } from "../src/documents.ts";

/** A Downloads folder with one PDF, and a reader that can be told to fail. */
async function setup() {
  const root = mkdtempSync(join(tmpdir(), "fh-scan-"));
  const downloads = join(root, "Downloads");
  mkdirSync(downloads);
  writeFileSync(join(downloads, "w2.pdf"), "%PDF-1.4 made up");
  const SQL = await initSqlJs();
  const db = createWasmDriver(new SQL.Database());
  await migrate(db);
  const reader = { fails: null as Error | null, calls: 0, text: "Form W-2 Wage and Tax Statement 2025\nOMB No. 1545-0008\n1 Wages, tips, other compensation 50,000.00" };
  const documents: DocumentStore = {
    async pages() {
      reader.calls++;
      if (reader.fails) throw reader.fails;
      return [reader.text];
    },
    save: async (path) => path,
    read: async () => new Uint8Array(),
  };
  let n = 0;
  const deps: CoreDeps = { db, secrets: createMemorySecretStore({}), archive: createMemoryArchive(), now: () => new Date("2026-10-15T12:00:00Z"), newId: () => `id-${++n}`, documents };
  const scan = async () => (await importDocumentPaths(deps, [downloads], { keep: "financial", depth: 2, seenFile: join(root, "scan.json") })).outcomes;
  return { reader, scan, downloads, deps };
}

describe("a PDF in Downloads that couldn't be read", () => {
  it("is imported once pdftotext is there, however many scans that takes", async () => {
    const { reader, scan } = await setup();
    reader.fails = new NoPdfReader("pdftotext isn't installed (brew install poppler)");
    for (let i = 0; i < 6; i++) expect(await scan()).toMatchObject([{ status: "skipped" }]);
    reader.fails = null;
    expect(await scan()).toMatchObject([{ file: "w2.pdf", status: "imported" }]);
    // Read once, then left alone.
    expect(await scan()).toEqual([]);
  });

  it("gets two more tries when reading fails, and then is left alone until it changes", async () => {
    const { reader, scan, downloads } = await setup();
    reader.fails = new Error("timed out");
    for (let i = 0; i < 5; i++) await scan();
    expect(reader.calls).toBe(3);
    reader.fails = null;
    expect(await scan()).toEqual([]);
    writeFileSync(join(downloads, "w2.pdf"), "%PDF-1.4 made up, saved again");
    expect(await scan()).toMatchObject([{ status: "imported" }]);
  });

  it("waits in the inbox, with one alert, when there's nothing to read it with", async () => {
    const { reader, deps } = await setup();
    const waiting = new Map([["w2.pdf", new TextEncoder().encode("%PDF-1.4 made up")]]);
    deps.inbox = {
      list: async () => [...waiting].map(([name, bytes]) => ({ name, bytes })),
      put: async (name) => name,
      archive: async (name) => void waiting.delete(name),
      discard: async (name) => void waiting.delete(name),
    };
    const alerts = () => deps.db.all("SELECT message FROM alerts WHERE kind = 'import' AND dismissed_at IS NULL");
    reader.fails = new NoPdfReader("pdftotext isn't installed (brew install poppler)");
    await processInbox(deps);
    await processInbox(deps);
    expect([...waiting.keys()]).toEqual(["w2.pdf"]);
    expect(await alerts()).toEqual([{ message: "w2.pdf: pdftotext isn't installed (brew install poppler)" }]);
    reader.fails = null;
    expect(await processInbox(deps)).toMatchObject([{ status: "document", document: { status: "imported", kind: "w2" } }]);
    expect(waiting.size).toBe(0);
    expect(await alerts()).toEqual([]);
  });

  it("is retried inside a zip too", async () => {
    const { reader, scan, downloads } = await setup();
    execFileSync("zip", ["-q", "-m", "forms.zip", "w2.pdf"], { cwd: downloads });
    reader.fails = new NoPdfReader("pdftotext isn't installed (brew install poppler)");
    expect(await scan()).toMatchObject([{ status: "skipped" }]);
    reader.fails = null;
    expect(await scan()).toMatchObject([{ file: "w2.pdf", status: "imported" }]);
    expect(await scan()).toEqual([]);
  });

  it("isn't tried again when it was read and is nothing financial", async () => {
    const { reader, scan } = await setup();
    reader.text = "Lasagna for eight. Boil the sheets.";
    expect(await scan()).toMatchObject([{ status: "skipped" }]);
    expect(await scan()).toEqual([]);
    expect(reader.calls).toBe(1);
  });
});
