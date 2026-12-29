# Bugs found

The extra bug hunt (Z1, 2026-12-29), on commit `92d6d4a`. Worst first. Each one was reproduced by running the code or clicking through a browser, all on made-up data. A second reader then tried to disprove each one with steps of their own: none fell, 19 were corrected. All 46 are fixed (Z2, 2026-12-29), each with a check that failed on the old code. Nothing was dropped or left; what was noticed on the way is at the end.

**How to see them.** Page bugs: `npm run dev:demo`, unless the entry says otherwise. "With the server failing" means the local build in Playwright, with `/api` answered by `createApp` on a copy of `demo.sqlite` and some calls failed on purpose. Core bugs: a small script or test on `makeDeps` (`packages/core/test/helpers.ts`). A bare file name means `packages/core/src/<name>`, and `web/` means `packages/web/src/`.

**When fixing:** reproduce first, write the test, see it fail, then fix. Mark each entry `Fixed`, `Dropped` or `Left` with the reason.

## Major

### 1. A 0 in "Years you'd stay" blanks the whole app

- **What happens:** Plan, "A house", "Rent or buy": typing 0 (or 0.4, on the way to something else) empties the page, menu included. Only a reload brings it back.
- **Should:** say the number has to be 1 or more, or show nothing.
- **Where:** `web/pages/Plan.tsx`, `HouseResult`, `rent_vs_buy`: `r.years[r.years.length - 1]` is undefined for 0 years, then `last.year` throws ("Cannot read properties of undefined (reading 'year')"). There is no error boundary anywhere, so any such error takes the whole app down (see 23 too).
- **Fixed.** The box asks for 1 or more, the engine refuses 0, and a page that breaks now says so in its place with the menu still there. Tests: `planForm.test.ts`, `planProfile.test.ts`, `npm run check:pages`.

### 2. A percent sign in the Plan's profile turns a return into 0%

- **What happens:** Plan, Profile, type `5%` in Stocks (labelled "% a year") and save. It says "Profile saved", and the demo household's chance goes from 81% to 12%. The stored `realReturn` is `null`, which counts as no return. An empty box does the same with 0, and `x` in Inflation stores `null`. In the same form, a birth year of `199o` is saved as no birth year.
- **Should:** read `5%` as 5, and refuse what isn't a number, next to the field.
- **Where:** `web/pages/Plan.tsx`, `ProfileCard`, `build` (`num` and `pct` give `NaN`, which JSON sends as `null`). `plan.ts:173` lets it through because `null > -0.5` is true; `inflation` isn't checked at all.
- **Fixed.** `5%` is 5. A field that isn't a number is named and nothing is saved until it is; the API refuses it too. A profile already saved with the empty return reads as the default. Tests: `planForm.test.ts`, `planProfile.test.ts`, `npm run check:pages`.

### 3. Typing over one savings figure sets the others to $0

- **What happens:** the profile says "Grey numbers come from your pay stubs, Social Security Statement and accounts. Type over one to set it yourself; clear it to go back." On the demo with `annual_savings` set to null through the API, the grey numbers are $22,464 pre-tax, $4,004 HSA and $6,274 brokerage. Typing 5,000 in HSA alone saves $0 for the rest, and the chance falls from 64.5% to 20.8%. Clearing HSA again doesn't go back: all four are now $0 and the chance is 13.4%.
- **Should:** keep the figures from the data for the boxes left blank, and go back to them when a box is cleared.
- **Where:** `web/pages/Plan.tsx`, `build`: `savings` turns blank into 0, and `anySavings` stays true once anything was saved.
- **Fixed.** Only the boxes typed in are stored; the others keep following the data, and a typed 0 stays a 0. A profile that already has four stored figures shows its zeros: clear them to go back. Tests as in 2.

### 4. An ESPP purchase counts as wages in the tax estimate

- **What happens:** single, $240,000 of pay, $10,000 of RSU income on the stubs from a recorded May 15 vest. Saving a June 30 ESPP purchase of 1,000 shares (price now $30), all still held, adds $30,000 of "stock income still to come". An $816 refund becomes the finding "Expect to owe about $2,184 in federal tax for 2026".
- **Should:** change nothing. ESPP shares bring no income until they're sold (in a qualified plan, the only kind the hub models), and `esppSales.ts` counts the sale ("reach the tax estimate once each", plan M11).
- **Where:** `payroll.ts:257` (`rsuNotOnStubs`) takes the vests of every grant, and each ESPP purchase is a "vest" on a grant of kind `espp`. It shows when the purchase is after the last recorded RSU vest, or when no vest is recorded and it's on or after the latest stub's pay day. `plan.ts:523` (`equity.upcoming`) has the same gap for pay entered by hand: a purchase still to come adds $30,000 as "vests left in 2026 from the RSU grants". The same money raises the yearly taxable savings behind the retirement projection (`savingsFromPayroll`).
- **Fixed.** Only grants of kind `rsu` count as pay to come, in all three places. Tests: `esppSales.test.ts`.

### 5. The search box on Transactions drops letters

- **What happens:** type "coffee shop" at about four letters a second (tried 250, 260 and 280 ms apart, on the demo). The box ends up with "cfeeso", "cfee shop" and "cffee shop", and searches for that. A perfectly even rhythm outside that range is fine, but people don't type evenly: with uneven gaps averaging 180 to 280 ms, 5 of 6 tries lost letters ("cofee shop").
- **Should:** never change what was typed.
- **Where:** `web/pages/Transactions.tsx`, the search box: the address follows the text after 250 ms, and `useEffect(() => setSearch(urlQ), [urlQ])` then writes the older text back over the newer.
- **Fixed.** The box ignores its own older text coming back from the address. Test: `npm run check:pages`.

### 6. An edit that fails to save says nothing

- **What happens:** with the server failing, open a charge on Transactions, type a note and press Enter. The note stays in the box as if it were saved; no message appears. The same on Review, where Enter should send it to Claude. A category just jumps back without a word, and moving several selected charges fails as quietly.
- **Should:** say it wasn't saved, as Budget and Net worth do.
- **Where:** `useUpdateTransaction` and `useCategorizeMany` in `web/lib/hooks.ts`: nothing on `Transactions.tsx` or `Review.tsx` shows their `error`. "Turn off" on Rules is as silent, and by reading only, so are the edits in `Recurring.tsx`.
- **Fixed.** A failed edit says "Not saved" with the reason, where Undo appears, on every page that had no message of its own. Test: `npm run check:pages`.

### 7. On Review, Enter doesn't open any link

- **What happens:** open Review, Tab to "Spending" in the menu (or to "129 earlier charges") and press Enter. Nothing opens; the note box gets the focus instead. On every other page Enter works. A keyboard user can't leave Review through the menu.
- **Where:** `web/pages/Review.tsx`, `onKey`: Enter is taken for the note, except on a `BUTTON`. A link (`A`) needs the same exception.
- **Fixed.** Enter on a link, a button or a fold does what it does elsewhere. Test: `npm run check:pages`.

### 8. From January 1 the demo's Plan says "Federal tax, 2027" over 2026's figures

- **What happens:** the demo's clock stands at its data's last day (November 2026), but three places ask the visitor's own clock for the year. With the browser at January 3, 2027: the Plan card is titled "Federal tax, 2027" with 2026's amounts, the profile asks for "Student loan interest paid in 2027", and Investments opens on "Contributions 2027: No retirement or HSA contributions found". Saving a student loan amount fails with "student_loan_interest.year must be the year the interest was paid". This is the public demo only: in the real app the page and the server share a clock.
- **Should:** use the hub's own `today`, as the other pages do.
- **Where:** `new Date().getFullYear()` in `web/pages/Plan.tsx` (`Tax`, `ProfileCard`) and `web/pages/Investments.tsx`.
- **Fixed.** All three use the hub's own day. Test: `npm run check:pages`, with the browser in January 2027.

### 9. Undoing a restore restores nothing and says it worked

- **What happens:** `fh restore` keeps the replaced database as `finance.db.before-restore`, so the restore can be undone. Running `fh restore <data>/finance.db.before-restore` reports success, but the live database is still the old backup. The message even says the replaced database is at `finance.db.before-restore`, which by then holds the old backup. The real data survives only under a third name, `finance.db.before-restore.<time>`.
- **Where:** `packages/server/src/recovery.ts:53`: the file being restored from is moved out of the way first, then the live database takes its name and is copied back over itself.
- **Fixed.** The file is copied before anything moves. Test: `recovery.test.ts`.

### 10. One file name in the inbox stops every sync's backup

- **What happens:** put a file called `Alex's 1098, 2026.pdf` in the inbox folder. An apostrophe, comma, `&`, `[` or accent is enough. `fh sync` imports it, then stops with "ENOENT: no such file or directory", before the backup. Every later `fh sync` by hand does the same: two runs, no backup. Read, not run: the scheduled job stops there on its first run of each day, after the banks have synced, with a "daily sync failed" notification. Files after it are never read, and Discard on the page fails too. Uploads through the page are safe.
- **Where:** `packages/server/src/inbox.ts:49` and `:52`: `archive` and `discard` look for the cleaned-up name, while `list` gives the real one.
- **Fixed.** Files are found by their real name; the kept copy still gets a cleaned one. Test: `inbox.test.ts`.

### 11. Importing one old bank file replaces the net worth history

- **What happens:** five snapshots from June 2025 ($200,000) to June 2026 ($280,000) and $300,000 today from the bank feed. Import a QFX of the checking account that was saved back then, so its $5,000 balance is dated June 2025. (A file with today's balance is refused, and does no harm.) Every month from June 2025 to October 2026 now shows $5,000, the snapshots are gone from the line, and a lasting quarter-end snapshot of $5,000 is recorded for September 30, 2026.
- **Should:** leave the snapshots alone. The code's own comments say "Live means a bank feed".
- **Where:** `insights.ts:152` and `wealth.ts:837` test the account's feed, not where the balance came from, so a balance with `source = 'file'` on a linked account counts as live.
- **Fixed.** Where recorded snapshots cover the time before a bank was linked, the live line starts at the bank's first balance, whatever older files say; `closeQuarter` uses the same rule. Tests: `afterM7.test.ts`.

### 12. Closing an account erases it from past net worth

- **What happens:** a $20,000 car and $5,000 of cash. Sell the car, set cash to $25,000 today and press "Close account". Every past month drops from $25,000 to $5,000, so the line shows a $20,000 gain that never happened.
- **Should:** "it leaves net worth, its history stays" (`AccountPatch.closed`). `closeQuarter` does this right.
- **Where:** `insights.ts:144` (`a.closed_at IS NULL`).
- **Fixed.** An account counts until the day it closed. Tests: `afterM7.test.ts`.

### 13. The 401(k) finding can tell someone to go over the IRS limit

- **What happens:** stubs with $1,000 a paycheck up to November 13 ($21,000 so far), and today is December 1, with the November 30 stub not in yet. The finding says "You can still put $1,500 more", about $750 a paycheck. Followed, that comes to $25,500, over the $24,500 limit. With the missing stub in, it says $500 and $250. The tax saving is too high as well: $330 instead of $110.
- **Should:** count the payday whose stub is missing, as the HSA part of the same file and the tax estimate do.
- **Where:** `advisor/contributionRoom.ts:84` and `:94`: `paydays` leaves out paydays up to today that no stub shows.
- **Fixed.** Paydays up to today without a stub count, and the finding says so. Tests: `watchTax.test.ts`.

### 14. In January, last year's ESPP sale disappears from last year's estimate

- **What happens:** 100 shares bought in June and sold in September, and 100 bought on December 31, which the account records on January 4. On December 30 the 2026 estimate has the sale ($430 of income, $700 of gain). Once the purchase lands, it has none and lists nothing as missing. In a larger case the finding "Expect to owe about $1,293" goes away on January 5.
- **Where:** `esppSales.ts:82` and `:147`: the shares held "before" come from January's position, but only moves up to December 31 are taken off it. That invents 100 older shares, which are counted as sold first.
- **Fixed.** Later moves are read to work out what was held before. Tests: `esppSales.test.ts`.

### 15. A gift charged to a card on December 31 lands in the next tax year

- **What happens:** a $500 gift authorized December 31, 2026 and posted January 2, 2027 is proposed and saved for January 2. 2026 shows $0 given and $0 of the deduction used.
- **Should:** 2026. The plan (M11, checked against IRS Publication 526) and the bunching finding both say a card gift counts on the day it's charged.
- **Where:** `gifts.ts:302`, and `:101` for the proposals by year: `posted_date` is used although `authorized_date` is stored.
- **Fixed.** Credit cards count on the day charged; a payment from a bank account still counts when the bank pays (IRS Publication 526). Gifts already saved with a January date aren't changed. Tests: `gifts.test.ts`.

### 16. An after-tax life insurance deduction is added to taxable pay

- **What happens:** "Voluntary Life Insurance 50.00-" under after-tax deductions, single, $4,000 a paycheck twice a month with $200 of pre-tax 401(k): W-2 wages come to $92,400 instead of $91,200, and federal tax to $11,498 instead of $11,234.
- **Where:** `documents/paystub.ts:60` calls every line with "life ins" in it imputed income, whatever its section or sign; `payroll.ts` then adds its size to pay.
- **Fixed.** A deduction for life insurance stays a deduction; employer cover stays imputed income. Stubs already imported keep their old reading until they're imported again. Tests: `documents.test.ts`.

### 17. A bill that varies is reported as a price increase

- **What happens:** a water bill of $31, $31, $45.12, $38.90, $52.33, $41.05, $36.75, $44.20 a month raises "Harbor Water went up from $31 to $44.20 a month … The new price first charged on May 14. It comes to $158.40 more a year." May 14 charged $45.12, and there is no new price. Two equal months anywhere are enough.
- **Should:** be quiet: `priceSteps` promises a step "from a steady price".
- **Where:** `recurring.ts:274` keeps the last step even if the amount keeps moving after it; `advisor/prices.ts:107` pairs that date with today's amount.
- **Fixed.** A price has to repeat more than it moves, before the step and since, so one odd month doesn't hide a real rise. The date given is the first charge at today's price. Tests: `subscriptions.test.ts`.

## Minor

### 18. An undo that did nothing looks like it worked

- **What happens:** change a category on Transactions, and have Claude or another tab change it again before pressing Undo. The server answers `undone: []` with a reason, but the message just closes, as after a real undo. Also: once an undo has failed, every later edit's message reads "Couldn't undo: …", though that edit was saved. (The message is up for 15 seconds, so the first half needs the other edit within that time; the second lasts until an undo works.)
- **Should:** say what was left alone and why; start clean with each new edit.
- **Where:** `useUndo` in `web/lib/hooks.ts` ignores `skipped`; `UndoToast` in `web/components/rules.tsx` shows `undo.error`, which nothing resets.
- **Fixed.** It says what was left alone and why, and each edit starts with a clean message. Test: `npm run check:pages`.

### 19. "All categories" doesn't clear the category filter

- Transactions: choose a category in the filter, then "All categories". It jumps back to the category. Only "Clear filters" gets rid of it, along with every other filter.
- **Where:** `CategorySelect` in `web/components/tx.tsx`: `e.target.value && onChange(…)` drops the empty choice.
- **Fixed.** Test: `npm run check:pages`.

### 20. The affordability calculator gives a price when nothing is affordable

- $3,000 a month of income, $1,200 of other debts and $100,000 down: the budget for housing is $0, yet it says "most you could pay $100,000", which costs $229 a month. With no income it says the same. $500,000 down on $1,500 a month gives $500,000, at $546 a month against $420.
- **Should:** say nothing fits. "The highest price whose monthly cost stays within both" isn't there. It can also stop $1,000 below the highest price that fits ($220,000 where $221,000 costs $1,679 of $1,680); that happened in 58 of 140 inputs tried.
- **Where:** `projections/house.ts:174` and `:180`: the starting price is returned even when it doesn't fit.
- **Fixed.** It says that nothing fits, and otherwise finds the highest price to $1,000. $500,000 down on $1,500 a month now gives $341,000 bought outright, which does fit. Tests: `house.test.ts`, `npm run check:pages`.

### 21. Contributions in Fidelity and NetBenefits files don't count toward the limits

- $2,000 of 401(k) contributions and $7,000 of "CASH CONTRIBUTION CURRENT YEAR" to a Roth IRA, both from files: `contributions(2026)` is empty, so Investments shows nothing paid in.
- **Where:** `wealth.ts:374` looks for `type = 'cash'`; `import/fidelity.ts:69` and `:217` write `type = 'transfer'`.
- **Fixed.** Contributions from files count, rollovers and returned money don't. A row marked "prior year" counts for the year before, also from a bank feed. Tests: `import.test.ts`.

### 22. MCP `holdings` disagrees with the Investments page

- With a 401(k) split into $100,000 Roth and $69,890.13 pre-tax, the page says 40.5% Roth and the tool 7.9%. With the brokerage left out of net worth, the page totals $248,419.75 and the tool $306,754.20.
- **Where:** `mcp/reports.ts:94` and `:100` ignore the tax split and `include_in_net_worth`.
- **Fixed.** The tool uses the page's own figures. Tests: `afterM7.test.ts`.

### 23. The net worth chart can blank the app

- Net worth: rest the mouse on the right end of the chart, then switch from 2Y to 6M with the keyboard. (Clicking with the mouse or tapping on a phone is fine.) The page goes empty ("Cannot read properties of undefined (reading 't')").
- **Where:** `LineChart` in `web/components/charts.tsx`: `hover` keeps an index the shorter line doesn't have.
- **Fixed.** Test: `npm run check:pages`.

### 24. A page of transactions can empty itself, with no button back

- 51 transactions in one category, page 2 with the last one. Move it to another category: "50 transactions", but "No transactions match these filters", and the Newer button is gone because one page is left.
- **Where:** `web/pages/Transactions.tsx`: `page` isn't limited to the pages there are.
- **Fixed.** It goes to the last page there is. Test: `npm run check:pages`.

### 25. An undone profile change comes back with the next save

- Plan, Profile: set "Plan to age" to 90, save, press Undo (the profile is 95 again). The form still shows 90, and saving any other field stores 90.
- **Where:** `web/pages/Plan.tsx`, `ProfileCard`: `useState(initial)` is only read once.
- **Fixed.** The form keeps only what was typed and follows the profile for the rest. Test: `npm run check:pages`.

### 26. January's interest and dividends count in last year's estimate

- $400 of interest on the 2nd of each month: $4,800 for 2026 on December 31, $5,200 on January 4, and the finding goes from $1,106 to $1,194.
- **Where:** `plan.ts:222`, `:227`, `:232` and `:238` have no last day; the withholding watcher calls them for last year until January 15.
- **Fixed.** The four sums stop at the day asked for. Tests: `watchTax.test.ts`.

### 27. A dismissed trial comes back as a price increase

- Three charges of $1 (two are enough; one, the usual trial, never comes back), then $11.99 from September 5. Dismiss the trial finding on September 10. On November 6 a new one says "Streamly went up from $1 to $11.99 a month … $131.88 more a year".
- **Where:** `advisor/prices.ts:44` relies on `paidTrials`, which forgets a trial after 60 days (`advisor/trials.ts:42`).
- **Fixed.** Trials of any age count when prices are compared, and the older alert stays quiet too. Tests: `subscriptions.test.ts`.

### 28. A dismissed price rise comes back after 400 days

- A notice announces $15 to $18 for December 5, 2025, and the finding is dismissed. On January 10, 2027 the same rise is raised as new.
- **Where:** `advisor/prices.ts:29` looks for notices 400 days back, while `priceSteps` has no age limit.
- **Fixed.** Notices of any age count. Tests: `bills.test.ts`.

### 29. The full-pay chart says a refund was left out when it wasn't

- An $800 tax payment and a $250 IRS refund for 2025, both filed under Taxes. The note says the refund "belongs to 2025, so it's left out here", but Financial shows $550 (not $800) and Saved $2,650 (not $2,400).
- **Where:** `moneyFlow.ts:194` only finds a refund that shows as its own source; the note is added two lines later either way.
- **Fixed.** The refund is left out, and the note is only there when something was. Tests: `moneyFlow.test.ts`.

### 30. Undoing an older save of a receipt takes away its items

- Save a receipt with two items at $130, save it again at $140.40, then undo the first save. The receipt is rightly left alone ("changed again afterwards"), but both its items are deleted.
- **Where:** `undo` in `mutations.ts` works row by row, and `saveReceipt` (`orders/receipts.ts`) logs nothing for items that didn't change.
- **Fixed.** If a later save touched the receipt, the older undo leaves all of it alone. Tests: `receipts.test.ts`.

### 31. One bill replaces two expected charges

- An $80 charge every two weeks, due November 12, November 26 and December 10, and a $90 bill due November 19. "Next 30 days" shows two $90 charges, both on November 19. For a weekly charge it happens even when the bill falls on the charge's own day.
- **Where:** `bills.ts:270`: the window is 10 days either way, and a bill can be used more than once.
- **Fixed.** A bill stands in for one charge, the nearest, also when that one falls just past the days shown. Tests: `bills.test.ts`.

### 32. A wrong link between a gift and a charge can't be removed

- `save_gift` with `transaction_id: null` logs a change, and the gift is linked straight back to the same charge.
- **Where:** `gifts.ts:278`: `linkGiftCharges` runs right after the edit.
- **Fixed.** A charge taken off by hand isn't linked to that gift again by itself. Tests: `gifts.test.ts`.

### 33. Splitting a flagged charge leaves a count Review can't clear

- Flag one charge, hand another to Claude, and split both. Review's tabs count one flagged and one with Claude; both lists are empty. Only a tool call on the original's id takes the flag off.
- **Where:** `insights.ts:210` and `:213` lack the `is_split_parent = 0` that the lists have.
- **Fixed.** Split originals are left out of the counts. Tests: `reviewHandoff.test.ts`.

### 34. A PDF that couldn't be read once is never tried again

- If `pdftotext` is missing or fails during a scan of Downloads, every PDF there is marked as seen. After installing it, the next scan finds nothing; the same file with the scan's memory cleared is imported.
- **Where:** `packages/server/src/documents.ts:221`.
- **Fixed.** With no `pdftotext` a PDF waits until there is one; a PDF that fails to read gets three tries. One put in the inbox waits there with an alert. PDFs an older version marked as seen aren't found again by themselves: delete `document-scan.json` in the data folder and the next scan reads Downloads afresh. Tests: `documentScan.test.ts`.

### 35. An older Social Security Statement overwrites newer earnings

- The 2026 statement has $100,000 for 2024. Importing the 2025 one afterwards, with $62,000 for 2024, leaves $62,000. "Keep the newest statement's facts" covers only the summary.
- **Where:** `documents/importer.ts:386`.
- **Fixed.** The newest statement wins, year by year. Tests: `documents.test.ts`.

### 36. Without a linked bank, the scheduled job skips the inbox and the backup

- With no connection due, `fh sync --trigger schedule` ends before it reads the inbox, makes a backup or sends notifications (it does look in Downloads); `fh sync` by hand does both. Only matters for a setup with files alone.
- **Where:** `packages/server/src/cli.ts:307`.
- **Fixed.** With no bank linked, the first run after 6 AM does the inbox and the backup. Tests: `scheduledSync.test.ts`.

### 37. Clearing a note on Review with Enter doesn't save

- Give a charge that has a category a note, empty the box and press Enter. An empty Enter is meant only to ask, never to send, but the note is still stored while the box shows nothing. Leaving the box with Tab does save it. The same on a charge with no category.
- **Where:** `web/pages/Review.tsx`, `sendNote(null)`, together with `entered` in `NoteField` (`web/components/tx.tsx`), which skips the save on leaving.
- **Fixed.** The note is removed and nothing is sent. Test: `npm run check:pages`.

### 38. "Earlier charges" on Review counts later ones

- Demo, the Venmo charge of August 7, 2026, the first one: "7 earlier charges since Aug 22". All seven came after it. It should be "First charge from this merchant." Every Venmo row says 7, so all but the newest are wrong.
- **Where:** `insights.ts:229`, `merchantHistory`, returns every other charge, whatever its date.
- **Fixed.** Only charges before this one count. The link opens the charges up to this one. Tests: `reviewHandoff.test.ts`, `npm run check:pages`.

### 39. With the server down, Spending and Budget are blank

- With every `/api` call failing, `/spending` and `/budget` show an empty page, where the other pages say what failed. Accounts shows its buttons, but no error and no accounts. A failed `/api/status` alone is enough to blank Spending.
- **Where:** `if (!period || !today) return null` in `web/pages/Spending.tsx`, the same in `Budget.tsx`; `Accounts.tsx` never reads `error`.
- **Fixed.** All three say what failed. Test: `npm run check:pages`.

### 40. The profile calls a typed amount "your recent spending"

- Set "Spending a year in retirement" to $40,000. The line under it says "Blank uses your recent spending, $40,000 a year", though recent spending is $82,781.
- **Where:** `web/pages/Plan.tsx`, `ProfileCard`: it shows the figure in use, not the one from the data.
- **Fixed.** Test: `npm run check:pages`.

### 41. Refinancing to a higher rate reads backwards

- Plan, "A house", Refinance, new rate 9: "−$363 more a month", a double negative. Saved as a scenario it reads "−$363/mo saved"; "$363/mo more" is meant.
- **Where:** `web/pages/Plan.tsx`, `HouseResult` and `headline`.
- **Fixed.** "$363 more a month" and "$363/mo more". Test: `npm run check:pages`.

### 42. Rules and Recurring are unreadable at tablet width

- From 768 to about 880 px the condition column on Rules is one letter wide ("d-e-s-c-r-i-p-t-i-o-n" down the page) and the Delete button sticks out of the card; it stays cramped up to about 940 px. Up to about 815 px the page also scrolls sideways, by 47 px at 768. On Recurring at 768 px, "Bills and notices" breaks names every two letters and "Next 30 days" shows "PetP…".
- **Where:** `web/pages/Rules.tsx` and `Recurring.tsx`: the wide layout starts at `md`, which is also where the side menu appears and takes 208 px.
- **Fixed.** The wide layout starts at 1024 px. Test: `npm run check:pages` at 768, 820, 900 and 1024 px.

### 43. A month with more refunds than spending shows a full bar

- When refunds beat charges early in a month (−$300 so far), Home's spending bar is full instead of empty.
- **Where:** `web/pages/Home.tsx`: a negative `width` is ignored by the browser, so the bar takes the whole track.
- **Fixed.** Test: `npm run check:pages`.

### 44. Three totals open a list with another total

- Demo, November 2026: "Spent $3,563" on Home and Spending opens a list that comes to −$3,678.73, because the list counts three pending charges ($115.91) and the total doesn't. In October ($8,305.90 against −$8,292.40) the difference is $13.50 of money in that has no category. Budget's "Spent $3,247, in budgeted categories" opens the same list of all spending, so $315.52 outside the budget is in it too.
- **Where:** the links on those figures in `web/pages/Home.tsx`, `Spending.tsx` and `Budget.tsx`; `listTransactions` doesn't apply `COUNTED_SQL`.
- **Fixed.** The lists behind totals leave out what the totals leave out, and Budget's shows budgeted categories only. Two labels above the list say so and can be taken off. The same for the category links on those pages. Tests: `planProfile.test.ts`, `npm run check:pages`.

### 45. The budget editor keeps last month's amount when the month changes

- Give Rent $999 for this month only, press Edit, then the arrow to the next month. The editor stays open with $999 and "December 2026 only", and Save stores that for December.
- **Where:** `web/pages/Budget.tsx`: `Editor` isn't reset when `month` changes.
- **Fixed.** The editor closes when the month changes, and so does "Add a budget". Test: `npm run check:pages`.

### 46. An evening run is dated the next day

- Advisor, "Recent runs": a run started at 7:30 PM Pacific on November 14 shows as "Nov 15".
- **Where:** `web/pages/Advisor.tsx`: `r.started_at.slice(0, 10)` is the UTC day; `localDay` in `web/lib/format.ts` is there for this.
- **Fixed.** Test: `npm run check:pages`.

## Belong together

- 2, 3, 25 and 40 are all in the Plan's `ProfileCard`.
- 1 and 23 each need their own fix, but an error boundary would keep either from taking the whole app down.
- 4, 13, 14 and 26 all reach the tax and contribution findings; 14 and 26 are both about January.

## Noticed while fixing, not fixed

Read or seen in passing, not worked through like the entries above.

- After-tax dental, vision, disability or pet insurance on a pay stub is filed as health cover whatever its section, which lowers taxable pay (`documents/paystub.ts`, `lineKind`).
- The wash-sale check doesn't see 401(k) contributions that came from a file (`advisor/harvest.ts`).
- With a pay stub late but the HSA deposit already in, that payday counts twice, so the HSA room comes out too small (`advisor/contributionRoom.ts`).
- A bill that varies counts as steady when its last two charges happen to match (`bills.ts`, `lastTime`).
- A trial finding older than 60 days can let the older "new subscription" alert appear (`advisor/trials.ts`).
- ESPP purchases still to come are in the figure the `net_worth` tool calls unvested RSUs (`wealth.ts`, `equityView`).

## Looked at, nothing found

- All 13 pages with an empty database at 375 px, with odd addresses (a month that doesn't exist, page 9999, dates the wrong way round), and in dark mode at 375 px (12 of them, all but Rules).
- Files with quotes, a byte-order mark, blank rows and amounts in brackets; rent or buy, pay off or invest, and refinance; a stock award of February 29.
- Read, not tried: `categorize/`, `p2p/`, `budgets.ts`, `queries.ts`, `digest.ts`, `alerts.ts`, `tax/`, the backup and the sync schedule.
- Not looked at: Safari, Firefox, a real phone, the Mac app, launchd, the Keychain, real bank files, `demo/generate.ts`, `orders/match.ts` and `orders/amazon.ts`.
