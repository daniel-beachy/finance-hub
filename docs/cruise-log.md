# Cruise log

Newest last. One line per event: `YYYY-MM-DD HH:MM UTC | lock, done or blocked | item | note`.

## Log

2026-12-26 02:25 UTC | done | F1 | Fixed by the owner's own session before the runs began. Migration 0020 is taken (`app_payment_people`); the next one is 0021.

2026-12-26 04:00 UTC | done | - | Migration 0021 is taken too (`agent_check`); the next one is 0022.

2026-12-26 18:45 UTC | done | B23 | Fixed in the owner's own session, both parts. No migration used; the next one is still 0022. The Spending page's chart now draws `flow` from `packages/core/src/moneyFlow.ts`.

2026-12-27 17:06 UTC | lock | B1

2026-12-27 17:11 UTC | done | B1 | The first date moves earlier after every sync, investment-only connections included; file rows it then covers are soft-deleted and their hand work moves to the bank row, or they wait in Review as "May be counted twice". Migration 0022 is taken (`investment_transactions.removed_at`); the next one is 0023. Seven tests failed before and pass now. Not looked at in a browser: the new label in Review. Subagents: none

2026-12-27 17:11 UTC | lock | B2

## For the owner
