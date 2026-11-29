# Money code awaiting the owner's review

Every change to `packages/domain`, `packages/ledger`, `packages/payments` or a `funds` module is listed here when it merges. Nothing on this list may reach production until it is marked read.

| Date       | Pull request | What changed                                                                                                                                                                                                                                     | Read by owner |
| ---------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------- |
| 2026-11-29 | #2           | `packages/domain/src/money.ts`: the Money type (create, add, subtract, compare, sum, split by weights, fee by basis points, read, format, JSON)                                                                                                  | No            |
| 2026-11-29 | #3           | `packages/domain/src/machine.ts`, `machines.ts`, `agreement.ts`: the five state machines (deal, holding, payment, payout, dispute), the rules connecting them, and the agreement steps (versions, key-point confirmation, acceptance)            | No            |
| 2026-11-29 | #6           | `packages/domain/src/rules.ts`, `fees.ts`, `decisions.ts`: versioned rule sets and their checker, the fee and VAT breakdown, refund amounts, and the decision records for deal limits, payout review, end of checking time and the handover code | No            |
| 2026-11-29 | #7           | `packages/ledger`: the database schema and its guards (`migrations/0001_ledger.sql`), the chart of accounts, the entry for each money event, the posting function, the standing checks and the migration runner                                  | No            |
