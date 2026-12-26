import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  type CoreDeps,
  type DocumentStore,
  importVenmoStatement,
  type InboxFile,
  isVenmoStatement,
  listTransactions,
  manualTasks,
  matchAppPayments,
  parseVenmoStatement,
  processInbox,
  settle,
  splitTransaction,
} from "../src/index.ts";
import { makeDeps } from "./helpers.ts";

const TEXT = readFileSync(join(import.meta.dirname, "fixtures/venmo/VenmoStatement_Sep_2026.csv"), "utf8");
const bytes = (s: string) => new TextEncoder().encode(s);

describe("Venmo statement", () => {
  const parsed = parseVenmoStatement(TEXT);
  const line = (note: string) => parsed.payments.find((p) => p.note === note)!;

  it("is recognized by its first lines, not its name", () => {
    expect(isVenmoStatement(TEXT)).toBe(true);
    expect(isVenmoStatement("Date,Description,Amount\n2026-01-01,x,1\n")).toBe(false);
  });

  it("reads every line with an ID, from the owner's side", () => {
    expect(parsed.payments).toHaveLength(9);
    expect(line("September rent")).toMatchObject({ amount_cents: -160_000, counterparty: "Sam Rivera", funding_mask: "4321", destination_mask: null, type: "Payment" });
    // A charge is someone asking for money: the owner sits in To and still pays.
    expect(line("Dinner 🍜")).toMatchObject({ amount_cents: -4250, counterparty: "Jo Park", funding_mask: "4321" });
    expect(line("Bike")).toMatchObject({ amount_cents: 52_500, counterparty: "Kim Ito", funding_mask: null, destination_mask: null });
    expect(parsed.payments.find((p) => p.type === "Standard Transfer")).toMatchObject({ amount_cents: -51_500, destination_mask: "4321", status: "Issued", counterparty: null });
  });

  it("tells whose statement it is from each line's type and sign, even from one line", () => {
    expect(parsed.owner).toBe("Alex Sample");
    const only = (note: string) => parseVenmoStatement(TEXT.split("\n").filter((l, n) => n < 4 || l.includes(note)).join("\n")).owner;
    expect(["September rent", "Dinner", "Bike", "Standard Transfer"].map(only)).toEqual(["Alex Sample", "Alex Sample", "Alex Sample", null]);
  });

  it("never keeps the handle or the disclaimer", () => {
    const text = JSON.stringify(parsed);
    for (const secret of ["alex-sample-handle", "SECRET"]) expect(text).not.toContain(secret);
  });

  it("says so when the file isn't a statement", () => {
    expect(() => parseVenmoStatement("a,b\n1,2\n")).toThrow(/Venmo statement/);
  });
});

describe("matching Venmo lines to bank rows", () => {
  const line = (id: string, posted_on: string, bank_cents: number, mask = "4321") => ({ id, posted_on, bank_cents, mask });
  const row = (id: string, date: string, amount_cents: number, mask: string | null = "4321") => ({ id, date, amount_cents, mask });

  it("needs the same account and amount, within a few days", () => {
    const m = matchAppPayments([line("a", "2026-09-02", -1000)], [row("early", "2026-08-30", -1000), row("other", "2026-09-03", -1000, "9999"), row("ok", "2026-09-04", -1000)]);
    expect(m).toEqual([{ transaction_id: "ok", payment_id: "a", confidence: "exact" }]);
    expect(matchAppPayments([line("a", "2026-09-02", -1000)], [row("late", "2026-09-08", -1000)])).toEqual([]);
  });

  it("takes the closest date, and calls equal ones likely", () => {
    expect(matchAppPayments([line("a", "2026-09-02", -700), line("b", "2026-09-05", -700)], [row("1", "2026-09-03", -700), row("2", "2026-09-06", -700)])).toEqual([
      { transaction_id: "1", payment_id: "a", confidence: "exact" },
      { transaction_id: "2", payment_id: "b", confidence: "exact" },
    ]);
    const same = matchAppPayments([line("a", "2026-09-20", -700), line("b", "2026-09-20", -700)], [row("1", "2026-09-21", -700), row("2", "2026-09-21", -700)]);
    expect(same.map((m) => m.confidence)).toEqual(["likely", "likely"]);
  });
});

describe("importing a statement", () => {
  let deps: CoreDeps;
  let saved: Map<string, Uint8Array>;
  const tx = async (id: string, date: string, cents: number, description = "VENMO", account = "checking") => {
    await deps.db.run(
      `INSERT INTO transactions (id, account_id, source, external_id, posted_date, amount_cents, description_raw, created_at, updated_at)
       VALUES (?, ?, 'file', ?, ?, ?, ?, '2026-10-01', '2026-10-01')`,
      [id, account, id, date, cents, description],
    );
  };
  beforeEach(async () => {
    ({ deps } = await makeDeps(undefined));
    saved = new Map();
    deps.documents = {
      pages: async () => [],
      save: async (path, b) => {
        saved.set(path, b);
        return path;
      },
      read: async (path) => saved.get(path)!,
    } satisfies DocumentStore;
    await deps.db.run("INSERT INTO connections (id, source, institution_name, status, created_at) VALUES ('c', 'file', 'Bank', 'ok', '2026-01-01')");
    await deps.db.run(
      "INSERT INTO accounts (id, connection_id, owner_id, name, mask, type, tax_treatment, feed, created_at) VALUES ('checking', 'c', 'owner-1', 'Checking', '4321', 'depository', 'none', 'file', '2026-01-01')",
    );
    await tx("rent", "2026-09-03", -160_000);
    await tx("dinner", "2026-09-08", -4250);
    await tx("cashout", "2026-09-14", 51_500);
    await tx("coffee", "2026-09-21", -700);
    await tx("bagels", "2026-09-21", -700);
    await tx("groceries", "2026-09-03", -160_000, "FRESH MARKET");
  });
  const run = (text = TEXT, name = "VenmoStatement_Sep_2026.csv") => importVenmoStatement(deps, { name, bytes: bytes(text) });

  it("keeps the original, puts each memo on its bank row, and does nothing the second time", async () => {
    const out = await run();
    expect(out).toMatchObject({ status: "imported", kind: "payment_history", payments: { payments_added: 9, payments_updated: 0, bank_rows_matched: 5 } });
    expect([...saved.keys()][0]).toMatch(/^payments\/2026\/Alex's Venmo payments, Sep \d, 2026 to Sep 2\d, 2026 /);
    const { rows } = await listTransactions(deps.db, { limit: 50 });
    const by = Object.fromEntries(rows.map((r) => [r.id, r.app_payment && [r.app_payment.counterparty, r.app_payment.note, r.app_payment.confidence]]));
    expect(by).toMatchObject({ rent: ["Sam Rivera", "September rent", "exact"], dinner: ["Jo Park", "Dinner 🍜", "exact"], groceries: null });
    expect([by.coffee?.[2], by.bagels?.[2]]).toEqual(["likely", "likely"]);
    expect((await run()).status).toBe("duplicate");
  });

  it("shows what a cash-out carried, money in and out of the balance", async () => {
    await run();
    const cash = (await listTransactions(deps.db, { limit: 50 })).rows.find((r) => r.id === "cashout")!.app_payment!;
    expect(cash).toMatchObject({ type: "Standard Transfer", amount_cents: -51_500 });
    expect(cash.parts.map((p) => [p.counterparty, p.note, p.amount_cents])).toEqual([
      ["Kim Ito", "Bike", 52_500],
      ["Lee Moss", "Tacos", -1000],
    ]);
  });

  it("finds rows by memo or name, a cash-out by what it carried, and a split's parts", async () => {
    await run();
    expect((await listTransactions(deps.db, { q: "rent" })).rows.map((r) => r.id)).toEqual(["rent"]);
    expect((await listTransactions(deps.db, { q: "Jo Park" })).rows.map((r) => r.id)).toEqual(["dinner"]);
    expect((await listTransactions(deps.db, { q: "bike" })).rows.map((r) => r.id)).toEqual(["cashout"]);
    const { children } = await splitTransaction(deps, "dinner", [{ amount_cents: -2125, category_id: "food.restaurants" }, { amount_cents: -2125, category_id: "food.restaurants" }]);
    const found = await listTransactions(deps.db, { q: "Dinner" });
    expect(found.rows.map((r) => r.id).sort()).toEqual([...children].sort());
    expect(found.rows[0]!.app_payment?.note).toBe("Dinner 🍜");
  });

  it("updates lines an overlapping statement repeats instead of adding them twice", async () => {
    await run();
    const later = TEXT.replace("September rent", "Sept rent");
    expect(await run(later, "VenmoStatement_Aug_Sep_2026.csv")).toMatchObject({ payments: { payments_added: 0, payments_updated: 9, bank_rows_matched: 5 } });
    expect(await deps.db.all("SELECT COUNT(*) AS n FROM app_payments")).toEqual([{ n: 9 }]);
    expect((await listTransactions(deps.db, { q: "Sept rent" })).rows.map((r) => r.id)).toEqual(["rent"]);
  });

  it("keeps two people's Venmo apart, even a payment between them", async () => {
    await run();
    const head = TEXT.split("\n").slice(0, 4);
    const theirs = [
      ...head,
      // Paid into Riley's balance before Alex's cash-out: not part of it.
      ",9100000000000000001,2026-09-11T18:00:00,Payment,Complete,Babysitting,Kim Ito,Riley Sample,+ $30.00,,0,,0,,,Venmo balance,,,,Venmo,,",
      // The same payment Alex's statement has, from the other side.
      ",9000000000000000001,2026-09-02T18:00:00,Payment,Complete,September rent,Alex Sample,Riley Sample,\"+ $1,600.00\",,0,,0,,,Venmo balance,,,,Venmo,,",
    ].join("\n");
    expect(await run(theirs, "VenmoStatement_theirs.csv")).toMatchObject({ payments: { payments_added: 2, payments_updated: 0 } });
    const rows = Object.fromEntries((await listTransactions(deps.db, { limit: 50 })).rows.map((r) => [r.id, r.app_payment]));
    expect(rows.cashout!.parts.map((p) => p.note)).toEqual(["Bike", "Tacos"]);
    expect(rows.rent).toMatchObject({ amount_cents: -160_000, note: "September rent" });
    const docs = await deps.db.all<{ title: string; person: string }>("SELECT title, person FROM documents ORDER BY title");
    expect(docs.map((d) => d.title.split(" ")[0])).toEqual(["Alex's", "Riley's"]);
    expect(new Set(docs.map((d) => d.person)).size).toBe(2);
  });

  it("lets the next statement claim lines saved before anyone's name was kept", async () => {
    await run();
    await deps.db.run("UPDATE app_payments SET person = ''");
    expect(await run(TEXT.replace("September rent", "Sept rent"), "again.csv")).toMatchObject({ payments: { payments_added: 0, payments_updated: 9 } });
    expect(await deps.db.all("SELECT DISTINCT person <> '' AS known FROM app_payments")).toEqual([{ known: 1 }]);
  });

  it("asks for a new statement once the last is a month old and Venmo rows need one", async () => {
    const task = async (today: string) => (await manualTasks(deps.db, today)).find((t) => t.id === "payment_history");
    expect(await task("2026-10-01")).toBeUndefined();
    await run();
    const imported = (await deps.db.all<{ d: string }>("SELECT substr(imported_at, 1, 10) AS d FROM documents"))[0]!.d;
    expect(await task(imported)).toMatchObject({ status: "ok" });
    await tx("new", "2099-01-05", -1500);
    await settle(deps);
    expect(await task("2099-02-01")).toMatchObject({ status: "due", why: expect.stringMatching(/^1 Venmo payment since/) });
  });

  it("previews without keeping anything, and reads a statement from the inbox", async () => {
    expect((await importVenmoStatement(deps, { name: "x.csv", bytes: bytes(TEXT) }, { dryRun: true })).status).toBe("would_import");
    expect(saved.size).toBe(0);
    let waiting: InboxFile[] = [{ name: "VenmoStatement_Sep_2026.csv", bytes: bytes(TEXT) }];
    deps.inbox = {
      list: async () => waiting,
      put: async (name) => name,
      archive: async () => {},
      discard: async () => {
        waiting = [];
      },
    };
    const out = await processInbox(deps);
    expect(out[0]).toMatchObject({ status: "document", document: { status: "imported", kind: "payment_history" } });
    expect(waiting).toEqual([]);
  });
});
