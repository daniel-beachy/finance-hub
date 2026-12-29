import type { FindingKind, Priority } from "../advisor.ts";
import type { SqlDriver } from "../db/driver.ts";

/** One thing a watcher sees, before it is stored as a finding. */
export interface Watched {
  /**
   * Names what it's about, for good: the same benefit year or renewal gives the
   * same key on every run, so it is raised once and an answer sticks.
   */
  key: string;
  kind: FindingKind;
  title: string;
  /** Why it matters. No "in 12 days": wording that changes daily is noise. */
  detail: string;
  /** What to do, and by when. */
  action: string;
  /** How sure it is, and why. */
  sure: string;
  /** The numbers behind it. */
  math?: Record<string, unknown>;
  /** Where the facts and the rule came from. A tax rule names its IRS source. */
  sources: string[];
  priority: Priority;
  due_on: string | null;
  /** What's at stake, when it can be put in money. */
  value_cents: number | null;
  /** Keys of the alerts this stands in for, so the same thing never shows twice. */
  replaces?: string[];
}

export interface WatchResult {
  findings: Watched[];
  /** What it couldn't watch and why, such as a tax year with no figures on file. */
  gaps?: string[];
  /** Keys of alerts it knows to be wrong or old news, with no finding in their place. */
  quiet?: string[];
}

/**
 * A detector reads the data and says what is worth raising today. It writes
 * nothing; `refreshFindings` stores what it returns and takes away what it no
 * longer returns.
 */
export interface Detector {
  name: string;
  detect(db: SqlDriver, today: string): Promise<WatchResult>;
}
