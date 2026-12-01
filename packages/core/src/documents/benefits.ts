import { DocumentParseError, type DocumentParser, type ParsedDocument } from "./types.ts";

/**
 * Benefit plan documents: an employer's Summary Plan Description (what each
 * plan covers) and a benefits enrollment summary (who is on which plan, and
 * any FSA election). What they say becomes rows in `benefits` (see
 * `../benefits.ts`), so allowances and free visits are tracked without anyone
 * typing them in.
 *
 * Written against EyeMed's and Delta Dental's sections of a corporate SPD and
 * a Businessolver "Benefit Summary". Anything they don't find is left out
 * rather than guessed.
 */

export interface VisionTerms {
  provider: string | null;
  /** The in-network glasses-and-contacts allowance (declining balance), and the out-of-network reimbursement cap. */
  materials_cents: number;
  materials_out_of_network_cents: number | null;
  exams_per_year: number;
  exam_out_of_network_cents: number | null;
  /** A once-per-lifetime LASIK/PRK allowance, when the plan has one. */
  surgery_cents: number | null;
  surgery_out_of_network_cents: number | null;
}

export interface DentalTerms {
  provider: string | null;
  cleanings_per_year: number;
}

export interface FsaTerms {
  /** Unused health care FSA money carried into the next year; the rest is lost. */
  carryover_cents: number | null;
  /** Days after the plan year ends to file claims for it. */
  claim_days: number | null;
}

export type CoverageType = "medical" | "vision" | "dental";

export interface Enrollment {
  employee: string | null;
  dependents: { name: string; relationship: string }[];
  plans: { type: CoverageType; name: string; provider: string | null; members: string[] }[];
  fsa: { name: string; limited_purpose: boolean; per_paycheck_cents: number; paychecks_per_year: number; annual_cents: number; effective: string | null }[];
}

export interface PlanDocument {
  type: "spd" | "enrollment";
  plan_year: number | null;
  employer: string | null;
  vision?: VisionTerms;
  dental?: DentalTerms;
  fsa?: FsaTerms;
  enrollment?: Enrollment;
}

const cents = (s: string): number => Math.round(Number(s.replace(/[$,]/g, "")) * 100);
const WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, once: 1, twice: 2 };
const count = (s: string): number | null => (/^\d+$/.test(s) ? Number(s) : (WORDS[s.toLowerCase()] ?? null));

const isSpd = (head: string, text: string) => /Summary Plan Description/i.test(head) && /EyeMed|Delta Dental|Flexible spending account/i.test(text);
const isEnrollment = (head: string) => /Benefit Summary Generated On/i.test(head);

function employerOf(flat: string): string | null {
  const named = flat.match(/\b([A-Z][\w&.']+(?: [A-Z][\w&.']+){0,3}?)(?: Corporation| Inc\.?| LLC)? \(hereinafter,? [“"]Employer[”"]\)/);
  return named ? named[1]!.trim() : null;
}

export function readSpd(text: string): PlanDocument {
  const flat = text.replace(/\s+/g, " ");
  const year = flat.match(/\b(20\d\d) Summary Plan Description/i) ?? flat.match(/in effect beginning January 1, (20\d\d)/i);
  const doc: PlanDocument = { type: "spd", plan_year: year ? Number(year[1]) : null, employer: employerOf(flat) };

  const materials = flat.match(/MATERIAL ALLOWANCE[^$]{0,60}\$([\d,]+(?:\.\d\d)?) Allowance(?: Up to \$([\d,]+(?:\.\d\d)?))?/i);
  if (materials) {
    const exam = flat.match(/\bExam \$\d+ copay (?:Up to \$([\d,]+)|Not covered)/i);
    const surgery = flat.match(/EYE SURGERY[\s\S]{0,400}?\$([\d,]+) Allowance(?: Up to \$([\d,]+))?/i);
    const examEvery = flat.match(/\bExam Once every (other )?calendar year/i);
    doc.vision = {
      provider: /EyeMed/.test(flat) ? "EyeMed" : null,
      materials_cents: cents(materials[1]!),
      materials_out_of_network_cents: materials[2] ? cents(materials[2]) : null,
      exams_per_year: examEvery?.[1] ? 0 : 1,
      exam_out_of_network_cents: exam?.[1] ? cents(exam[1]) : null,
      surgery_cents: surgery ? cents(surgery[1]!) : null,
      surgery_out_of_network_cents: surgery?.[2] ? cents(surgery[2]) : null,
    };
  }

  const cleanings = flat.match(/(\w+) prophylax[ie]s (?:are|is) covered (?:in )?(?:each|per|every) (?:calendar|plan) year/i);
  const cleaningsN = cleanings ? count(cleanings[1]!) : null;
  if (cleaningsN) doc.dental = { provider: /Delta Dental/i.test(flat) ? "Delta Dental" : null, cleanings_per_year: cleaningsN };

  const carry = flat.match(/carry ?over up to \$([\d,]+) in unused (?:General Purpose or Limited Purpose )?Health ?care FSA/i);
  const claim = flat.match(/You have (\d+) days (?:from|after) the end of the (?:plan )?year to file claims/i) ?? flat.match(/following (\d+) days after the end of the plan year/i);
  if (carry || claim) doc.fsa = { carryover_cents: carry ? cents(carry[1]!) : null, claim_days: claim ? Number(claim[1]) : null };
  return doc;
}

const PER_YEAR: [RegExp, number][] = [
  [/Semi-?\s*Monthly/i, 24],
  [/Bi-?\s*Weekly/i, 26],
  [/Weekly/i, 52],
  [/Monthly/i, 12],
];

/** A "Name  ...  Yes" row in a Covered Members table. */
const MEMBER = /^\s*([A-Z][A-Za-z.'-]+(?: [A-Z][A-Za-z.'-]*)+)\s{2,}Yes\s*$/gm;
/** A plan heading: "Vision - EyeMed", "Dental - Dental Plus Plan - Delta Dental". */
const HEADING = /^[ ]{0,4}([A-Z][^\n]*?) - ([^\n]+?)\s*$/gm;

export function readEnrollment(text: string): PlanDocument {
  const future = text.match(/Future as of (\d\d)\/(\d\d)\/(20\d\d)/);
  const generated = text.match(/Generated On (\d\d)\/(\d\d)\/(20\d\d)/);
  const year = future ? Number(future[3]) : generated ? Number(generated[3]) : null;
  const employee = text.match(/^\s*Name\s{2,}([A-Z][^\n]+?)\s*$/m)?.[1] ?? null;
  const dependents = [...text.matchAll(/^\s*([A-Z][A-Za-z.'-]+(?: [A-Z][A-Za-z.'-]*)+)\s{2,}(Spouse\/Domestic Partner|Spouse|Domestic Partner|Child|Son|Daughter)\b/gm)].map((m) => ({
    name: m[1]!,
    relationship: m[2]!,
  }));

  const headings = [...text.matchAll(HEADING)].filter((m) => !/^\s*(?:Dependents|Name)\b/.test(m[1]!));
  const plans: Enrollment["plans"] = [];
  const fsa: Enrollment["fsa"] = [];
  headings.forEach((h, i) => {
    const block = text.slice(h.index!, headings[i + 1]?.index ?? text.length);
    const label = h[1]!.trim();
    const rest = h[2]!.trim();
    if (/Coverage (?:Waived|Terminated)/i.test(rest)) return;
    const type = /^Medical$/i.test(label) ? "medical" : /^Vision$/i.test(label) ? "vision" : /^Dental$/i.test(label) ? "dental" : null;
    if (type) {
      const parts = rest.split(" - ").map((s) => s.trim());
      const members = [...new Set([...block.matchAll(MEMBER)].map((m) => m[1]!))];
      plans.push({ type, name: rest, provider: parts[parts.length - 1] ?? null, members });
      return;
    }
    if (/^Flexible Spending Accounts? \(health ?care\)$/i.test(label)) {
      const amount = block.match(/\$([\d,]+\.\d\d)/);
      if (!amount) return;
      const per = PER_YEAR.find(([re]) => re.test(block.slice(0, 400)))?.[1] ?? 24;
      const perPaycheck = cents(amount[1]!);
      const eff = block.match(/Effective Date\s+(\d\d)\/(\d\d)\/(20\d\d)/);
      const limited = /Limited Purpose/i.test(block);
      fsa.push({
        name: limited ? "Limited-purpose FSA" : "Health care FSA",
        limited_purpose: limited,
        per_paycheck_cents: perPaycheck,
        paychecks_per_year: per,
        // Elections are whole dollars; the per-paycheck amount is rounded to cents.
        annual_cents: Math.round((perPaycheck * per) / 100) * 100,
        effective: eff ? `${eff[3]}-${eff[1]}-${eff[2]}` : null,
      });
    }
  });
  return {
    type: "enrollment",
    plan_year: year,
    // The summary doesn't name the employer in a way worth trusting; the SPD does.
    employer: null,
    enrollment: { employee, dependents, plans, fsa },
  };
}

export const benefitsParser: DocumentParser = {
  id: "benefits",
  label: "Benefit plan document",
  detect(text) {
    const head = text.slice(0, 5_000);
    return isEnrollment(head) || isSpd(head, text);
  },
  parse(pages, filename): ParsedDocument {
    const text = pages.join("\n\f");
    const head = text.slice(0, 5_000);
    const plan = isEnrollment(head) ? readEnrollment(text) : readSpd(text);
    if (plan.type === "spd" && !plan.vision && !plan.dental && !plan.fsa) throw new DocumentParseError("Found no vision, dental or FSA terms in it.");
    const year = plan.plan_year ?? (filename.match(/(20\d\d)/) ? Number(filename.match(/(20\d\d)/)![1]) : null);
    const generated = text.match(/Generated On (\d\d)\/(\d\d)\/(20\d\d)/);
    const who = plan.employer ? `${plan.employer} ` : "";
    return {
      parser: "benefits",
      kind: "benefits",
      title: plan.type === "spd" ? `${who}${year ?? ""} Summary Plan Description`.replace(/\s+/g, " ").trim() : `${who}benefits enrollment${year ? ` for ${year}` : ""}`,
      issuer: plan.employer,
      person_name: plan.enrollment?.employee ?? null,
      doc_date: generated ? `${generated[3]}-${generated[1]}-${generated[2]}` : null,
      year,
      data: { plan_document: { ...plan, plan_year: year } },
    };
  },
};
