/**
 * The advisor's memory (docs/PLAN.md section 13, M10). Agents remember through
 * the database, not chat history:
 * - `facts`: what the hub knows that no feed holds (Dan's preferences and routines, merchant facts).
 * - `findings`: things worth Dan's or an agent's attention, keyed so each is raised once.
 * - `agent_runs`: every Claude run, its cursors and usage. Old review runs are copied in.
 * - `briefs`: the morning and weekly briefs.
 * - `hub_notes`: what Dan typed in "Tell the hub", until a run handles it.
 */
export const advisor = `
CREATE TABLE facts (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('preference', 'routine', 'merchant', 'account', 'person', 'goal', 'other')),
  subject TEXT NOT NULL,
  value TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('dan_said', 'mail', 'calendar', 'document', 'learned')),
  source_ref TEXT,
  confirmed INTEGER NOT NULL DEFAULT 0,
  valid_until TEXT,
  retired_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX facts_live ON facts(kind) WHERE retired_at IS NULL;

CREATE TABLE findings (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT,
  action TEXT,
  math TEXT,
  sources TEXT,
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  due_on TEXT,
  owner TEXT NOT NULL DEFAULT 'dan' CHECK (owner IN ('dan', 'agent')),
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'briefed', 'accepted', 'done', 'dismissed', 'snoozed')),
  snoozed_until TEXT,
  value_cents INTEGER,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX findings_open ON findings(status, priority);

CREATE TABLE agent_runs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'quiet', 'failed')),
  trigger TEXT,
  model TEXT,
  session_link TEXT,
  cursors TEXT NOT NULL DEFAULT '{}',
  usage_start_pct REAL,
  usage_end_pct REAL,
  counts TEXT NOT NULL DEFAULT '{}',
  batch_ids TEXT NOT NULL DEFAULT '[]',
  summary TEXT
);
CREATE INDEX agent_runs_started ON agent_runs(kind, started_at);
INSERT INTO agent_runs (id, kind, started_at, finished_at, status, trigger, counts, batch_ids, summary)
  SELECT id, 'review', started_at, finished_at, 'ok', trigger,
    '{"queue_after":' || queue_after || ',"categorized":' || categorized || ',"reviewed":' || reviewed
      || ',"flagged":' || flagged || ',"rules_created":' || rules_created || '}',
    batch_ids, summary
  FROM review_runs;

CREATE TABLE briefs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('morning', 'weekly')),
  date TEXT NOT NULL,
  text TEXT NOT NULL,
  finding_ids TEXT NOT NULL DEFAULT '[]',
  run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  UNIQUE (kind, date)
);

CREATE TABLE hub_notes (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  handled_at TEXT,
  run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL,
  reply TEXT
);
`;
