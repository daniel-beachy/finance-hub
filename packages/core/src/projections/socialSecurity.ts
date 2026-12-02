/**
 * A Social Security retirement estimate from an earnings record, the way SSA
 * figures one: wage-index past earnings, average the top 35 years (AIME), and
 * apply the bend-point formula (PIA), then adjust for the claiming age.
 *
 * Everything is in today's wage level: past earnings are indexed to the
 * latest national average wage index, future years repeat the latest year's
 * earnings (capped at the taxable maximum), and the bend points are the ones
 * that go with that wage index. Wages tend to outgrow prices, so in today's
 * prices this is a little low. Sources: ssa.gov/oact/cola (AWI.html,
 * bendpoints.html, cbb.html).
 */

/** National average wage index, by year. */
export const AWI: Record<number, number> = {
  1951: 2799.16, 1952: 2973.32, 1953: 3139.44, 1954: 3155.64, 1955: 3301.44, 1956: 3532.36, 1957: 3641.72, 1958: 3673.8, 1959: 3855.8,
  1960: 4007.12, 1961: 4086.76, 1962: 4291.4, 1963: 4396.64, 1964: 4576.32, 1965: 4658.72, 1966: 4938.36, 1967: 5213.44, 1968: 5571.76, 1969: 5893.76,
  1970: 6186.24, 1971: 6497.08, 1972: 7133.8, 1973: 7580.16, 1974: 8030.76, 1975: 8630.92, 1976: 9226.48, 1977: 9779.44, 1978: 10556.03, 1979: 11479.46,
  1980: 12513.46, 1981: 13773.1, 1982: 14531.34, 1983: 15239.24, 1984: 16135.07, 1985: 16822.51, 1986: 17321.82, 1987: 18426.51, 1988: 19334.04, 1989: 20099.55,
  1990: 21027.98, 1991: 21811.6, 1992: 22935.42, 1993: 23132.67, 1994: 23753.53, 1995: 24705.66, 1996: 25913.9, 1997: 27426.0, 1998: 28861.44, 1999: 30469.84,
  2000: 32154.82, 2001: 32921.92, 2002: 33252.09, 2003: 34064.95, 2004: 35648.55, 2005: 36952.94, 2006: 38651.41, 2007: 40405.48, 2008: 41334.97, 2009: 40711.61,
  2010: 41673.83, 2011: 42979.61, 2012: 44321.67, 2013: 44888.16, 2014: 46481.52, 2015: 48098.63, 2016: 48642.15, 2017: 50321.89, 2018: 52145.8, 2019: 54099.99,
  2020: 55628.6, 2021: 60575.07, 2022: 63795.13, 2023: 66621.8, 2024: 69846.57, 2025: 72800.33,
};

/** PIA bend points (monthly dollars) for people who turn 62 in a year. Each uses the AWI from two years before. */
export const BEND_POINTS: Record<number, [number, number]> = {
  2020: [960, 5785], 2021: [996, 6002], 2022: [1024, 6172], 2023: [1115, 6721], 2024: [1174, 7078], 2025: [1226, 7391], 2026: [1286, 7749], 2027: [1340, 8077],
};

/** Contribution and benefit base: the most earnings taxed and counted each year. */
export const TAXABLE_MAX: Record<number, number> = {
  2015: 118500, 2016: 118500, 2017: 127200, 2018: 128400, 2019: 132900, 2020: 137700, 2021: 142800, 2022: 147000, 2023: 160200, 2024: 168600, 2025: 176100, 2026: 184500, 2027: 192300,
};

const latestKey = (o: Record<number, unknown>) => Math.max(...Object.keys(o).map(Number));
const LATEST_AWI_YEAR = latestKey(AWI);
/** Bend points and the taxable maximum that go with the latest AWI. */
const LEVEL_YEAR = LATEST_AWI_YEAR + 2;

/** Full retirement age in months, by birth year. */
export function fullRetirementAgeMonths(birthYear: number): number {
  if (birthYear >= 1960) return 67 * 12;
  if (birthYear >= 1955) return 66 * 12 + (birthYear - 1954) * 2;
  if (birthYear >= 1943) return 66 * 12;
  return 65 * 12 + Math.max(0, Math.min(12, (birthYear - 1937) * 2));
}

/** Share of the PIA paid when claiming at an age (in months): less before full retirement age, 8% a year more after it, to 70. */
export function claimFactor(claimMonths: number, fraMonths: number): number {
  if (claimMonths >= fraMonths) return 1 + (Math.min(claimMonths, 70 * 12) - fraMonths) * (2 / 3 / 100);
  const early = fraMonths - claimMonths;
  return 1 - Math.min(early, 36) * (5 / 9 / 100) - Math.max(0, early - 36) * (5 / 12 / 100);
}

/** Share of the worker's PIA a spouse gets: half at the spouse's full retirement age, less before, no delay credits. */
export function spousalFactor(claimMonths: number, fraMonths: number): number {
  const early = Math.max(0, fraMonths - claimMonths);
  return 0.5 * (1 - Math.min(early, 36) * (25 / 36 / 100) - Math.max(0, early - 36) * (5 / 12 / 100));
}

export interface SocialSecurityInput {
  birthYear: number;
  /** Earnings taxed for Social Security, in cents, by year. */
  earnings: { year: number; cents: number }[];
  /** Earnings each future year until work stops, in cents at today's wage level. Defaults to the latest year on record. */
  futureEarningsCents?: number;
  /** Age work stops: no earnings from this birthday on. */
  stopWorkingAge: number;
  claimAge: number;
  /** This calendar year; later years are future. */
  thisYear: number;
}

export interface SocialSecurityEstimate {
  /** Monthly benefit at full retirement age, today's wage level. */
  piaMonthlyCents: number;
  /** Monthly benefit at the claiming age. */
  monthlyCents: number;
  annualCents: number;
  claimAge: number;
  fullRetirementAge: number;
  aimeCents: number;
  /** Years with earnings among the 35 averaged. */
  yearsCounted: number;
  /** Credits by the time work stops (four a year, counted up to the 40 needed). */
  creditsByStop: number;
  eligible: boolean;
  futureEarningsCents: number;
  notes: string[];
}

export function estimateSocialSecurity(input: SocialSecurityInput): SocialSecurityEstimate {
  const notes: string[] = [];
  const cap = TAXABLE_MAX[LEVEL_YEAR] ?? TAXABLE_MAX[latestKey(TAXABLE_MAX)]!;
  const [b1, b2] = BEND_POINTS[LEVEL_YEAR] ?? BEND_POINTS[latestKey(BEND_POINTS)]!;
  const byYear = new Map<number, number>();
  for (const e of input.earnings) if (e.year <= input.thisYear) byYear.set(e.year, Math.max(0, e.cents) / 100);
  const recorded = [...byYear.keys()].sort((a, b) => a - b);
  const lastYear = recorded.at(-1);
  const latestEarnings = lastYear !== undefined ? byYear.get(lastYear)! : 0;
  const future = Math.min(input.futureEarningsCents !== undefined ? input.futureEarningsCents / 100 : latestEarnings, cap);

  // Index past years to the latest AWI; the latest index year and after count at face value.
  const indexed: number[] = [];
  for (const y of recorded) {
    const awi = AWI[y];
    const dollars = byYear.get(y)!;
    indexed.push(awi && y < LATEST_AWI_YEAR ? dollars * (AWI[LATEST_AWI_YEAR]! / awi) : dollars);
  }
  const stopYear = input.birthYear + input.stopWorkingAge;
  let futureYears = 0;
  for (let y = (lastYear ?? input.thisYear - 1) + 1; y < stopYear && y < input.birthYear + 62; y++) {
    indexed.push(future);
    futureYears++;
  }
  if (futureYears) notes.push(`${futureYears} more working year${futureYears === 1 ? "" : "s"} at $${Math.round(future).toLocaleString("en-US")} (today's wage level) until age ${input.stopWorkingAge}.`);
  const top = indexed.sort((a, b) => b - a).slice(0, 35);
  const aime = Math.floor(top.reduce((n, x) => n + x, 0) / (35 * 12));
  const pia = Math.floor((0.9 * Math.min(aime, b1) + 0.32 * Math.max(0, Math.min(aime, b2) - b1) + 0.15 * Math.max(0, aime - b2)) * 10) / 10;

  const creditsByStop = Math.min(40, (recorded.filter((y) => byYear.get(y)! > 0).length + futureYears) * 4);
  const eligible = creditsByStop >= 40;
  if (!eligible) notes.push(`About ${creditsByStop} of the 40 credits a retirement benefit needs by age ${input.stopWorkingAge}.`);

  const fra = fullRetirementAgeMonths(input.birthYear);
  const claimAge = Math.min(70, Math.max(62, Math.round(input.claimAge)));
  const monthly = eligible ? Math.floor(pia * claimFactor(claimAge * 12, fra)) : 0;
  return {
    piaMonthlyCents: Math.round(pia * 100),
    monthlyCents: monthly * 100,
    annualCents: monthly * 1200,
    claimAge,
    fullRetirementAge: fra / 12,
    aimeCents: aime * 100,
    yearsCounted: top.filter((x) => x > 0).length,
    creditsByStop,
    eligible,
    futureEarningsCents: Math.round(future * 100),
    notes,
  };
}
