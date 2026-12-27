/**
 * Investment activity from a file can turn out to be activity the bank feed
 * sends too (its older history often comes in a later sync). Those file rows
 * are soft-deleted, as transactions are, so nothing is lost for good.
 */
export const investmentRemoved = `
ALTER TABLE investment_transactions ADD COLUMN removed_at TEXT;
`;
