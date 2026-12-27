# Checking the retirement math

Whether the Plan page's retirement numbers can be trusted, from a second program written without looking at the first. Items R1 to R3 in `docs/cruise-queue.md`; R2 (the assumptions) and R3 (the verdict and any further fixes) add to this file.

Out of scope: the tax engine (yearly tax is taken from the hub's own `retirementYearTaxCents`, right or wrong), state tax, and house buying. Every household is made up.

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

### Seen along the way, for R3

- **The page's 1,000 lives (seed 1) are an unlucky draw.** Out of 30 seeds, seed 1 gave one of the four lowest chances in 7 of the 12 households, about 2 points under the average. It also moves the earliest age: the check's own lives pass 90% a year sooner in 5 of the 12 (for example 65 instead of 66 with no Social Security), though some only just. 10,000 lives take 0.2 to 0.9 seconds per household here, against a tenth of that for 1,000; the earliest-age search would take ten times as long as it does now.
- **A benefit that starts before retirement is dropped.** With claiming at 64 and work to 68, the hub counts nothing from Social Security until 68. Real life would save it (less what the earnings test holds back before full retirement age). It makes the answer too low for anyone whose claiming age is under their retirement age.

**Not checked here:** the defaults themselves (R2), the numbers `plan.ts` feeds in from accounts and pay stubs beyond reading the code, the 83% trust-fund cut, and the wage index table past what SSA's two examples cover.
