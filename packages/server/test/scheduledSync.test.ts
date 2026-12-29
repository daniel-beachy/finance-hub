import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWasmDriver, migrate } from "@finance-hub/core";
import initSqlJs from "sql.js";
import { describe, expect, it } from "vitest";
import { dataPaths, ensureDataDirs } from "../src/paths.ts";
import { dueConnections, dueCutoff, filesOnlyRunDue, isNetworkError, waitForNetwork } from "../src/scheduledSync.ts";
import { plistFor } from "../src/schedule.ts";

describe("scheduled sync", () => {
  it("counts a day from 06:00 local", () => {
    const at = (h: number) => new Date(2026, 10, 24, h, 15);
    expect(dueCutoff(at(9))).toEqual(new Date(2026, 10, 24, 6, 0, 0, 0));
    expect(dueCutoff(at(6))).toEqual(new Date(2026, 10, 24, 6, 0, 0, 0));
    expect(dueCutoff(at(2))).toEqual(new Date(2026, 10, 23, 6, 0, 0, 0));
  });

  it("tells a missing network from a refusal", () => {
    expect(isNetworkError({ status: "error", errorCode: "INTERNAL", errorMessage: "fetch failed" })).toBe(true);
    expect(isNetworkError({ status: "error", errorCode: "INTERNAL", errorMessage: "getaddrinfo ENOTFOUND production.plaid.com" })).toBe(true);
    expect(isNetworkError({ status: "error", errorCode: "INSTITUTION_DOWN", errorMessage: "fetch failed" })).toBe(false);
    expect(isNetworkError({ status: "login_required", errorCode: "INTERNAL", errorMessage: "fetch failed" })).toBe(false);
    expect(isNetworkError({ status: "error", errorCode: "INTERNAL", errorMessage: "SQLITE_BUSY" })).toBe(false);
  });

  it("waits for the network, then gives up", async () => {
    let calls = 0;
    const slept: number[] = [];
    const comesBack = { resolve: async () => (++calls < 3 ? Promise.reject(new Error("ENOTFOUND")) : true), sleep: async (ms: number) => void slept.push(ms) };
    expect(await waitForNetwork("x", 7, 10, comesBack)).toBe(true);
    expect(calls).toBe(3);
    expect(slept).toEqual([10, 10]);
    const never = { resolve: async () => Promise.reject(new Error("ENOTFOUND")), sleep: async () => {} };
    expect(await waitForNetwork("x", 3, 10, never)).toBe(false);
  });

  it("runs at 06:30 and hourly", () => {
    const plist = plistFor({ node: "/opt/homebrew/bin/node", bin: "/r/fh.js", repo: "/r", log: "/l/sync.log" });
    expect(plist).toContain("<key>StartCalendarInterval</key>");
    expect(plist).toContain("<key>StartInterval</key><integer>3600</integer>");
  });

  it("has a daily run of its own when only files are used", async () => {
    const SQL = await initSqlJs();
    const db = createWasmDriver(new SQL.Database());
    await migrate(db);
    const paths = dataPaths(mkdtempSync(join(tmpdir(), "fh-files-only-")));
    ensureDataDirs(paths);
    const deps = { db, now: () => new Date(2026, 10, 24, 7, 30) };
    const early = { db, now: () => new Date(2026, 10, 24, 2, 0) };
    // No bank: due until today's backup is there, and not in the middle of the night.
    expect(await filesOnlyRunDue(deps, paths)).toBe(true);
    writeFileSync(join(paths.backups, "finance-2026-11-23.db"), "x");
    expect(await filesOnlyRunDue(deps, paths)).toBe(true);
    expect(await filesOnlyRunDue(early, paths)).toBe(false);
    writeFileSync(join(paths.backups, "finance-2026-11-24.db"), "x");
    expect(await filesOnlyRunDue(deps, paths)).toBe(false);
    // With a bank linked, its own sync brings the inbox and the backup along.
    rmSync(join(paths.backups, "finance-2026-11-24.db"));
    await db.run("INSERT INTO connections (id, source, institution_name, status, last_synced_at, created_at) VALUES ('c1', 'plaid', 'Platypus', 'ok', ?, '2026-01-01')", [new Date(2026, 10, 24, 6, 31).toISOString()]);
    expect(await dueConnections(deps)).toEqual([]);
    expect(await filesOnlyRunDue(deps, paths)).toBe(false);
    // Unlinked again: back to files only.
    await db.run("UPDATE connections SET status = 'removed'");
    expect(await filesOnlyRunDue(deps, paths)).toBe(true);
  });

  it("reads the inbox and makes the backup with no bank linked, once a day", () => {
    const root = mkdtempSync(join(tmpdir(), "fh-scheduled-"));
    const paths = dataPaths(root);
    ensureDataDirs(paths);
    // Noon somewhere, so neither the early hours nor midnight get in the way.
    const ahead = 12 - new Date().getUTCHours();
    const TZ = `Etc/GMT${ahead > 0 ? "-" : "+"}${Math.abs(ahead)}`;
    const run = () => {
      try {
        return execFileSync(process.execPath, [join(import.meta.dirname, "../bin/fh.js"), "sync", "--trigger", "schedule"], { env: { ...process.env, FH_DATA_DIR: root, HOME: root, TZ }, encoding: "utf8" });
      } catch (err) {
        // No iCloud folder here, so the run ends with 1 and a message, and still has a local copy.
        return String((err as { stdout: string }).stdout);
      }
    };
    expect(run()).toContain("Backup: ");
    expect(readdirSync(paths.backups).filter((n) => n.endsWith(".db"))).toHaveLength(1);
    expect(run()).not.toContain("Backup: ");
  });
});
