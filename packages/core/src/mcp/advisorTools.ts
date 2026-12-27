import {
  advisorContext,
  FACT_KINDS,
  FACT_SOURCES,
  FINDING_KINDS,
  FINDING_OUTCOMES,
  FINDING_STATUSES,
  finishRun,
  handleNote,
  listFacts,
  listFindings,
  PRIORITIES,
  RUN_KINDS,
  RUN_STATUSES,
  type RunKind,
  remember,
  saveBrief,
  saveFinding,
  startRun,
  updateFinding,
} from "../advisor.ts";
import { adviceScorecard } from "../advisor/scorecard.ts";
import { uncheckedCount } from "../agentCheck.ts";
import { localDate } from "../deps.ts";
import { InvalidInput } from "../errors.ts";
import { day as dayOf } from "../util/fields.ts";
import { addDays } from "../util/money.ts";
import { PROMPTS } from "./prompts.ts";
import type { ToolDef } from "./tools.ts";

/**
 * The advisor's tools (docs/PLAN.md section 13, M10): how scheduled Claude runs read
 * their memory in one call and write back what they found, learned and told Dan.
 */

const object = (properties: Record<string, Record<string, unknown>>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const t = (description: string) => ({ type: "string", description });
const e = (values: readonly string[], description: string) => ({ type: "string", enum: [...values], description });
const day = (description: string) => ({ type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description });
const n = (description: string) => ({ type: "number", description });
const id = (a: Record<string, unknown>, key: string): string => {
  const v = a[key];
  if (typeof v !== "string" || !v) throw new InvalidInput(`${key} is required`);
  return v;
};

/** The runs a schedule can start. */
const ADVISOR_RUNS = ["advisor-morning", "advisor-weekly"];

export const ADVISOR_TOOLS: ToolDef[] = [
  {
    name: "run_instructions",
    description: "The step-by-step instructions for a scheduled advisor run (advisor-morning or advisor-weekly), the same text as the prompt of that name. A scheduled run calls this first and follows it.",
    inputSchema: object({ run: e(ADVISOR_RUNS, "Which run") }, ["run"]),
    readOnly: true,
    run: async (_ctx, a) => {
      const prompt = PROMPTS.find((p) => p.name === a.run && ADVISOR_RUNS.includes(p.name));
      if (!prompt) throw new InvalidInput(`run must be one of ${ADVISOR_RUNS.join(", ")}`);
      return { run: prompt.name, instructions: prompt.text({}) };
    },
  },
  {
    name: "advisor_context",
    description:
      "Start every advisor run here: everything the run needs in one call. Its last run of this kind (with cursors: where it stopped reading mail and the calendar), what changed since (new charges, documents, alerts), the Review counts, Needs you (everything waiting on Dan, most important first), brief (whether today needs a morning brief, why, and what is urgent enough for Mac Hub), open findings, recent_answers (findings Dan accepted, finished or dismissed in the last 90 days, with his words, his reason and what came of them: read these before you raise anything), not_watched (what the hub's own watchers couldn't check), facts (what the hub knows about Dan: preferences, routines, merchants), dans_notes (what he typed in Tell the hub, to handle this run) and this week's usage by run kind.",
    inputSchema: object({ run_kind: e(RUN_KINDS, "The kind of run asking: morning, weekly, monthly, research, fetch") }, ["run_kind"]),
    readOnly: true,
    run: async (ctx, a) => advisorContext(ctx.read, ctx.deps.now(), (a.run_kind as RunKind) ?? "morning"),
  },
  {
    name: "facts",
    description: "What the hub knows about Dan that no feed holds: preferences, routines, merchant and account facts, people, goals. Each has its source and whether Dan confirmed it.",
    inputSchema: object({ kind: e(FACT_KINDS, "Only this kind") }),
    readOnly: true,
    run: async (ctx, a) => ({ facts: await listFacts(ctx.read, { kind: a.kind as string | undefined, today: localDate(ctx.deps.now()) }) }),
  },
  {
    name: "remember",
    description:
      "Save something the hub should know from now on, change it, or retire it. kind: preference (how Dan likes things), routine (what he does regularly), merchant, account, person, goal, other. subject: a short label ('Payday', 'Gas card'). value: the fact in a sentence. source: dan_said (he told you, in a note or chat), mail, calendar, document, learned (you worked it out). Dan's own words are confirmed; anything you inferred stays unconfirmed until he agrees. valid_until for facts that expire. id with retire true takes one off the About me list. Check facts first and change an existing fact rather than adding a near-copy. Returns batch_id for undo.",
    inputSchema: object({
      id: t("To change or retire an existing fact"),
      kind: e(FACT_KINDS, "What sort of fact"),
      subject: t("Short label"),
      value: t("The fact, in a sentence"),
      source: e(FACT_SOURCES, "Where it came from"),
      source_ref: t("A pointer to the source: a Gmail link, a document id, a note id"),
      confirmed: { type: "boolean", description: "Dan confirmed it" },
      valid_until: day("The last day it holds, if it expires"),
      retire: { type: "boolean", description: "true to take it off the list" },
    }),
    readOnly: false,
    run: async (ctx, a) => remember(ctx.deps, a, { actor: "claude", tool: "remember" }),
  },
  {
    name: "save_finding",
    description:
      "Raise or refresh a finding: something worth Dan's attention (owner dan) or an agent's follow-up (owner agent). key is stable and unique, so the same thing is raised once (for example 'benefit:glasses:2026' or 'tax:hsa-room:2026'); saving the same key again updates it, and a finding Dan dismissed, finished or snoozed stays that way. A finding whose created_by starts with watcher is the hub's own and is rewritten from the data after every sync: add to it under a key of your own, or in the brief. kind: deadline, use_it_or_lose_it, tax, cash, spending, subscription, fraud, sync, document, idea, other. Give a one-line title, detail (why it matters), action (what to do), math (the numbers as an object), sources (documents, transactions, web pages), priority (urgent only for money at risk within days, possible fraud, a bill about to be missed or a bank not syncing), due_on and value_cents (what's at stake). These are estimates, not advice. If a new finding is about something Dan already answered under another key, it is saved and warning says what he answered (earlier_answers has the rows): unless something has changed, dismiss it again. Returns batch_id for undo.",
    inputSchema: object(
      {
        key: t("Stable unique key"),
        kind: e(FINDING_KINDS, "What sort of finding"),
        title: t("One line"),
        detail: t("Why it matters"),
        action: t("What to do, in one line"),
        math: { type: "object", description: "The numbers behind it" },
        sources: { type: "array", items: { type: "string" }, description: "Where it came from" },
        priority: e(PRIORITIES, "low, normal (default), high, urgent"),
        due_on: day("When it has to be dealt with"),
        owner: e(["dan", "agent"], "Who has to act (default dan)"),
        value_cents: { type: "integer", description: "What's at stake, in cents" },
        run_id: t("The run raising it (from start_run)"),
      },
      ["key", "kind", "title"],
    ),
    readOnly: false,
    run: async (ctx, a) => saveFinding(ctx.deps, a, { actor: "claude", tool: "save_finding" }),
  },
  {
    name: "update_finding",
    description:
      "Change a finding by id or key; a field left out stays as it was, and null clears it. status: accepted (Dan agreed, still to do), done, dismissed (only when Dan dismissed it or it's no longer true), snoozed (with snoozed_until), or new. When Dan says yes or no, record answer (his own words) and answer_reason (why, in a line): the next run reads them, so it doesn't repeat what he turned down. Later, when the data shows what came of it, record outcome: worked, did_not_work, not_needed (it took care of itself), wrong (the finding was mistaken) or stale (true once, out of date when raised); outcome_value_cents only if the data shows it, never the estimate again; and check_note, what you looked at. check_note alone means you looked and it's too early to tell. decided_at and checked_at default to today. Returns batch_id for undo.",
    inputSchema: object(
      {
        id: t("The finding's id or key"),
        status: e(FINDING_STATUSES, "The new status"),
        snoozed_until: day("Required to snooze"),
        answer: t("What Dan said, in his words"),
        answer_reason: t("Why, in a line"),
        decided_at: day("The day he decided, if not today"),
        outcome: e(FINDING_OUTCOMES, "What came of it"),
        outcome_value_cents: { type: "integer", minimum: 0, description: "What it turned out to be worth, in cents" },
        checked_at: day("The day someone looked, if not today"),
        check_note: t("What was looked at, and what it showed"),
      },
      ["id"],
    ),
    readOnly: false,
    run: async (ctx, a) => updateFinding(ctx.deps, id(a, "id"), a, { actor: "claude", tool: "update_finding" }),
  },
  {
    name: "advice_scorecard",
    description:
      "How the advice raised for Dan between two days turned out: how many findings were raised, accepted (done ones included), dismissed, still open or gone by themselves; how many proved wrong or stale; for accepted ones with a known outcome, what they turned out to be worth (accepted_known.value_cents) beside what was estimated for the same ones; and the share of all of them that anyone checked. Defaults to the last 365 days. A low checked_share means the rest says little yet.",
    inputSchema: object({ from: day("First day"), to: day("Last day, default today") }),
    readOnly: true,
    run: async (ctx, a) => {
      const to = a.to === undefined ? localDate(ctx.deps.now()) : dayOf(a.to, "to");
      return adviceScorecard(ctx.read, a.from === undefined ? addDays(to, -364) : dayOf(a.from, "from"), to);
    },
  },
  {
    name: "list_findings",
    description: "Findings: the open ones by default (new, briefed, accepted, and snoozed ones whose date has come), or all of them with all true.",
    inputSchema: object({ all: { type: "boolean", description: "Include done, dismissed and snoozed" }, owner: e(["dan", "agent"], "Only this owner") }),
    readOnly: true,
    run: async (ctx, a) => ({
      findings: await listFindings(ctx.read, localDate(ctx.deps.now()), { all: a.all === true, owner: a.owner as "dan" | "agent" | undefined }),
    }),
  },
  {
    name: "handle_note",
    description:
      "Mark one of Dan's Tell the hub notes handled, with a one-line reply he sees under it ('Saved: payday is the 15th and the last day'). Do what the note asks first: remember a fact, raise a finding, or answer it in the brief.",
    inputSchema: object({ id: t("The note's id (from advisor_context dans_notes)"), reply: t("One line on what you did"), run_id: t("This run") }, ["id"]),
    readOnly: false,
    run: async (ctx, a) => ({ note: await handleNote(ctx.deps, id(a, "id"), a) }),
  },
  {
    name: "start_run",
    description:
      "Record the start of an advisor run. kind: morning, weekly, monthly, research, fetch. usage_pct: the weekly plan limit used so far, in percent, from the app's usage tool (get_usage), so the run's cost is known. session_link: this session's claude:// link. Returns the run with its id for finish_run, save_finding and save_brief.",
    inputSchema: object(
      {
        kind: e(RUN_KINDS, "The run's kind"),
        trigger: t("What started it: schedule, dan, or a finding id"),
        model: t("The model this run uses"),
        session_link: t("This session's claude:// link"),
        usage_pct: n("Weekly limit used so far, in percent"),
      },
      ["kind"],
    ),
    readOnly: false,
    run: async (ctx, a) => ({ run: await startRun(ctx.deps, a) }),
  },
  {
    name: "finish_run",
    description:
      "Record the end of a run: status ok, quiet (nothing needed Dan) or failed; a short summary; usage_pct at the end; counts (numbers, such as filed: 4); cursors (text, such as gmail: the newest message time read), merged into the run's earlier cursors so the next run starts there; batch_ids of the changes it made. A morning or weekly run can't end ok or quiet while unchecked_transactions still lists any.",
    inputSchema: object(
      {
        run_id: t("From start_run"),
        status: e(
          RUN_STATUSES.filter((s) => s !== "running"),
          "How it ended",
        ),
        summary: t("A few sentences"),
        usage_pct: n("Weekly limit used at the end, in percent"),
        counts: { type: "object", description: "Numbers: what the run did" },
        cursors: { type: "object", description: "Text: where the run stopped reading each feed" },
        batch_ids: { type: "array", items: { type: "string" }, description: "Batches of changes it made" },
      },
      ["run_id"],
    ),
    readOnly: false,
    async run(ctx, a) {
      const run = (await ctx.deps.db.all<{ kind: string }>("SELECT kind FROM agent_runs WHERE id = ?", [id(a, "run_id")]))[0];
      const left = await uncheckedCount(ctx.deps.db);
      if (left && a.status !== "failed" && (run?.kind === "morning" || run?.kind === "weekly")) {
        throw new InvalidInput(
          `${left} ${left === 1 ? "transaction hasn't" : "transactions haven't"} been checked. Read them with unchecked_transactions, then finish. If you can't, finish with status failed and say why.`,
        );
      }
      return { run: await finishRun(ctx.deps, a), unchecked_transactions: left };
    },
  },
  {
    name: "save_brief",
    description:
      "Save today's morning or weekly brief for the Advisor page. text is Markdown: a short list of what needs Dan, each with one line on why and what to do; the weekly brief adds the week's money, what you noticed and what you want to dig into. finding_ids are the findings it carries (they become briefed). Write a morning brief only when advisor_context says one is needed. Saving again the same day replaces it.",
    inputSchema: object(
      {
        kind: e(["morning", "weekly"], "Which brief"),
        text: t("The brief, in Markdown"),
        finding_ids: { type: "array", items: { type: "string" }, description: "Findings it carries" },
        run_id: t("This run"),
        date: day("Defaults to today"),
      },
      ["kind", "text"],
    ),
    readOnly: false,
    run: async (ctx, a) => ({ brief: await saveBrief(ctx.deps, a) }),
  },
];
