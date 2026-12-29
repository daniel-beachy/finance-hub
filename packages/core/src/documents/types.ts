import type { ParsedRetirementStatement } from "./retirementStatement.ts";
import type { ParsedStockAwards } from "./stockAwards.ts";
import type { ParsedTaxForm } from "./taxForms.ts";

/** What document parsers read and return. Amounts are cents. */

/** One line of a pay stub, signed as the stub prints it (deductions negative). */
export interface PaycheckLine {
  section: string;
  label: string;
  kind: PayLineKind;
  current_cents: number | null;
  ytd_cents: number | null;
  hours: number | null;
  rate: number | null;
}

export type PayLineKind =
  | "regular"
  | "bonus"
  | "stock"
  | "other_earnings"
  | "imputed"
  | "federal_tax"
  | "ss_tax"
  | "medicare_tax"
  | "state_tax"
  | "state_payroll_tax"
  | "local_tax"
  | "other_tax"
  | "401k_pretax"
  | "401k_roth"
  | "401k_aftertax"
  | "401k_match"
  | "hsa"
  | "hsa_employer"
  | "espp"
  | "espp_income"
  | "fsa"
  | "health"
  | "offset"
  | "other_deduction"
  | "net"
  | "total"
  | "info";

export interface ParsedPaycheck {
  employer: string;
  employee_name: string | null;
  pay_date: string;
  period_start: string | null;
  period_end: string | null;
  advice_number: string | null;
  gross_cents: number;
  net_cents: number;
  federal_taxable_cents: number | null;
  federal_taxable_ytd_cents: number | null;
  /** Last four digits of the account the net pay went to. */
  deposit_mask: string | null;
  /** Two-letter state from the employee's address. */
  home_state: string | null;
  lines: PaycheckLine[];
}

export interface ParsedSsStatement {
  name: string | null;
  statement_date: string | null;
  birth_date: string | null;
  full_retirement_age: number | null;
  credits: number | null;
  /** Monthly benefit estimates by starting age, when the statement gives them. */
  retirement_monthly_cents: Record<string, number>;
  disability_monthly_cents: number | null;
  survivors_monthly_cents: Record<string, number>;
  family_max_monthly_cents: number | null;
  earnings: { year: number; ss_cents: number; medicare_cents: number | null }[];
  taxes_paid: { social_security_cents: number | null; medicare_cents: number | null };
  /** "pays about $830 for every $1,000": the scheduled share after the trust fund runs short. */
  trust_fund: { year: number; share: number } | null;
}

export interface ParsedDocument {
  parser: string;
  kind: DocumentKind;
  title: string;
  issuer: string | null;
  /** Name of the person the document is about, as printed. */
  person_name: string | null;
  doc_date: string | null;
  year: number | null;
  paychecks?: ParsedPaycheck[];
  ss_statement?: ParsedSsStatement;
  stock_awards?: ParsedStockAwards;
  retirement_statement?: ParsedRetirementStatement;
  tax_form?: ParsedTaxForm;
  data?: Record<string, unknown>;
}

export type DocumentKind =
  | "paystub"
  | "pay_summary"
  | "ss_statement"
  | "w2"
  | "1099"
  | "1098"
  | "5498"
  | "1095"
  | "3922"
  | "tax_form"
  | "tax_return"
  | "brokerage_statement"
  | "bank_statement"
  | "benefits"
  | "employment"
  | "housing"
  | "insurance"
  | "loan"
  | "receipt"
  | "stock_awards"
  | "order_history"
  | "payment_history"
  | "other";

export const DOCUMENT_KINDS: DocumentKind[] = [
  "paystub", "pay_summary", "ss_statement", "w2", "1099", "1098", "5498", "1095", "3922", "tax_form", "tax_return",
  "brokerage_statement", "bank_statement", "benefits", "employment", "housing", "insurance", "loan", "receipt", "stock_awards", "order_history", "payment_history", "other",
];

export interface DocumentParser {
  id: string;
  label: string;
  /** Gets all pages' text joined. */
  detect(text: string, filename: string): boolean;
  parse(pages: string[], filename: string): ParsedDocument;
}

export class DocumentParseError extends Error {}

/** Thrown by a store that has nothing to read a PDF with: the file itself may be fine. */
export class NoPdfReader extends Error {}

/**
 * Where documents are kept, and how their text is read. The Node server backs
 * it with `<data>/documents/` and `pdftotext`; the demo has none.
 */
export interface DocumentStore {
  /** Text of each page, keeping the layout. Empty when the file has no text layer. */
  pages(bytes: Uint8Array, filename: string): Promise<string[]>;
  /** Keep the original. `relPath` is relative to the documents folder; returns the path used. */
  save(relPath: string, bytes: Uint8Array): Promise<string>;
  /** A kept original, by the path `save` returned. */
  read(relPath: string): Promise<Uint8Array>;
}
