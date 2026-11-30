import { DocumentParseError, type DocumentParser, type ParsedSsStatement } from "./types.ts";

/** The Social Security Statement (Form SSA-7005) as downloaded from my Social Security. */

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

function longDate(s: string): string | null {
  const m = s.match(/([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})/);
  if (!m) return null;
  const month = MONTHS.indexOf(m[1]!.toLowerCase());
  if (month < 0) return null;
  return `${m[3]}-${String(month + 1).padStart(2, "0")}-${m[2]!.padStart(2, "0")}`;
}

const dollars = (s: string): number => Math.round(Number(s.replace(/[$,\s]/g, "")) * 100);

export function parseSsStatement(text: string): ParsedSsStatement {
  const flat = text.replace(/[ \t]+/g, " ");
  const firstLines = text.split("\n").slice(0, 6).join("\n");
  const statementDate = longDate(firstLines.match(/([A-Z][a-z]+ \d{1,2}, \d{4})/)?.[1] ?? "");
  const name = firstLines.match(/Statement\s*\n?\s*([A-Z][A-Z.'-]+(?:\s+[A-Z][A-Z.'-]*)+)\s{2,}/)?.[1]?.trim() ?? null;
  const birth = text.match(/birth:\s*([A-Za-z]+ \d{1,2},\s*\d{4})/i);
  const fra = flat.match(/full retirement age is (\d{2})/i);
  const credits = flat.match(/you have (\d+) credits/i);
  const disability = /disabled/i.test(text) ? text.match(/(?:payment would|^\s*)\s*be about \$([\d,]+)/im) : null;

  const survivors: Record<string, number> = {};
  const lines = text.split("\n");
  const grab = (re: RegExp, key: string) => {
    for (const l of lines) {
      const m = l.match(re);
      if (m) {
        survivors[key] = dollars(m[1]!);
        return;
      }
    }
  };
  grab(/Minor child:\s+\$([\d,]+)/, "minor_child");
  grab(/younger than age 16:\s+\$([\d,]+)/, "spouse_caring_for_child");
  grab(/Spouse, if benefits start at full retirement age:\s+\$([\d,]+)/, "spouse_at_full_retirement_age");
  const familyMax = text.match(/Total family benefits cannot be more than:\s+\$([\d,]+)/);

  // Retirement estimates, when the record has 40 credits: "At age 62 ... $1,234 a month".
  const retirement: Record<string, number> = {};
  for (const m of flat.matchAll(/(?:at|age)\s+(6[2-9]|70)\b[^$\n]{0,80}?\$([\d,]+)(?:\s+a month|\/month| per month)?/gi)) {
    const age = m[1]!;
    if (retirement[age] === undefined && /retire|age/i.test(m[0])) retirement[age] = dollars(m[2]!);
  }
  if (credits && Number(credits[1]) < 40) for (const k of Object.keys(retirement)) delete retirement[k];

  const earnings: ParsedSsStatement["earnings"] = [];
  for (const l of lines) {
    const m = l.match(/^\s{0,12}((?:19|20)\d\d)\s+(\$?[\d,]+|Not yet recorded)\s+(\$?[\d,]+|Not yet recorded)(?:\s|$)/);
    if (!m || /Not yet/.test(m[2]!)) continue;
    earnings.push({ year: Number(m[1]), ss_cents: dollars(m[2]!), medicare_cents: /Not yet/.test(m[3]!) ? null : dollars(m[3]!) });
  }
  // A range row ("1991-2000  $12,345") isn't by year; ignore. Keep years once.
  const byYear = new Map(earnings.map((e) => [e.year, e]));

  const ssPaid = flat.match(/Social Security taxes\s+Medicare taxes\s+You paid:\s*\$([\d,]+)\s+You paid:\s*\$([\d,]+)/i);
  const trust = flat.match(/In (\d{4}), Social Security would still be able to pay about \$([\d,]+) for\s+every \$1,000/i);

  if (!birth && byYear.size === 0) throw new DocumentParseError("This doesn't look like a Social Security Statement.");
  return {
    name,
    statement_date: statementDate,
    birth_date: birth ? longDate(birth[1]!) : null,
    full_retirement_age: fra ? Number(fra[1]) : null,
    credits: credits ? Number(credits[1]) : null,
    retirement_monthly_cents: retirement,
    disability_monthly_cents: disability ? dollars(disability[1]!) : null,
    survivors_monthly_cents: survivors,
    family_max_monthly_cents: familyMax ? dollars(familyMax[1]!) : null,
    earnings: [...byYear.values()].sort((a, b) => a.year - b.year),
    taxes_paid: { social_security_cents: ssPaid ? dollars(ssPaid[1]!) : null, medicare_cents: ssPaid ? dollars(ssPaid[2]!) : null },
    trust_fund: trust ? { year: Number(trust[1]), share: Number(trust[2]!.replace(/,/g, "")) / 1000 } : null,
  };
}

export const ssStatementParser: DocumentParser = {
  id: "ssa-statement",
  label: "Social Security Statement",
  detect: (text) => /Your Social Security Statement/i.test(text) && /Earnings Record/i.test(text),
  parse(pages) {
    const s = parseSsStatement(pages.join("\n"));
    const year = s.statement_date ? Number(s.statement_date.slice(0, 4)) : null;
    return {
      parser: "ssa-statement",
      kind: "ss_statement",
      title: `Social Security Statement${s.statement_date ? ` ${s.statement_date}` : ""}`,
      issuer: "Social Security Administration",
      person_name: s.name,
      doc_date: s.statement_date,
      year,
      ss_statement: s,
    };
  },
};
