# 07 · Build plan

Status: draft for review · Last checked: 29 Nov 2026

Each release ends with something that works and a gate that must pass before the next one starts. Security, tests, localisation and monitoring are part of every release.

---

## Releases

| Release                    | Outcome                                                                                                              | Gate to pass                                               |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| **R0 Design**              | Design pack, clickable prototype, repository, CI/CD                                                                  | Owner approves the design and prototype                    |
| **R1 Core skeleton**       | One deal end to end on the simulated provider: ledger, state machines, rules, minimal screens                        | Ledger checks proven by property tests; race tests pass    |
| **R2 Standalone app**      | Real payment provider, Fayda identity check, handover code, disputes, one-operator back-office, SMS; live under caps | Security review; restore drill; provider answers received  |
| **R3 Business**            | Organisations, payment links, hosted checkout, statements and export                                                 | Tenant isolation tests; checkout journey tested end to end |
| **R4 Developer platform**  | Public API, webhooks, SDK, test mode, commission split                                                               | Contract tests; API security checklist                     |
| **R5 Telegram**            | Bot, in-Telegram app; ad and channel deals after their technical tests                                               | Telegram tests pass on a test bot                          |
| **R6 Scale and assurance** | Load test at 30,000 users, failure injection, penetration test, staff roles and two-person approval                  | All targets in `02-architecture.md` met; findings closed   |

## R0 status

| Item                                    | State                                                            |
| --------------------------------------- | ---------------------------------------------------------------- |
| `docs/01` to `docs/08`, claims register | Written                                                          |
| Clickable prototype v2, 53 screens      | Built; 18 browser tests at two widths, two languages, two themes |
| Colour contrast                         | Measured; all pairs pass; checked in CI                          |
| Public repository with CI/CD            | Live                                                             |
| Amharic text review by a native speaker | Not done                                                         |

## R1 steps (one pull request each, merged when CI is green)

| #   | Step                                                                                                                                                        | State                                                                |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| 1   | Monorepo scaffold: workspace packages, strict TypeScript, Vitest; CI gains type check and unit tests                                                        | Done                                                                 |
| 2   | `packages/domain`: the `Money` type with property tests                                                                                                     | Done                                                                 |
| 3   | `packages/domain`: state machines as transition tables with model-based tests, including the agreement steps                                                | Done                                                                 |
| 4   | Rules engine: versioned rule sets and decision records                                                                                                      | Done                                                                 |
| 5   | `packages/ledger`: journal, postings and the six checks on real PostgreSQL                                                                                  | Done                                                                 |
| 6   | `packages/payments`: provider interface and simulator with fault modes                                                                                      | Done                                                                 |
| 7   | API skeleton: one deal from proposal to release, with idempotency, outbox and inbox (database plumbing, agreement, funding, release and payout, HTTP layer) | Done                                                                 |
| 8   | Technical tests: durable workflows, front-end framework; each ends in a decision record                                                                     | Done (ADR 0002 background jobs, ADR 0003 front end)                  |
| 9   | First real screens from the prototype's tokens; race tests; first load run                                                                                  | Done: first screens, race tests, first load run (docs/02, section 9) |

R1 is complete. The race test that the design lists for a release and a dispute at the same instant waits for disputes to be built.

Known gaps, to be closed in later steps: the handover code; refunds; disputes; real sign-in; a production build. The service can be started and tried in test mode (`pnpm sandbox`, see the README).

Open dependency findings (29 Nov 2026): two of moderate severity, both in `glob` and `minimatch` as pulled in by the test-only tool `testcontainers`. They are not in anything that ships. CI fails on findings of high severity or above.

## R2 steps that do not need the provider's answers

R2 cannot go live without the payment company's answers (see below). These steps can be built and tested on the simulator meanwhile, one pull request each, in this order.

| #   | Step                                                                                                                                                                                                                                     | State                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Send back money that could not be used, automatically (docs/03, section 4.3)                                                                                                                                                             | Done (#22)                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 2   | Fixes from the independent review of the first load-run changes (limits counted on the day terms change; midnight; workers)                                                                                                              | Done (#23)                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 3   | (a) Stale workers: lease tokens, one sender at a time, odd provider answers refused (#24). (b) One owed-back account per payment, and a decision record for each return. (c) A person requeues a payout or refund after fixing its cause | (a) Done (#24, hardened in #26 and #27); (b) Done (#25); (c) Done (#27, hardened in #29, #30 and #31)                                                                                                                                                                                                                                                                                                                                                     |
| 4   | Expiry of unanswered proposals and unpaid deals                                                                                                                                                                                          | Done (#28, hardened in #30)                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 5   | Handover code                                                                                                                                                                                                                            | Done (#32, #35)                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 6   | Cancelling by agreement: refunds out of a holding                                                                                                                                                                                        | Done (#37, #39, #40)                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 7   | Disputes tied to an agreed term; the release-and-dispute race test                                                                                                                                                                       | Done (#42, #44-#47, #48)                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 8   | Back office for one operator: the queues of messages for people                                                                                                                                                                          | Done (API #50, #52-#54, #56; app #57, #59; reviews #58)                                                                                                                                                                                                                                                                                                                                                                                                   |
| 9   | Real sign-in, and Amharic in the web app                                                                                                                                                                                                 | Amharic: every screen of the web app (#61-#63), and the API's own details as codes worded in both languages (#94). Sign-in (ADR 0005): the API (#64, #65), the screens and step-up (#66), limits by address (#67-#71), passkeys (#72, #73), staff passkeys in the back office (#74), staff management under the two-person rule (#75); fixes from the reviews of #74 to #80 (#76 to #80, #82)                                                             |
| 10  | Guards against account takeover: no payout to someone who trusted a new device lately (docs/04, threat 3)                                                                                                                                | In progress: payout waiting period after a new device (#81, hardened in #83 to #85); the seller told why their payout waits (#86 to #88); the hash-chained audit log (#89, hardened in #90 to #95); the payout fingerprint's own key, named on each attempt (#97); a transaction left idle ended by the server (#98); fixes from the reviews of #97 and #98 (#99); the audit log restored from a logical copy (#100); fixes from the review of #99 (#101) |

## Technical tests that gate later features

| Question                                                                                                                                                                                         | Needed for                 | When      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------- | --------- |
| Does DBOS hold up under our payout load and work with PgBouncer? Answered: it works through PgBouncer, but does not finish a replaced worker's jobs by itself; our own outbox is kept (ADR 0002) | Everything asynchronous    | R1        |
| Which front-end framework? Answered: React Router 8 in framework mode (ADR 0003)                                                                                                                 | All screens                | R1        |
| Can a bot reliably tell that a channel post is still up and unedited?                                                                                                                            | Telegram ad deals          | Before R5 |
| What exactly does Telegram require for ownership transfer, and can the bot confirm it?                                                                                                           | Channel sale deals         | Before R5 |
| What are the provider's real limits, holding terms and settlement timing?                                                                                                                        | Deal size caps, fee policy | Before R2 |

## What comes from the ground work

See `questions-for-payment-company.md`. R1 does not depend on any of it. R2 cannot go live without it.

## Risks

| Risk                                                           | Effect                                 | Response                                                                            |
| -------------------------------------------------------------- | -------------------------------------- | ----------------------------------------------------------------------------------- |
| Provider will not allow funds to be held for days              | The custody model fails                | Ask first; keep the provider interface so a bank or another provider can replace it |
| Regulator requires a licence or sandbox entry before any pilot | Launch delayed                         | Build continues on the simulator; pilot scope set by the regulator's answer         |
| Wallet limits make large deals impractical                     | "Any deal size" is limited in practice | Multi-part funding and bank transfer; caps shown before agreement                   |
| One operator is a single point of failure                      | Disputes and approvals stall           | Caps, automation of provable cases, staff roles ready to switch on                  |
| A money bug written by an agent                                | Loss of customer funds                 | Ledger checks, reconciliation, caps, payout pause, owner reads every money diff     |
| Single data centre                                             | Outage or data loss                    | Second-location backups from day one; standby site decided in R6                    |
