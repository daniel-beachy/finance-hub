import { existsSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { join } from "node:path";
import { type CoreDeps, localDate, type SyncResult, syncConnection } from "@finance-hub/core";
import type { DataPaths } from "./paths.ts";

/**
 * The scheduled sync, made for a laptop. launchd starts `fh sync --trigger
 * schedule` at 06:30 and then every hour. Each run syncs only connections
 * that haven't had a good sync since this morning's 06:00, so most hourly
 * runs do nothing and touch no network. A Mac that wakes at 06:30 with
 * Wi-Fi still coming up gets a couple of minutes to find the network, one
 * retry per connection, and the next hour if that isn't enough. With no bank
 * linked at all, the first run of the day reads the inbox and backs up.
 */

export const DAY_STARTS_AT_HOUR = 6;

/** The most recent 06:00 local time at or before `now`: a good sync after it counts for today. */
export function dueCutoff(now: Date, hour = DAY_STARTS_AT_HOUR): Date {
  const cutoff = new Date(now);
  cutoff.setHours(hour, 0, 0, 0);
  if (cutoff > now) cutoff.setDate(cutoff.getDate() - 1);
  return cutoff;
}

/** Connections whose last good sync is before the cutoff (or never). */
export async function dueConnections(deps: Pick<CoreDeps, "db" | "now">): Promise<{ id: string; institution_name: string }[]> {
  const cutoff = dueCutoff(deps.now()).toISOString();
  return deps.db.all(
    `SELECT id, institution_name FROM connections
     WHERE source = 'plaid' AND status != 'removed' AND (last_synced_at IS NULL OR last_synced_at < ?)
     ORDER BY created_at`,
    [cutoff],
  );
}

/**
 * Whether the inbox and the backup are waiting though no bank is: with only
 * files in use nothing is ever due to sync, so today's backup marks the day.
 */
export async function filesOnlyRunDue(deps: Pick<CoreDeps, "db" | "now">, paths: Pick<DataPaths, "backups">): Promise<boolean> {
  const now = deps.now();
  if (now.getHours() < DAY_STARTS_AT_HOUR || existsSync(join(paths.backups, `finance-${localDate(now)}.db`))) return false;
  const linked = await deps.db.all("SELECT 1 FROM connections WHERE source = 'plaid' AND status != 'removed' LIMIT 1");
  return linked.length === 0;
}

/** A failure that says the network wasn't there, not that Plaid or the bank refused. */
export function isNetworkError(r: Pick<SyncResult, "status" | "errorCode" | "errorMessage">): boolean {
  if (r.status !== "error" || r.errorCode !== "INTERNAL") return false;
  return /fetch failed|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENETUNREACH|network|socket/i.test(r.errorMessage ?? "");
}

export interface Waiter {
  resolve: (host: string) => Promise<unknown>;
  sleep: (ms: number) => Promise<void>;
}

const realWaiter: Waiter = {
  resolve: (host) => lookup(host),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/** Wait until `host` resolves: up to `tries` lookups, `gapMs` apart. */
export async function waitForNetwork(host: string, tries = 7, gapMs = 20_000, waiter: Waiter = realWaiter): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    try {
      await waiter.resolve(host);
      return true;
    } catch {
      if (i < tries - 1) await waiter.sleep(gapMs);
    }
  }
  return false;
}

/** Sync each connection; one that failed for want of network gets one more try after a pause. */
export async function syncWithRetry(
  deps: CoreDeps,
  ids: string[],
  options: { retryAfterMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<SyncResult[]> {
  const sleep = options.sleep ?? realWaiter.sleep;
  const results: SyncResult[] = [];
  for (const id of ids) results.push(await syncConnection(deps, id, "schedule"));
  const retry = results.map((r, i) => (isNetworkError(r) ? i : -1)).filter((i) => i >= 0);
  if (retry.length) {
    await sleep(options.retryAfterMs ?? 30_000);
    for (const i of retry) results[i] = await syncConnection(deps, ids[i]!, "schedule");
  }
  return results;
}
