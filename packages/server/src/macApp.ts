import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { PlistOptions } from "./schedule.ts";

const run = promisify(execFile);

/**
 * Finance Hub.app: a Mac window around the dashboard (packages/server/macos).
 * Opening it starts `fh serve` on 127.0.0.1 unless one is running already,
 * and quitting it stops the server it started. Built on this Mac with the
 * Xcode command line tools and signed ad hoc, so nothing is downloaded.
 */
export const APP_NAME = "Finance Hub";
export const APP_PATH = join(homedir(), "Applications", `${APP_NAME}.app`);
export const APP_BUNDLE_ID = "com.finance-hub.app";
const EXECUTABLE = "FinanceHub";
const SOURCE = resolve(dirname(fileURLToPath(import.meta.url)), "..", "macos", "FinanceHub.swift");

export interface AppOptions extends Pick<PlistOptions, "node" | "bin" | "repo" | "dataDir"> {
  port: number;
  /** Where the app writes the server's output. */
  log: string;
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The bundle's Info.plist, carrying where node, fh.js and the data are. */
export function appInfoPlist(o: AppOptions, iconName = false): string {
  const s = (key: string, value: string) => `  <key>${key}</key><string>${xml(value)}</string>\n`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${s("CFBundleName", APP_NAME)}${s("CFBundleDisplayName", APP_NAME)}${s("CFBundleIdentifier", APP_BUNDLE_ID)}${s("CFBundleExecutable", EXECUTABLE)}${s("CFBundleIconFile", "AppIcon")}${iconName ? s("CFBundleIconName", "AppIcon") : ""}${s("CFBundlePackageType", "APPL")}${s("CFBundleShortVersionString", "1.0")}${s("CFBundleVersion", "1")}${s("LSMinimumSystemVersion", "13.0")}${s("LSApplicationCategoryType", "public.app-category.finance")}  <key>NSHighResolutionCapable</key><true/>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
${s("FHNode", o.node)}${s("FHBin", o.bin)}${s("FHRepo", o.repo)}${o.dataDir ? s("FHDataDir", o.dataDir) : ""}${s("FHPort", String(o.port))}${s("FHLog", o.log)}</dict>
</plist>
`;
}

/** Why the app can't be built here, or null when it can. */
export async function appBuildBlocker(): Promise<string | null> {
  if (process.platform !== "darwin") return "the app is for macOS";
  try {
    await run("xcrun", ["--find", "swiftc"]);
    return null;
  } catch {
    return "the Xcode command line tools aren't installed (run: xcode-select --install)";
  }
}

/** Build the dashboard the server hands out (packages/web/dist). */
export async function buildDashboard(o: Pick<AppOptions, "node" | "repo">): Promise<void> {
  const npm = join(dirname(o.node), "npm");
  const env = { ...process.env, PATH: `${dirname(o.node)}:/usr/bin:/bin:/usr/sbin:/sbin` };
  await run(existsSync(npm) ? npm : "npm", ["run", "build"], { cwd: o.repo, env, maxBuffer: 16 * 1024 * 1024 });
}

/** The macOS 26 icon (Icon Composer's format): a dark fill with the bars as one glass layer. */
export const ICON_JSON = {
  fill: { "linear-gradient": ["srgb:0.10980,0.12549,0.15294,1.00000", "srgb:0.05490,0.06275,0.07451,1.00000"] },
  groups: [
    {
      layers: [{ "image-name": "bars.png", name: "bars" }],
      shadow: { kind: "neutral", opacity: 0.5 },
      translucency: { enabled: true, value: 0.4 },
    },
  ],
  "supported-platforms": { squares: "shared" },
};

/**
 * Compile AppIcon.icon with Xcode's actool, so macOS draws the icon itself in every look
 * (light, dark, tinted, clear; and as a clean glyph in Control Center). Needs Xcode, not just
 * the command line tools; returns false when it can't, and the app gets the plain drawn icon.
 */
async function compileIcon(binary: string, work: string, resources: string): Promise<boolean> {
  try {
    const icon = join(work, "AppIcon.icon");
    await mkdir(join(icon, "Assets"), { recursive: true });
    await run(binary, ["--make-icon-layer", join(icon, "Assets", "bars.png")]);
    await writeFile(join(icon, "icon.json"), JSON.stringify(ICON_JSON, null, 2));
    await run("xcrun", ["actool", icon, "--compile", resources, "--platform", "macosx", "--minimum-deployment-target", "13.0", "--app-icon", "AppIcon", "--output-partial-info-plist", join(work, "icon.plist")]);
    return existsSync(join(resources, "Assets.car")) && existsSync(join(resources, "AppIcon.icns"));
  } catch {
    return false;
  }
}

/**
 * Compile the app into a temporary folder, then put it at `target`,
 * replacing an older build. Safe to run again.
 */
export async function buildMacApp(o: AppOptions, target = APP_PATH): Promise<string> {
  const work = await mkdtemp(join(tmpdir(), "finance-hub-app-"));
  try {
    const app = join(work, `${APP_NAME}.app`);
    const macos = join(app, "Contents", "MacOS");
    const resources = join(app, "Contents", "Resources");
    await mkdir(macos, { recursive: true });
    await mkdir(resources, { recursive: true });
    const binary = join(macos, EXECUTABLE);
    await run("xcrun", ["swiftc", "-O", "-swift-version", "5", "-target", `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macos13.0`, SOURCE, "-o", binary], {
      maxBuffer: 16 * 1024 * 1024,
    });
    const iconName = await compileIcon(binary, work, resources);
    if (!iconName) {
      const iconset = join(work, "AppIcon.iconset");
      await run(binary, ["--make-icon", iconset]);
      await run("iconutil", ["-c", "icns", "-o", join(resources, "AppIcon.icns"), iconset]);
    }
    const plist = join(app, "Contents", "Info.plist");
    await writeFile(plist, appInfoPlist(o, iconName));
    await run("plutil", ["-lint", "-s", plist]);
    await run("codesign", ["--force", "--sign", "-", app]);

    await mkdir(dirname(target), { recursive: true });
    await rm(target, { recursive: true, force: true });
    await run("ditto", [app, target]);
    // Tell Finder and Launchpad about the new build (and its icon).
    await run("/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister", ["-f", target]).catch(() => {});
    return target;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
