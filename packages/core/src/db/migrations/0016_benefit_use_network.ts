/**
 * Whether a benefit use was out of network. A vision allowance pays less out
 * of network (for example $350 of a $500 allowance), so what's left depends on
 * where the rest is spent. Uses recorded before this column say so in the note.
 */
export const benefitUseNetwork = `
ALTER TABLE benefit_uses ADD COLUMN out_of_network INTEGER NOT NULL DEFAULT 0;
UPDATE benefit_uses SET out_of_network = 1
WHERE lower(COALESCE(note, '')) LIKE '%out of network%' OR lower(COALESCE(note, '')) LIKE '%out-of-network%';
`;
