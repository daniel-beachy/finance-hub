import type { DocumentKind, ParsedDocument } from "./types.ts";

/**
 * Recognize financial documents no parser reads yet, so they're kept, filed
 * by kind and year, and searchable by their text. Order matters: the first
 * rule that matches wins.
 */
const RULES: { kind: DocumentKind; title: string; test: RegExp }[] = [
  { kind: "tax_return", title: "Federal tax return", test: /U\.?S\.? Individual Income Tax Return|Amended U\.?S\.? Individual Income Tax Return|Form 1040-?X?\b[\s\S]{0,200}(?:Filing Status|Your first name)/i },
  { kind: "tax_return", title: "State tax return", test: /Individual Income Tax Return[\s\S]{0,300}(?:Resident|Nonresident|Part-Year)|Form (?:[A-Z]{2}-?40(?:-[A-Z]{1,2})?|IT-201|540|M1)\b/i },
  { kind: "w2", title: "W-2", test: /Wage and Tax Statement/i },
  { kind: "1099", title: "1099", test: /Form 1099|1099-(?:B|DIV|INT|MISC|NEC|R|SA|G|K|Q|CONSOLIDATED)|Consolidated Form 1099/i },
  { kind: "3922", title: "ESPP Form 3922", test: /Form 3922|Transfer of Stock Acquired Through an Employee Stock Purchase/i },
  { kind: "tax_form", title: "Tax form", test: /Form 1098-T|Tuition Statement|Form 1099-Q|Form W-4|Tax Withholding Estimator|Form 8889|Form 8606|Form 3921|Form 1040-ES|Estimated Tax/i },
  { kind: "1098", title: "1098", test: /Form 1098|Mortgage Interest Statement|Tuition Statement/i },
  { kind: "5498", title: "5498", test: /Form 5498|IRA Contribution Information|HSA, Archer MSA/i },
  { kind: "1095", title: "1095", test: /Form 1095|Health Coverage|Health Insurance Marketplace Statement/i },
  { kind: "pay_summary", title: "Pay summary", test: /Historical Summary|Payroll Summary|Year[- ]End Summary|Pay Statement Summary/i },
  { kind: "brokerage_statement", title: "Investment statement", test: /Investment Report|Brokerage Statement|Retirement Savings Statement|Account Statement[\s\S]{0,400}(?:Holdings|Positions)|NetBenefits|Statement of Account/i },
  { kind: "bank_statement", title: "Bank statement", test: /Beginning Balance[\s\S]{0,2000}Ending Balance|Statement Period[\s\S]{0,400}(?:Checking|Savings)/i },
  { kind: "employment", title: "Offer letter", test: /offer letter|pleased to offer|offer of employment|we are excited to offer|Total Rewards Statement|compensation (?:summary|statement)/i },
  { kind: "employment", title: "Relocation", test: /relocation (?:benefit|repayment|policy|expense|package|agreement|services)|gross-?up/i },
  { kind: "housing", title: "Lease", test: /lease agreement|rental agreement|residential lease|sublease agreement|monthly rent/i },
  { kind: "insurance", title: "Insurance policy", test: /Declarations Page|Policy Declarations|Certificate of (?:Insurance|Coverage)|Insurance ID Card|Evidence of Coverage|(?:Auto|Renters?|Homeowners?|Umbrella|Life|Disability) Insurance Policy|Policy Period[\s\S]{0,400}Premium/i },
  { kind: "loan", title: "Loan document", test: /Promissory Note|Loan Agreement|Truth[- ]in[- ]Lending|Loan Estimate|Closing Disclosure|Retail Installment (?:Sale )?Contract|Loan Statement|Student Loan|Payoff (?:Statement|Quote)/i },
  { kind: "benefits", title: "Benefits document", test: /Summary Plan Description|Summary of Benefits|Benefits Confirmation|Open Enrollment|Explanation of Benefits|Total Rewards/i },
  // Last, so anything more specific wins: a purchase worth keeping for a return, a warranty or an FSA claim.
  { kind: "receipt", title: "Receipt", test: /^[\s\S]{0,1500}?\b(?:Receipt|Invoice|Order Confirmation|Order Summary|Order Details)\b[\s\S]{0,4000}?\b(?:Grand Total|Order Total|Amount Paid|Total Paid|Total Charged|Total)\b/i },
];

const TAX_YEAR = /(?:Tax Year|for (?:the )?(?:calendar )?year|Form \w+-?\w*\s+)(20\d\d)\b|\b(20\d\d)\s+(?:Form|W-2|1099)/i;

/** Known issuers whose name in the text is worth showing. */
const ISSUERS = /(Fidelity|Charles Schwab|Vanguard|Capital One|Chase|Citi(?:bank)?|T\. Rowe Price|ADP|Internal Revenue Service|Department of the Treasury|Wells Fargo|Bank of America|E\*TRADE|Morgan Stanley|Merrill|Robinhood|Ally Bank|Discover)/;

/**
 * A benefits booklet or guide names itself in its first lines. Checked before
 * the rules, because a booklet also mentions offers, health coverage and tax
 * forms further in.
 */
const BENEFITS_TITLE = /^[\s\S]{0,800}?\b(?:Benefits?\s+(?:Summary|Booklet|Guide|Overview)|Summary\s+of\s+Benefits(?:\s+and\s+Coverage)?|Summary\s+Plan\s+Description)\b/i;

export function classifyDocument(text: string, filename: string): ParsedDocument | null {
  const head = text.slice(0, 20_000);
  if (BENEFITS_TITLE.test(head)) {
    const y = head.match(/Effective (?:January 1, |01\/01\/)?(20\d\d)|\b(20\d\d) (?:Benefits|Summary)/i) ?? filename.match(/(20\d\d)/);
    const year = y ? Number(y[1] ?? y[2]) : null;
    const issuer = head.match(ISSUERS)?.[1] ?? null;
    return { parser: "classify", kind: "benefits", title: `${issuer ? `${issuer} ` : ""}Benefits summary${year ? ` ${year}` : ""}`, issuer, person_name: null, doc_date: null, year };
  }
  const rule = RULES.find((r) => r.test.test(head));
  if (!rule) return null;
  const y = head.match(TAX_YEAR) ?? filename.match(/(20\d\d)/);
  const year = y ? Number(y[1] ?? y[2]) : null;
  const issuer = head.match(ISSUERS)?.[1] ?? null;
  return {
    parser: "classify",
    kind: rule.kind,
    title: `${issuer && rule.kind !== "tax_return" ? `${issuer} ` : ""}${rule.title}${year ? ` ${year}` : ""}`,
    issuer,
    person_name: null,
    doc_date: null,
    year,
  };
}

/** True when text reads like a money document at all; used before keeping an unrecognized file found while scanning. */
export function looksFinancial(text: string): boolean {
  return classifyDocument(text, "") !== null;
}
