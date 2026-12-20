import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryArchive, createMemorySecretStore, createWasmDriver, migrate } from "@finance-hub/core";
import initSqlJs from "sql.js";
import { describe, expect, it } from "vitest";
import { createDocumentStore, importDocumentPaths } from "../src/documents.ts";

const FIXTURE = join(import.meta.dirname, "../../core/test/fixtures/amazon-orders");

async function makeDeps(root: string) {
  const SQL = await initSqlJs();
  const db = createWasmDriver(new SQL.Database());
  await migrate(db);
  let n = 0;
  return { db, secrets: createMemorySecretStore({}), archive: createMemoryArchive(), now: () => new Date("2026-10-15T12:00:00Z"), newId: () => `id-${++n}`, documents: createDocumentStore(join(root, "documents")) };
}

describe("an Amazon export in Downloads", () => {
  it("is found as the zip Amazon sends, with refunds and digital orders", async () => {
    const root = mkdtempSync(join(tmpdir(), "fh-orders-"));
    const downloads = join(root, "Downloads");
    mkdirSync(downloads);
    execFileSync("zip", ["-q", "-r", join(downloads, "Your Orders.zip"), "."], { cwd: FIXTURE });
    const deps = await makeDeps(root);
    const first = await importDocumentPaths(deps, [downloads], { keep: "financial", depth: 2 });
    expect(first.outcomes).toMatchObject([{ status: "imported", kind: "order_history", orders: { orders_added: 7, refunds: 2 } }]);
    expect((await importDocumentPaths(deps, [downloads], { keep: "financial", depth: 2 })).outcomes).toMatchObject([{ status: "duplicate" }]);
  });

  it("is found already unzipped", async () => {
    const root = mkdtempSync(join(tmpdir(), "fh-orders-"));
    const downloads = join(root, "Downloads");
    cpSync(FIXTURE, join(downloads, "Your Orders"), { recursive: true });
    writeFileSync(join(downloads, "notes.csv"), "a,b\n1,2\n");
    const out = await importDocumentPaths(await makeDeps(root), [downloads], { keep: "financial", depth: 2 });
    expect(out.outcomes).toMatchObject([{ status: "imported", kind: "order_history", orders: { orders_added: 7, refunds: 2 } }]);
  });
});
