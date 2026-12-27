import { InvalidInput } from "../errors.ts";
import { isDay } from "./money.ts";

/**
 * Checks for what is read from other people's messages (receipts, bills).
 * Only named fields are taken and every text is one short line, so a
 * message's own words can't be kept by mistake.
 */

const MOST_ITEMS = 100;

/** An object with no fields but these. Naming the extra ones is safe; their values are not repeated. */
export function fields(v: unknown, what: string, fields: string[]): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new InvalidInput(`${what} must be an object`);
  const extra = Object.keys(v).filter((k) => !fields.includes(k));
  if (extra.length) throw new InvalidInput(`${what} takes only ${fields.join(", ")}. Leave out ${extra.map((k) => k.slice(0, 30)).join(", ")}: the text of a message is never kept.`);
  return v as Record<string, unknown>;
}
/** One short line. The words themselves aren't repeated in the error, since errors get logged. */
export function line(v: unknown, what: string, most: number): string {
  if (typeof v !== "string" || !v.trim()) throw new InvalidInput(`${what} is required`);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: line breaks and control characters are what this refuses
  if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(v.trim())) throw new InvalidInput(`${what} must be a single line`);
  const text = v.trim().replace(/\s+/g, " ");
  if (text.length > most) throw new InvalidInput(`${what} can be at most ${most} characters`);
  return text;
}
export function whole(v: unknown, what: string, least: number, most = 100_000_000): number {
  const n = typeof v === "string" && /^\d{1,12}$/.test(v.trim()) ? Number(v) : v;
  if (typeof n !== "number" || !Number.isInteger(n) || n < least || n > most) throw new InvalidInput(`${what} must be a whole number, ${least} or more`);
  return n;
}
export function day(v: unknown, what: string, today?: string): string {
  if (!isDay(v)) throw new InvalidInput(`${what} must be a date like 2026-12-05`);
  if (today && v > today) throw new InvalidInput(`${what} can't be after today`);
  return v;
}
export function rows(v: unknown, what: string): unknown[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new InvalidInput(`${what} must be a list`);
  if (v.length > MOST_ITEMS) throw new InvalidInput(`${what} can hold at most ${MOST_ITEMS}`);
  return v;
}
