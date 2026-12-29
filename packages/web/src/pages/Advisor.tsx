import type { AdviceScorecard, AgentRun, Answered, Brief, BriefDecision, Fact, Finding, HubNote, NeedsYouItem, UsageSummary } from "@finance-hub/core";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Link } from "react-router";
import { api, DEMO } from "../api.ts";
import { Card, Empty, ErrorNote, PageHeader } from "../components/Shell.tsx";
import { localDay, money, shortDate } from "../lib/format.ts";
import { useEdit, useGet } from "../lib/hooks.ts";

interface AdvisorData {
  today: string;
  needs_you: NeedsYouItem[];
  brief: BriefDecision;
  findings: Finding[];
  answers: Answered[];
  scorecard: AdviceScorecard;
  not_watched: string[];
  briefs: Brief[];
  facts: Fact[];
  notes: HubNote[];
  runs: (AgentRun & { usage_pct: number | null })[];
  usage: UsageSummary;
}

/** Needs you shows this many until "Show all". */
const NEEDS_SHOWN = 7;
const PRIORITY_LABEL: Record<string, string> = { urgent: "Urgent", high: "Important", normal: "", low: "" };
const KIND_LABEL: Record<string, string> = {
  preference: "Preferences",
  routine: "Routines",
  goal: "Goals",
  merchant: "Merchants",
  account: "Accounts",
  person: "People",
  other: "Other",
};
const RUN_LABEL: Record<string, string> = { morning: "Morning", weekly: "Weekly", monthly: "Tax and planning", research: "Research", fetch: "Fetch", review: "Review" };

/** Answered findings listed until "Show all". */
const ANSWERS_SHOWN = 5;
const ANSWER_LABEL: Record<string, string> = { accepted: "Accepted", done: "Done", dismissed: "Dismissed" };
const OUTCOME_LABEL: Record<string, string> = {
  worked: "Worked",
  did_not_work: "Didn't work",
  not_needed: "Wasn't needed",
  wrong: "Was wrong",
  stale: "Was out of date",
};

/** A brief's Markdown, just enough of it: headings, lists, bold. Rendered as text, never as HTML. */
function Md({ text }: { text: string }) {
  const bold = (line: string): ReactNode[] =>
    line.split(/(\*\*[^*]+\*\*)/g).map((part, i) =>
      // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one fixed line
      part.startsWith("**") && part.endsWith("**") ? <strong key={i}>{part.slice(2, -2)}</strong> : part,
    );
  const blocks: ReactNode[] = [];
  let list: string[] = [];
  const flush = () => {
    if (list.length) {
      blocks.push(
        <ul key={blocks.length} className="my-1.5 list-disc space-y-1 pl-5">
          {list.map((l, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: lines of a saved brief never reorder
            <li key={i}>{bold(l)}</li>
          ))}
        </ul>,
      );
      list = [];
    }
  };
  for (const raw of text.split("\n")) {
    const line = raw.trimEnd();
    const item = line.match(/^\s*[-*]\s+(.*)$/);
    if (item) {
      list.push(item[1]!);
      continue;
    }
    flush();
    if (!line.trim()) continue;
    const heading = line.match(/^#{1,4}\s+(.*)$/);
    blocks.push(
      heading ? (
        <h3 key={blocks.length} className="eyebrow mt-3 first:mt-0">
          {heading[1]}
        </h3>
      ) : (
        <p key={blocks.length} className="my-1.5">
          {bold(line)}
        </p>
      ),
    );
  }
  flush();
  return <div className="text-[13.5px] leading-relaxed">{blocks}</div>;
}

function plusDays(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function Advisor() {
  const { data, error } = useGet<AdvisorData>("/api/advisor");
  const edit = useEdit();
  const client = useQueryClient();
  const [note, setNote] = useState("");
  const [shownBrief, setShownBrief] = useState<string | null>(null);
  const [allNeeds, setAllNeeds] = useState(false);
  const tell = useMutation({
    mutationFn: (text: string) => api<{ note: HubNote }>("/api/advisor/notes", { text }),
    onSuccess: () => setNote(""),
    onSettled: () => client.invalidateQueries(),
  });

  if (error) return <ErrorNote error={error} />;
  if (!data) return <PageHeader title="Advisor" sub="Loading…" />;
  const { today } = data;
  const brief = data.briefs.find((b) => b.id === shownBrief) ?? data.briefs[0];
  const setFinding = (f: Finding, body: Record<string, unknown>, message: string) =>
    edit.mutate({ path: `/api/advisor/findings/${f.id}`, body, method: "PATCH", message });
  const facts = Object.entries(
    data.facts.reduce<Record<string, Fact[]>>((acc, f) => {
      acc[f.kind] = [...(acc[f.kind] ?? []), f];
      return acc;
    }, {}),
  );
  const pending = data.notes.filter((n) => !n.handled_at);
  const answered = data.notes.filter((n) => n.handled_at).slice(0, 5);

  return (
    <>
      <PageHeader
        title="Advisor"
        sub={data.needs_you.length ? `${data.needs_you.length} thing${data.needs_you.length === 1 ? "" : "s"} waiting on you` : "Nothing waiting on you"}
      />

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <Card title="Needs you" action={data.brief.urgent.length ? <span className="text-alert">{data.brief.urgent.length} urgent</span> : undefined}>
          {data.needs_you.length === 0 ? (
            <Empty>All clear. The advisor will raise anything that comes up.</Empty>
          ) : (
            <ul className="mt-1.5">
              {(allNeeds ? data.needs_you : data.needs_you.slice(0, NEEDS_SHOWN)).map((i) => (
                <li key={i.id} className="border-t border-line-soft px-4 py-2.5 first:border-t-0">
                  <div className="flex items-start justify-between gap-3">
                    {i.source === "finding" ? (
                      <a href={`#${i.id.replace(":", "-")}`} className="min-w-0 font-medium hover:underline">
                        {i.title}
                      </a>
                    ) : (
                      <Link to={i.link} className="min-w-0 font-medium hover:underline">
                        {i.title}
                      </Link>
                    )}
                    <span className="flex shrink-0 items-center gap-1.5">
                      {PRIORITY_LABEL[i.priority] && <span className={`chip ${i.priority === "urgent" ? "!border-alert !text-alert" : ""}`}>{PRIORITY_LABEL[i.priority]}</span>}
                      {i.due_on && <span className="chip">by {shortDate(i.due_on, today)}</span>}
                    </span>
                  </div>
                  {/* A finding's detail is in Findings below. */}
                  {i.source !== "finding" && (i.why || i.action) && <p className="mt-0.5 text-[13px] text-muted">{[i.why, i.action].filter(Boolean).join(" ")}</p>}
                </li>
              ))}
              {data.needs_you.length > NEEDS_SHOWN && (
                <li className="border-t border-line-soft px-4 py-2">
                  <button type="button" className="min-h-8 text-[13px] text-accent hover:underline" aria-expanded={allNeeds} onClick={() => setAllNeeds((v) => !v)}>
                    {allNeeds ? "Show fewer" : `Show all ${data.needs_you.length}`}
                  </button>
                </li>
              )}
            </ul>
          )}
        </Card>

        <Card
          title={brief ? `${brief.kind === "weekly" ? "Weekly" : "Morning"} brief · ${shortDate(brief.date, today)}` : "Brief"}
          action={
            data.briefs.length > 1 ? (
              <select
                className="field !w-auto min-h-8 !py-1 text-xs"
                aria-label="Show an earlier brief"
                value={brief?.id ?? ""}
                onChange={(e) => setShownBrief(e.target.value)}
              >
                {data.briefs.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.kind === "weekly" ? "Weekly" : "Morning"} · {shortDate(b.date, today)}
                  </option>
                ))}
              </select>
            ) : undefined
          }
        >
          <div className="px-4 pt-1.5 pb-4">
            {brief ? (
              <Md text={brief.text} />
            ) : (
              <p className="py-4 text-center text-[13px] text-muted">
                No briefs yet. The morning run writes one only on days something needs you; the weekly one comes on Sundays.
              </p>
            )}
          </div>
        </Card>
      </div>

      <Card title="Findings" action={`${data.findings.length} open`} className="mt-4">
        {data.findings.length === 0 ? (
          <Empty>No open findings.</Empty>
        ) : (
          <ul className="mt-1.5">
            {data.findings.map((f) => (
              <li key={f.id} id={`finding-${f.id}`} className="scroll-mt-4 border-t border-line-soft px-4 py-3 transition-colors first:border-t-0 target:bg-accent-wash">
                <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
                  <div className="min-w-0">
                    <span className="font-medium">{f.title}</span>
                    {f.owner === "agent" && <span className="chip ml-2">Claude's to do</span>}
                    {f.status === "new" && <span className="chip ml-2 !border-accent !text-accent">New</span>}
                  </div>
                  <span className="flex shrink-0 items-center gap-1.5 text-[13px] text-muted">
                    {f.value_cents !== null && <span className="num text-ink">{money(f.value_cents, { whole: true })}</span>}
                    {f.due_on && <span>by {shortDate(f.due_on, today)}</span>}
                  </span>
                </div>
                {f.detail && <p className="mt-1 text-[13px] text-muted">{f.detail}</p>}
                {f.action && <p className="mt-1 text-[13px]">{f.action}</p>}
                {typeof f.math?.sure === "string" && <p className="mt-1 text-xs text-faint">How sure: {f.math.sure}</p>}
                {f.sources.length > 0 && <p className="mt-1 text-xs text-faint">From: {f.sources.join("; ")}</p>}
                <div className="mt-2 flex flex-wrap gap-2">
                  <button type="button" className="btn" onClick={() => setFinding(f, { status: "done" }, "Marked done")}>
                    Done
                  </button>
                  <button type="button" className="btn" onClick={() => setFinding(f, { status: "snoozed", snoozed_until: plusDays(today, 7) }, "Snoozed for a week")}>
                    Snooze a week
                  </button>
                  <button type="button" className="btn" onClick={() => setFinding(f, { status: "dismissed" }, "Dismissed")}>
                    Dismiss
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
        {data.not_watched.length > 0 && <p className="border-t border-line-soft px-4 py-2.5 text-xs text-faint">Not watched yet: {data.not_watched.join(" ")}</p>}
      </Card>

      {data.scorecard.raised > 0 && <Scorecard card={data.scorecard} answers={data.answers} today={today} />}

      <div className="mt-4 grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <Card title="About me">
          <form
            className="flex gap-2 px-4 pt-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (note.trim()) tell.mutate(note.trim());
            }}
          >
            <input
              className="field min-w-0 flex-1"
              placeholder={DEMO ? "Tell the hub (off in the demo)" : "Tell the hub: a routine, a preference, a question"}
              aria-label="Tell the hub"
              value={note}
              maxLength={4000}
              disabled={DEMO}
              onChange={(e) => setNote(e.target.value)}
            />
            <button type="submit" className="btn btn-primary" disabled={DEMO || !note.trim() || tell.isPending}>
              Tell
            </button>
          </form>
          {tell.error && (
            <div className="px-4 pt-2">
              <ErrorNote error={tell.error} />
            </div>
          )}
          {(pending.length > 0 || answered.length > 0) && (
            <ul className="mt-2 px-4 text-[13px]">
              {pending.map((n) => (
                <li key={n.id} className="py-1 text-muted">
                  “{n.text}” <span className="text-faint">· waiting for the next run</span>
                </li>
              ))}
              {answered.map((n) => (
                <li key={n.id} className="py-1 text-muted">
                  “{n.text}” <span className="text-faint">· {n.reply ?? "handled"}</span>
                </li>
              ))}
            </ul>
          )}
          {facts.length === 0 ? (
            <Empty>Nothing yet. What you tell the hub, and what the advisor learns, shows up here.</Empty>
          ) : (
            <div className="px-4 pt-2 pb-3">
              {facts.map(([kind, list]) => (
                <div key={kind} className="mt-2">
                  <h3 className="eyebrow">{KIND_LABEL[kind] ?? kind}</h3>
                  <ul>
                    {list.map((f) => (
                      <li key={f.id} className="flex flex-col gap-x-3 border-t border-line-soft py-1.5 text-[13px] first:border-t-0 sm:flex-row sm:items-start sm:justify-between">
                        <span className="min-w-0">
                          <span className="font-medium">{f.subject}:</span> {f.value}
                          {!f.confirmed && <span className="text-faint"> · learned, not confirmed</span>}
                        </span>
                        <span className="-ml-2 flex shrink-0 gap-1 sm:ml-0">
                          {!f.confirmed && (
                            <button
                              type="button"
                              className="min-h-8 rounded px-2 text-xs text-muted hover:bg-raised hover:text-ink"
                              onClick={() => edit.mutate({ path: "/api/advisor/facts", body: { id: f.id, confirmed: true }, message: "Confirmed" })}
                            >
                              Confirm
                            </button>
                          )}
                          <button
                            type="button"
                            className="min-h-8 rounded px-2 text-xs text-muted hover:bg-raised hover:text-ink"
                            onClick={() => edit.mutate({ path: "/api/advisor/facts", body: { id: f.id, retire: true }, message: `Removed ${f.subject}` })}
                          >
                            Remove
                          </button>
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </Card>

        <Card title="Recent runs" action={data.usage.runs ? `This week: ${data.usage.pct}% of the limit` : undefined}>
          {data.runs.length === 0 ? (
            <Empty>No advisor runs yet.</Empty>
          ) : (
            <ul className="mt-1.5">
              {data.runs.slice(0, 10).map((r) => (
                <li key={r.id} className="border-t border-line-soft px-4 py-2 text-[13px] first:border-t-0">
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="font-medium">
                      {RUN_LABEL[r.kind] ?? r.kind}
                      <span className="font-normal text-muted"> · {shortDate(localDay(r.started_at), today)}</span>
                    </span>
                    <span className="num shrink-0 text-muted">
                      {r.status === "running" ? "running" : r.status === "failed" ? "failed" : r.usage_pct !== null ? `${r.usage_pct}%` : r.status === "quiet" ? "quiet" : ""}
                    </span>
                  </div>
                  {r.summary && <p className="mt-0.5 line-clamp-2 text-muted">{r.summary}</p>}
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </>
  );
}

/** How the past year's advice turned out, and the answers behind it. */
function Scorecard({ card, answers, today }: { card: AdviceScorecard; answers: Answered[]; today: string }) {
  const [all, setAll] = useState(false);
  const known = card.accepted_known;
  const stats: [label: string, value: string, note?: string][] = [
    ["Raised", `${card.raised}`, [card.open && `${card.open} open`, card.went_away && `${card.went_away} settled by ${card.went_away === 1 ? "itself" : "themselves"}`].filter(Boolean).join(", ")],
    ["Accepted", `${card.accepted}`],
    ["Dismissed", `${card.dismissed}`],
    ["Wrong or outdated", `${card.wrong + card.stale}`],
    [
      "Came to",
      known.count > known.without_value ? money(known.value_cents, { whole: true }) : "Not known",
      known.count > known.without_value ? `${known.count - known.without_value} accepted with a known worth${known.estimated_cents ? `, estimated at ${money(known.estimated_cents, { whole: true })}` : ""}` : "",
    ],
    ["Checked", card.checked_share === null ? "None" : `${Math.round(card.checked_share * 100)}%`, `${card.checked} of ${card.raised}`],
  ];
  return (
    <Card title="How advice turned out" action="Past year" className="mt-4">
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 px-4 pt-2.5 pb-3.5 sm:grid-cols-3 lg:grid-cols-6">
        {stats.map(([label, value, note]) => (
          <div key={label} className="min-w-0">
            <dt className="text-xs text-muted">{label}</dt>
            <dd className="num text-lg">{value}</dd>
            {note && <dd className="text-xs text-faint">{note}</dd>}
          </div>
        ))}
      </dl>
      {answers.length > 0 && (
        <ul>
          {(all ? answers : answers.slice(0, ANSWERS_SHOWN)).map((a) => (
            <AnswerRow key={a.id} a={a} today={today} />
          ))}
          {answers.length > ANSWERS_SHOWN && (
            <li className="border-t border-line-soft px-4 py-2">
              <button type="button" className="min-h-8 text-[13px] text-accent hover:underline" aria-expanded={all} onClick={() => setAll((v) => !v)}>
                {all ? "Show fewer" : `Show all ${answers.length}`}
              </button>
            </li>
          )}
        </ul>
      )}
    </Card>
  );
}

/** One answered finding: what was said to it, and a choice for what came of it. */
function AnswerRow({ a, today }: { a: Answered; today: string }) {
  const edit = useEdit();
  const [why, setWhy] = useState<string | null>(null);
  const save = (body: Record<string, unknown>, message: string) => edit.mutate({ path: `/api/advisor/findings/${a.id}`, body, method: "PATCH", message });
  const worth = a.outcome_value_cents === null ? "" : ` It came to ${money(a.outcome_value_cents, { whole: true })}.`;
  return (
    <li className="border-t border-line-soft px-4 py-2.5 text-[13px]">
      <div className="flex flex-col gap-x-4 gap-y-1.5 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <p className="font-medium">{a.title}</p>
          <p className="text-muted">
            {ANSWER_LABEL[a.status] ?? a.status} {shortDate(a.decided_at, today)}
            {a.answer && <> · “{a.answer}”</>}
            {a.answer_reason && <> · {a.answer_reason}</>}
          </p>
          {(a.check_note || worth) && (
            <p className="text-xs text-faint">
              {a.checked_at && `Checked ${shortDate(a.checked_at, today)}: `}
              {a.check_note}
              {worth}
            </p>
          )}
          {why === null
            ? !a.answer &&
              !a.answer_reason && (
                <button type="button" className="min-h-8 text-xs text-accent hover:underline" onClick={() => setWhy("")}>
                  Say why
                </button>
              )
            : null}
          {why !== null && (
            <form
              className="mt-1.5 flex gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (why.trim()) save({ answer: why.trim() }, "Saved why");
                setWhy(null);
              }}
            >
              <input
                // biome-ignore lint/a11y/noAutofocus: the field opens because its button was pressed
                autoFocus
                className="field min-w-0 flex-1"
                aria-label={`Why: ${a.title}`}
                placeholder="So it isn't suggested again"
                value={why}
                maxLength={1000}
                onChange={(e) => setWhy(e.target.value)}
              />
              <button type="submit" className="btn">
                Save
              </button>
            </form>
          )}
        </div>
        <select
          className="field min-h-8 shrink-0 !py-1 text-xs sm:!w-auto"
          aria-label={`How it turned out: ${a.title}`}
          value={a.outcome ?? ""}
          disabled={edit.isPending}
          onChange={(e) => save({ outcome: e.target.value || null }, "Outcome saved")}
        >
          <option value="">How did it turn out?</option>
          {Object.entries(OUTCOME_LABEL).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </div>
    </li>
  );
}
