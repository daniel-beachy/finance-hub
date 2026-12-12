/**
 * A benefit year that doesn't start on January 1, such as a credit card's
 * annual travel credit that renews on the card's anniversary. `resets_on` is
 * the month and day ("04-25"); with period `calendar_year` the benefit's year
 * then runs from that day to the day before it a year later.
 */
export const benefitResetsOn = `
ALTER TABLE benefits ADD COLUMN resets_on TEXT;
`;
