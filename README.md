# Finance Hub

A personal finance system that runs on your own Mac. It pulls transactions, balances and holdings from your banks through Plaid, stores them in a local SQLite database, and shows them in a local dashboard with a review inbox, budgets, recurring charges and alerts, investments and net worth, and a Claude connection. A later milestone adds projections.

The code is public. The data is not: nothing financial ever lives in this repo.

**Demo:** <https://daniel-beachy.github.io/finance-hub/> runs the real dashboard in your browser on made-up data. Edits you make there last until you reload.

**Status:** the foundation (M0), Plaid in Sandbox (M1), real accounts with backups and the daily sync (M2), file import (M3), categorizing and the Claude connection (M4), the dashboard (M5) and budgets, recurring charges and alerts (M6), and net worth and investments (M7) are built. The dashboard has Home, Transactions, Review, Spending, Budget, Recurring, Net worth, Investments, Accounts and Rules pages; every edit can be undone. Claude reads and edits the ledger through a local MCP server, including a weekly digest to review and a quarterly update for manual balances, grants and contribution room, and a weekly Sonnet run clears what it confidently can from Review. Projections (M8) are on the Plan page: retirement, taxes, Social Security and house decisions, with inputs filled from the data. A documents store keeps pay stubs, tax forms and statements, reads pay stubs and the Social Security Statement, and finds new ones in Downloads on its own. The full plan is in [docs/PLAN.md](docs/PLAN.md).

## What you need

- macOS (secrets are kept in the Keychain)
- Node 26 or newer
- A free Plaid account on the Trial plan, with its client ID and Sandbox secret
- poppler, for reading PDFs (`brew install poppler`)

## Setup

```bash
npm install
```

```bash
npm run fh -- setup
```

`setup` checks the Keychain for your Plaid keys and asks for any that are missing. Keys are never written to a file.

```bash
npm run build
```

```bash
npm run serve
```

Then open http://127.0.0.1:5202.

On a Mac, `npm run fh -- app` (also part of `install`) builds **Finance Hub.app** into `~/Applications`: double-click it and the dashboard opens in its own window. The app starts the local server and stops it when you quit. It's compiled on your Mac from `packages/server/macos/FinanceHub.swift` with the Xcode command line tools, so nothing is downloaded. Run it again after pulling changes to rebuild the dashboard. [docs/APP.md](docs/APP.md) explains how the same code runs as the static demo, the local dashboard and the app.

## Commands

| Command | What it does |
| --- | --- |
| `npm run fh -- init` | Create the data folder and database |
| `npm run fh -- setup` | Check or store Plaid keys in the Keychain |
| `npm run fh -- status` | Connections, slots used, recent syncs |
| `npm run fh -- sync` | Pull new data for every connection, import the inbox, then back up |
| `npm run fh -- import [path ...]` | Import files waiting in the inbox and scan Downloads for documents; with paths, import those files or folders (zips too) |
| `npm run fh -- documents [kind] [--year N]` | List kept documents |
| `npm run fh -- categorize` | Re-run the categorizer over everything not set by hand |
| `npm run fh -- review backfill --since <date>` | Also queue large and first-time charges from that date (normally only those after each account's first sync) |
| `npm run fh -- review runs` | What the weekly categorizing runs did |
| `npm run fh -- mcp` | The MCP server for Claude, over stdio (Claude starts it; you don't run it by hand) |
| `npm run fh -- backup` | Back up the database now, locally and to iCloud Drive |
| `npm run fh -- restore <file>` | Replace the database with a backup (asks first; keeps the old one) |
| `npm run fh -- replay` | Rebuild everything Plaid sent from the raw archive into a new file, and compare it with the live database |
| `npm run fh -- install` | Run `fh sync` every day at 06:30 (a launchd job), register the MCP server with Claude Code and print Claude desktop's config; `uninstall` turns the sync off |
| `npm run fh -- app` | Build the dashboard and Finance Hub.app (macOS), a window you double-click to open it |
| `npm run fh -- serve` | Start the dashboard and API on port 5202 |
| `npm run fh -- env sandbox` | Choose Sandbox or Production for new links |
| `npm run fh -- sandbox-link` | Create a test connection to Plaid's fake bank |
| `npm run fh -- demo-db` | Write a database of made-up data for the public demo |
| `npm run dev:demo` | Run the dashboard on made-up data at port 5201 |
| `npm run build:demo` | Build the public demo into `packages/web/dist` |
| `npm run check` | Lint, type-check and run the tests |
| `npm run check:pages` | Click through the built pages (needs Playwright; see the top of `scripts/check-pages.mjs`) |

## Where things live

| What | Where |
| --- | --- |
| Database, raw Plaid responses, logs | `~/Library/Application Support/finance-hub/` |
| Files waiting to import / imported | `inbox/` and `imported/` in the same folder |
| Pay stubs, tax forms, statements | `documents/` in the same folder, by kind and year |
| Plaid keys and access tokens | macOS Keychain, service `finance-hub` |
| Code | `packages/core` (logic), `packages/server` (CLI and local server), `packages/web` (dashboard) |

Every Plaid response, and every Plaid error, is saved to the `raw/` folder before anything is applied to the database, so history can be rebuilt even if the database is lost.

## Backups

- **After every full sync**, and after linking or syncing from the dashboard, the database is copied with `VACUUM INTO` to `backups/finance-YYYY-MM-DD.db`. The newest 14 copies are kept.
- That copy, plus any new raw Plaid responses and imported files, then goes to iCloud Drive › `Backups/finance-hub/`. iCloud keeps every daily copy for 30 days, then the first copy of each month forever. Only finished files go to iCloud, never the live database. If the copy fails, the sync still succeeds and an alert is recorded.
- **`fh restore <file>`** puts a backup back. The database it replaces is kept as `finance.db.before-restore`.
- **`fh replay`** rebuilds every Plaid connection from the raw archive alone, through the same code a live sync uses, and checks the transaction count and total per account against the live database. Categories, notes, rules and file imports aren't in the raw archive; the database backups cover those.
- **Plaid access tokens are not in any backup.** They live only in the Keychain. On a new Mac, move the `finance-hub` Keychain items by hand (Keychain Access, or `security find-generic-password -s finance-hub -a <name> -w`), or the connections will need relinking, which costs slots.

## The daily sync

`npm run fh -- install` adds a launchd job that runs `fh sync` at 06:30, or when the Mac wakes if it was asleep then. It also runs every hour, syncing only connections that haven't had a good sync since 06:00, so a Mac that wakes with no network catches up later in the day; it waits up to two minutes for the network and retries a network failure once. It logs to `logs/sync.log` in the data folder, and the Accounts page charts the last two weeks of syncs. It posts a macOS notification (at most once a day per bank) when a bank needs you to sign in again, a bank has gone a day without a good sync, a file in the inbox needs you, the iCloud copy fails, or a connection's Plaid access is about to expire.

The job runs through `/bin/bash`, so for the iCloud copy `/bin/bash` needs Full Disk Access (System Settings › Privacy & Security › Full Disk Access).

## Categorizing

Each new transaction goes through, in order: a category you or Claude set by hand (never changed by anything automatic), transfer matching between your own accounts, your rules, the merchant's remembered category, Plaid's category when Plaid is confident, and otherwise Review. On the Transactions page, open a transaction and choose **Make this a rule**: it shows how many existing transactions the rule would change before you save. The **Rules** page lists, edits, turns off and deletes rules. After any edit an **Undo** button appears for a few seconds.

**Real-data baseline:** 117 transactions waited in Review after the first full categorizing pass (2026-11-15, four institutions, 381 transactions), before any clearing. The number after the first clear with Claude goes here once it's done.

## Claude (MCP)

`npm run fh -- install` registers a local MCP server named `finance-hub` with Claude Code (`claude mcp add --scope user`) and prints the block to paste into Claude desktop's config. Claude then has tools to read the ledger (overview, transactions, spending summaries, cash flow, budgets, recurring charges, alerts, net worth by bucket, investments and contribution room, equity grants, the review queue, rules, sync status, and a read-only `run_sql`) and to change it (categorize, rules with a dry run, split, notes and tags, mark reviewed, pair transfers, budgets, account settings, manual balances, asset classes, equity grants, net worth snapshots, sync, undo). Read tools use a read-only database connection; `run_sql` accepts one `SELECT`, returns at most 500 rows and is stopped after 5 seconds. Everything Claude changes is logged with a `batch_id` that `undo` reverses. Six prompts are included: `clear-review-queue`, `weekly-review`, `month-close`, `quarterly-update`, `advisor-morning` and `advisor-weekly`. Linking or removing connections, reading secrets and deleting transactions are not exposed.

Two Claude desktop scheduled tasks run the advisor: a morning run (Monday to Saturday at 07:00, on Sonnet) and a weekly run (Sunday at 07:30, on Opus). Each one calls `run_instructions` and follows the prompt it returns. It files the notes you left in Review, clears what it understands, asks you one short question about the rest, and raises findings for anything with money or a deadline at stake. The morning run writes a brief and sends a Mac Hub alert only when something needs you; the weekly run always writes one. Each run and its usage are listed on the Advisor page. In Review you only say what a charge was and press Enter; Claude picks the category. The runs need the Claude app open.

## Limits to know about

- **Plaid's Trial plan allows 10 real connections for life.** Removing one does not give the slot back. The app asks before using a slot and never removes a connection at Plaid.
- **History depth is fixed when an account is linked.** The app always asks for the maximum, 24 months.
- The server only answers on `127.0.0.1` and refuses requests from other sites. It has no login, so don't expose the port.
- Fidelity support through Plaid is not confirmed yet. File import (M3) is the fallback.

## Importing files

Drop files on the Accounts page, or put them in `inbox/` and run `npm run fh -- import`. It reads:

- **OFX or QFX** downloads from any bank or card (Chase, Capital One, Citi and others)
- **Fidelity** account history (`History_for_Account_*.csv`), positions (`Portfolio_Positions_*.csv`) and NetBenefits activity

The first time a file's account can't be matched by its last four digits, the Accounts page asks which account it is and remembers the answer. Importing the same file twice adds nothing, and a later download that overlaps an earlier one adds only the new rows. An account fed by Plaid takes file rows only from before Plaid's first date, so nothing is counted twice. A file nothing can read stays in the inbox with an alert.

### Amazon orders

Amazon's data export says what each charge bought. Ask for it at Amazon under Account › Request Your Personal Information › Your Orders, and save the zip to `~/Downloads` as it is (already unzipped works too); the hourly sync finds it. Each order is matched to the card charge it explains, and Transactions and Review then show the items. Searching Transactions finds charges by item name.

- A match is exact when the items add up to the charge to the cent, on the card the order names, around the day it shipped.
- "Probably" means a gift card paid part of the order, and the export doesn't say how much. It's shown only when one order fits.
- A charge nothing fits stays unexplained, and so does a charge on a card that account never used.
- Addresses, gift messages, serial numbers and tracking numbers are never put in the database. The original zip, which has them, is kept in the private documents folder.
- The export is a snapshot. The Docs page asks for a new one each quarter when newer charges need it.

### Venmo

A bank row that only says "VENMO" gets the payment's memo and who it was with from Venmo's statement. On venmo.com, open Statements, pick a range (overlapping an earlier one is fine) and choose Download CSV; save it to Downloads and the hourly sync reads it.

- A payment paid from a linked bank or card is matched to that bank row to the cent, within a few days. Two equal payments close together are shown as "Probably".
- A cash-out to the bank shows every payment it carried: money people sent, less anything paid out of the Venmo balance in between.
- A payment made from the Venmo balance never reaches the bank, so it shows only inside a cash-out.
- If two of you use Venmo, download a statement from each account. Each person's payments and cash-outs are kept apart, and a row says whose Venmo it was.
- A Venmo row on a linked account that isn't in any statement (someone whose statement you haven't added, or a payment after it ends) stays unexplained.
- The statement's handle and its disclaimers aren't kept. The original CSV is kept in the private documents folder.
- The Docs page asks for a new statement each month when newer Venmo rows need one.

### Documents

PDFs go to the documents store: drop them on the Accounts page, put them in the inbox, or run `npm run fh -- import <file or folder>`. Each hourly sync also looks through `~/Downloads` (two levels down, inside zips too) and keeps the financial documents it finds; other PDFs are left alone. Pay stubs are read line by line and fill the Plan's pay, withholding and savings; the Social Security Statement fills the earnings record behind the Social Security estimate. Tax returns, W-2s, 1099s and other forms are kept and searchable. An employer's stock award export (`.xlsx`) fills equity grants with each award, its schedule and every vest's price and taxes; Investments then follows each vest through the sell, reinvest and move routine. A workplace plan's statement (the year-to-date or quarterly statement PDF from the plan's site) sets the 401(k)'s Roth and pre-tax split by itself and splits the year's contributions into your own deferrals and everything else. Brokerage and plan tax forms (consolidated 1099s, 1099-R, 5498, 5498-SA, and the broker's tax summary CSV) are read box by box: last year's sales set the capital loss carried into this year, and this year's tax summary adds the gains realized so far to the tax estimate. The Docs page's **To fetch** card lists what only you can download (the stock export after award season, the next pay stub, a yearly Social Security Statement) and when each is due. The **Docs** page shows them all. The watched folders are the `document_sources` setting. For the scheduled scan to read Downloads, macOS may ask to allow `node` (or `/bin/bash`) access to the Downloads folder (System Settings › Privacy & Security › Files and Folders).

## Not verified yet

- The Fidelity parsers against real downloads. They follow Fidelity's published export columns; the NetBenefits columns are a best guess until a real file is checked.

- Asking questions through Claude Code and Claude desktop on real data (the tools are tested, but not yet by Dan through Claude).

- The tax and retirement engines (`packages/core/src/tax`, `packages/core/src/projections`) are built and tested but not wired to real data, a page or Claude yet, so nothing has been checked against Dan's own return. They produce estimates, not advice. In particular:
  - The 2026 Form 1040 instructions were not published when the engine was written. It follows the 2025 worksheets line by line with the 2026 amounts, and its Tax Table method is checked against the published 2025 table.
  - The 2026 Social Security wage base was read from IRS Publication 15, not from the Social Security Administration's own page, which refused automated requests.
  - State income tax is not modeled for any state. The federal estimate says so on every result.
  - The federal estimate leaves out the alternative minimum tax, all credits, self-employment and rental income, and more; the full list is `FEDERAL_TAX_SIMPLIFICATIONS` in `packages/core/src/tax/federal.ts` and comes with every result.
  - The retirement projection leaves out required minimum distributions, Roth conversions, state tax and more, and taxes withdrawals approximately; the full list is `RETIREMENT_SIMPLIFICATIONS` in `packages/core/src/projections/retirement.ts`.
  - The default return, volatility and inflation figures for retirement are round planning numbers chosen by the builder, not sourced.
