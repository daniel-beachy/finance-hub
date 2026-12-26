/**
 * When Claude last looked at how a transaction was filed, and the category it
 * saw. Rules, merchant memory, the bank feed's label and transfer pairing file most
 * charges without anyone reading them; the daily run reads every one of those.
 * A category that changes afterwards no longer matches `checked_category_id`,
 * so the transaction waits to be checked again.
 */
export const agentCheck = `
ALTER TABLE transactions ADD COLUMN checked_at TEXT;
ALTER TABLE transactions ADD COLUMN checked_category_id TEXT;
`;
