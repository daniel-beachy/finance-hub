# Finance Hub: instructions for agents

A local personal finance system: Plaid and file imports into SQLite, a dashboard, and an MCP server for Claude. Public repo, private data.

## Read first

- `docs/PLAN.md` is the agreed spec and build plan. Build from it milestone by milestone. Don't re-decide what it settles; if it's wrong, follow its "When the plan is wrong" section.
- Project note (status, design agreed, decisions): `/Users/dbeachy/Library/Mobile Documents/iCloud~md~obsidian/Documents/obsidian-vault/70 Claude/AI Projects/Finance Hub.md`
- Playbook: `AI Projects Playbook.md` in the same vault folder.

## Hard rules

- This repo is public. Never commit real financial data, exports, databases, real merchant rules, screenshots of real data, or secrets. Fixtures are synthetic only.
- Real data lives in `~/Library/Application Support/finance-hub/`. On Dan's Mac that folder is a link to `~/brain/finances/hub/`, inside his private brain repo, where it is gitignored. Nothing from `~/brain` ever goes into this repo. Secrets live in the macOS Keychain.
- Plaid's Trial plan has 10 connections for life. Develop and test in Sandbox. Never call `/item/remove`. Never click or request "production access". Linking a real institution is always Dan's action.
- Never type bank or Plaid credentials. Dan enters them himself.
- Free only: no paid services or metered API keys.
- Money is integer cents; negative is money out.

## Standing direction from Dan (2026-11-30)

Make everything as automated, hands-off and proactive as possible. Finance Hub is meant to be a financial manager that already holds all of Dan's financial data, so it can answer anything about scenarios, big decisions, taxes, retirement and intentional spending.

- **Collect everything.** Import every document and number you can get: pay stubs, tax forms, Social Security statements, benefits documents. Keep the originals in the private data folder.
- **Derive, don't ask.** Fill every input from data and show where it came from. Ask Dan only for choices no document holds, like a retirement age, and let him override anything.
- **Run on its own.** Pick up new files without being told, and flag gaps (a missing pay stub, a stale statement) before Dan notices them.
- **Don't be conservative about collecting data.** Dan doesn't want to keep pointing this out. The hard rules above still apply.
