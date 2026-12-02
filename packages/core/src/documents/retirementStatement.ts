import { DocumentParseError, type DocumentParser, type ParsedDocument } from "./types.ts";

/**
 * A workplace retirement plan's statement, as the plan's site prints it
 * ("Retirement Savings Statement" from NetBenefits): the account summary for
 * the period, what each fund held, and the contribution summary by source
 * (pre-tax, Roth, after-tax, employer, conversions), with each source's
 * balance. The balance by source is what divides the plan between Roth and
 * pre-tax money; the period's contributions by source say how much of the
 * year's money was the person's own deferrals.
 */

export type SourceTreatment = "roth" | "traditional" | "after_tax";
export type SourceKind = "deferral" | "employer" | "after_tax" | "rollover" | "conversion" | "other";

export interface PlanSource {
  name: string;
  /** Put in during the statement period. */
  period_cents: number;
  /** Put in since the account opened, when printed. */
  inception_cents: number | null;
  vested_pct: number | null;
  balance_cents: number;
  vested_cents: number | null;
  treatment: SourceTreatment;
  kind: SourceKind;
}

export interface PlanInvestment {
  name: string;
  shares_start: number | null;
  shares_end: number | null;
  price_end_cents: number | null;
  value_start_cents: number | null;
  value_end_cents: number;
}

export interface ParsedRetirementStatement {
  plan: string | null;
  person_name: string | null;
  period_start: string;
  period_end: string;
  /**
   * The account summary in cents. Known lines get these keys: beginning,
   * employee, employer, rollover, exchange_in, exchange_out, withdrawals,
   * forfeitures, fees, dividends, market_change, ending, vested. Any other line
   * keeps its printed label.
   */
  summary: Record<string, number>;
  rate_of_return_pct: number | null;
  sources: PlanSource[];
  investments: PlanInvestment[];
}

const MONEY = /-?\$[\d,]+\.\d{2}/g;
const cents = (s: string): number => Math.round(Number(s.replace(/[$,]/g, "")) * 100);
const usDate = (s: string): string => {
  const [m, d, y] = s.split("/");
  return `${y}-${m!.padStart(2, "0")}-${d!.padStart(2, "0")}`;
};

/** Browser print headers and footers that land between a page's lines. */
const JUNK = /^\s*(?:https?:\/\/\S+.*|.*Statement Details\s+\d{1,2}\/\d{1,2}\/\d{2},\s+\d{1,2}:\d{2}\s*[AP]M|Page \d+ of \d+)\s*$/;

const SUMMARY_KEYS: [RegExp, string][] = [
  [/^beginning balance/i, "beginning"],
  [/^your rollover/i, "rollover"],
  [/^your contributions/i, "employee"],
  [/^employer contributions/i, "employer"],
  [/^exchange in/i, "exchange_in"],
  [/^exchange out/i, "exchange_out"],
  [/^withdrawals?/i, "withdrawals"],
  [/^forfeitures?/i, "forfeitures"],
  [/^fees?\b|^administrative/i, "fees"],
  [/^dividends?/i, "dividends"],
  [/^change (?:on|in) market value/i, "market_change"],
  [/^ending balance/i, "ending"],
  [/^vested balance/i, "vested"],
];

/** How money from a source is taxed when it comes out, and what kind of money it was going in. */
export function classifySource(name: string): { treatment: SourceTreatment; kind: SourceKind } {
  const roth = /\broth\b/i.test(name);
  const treatment: SourceTreatment = roth ? "roth" : /after[-\s]?tax/i.test(name) ? "after_tax" : "traditional";
  const kind: SourceKind = /conversion|\bIPC\b|in[-\s]?plan/i.test(name)
    ? "conversion"
    : /rollover/i.test(name)
      ? "rollover"
      : /after[-\s]?tax/i.test(name) && !roth
        ? "after_tax"
        : /employer|match|profit|safe harbor|non[-\s]?elective|company/i.test(name)
          ? "employer"
          : /pre[-\s]?tax|before[-\s]?tax|roth|deferral|elective|employee|salary/i.test(name)
            ? "deferral"
            : "other";
  return { treatment, kind };
}

/** The lines of one section: from its heading to the next "Your …" heading. */
function section(lines: string[], heading: RegExp): string[] {
  const start = lines.findIndex((l) => heading.test(l));
  if (start < 0) return [];
  const out: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (/^\s*(?:Your [A-Z][A-Za-z]+(?: [A-Za-z]+)*\s{2,}Statement Period|Your Account (?:Activity|Information)|Detailed Transaction History|Market Value of Your Account)\b/.test(l)) break;
    out.push(l);
  }
  return out;
}

/** Text left of the first amount on a line, without the gap. */
const leftText = (l: string): string => l.trim().replace(/\s{2,}.*$/, "");

function parseSources(lines: string[]): PlanSource[] {
  const body = section(lines, /^\s*Your Contribution Summary\b/);
  const headerEnd = body.findIndex((l) => /Percent\s+Balance/i.test(l));
  // Sources are separated by blank lines; a name split across a page break leaves a group with no numbers, which joins the next.
  const groups: { words: string[]; row: string | null }[] = [];
  let current: { words: string[]; row: string | null } = { words: [], row: null };
  const close = () => {
    if (current.row) {
      groups.push(current);
      current = { words: [], row: null };
    }
  };
  for (const l of body.slice(headerEnd + 1)) {
    if (!l.trim()) {
      close();
      continue;
    }
    const amounts = l.match(MONEY) ?? [];
    if (amounts.length >= 3) {
      if (current.row) close();
      const prefix = l.slice(0, l.indexOf("$")).trim();
      if (prefix) current.words.push(prefix);
      current.row = l;
    } else {
      current.words.push(l.trim());
    }
  }
  close();
  return groups.map(({ words, row }) => {
    const amounts = row!.match(MONEY)!.map(cents);
    const pct = row!.match(/(\d{1,3}(?:\.\d+)?)%/);
    const name = words.join(" ").replace(/-\s+/g, "-").replace(/\s+/g, " ").trim();
    // Columns: period to date, inception to date, vested %, balance, vested balance. Older layouts drop inception.
    const [period, inception, balance, vested] = amounts.length >= 4 ? amounts : [amounts[0]!, null, amounts[1]!, amounts[2]!];
    return {
      name,
      period_cents: period!,
      inception_cents: inception ?? null,
      vested_pct: pct ? Number(pct[1]) : null,
      balance_cents: balance!,
      vested_cents: vested ?? null,
      ...classifySource(name),
    };
  });
}

/** Asset-class headings printed above the funds in each class. */
const CLASS_LABEL = /^(?:(?:Large|Mid|Small) Cap|International|Bonds?|Income|Stable Value|Short-Term|Money Market|Blended Fund Investments|Stock|Company Stock|Specialty|Domestic Equity|Tier [IV]+.*)$/i;

function parseInvestments(lines: string[]): PlanInvestment[] {
  const body = section(lines, /^\s*Market Value of Your Account\b/);
  const out: PlanInvestment[] = [];
  let words: string[] = [];
  for (const l of body) {
    if (!l.trim()) {
      words = [];
      continue;
    }
    const shares = l.match(/(?<![$\d,.])\d[\d,]*\.\d{3,}\b/g) ?? [];
    const amounts = l.match(MONEY) ?? [];
    if (shares.length >= 1 && amounts.length >= 2) {
      const prefix = l.slice(0, l.search(/\s{2,}\d/)).trim();
      const name = [...words.filter((w) => !CLASS_LABEL.test(w)).slice(-2), prefix].filter(Boolean).join(" ");
      const n = shares.map((s) => Number(s.replace(/,/g, "")));
      const money = amounts.map(cents);
      out.push({
        name,
        shares_start: n.length >= 2 ? n[0]! : null,
        shares_end: n.at(-1)!,
        price_end_cents: money.length >= 4 ? money[money.length - 3]! : null,
        value_start_cents: money.length >= 2 ? money[money.length - 2]! : null,
        value_end_cents: money.at(-1)!,
      });
      words = [];
    } else if (amounts.length === 0 && !/^\s*(?:Investment|Shares as of|Displayed in)/i.test(l) && !/\d{2}\/\d{2}\/\d{4}/.test(l)) {
      words.push(l.trim());
    } else {
      words = [];
    }
  }
  // A fund held at neither date is one the plan offered once, not a holding.
  return out.filter((f) => f.value_end_cents !== 0 || (f.value_start_cents ?? 0) !== 0);
}

export function parseRetirementStatement(pages: string[]): ParsedRetirementStatement {
  const lines = pages
    .join("\n")
    .split("\n")
    .filter((l) => !JUNK.test(l));
  const text = lines.join("\n");
  const period = text.match(/Your Account Summary\s+Statement Period:\s*(\d{1,2}\/\d{1,2}\/\d{4})\s+to\s+(\d{1,2}\/\d{1,2}\/\d{4})/);
  if (!period) throw new DocumentParseError("No statement period on the account summary.");

  const summary: Record<string, number> = {};
  for (const l of section(lines, /^\s*Your Account Summary\b/)) {
    const m = l.match(/^\s*([A-Za-z][A-Za-z '()/-]*?[A-Za-z)])\s{2,}(-?\$[\d,]+\.\d{2})\s*$/);
    if (!m) continue;
    const key = SUMMARY_KEYS.find(([re]) => re.test(m[1]!))?.[1] ?? m[1]!.toLowerCase();
    summary[key] = cents(m[2]!);
  }
  const rate = text.match(/This Period\s+(-?\d+(?:\.\d+)?)%/);

  // The plan's name sits above the person's name: the line naming a plan, left column.
  const head = lines.slice(0, lines.findIndex((l) => /Your Account Summary/.test(l)));
  const planAt = head.findIndex((l) => /\b(?:401\(k\)|403\(b\)|457|Plan)\b/i.test(leftText(l)) && !/Statement/i.test(leftText(l)));
  const plan = planAt >= 0 ? leftText(head[planAt]!) : null;
  const person = planAt >= 0 ? head.slice(planAt + 1).map(leftText).find((t) => /^[A-Z][A-Z.'-]+(?: [A-Z][A-Z.'-]*)+$/.test(t)) ?? null : null;

  const sources = parseSources(lines);
  if (!sources.length && summary.ending === undefined) throw new DocumentParseError("No balances or sources found.");
  return {
    plan,
    person_name: person,
    period_start: usDate(period[1]!),
    period_end: usDate(period[2]!),
    summary,
    rate_of_return_pct: rate ? Number(rate[1]) : null,
    sources,
    investments: parseInvestments(lines),
  };
}

/** "Q3 2026", "2026 to date", "2026", or "since 2016". */
export function statementSpan(start: string, end: string): string {
  const y = end.slice(0, 4);
  const quarterStart: Record<string, string> = { "03-31": "01-01", "06-30": "04-01", "09-30": "07-01", "12-31": "10-01" };
  const md = end.slice(5);
  if (start.slice(0, 4) === y && quarterStart[md] === start.slice(5) && md !== "12-31") return `Q${Math.ceil(Number(end.slice(5, 7)) / 3)} ${y}`;
  if (start === `${y}-01-01`) return md === "12-31" ? y : `${y} to date`;
  if (start.slice(0, 4) === y && quarterStart[md] === start.slice(5)) return `Q4 ${y}`;
  return `since ${start.slice(0, 4)}`;
}

export function planType(plan: string | null): string {
  const m = plan?.match(/401\(k\)|403\(b\)|457\(b\)|457/i);
  return m ? m[0].replace(/\(K\)/, "(k)").replace(/\(B\)/, "(b)") : "Retirement plan";
}

export const retirementStatementParser: DocumentParser = {
  id: "retirement_statement",
  label: "Retirement plan statement",
  detect: (text) => /Retirement Savings Statement/i.test(text) && /Your Contribution Summary/i.test(text) && /Your Account Summary/i.test(text),
  parse(pages): ParsedDocument {
    const s = parseRetirementStatement(pages);
    return {
      parser: "retirement_statement",
      kind: "brokerage_statement",
      title: `${planType(s.plan)} statement, ${statementSpan(s.period_start, s.period_end)}`,
      issuer: /NetBenefits|Fidelity/i.test(pages.join("\n")) ? "Fidelity" : null,
      person_name: s.person_name,
      doc_date: s.period_end,
      year: Number(s.period_end.slice(0, 4)),
      retirement_statement: s,
    };
  },
};
