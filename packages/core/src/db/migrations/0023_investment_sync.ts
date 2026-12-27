/**
 * What the bank feed last said about an investment account:
 *
 * - `investments_synced_at`: when its activity was last fetched. The next
 *   fetch starts a month before, however long ago that was; empty means the
 *   full history hasn't been asked for since this column was added.
 * - `positions_empty_on`: the day the feed last listed the account with
 *   nothing in it. Positions from that day or earlier are history. Empty
 *   while it holds something.
 */
export const investmentSync = `
ALTER TABLE accounts ADD COLUMN investments_synced_at TEXT;
ALTER TABLE accounts ADD COLUMN positions_empty_on TEXT;
`;
