import { init } from "./0001_init.ts";
import { fileImport } from "./0002_file_import.ts";
import { changeBatches } from "./0003_change_batches.ts";
import { plaidCategoryMapFixes } from "./0004_plaid_category_map.ts";
import { reviewRuns } from "./0005_review_runs.ts";
import { recurringAlerts } from "./0006_recurring_alerts.ts";
import { wealth } from "./0007_wealth.ts";
import { accountSplit } from "./0008_account_split.ts";
import { documents } from "./0009_documents.ts";
import { benefits } from "./0010_benefits.ts";
import { equity } from "./0011_equity.ts";
import { retirementStatements } from "./0012_retirement_statements.ts";
import { taxForms } from "./0013_tax_forms.ts";
import { reviewHandoff } from "./0014_review_handoff.ts";
import { benefitResetsOn } from "./0015_benefit_resets_on.ts";
import { benefitUseNetwork } from "./0016_benefit_use_network.ts";
import { advisor } from "./0017_advisor.ts";
import { orders } from "./0018_orders.ts";
import { appPayments } from "./0019_app_payments.ts";
import { appPaymentPeople } from "./0020_app_payment_people.ts";
import { agentCheck } from "./0021_agent_check.ts";
import { investmentRemoved } from "./0022_investment_removed.ts";
import { investmentSync } from "./0023_investment_sync.ts";
import { findingResolved } from "./0024_finding_resolved.ts";
import { gifts } from "./0025_gifts.ts";
import { receipts } from "./0026_receipts.ts";
import { bills } from "./0027_bills.ts";
import { findingOutcomes } from "./0028_finding_outcomes.ts";

export interface Migration {
  id: number;
  name: string;
  sql: string;
}

/**
 * Migrations are TypeScript modules holding SQL text, not .sql files, so the
 * same list loads in Node, in the browser demo and on a Worker with no
 * filesystem. Never edit a migration that has shipped; add a new one.
 */
export const migrations: Migration[] = [
  { id: 1, name: "0001_init", sql: init },
  { id: 2, name: "0002_file_import", sql: fileImport },
  { id: 3, name: "0003_change_batches", sql: changeBatches },
  { id: 4, name: "0004_plaid_category_map", sql: plaidCategoryMapFixes },
  { id: 5, name: "0005_review_runs", sql: reviewRuns },
  { id: 6, name: "0006_recurring_alerts", sql: recurringAlerts },
  { id: 7, name: "0007_wealth", sql: wealth },
  { id: 8, name: "0008_account_split", sql: accountSplit },
  { id: 9, name: "0009_documents", sql: documents },
  { id: 10, name: "0010_benefits", sql: benefits },
  { id: 11, name: "0011_equity", sql: equity },
  { id: 12, name: "0012_retirement_statements", sql: retirementStatements },
  { id: 13, name: "0013_tax_forms", sql: taxForms },
  { id: 14, name: "0014_review_handoff", sql: reviewHandoff },
  { id: 15, name: "0015_benefit_resets_on", sql: benefitResetsOn },
  { id: 16, name: "0016_benefit_use_network", sql: benefitUseNetwork },
  { id: 17, name: "0017_advisor", sql: advisor },
  { id: 18, name: "0018_orders", sql: orders },
  { id: 19, name: "0019_app_payments", sql: appPayments },
  { id: 20, name: "0020_app_payment_people", sql: appPaymentPeople },
  { id: 21, name: "0021_agent_check", sql: agentCheck },
  { id: 22, name: "0022_investment_removed", sql: investmentRemoved },
  { id: 23, name: "0023_investment_sync", sql: investmentSync },
  { id: 24, name: "0024_finding_resolved", sql: findingResolved },
  { id: 25, name: "0025_gifts", sql: gifts },
  { id: 26, name: "0026_receipts", sql: receipts },
  { id: 27, name: "0027_bills", sql: bills },
  { id: 28, name: "0028_finding_outcomes", sql: findingOutcomes },
];
