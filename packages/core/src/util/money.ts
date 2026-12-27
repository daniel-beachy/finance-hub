/** Dollars (as Plaid and CSV files give them) to integer cents. */
export function toCents(amount: number): number {
  return Math.round(amount * 100);
}

export function toCentsOrNull(amount: number | null | undefined): number | null {
  return amount === null || amount === undefined ? null : toCents(amount);
}

/** `YYYY-MM-DD` for a Date, in UTC. */
export function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** True for a real calendar day written `YYYY-MM-DD`: February 30 and month 13 aren't. */
export function isDay(v: unknown): v is string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && isoDate(d) === v;
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return isoDate(d);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Nov 27" for a YYYY-MM-DD date, how dates read in the app; with the year too when `today` is given and falls in another year. */
export function shortDay(date: string, today?: string): string {
  const year = today && today.slice(0, 4) !== date.slice(0, 4) ? `, ${date.slice(0, 4)}` : "";
  return `${MONTHS[Number(date.slice(5, 7)) - 1]} ${Number(date.slice(8, 10))}${year}`;
}
