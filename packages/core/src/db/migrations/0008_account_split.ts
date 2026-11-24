/**
 * After M7, from Dan's first look at real data.
 *
 * - `accounts.hidden` keeps an account out of lists and pickers (an empty
 *   BrokerageLink, say). Hiding is about the screen only; whether it counts
 *   toward net worth is still `include_in_net_worth`.
 * - `accounts.tax_split` holds how one balance divides across tax
 *   treatments, for a 401(k) with both Roth and pre-tax money: JSON
 *   `{ "as_of": "YYYY-MM-DD", "parts": { "roth": cents, "traditional": cents } }`,
 *   copied from the plan's "balance by source" page once a quarter. The live
 *   balance is divided in those proportions, so the split stays useful
 *   between updates.
 */
export const accountSplit = `
ALTER TABLE accounts ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN tax_split TEXT;
`;
