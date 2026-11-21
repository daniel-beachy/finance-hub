import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { appInfoPlist } from "../src/macApp.ts";

const options = {
  node: "/opt/homebrew/bin/node",
  bin: "/Users/someone/code/finance <hub> & co/packages/server/bin/fh.js",
  repo: "/Users/someone/code/finance <hub> & co",
  port: 5202,
  log: "/Users/someone/data/logs/app.log",
};

describe("Finance Hub.app Info.plist", () => {
  it("carries the paths the app needs, escaped", () => {
    const plist = appInfoPlist(options);
    expect(plist).toContain("<key>CFBundleIdentifier</key><string>com.finance-hub.app</string>");
    expect(plist).toContain("<key>FHPort</key><string>5202</string>");
    expect(plist).toContain("finance &lt;hub&gt; &amp; co/packages/server/bin/fh.js");
    expect(plist).not.toContain("FHDataDir");
    expect(appInfoPlist({ ...options, dataDir: "/tmp/fh-data" })).toContain("<key>FHDataDir</key><string>/tmp/fh-data</string>");
    // Local networking is what lets the window load http://127.0.0.1.
    expect(plist).toContain("<key>NSAllowsLocalNetworking</key><true/>");
  });

  it.runIf(process.platform === "darwin")("is a valid property list", () => {
    const dir = mkdtempSync(join(tmpdir(), "fh-plist-"));
    try {
      const file = join(dir, "Info.plist");
      writeFileSync(file, appInfoPlist(options));
      expect(() => execFileSync("plutil", ["-lint", "-s", file])).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
