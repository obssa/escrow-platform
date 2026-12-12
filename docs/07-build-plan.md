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

| #   | Step                                                                                                                                                                                                                                     | State                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Send back money that could not be used, automatically (docs/03, section 4.3)                                                                                                                                                             | Done (#22)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 2   | Fixes from the independent review of the first load-run changes (limits counted on the day terms change; midnight; workers)                                                                                                              | Done (#23)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 3   | (a) Stale workers: lease tokens, one sender at a time, odd provider answers refused (#24). (b) One owed-back account per payment, and a decision record for each return. (c) A person requeues a payout or refund after fixing its cause | (a) Done (#24, hardened in #26 and #27); (b) Done (#25); (c) Done (#27, hardened in #29, #30 and #31)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 4   | Expiry of unanswered proposals and unpaid deals                                                                                                                                                                                          | Done (#28, hardened in #30)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 5   | Handover code                                                                                                                                                                                                                            | Done (#32, #35)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 6   | Cancelling by agreement: refunds out of a holding                                                                                                                                                                                        | Done (#37, #39, #40)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 7   | Disputes tied to an agreed term; the release-and-dispute race test                                                                                                                                                                       | Done (#42, #44-#47, #48)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 8   | Back office for one operator: the queues of messages for people                                                                                                                                                                          | Done (API #50, #52-#54, #56; app #57, #59; reviews #58)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 9   | Real sign-in, and Amharic in the web app                                                                                                                                                                                                 | Amharic: every screen of the web app (#61-#63), and the API's own details as codes worded in both languages (#94). Sign-in (ADR 0005): the API (#64, #65), the screens and step-up (#66), limits by address (#67-#71), passkeys (#72, #73), staff passkeys in the back office (#74), staff management under the two-person rule (#75); fixes from the reviews of #74 to #80 (#76 to #80, #82)                                                                                                                                                                                                                                                             |
| 10  | Guards against account takeover: no payout to someone who trusted a new device lately (docs/04, threat 3)                                                                                                                                | Done: payout waiting period after a new device (#81, hardened in #83 to #85); the seller told why their payout waits (#86 to #88); the hash-chained audit log (#89, hardened in #90 to #95); the payout fingerprint's own key, named on each attempt (#97); a transaction left idle ended by the server (#98); fixes from the reviews of #97 and #98 (#99); the audit log restored from a logical copy (#100); fixes from the review of #99 (#101); the restore procedure made complete (#102), and drilled (`pnpm drill:restore`, #106); the audit check's own role (#105, fixed in #107); the whole-system security review and its fixes (#108 to #113) |

**The R2 gate** (Releases table): the security review is done, in three parts with every finding fixed or recorded as known before live (docs/money-review.md, #108 to #113); the restore drill is done (`pnpm drill:restore`, #106); the provider's answers are awaited (`questions-for-payment-company.md`). The owner's decisions still open are listed in docs/money-review.md and ADR 0005.

## R3 steps (on the simulator, while R2 waits)

Designed in `docs/adr/0006-organisations-and-payment-links.md`. Started on 1 Dec 2026 with the owner's go-ahead. R3's gate: tenant isolation tests pass and the checkout journey is tested end to end. Passed on 3 Dec 2026, on the simulator (#136, #138).

| #   | Step                                                                                                                    | Status                                                                                                                                                                                                                                                                |
| --- | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | The plan: ADR 0006                                                                                                      | Done (#114)                                                                                                                                                                                                                                                           |
| 2   | Organisations, members and roles, with row-level security and tests that try to cross tenants                           | Done (#115)                                                                                                                                                                                                                                                           |
| 3   | An organisation as the seller in a deal: members acting for it, its payouts and their wait                              | Done (#117)                                                                                                                                                                                                                                                           |
| 4   | Payment links: made, changed, disabled; a deal made from one, already agreed by the seller                              | Done (#118)                                                                                                                                                                                                                                                           |
| 5   | Hosted checkout in the web app: the link's page, sign-in, point-by-point acceptance, payment, confirmation; the QR code | Done (#124, #125); Chapa's real test-mode answers read (#127)                                                                                                                                                                                                         |
| 6   | Business screens: dashboard, deals, links, team                                                                         | Done: the API (#128); the dashboard, the deals table by view, a deal opened as the organisation (#130); payment links made, shared, changed and switched off (#131); the team: members by role, invitations by link, roles changed, members removed or leaving (#132) |
| 7   | Statements and CSV export, matching the ledger, every export recorded                                                   | Done: the API, statements from the ledger and every export recorded (#133); the statements screen, its totals and the CSV files, in English and Amharic (#134)                                                                                                        |
| 8   | The gate: tenant isolation across every organisation route; the checkout journey end to end                             | Done: tenant isolation in SQL on every table that names a deal or an organisation, and over HTTP on every organisation route (#136); the checkout journey end to end, from the link to the money on its way to the business (#138)                                    |

## R4 steps (on the simulator, test mode only)

Designed in `docs/adr/0007-developer-platform.md`. R4's gate: contract tests pass and the API security checklist is answered item by item. Passed on 3 Dec 2026, on the simulator in test mode (#150, #151); commission splits wait on the owner's answers (ADR 0007, section 5).

| #   | Step                                                                                                                       | Status                                                                                                                                                        |
| --- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | The plan: ADR 0007                                                                                                         | Done (#140)                                                                                                                                                   |
| 2   | API keys: made with step-up, shown once, stored hashed, scoped, revoked; a key as a third way in; limits per key           | Done (#141)                                                                                                                                                   |
| 3   | The public API for keys: which routes take one and with which scope; pagination on every list; the isolation test for keys | Done: the routes that take a key, each with its scope (#142); lists a page at a time, one link by its id (#143)                                               |
| 4   | Webhook endpoints and deliveries: Standard Webhooks signing, retries, the delivery log and resend, the address checks      | Done: endpoints, their secrets and the address checks (#145); sending, signed, retried, logged and sent again (#147)                                          |
| 5   | Developer screens: keys, endpoints, deliveries                                                                             | Done (#148)                                                                                                                                                   |
| 6   | The SDK (`packages/sdk-js`), its routes checked against the API's, with webhook verification                               | Done (#150); publishing waits on the owner                                                                                                                    |
| 7   | Commission splits, once the owner has answered ADR 0007, section 5                                                         | Waits on the owner                                                                                                                                            |
| 8   | The gate: contract tests; the OWASP API Security Top 10 checklist                                                          | Done: the contract with a key against the OpenAPI document, the SDK against the real API (#150), the OWASP API Security Top 10 in docs/money-review.md (#151) |

## R5 steps (on a simulated Telegram until the owner makes a test bot)

Designed in `docs/adr/0008-telegram.md`. R5's gate: Telegram tests pass on a test bot, which waits on the owner.

| #   | Step                                                                                    | Status             |
| --- | --------------------------------------------------------------------------------------- | ------------------ |
| 1   | The plan: ADR 0008                                                                      | Done (#153)        |
| 2   | Linking a Telegram account: link codes, the bot's webhook, `/start` and `/stop`         | Done (#154)        |
| 3   | Telling people of their deals in Telegram, through the outbox, within Telegram's limits | Done (#155)        |
| 4   | The Mini App: `initData` checked, a linked person's deals to read inside Telegram       | Done (#158)        |
| 5   | Web screens: link and unlink Telegram                                                   | Done (#159)        |
| 5b  | The Mini App's page inside Telegram (its API is step 4)                                 | Waits on the owner |
| 6   | Ad and channel deals, after the technical tests on a real bot                           | Waits on the owner |
| 7   | The gate: the tests on a real test bot                                                  | Waits on the owner |

## R6 steps

R6's gate: every target in `02-architecture.md` met under load, and the findings of an outside penetration test closed. The load test needs a place to run that is like production, and the penetration test an outside firm: both wait on the owner. The steps below do not.

| #   | Step                                                                                              | Status             |
| --- | ------------------------------------------------------------------------------------------------- | ------------------ |
| 1   | Limits shared by every process, unknown keys limited per address, `RateLimit` headers: ADR 0009   | Done (#161)        |
| 2   | Every answer's body described in the OpenAPI document and checked against it                      | Done (#162)        |
| 3   | Failure injection: the database, the provider and the worker failing mid-step                     | Done (#163)        |
| 6   | Measurements on a port of their own, alert rules and a runbook for each alert                     | Done (#173)        |
| 7   | A circuit breaker in front of the payment provider                                                | Done (#175)        |
| 8   | Telegram's limits counted by every worker together                                                | Done (#176)        |
| 9   | Incident runbooks (docs/04, section 9)                                                            | Done (#177)        |
| 10  | The 150 KB budget for each web page's first JavaScript, checked on every change                   | Done (#178)        |
| 11  | Pausing new payments in an incident (docs/04, section 9)                                          | Done (#181)        |
| 12  | Staff switch off all of an organisation's API keys at once (docs/04, section 9)                   | Done (#182)        |
| 13  | Staff end every session of one person, with their passkeys and Telegram (docs/04, section 9)      | Done (#183)        |
| 14  | Every deal, dispute and agreement a staff member is shown, recorded and sealed (docs/04)          | Done (#184)        |
| 15  | Staff say why before a deal, a dispute or an agreement is shown; the reason is kept with the view | Done (#190)        |
| 16  | Live deal status: the deal page hears of each change at once (ADR 0010, #191)                     | Done (#191)        |
| 17  | Dashboards, deal lists and statements read from a replica while it is close behind (ADR 0011)     | Done (#192)        |
| 18  | Traces: a deal followed from the API call through the worker to the provider (ADR 0012)           | Done (#194)        |
| 4   | Load test at 30,000 users: the k6 run and a nightly small run in CI ready (#185); the 30,000 run  | Waits on the owner |
| 5   | Penetration test                                                                                  | Waits on the owner |

## Audit, Dec 2026 (one pull request each, in this order)

A read-only audit of security, the money paths, and the features found the items below (the plan is kept with the
owner). Nothing in it is exploitable against real money, since live mode cannot be started, but each must be closed
before it.

| Step  | What                                                                                                                                                                 | Status                   |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| S1    | Test mode's ways in that trust whoever calls (test headers, the sign-in code route, staff invitations, name sign-in) only in a local sandbox on this computer        | Done (#195)              |
| S2    | Limits count only deals both sides agreed to, so unpaid proposals cannot fill the platform's or a person's limits                                                    | Done (#196)              |
| S3    | Rate limits per session, account and organisation on deal creation, payments, exports, live streams and link reads                                                   | Done (#197)              |
| S4    | SMS sign-in harder to shut off: IPv6 counted by /48, a lockout an outsider cannot extend                                                                             | Done (#198)              |
| S6    | Request and statement timeouts; cheap checks before Argon2; provider callback bodies purged; handover key rotation; one refusal for webhook hosts; slimmer API image | In progress (#199, #200) |
| S5    | Row-level security for a person's own rows, not only organisations                                                                                                   | In progress              |
| M0    | A strict simulator that answers as the Chapa adapter does, run under the funding, release and refund flows                                                           | Not started              |
| M1    | A reversal after a payment succeeded, or after a payout was confirmed, freezes the deal for a person                                                                 | Not started              |
| M2-M3 | A payout or refund whose outcome is unknown waits for a person, never sent again; a refusal is booked as failed; a staff tool books "not made" with a second person  | Not started              |
| M4    | A checkout whose answer was lost opens again with a new reference                                                                                                    | Not started              |
| M6    | The delivery deadline acts: the buyer may cancel a late delivery, and staff are told                                                                                 | Not started              |
| M8    | Deadlines on the database's clock; an idempotency key to start a payment; payout and refund amounts written once; a refund of nothing                                | Not started              |
| M5    | Reconciliation against the provider's settlement report (check 6)                                                                                                    | Not started              |
| F1    | Invite the other side by phone number or a share link                                                                                                                | Not started              |
| F3    | A person's list of deals, and notices in the app                                                                                                                     | Not started              |
| F2    | Payout accounts, with an account-name check and a wait after a change                                                                                                | Not started              |
| F5    | Screens for changing terms, a person's sessions, and the staff agreement view                                                                                        | Not started              |
| F4    | The return flow the terms already offer                                                                                                                              | Not started              |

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

| Risk                                                           | Effect                                 | Response                                                                             |
| -------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------ |
| Provider will not allow funds to be held for days              | The custody model fails                | Ask first; keep the provider interface so a bank or another provider can replace it  |
| Regulator requires a licence or sandbox entry before any pilot | Launch delayed                         | Build continues on the simulator; pilot scope set by the regulator's answer          |
| Wallet limits make large deals impractical                     | "Any deal size" is limited in practice | Multi-part funding and bank transfer; caps shown before agreement                    |
| One operator is a single point of failure                      | Disputes and approvals stall           | Caps, automation of provable cases, staff roles ready to switch on                   |
| A money bug written by an agent                                | Loss of customer funds                 | Ledger checks, reconciliation, caps, payout pause, owner reads every money diff      |
| Single data centre                                             | Outage or data loss                    | Second-location backups from day one; standby site decided in R6 (`standby-site.md`) |
