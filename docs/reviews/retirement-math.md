# Checking the retirement math

Whether the Plan page's retirement numbers can be trusted, from a second program written without looking at the first. Items R1 to R3 in `docs/cruise-queue.md`.

Out of scope: the tax engine (yearly tax is taken from the hub's own `retirementYearTaxCents`, right or wrong), state tax, and house buying. Every household is made up.

## Verdict (2026-12-27)

**The numbers can be trusted as a planning guide, give or take about three years.** The arithmetic is right: a second program gets the same projection to the cent and the same chances within a point or so. The three real errors were all in the Social Security benefit fed into it, and are fixed. What's left is judgment about the future, and there the defaults lean cautious: with better-sourced ones, the earliest retirement age comes out about 2.5 years sooner.

**Errors fixed**, each with a test that failed before:

1. **Work after 62 was ignored** (R1).
2. **The benefit didn't follow the retirement age.** Moving the "Retire at" slider, or searching for the earliest age, kept the benefit earned by working to the age in the profile. In the test, someone born in 1990 who stops at 45 was credited with working to 65, a benefit 30% too high. The earliest age came out too early for anyone whose profile says a later one. Now each age tried gets its own benefit.
3. **The trust-fund cut skipped people who claim before 2034.** They kept the full benefit for life. Now it drops to 83% in 2034 for them too, and the Social Security card shows both amounts.

**Limits that matter**

- Returns: one point a year less on stocks and bonds means retiring about three years later. The page now says so under the chart.
- Spending is taken as flat for life, and recent spending doesn't include health insurance that comes out of a paycheck.
- Social Security claimed before retiring isn't counted until retirement. The assumptions under the card now say so.
- For someone already past 60, the benefit estimate can run about 5% high (case B below).
- A single percentage hides how much the first ten years decide. Retiring into a stretch like 1966 to 1975 costs about 25 points.

**Not checked:** the tax engine, state tax, house plans, a couple with two different ages or earnings records, and market history outside the US.

## R1: worked out again from scratch (2026-12-27)

`scripts/retirement-check.py` computes the projection, the simulation, the earliest retirement age and the Social Security benefit from the description in `docs/PLAN.md`, then compares them with the hub. Run it with `python3 scripts/retirement-check.py` (about 10 seconds; it needs Node 26). It exits with an error when something is outside the limits below.

**Result: the projection and the simulation do what the plan says.** The year-by-year path agrees to the cent in every year for all 12 households. Success rates agree within 1 point when both programs run 10,000 lives with their own random numbers (limit: 2). One real error turned up, in Social Security, and is fixed.

### Year by year, at the expected return

| Household | At retirement: check / hub | At the end: check / hub | Runs short at: check / hub | Largest gap in any year |
|---|---|---|---|---|
| Steady saver, 35 to 65 | $1,893,661 / $1,893,661 | $3,680,665 / $3,680,665 | never / never | $0.00 |
| Retires at 45 | $1,999,784 / $1,999,784 | $10,813,381 / $10,813,381 | never / never | $0.01 |
| Retires next year | $1,188,720 / $1,188,720 | $618,301 / $618,301 | never / never | $0.00 |
| No Social Security | $2,104,348 / $2,104,348 | $3,515,616 / $3,515,616 | never / never | $0.00 |
| Everything in a taxable account | $1,915,660 / $1,915,660 | $5,066,096 / $5,066,096 | never / never | $0.00 |
| Everything pre-tax, retires at 55 | $1,613,308 / $1,613,308 | $3,403,370 / $3,403,370 | never / never | $0.00 |
| Everything in Roth | $1,244,736 / $1,244,736 | $2,427,704 / $2,427,704 | never / never | $0.00 |
| Runs out of money | $593,092 / $593,092 | $0 / $0 | 69 / 69 | $0.01 |
| Retired, Social Security covers spending | $300,000 / $300,000 | $1,043,725 / $1,043,725 | never / never | $0.00 |
| Couple, high spending, rising savings | $5,821,696 / $5,821,696 | $14,421,239 / $14,421,239 | never / never | $0.01 |
| All bonds, to age 100 | $1,192,242 / $1,192,242 | $889,602 / $889,602 | never / never | $0.00 |
| Social Security starts while working | $783,815 / $783,815 | $531,845 / $531,845 | never / never | $0.00 |

### 1,000-run simulation

"Halfway" is the middle year of the plan. The last column runs the check's own simulation (2,500 lives) at the year before the hub's earliest age and at that age. The second is over 90% every time; where the first is too, the hub's 1,000 lives came out a year late (see the first point for R3).

| Household | Chance: check | hub, same number of runs | hub as shown (1,000 runs) | Median halfway: check / hub | p10 halfway | p90 halfway | Earliest age at 90% (hub) | Check's chance around it |
|---|---|---|---|---|---|---|---|---|
| Steady saver, 35 to 65 | 91.9% | 92.4% | 90.5% | $1,695,157 / $1,698,127 | $982,944 / $984,337 | $2,994,723 / $3,089,124 | 65 | 64: 89.2%, 65: 92.9% |
| Retires at 45 | 80.9% | 80.9% | 78.1% | $2,185,486 / $2,306,692 | $429,033 / $449,214 | $6,978,766 / $7,298,064 | 49 | 48: 90.1%, 49: 92.4% |
| Retires next year | 74.9% | 74.7% | 73.9% | $820,119 / $811,295 | $361,618 / $372,382 | $1,567,700 / $1,582,430 | 64 | 63: 84.8%, 64: 91.5% |
| No Social Security | 76.7% | 76.5% | 74.6% | $1,969,604 / $1,987,933 | $844,147 / $837,611 | $4,115,147 / $4,211,138 | 66 | 65: 90.9%, 66: 92.3% |
| Everything in a taxable account | 95.1% | 95.5% | 95.4% | $2,121,637 / $2,138,463 | $777,372 / $799,315 | $5,013,742 / $5,051,316 | 53 | 52: 89.9%, 53: 92.6% |
| Everything pre-tax, retires at 55 | 83.1% | 83.0% | 81.1% | $1,390,350 / $1,409,480 | $374,764 / $369,804 | $3,611,310 / $3,578,027 | 58 | 57: 90.4%, 58: 93.0% |
| Everything in Roth | 89.5% | 89.1% | 87.8% | $1,122,794 / $1,119,778 | $475,496 / $472,474 | $2,459,045 / $2,410,726 | 63 | 62: 90.5%, 63: 93.4% |
| Runs out of money | 0.3% | 0.4% | 0.7% | $0 / $0 | $0 / $0 | $0 / $0 | none by 75 | 75: 72.8% |
| Retired, Social Security covers spending | 100.0% | 100.0% | 100.0% | $551,979 / $553,789 | $342,301 / $341,210 | $914,834 / $915,878 | 70 | 70: 100.0% |
| Couple, high spending, rising savings | 91.7% | 91.6% | 89.7% | $5,540,965 / $5,557,663 | $2,207,173 / $2,245,041 | $12,700,087 / $12,721,481 | 61 | 60: 90.8%, 61: 92.6% |
| All bonds, to age 100 | 99.3% | 99.3% | 99.4% | $997,009 / $987,367 | $643,919 / $643,363 | $1,506,889 / $1,502,335 | 63 | 62: 83.3%, 63: 90.7% |
| Social Security starts while working | 62.4% | 63.2% | 61.2% | $609,427 / $620,273 | $218,926 / $216,052 | $1,371,895 / $1,382,230 | 74 | 73: 89.2%, 74: 92.2% |

### Social Security

SSA's figures are its own two worked examples (`packages/core/test/fixtures/ssa-examples.json`). The rest are made up.

| Social Security | Average monthly earnings: check / hub / SSA | Full benefit: check / hub / SSA | At the claiming age: check / hub / SSA |
|---|---|---|---|
| A, indexed as the hub does | 6,072 / 6,072 / 6,072 | 2,720.20 / 2,720.20 / 2,720.20 | 1,904 / 1,904.00 / 1,904 |
| A, indexed as SSA does | 6,072 / 6,072 / 6,072 | 2,720.20 / 2,720.20 / 2,720.20 | 1,904 / 1,904.00 / 1,904 |
| B, indexed as the hub does | 14,966 / 14,966 / 11,843 | 4,395.10 / 4,395.10 / 4,187.40 | 4,395 / 4,395.00 / 4,187 |
| B, indexed as SSA does | 11,843 / 14,966 / 11,843 | 4,187.40 / 4,395.10 / 4,187.40 | 4,187 / 4,395.00 / 4,187 |
| Born 1995, stops at 45, claims at 62 | 2,690 / 2,690 | 1,638.00 / 1,638.00 | 1,146 / 1,146.00 |
| Born 1995, stops at 65, claims at 67 | 4,166 / 4,166 | 2,110.30 / 2,110.30 | 2,110 / 2,110.00 |
| Born 1995, stops at 62, claims at 70 | 4,161 / 4,161 | 2,108.70 / 2,108.70 | 2,614 / 2,614.00 |
| Born 1958, stops at 67 with nine years of work, claims at 66 | 1,024 / 1,024 | 921.60 / 921.60 | 0 / 0.00 |
| Born 1959, stops at 67 with nine years of work, claims at 67 | 1,024 / 1,024 | 921.60 / 921.60 | 0 / 0.00 |
| Born 1971, stops at 70, claims at 70 | 2,810 / 2,810 | 1,676.40 / 1,676.40 | 2,078 / 2,078.00 |

### Every gap, explained

1. **Fixed: work after 62 was ignored.** The hub stopped adding working years at 62, whatever the retirement age. Someone born in 1971 with nine years on record who works to 70 was shown $1,700 a month instead of $2,078, and someone who earns the 40th credit after 62 was shown no benefit at all. For a long career it was a few dollars. SSA counts the best 35 years at any age. Two tests in `documents.test.ts` failed before and pass now; the table above is from after the fix.
2. **The check guessed two things the plan didn't say, and the comparison showed what the hub does.** The year-by-year path grows at the *average* return, not the typical (median) one, and Social Security beyond the year's spending and tax goes into the taxable account. The first is stated in the result's assumptions; the second only in a code comment.
3. **Case B differs by design, by 5%.** The hub moves past wages to the latest wage year; SSA stops at the year the person turns 60 and adds cost-of-living increases after. For someone under 60 the two are the same idea. For someone already past 60 the hub is too high whenever wages have outrun prices since: $4,395 against $4,187 a month in SSA's example (born 1960, 2021 to 2026).
4. **The year-by-year path runs above a typical outcome.** At a 70/30 mix the average real return is 3.95% a year and the median is about 3.3%. For the "Steady saver" the path reaches $1,893,661 at 65; growing at the median return it would reach $1,656,978. The Plan page is not misled by this: its line, "Likely at" figure and bands come from the simulation. It uses the path only to say when money runs out "at average returns". Anything else that quotes the path (Claude, through `run_projection`) should say it is the average.

### Seen along the way, for R3 (since dealt with: see the verdict)

- **The page's 1,000 lives (seed 1) are an unlucky draw.** Out of 30 seeds, seed 1 gave one of the four lowest chances in 7 of the 12 households, about 2 points under the average. It also moves the earliest age: the check's own lives pass 90% a year sooner in 5 of the 12 (for example 65 instead of 66 with no Social Security), though some only just. 10,000 lives take 0.2 to 0.9 seconds per household here, against a tenth of that for 1,000; the earliest-age search would take ten times as long as it does now.
- **A benefit that starts before retirement is dropped.** With claiming at 64 and work to 68, the hub counts nothing from Social Security until 68. Real life would save it (less what the earnings test holds back before full retirement age). It makes the answer too low for anyone whose claiming age is under their retirement age.

**Not checked here:** the defaults themselves (R2), the numbers `plan.ts` feeds in from accounts and pay stubs beyond reading the code, the 83% trust-fund cut, and the wage index table past what SSA's two examples cover.

## R2: the assumptions (2026-12-27)

`scripts/retirement-assumptions.ts` runs the same 12 households and switches one assumption at a time. With nothing switched it matches the hub (to 5 cents at a constant return, within 1.1 points in the simulation), so the differences come from the switch. Run it with `node scripts/retirement-assumptions.ts` (about 40 seconds; the figures below used `--lives 6000`, about two minutes).

**How to read the sizes.** *Points* is the change in the chance the money lasts, at the household's own retirement age. *Years* is the change in the earliest age at 90%. Both are the middle household, with the lowest and highest in brackets. Differences under about 1 point or 0.3 years are noise. Points leave out three households whose chance sits near 0% or 100% and can't move.

**In short**

- **The stock return is a fair middle guess, and it matters most.** One point a year on stocks and bonds moves the answer about 3 years. The default sits among today's published forecasts and well below US history.
- **The bond return is low for today.** Inflation-protected Treasuries pay about 1.4 points more than the default. That makes the hub's answer about a year too late, more for households heavy in bonds.
- **What the simulation leaves out matters less than its warning suggests.** Fatter tails and real runs of bad years, at the same average, change the chance by 0 to 3 points, and not for the worse. Real markets tended to recover after bad runs; independent draws don't.
- **A bad first ten years still hurts a lot.** Retiring into 1966 to 1975 costs about 25 points. The simulation does include starts like that; the single figure hides them.
- **Spending counts for as much as markets.** Flat spending for life is cautious by about 3 years. Health insurance before 65, if recent spending doesn't include it because it comes out of a paycheck, pulls the other way for anyone retiring early.
- **Tax details hardly matter:** required withdrawals, the withdrawal order, the 85% rule and inflation each move the middle household by a tenth of a year or less.

### The table

"Hub's answer is" says which way the default pushes: *too cautious* means the real chance is probably higher than shown.

| Assumption (hub's default) | What a source says | Hub's answer is | Points | Years |
|---|---|---|---|---|
| **Stocks: 5% a year after inflation**, on average (3.7% compounded) | Compounded, with 2.5% inflation taken off: Vanguard 3.4% (middle of 5% to 7% for the US, 10 years) [1], Capital Group 3.5% (20 years) [2], J.P. Morgan 4.9% (10 to 15 years) [3]. US history 1928 to 2025: 6.8% [4] | about right for forecasts, too cautious against history | 1 point lower on stocks and bonds: −15.3 (−20.2 to −6.8). 1 higher: +9.5 (+3.2 to +14.9). Stocks as in history: +13.6 (+4.0 to +25.3) | +3.2 (+1.8 to +4.6). −3.0 (−4.4 to −1.5). −5.7 (−8.2 to 0.0) |
| **Stock swings: 17%** | 19.3% since 1928, 15.7% since 1976 [4] | about right | At 19.3%: −4.8 (−7.3 to −3.7) | +1.7 (0.0 to +2.7) |
| **Bonds: 1.5% after inflation** | 10-year inflation-protected Treasury: 2.87% on 2026-12-24 [5]. After 2.5% inflation, Vanguard 2.7% [1], Capital Group 2.0% [2]. History: 1.8% on average [4] | too cautious today | At 2.9%: +3.4 (+1.7 to +8.8) | −1.3 (−3.2 to −0.4) |
| **Bond swings: 6%** | 10-year Treasury since 1928: 8.9% [4]. It swings more than a broad bond fund | slightly too hopeful at most | At 8.9%: −0.6 (−1.5 to 0.0) | +0.2 (0.0 to +2.3) |
| **Cash: 0% after inflation** | History 0.4% [4]; Capital Group 0.7% after 2.5% inflation [2] | slightly too cautious | not run: only two households hold any, 5% to 10% | |
| **Stocks and bonds move independently** (correlation 0) | +0.09 since 1928, −0.28 over the last 25 years [4] | about right | At +0.3: −1.7 (−2.7 to 0.0) | +0.5 (0.0 to +0.8) |
| **Inflation: 2.5%** | The Fed aims for 2% [6]; Social Security's actuaries use 2.4% [7] | about right; it only affects how fast the taxable account's cost basis wears down | At 2.0% and 3.5%: 0.0 | 0.0 |
| **Plan to 95** | From Social Security's tables, the last survivor of a couple now 65 lives to 90.4 on average, of a couple now 25 to 92.7, and longer with higher income. At least one reaching 100: 8.7% and 15.7% [8] | too cautious for one person, about right for a couple | To 90: +3.2 (+1.6 to +12.5). To 100: −3.4 (−11.9 to −1.7) | −1.3 (−3.5 to −0.7). +1.1 (+0.7 to +3.4) |
| **Each year's return is a fresh draw; no fat tails or runs of bad years** | 98 real years [4], stretched to the hub's own average and swings | slightly too cautious | Fatter tails: +1.1 (+0.2 to +2.1). Real years shuffled: +0.2 (−0.1 to +1.3). Real 10-year runs: +2.7 (+1.2 to +4.4) | −0.3, −0.2 and −0.9 (all within −1.6 to +0.6) |
| **No warning about a bad start** | The first ten years of retirement as they really were [4], chance draws after | right on average, but the page doesn't show the spread | 1966 to 1975: −24.5 (−55.7 to −9.7). 2000 to 2009: −18.0 (−30.0 to −4.4). 1929 to 1938: −1.1 (−11.2 to +17.0), because prices fell | +2.8, +2.2 and 0.0 |
| **The same mix for life** | Vanguard's target-date funds are near half stocks at 65 and about 30% at 72 [9] | about right | Half stocks from retirement: +0.9 (−1.9 to +2.1) | −0.3 (−1.4 to 0.0) |
| **Spending never changes with age** | Falls about 1% a year after inflation (Blanchett 2014) [10]; a 2026 paper using data to 2021 agrees, with 0% to 2% as the range to test [11] | too cautious | 1% a year: +8.3 (+3.7 to +20.5). 2%: +14.2 (+4.7 to +29.8) | −2.9 (−4.3 to −1.5). −5.9 (−7.8 to −3.6) |
| **No Medicare premiums** | Part B is $209.40 a month in 2027 [12] | too hopeful, unless the spending entered includes them | One premium a person from 65: −2.4 (−7.9 to −1.1) | +0.7 (+0.5 to +1.3) |
| **No health insurance before 65** (not in the hub's list) | Without subsidies, a benchmark plan averages $15,914 a year at 60 [13] and $625 a month at 40 [14], 2026 | too hopeful for early retirees whose cover now comes out of a paycheck | Full price until 65: −3.2 (−10.7 to 0.0) | +0.4 (0.0 to +1.9) |
| **Social Security cut to 83% from 2034** (on) | The 2026 Trustees Report: 83% from 2034 for both funds together; the retirement fund alone runs short in late 2032 and pays 78% [7] | fair; the retirement fund alone would be worse | From full to 83%: −3.6 (−12.9 to 0.0). To 78%: −4.6 (−16.7 to 0.0). None at all: −21.8 (−60.9 to 0.0) | +1.0, +1.3 and +6.4 |
| **Benefits stay at today's wage level** | Average wages are projected to grow 3.6% a year against 2.4% for prices, so about 1.2% a year faster [7] | too cautious the younger the person | Growing 1.2% a year to 60: +2.4 (0.0 to +5.2) | −0.6 (−2.5 to 0.0) |
| **Benefits before retirement are dropped** (found in R1) | Assumes a fifth goes to tax | too cautious when claiming before stopping work | Only one household does: +10.4 | −3.0 |
| **85% of Social Security is always taxed** | The IRS worksheet, with its fixed thresholds shrinking as prices rise [15] | hardly different | +0.1 (0.0 to +0.3) | 0.0 (−0.3 to 0.0) |
| **No required withdrawals** | From 73, by the IRS table [16] | the same: money taken out is saved again, and the hub doesn't tax what it earns there | 0.0 | 0.0 |
| **No tax on dividends and interest while held** | Our own guess of 0.4% a year of the taxable account | slightly too hopeful for large taxable accounts | −0.4 (−2.2 to 0.0) | +0.1 (0.0 to +1.2) |
| **Taxable money first, then pre-tax** | No source; the order swapped | the same | 0.0 (−1.4 to +0.5) | 0.0 (−0.1 to +0.4) |
| **10% tax on pre-tax money before 60** | The rule has exceptions [16]; the tax removed altogether | slightly too cautious for early retirees | 0.0 (0.0 to +1.6) | 0.0 (−0.3 to 0.0) |
| **Savings keep pace with prices only** | No source; 1% a year more | too cautious if pay grows faster than prices | +1.2 (0.0 to +3.5) | −0.2 (−1.2 to 0.0) |
| **A household is one person** | No source; from 85 one person is left with two thirds of the benefits, 80% of the spending and single tax rates | about right | The one couple tested: +0.7 | −0.2 |

**Known only by direction.** Tax on early Roth earnings and Medicare's surcharges for high incomes: the hub is a little too hopeful. Pensions, annuities and selling a home: too cautious for anyone who has them. Roth conversions: slightly too cautious. State tax is out of scope; leaving it out is too hopeful in a state that taxes withdrawals. Money in bank accounts isn't counted at all, which is cautious.

**Together the defaults lean cautious.** Switching bonds to 2.9%, spending falling 1% a year, benefits growing with wages, both health costs and tax on dividends all at once gives +7.0 points (+1.9 to +17.8) and −2.5 years (−4.6 to −1.3), from 1,500 lives. Most of that is the falling spending, an average that no single household is sure to follow.

### For R3 (since done: see the verdict)

- **Benefits that start before 2034 are never cut.** `socialSecurityDefault` in `plan.ts` takes 17% off only when the claiming year is 2034 or later. Someone claiming in 2030 keeps the full amount to 95, though the cut would reach everyone. For them the answer is too hopeful, by up to the size in the 83% row.
- **What most changes the answer** is the return and the spending, in that order of size per plausible change. That's the sentence the page could use.
- **Defaults worth raising with the owner** (not changed): bonds at about 2.5%; spending that falls 1% a year as an option; a reminder that spending should include health insurance before 65 and Medicare after.

### Sources

Opened on 2026-12-27, except [7] and [9], where the text came through a search result (ssa.gov refuses scripts; the Vanguard page showed no figures).

1. Vanguard, [return forecasts as of October 31, 2026](https://corporate.vanguard.com/content/corporatesite/us/en/corp/vemo/vemo-return-forecasts.html): US stocks 5% to 7%, US bonds 4.8% to 5.8%, before inflation.
2. Capital Group, [2026 capital market assumptions](https://www.capitalgroup.com/institutional/insights/capital-market-assumptions.html): US stocks 6.1%, US bonds 4.5%, cash 3.2%, before inflation.
3. J.P. Morgan, [2027 long-term assumptions](https://am.jpmorgan.com/us/en/asset-management/institutional/about-us/media/press-releases/jp-morgan-releases-2027-long-term-capital-market-assumptions/): US large companies 7.5%, before inflation.
4. Aswath Damodaran, [returns on stocks, bonds and bills, 1928 to 2025](https://pages.stern.nyu.edu/~adamodar/New_Home_Page/datafile/histretSP.html). The yearly figures used are in `scripts/us-real-returns.json`.
5. US Treasury, [real yield curve, December 2026](https://home.treasury.gov/resource-center/data-chart-center/interest-rates/TextView?type=daily_treasury_real_yield_curve&field_tdr_date_value_month=202612).
6. Federal Reserve, [why 2 percent](https://www.federalreserve.gov/faqs/economy_14400.htm).
7. Social Security, 2026 Trustees Report, [highlights](https://www.ssa.gov/oact/tr/2026/II_A_highlights.html) and [economic assumptions](https://www.ssa.gov/oact/tr/2026/V_B_econ.html).
8. Center for Retirement Research at Boston College, [Should we plan on living to 100?](https://crr.bc.edu/should-we-plan-on-living-to-100/), from Social Security's tables; its "today" is a few years ago.
9. Vanguard, [approach to target-date funds](https://corporate.vanguard.com/content/dam/corp/research/pdf/vanguards_approach_to_target_date_funds.pdf).
10. David Blanchett, [Exploring the Retirement Consumption Puzzle](https://www.financialplanningassociation.org/sites/default/files/2020-09/MAY14%20JFP%20Blanchett_0.pdf), Journal of Financial Planning, May 2014.
11. [The Retirement Spending Smile Revisited](https://ideas.repec.org/p/osf/socarx/ctu3g_v1.html), working paper (abstract read).
12. Medicare, [2027 Part B premium](https://www.cms.gov/newsroom/fact-sheets/2027-medicare-parts-b-premiums-deductibles).
13. KFF, [premiums at 60 without the enhanced tax credits](https://www.kff.org/affordable-care-act/how-will-the-loss-of-enhanced-premium-tax-credits-affect-older-adults/).
14. KFF, [average benchmark premiums](https://www.kff.org/affordable-care-act/state-indicator/marketplace-average-benchmark-premiums/), at age 40.
15. IRS, [Publication 915](https://www.irs.gov/publications/p915), worksheet 1, tax year 2026.
16. IRS, [Publication 590-B](https://www.irs.gov/publications/p590b), Table III and the exceptions to the 10% tax.

**Not checked:** whether the 12 households are typical (they were picked to stretch the math, so read the ranges, not only the middle), market history outside the US, and combinations other than the one above.
