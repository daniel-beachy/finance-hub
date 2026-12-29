import { Hono } from "hono";
import { addNote, advisorView, remember, updateFinding } from "../advisor.ts";
import { listAlerts, refreshAlerts } from "../alerts.ts";
import { listBenefits } from "../benefits.ts";
import { budgetStatus } from "../budgets.ts";
import { listRules } from "../categorize/rules.ts";
import type { TransferKind } from "../categorize/settle.ts";
import {
  completeLink,
  createLinkToken,
  disconnect,
  getPlaidEnv,
  PLAID_SLOT_LIMIT,
  reconnect,
  SlotConfirmationRequired,
  slotsUsed,
} from "../connections.ts";
import { getSetting } from "../db/seed.ts";
import { type CoreDeps, localDate } from "../deps.ts";
import { weeklyDigest } from "../digest.ts";
import { listDocuments } from "../documents/importer.ts";
import { stockRoutine } from "../equity.ts";
import { esppSales } from "../esppSales.ts";
import { InvalidInput, NotFound } from "../errors.ts";
import { currentBills, removeBill, withBills } from "../bills.ts";
import { type GiftInput, listGifts, saveGift, updateGiftMatch } from "../gifts.ts";
import { linkReceipt } from "../orders/receipts.ts";
import {
  type AccountChoice,
  assignImportAccount,
  discardInboxFile,
  type InboxFile,
  importStatus,
  processInbox,
  uploadFiles,
} from "../import/importer.ts";
import { cashFlowByMonth, merchantHistory, monthOf, netWorthHistory, overview, reviewCounts, shiftMonth, spendingBreakdown } from "../insights.ts";
import {
  type AccountPatch,
  categorizeTransactions,
  createManualAccount,
  createRule,
  deleteEquityGrant,
  deleteNetWorthSnapshot,
  deleteRule,
  deleteScenario,
  dismissAlerts,
  type GrantInput,
  type ManualAccountInput,
  markTransfer,
  type RecurringPatch,
  recordBenefitUse,
  recordNetWorthSnapshot,
  saveEquityGrant,
  saveScenario,
  setBudget,
  setHsaCoverage,
  setManualBalance,
  setPlanProfile,
  setSecurityClass,
  setTaxSplit,
  type SplitPart,
  splitTransaction,
  type TransactionPatch,
  undo,
  unmarkTransfer,
  updateAccount,
  updateRecurring,
  updateRule,
  updateTransaction,
} from "../mutations.ts";
import { listPaychecks, paycheckLines, payrollYears } from "../payroll.ts";
import { PlaidError } from "../plaid/client.ts";
import { listScenarios, PROJECTION_KINDS, type ProjectionKind, planInputs, runProjection, socialSecurityView } from "../plan.ts";
import {
  listAccounts,
  listCategories,
  listConnections,
  listSyncRuns,
  listTransactions,
  netWorth,
  type ReviewTab,
  syncHistory,
  type TransactionSort,
} from "../queries.ts";
import { listRecurring, seriesCharges, upcomingCharges } from "../recurring.ts";
import { listAlwaysReview, setAlwaysReview } from "../review.ts";
import { syncAll, syncConnection } from "../sync/sync.ts";
import { manualTasks } from "../tasks.ts";
import { taxFormsOverview } from "../taxForms.ts";
import { type AssetClass, allocation, contributions, equityView, listSnapshots, netWorthBreakdown } from "../wealth.ts";

export interface AppOptions {
  /**
   * Origins allowed to call the API, e.g. `http://127.0.0.1:5202`. When set,
   * a request whose Host is not one of these, or whose Origin is anything
   * else, is refused. Leave unset for the in-browser demo.
   */
  allowedOrigins?: string[];
  mode?: "local" | "demo";
  /**
   * Runs in the background after a link, a reconnect or a sync from the
   * dashboard. The local server backs up here, so a new connection's one-time
   * history reaches iCloud right away instead of at the next daily sync.
   */
  afterSync?: () => Promise<unknown>;
}

/**
 * The whole HTTP API. The local server serves it over HTTP; the demo calls
 * `app.fetch()` directly in the browser. Routes stay thin: logic lives in
 * core functions that the MCP server calls too.
 */
export function createApp(deps: CoreDeps, options: AppOptions = {}) {
  const app = new Hono();
  const mode = options.mode ?? "local";
  const afterSync = () => {
    options.afterSync?.().catch((err) => console.error("After-sync step failed:", err));
  };

  if (options.allowedOrigins) {
    const origins = new Set(options.allowedOrigins);
    const hosts = new Set(options.allowedOrigins.map((o) => new URL(o).host));
    app.use("*", async (c, next) => {
      // Host check blocks DNS rebinding; Origin check blocks other sites'
      // pages from driving the API through the user's browser.
      const host = c.req.header("host");
      if (!host || !hosts.has(host)) return c.json({ error: "Forbidden host" }, 403);
      const origin = c.req.header("origin");
      if (origin && !origins.has(origin)) return c.json({ error: "Forbidden origin" }, 403);
      await next();
    });
  }

  app.onError((err, c) => {
    if (err instanceof SlotConfirmationRequired) {
      return c.json({ error: err.message, code: "SLOT_CONFIRMATION_REQUIRED", slots_used: err.slotsUsed }, 409);
    }
    if (err instanceof NotFound) return c.json({ error: err.message }, 404);
    if (err instanceof InvalidInput) return c.json({ error: err.message }, 400);
    if (err instanceof PlaidError) {
      return c.json({ error: err.message, code: err.errorCode }, 502);
    }
    return c.json({ error: err instanceof Error ? err.message : "Unexpected error" }, 500);
  });

  app.get("/api/health", (c) => c.json({ ok: true, mode }));

  const today = () => localDate(deps.now());

  app.get("/api/status", async (c) =>
    c.json({
      mode,
      today: today(),
      plaid_env: await getPlaidEnv(deps),
      slots_used: await slotsUsed(deps),
      slot_limit: PLAID_SLOT_LIMIT,
      net_worth: await netWorth(deps.db),
    }),
  );

  app.get("/api/connections", async (c) => c.json({ connections: await listConnections(deps.db) }));

  app.post("/api/connections/link-token", async (c) => {
    const body = await readJson(c.req.raw);
    const res = await createLinkToken(deps, {
      kind: body.kind === "investment" ? "investment" : "bank",
      connectionId: typeof body.connection_id === "string" ? body.connection_id : undefined,
    });
    return c.json({ link_token: res.link_token, mode: res.mode, env: res.env });
  });

  app.post("/api/connections/exchange", async (c) => {
    const body = await readJson(c.req.raw);
    if (typeof body.public_token !== "string") return c.json({ error: "public_token is required" }, 400);
    const institution = (body.institution ?? {}) as { id?: string; name?: string };
    const result = await completeLink(deps, {
      publicToken: body.public_token,
      institution: { id: institution.id ?? null, name: institution.name ?? null },
      confirmSlot: body.confirm_slot === true,
    });
    afterSync();
    return c.json(result);
  });

  app.post("/api/connections/:id/disconnect", async (c) => {
    await disconnect(deps, c.req.param("id"));
    return c.json({ ok: true });
  });

  app.post("/api/connections/:id/reconnect", async (c) => {
    const result = await reconnect(deps, c.req.param("id"));
    afterSync();
    return c.json(result);
  });

  app.post("/api/sync", async (c) => {
    const body = await readJson(c.req.raw);
    const results =
      typeof body.connection_id === "string"
        ? [await syncConnection(deps, body.connection_id, "manual")]
        : await syncAll(deps, "manual");
    afterSync();
    return c.json({ results });
  });

  app.get("/api/sync-runs", async (c) => c.json({ runs: await listSyncRuns(deps.db, Number(c.req.query("limit")) || 30) }));
  app.get("/api/sync-history", async (c) =>
    c.json({ connections: await syncHistory(deps.db, localDate(deps.now()), Number(c.req.query("days")) || 14) }),
  );

  app.get("/api/accounts", async (c) => c.json({ accounts: await listAccounts(deps.db) }));

  app.get("/api/categories", async (c) => c.json({ categories: await listCategories(deps.db) }));

  app.get("/api/transactions", async (c) => {
    const q = (name: string) => c.req.query(name) || undefined;
    return c.json(
      await listTransactions(deps.db, {
        limit: Number(c.req.query("limit")) || 50,
        offset: Number(c.req.query("offset")) || 0,
        q: q("q"),
        accountId: q("account_id"),
        categoryId: q("category_id"),
        groupId: q("group_id"),
        kind: q("kind"),
        merchant: q("merchant"),
        from: q("from"),
        to: q("to"),
        review: q("review") as ReviewTab | undefined,
        counted: q("counted") === "1",
        budgetedIn: q("budgeted"),
        sort: q("sort") as TransactionSort | undefined,
      }),
    );
  });

  app.patch("/api/transactions/:id", async (c) => {
    const body = await readJson(c.req.raw);
    const patch: TransactionPatch = {};
    if (typeof body.category_id === "string") patch.category_id = body.category_id;
    if (typeof body.note === "string" || body.note === null) patch.note = body.note;
    if (typeof body.reviewed === "boolean") patch.reviewed = body.reviewed;
    if (typeof body.for_claude === "boolean") patch.for_claude = body.for_claude;
    if (typeof body.claude_note === "string" || body.claude_note === null) patch.claude_note = body.claude_note;
    if (typeof body.flag === "string" || body.flag === null) patch.flag = body.flag as TransactionPatch["flag"];
    if (typeof body.excluded === "boolean") patch.excluded = body.excluded;
    const remember = typeof body.remember === "boolean" ? body.remember : undefined;
    const result = await updateTransaction(deps, c.req.param("id"), patch, "user", { remember });
    return c.json({ transaction: result, batch_id: result.batch_id });
  });

  app.post("/api/transactions/categorize", async (c) => {
    const body = await readJson(c.req.raw);
    const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === "string") : [];
    if (ids.length === 0 || typeof body.category_id !== "string") {
      return c.json({ error: "ids and category_id are required" }, 400);
    }
    const result = await categorizeTransactions(deps, ids, body.category_id, "user", {
      createRule: body.create_rule === true,
      remember: typeof body.remember === "boolean" ? body.remember : undefined,
    });
    return c.json(result);
  });

  app.get("/api/rules", async (c) => {
    const categories = new Map((await listCategories(deps.db)).map((x) => [x.id, x.name]));
    const rules = (await listRules(deps.db)).map((r) => ({ ...r, category_name: categories.get(r.actions.category_id) ?? null }));
    return c.json({ rules });
  });

  app.post("/api/rules", async (c) => {
    const body = await readJson(c.req.raw);
    if (typeof body.category_id !== "string") return c.json({ error: "category_id is required" }, 400);
    const result = await createRule(
      deps,
      {
        match: body.match,
        category_id: body.category_id,
        priority: body.priority as number | undefined,
        enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
        created_from_transaction_id:
          typeof body.created_from_transaction_id === "string" ? body.created_from_transaction_id : null,
      },
      { dryRun: body.dry_run === true },
    );
    return c.json(result);
  });

  app.patch("/api/rules/:id", async (c) => {
    const body = await readJson(c.req.raw);
    const result = await updateRule(
      deps,
      c.req.param("id"),
      {
        match: body.match,
        category_id: typeof body.category_id === "string" ? body.category_id : undefined,
        priority: body.priority as number | undefined,
        enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
      },
      { dryRun: body.dry_run === true },
    );
    return c.json(result);
  });

  app.delete("/api/rules/:id", async (c) => {
    const dryRun = c.req.query("dry_run") === "true";
    return c.json(await deleteRule(deps, c.req.param("id"), { dryRun }));
  });

  app.post("/api/transfers/mark", async (c) => {
    const body = await readJson(c.req.raw);
    const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === "string") : [];
    if (ids.length !== 2) return c.json({ error: "ids must be two transaction ids" }, 400);
    const kind = typeof body.kind === "string" ? (body.kind as TransferKind) : undefined;
    return c.json(await markTransfer(deps, [ids[0]!, ids[1]!], { kind }));
  });

  app.post("/api/transfers/unmark", async (c) => {
    const body = await readJson(c.req.raw);
    if (typeof body.id !== "string") return c.json({ error: "id is required" }, 400);
    return c.json(await unmarkTransfer(deps, body.id));
  });

  app.post("/api/undo", async (c) => {
    const body = await readJson(c.req.raw);
    const id = typeof body.batch_id === "string" ? body.batch_id : typeof body.change_id === "string" ? body.change_id : null;
    if (!id) return c.json({ error: "batch_id or change_id is required" }, 400);
    return c.json(await undo(deps, id));
  });

  app.get("/api/overview", async (c) => c.json(await overview(deps.db, today())));

  app.get("/api/spending", async (c) => {
    const from = c.req.query("from");
    const to = c.req.query("to");
    if (!from || !to) return c.json({ error: "from and to are required" }, 400);
    return c.json(await spendingBreakdown(deps.db, from, to));
  });

  app.get("/api/cash-flow", async (c) => {
    const months = Math.min(Math.max(Number(c.req.query("months")) || 12, 1), 60);
    const end = c.req.query("to")?.slice(0, 7) || monthOf(today());
    return c.json({ months: await cashFlowByMonth(deps.db, shiftMonth(end, -(months - 1)), end) });
  });

  app.get("/api/net-worth", async (c) => {
    const months = Math.min(Math.max(Number(c.req.query("months")) || 24, 1), 240);
    return c.json({
      today: today(),
      now: await netWorth(deps.db),
      history: await netWorthHistory(deps.db, today(), months),
      accounts: await listAccounts(deps.db),
      breakdown: await netWorthBreakdown(deps.db, today()),
      snapshots: await listSnapshots(deps.db),
      equity: await equityView(deps.db, today()),
    });
  });

  app.post("/api/net-worth/snapshots", async (c) => {
    const body = await readJson(c.req.raw);
    return c.json(
      await recordNetWorthSnapshot(deps, {
        date: String(body.date ?? ""),
        buckets: (body.buckets ?? {}) as Record<string, number>,
        note: typeof body.note === "string" ? body.note : undefined,
      }),
    );
  });

  app.delete("/api/net-worth/snapshots/:date", async (c) => c.json(await deleteNetWorthSnapshot(deps, c.req.param("date"))));

  app.get("/api/investments", async (c) => {
    const year = Number(c.req.query("year")) || Number(today().slice(0, 4));
    return c.json({
      today: today(),
      year,
      allocation: await allocation(deps.db),
      contributions: await contributions(deps.db, year),
      hsa_coverage: await getSetting<string>(deps.db, "hsa_coverage", "family"),
      equity: await equityView(deps.db, today()),
      routine: await stockRoutine(deps.db, today()),
      espp: await esppSales(deps.db, Number(today().slice(0, 4))),
    });
  });

  app.get("/api/tasks", async (c) => c.json({ today: today(), tasks: await manualTasks(deps.db, today()) }));

  app.post("/api/investments/hsa-coverage", async (c) => {
    const body = await readJson(c.req.raw);
    return c.json(await setHsaCoverage(deps, body.coverage as "self" | "family"));
  });

  app.patch("/api/accounts/:id", async (c) => {
    const body = await readJson(c.req.raw);
    const patch: AccountPatch = {};
    if (typeof body.tax_treatment === "string") patch.tax_treatment = body.tax_treatment as AccountPatch["tax_treatment"];
    if (typeof body.include_in_net_worth === "boolean") patch.include_in_net_worth = body.include_in_net_worth;
    if (typeof body.owner_name === "string") patch.owner_name = body.owner_name;
    if (typeof body.name === "string") patch.name = body.name;
    if (typeof body.closed === "boolean") patch.closed = body.closed;
    if (typeof body.hidden === "boolean") patch.hidden = body.hidden;
    return c.json(await updateAccount(deps, c.req.param("id"), patch));
  });

  app.post("/api/accounts/:id/tax-split", async (c) => {
    const body = await readJson(c.req.raw);
    if (body.clear === true) return c.json(await setTaxSplit(deps, c.req.param("id"), null));
    const cents = (v: unknown) => (typeof v === "number" ? v : undefined);
    return c.json(
      await setTaxSplit(deps, c.req.param("id"), {
        roth_cents: cents(body.roth_cents),
        traditional_cents: cents(body.traditional_cents),
        as_of: typeof body.as_of === "string" ? body.as_of : undefined,
      }),
    );
  });

  app.post("/api/accounts/manual", async (c) => {
    const body = await readJson(c.req.raw);
    return c.json(await createManualAccount(deps, body as unknown as ManualAccountInput));
  });

  app.post("/api/accounts/:id/balance", async (c) => {
    const body = await readJson(c.req.raw);
    if (typeof body.balance_cents !== "number") return c.json({ error: "balance_cents is required" }, 400);
    return c.json(await setManualBalance(deps, c.req.param("id"), body.balance_cents, typeof body.as_of === "string" ? body.as_of : undefined));
  });

  app.patch("/api/securities/:id", async (c) => {
    const body = await readJson(c.req.raw);
    if (body.asset_class !== null && typeof body.asset_class !== "string") return c.json({ error: "asset_class is required (or null)" }, 400);
    return c.json(await setSecurityClass(deps, c.req.param("id"), body.asset_class as AssetClass | null));
  });

  app.post("/api/equity-grants", async (c) => {
    const body = await readJson(c.req.raw);
    return c.json(await saveEquityGrant(deps, body as unknown as GrantInput));
  });

  app.delete("/api/equity-grants/:id", async (c) => c.json(await deleteEquityGrant(deps, c.req.param("id"))));

  app.get("/api/documents", async (c) => {
    const year = Number(c.req.query("year")) || undefined;
    return c.json({ available: !!deps.documents, documents: await listDocuments(deps, { kind: c.req.query("kind") || undefined, year, q: c.req.query("q") || undefined, limit: 1000 }) });
  });

  app.get("/api/tax-forms", async (c) => c.json({ today: today(), ...(await taxFormsOverview(deps.db, today())) }));

  app.get("/api/documents/:id/file", async (c) => {
    const rows = await deps.db.all<{ stored_path: string; original_name: string }>("SELECT stored_path, original_name FROM documents WHERE id = ?", [c.req.param("id")]);
    const row = rows[0];
    if (!row || !deps.documents) throw new NotFound("No such document");
    const bytes = await deps.documents.read(row.stored_path);
    const pdf = row.stored_path.toLowerCase().endsWith(".pdf");
    return new Response(bytes as Uint8Array<ArrayBuffer>, {
      headers: {
        "Content-Type": pdf ? "application/pdf" : "application/octet-stream",
        "Content-Disposition": `${pdf ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(row.stored_path.split("/").pop() ?? "document")}`,
        "Cache-Control": "no-store",
      },
    });
  });

  app.get("/api/benefits", async (c) => c.json({ today: today(), benefits: await listBenefits(deps.db, today()) }));

  app.post("/api/benefits/:id/uses", async (c) => {
    const body = await readJson(c.req.raw);
    const r = await recordBenefitUse(deps, {
      benefit_id: c.req.param("id"),
      used_on: typeof body.used_on === "string" ? body.used_on : today(),
      amount_cents: typeof body.amount_cents === "number" ? body.amount_cents : null,
      visits: typeof body.visits === "number" ? body.visits : null,
      transaction_id: typeof body.transaction_id === "string" ? body.transaction_id : null,
      note: typeof body.note === "string" ? body.note : null,
    });
    await refreshAlerts(deps);
    return c.json(r);
  });

  app.get("/api/gifts", async (c) => {
    const year = Number(c.req.query("year"));
    return c.json({ today: today(), ...(await listGifts(deps.db, today(), Number.isInteger(year) && year > 1900 ? { year } : {})) });
  });

  // Accept the split an order's items suggest, with the categories picked on the page.
  app.post("/api/transactions/:id/split", async (c) => {
    const { parts } = await readJson(c.req.raw);
    if (!Array.isArray(parts)) throw new InvalidInput("parts must be a list");
    const list = parts.map((p): SplitPart => {
      const part = (p && typeof p === "object" ? p : {}) as Record<string, unknown>;
      if (typeof part.amount_cents !== "number" || typeof part.category_id !== "string") throw new InvalidInput("Each part needs amount_cents and category_id");
      return { amount_cents: part.amount_cents, category_id: part.category_id, note: typeof part.note === "string" ? part.note : null };
    });
    return c.json(await splitTransaction(deps, c.req.param("id"), list));
  });

  // Which charge a receipt is for, answered from Review.
  app.post("/api/receipts/:id/link", async (c) => {
    const { transaction_id } = await readJson(c.req.raw);
    if (typeof transaction_id !== "string") throw new InvalidInput("transaction_id is required");
    return c.json(await linkReceipt(deps, c.req.param("id"), transaction_id, { tool: "dashboard" }));
  });

  // Add (no id) or change a gift, and move its match along.
  app.post("/api/gifts", async (c) => {
    const { id: _id, ...body } = await readJson(c.req.raw);
    const r = await saveGift(deps, giftBody(body), { tool: "dashboard" });
    await refreshAlerts(deps);
    return c.json(r);
  });

  app.patch("/api/gifts/:id", async (c) => {
    const r = await saveGift(deps, { ...giftBody(await readJson(c.req.raw)), id: c.req.param("id") }, { tool: "dashboard" });
    await refreshAlerts(deps);
    return c.json(r);
  });

  app.patch("/api/gifts/:id/match", async (c) => {
    const body = await readJson(c.req.raw);
    const text = (k: string) => (typeof body[k] === "string" || body[k] === null ? (body[k] as string | null) : undefined);
    const r = await updateGiftMatch(
      deps,
      {
        id: c.req.param("id"),
        status: text("status") ?? undefined,
        match_cents: typeof body.match_cents === "number" || body.match_cents === null ? body.match_cents : undefined,
        requested_on: text("requested_on"),
        paid_on: text("paid_on"),
        due_on: text("due_on"),
      },
      { tool: "dashboard" },
    );
    await refreshAlerts(deps);
    return c.json(r);
  });

  app.get("/api/paychecks", async (c) => {
    const t = today();
    const year = Number(c.req.query("year")) || Number(t.slice(0, 4));
    return c.json({ today: t, year, this_year: await payrollYears(deps.db, t), paychecks: await listPaychecks(deps.db, { year }) });
  });

  app.get("/api/paychecks/:id", async (c) => c.json({ lines: await paycheckLines(deps.db, c.req.param("id")) }));

  app.get("/api/social-security", async (c) => c.json(await socialSecurityView(deps.db, today())));

  app.get("/api/plan", async (c) => c.json({ ...(await planInputs(deps.db, today())), kinds: PROJECTION_KINDS }));

  app.patch("/api/plan/profile", async (c) => c.json(await setPlanProfile(deps, (await readJson(c.req.raw)) as never)));

  app.post("/api/plan/run", async (c) => {
    const body = await readJson(c.req.raw);
    const kind = body.kind as ProjectionKind;
    if (!PROJECTION_KINDS.includes(kind)) return c.json({ error: `kind must be one of ${PROJECTION_KINDS.join(", ")}` }, 400);
    const overrides = body.overrides && typeof body.overrides === "object" ? (body.overrides as Record<string, unknown>) : {};
    return c.json(await runProjection(deps.db, today(), kind, overrides, { seed: typeof body.seed === "number" ? body.seed : undefined }));
  });

  app.get("/api/scenarios", async (c) => c.json({ scenarios: await listScenarios(deps.db) }));

  app.post("/api/scenarios", async (c) => {
    const body = await readJson(c.req.raw);
    const kind = body.kind as ProjectionKind;
    if (typeof body.name !== "string" || !body.name.trim()) return c.json({ error: "name is required" }, 400);
    if (!PROJECTION_KINDS.includes(kind)) return c.json({ error: `kind must be one of ${PROJECTION_KINDS.join(", ")}` }, 400);
    const overrides = body.overrides && typeof body.overrides === "object" ? (body.overrides as Record<string, unknown>) : {};
    const run = await runProjection(deps.db, today(), kind, overrides);
    const id = typeof body.id === "string" ? body.id : undefined;
    return c.json({ ...(await saveScenario(deps, { name: body.name.trim(), projection: kind, overrides, result: run.result, id })), run });
  });

  app.delete("/api/scenarios/:id", async (c) => c.json(await deleteScenario(deps, c.req.param("id"))));

  app.get("/api/review", async (c) => {
    const tab = (c.req.query("tab") || "all") as ReviewTab;
    const recent = tab === "recent";
    const { rows } = await listTransactions(deps.db, { review: tab, limit: recent ? 15 : 200, sort: recent ? "reviewed" : "date" });
    const items = [];
    for (const transaction of rows) items.push({ transaction, history: await merchantHistory(deps.db, transaction) });
    return c.json({ counts: await reviewCounts(deps.db), items, always: await listAlwaysReview(deps.db) });
  });

  app.post("/api/review/always", async (c) => {
    const body = await readJson(c.req.raw);
    if (typeof body.key !== "string" || typeof body.on !== "boolean") return c.json({ error: "key and on are required" }, 400);
    const label = typeof body.label === "string" ? body.label : body.key;
    return c.json({ always: await setAlwaysReview(deps.db, body.key, label, body.on) });
  });

  // The advisor's office: Needs you, findings, briefs, About me, Dan's notes, runs.
  app.get("/api/advisor", async (c) => c.json(await advisorView(deps.db, deps.now())));

  app.post("/api/advisor/notes", async (c) => {
    const body = await readJson(c.req.raw);
    return c.json({ note: await addNote(deps, body) });
  });

  app.patch("/api/advisor/findings/:id", async (c) => {
    const body = await readJson(c.req.raw);
    return c.json(await updateFinding(deps, c.req.param("id"), body, { actor: "user", tool: "dashboard" }));
  });

  app.post("/api/advisor/facts", async (c) => {
    const body = await readJson(c.req.raw);
    return c.json(await remember(deps, body, { actor: "user", tool: "dashboard" }));
  });

  app.get("/api/budgets", async (c) => {
    const month = c.req.query("month") || monthOf(today());
    if (!/^\d{4}-\d{2}$/.test(month)) return c.json({ error: "month must look like 2026-11" }, 400);
    return c.json(await budgetStatus(deps.db, month, today()));
  });

  app.post("/api/budgets", async (c) => {
    const body = await readJson(c.req.raw);
    if (typeof body.category_id !== "string") return c.json({ error: "category_id is required" }, 400);
    const month = typeof body.month === "string" ? body.month : null;
    const amount = typeof body.amount_cents === "number" ? body.amount_cents : null;
    const rollover = typeof body.rollover === "boolean" ? body.rollover : undefined;
    const clearMonth = typeof body.clear_month === "string" ? body.clear_month : undefined;
    return c.json(await setBudget(deps, { category_id: body.category_id, month, amount_cents: amount, rollover, clear_month: clearMonth }));
  });

  app.get("/api/recurring", async (c) => {
    const series = await listRecurring(deps.db, today());
    const bills = await currentBills(deps.db, today());
    return c.json({ today: today(), series, upcoming: withBills(upcomingCharges(series, today(), 30), bills, today()), bills });
  });

  app.delete("/api/bills/:id", async (c) => {
    const r = await removeBill(deps, c.req.param("id"), { tool: "dashboard" });
    await refreshAlerts(deps);
    return c.json(r);
  });

  app.get("/api/recurring/:id/charges", async (c) => c.json({ charges: await seriesCharges(deps.db, c.req.param("id")) }));

  app.patch("/api/recurring/:id", async (c) => {
    const body = await readJson(c.req.raw);
    const patch: RecurringPatch = {};
    if (typeof body.status === "string") patch.status = body.status as RecurringPatch["status"];
    if (typeof body.is_subscription === "boolean") patch.is_subscription = body.is_subscription;
    return c.json(await updateRecurring(deps, c.req.param("id"), patch));
  });

  app.get("/api/alerts", async (c) => c.json({ alerts: await listAlerts(deps.db, { includeDismissed: c.req.query("all") === "1" }) }));

  app.post("/api/alerts/dismiss", async (c) => {
    const body = await readJson(c.req.raw);
    const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === "string") : [];
    if (ids.length === 0) return c.json({ error: "ids is required" }, 400);
    return c.json(await dismissAlerts(deps, ids));
  });

  app.get("/api/digest", async (c) => c.json(await weeklyDigest(deps.db, today())));

  app.get("/api/imports", async (c) => c.json(await importStatus(deps)));

  app.post("/api/imports/upload", async (c) => {
    if (Number(c.req.header("content-length") ?? 0) > 25 * 1024 * 1024) {
      return c.json({ error: "Files must be under 20 MB" }, 413);
    }
    const form = await c.req.parseBody({ all: true });
    const field = form.files ?? form.file;
    const list = (Array.isArray(field) ? field : [field]).filter((f): f is File => f instanceof File);
    if (list.length === 0) return c.json({ error: "No files were attached" }, 400);
    const files: InboxFile[] = [];
    for (const f of list) files.push({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) });
    return c.json({ outcomes: await uploadFiles(deps, files) });
  });

  app.post("/api/imports/process", async (c) => c.json({ outcomes: await processInbox(deps) }));

  app.post("/api/imports/assign", async (c) => {
    const body = await readJson(c.req.raw);
    const key = typeof body.key === "string" ? body.key : "";
    let choice: AccountChoice;
    if (typeof body.account_id === "string") choice = { account_id: body.account_id };
    else if (body.create && typeof body.create === "object") choice = { create: body.create as never };
    else return c.json({ error: "account_id or create is required" }, 400);
    const accountId = await assignImportAccount(deps, key, choice);
    return c.json({ account_id: accountId, outcomes: deps.inbox ? await processInbox(deps) : [] });
  });

  app.post("/api/imports/discard", async (c) => {
    const body = await readJson(c.req.raw);
    if (typeof body.name !== "string") return c.json({ error: "name is required" }, 400);
    await discardInboxFile(deps, body.name);
    return c.json({ ok: true });
  });

  app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));

  return app;
}

/** The gift fields a page may send, each only when it has the right type. */
function giftBody(body: Record<string, unknown>): GiftInput {
  const out: Record<string, unknown> = {};
  for (const k of ["person_name", "charity", "date"]) if (typeof body[k] === "string") out[k] = body[k];
  for (const k of ["ein", "transaction_id", "document_id", "note"]) if (typeof body[k] === "string" || body[k] === null) out[k] = body[k];
  if (typeof body.amount_cents === "number") out.amount_cents = body.amount_cents;
  if (body.remove === true) out.remove = true;
  return out as GiftInput;
}

async function readJson(req: Request): Promise<Record<string, unknown>> {
  try {
    const body = await req.json();
    return body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
