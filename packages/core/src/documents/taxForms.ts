import { DocumentParseError, type DocumentParser, type ParsedDocument } from "./types.ts";

/**
 * Brokerage and plan tax forms, read box by box: 1099-R (retirement plan
 * distributions), 5498 (IRA contributions), 5498-SA (HSA contributions), a
 * filed federal return's Form 1040 (total tax, payments, refund or balance), a
 * broker's consolidated 1099 (dividends, interest and sales), and a broker's
 * tax summary export (the same numbers so far this year, as a CSV). Written
 * against Fidelity's layouts; the box labels are the IRS's, so other brokers'
 * forms often read too.
 */

export type TaxFormType = "1040" | "1099-R" | "5498" | "5498-SA" | "1099" | "tax_summary";

export interface ParsedTaxForm {
  form: TaxFormType;
  tax_year: number;
  payer: string | null;
  /** Last four characters of the account number, when the form prints one. */
  account_mask: string | null;
  /** What the account is, in words: "Roth IRA", "HSA", "401(k)". */
  account_label: string | null;
  /** A tax summary downloaded before the year ended: the year so far, not the whole year. */
  year_to_date: boolean;
  /** When the numbers were as of: the download date for a summary, else null. */
  as_of: string | null;
  /** Box amounts in cents, by name (see BOX_LABELS). */
  boxes: Record<string, number>;
  /** 1099-R distribution codes, as printed ("G", "8B"). */
  codes: string[];
}

/** What each stored box means, for display and for Claude. */
export const BOX_LABELS: Record<string, string> = {
  gross: "Gross distribution (box 1)",
  taxable: "Taxable amount (box 2a)",
  capital_gain: "Capital gain (box 3)",
  federal_withheld: "Federal income tax withheld",
  employee_contributions: "Employee contributions or designated Roth (box 5)",
  ira_contributions: "Traditional IRA contributions (box 1)",
  rollover: "Rollover contributions",
  roth_conversion: "Roth conversion amount (box 3)",
  recharacterized: "Recharacterized contributions (box 4)",
  roth_contributions: "Roth IRA contributions (box 10)",
  hsa_contributions: "HSA contributions made in the year (box 2)",
  hsa_contributions_next_year: "Contributions made next year for this year (box 3)",
  fair_market_value: "Value at year end (box 5)",
  ordinary_dividends: "Total ordinary dividends (1a)",
  qualified_dividends: "Qualified dividends (1b)",
  capital_gain_distributions: "Capital gain distributions (2a)",
  section_199a_dividends: "Section 199A dividends (5)",
  foreign_tax: "Foreign tax paid",
  interest: "Interest income",
  proceeds: "Sales proceeds",
  cost_basis: "Cost basis of sales",
  wash_sale_disallowed: "Wash sale loss disallowed",
  short_term_gain: "Net short-term gain or loss",
  long_term_gain: "Net long-term gain or loss",
  short_term_gain_adjusted: "Net short-term gain or loss, basis adjusted for stock plan income",
  long_term_gain_adjusted: "Net long-term gain or loss, basis adjusted for stock plan income",
  adjusted_gross_income: "Adjusted gross income (Form 1040, line 11)",
  taxable_income: "Taxable income (line 15)",
  total_tax: "Total tax (line 24)",
  total_payments: "Total payments and withholding (line 33)",
  refund: "Refunded to you (line 35a)",
  overpaid: "Overpaid (line 34)",
  owed: "Amount owed (line 37)",
};

const MONEY = /-?\$?-?\d[\d,]*\.\d\d\b/g;

function cents(s: string): number {
  const negative = s.includes("-") || /^\(.*\)$/.test(s.trim());
  const n = Math.round(Number(s.replace(/[^\d.]/g, "")) * 100);
  return negative ? -n : n;
}

function lastFour(account: string | undefined | null): string | null {
  const clean = account?.replace(/[^A-Za-z0-9]/g, "");
  return clean && clean.length >= 4 ? clean.slice(-4) : null;
}

/** The name printed under the delivery line or envelope number: the recipient. */
function recipientName(lines: string[]): string | null {
  const at = lines.findIndex((l) => /\beDeliver(?:ed|y)\b|Envelope #/.test(l));
  if (at < 0) return null;
  for (const l of lines.slice(at + 1, at + 8)) {
    const m = l.match(/^(\s*)(\S.*?)(?:\s{2,}|$)/);
    if (!m || m[1]!.length > 40) continue;
    const text = m[2]!.trim();
    if (/^[A-Z][A-Z .'-]+[A-Z]$/.test(text) && !/\b(?:LLC|INC|CO|BOX|FIDELITY|NATIONAL)\b/.test(text)) return text;
  }
  return null;
}

/** The amount printed under a box label, in roughly the label's column. */
function valueBelow(lines: string[], label: RegExp, from = 0, to = lines.length): number | null {
  for (let i = from; i < to; i++) {
    const m = label.exec(lines[i]!);
    if (!m) continue;
    const target = m.index + 18;
    for (const next of lines.slice(i + 1, i + 5)) {
      const found = [...next.matchAll(MONEY)].map((x) => ({ at: x.index!, value: x[0] }));
      if (!found.length) continue;
      const near = found.filter((f) => Math.abs(f.at - target) <= 30).sort((a, b) => Math.abs(a.at - target) - Math.abs(b.at - target))[0];
      if (near) return cents(near.value);
    }
    return null;
  }
  return null;
}

/** A dotted leader line: "1a Total Ordinary Dividends .......1,182.18". */
function dotted(text: string, label: RegExp): number | null {
  const m = new RegExp(`${label.source}[^\\n]*?\\.{2,}\\s*\\$?(-?[\\d,]+\\.\\d\\d)`, label.flags.replace("g", "")).exec(text);
  return m ? cents(m[1]!) : null;
}

function put(boxes: Record<string, number>, key: string, value: number | null): void {
  if (value !== null) boxes[key] = value;
}

function parse1099R(text: string, filename: string): ParsedTaxForm {
  // The form repeats once per copy (B, C, 2); read the first.
  const copies = text.split(/CORRECTED \(if checked\)/);
  const copy = copies.length > 1 ? copies[1]! : text;
  const lines = copy.split("\n");
  const year = Number(/OMB No\. 1545-0119[\s\S]{0,600}?\s{6,}(20\d\d)\s{6,}/.exec(copy)?.[1] ?? /(20\d\d)/.exec(filename)?.[1] ?? 0);
  if (!year) throw new DocumentParseError("No tax year on the 1099-R.");
  const boxes: Record<string, number> = {};
  put(boxes, "gross", valueBelow(lines, /\b1 Gross distribution/));
  put(boxes, "taxable", valueBelow(lines, /\b2a Taxable amount/));
  put(boxes, "capital_gain", valueBelow(lines, /\b3 Capital gain/));
  put(boxes, "federal_withheld", valueBelow(lines, /\b4 Federal income tax withheld/));
  put(boxes, "employee_contributions", valueBelow(lines, /\b5 Employee contrib/));
  if (boxes.gross === undefined) throw new DocumentParseError("No gross distribution on the 1099-R.");
  const codes: string[] = [];
  const at = lines.findIndex((l) => /\b7 Distribution code/.test(l));
  if (at >= 0) {
    const col = lines[at]!.search(/\b7 Distribution code/);
    for (const l of lines.slice(at + 1, at + 5)) {
      const cell = l.slice(Math.max(0, col - 2), col + 22).trim();
      if (/^[0-9A-Z]{1,2}$/.test(cell)) {
        codes.push(cell);
        break;
      }
    }
  }
  // The payer is the plan's sponsor when the plan number and phone line precede it.
  const phone = lines.findIndex((l) => /^\s*\d{3,6}\s+1-\d{3}-\d{3}-\d{4}/.test(l));
  const sponsor = phone >= 0 ? lines[phone + 1]?.trim().split(/\s{2,}/)[0] ?? null : null;
  const payer = /FIDELITY INVESTMENTS/.test(copy) ? "Fidelity" : null;
  const plan = /401\(?k\)?/i.test(filename) || /401\(k\)/i.test(copy) ? "401(k)" : /403\(?b\)?/i.test(filename) ? "403(b)" : /\bIRA\b/.test(filename) ? "IRA" : "Retirement plan";
  return {
    form: "1099-R",
    tax_year: year,
    payer: payer ?? sponsor,
    account_mask: null,
    account_label: plan,
    year_to_date: false,
    as_of: null,
    boxes,
    codes,
  };
}

const IRA_BOXES: Record<string, string> = {
  "1": "ira_contributions",
  "2": "rollover",
  "3": "roth_conversion",
  "4": "recharacterized",
  "5": "fair_market_value",
  "10": "roth_contributions",
};

function parse5498(text: string, filename: string): ParsedTaxForm {
  const year = Number(/(20\d\d) Form 5498\b/.exec(text)?.[1] ?? /(20\d\d)/.exec(filename)?.[1] ?? 0);
  if (!year) throw new DocumentParseError("No tax year on the 5498.");
  const boxes: Record<string, number> = {};
  for (const m of text.matchAll(/^\s*(\d{1,2})[a-z]?\.\s*[A-Za-z][^\n]*?\.{3,}\s*\$?(-?[\d,]+\.\d\d)/gm)) {
    const key = IRA_BOXES[m[1]!];
    if (key && boxes[key] === undefined) boxes[key] = cents(m[2]!);
  }
  const type = /IRA Type\.*\s*([A-Z][A-Z ]+?)\s*$/m.exec(text)?.[1]?.trim() ?? null;
  const label = type ? type.replace(/\bIRA\b/, "IRA").replace(/^ROTH/, "Roth").replace(/^TRADITIONAL/, "Traditional").replace(/^ROLLOVER/, "Rollover").replace(/^SEP/, "SEP").replace(/^SIMPLE/, "SIMPLE") : "IRA";
  const account = /Account (?:Number|No\.)\s+([A-Z0-9-]{6,})/.exec(text)?.[1] ?? /Account No\.[\s\S]{0,200}?\b(\d{3}-\d{6})\b/.exec(text)?.[1];
  return { form: "5498", tax_year: year, payer: /Fidelity/i.test(text) ? "Fidelity" : null, account_mask: lastFour(account), account_label: label, year_to_date: false, as_of: null, boxes, codes: [] };
}

const HSA_BOXES: Record<string, string> = {
  "2": "hsa_contributions",
  "3": "hsa_contributions_next_year",
  "4": "rollover",
  "5": "fair_market_value",
};

function parse5498SA(text: string, filename: string): ParsedTaxForm {
  const year = Number(/(20\d\d) Form 5498-SA/.exec(text)?.[1] ?? /(20\d\d)/.exec(filename)?.[1] ?? 0);
  if (!year) throw new DocumentParseError("No tax year on the 5498-SA.");
  const boxes: Record<string, number> = {};
  for (const m of text.matchAll(/^\s*(\d)\s+[A-Z][^\n]*?\.{3,}\s*\$?(-?[\d,]+\.\d\d)/gm)) {
    const key = HSA_BOXES[m[1]!];
    if (key && boxes[key] === undefined) boxes[key] = cents(m[2]!);
  }
  if (boxes.hsa_contributions === undefined) throw new DocumentParseError("No contributions on the 5498-SA.");
  const account = /Account No\.[\s\S]{0,200}?\b(\d{3}-\d{6})\b/.exec(text)?.[1];
  return { form: "5498-SA", tax_year: year, payer: /Fidelity/i.test(text) ? "Fidelity" : null, account_mask: lastFour(account), account_label: "HSA", year_to_date: false, as_of: null, boxes, codes: [] };
}

/** One row of the 1099-B summary: proceeds, cost basis, market discount, wash sales, gain or loss, withheld. */
function salesRows(text: string, term: "Short" | "Long" | "Unknown"): number[][] {
  const head = term === "Unknown" ? "Transactions for which basis is not reported to the IRS and Term is Unknown" : `${term}-term transactions for which basis is (?:not )?reported to the IRS`;
  const out: number[][] = [];
  for (const m of text.matchAll(new RegExp(`${head}((?:\\s+-?[\\d,]+\\.\\d\\d){5,6})`, "g"))) {
    out.push(m[1]!.trim().split(/\s+/).map(cents));
  }
  return out;
}

function parseConsolidated(text: string, filename: string): ParsedTaxForm {
  const year = Number(/(20\d\d) TAX REPORTING STATEMENT/.exec(text)?.[1] ?? /(20\d\d)/.exec(filename)?.[1] ?? 0);
  if (!year) throw new DocumentParseError("No tax year on the 1099.");
  const boxes: Record<string, number> = {};
  const div = text.slice(Math.max(0, text.search(/Form 1099-DIV/)));
  put(boxes, "ordinary_dividends", dotted(div, /1a Total Ordinary Dividends/));
  put(boxes, "qualified_dividends", dotted(div, /1b Qualified Dividends/));
  put(boxes, "capital_gain_distributions", dotted(div, /2a Total Capital Gain Distributions/));
  put(boxes, "section_199a_dividends", dotted(div, /\b5 Section 199A Dividends/));
  put(boxes, "foreign_tax", dotted(div, /\b7 Foreign Tax Paid/));
  const int = text.slice(Math.max(0, text.search(/Form 1099-INT/)));
  put(boxes, "interest", dotted(int, /\b1 Interest Income/));
  const withheld = (dotted(div, /\b4 Federal Income Tax Withheld/) ?? 0) + (dotted(int, /\b4 Federal Income Tax Withheld/) ?? 0);
  if (withheld) boxes.federal_withheld = withheld;

  const shortRows = salesRows(text, "Short");
  const longRows = salesRows(text, "Long");
  const unknown = salesRows(text, "Unknown");
  const all = [...shortRows, ...longRows, ...unknown];
  if (all.length) {
    const sum = (rows: number[][], i: number) => rows.reduce((n, r) => n + (r[i] ?? 0), 0);
    boxes.proceeds = sum(all, 0);
    boxes.cost_basis = sum(all, 1);
    boxes.wash_sale_disallowed = sum(all, 3);
    boxes.short_term_gain = sum(shortRows, 4) + sum(unknown, 4);
    boxes.long_term_gain = sum(longRows, 4);
  }
  // Stock plan sales: the 1099-B basis leaves out the income already taxed as pay; the supplemental pages adjust it.
  const adj = (term: string) => {
    const g = new RegExp(`${term} Adjusted Realized Gain\\s+(-?[\\d,]+\\.\\d\\d)`).exec(text);
    const l = new RegExp(`${term} Adjusted Realized Loss\\s+(-?[\\d,]+\\.\\d\\d)`).exec(text);
    return g || l ? (g ? cents(g[1]!) : 0) + (l ? cents(l[1]!) : 0) : null;
  };
  put(boxes, "short_term_gain_adjusted", adj("Short-Term"));
  put(boxes, "long_term_gain_adjusted", adj("Long-Term"));
  if (!Object.keys(boxes).length) throw new DocumentParseError("No 1099 amounts found.");
  const account = /Account No\.\s+([A-Z0-9][A-Z0-9-]{5,})/.exec(text)?.[1];
  return { form: "1099", tax_year: year, payer: /Fidelity/i.test(text) ? "Fidelity" : null, account_mask: lastFour(account), account_label: null, year_to_date: false, as_of: null, boxes, codes: [] };
}

/**
 * An amount on Form 1040: the line's words, dot leaders, the line number again,
 * then whole dollars. Lines are found by their words, since the numbers move
 * between years. Null when the line is blank or missing.
 */
function line1040(text: string, words: RegExp): number | null {
  for (const line of text.split("\n")) {
    const m = words.exec(line);
    if (!m) continue;
    // After the words come notes and dots, then "24    12,345." with the line number first.
    const tail = line.slice(m.index + m[0].length).replace(/(?:\s\.){2,}|\.{2,}/g, " ");
    const amount = /(?:^|\s)\d{1,2}[a-z]?\s+(-|\()?\$?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d\d)?)?\)?\s*$/.exec(tail);
    if (amount) return (amount[1] ? -1 : 1) * (Number(amount[2]!.replace(/,/g, "")) * 100 + Number(amount[3] ?? 0));
  }
  return null;
}

const TOTAL_TAX = /This is your total tax/i;

/** A filed Form 1040 with its total tax filled in. A draft marked "do not file", or a blank form, isn't one. */
function is1040(text: string): boolean {
  return /U\.?S\.? Individual Income Tax Return/i.test(text) && !/DO NOT FILE|DRAFT AS OF/i.test(text) && line1040(text, TOTAL_TAX) !== null;
}

function parse1040(text: string, filename: string): ParsedTaxForm {
  const year = Number(
    /U\.?S\.? Individual Income Tax Return\s+(20\d\d)/i.exec(text)?.[1] ?? /Form 1040 \((20\d\d)\)/.exec(text)?.[1] ?? /Dec\. 31, (20\d\d)/.exec(text)?.[1] ?? /(20\d\d)/.exec(filename)?.[1] ?? 0,
  );
  if (!year) throw new DocumentParseError("No tax year on the Form 1040.");
  const boxes: Record<string, number> = {};
  put(boxes, "adjusted_gross_income", line1040(text, /This is your adjusted gross income/i));
  put(boxes, "taxable_income", line1040(text, /This is your taxable income/i));
  put(boxes, "total_tax", line1040(text, TOTAL_TAX));
  put(boxes, "total_payments", line1040(text, /These are your total payments/i));
  put(boxes, "overpaid", line1040(text, /This is the amount you overpaid/i));
  put(boxes, "refund", line1040(text, /you want refunded to you/i));
  put(boxes, "owed", line1040(text, /This is the amount you owe\b/i));
  // The return's own sum: tax = payments + owed - overpaid. A misread line breaks it (an estimated-tax penalty only raises what's owed).
  const { total_tax = 0, total_payments, overpaid = 0, owed = 0 } = boxes;
  if (total_payments === undefined || total_payments + owed - overpaid < total_tax - 100 || (owed === 0 && Math.abs(total_payments - overpaid - total_tax) > 100)) {
    throw new DocumentParseError("The Form 1040's tax, payments and refund or balance don't add up as read, so its numbers weren't used.");
  }
  return { form: "1040", tax_year: year, payer: null, account_mask: null, account_label: null, year_to_date: false, as_of: null, boxes, codes: [] };
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** A broker's tax summary export: "Description,Amount" rows, the same numbers a 1099 will carry. */
function parseTaxSummary(text: string, filename: string): ParsedTaxForm {
  const rows = new Map<string, number>();
  for (const line of text.replace(/^﻿/, "").split(/\r?\n/)) {
    const m = /^(?:>+\s*)?([^,"]+?),"?\s*(\(?-?\$?-?[\d,]+\.\d\d\)?)"?,?\s*$/.exec(line.trim());
    if (m && !rows.has(m[1]!.toLowerCase())) rows.set(m[1]!.toLowerCase(), cents(m[2]!));
  }
  const year = Number(/(20\d\d)/.exec(filename)?.[1] ?? /Tax Year[^\d]*(20\d\d)/i.exec(text)?.[1] ?? 0);
  if (!year || !rows.size) throw new DocumentParseError("Not a tax summary this reads.");
  const boxes: Record<string, number> = {};
  const take = (key: string, label: string) => {
    const v = rows.get(label);
    if (v !== undefined) boxes[key] = v;
  };
  take("ordinary_dividends", "ordinary dividends");
  take("qualified_dividends", "qualified dividends");
  take("capital_gain_distributions", "capital gain distributions");
  take("section_199a_dividends", "section 199a dividends");
  take("foreign_tax", "foreign tax paid");
  take("interest", "interest income");
  take("federal_withheld", "federal income tax withheld");
  take("short_term_gain", "net short-term");
  take("long_term_gain", "net long-term");
  const dl = /Date downloaded\s+([A-Za-z]{3})-(\d{1,2})-(20\d\d)/.exec(text);
  const asOf = dl ? `${dl[3]}-${String(MONTHS.indexOf(dl[1]!.toLowerCase()) + 1).padStart(2, "0")}-${dl[2]!.padStart(2, "0")}` : null;
  const account = /Account[_ ]([A-Z0-9-]{6,})/i.exec(filename)?.[1];
  return {
    form: "tax_summary",
    tax_year: year,
    payer: /Fidelity/i.test(text) ? "Fidelity" : null,
    account_mask: lastFour(account),
    account_label: null,
    year_to_date: asOf ? asOf <= `${year}-12-31` : false,
    as_of: asOf,
    boxes,
    codes: [],
  };
}

const money = (c: number) => `$${Math.round(Math.abs(c) / 100).toLocaleString("en-US")}`;
const shortDay = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** A title that tells two forms of the same year apart. */
export function taxFormTitle(f: ParsedTaxForm): string {
  const acct = f.account_mask ? ` ··${f.account_mask}` : "";
  switch (f.form) {
    case "1040":
      return `Federal tax return ${f.tax_year}`;
    case "1099-R":
      return `1099-R ${f.tax_year}, ${f.account_label ?? "plan"}: ${money(f.boxes.gross ?? 0)}${f.codes.length ? ` (code ${f.codes.join("")})` : ""}`;
    case "5498":
      return `5498 ${f.tax_year}, ${f.account_label ?? "IRA"}${acct}`;
    case "5498-SA":
      return `5498-SA ${f.tax_year}, HSA${acct}`;
    case "1099":
      return `${f.payer ? `${f.payer} ` : ""}1099 ${f.tax_year}${acct}`;
    case "tax_summary":
      return `${f.payer ? `${f.payer} ` : ""}tax summary ${f.tax_year}${f.year_to_date && f.as_of ? ` to ${shortDay(f.as_of)}` : ""}${acct}`;
  }
}

function detectForm(text: string): TaxFormType | null {
  const head = text.slice(0, 6000);
  if (/^﻿?Description,Amount/.test(text) && />>\s*Total Income/.test(text)) return "tax_summary";
  // Before the rest: a full return's PDF carries copies of other forms too.
  if (is1040(text)) return "1040";
  // A draft or blank return isn't one of the forms stapled to it either.
  if (/Individual Income Tax Return/i.test(head)) return null;
  if (/TAX REPORTING STATEMENT/.test(head) && /Form 1099-(?:DIV|INT|B)\b|1099-B Section/.test(text)) return "1099";
  if (/Form 5498-SA\b/.test(head) && /HSA Contributions/i.test(head)) return "5498-SA";
  if (/Form 5498\b/.test(head) && /IRA Contribution Information/.test(head)) return "5498";
  if (/Form 1099-R\b/.test(head) && /1 Gross distribution/.test(head)) return "1099-R";
  return null;
}

export const taxFormParser: DocumentParser = {
  id: "tax_form",
  label: "Brokerage and plan tax forms",
  detect: (text) => detectForm(text) !== null,
  parse(pages, filename): ParsedDocument {
    const text = pages.join("\n");
    const type = detectForm(text);
    const form =
      type === "1040"
        ? parse1040(text, filename)
        : type === "1099-R"
        ? parse1099R(text, filename)
        : type === "5498"
          ? parse5498(text, filename)
          : type === "5498-SA"
            ? parse5498SA(text, filename)
            : type === "1099"
              ? parseConsolidated(text, filename)
              : type === "tax_summary"
                ? parseTaxSummary(text, filename)
                : null;
    if (!form) throw new DocumentParseError("Not a tax form this reads.");
    const kind = form.form === "1040" ? "tax_return" : form.form === "1099-R" || form.form === "1099" ? "1099" : form.form === "tax_summary" ? "tax_form" : "5498";
    return {
      parser: "tax_form",
      kind,
      title: taxFormTitle(form),
      issuer: form.payer,
      // A return can be a couple's, so it belongs to the household.
      person_name: form.form === "1040" ? null : recipientName(text.split("\n")),
      doc_date: form.as_of,
      year: form.tax_year,
      tax_form: form,
    };
  },
};

export interface YearEndAccount {
  name: string;
  mask: string | null;
  beginning_cents: number | null;
  ending_cents: number | null;
}

/**
 * A broker's year-end investment report: kept as a statement (not mistaken
 * for the tax forms it mentions), with each account's value at both ends of
 * the year.
 */
export const yearEndStatementParser: DocumentParser = {
  id: "year_end_statement",
  label: "Year-end investment report",
  detect: (text) => /YEAR-END INVESTMENT REPORT/.test(text.slice(0, 8000)),
  parse(pages): ParsedDocument {
    const text = pages.join("\n");
    const year = Number(/(20\d\d) YEAR-END INVESTMENT REPORT/.exec(text)?.[1] ?? 0);
    if (!year) throw new DocumentParseError("No year on the report.");
    const value = (s: string | undefined) => (s && /\d/.test(s) ? cents(s) : null);
    const accounts: YearEndAccount[] = [];
    // A household report lists its accounts in a table; a single-account one names it in the header.
    for (const m of text.matchAll(/^\s*\d+\s+(.+?)\s{2,}([A-Z0-9]{3}-\d{6})\s+(\$?[\d,]+\.\d\d|-)\s+(\$?[\d,]+\.\d\d|-)/gm)) {
      if (!accounts.some((a) => a.mask === lastFour(m[2]))) accounts.push({ name: m[1]!.trim(), mask: lastFour(m[2]), beginning_cents: value(m[3]), ending_cents: value(m[4]) });
    }
    if (!accounts.length) {
      const number = /Account Number:\s*([A-Z0-9-]{6,})/.exec(text)?.[1];
      const begin = /Beginning Account Value as of [A-Za-z]+ \d+, \d{4}\s+(\$?[\d,]+\.\d\d)/.exec(text)?.[1];
      const end = /Ending Account Value as of [A-Za-z]+ \d+, \d{4}\s+(\$?[\d,]+\.\d\d)/.exec(text)?.[1];
      const name = /Account Summary\s+([A-Z][A-Z .&'-]+?)\s*$/m.exec(text)?.[1]?.trim() ?? "Account";
      if (number) accounts.push({ name, mask: lastFour(number), beginning_cents: value(begin), ending_cents: value(end) });
    }
    const masks = accounts.map((a) => a.mask).filter(Boolean);
    return {
      parser: "year_end_statement",
      kind: "brokerage_statement",
      title: `${/Fidelity/i.test(text) ? "Fidelity " : ""}year-end statement ${year}${masks.length ? `, ${masks.map((m) => `··${m}`).join(", ")}` : ""}`,
      issuer: /Fidelity/i.test(text) ? "Fidelity" : null,
      person_name: recipientName(text.split("\n")),
      doc_date: `${year}-12-31`,
      year,
      data: { accounts },
    };
  },
};
