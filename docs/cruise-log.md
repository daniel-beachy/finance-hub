# Cruise log

Newest last. One line per event: `YYYY-MM-DD HH:MM UTC | lock, done or blocked | item | note`.

## Log

2026-12-26 02:25 UTC | done | F1 | Fixed by the owner's own session before the runs began. Migration 0020 is taken (`app_payment_people`); the next one is 0021.

2026-12-26 04:00 UTC | done | - | Migration 0021 is taken too (`agent_check`); the next one is 0022.

2026-12-26 18:45 UTC | done | B23 | Fixed in the owner's own session, both parts. No migration used; the next one is still 0022. The Spending page's chart now draws `flow` from `packages/core/src/moneyFlow.ts`.

2026-12-27 17:06 UTC | lock | B1

2026-12-27 17:11 UTC | done | B1 | The first date moves earlier after every sync, investment-only connections included; file rows it then covers are soft-deleted and their hand work moves to the bank row, or they wait in Review as "May be counted twice". Migration 0022 is taken (`investment_transactions.removed_at`); the next one is 0023. Seven tests failed before and pass now. Not looked at in a browser: the new label in Review. Subagents: none

2026-12-27 17:11 UTC | lock | B2

2026-12-27 17:13 UTC | done | B2 | Parts take the pending state, dates and removal of the original; a changed amount goes on the largest part and waits in Review ("Split amount changed"). If no part can hold the difference the split comes off and the whole charge waits instead (e.g. $50 split 20 + 30 that becomes $5). Six tests failed before and pass now. Not looked at in a browser: the new label. Subagents: none

2026-12-27 17:13 UTC | lock | B3

2026-12-27 17:13 UTC | lock | B15

2026-12-27 17:15 UTC | done | B3 | With an id, only the fields given change (kind, ticker and grant_date are no longer needed then); an empty vests list, label or note clears it. Same fix as B15 (a). Subagents: none

2026-12-27 17:15 UTC | done | B15 | (a) with B3. (b) Removing a grant removes its recorded vests in the same batch, and undo brings back both, with the award number, which undo used to lose. Two tests failed before and pass now. Subagents: none

2026-12-27 17:15 UTC | lock | B4

2026-12-27 17:16 UTC | done | B4 | Refused: same direction, same account, $0, a split original or part. Different amounts pair with a warning that says by how much. The web page now shows a refusal or the warning (no page offers hand pairing yet, so not seen in a browser). Tests failed before and pass now, through the MCP tool too. Subagents: none

2026-12-27 17:16 UTC | lock | B13

2026-12-27 17:16 UTC | lock | B14

2026-12-27 17:18 UTC | done | B13 | Employer HSA money and other earnings whose label says seed, lump, one-time, sign-on, relocation or severance count once, unless the last two regular stubs both show them. Tests failed before and pass now. A one-time line with an ordinary label on a single stub still repeats: nothing on the stub tells them apart. Subagents: none

2026-12-27 17:18 UTC | done | B14 | (a) Corrections and refunds subtract within their kind; the pace for the rest of the year comes from a stub without a correction when there is one. (b) On a shared pay day the stub with the higher year to date counts as the later one. Tests in both import orders. Subagents: none

2026-12-27 17:18 UTC | lock | R1

2026-12-27 17:23 UTC | done | R1 | The projection agrees to the cent in every year for 12 made-up households, the simulation within 1 point, Social Security with both of the official examples as designed. One real error found and fixed: work after 62 was ignored. Tables, every gap and two points for R3 in docs/reviews/retirement-math.md. Not checked: the tax function, the defaults (R2). Subagents: none

2026-12-27 18:06 UTC | lock | R2

2026-12-27 18:20 UTC | done | R2 | Every default and listed simplification has a source or is marked as having none, a direction and a size, in docs/reviews/retirement-math.md; scripts/retirement-assumptions.ts measures them. Returns and spending matter most, tax details hardly at all. Together the defaults lean cautious by about 2.5 years. Two sources (ssa.gov, one Vanguard page) were read only through search results. No app code changed. Subagents: none

2026-12-27 18:20 UTC | lock | R3

2026-12-27 18:24 UTC | done | R3 | Two more real errors fixed, three tests that failed before: the benefit now follows the retirement age being tried (slider and earliest age), and the trust-fund cut reaches benefits already being paid in 2034. The Plan page has one sentence on what changes the answer most; seen at 1440, 1024 and 375 px. Verdict at the top of docs/reviews/retirement-math.md. The changed line on the Social Security card was not seen in a browser: the demo has no statement. No migration. Subagents: none

2026-12-27 18:24 UTC | lock | B5

2026-12-27 18:26 UTC | done | B5 | Undo checks and restores only what the change touched; a rule changed since is skipped and reported; a change made while a charge was pending is undone on the row that posted, splits included. Five tests failed before and pass now, with one that a later hand-made category still blocks. No screen changed, no migration. Subagents: none

2026-12-27 18:26 UTC | lock | B6

2026-12-27 18:26 UTC | lock | B20

2026-12-27 18:28 UTC | done | B6 | No longer reproduces: B1's shared move of hand work already carries the message to Claude and the hand-made pair. A test now covers both, with another posted amount. Subagents: none

2026-12-27 18:28 UTC | done | B20 | Pay stubs look for their deposit after every sync and import, among posted rows only, and look again when the linked row is gone. Tests failed before and pass now, with one for benefit uses. No screen changed, no migration. Subagents: none

2026-12-27 18:28 UTC | lock | B7

2026-12-27 18:28 UTC | lock | B8

2026-12-27 18:31 UTC | done | B7 | Investment activity is asked for from a month before it was last fetched, two years at most, and two years once for an account that is new or only has rows from a file. Remembered per account, so an outage of only the investment part is covered too. Migration 0023 is taken (accounts.investments_synced_at and positions_empty_on); the next one is 0024. Tests failed before and pass now. Subagents: none

2026-12-27 18:31 UTC | done | B8 | A sync replaces the day's positions, and an account listed with nothing in it shows none, with its older days kept as history; one the answer leaves out keeps its positions. Tests failed before and pass now. Not looked at in a browser. Subagents: none

2026-12-27 18:31 UTC | lock | B9

2026-12-27 18:31 UTC | lock | B10

2026-12-27 18:34 UTC | done | B9 | One check for real calendar days wherever a person or Claude gives a date; balances and snapshots can't be dated after today, vests can. Tests failed before and pass now, through the tools too. Bank and Fidelity file dates aren't covered. Subagents: none

2026-12-27 18:34 UTC | done | B10 | One connection alert per outage, raised as soon as a sync fails; dismissed stays dismissed until a good sync and a new outage. Tests failed before and pass now, for sign-in and for other errors. An outage already dismissed before the update shows once more. Subagents: none

2026-12-27 18:34 UTC | lock | B11

2026-12-27 18:34 UTC | lock | B12

2026-12-27 18:34 UTC | lock | B21

2026-12-27 18:37 UTC | done | B11 | A month's first own amount keeps the default's carry setting, and the tool returns the setting used. The case in the item gives $320. Subagents: none

2026-12-27 18:37 UTC | done | B12 | Every fingerprint is worked out before the import's transaction opens; no other wait inside a transaction was found. The test saves a budget during an import that fails. Subagents: none

2026-12-27 18:37 UTC | done | B21 | "Every month" takes this month's own amount off in the same edit; one undo restores both. Clicked through at 1440 and 375 px. Subagents: none

2026-12-27 18:37 UTC | done | B22 | An amount or priority the form can't read is marked, explained and blocks Save; blank means no limit and no priority. Seen at 1440, 1024 and 375 px. Subagents: none

2026-12-27 18:37 UTC | lock | B16

2026-12-27 18:37 UTC | lock | B17

2026-12-27 18:37 UTC | lock | B18

2026-12-27 18:37 UTC | lock | B19

2026-12-27 18:40 UTC | done | B16 | A run gets every cursor from the newest run that saved it, and changes are counted from the last run that ended ok or quiet. Test failed before and passes now. Subagents: none

2026-12-27 18:40 UTC | done | B17 | A bank disconnected on purpose isn't in Needs you; a snoozed finding whose date has come asks for a brief once, and the brief marks it. Tests failed before and pass now. Subagents: none

2026-12-27 18:40 UTC | done | B18 | The benefits documents are read again on the first alert refresh of a new local year. The test fails without the fix, and covers the evening of December 31 in the west. Subagents: none

2026-12-27 18:40 UTC | done | B19 | Reinvested dividends aren't ESPP purchases; an export covers the yearly award only from two weeks after the anniversary, or when it already has the new award. Tests failed before and pass now. Subagents: none

2026-12-27 19:06 UTC | lock | F2

2026-12-27 19:17 UTC | done | F2 | The hub raises its own findings for benefits and FSA money, card credits by card year, yearly renewals and tax dates, each with what to do, by when, the value and how sure. A finding replaces its alert, a dismissal holds, and one whose reason goes closes itself. IRS dates read on irs.gov today, with their source in the code. Migration 0024 is taken (findings.resolved_at); the next one is 0025. Also fixed: an account with no balance stopped the alert refresh, and a due download showed twice in Needs you. 23 new tests; seen at 1440, 1024 and 375 px, light and dark. The Mac notification was not run. Subagents: none

2026-12-27 19:17 UTC | lock | F12

2026-12-27 19:24 UTC | done | F12 | A Giving card on the Documents page: gifts with charge, receipt and employer match, totals, and the yearly deduction without itemizing (limit read in IRS Form 1040-ES for 2026 today). Charity charges are proposed; a gift entered first finds its charge if exactly one fits. Needs you shows a match to request, and one unpaid after 90 days. Three tools, all undoable. Matches feed no total or tax figure (tested). Migration 0025 is taken (gifts); the next one is 0026. 14 tests; clicked through at 1440, 1024 and 375 px. Subagents: none

2026-12-27 19:24 UTC | lock | F3

2026-12-27 19:31 UTC | done | F3 | Two watchers. Withholding against the IRS safe-harbour rules ($1,000, 90%, 100% or 110% of last year), with what each paycheck left has to add; two earners and estimated payments from the bank count. Room left in a 401(k), HSA and IRAs against the paychecks left, quiet once filled. 19 tests with figures worked out by hand, all to the dollar; rules read on irs.gov today. Seen at 1440, 1024 and 375 px. No migration. Not covered: tax credits, state tax, the Roth income limit (each finding says what it leaves out). Subagents: none

2026-12-27 20:06 UTC | lock | F4

2026-12-27 20:12 UTC | done | F4 | A watcher for losses in taxable accounts, October to the last weekday of the year: what a sale would save (worked out as long- and short-term, the smaller kept), by when, and what not to buy after. Quiet while any account, an IRA, a 401(k) or a spouse's included, bought the same security in the last 30 days, or a regular purchase or a vest is due in the next 30; "Not watched" then says why and until when. It says it can't see accounts that aren't linked. Rules read on irs.gov today (Publication 550 for 2025, Rev. Rul. 2008-5, Topic 409). 21 tests; seen at 1440, 1024 and 375 px, light only. No migration. Not covered: which lots to sell, since the feed gives one cost per holding. Subagents: none

2026-12-27 20:12 UTC | lock | F5

2026-12-27 20:17 UTC | done | F5 | The engine takes adjustments, student loan interest first: both 2025 examples in IRS Publication 970 match, and Worksheet 4-1 worked line by line with 2026's incomes (Rev. Proc. 2025-32). 20,000 made-up households without adjustments give the same result as the old engine. The Plan has a field for the year's interest and says why less counts; clicked through at 1440, 1024 (dark) and 375 px. A watcher says when giving next year's gifts this year too would make itemizing worth it, with hand-worked figures. Recorded gifts now count in the tax estimate. No migration. Not seen on screen: the bunching finding, since the demo's gifts are too small for it. Form 1098-E isn't read from documents. Subagents: none

2026-12-27 20:17 UTC | lock | F6

2026-12-27 20:22 UTC | done | F6 | Sales of ESPP shares are built from the grants and the account's own sales, oldest shares first. Examples 10 and 11 in IRS Publication 525 match, and a sale across two purchases was worked out by hand. The tax estimate counts each sale once, whether the pay stub, the broker's tax summary, both or neither already has it. Shares sold without their prices are listed, with what's missing. Shown on the Investments page, in `equity_grants` and in the Plan's sources; seen at 1440, 1024 and 375 px with a temporary made-up sale that isn't in the demo. No migration. Not covered: Form 3922 isn't read by itself, and shares moved to another account aren't followed. Subagents: none

2026-12-27 20:22 UTC | lock | F7

2026-12-27 20:23 UTC | end | F7 | Not started, and free to take. It asks for a run that wrote none of the detectors, and this run wrote the ones in F4 to F6. The next run can do it: F2 to F6 are all on `main`

2026-12-27 21:06 UTC | lock | F7

2026-12-27 21:14 UTC | done | F7 | Every cited IRS page opened again and every amount compared: all right, table in docs/PLAN.md (M11). The engine also matches all 2,060 rows of the 2026 Tax Table. Four things fixed: a pre-tax saving counted on 401(k) catch-up money that may have to be Roth; qualified dividends entered without the total counted as none; two findings said more than their source; links to IRS files that change each year. The demo shows withholding, contribution room and a loss to harvest (tested). Advisor page seen at 1440, 1024 and 375 px, light and dark. No migration. Not checked: the 2026 capital gains worksheet, which isn't out. Published. Subagents: none

2026-12-27 21:14 UTC | lock | F8

2026-12-27 21:25 UTC | done | F8 | Any store's receipt finds its charge by amount and days, then merchant; shipments, charges that add up, and refunds too. When more than one answer fits it matches nothing and Review asks, with a button to say which. An exact match fills an empty note. Only fixed fields are accepted, so no email text can be stored (tested in every table). Three tools: `receipts`, `save_receipt`, `link_receipt`, all undoable. Migration 0026 is taken (orders.source, order_matches.note, receipt_links, receipt_rivals); the next one is 0027. 25 new tests; clicked through in the demo at 1440, 1024 and 375 px. Not covered: reading Gmail, tips added after the receipt. Subagents: none

2026-12-27 22:06 UTC | lock | F9

2026-12-27 22:21 UTC | done | F9 | An order's items propose a split by category that always adds up to the charge (3,000 random orders tested); one press on Transactions or Review accepts it. New: bills and renewal notices, with tools `bills` and `save_bill` and a card on the Recurring page. A bill to pay by hand, or one with no payment, becomes a deadline; a renewal shows from its notice; a price above last time is one finding, before and after it charges, in place of the price-increase alert. Migration 0027 is taken (bills); the next one is 0028. 29 new tests; clicked through in the demo at 1440, 1024 and 375 px, light and dark; published. Not covered: reading mail; the split box was seen on Transactions, not in Review. Subagents: none

2026-12-27 23:06 UTC | lock | F10

2026-12-27 23:20 UTC | done | F10 | Findings for the same subscription twice, two that do the same job, and a trial that turned into the full price. Tax added to a list price is no longer a price increase, and a jump that looks like a bigger plan is listed under "Not watched" instead. Two equal monthly charges on one card used to hide each other from the Recurring page and now show as two. A yearly renewal needs two charges, not three. Nothing claims a subscription is unused. 25 new tests, each case with its look-alikes; the demo shows four of these; seen at 1440, 1024 and 375 px, light and dark; published. No migration. Not covered: free trials, which leave no charge; two equal charges half a month apart, which read as one every two weeks. Not seen on screen: two services that do the same job. Subagents: none

2026-12-27 23:20 UTC | lock | F11

2026-12-27 23:28 UTC | done | F11 | A finding keeps the owner's answer, the reason, and later its outcome and worth. A run sees the last 90 days of answers, dismissed ones too, and gets a warning when it raises a subject already answered under another key. New tool `advice_scorecard`, and a card on the Advisor page with the past year's counts, a "Say why" field and a choice for how each turned out. Migration 0028 is taken (seven columns on findings; earlier answers get the day they last changed); the next one is 0029. 11 new tests, with the scorecard worked out by hand and the migration run on an old database; clicked through in the demo; seen at 1440, 1024 and 375 px, light and dark; published. Not covered: nothing fills in outcomes by itself; the weekly run is asked to. Every item above the extra round is done. Subagents: none

2026-12-29 01:06 UTC | lock | Z1

2026-12-29 01:27 UTC | done | Z1 | `docs/bugs-found.md`: 46 bugs, worst first, 17 of them major; nothing fixed yet. Each was reproduced in a browser or by running the code, then gone over by a fresh subagent that tried to disprove it: none fell, 19 were corrected. Worst: a 0 in "Years you'd stay" blanks the whole app, "5%" as a return in the Plan's profile is saved as none, typing over one savings figure sets the others to $0, an ESPP purchase counts as wages, and the search box drops letters. From January 1 the public demo titles 2026's tax "2027" (entry 8). Z2 is for a run that didn't write the list. Not checked: Safari, Firefox, a real phone, the Mac app, real bank files; what was only read is listed at the end of the file. No code changed, no migration. Subagents: 4 Opus (2 hunting, 2 disproving)

2026-12-29 02:06 UTC | lock | Z2

2026-12-29 02:39 UTC | done | Z2 | Published (workflows green), all 13 pages of the live demo opened at 1440 and 375 px and with the clock in January 2027, without errors. All 46 bugs of `docs/bugs-found.md` reproduced and fixed, none dropped or left, each with a check that failed on the old code: 749 tests pass, and the new `npm run check:pages` clicks through the page bugs in about 45 seconds (23 checks, needs Playwright). A fresh subagent then read the fixes: 10 finds, two of them new faults (a real price rise hidden by one odd month, months of net worth lost); fixed before release, except that figures an older version already stored aren't repaired (see below). Six smaller faults noticed on the way are listed in the file, not fixed. No migration; the next one is still the same. Every item in this queue is done. Not checked: Safari, Firefox, a real phone, the Mac app, launchd, real bank files. Subagents: 3 Opus (2 fixing, 1 reading)

## For the owner

- **2026-12-27, B1:** a file row with hand work that fits no single bank row is kept, not deleted, and waits in Review as "May be counted twice". Why: deleting it would lose the work, and it may be a charge the bank never sent. Until someone answers it may count twice. To reverse: in `dropDoubles` (`packages/core/src/sync/backfill.ts`), delete it instead. The first sync after updating may clear out file rows the bank has since sent; they are soft-deleted, not gone.
- **2026-12-27, B2:** when a split charge changes to an amount the largest part can't absorb, the split comes off and the whole charge waits in Review. Why: scaling the parts would guess. To reverse: `followOriginal` in `packages/core/src/sync/handWork.ts`.
- **2026-12-27, B15:** removing a stock grant also removes its recorded vests (undo brings back both), instead of refusing. To reverse: `deleteEquityGrant` in `packages/core/src/mutations.ts`.
- **2026-12-27, R1:** the Social Security estimate now counts work after 62, so it can go up for a retirement age over 62. The page's 1,000 simulated lives use a draw that comes out about 2 points low; raising the number of lives is a default, so it's left for R3's list.
- **2026-12-27:** the merged branches `claude/wip-B1`, `B2`, `B3`, `B4`, `B13` and `R1` are still on GitHub: deleting a branch is refused from the cloud (403). Everything on them is in `main`, so they can be deleted by hand. Later runs: a `wip` branch whose item is `done` is one of these, not unfinished work.
- **2026-12-27, R3, defaults you might change** (none changed; effects are for the middle of 12 made-up households): bonds at 2.5% to 3% instead of 1.5%, in line with today's inflation-protected Treasuries (about 1 year sooner); spending that falls 1% a year in retirement, as studies find (about 3 years sooner); 10,000 simulated lives instead of 1,000 (the chance rises about 2 points, and the earliest age by up to a year sooner, but the search takes about ten times as long). Going the other way: make sure retirement spending includes health insurance before 65 and Medicare after.
- **2026-12-27, R3:** the chance and the earliest age on the Plan page can change after this update. Retiring earlier than the profile's age now earns a smaller benefit, retiring later a larger one. To reverse: `benefitsByRetirementAge` and `tried` in `runProjection` (`packages/core/src/plan.ts`).
- **2026-12-27:** every bug in the code review list (B1 to B23) is done. The merged branches `claude/wip-R2`, `R3`, `B5`, `B6`, `B7`, `B9`, `B11` and `B16` can be deleted by hand too. An outage alert dismissed before this update shows once more, because alerts now belong to one outage each. Next in the queue is F2.
- **2026-12-27, F2:** benefit warnings are findings on the Advisor page and in Needs you now, not alerts under "Worth a look", and one you dismissed gives no last call in December. You may get one repeat notification for a benefit after updating. To reverse: take `benefitsDetector` and `anniversaryCreditsDetector` out of `DETECTORS` in `packages/core/src/advisor/watch.ts`, and the alerts come back. The February broker forms stay a download task, so they are not a finding too.
- **2026-12-27, F12:** once an employer has matched one gift, new gifts start as "match to request", unless the last gift to that charity had no match. Why: a forgotten match costs more than one extra click. To reverse: `firstMatch` in `packages/core/src/gifts.ts`. Recorded gifts do not feed the tax estimate; that belongs with F5.
- **2026-12-27, F3:** the withholding finding leaves out credits (the child tax credit, say), because the tax engine has none, so it can say you owe more than you will. Room in a 401(k), HSA or IRA is raised from October. To reverse: take `withholdingDetector` or `contributionRoomDetector` out of `DETECTORS` in `packages/core/src/advisor/watch.ts`.
- **2026-12-27:** from January 1 the withholding and room findings for 2027 stay quiet, and say so, until `packages/core/src/tax/params/2027.json` exists. No queue item covers that file yet.
- **2026-12-27:** the merged branches `claude/wip-F2`, `F12` and `F3` can be deleted by hand too. Next in the queue is F4.
- **2026-12-27, F4:** any purchase inside the 30 days keeps a loss quiet, even a small reinvested dividend that would only cost a small part of it; the reason shows under "Not watched yet" on the Advisor page. Why: quiet is the safe reading. Losses are raised from October. To reverse: take `harvestDetector` out of `DETECTORS` in `packages/core/src/advisor/watch.ts`. The merged branch `claude/wip-F4` can be deleted by hand.
- **2026-12-27, F5:** recorded gifts now count in the tax estimate, up to the limit for people who don't itemize, or on Schedule A. An amount entered in the profile's tax inputs still wins. To reverse: take the `giftsGiven` block out of `taxDefaults` in `packages/core/src/plan.ts`.
- **2026-12-27, F5:** the Plan asks for student loan interest only if a student loan is among the accounts and the income leaves something to deduct. Typing an amount on the page says the loan qualifies and isn't from a relative; the note under the field says so. The merged branch `claude/wip-F5` can be deleted by hand.
- **2026-12-27, F6:** ESPP sales need four figures from Form 3922 (the market price when the offering began and on the purchase day, the discount, the price paid). Ask Claude to read a kept form and save them with `save_equity_grant`; the Plan says when they're missing. The merged branch `claude/wip-F6` can be deleted by hand.
- **2026-12-27:** next in the queue is F7, the acceptance check, by a fresh run. Another run can take F8 meanwhile.
- **2026-12-27, F7:** the tax estimate can go up a little after this update for a profile where someone entered qualified dividends but not the total: they counted as none before. To reverse: `ordinaryDividends` in `assess` (`packages/core/src/tax/federal.ts`).
- **2026-12-27, F7:** from age 50 the 401(k) finding counts a tax saving only up to the ordinary limit, because catch-up money must be Roth for someone paid more than $150,000 by that employer the year before, and the hub doesn't check last year's pay. The merged branch `claude/wip-F7` can be deleted by hand.
- **2026-12-27, F8:** a receipt that fits two equal charges within a week always asks, even if one is a day closer. For a place you visit often for the same price that may ask a lot. To loosen: `AFTER` in `packages/core/src/orders/matchReceipts.ts` (7 days). Marking the charge reviewed also ends the question.
- **2026-12-27, F8:** receipts write what was bought into the charge's own note when it's empty, as the plan says. Amazon's order history still doesn't. To reverse: make `noteFor` in `packages/core/src/orders/store.ts` return null, and the notes it filled go away by themselves. The merged branch `claude/wip-F8` can be deleted by hand.
- **2026-12-27:** next in the queue is F9; its splits should use `items_add_up` on `TransactionOrder`, because a receipt's items often leave out tax.
- **2026-12-27, F9:** a bill that pays itself is listed on the Recurring page but raises nothing unless no charge shows three days after its day. Why: there is nothing to do, and one a month for each bill would bury the rest. To reverse: take the `b.autopay && !missed` line out of `packages/core/src/advisor/bills.ts`.
- **2026-12-27, F9:** price increases moved from "Worth a look" to the Advisor page and Needs you, subscriptions included; one you dismissed stays dismissed. Below $100 more a year they are low priority and send no notification. To reverse: take `pricesDetector` out of `DETECTORS` in `packages/core/src/advisor/watch.ts`, and the alerts come back.
- **2026-12-27, F9:** a payment up to 20 days before the due day counts for a bill. Last month's payment made more than 10 days late could then count for this month's: `paidBefore` in `packages/core/src/bills.ts`. The merged branch `claude/wip-F9` can be deleted by hand.
- **2026-12-27:** next in the queue is F10. Its price increases are already found by `advisor/prices.ts`; what's left of that part is staying quiet when only the tax changed. Its yearly renewals are in `advisor/renewals.ts`.
- **2026-12-27, F10:** a subscription that jumps by 40% to 100% isn't raised as a price increase, because that is what moving to a family plan looks like; it's named under "Not watched yet" on the Advisor page for 60 days. To raise those too: set `planRatio` in `PRICE_RULES` (`packages/core/src/recurring.ts`) to 2.
- **2026-12-27, F10:** the same subscription on two people's cards stays quiet, though one family plan may cost less. To raise those too: drop `samePerson` from `isDouble` in `packages/core/src/advisor/subscriptions.ts`. Which services count as doing the same job is a short list in `advisor/services.ts`; video services aren't on it. The merged branch `claude/wip-F10` can be deleted by hand.
- **2026-12-27, F11:** the scorecard counts only findings raised for you, not Claude's own to-dos, and "Came to" adds up only what someone recorded, never the estimate. To count Claude's too: drop `owner = 'dan'` in `adviceScorecard` (`packages/core/src/advisor/scorecard.ts`).
- **2026-12-27, F11:** opening a dismissed or finished finding again clears its answer, since it no longer holds; undo brings it back. To keep it: drop `NO_ANSWER` from `updateFinding` in `packages/core/src/advisor.ts`. The merged branch `claude/wip-F11` can be deleted by hand.
- **2026-12-27:** B1 to B23, R1 to R3 and F1 to F12 are all done. Only the extra round (Z1, Z2) is left here, and it waits until every project's other items are finished.
- **2026-12-28, Z1:** `docs/bugs-found.md` lists 46 bugs. Until they're fixed: don't type a percent sign in the Plan's profile, and fill in all four savings boxes if you change one (2 and 3); don't undo a restore by restoring `finance.db.before-restore` (9), use the copy with the time in its name; and keep apostrophes and commas out of file names in the inbox folder (10). The merged branch `claude/wip-Z1` can be deleted by hand.
- **2026-12-29, Z2:** wrong figures an older version already stored stay until they're replaced, because repairing them would mean guessing or a migration. In the Plan's profile, a 0 under "Saved each year" may be an old blank: clear the box to go back to the pay stubs' figure. A life insurance deduction read as pay corrects itself with the next pay stub. PDFs in Downloads skipped while `pdftotext` was missing: delete `document-scan.json` in the data folder and the next scan reads them. If an older Social Security Statement was imported after a newer one, check the earnings against the newer one.
- **2026-12-29, Z2:** a list opened from a total now leaves out what the total leaves out, pending charges for one, and says so in a label you can take off. Why: the two didn't add up. To reverse: use `txLink` instead of `countedLink` (`packages/web/src/lib/format.ts`) in `Home.tsx`, `Spending.tsx` and `Budget.tsx`.
- **2026-12-29, Z2:** a gift on a credit card counts on the day it was charged; one paid from a bank account still counts when the bank pays (IRS Publication 526). Debit card gifts can't be told apart from other bank payments, so they keep the later date. To change one, edit the gift's date.
