import { DocumentParseError, type DocumentParser, type ParsedPaycheck, type PaycheckLine, type PayLineKind } from "./types.ts";

/**
 * ADP "Earnings Statement" pay stubs, as `pdftotext -layout` prints them: a
 * left column (earnings, taxes, deductions) and a right column (retirement,
 * net pay, employer contributions), each line with this period and year to
 * date. One PDF may hold one stub or a whole year of them; a stub's second
 * page (the check copy, prior-period detail) carries no amounts we need.
 */

const AMOUNT = /^\(?-?\$?\d{1,3}(?:,\d{3})*(?:\.\d{1,4})?\)?-?$/;

/** `1,234.56-` -> -123456. Accepts trailing or leading minus and parentheses. */
export function parseAmount(s: string): number {
  const t = s.trim();
  const negative = t.endsWith("-") || t.startsWith("-") || t.startsWith("(");
  const n = Number(t.replace(/[^\d.]/g, ""));
  if (!Number.isFinite(n)) throw new DocumentParseError(`Not an amount: ${s}`);
  return (negative ? -1 : 1) * Math.round(n * 100);
}

/** `08/31/2026` -> `2026-08-31`. */
export function usDate(us: string): string {
  const m = us.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (!m) throw new DocumentParseError(`Not a date: ${us}`);
  return `${m[3]}-${m[1]!.padStart(2, "0")}-${m[2]!.padStart(2, "0")}`;
}

/** Split a line into cells separated by two or more spaces. */
function cells(s: string): string[] {
  return s.trim().split(/\s{2,}/).filter(Boolean);
}

const LEFT_SECTIONS = /^(earnings|taxes|statutory deductions|benefits|deductions|before-tax deductions|after-tax deductions|voluntary deductions|other|other deductions)$/i;
const RIGHT_SECTIONS = /^(retirement|net pay distribution|other benefits and information|personal time balance|deposits|employer contributions)$/i;

/** What a pay stub line is, from its label and the section it's in, and for life insurance whether it's printed negative. */
export function lineKind(rawLabel: string, section: string, negative = false): PayLineKind {
  const label = rawLabel.replace(/^\*+/, "").toLowerCase().replace(/\s+/g, " ").trim();
  const s = section.toLowerCase();
  if (/^total\b/.test(label)) return "total";
  if (label === "net pay") return "net";
  if (/offset/.test(label)) return "offset";
  if (/espp.*(disq|dispos|qualif)/.test(label)) return "espp_income";
  if (/espp|stock purchase/.test(label)) return "espp";
  if (/(employer|er\b).*match|match.*employer|401k?employermatch|401k? match/.test(label)) return "401k_match";
  if (/401\s*\(?k\)?|403\s*\(?b\)?|457|savings plus/.test(label)) {
    if (/roth/.test(label)) return "401k_roth";
    if (/after[ -]?tax/.test(label)) return "401k_aftertax";
    return "401k_pretax";
  }
  if (/hsa/.test(label)) return /\ber\b|employer|seed|lump/.test(label) ? "hsa_employer" : "hsa";
  if (/fsa|flexible spending|dependent care/.test(label)) return "fsa";
  if (/federal income|fed income|fed withholding|federal withholding|\bfit\b/.test(label)) return "federal_tax";
  if (/social security|oasdi|fica/.test(label)) return "ss_tax";
  if (/medicare/.test(label)) return "medicare_tax";
  if (/cares|pfml|paid family|paid leave|\bsdi\b|\bfli\b|\bltc\b/.test(label) && (s.startsWith("tax") || /cares|pfml|paid family/.test(label))) return "state_payroll_tax";
  if (/state income|\bsit\b|^[a-z]{2} (state )?(income )?tax|withholding tax/.test(label)) return "state_tax";
  if (/city|local|county|school district/.test(label)) return "local_tax";
  if (/imputed/.test(label)) return "imputed";
  if (/group term life|\bgtl\b|life ins/.test(label)) {
    // Taken out of the check it's a premium the person pays. Otherwise it's the value of the employer's cover, which is taxed.
    if (!/deduction/.test(s) && (!negative || s.startsWith("earning"))) return "imputed";
    return /before-tax/.test(s) ? "health" : "other_deduction";
  }
  if (/stock award|rsu|restricted stock|stock unit/.test(label)) return "stock";
  if (/bonus|incentive|commission|award|spot/.test(label)) return "bonus";
  if (/salary|regular|hourly|overtime|holiday|vacation|\bpto\b|sick|retro|shift/.test(label)) return "regular";
  if (/medical|dental|vision|health|insurance|premium/.test(label)) return "health";
  if (s.startsWith("earning")) return "other_earnings";
  if (s.startsWith("tax")) return "other_tax";
  if (/other benefits|information|employer/.test(s)) return "info";
  return "other_deduction";
}

interface Half {
  label: string;
  nums: string[];
  trailing: string[];
}

function readHalf(text: string): Half | null {
  const cs = cells(text);
  if (cs.length === 0) return null;
  const label: string[] = [];
  const nums: string[] = [];
  const trailing: string[] = [];
  for (const c of cs) {
    if (AMOUNT.test(c) && /\d\.\d/.test(c)) nums.push(c);
    else if (nums.length) trailing.push(c);
    else label.push(c);
  }
  return { label: label.join(" ").replace(/\s+/g, " ").trim(), nums, trailing };
}

/** Assign a line's amounts: one is year to date, two are this period and YTD, more lead with rate and hours. */
function amounts(nums: string[]): Pick<PaycheckLine, "current_cents" | "ytd_cents" | "hours" | "rate"> {
  const v = nums.map(parseAmount);
  if (v.length === 1) return { current_cents: null, ytd_cents: v[0]!, hours: null, rate: null };
  if (v.length === 2) return { current_cents: v[0]!, ytd_cents: v[1]!, hours: null, rate: null };
  if (v.length === 3) return { current_cents: v[1]!, ytd_cents: v[2]!, hours: v[0]! / 100, rate: null };
  return { current_cents: v[v.length - 2]!, ytd_cents: v[v.length - 1]!, hours: v[v.length - 3]! / 100, rate: v[v.length - 4]! / 100 };
}

const takenOut = (l: Pick<PaycheckLine, "current_cents" | "ytd_cents">) => (l.current_cents || l.ytd_cents || 0) < 0;

/** The column where the right half of the stub begins. */
function splitColumn(lines: string[]): number {
  for (const l of lines) {
    if (/Earnings/.test(l) && /Year-to-Date/i.test(l)) {
      const m = /_{8,}/.exec(l.slice(60));
      if (m) return 60 + m.index;
    }
  }
  for (const l of lines) {
    const i = l.search(/\bRetirement\b|\bNet Pay\b/);
    if (i > 40) return i;
  }
  return 79;
}

function headerValue(text: string, label: RegExp): string | null {
  const m = text.match(label);
  return m ? m[1]!.trim() : null;
}

/** Read the first page of one stub. Returns null for pages that aren't a stub's first page. */
export function parseStubPage(page: string): ParsedPaycheck | null {
  if (!/Earnings Statement/i.test(page) || !/Net Pay/i.test(page) || !/Total Earnings|Gross Pay/i.test(page)) return null;
  const lines = page.split("\n");
  const split = splitColumn(lines);

  const payDate = headerValue(page, /(?:Advice|Pay|Check) Date:\s*(\d{1,2}\/\d{1,2}\/\d{4})/i);
  if (!payDate) throw new DocumentParseError("The stub has no pay date.");
  const period = page.match(/Period (?:Beg\/End|Beginning|Start)[^\d]*(\d{1,2}\/\d{1,2}\/\d{4})\s*(?:-|to)?\s*(?:Period End(?:ing)?:\s*)?(\d{1,2}\/\d{1,2}\/\d{4})?/i);
  const advice = headerValue(page, /(?:Advice|Check|Voucher) (?:Number|No\.?):\s*(\w+)/i);

  // Header block: employer at the left, employee at the right.
  const bodyStart = lines.findIndex((l) => /Basis of Pay|^\s*Earnings\s+Rate|_{20,}/.test(l));
  const head = lines.slice(0, bodyStart > 0 ? bodyStart : 20);
  let employer: string | null = null;
  for (const l of head) {
    const left = l.slice(0, Math.min(split, 70)).trim();
    if (!left || /Page \d|Statement|^\d|^[A-Z0-9]{1,4}$|inquiries|^[\d-]+$/.test(left)) continue;
    if (/[a-z]/.test(left) && /\s/.test(left)) {
      employer = left.replace(/\s{2,}.*/, "").trim();
      break;
    }
  }
  if (!employer) throw new DocumentParseError("The stub doesn't name the employer.");
  let employeeName: string | null = null;
  let homeState: string | null = null;
  const afterIds = head.findIndex((l) => /Batch Number|Advice Number/i.test(l));
  for (const l of head.slice(afterIds + 1)) {
    const right = l.slice(Math.min(split, 70)).trim();
    if (!right) continue;
    const st = right.match(/,\s*([A-Z]{2})\s+\d{5}/);
    if (st) {
      homeState = st[1]!;
      break;
    }
    if (!employeeName && /^[A-Za-z][A-Za-z.'-]+(\s+[A-Za-z.'-]+)+$/.test(right) && !/Number|Date|Statement/.test(right)) employeeName = right;
  }

  const out: PaycheckLine[] = [];
  let leftSection = "Earnings";
  let rightSection = "";
  let distribution = false;
  let depositMask: string | null = null;
  let taxablePeriod: number | null = null;
  let taxableYtd: number | null = null;
  let want: "period" | "year" | null = null;
  for (let i = Math.max(bodyStart, 0); i < lines.length; i++) {
    const line = lines[i]!;
    if (/Automatic ?Data Processing|^\s*Page \d/.test(line)) continue;
    const leftText = line.slice(0, split);
    const rightText = line.slice(split);

    const left = readHalf(leftText);
    if (left) {
      if (left.nums.length === 0) {
        if (LEFT_SECTIONS.test(left.label)) leftSection = left.label;
      } else if (left.label && !/^Rate|Hours/.test(left.label)) {
        const read = amounts(left.nums);
        out.push({ section: leftSection, label: left.label, kind: lineKind(left.label, leftSection, takenOut(read)), ...read });
      }
    }

    const right = readHalf(rightText);
    if (!right) continue;
    if (want && right.nums.length === 1 && !right.label) {
      const v = parseAmount(right.nums[0]!);
      if (want === "period") taxablePeriod = v;
      else taxableYtd = v;
      want = null;
      continue;
    }
    if (/taxable\s+wages for the period/i.test(right.label)) {
      want = "period";
      if (right.nums.length) {
        taxablePeriod = parseAmount(right.nums[0]!);
        want = null;
      }
      continue;
    }
    if (/taxable\s+wages for the year/i.test(right.label)) {
      want = "year";
      if (right.nums.length) {
        taxableYtd = parseAmount(right.nums[0]!);
        want = null;
      }
      continue;
    }
    if (right.nums.length === 0) {
      if (RIGHT_SECTIONS.test(right.label)) {
        rightSection = right.label;
        distribution = /distribution|deposits/i.test(right.label);
      } else if (/This Period|Year-to-Date|Description|Excluded/i.test(right.label)) continue;
      continue;
    }
    if (/personal time/i.test(rightSection)) continue;
    if (distribution && /X{3,}\d{4}|\d{4}$/.test(right.label)) {
      depositMask = right.label.match(/(\d{4})\s*$/)?.[1] ?? depositMask;
      continue;
    }
    if (/^net pay$/i.test(right.label)) {
      out.push({ section: "Net Pay", label: "Net Pay", kind: "net", ...amounts(right.nums) });
      rightSection = "";
      continue;
    }
    const section = rightSection || "Other Benefits and Information";
    const read = amounts(right.nums);
    out.push({ section, label: right.label, kind: lineKind(right.label, section, takenOut(read)), ...read });
  }

  const total = out.find((l) => l.kind === "total" && /earnings|gross/i.test(l.label));
  const gross = total?.current_cents ?? out.filter((l) => ["regular", "bonus", "stock", "other_earnings"].includes(l.kind)).reduce((n, l) => n + (l.current_cents ?? 0), 0);
  const net = out.find((l) => l.kind === "net");
  if (!net) throw new DocumentParseError("The stub has no net pay.");
  return {
    employer,
    employee_name: employeeName,
    pay_date: usDate(payDate),
    period_start: period?.[1] ? usDate(period[1]) : null,
    period_end: period?.[2] ? usDate(period[2]) : null,
    advice_number: advice,
    gross_cents: gross,
    net_cents: net.current_cents ?? 0,
    federal_taxable_cents: taxablePeriod,
    federal_taxable_ytd_cents: taxableYtd,
    deposit_mask: depositMask,
    home_state: homeState,
    lines: out,
  };
}

export const paystubParser: DocumentParser = {
  id: "adp-earnings-statement",
  label: "Pay stubs (ADP earnings statements)",
  detect: (text) => /Earnings Statement/i.test(text) && /Net Pay/i.test(text) && /Year-to-Date|YTD/i.test(text),
  parse(pages) {
    const paychecks = pages.map(parseStubPage).filter((p): p is ParsedPaycheck => p !== null);
    if (paychecks.length === 0) throw new DocumentParseError("No pay stub found in the file.");
    paychecks.sort((a, b) => a.pay_date.localeCompare(b.pay_date));
    const firstP = paychecks[0]!;
    const lastP = paychecks[paychecks.length - 1]!;
    return {
      parser: "adp-earnings-statement",
      kind: "paystub",
      title: paychecks.length === 1 ? `${firstP.employer} pay stub ${firstP.pay_date}` : `${firstP.employer} pay stubs ${firstP.pay_date} to ${lastP.pay_date}`,
      issuer: firstP.employer,
      person_name: firstP.employee_name,
      doc_date: lastP.pay_date,
      year: Number(lastP.pay_date.slice(0, 4)),
      paychecks,
    };
  },
};
