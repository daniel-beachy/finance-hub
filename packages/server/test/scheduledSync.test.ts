import { describe, expect, it } from "vitest";
import { dueCutoff, isNetworkError, waitForNetwork } from "../src/scheduledSync.ts";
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
});
