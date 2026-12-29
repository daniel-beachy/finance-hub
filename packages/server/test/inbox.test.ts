import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDiskInbox, safeName } from "../src/inbox.ts";

describe("disk inbox", () => {
  it("keeps names inside the inbox", () => {
    expect(safeName("../../etc/passwd")).toBe("passwd");
    expect(safeName("C:\\Users\\me\\History.csv")).toBe("History.csv");
    expect(safeName(".hidden")).toBe("hidden");
    expect(safeName("a/b<c>.csv")).toBe("b_c_.csv");
  });

  it("never overwrites, and archives files unchanged under a dated name", async () => {
    const root = mkdtempSync(join(tmpdir(), "fh-inbox-"));
    const inboxDir = join(root, "inbox");
    const importedDir = join(root, "imported");
    mkdirSync(inboxDir);
    const inbox = createDiskInbox(inboxDir, importedDir, () => new Date("2026-11-12T10:00:00Z"));
    expect(await inbox.put("a.csv", new TextEncoder().encode("one"))).toBe("a.csv");
    expect(await inbox.put("a.csv", new TextEncoder().encode("two"))).toBe("a (1).csv");
    expect((await inbox.list()).map((f) => f.name)).toEqual(["a (1).csv", "a.csv"]);
    await inbox.archive("a.csv");
    expect(readdirSync(importedDir)).toEqual(["2026-11-12T10-00-00-000Z-a.csv"]);
    expect(readFileSync(join(importedDir, "2026-11-12T10-00-00-000Z-a.csv"), "utf8")).toBe("one");
    await inbox.discard("a (1).csv");
    expect(await inbox.list()).toEqual([]);
  });

  it("archives and discards files dropped in the folder under any name", async () => {
    const root = mkdtempSync(join(tmpdir(), "fh-inbox-"));
    const inboxDir = join(root, "inbox");
    const importedDir = join(root, "imported");
    mkdirSync(inboxDir);
    const names = ["Alex's 1098, 2026.pdf", "Résumé [1] & more.csv"];
    for (const n of names) writeFileSync(join(inboxDir, n), n);
    const inbox = createDiskInbox(inboxDir, importedDir, () => new Date("2026-11-12T10:00:00Z"));
    expect((await inbox.list()).map((f) => f.name).sort()).toEqual([...names].sort());
    await inbox.archive(names[0]!);
    expect(readdirSync(importedDir)).toEqual(["2026-11-12T10-00-00-000Z-Alex_s 1098_ 2026.pdf"]);
    await inbox.discard(names[1]!);
    expect(await inbox.list()).toEqual([]);
  });

  it("never reaches a file outside the inbox", async () => {
    const root = mkdtempSync(join(tmpdir(), "fh-inbox-"));
    const inboxDir = join(root, "inbox");
    mkdirSync(inboxDir);
    writeFileSync(join(root, "finance.db"), "keep");
    const inbox = createDiskInbox(inboxDir, join(root, "imported"));
    await expect(inbox.discard("../finance.db")).rejects.toThrow();
    await expect(inbox.archive("../finance.db")).rejects.toThrow();
    expect(readFileSync(join(root, "finance.db"), "utf8")).toBe("keep");
  });
});
