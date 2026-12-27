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

## For the owner
