/**
 * How advice turned out (docs/PLAN.md section 13, M10, F11): what the owner
 * said to a finding and why, and what came of it. Every column is optional, so
 * findings from before stay valid; one already answered gets the day it last
 * changed. `decided_at` and `checked_at` are days.
 */
export const findingOutcomes = `
ALTER TABLE findings ADD COLUMN answer TEXT;
ALTER TABLE findings ADD COLUMN answer_reason TEXT;
ALTER TABLE findings ADD COLUMN decided_at TEXT;
ALTER TABLE findings ADD COLUMN outcome TEXT CHECK (outcome IN ('worked', 'did_not_work', 'not_needed', 'wrong', 'stale'));
ALTER TABLE findings ADD COLUMN outcome_value_cents INTEGER;
ALTER TABLE findings ADD COLUMN checked_at TEXT;
ALTER TABLE findings ADD COLUMN check_note TEXT;
UPDATE findings SET decided_at = substr(updated_at, 1, 10) WHERE status IN ('accepted', 'done', 'dismissed');
`;
