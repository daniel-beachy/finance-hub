/**
 * Review becomes a conversation between Dan and Claude (2026-12-11).
 *
 * - `claude_note`: what Claude says about a transaction: a question for Dan,
 *   or what it did. Dan's own words stay in `note`.
 * - `for_claude_at`: Dan answered in Review and handed it to Claude to file
 *   (category, cleanup, follow-ups). Claude clears it once it has.
 *
 * Notes the weekly run wrote ("Weekly run: ...") move to `claude_note`, and
 * anything Dan typed around them stays in `note`.
 */
export const reviewHandoff = `
ALTER TABLE transactions ADD COLUMN claude_note TEXT;
ALTER TABLE transactions ADD COLUMN for_claude_at TEXT;

UPDATE transactions
SET claude_note = trim(substr(note, instr(note, 'Weekly run:') + length('Weekly run:'))),
    note = NULLIF(trim(substr(note, 1, instr(note, 'Weekly run:') - 1)), '')
WHERE instr(note, 'Weekly run:') > 0;

CREATE INDEX transactions_for_claude ON transactions(for_claude_at) WHERE for_claude_at IS NOT NULL;
`;
