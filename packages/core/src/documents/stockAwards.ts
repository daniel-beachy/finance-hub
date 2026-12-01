import { excelDate, pagesToSheets, type Sheet } from "../util/xlsx.ts";
import { DocumentParseError, type DocumentParser, type ParsedDocument } from "./types.ts";

/**
 * A stock award export: the Excel file an employer's rewards portal offers
 * with every award, its vest schedule, and each vest that has happened (price,
 * taxes withheld, shares kept). Columns are found by their headers, so the
 * order can change.
 *
 * Sheets: "Award Summary" (one row per award), "Vest Schedules" (one row per
 * vest date), "Transactions" (one row per vest that happened).
 */

export interface StockAward {
  award_id: string;
  award_date: string;
  /** As the portal names it: "On-Hire", "FY25 Annual SA". */
  award_type: string;
  awarded_shares: number;
  vested_shares: number | null;
  unvested_shares: number | null;
  award_price_cents: number;
  expiration_date: string | null;
  schedule: { date: string; shares: number }[];
}

export interface StockVest {
  award_id: string;
  date: string;
  shares: number;
  /** Price per share at vest, in cents (fractions of a cent kept). */
  fmv_cents: number;
  /** Taxable spread: what the vest added to wages. */
  income_cents: number;
  federal_tax_cents: number;
  medicare_tax_cents: number;
  ss_tax_cents: number;
  state_tax_cents: number;
  other_tax_cents: number;
  total_tax_cents: number;
  shares_withheld: number;
  net_shares: number;
  broker: string | null;
  type: string;
}

export interface ParsedStockAwards {
  person_name: string | null;
  awardee_id: string | null;
  awards: StockAward[];
  vests: StockVest[];
  /** The latest date the file knows about happening: its last vest. */
  as_of: string | null;
}

const SHEETS = { summary: /award summary/i, schedule: /vest schedule/i, transactions: /transactions/i };

function table(sheet: Sheet | undefined): Record<string, string>[] {
  if (!sheet) return [];
  const [header, ...rows] = sheet.rows;
  if (!header) return [];
  const keys = header.map((h) => h.trim().toLowerCase().replace(/\s+/g, " "));
  return rows
    .filter((r) => r.some((c) => c.trim()))
    .map((r) => Object.fromEntries(keys.map((k, i) => [k, (r[i] ?? "").trim()])));
}

const num = (v: string | undefined) => {
  const s = (v ?? "").replace(/[$,\s]/g, "");
  if (!s) return 0;
  const n = Number(s.startsWith("(") ? `-${s.slice(1, -1)}` : s);
  return Number.isFinite(n) ? n : 0;
};
const cents = (v: string | undefined) => Math.round(num(v) * 100);
const shares = (v: string | undefined) => Math.round(num(v) * 10_000) / 10_000;

/** Sum of the columns whose header matches, for the "Tax Amt" columns. */
function sumCols(row: Record<string, string>, test: (key: string) => boolean): number {
  let n = 0;
  for (const [k, v] of Object.entries(row)) if (test(k)) n += cents(v);
  return n;
}

export function parseStockAwards(pages: string[]): ParsedStockAwards {
  const sheets = pagesToSheets(pages);
  const find = (re: RegExp) => sheets.find((s) => re.test(s.name));
  const summary = table(find(SHEETS.summary));
  const schedule = table(find(SHEETS.schedule));
  const transactions = table(find(SHEETS.transactions));
  if (summary.length === 0 && schedule.length === 0) throw new DocumentParseError("No awards in the stock award export.");

  const first = summary[0] ?? schedule[0]!;
  const person = [first["first name"], first["last name"]].filter(Boolean).join(" ") || null;
  const awards = new Map<string, StockAward>();
  const award = (row: Record<string, string>): StockAward | null => {
    const id = row["award id"];
    const date = excelDate(row["award date"]);
    if (!id || !date) return null;
    let a = awards.get(id);
    if (!a) {
      a = {
        award_id: id,
        award_date: date,
        award_type: row["award type"] || "Stock award",
        awarded_shares: 0,
        vested_shares: null,
        unvested_shares: null,
        award_price_cents: cents(row["award price"]),
        expiration_date: null,
        schedule: [],
      };
      awards.set(id, a);
    }
    return a;
  };
  for (const r of summary) {
    const a = award(r);
    if (!a) continue;
    a.awarded_shares = shares(r.awarded);
    a.vested_shares = r.vested !== undefined && r.vested !== "" ? shares(r.vested) : null;
    a.unvested_shares = r.unvested !== undefined && r.unvested !== "" ? shares(r.unvested) : null;
    a.expiration_date = excelDate(r["expiration date"]);
  }
  for (const r of schedule) {
    const a = award(r);
    const date = excelDate(r["vest date"]);
    const n = shares(r["vest shares"]);
    if (!a || !date || !(n > 0)) continue;
    a.schedule.push({ date, shares: n });
  }
  for (const a of awards.values()) {
    a.schedule.sort((x, y) => x.date.localeCompare(y.date));
    if (!a.awarded_shares) a.awarded_shares = Math.round(a.schedule.reduce((n, v) => n + v.shares, 0) * 10_000) / 10_000;
  }

  const vests: StockVest[] = [];
  for (const r of transactions) {
    const date = excelDate(r["transaction date"]);
    const id = r["award id"];
    if (!date || !id) continue;
    if (!awards.has(id)) award(r);
    const n = shares(r["transaction amt"]);
    const fmv = num(r["fair market value"]);
    const total = cents(r["total taxes"]);
    const federal = cents(r["federal tax amt"]) + cents(r["federal sup tax amt"]);
    const medicare = cents(r["medicare tax amt"]);
    const ss = cents(r["social security tax amt"]);
    const state = sumCols(r, (k) => /^(state|local)\b.*amt$/.test(k));
    vests.push({
      award_id: id,
      date,
      shares: n,
      fmv_cents: Math.round(fmv * 10_000) / 100,
      income_cents: r["taxable spread"] ? cents(r["taxable spread"]) : Math.round(n * fmv * 100),
      federal_tax_cents: federal,
      medicare_tax_cents: medicare,
      ss_tax_cents: ss,
      state_tax_cents: state,
      other_tax_cents: Math.max(0, total - federal - medicare - ss - state),
      total_tax_cents: total,
      shares_withheld: shares(r["shares for taxes"]),
      net_shares: r["net shares"] ? shares(r["net shares"]) : n - shares(r["shares for taxes"]),
      broker: r["sa broker/trustee name"] || null,
      type: r["transaction type"] || "Vest",
    });
  }
  vests.sort((a, b) => a.date.localeCompare(b.date) || a.award_id.localeCompare(b.award_id));
  return {
    person_name: person,
    awardee_id: first["awardee id"] || null,
    awards: [...awards.values()].sort((a, b) => a.award_date.localeCompare(b.award_date)),
    vests,
    as_of: vests.at(-1)?.date ?? null,
  };
}

export const stockAwardsParser: DocumentParser = {
  id: "stock_awards",
  label: "Stock award export",
  detect: (text) => /^Sheet: .*award summary/im.test(text) || (/^Sheet: .*vest schedule/im.test(text) && /\bAward ID\b/i.test(text)),
  parse(pages): ParsedDocument {
    const s = parseStockAwards(pages);
    const asOf = s.as_of ?? s.awards.at(-1)?.award_date ?? null;
    return {
      parser: "stock_awards",
      kind: "stock_awards",
      title: "Stock awards",
      issuer: s.vests.find((v) => v.broker)?.broker ?? null,
      person_name: s.person_name,
      doc_date: asOf,
      year: asOf ? Number(asOf.slice(0, 4)) : null,
      stock_awards: s,
    };
  },
};
