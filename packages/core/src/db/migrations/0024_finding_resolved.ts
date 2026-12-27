/**
 * Findings the hub's own watchers raise (docs/PLAN.md section 13, M11) go away
 * when their reason does: the money was used, the renewal charged. `resolved_at`
 * is when a watcher last saw that. The row and its answer stay as history, and
 * the finding is open again if the reason comes back.
 */
export const findingResolved = `
ALTER TABLE findings ADD COLUMN resolved_at TEXT;
`;
