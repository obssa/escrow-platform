# 02 · Architecture

Status: draft for review · Last checked: 29 Nov 2026

Read `01-system-overview.md` first. Claim tags ([Confirmed], [Verify], [Counsel]) are defined there.

---

## 1. System context

```mermaid
flowchart LR
  subgraph People
    B[Buyers and sellers]
    O[Organisations and their staff]
    OP[Operators]
  end
  subgraph Partner systems
    SHOP[Shops and marketplaces]
    ERP[Accounting and ERP]
  end
  CORE[["[PRODUCT_NAME] escrow core"]]
  B -->|Web app, Telegram, payment links| CORE
  O -->|Business dashboard| CORE
  OP -->|Back-office, private network| CORE
  SHOP -->|REST API, checkout button| CORE
  CORE -->|Webhooks, exports| SHOP
  CORE -->|Statements, exports| ERP
  CORE <-->|Collect, verify, transfer, refund, reports| PSP[Licensed payment provider]
  CORE <-->|Identity verification| FAYDA[Fayda national ID]
  CORE -->|SMS| SMS[SMS gateway]
  CORE <-->|Bot API| TG[Telegram]
```

## 2. Runtime parts

```mermaid
flowchart TB
  LB[Load balancer, TLS] --> WEB[Web app server x3<br/>React, server-rendered public pages]
  LB --> API[API x3<br/>Fastify]
  LBP[Private entry, VPN] --> BO[Back-office app]
  BO --> API
  WEB --> API
  API --> PGB[PgBouncer]
  WRK[Worker x3<br/>durable workflows, queues] --> PGB
  PGB --> PG[(PostgreSQL primary)]
  PG -. synchronous replication .-> PGS[(PostgreSQL standby)]
  PG -. asynchronous replication .-> PGR[(Read replica<br/>dashboards, exports)]
  API --> VK[(Valkey<br/>rate limits, pub/sub)]
  WRK --> VK
  API --> OBJ[(Object storage<br/>evidence, documents)]
  WRK --> EXT[Payment provider, SMS, Telegram, partner webhooks]
  API --> KMS[OpenBao<br/>keys, field encryption]
  WRK --> KMS
```

Two deployable processes carry the product: **API** and **Worker**. They are the same codebase started in two modes. The web server and back-office are thin clients.

## 3. Modules

A modular monolith with enforced boundaries. A module may call another module only through its exported interface, never its tables. A lint rule and a dependency test enforce this.

| Module          | Owns                                                                        | Depends on                     |
| --------------- | --------------------------------------------------------------------------- | ------------------------------ |
| `identity`      | Users, sessions, devices, passkeys, PINs                                    | —                              |
| `organisations` | Organisations, members, roles, API keys, branding, test/live mode           | identity                       |
| `verification`  | Verification levels, Fayda checks, business checks, screening results       | identity, organisations        |
| `rules`         | Versioned rule sets: limits, fees, timers, thresholds; decision log         | —                              |
| `deals`         | Deals, parties, terms versions, milestones, delivery, handover codes        | identity, organisations, rules |
| `funds`         | Holdings, releases, refunds, payouts, payout accounts                       | deals, ledger, rules           |
| `ledger`        | Accounts, journal entries, postings, balances, invariants                   | —                              |
| `payments`      | Provider adapters, payment attempts, callback inbox, reconciliation         | ledger, funds                  |
| `disputes`      | Disputes, evidence, offers, decisions                                       | deals, funds                   |
| `notifications` | Templates, delivery by SMS, Telegram, email, in-app                         | identity                       |
| `integrations`  | Public API surface, webhooks out, checkout sessions, payment links, exports | deals, funds, organisations    |
| `telegram`      | Bot, deal cards, Mini App session validation                                | deals, notifications           |
| `backoffice`    | Work queue, case tools, approvals, audit views                              | all, read-mostly               |
| `audit`         | Hash-chained audit log                                                      | —                              |

Inside each module: `domain/` (pure logic, no I/O) → `application/` (use cases, transactions) → `adapters/` (database, HTTP, external services).

## 4. How a write request flows

```mermaid
sequenceDiagram
  participant C as Client
  participant A as API
  participant D as PostgreSQL
  participant W as Worker
  participant P as Payment provider
  C->>A: POST /v1/deals/{id}/release (Idempotency-Key)
  A->>A: Authenticate, authorise, validate (Zod)
  A->>D: BEGIN
  A->>D: Idempotency key: insert or return stored result
  A->>D: Lock this deal's holding row
  A->>D: Rules check (rule set version recorded)
  A->>D: State transition + ledger entry + audit record + outbox event
  A->>D: COMMIT
  A-->>C: 200 with new state
  W->>D: Read outbox, start payout workflow
  W->>P: Transfer (idempotent reference)
  P-->>A: Signed callback
  A->>D: Check signature, store raw callback in inbox, reply 200
  W->>D: Process inbox: verify with provider, settle ledger, emit events
  W-->>C: Live status update, notification, partner webhook
```

Rules that hold for every write:

- **One transaction** covers the state change, the ledger entry, the audit record and the outbox event. Either all happen or none.
- **Idempotency key required** on every write endpoint. The key and the stored response live in the same transaction.
- **Locks are per deal.** Nothing shared by all deals is ever locked.
- **External calls never happen inside a database transaction.** They run in the worker, from the outbox.

## 5. Data architecture

- **One PostgreSQL cluster**, one schema per module. PostgreSQL 18; tests run against 18.7. The ledger module uses plain SQL and one database function, not the query builder, so the money path can be read line by line.
- **IDs:** UUIDv7 (time-ordered), with human-friendly deal codes for sharing.
- **Tenant isolation:** row-level security on every table that carries an `organisation_id`. The API sets the organisation (`app.tenant`, through `set_config(..., true)`, the same as `SET LOCAL`) at the start of each transaction that acts for one (`transactFor`), which works with PgBouncer transaction pooling; the mode stays a column every query filters on. Unset, these tables show nothing (they fail closed); `*` shows every organisation and is set only by system work on purpose. What is needed before an organisation is known (the organisations a person belongs to, which organisation an invitation is for) comes from two `SECURITY DEFINER` functions that return only that (migration 0052).
- **Person isolation** (security audit S5, migration 0080): a person's own deal and account actions run in a transaction that acts for them (`transactAsPerson`, which sets `app.person`). Row-level security then shows only the deals they are a party to, with everything that hangs off them, and only their own account, sessions, devices, passkeys, passkey challenges, sign-in events, Telegram link and link codes; another's rows cannot be changed or added. A test lists every table with an `account_id` or `person_id` column and fails on one that is not kept apart (`organisations/isolation.test.ts`). A few reads by an id the person's own transaction already checked (the pre-read when cancelling, recording a checkout's address) still run outside it. A query that forgets its party check finds nothing that is not theirs. Sign-in (before anyone is known), staff work and system work set no person and see every row; an organisation's transaction never sets one. What must be known about someone else, whoever's transaction asks, comes from `SECURITY DEFINER` functions that return only that: the limits' sums and the payee's payout wait (`app.person_payout_changed_at`). Not kept apart by person: idempotency keys (each scope already names its caller), the inbox and outbox (system queues), sign-in codes (before anyone is known) and the ledger (reached only through a deal's holdings and payments).
- **Test and live modes:** each row carries a `mode`. Test-mode data uses the simulated provider and can never reach a real one.
- **Every database:** `CONNECT` is revoked from `PUBLIC` and granted only to the roles that need it, because `escrow_app` is a server-wide role and a login for another database on the same server could otherwise reach this one.
- **Ledger tables:** insert-only. The application's database role has no UPDATE or DELETE permission on them; a trigger rejects both as a second guard.
- **Partitioning:** journal, audit log, callback inbox and outbox are partitioned by month. Not built yet: the tables are plain until volume needs it, and adding partitions later does not change the code that uses them. The sealed audit tables are the exception: moving them needs its own design first (docs/03, section 9).
- **Sensitive fields** (ID numbers, bank and wallet numbers, documents) are encrypted per field with keys held in OpenBao; a keyed hash is stored beside them for lookup.
- **Evidence and documents** go to object storage with a virus scan; the database stores the SHA-256 hash, uploader and time.
- **Reporting** reads from a replica so dashboards never slow down money writes. Built (ADR 0011): a business's dashboard, deal list and statement, while the replica is less than 2 seconds behind; who may read is checked on the primary.

## 6. Asynchronous work

| Mechanism            | Used for                                                                                                                                                                                                | Guarantee                                                                          |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Transactional outbox | Publishing events after a commit                                                                                                                                                                        | No event lost, none published for a rolled-back change                             |
| Callback inbox       | Provider callbacks, Telegram updates, partner calls                                                                                                                                                     | Stored first, processed once, duplicates ignored by provider reference             |
| Durable workflows    | Payout, refund, funding expiry, inspection timer, auto-release, dispute deadlines, reconciliation (built so far: payouts, refunds, expiry of unaccepted and unpaid deals, the end of the checking time) | Each step runs exactly once; survives a crash and resumes                          |
| Rate-limited queues  | Provider API calls, SMS, Telegram messages, partner webhooks                                                                                                                                            | Stay under each provider's limit; retry with backoff; dead-letter queue with alert |

**Workflow engine choice.** Background work runs on our own outbox, callback inbox and worker loop, all in our PostgreSQL. pg-boss is the fallback. DBOS was tested and not chosen. The test and the reasons are in `docs/adr/0002-background-jobs.md`; in short, all three moved money exactly once in every run, all three work through PgBouncer in transaction mode, and only ours and pg-boss finished the work of a worker that was replaced by another. The deal and funds state machines remain the source of truth, so the engine can be replaced without touching business rules.

**How the outbox and inbox hand out work** (`apps/api/src/platform`). A worker takes rows oldest first and holds each for a set time (a lease). Finished rows are marked done. If a worker dies, its lease runs out and another worker takes the row, so every row is handled at least once and every handler must be safe to run twice. Two workers never hold the same row at the same time. Each lease has its own token, and a row can be finished, retried or set aside only with the current token, so a worker whose lease ran out cannot finish or set aside a row another worker now holds. A payout or refund is also sent by one worker at a time: the sender writes its own claim into the row, timed by the database's clock, before calling the provider. Every provider call made under a claim is cut off after 30 seconds, well inside the claim's 2 minutes. Every request whose outcome we never learn (no answer, a cut-off call, a crash before the answer was kept) is remembered with its time. A refusal is booked as a failure only by the holder of the claim, and only when no such request was made in the last 2 minutes, because the provider may still make it; until then the send waits and is tried again, so a refusal is neither booked too early nor left standing. A failed row waits before its next try and keeps a short error code, never a message that could contain personal data. A callback is stored only after its signature has been checked, and the same notification is stored once however many times it arrives.

**Idempotency keys.** The key, a fingerprint of the request and the answer are stored in the same transaction as the change. A repeat gets the stored answer; the same key with a different request is refused; a request that failed stores nothing and may be sent again; copies arriving at the same moment are carried out once.

**Timers** are rows with a due time, not in-memory timers. A missed tick is picked up on the next poll.

## 7. Payment layer

```ts
interface PaymentProvider {
  code: string; // "sim", or the real provider's short name
  createCollection(input): Promise<Result<CollectionSession, ProviderError>>; // hosted payment page or push prompt
  verifyCollection(reference): Promise<Result<CollectionStatus, ProviderError>>; // server-to-server check
  parseCallback(rawBody, headers): Result<VerifiedCallback, CallbackError>; // signature checked on raw bytes
  createTransfer(input): Promise<Result<TransferStatus, ProviderError>>; // payout, idempotent by our reference
  verifyTransfer(reference): Promise<Result<TransferStatus, ProviderError>>;
  createRefund(input): Promise<Result<TransferStatus, ProviderError>>;
  verifyRefund(reference): Promise<Result<TransferStatus, ProviderError>>;
  getBalance(): Promise<Result<ProviderBalance, ProviderError>>;
  fetchSettlementReport(day): Promise<Result<ReportLine[], ProviderError>>; // for reconciliation
  resolveAccountName?(account): Promise<Result<string, ProviderError>>; // name check before payout, if offered
}
```

The code is in `packages/payments`. Every call returns either a result or a named failure; nothing throws for an expected problem.

**How far a provider is believed** (`packages/payments/src/confirm.ts`):

1. A callback is only a hint. Its signature must be valid, and even then the only thing read from it is which reference to look at. The type that carries a verified callback has no amount and no status in it, so code cannot use them by mistake.
2. What happened is always read from the provider with a verify call.
3. The answer must match what we asked for: the same reference, currency and amount. Anything else is a mismatch for a person; it never becomes "funded" or "paid".
4. When the provider cannot be reached, the answer is "try again with the same reference", never a guess.

**The simulator** (`packages/payments/src/simulator.ts`) keeps a balance, takes its charge out of each payment, refuses a payout above the balance and does not return its charge on a refund. It can be told to misbehave:

| Fault                         | What it does                                | What the tests prove                                    |
| ----------------------------- | ------------------------------------------- | ------------------------------------------------------- |
| Late callback                 | The callback arrives after a set delay      | Nothing is funded early; the payment is found when due  |
| Duplicate callback            | The same callback arrives three times       | The same answer each time                               |
| Lost callback                 | No callback at all                          | The poll still finds the payment                        |
| Forged or altered callback    | Wrong signature, or a changed body          | Dropped; nothing changes                                |
| Outage                        | Calls get no answer                         | The outcome is "try again"                              |
| Outage after the work is done | The payout was made but the answer was lost | Asking again with the same reference does not pay twice |
| Failed payout or refund       | The provider reports failure                | The money returns to the balance                        |
| Payment reversed              | A payment that succeeded is taken back      | (M1, in the audit's plan)                               |
| Payout or refund bounced      | One that succeeded comes back               | (M1, in the audit's plan)                               |
| Stuck payout                  | The payout stays pending                    | It is never treated as confirmed                        |
| Wrong amount paid             | The customer pays less or more than asked   | Mismatch, not funded                                    |

**As strict as Chapa** (security audit M0, #203): `behaves: "like_chapa"` makes the simulator answer as the Chapa adapter does (`docs/claims-register.md`): a reference used before is refused, for a payment and a payout, even for the same amount (C2, C5); a checkout never expires on the provider's side; a payout or refund it has no answer for is unknown, never "not found" (C7), and one it made shows only after `visibleAfterMs`; a refund is found only with the id the answer to sending it gave, so one whose answer was lost stays unknown (C8); a refund sent again is refused (C15), or with `resentRefund: "made_again"` made again if the payment still allows it, the worst case while C15 is unconfirmed; a refund is told as an event of its payment (C4); a payout needs a numeric bank code and is made only in transfer hours, Monday to Saturday 08:30-16:30 Addis Ababa time (C6). `apps/api/src/deals/strict-provider.test.ts` runs the deal flows against it. Paying, paying out and refunding work; a checkout whose answer was lost is closed and a new one opened (M4, #204); a payout or refund refused outright is booked as failed and can be sent again (M3, #205); a refund whose answer was lost is never sent again (M2, #206); a payout made but not yet shown is never booked as failed; a refund resend that is refused is never booked as failed and reaches a person after a day. The problems the audit found show as tests expected to fail, each named by its item (M1 reversals and bounces, a weekend payout that calls a person, M5 a payment made after the watch ended), and each made an ordinary test by the change that fixes it.

- First real adapter: the provider you sign. A **simulator** adapter implements the same interface for tests, test mode and load tests, including faults (late callback, duplicate callback, lost callback, failed transfer).
- A payment counts as received only after a successful `verifyCollection` that matches the reference, currency and amount we asked for. The check is started by a signature-valid callback, or by the scheduled poll when the callback never arrives.
- Signatures are checked against the **raw request body**, not a re-serialised copy. Chapa's sample code re-serialises; do not copy that pattern. **[Confirmed]**
- With Chapa specifically: transfers and refunds come out of the merchant balance, a transfer above the balance is rejected, and Chapa's own charges are not returned on refund. **[Confirmed]** Limits, holding terms and settlement timing are not published. **[Verify]** with the provider.

## 8. Public API

- REST over HTTPS, JSON, OpenAPI 3.1 generated from the Zod contracts. Path version `/v1`.
- Resources: `deals`, `milestones`, `holdings`, `payment_sessions`, `payouts`, `refunds`, `disputes`, `payment_links`, `checkout_sessions`, `events`, `webhook_endpoints`, `exports`.
- Authentication: secret API keys per organisation and mode, with scopes; stored hashed. OAuth 2 client credentials with sender-constrained tokens for larger partners later.
- Idempotency keys on every POST. Errors as RFC 9457 problem details. Cursor pagination. Rate-limit headers.
- Webhooks out: signed with timestamp and replay protection (Standard Webhooks format), retried with backoff, with a delivery log and manual resend.
- Our own web app uses the same endpoints with session authentication. There is no private shortcut API.

### 8.1 What is built

The HTTP layer is `apps/api/src/http`. It uses Fastify directly, without NestJS; the reasons are in `docs/adr/0001-http-framework.md`.

| Endpoint                                             | Who                          | What it does                                                                                   |
| ---------------------------------------------------- | ---------------------------- | ---------------------------------------------------------------------------------------------- |
| `POST /v1/deals`                                     | Customer                     | Propose a deal                                                                                 |
| `GET /v1/deals/{id}`                                 | A party to the deal          | The deal as that party sees it                                                                 |
| `POST /v1/deals/{id}/key-points/{point}/confirm`     | A party                      | Confirm one key point                                                                          |
| `POST /v1/deals/{id}/accept`                         | A party                      | Accept the terms                                                                               |
| `POST /v1/deals/{id}/terms`                          | A party                      | Ask for different terms                                                                        |
| `POST /v1/deals/{id}/cancel`                         | A party                      | Cancel a deal not yet paid                                                                     |
| `POST /v1/deals/{id}/cancel-requests`                | A party                      | Ask to cancel a paid deal                                                                      |
| `POST /v1/deals/{id}/cancel-requests/{rid}/answer`   | The other party              | Agree (the buyer is refunded) or decline                                                       |
| `POST /v1/deals/{id}/cancel-requests/{rid}/withdraw` | The party who asked          | Take the request back                                                                          |
| `POST /v1/deals/{id}/disputes`                       | A party                      | Open a dispute about one agreed point or term; the money freezes                               |
| `POST /v1/deals/{id}/disputes/appeal`                | A party                      | Appeal a case handler's decision before the appeal time ends                                   |
| `POST /v1/deals/{id}/dispute-offers`                 | A party in the dispute       | Offer to release or refund everything; replaces any open offer                                 |
| `POST /v1/deals/{id}/dispute-offers/{oid}/answer`    | The other party              | Accept (carried out at once) or decline                                                        |
| `POST /v1/deals/{id}/dispute-offers/{oid}/withdraw`  | The party who made it        | Take the offer back                                                                            |
| `POST /v1/deals/{id}/payments`                       | The buyer                    | Start or continue paying                                                                       |
| `POST /v1/deals/{id}/deliver`                        | The seller                   | Mark delivered                                                                                 |
| `POST /v1/deals/{id}/accept-delivery`                | The buyer                    | Accept the delivery; the money is released                                                     |
| `POST /v1/deals/{id}/handover-code`                  | The buyer                    | Get the handover code (in-person deals); a new one replaces the last                           |
| `POST /v1/deals/{id}/handover`                       | The seller                   | Enter the code; a correct one accepts the deal                                                 |
| `POST /v1/webhooks/providers/{code}`                 | A payment provider           | Callback; the signature is checked on the raw body                                             |
| `POST /v1/auth/codes`                                | Anyone                       | Send a sign-in code by SMS to a phone number; the same answer whether or not it has an account |
| `POST /v1/auth/codes/{id}/verify`                    | Anyone                       | Check the code; gives a one-time proof of the number                                           |
| `POST /v1/auth/pin`                                  | Anyone with the proof        | Make the account and set the PIN, or enter it; trusts the device and starts a session          |
| `POST /v1/auth/device`                               | Anyone with a trusted device | The PIN alone starts a session                                                                 |
| `POST /v1/auth/passkey/options`                      | Anyone                       | A challenge to sign in with a passkey                                                          |
| `POST /v1/auth/passkey`                              | Anyone                       | Sign in with a passkey's signature; trusts the device                                          |
| `POST /v1/auth/passkeys/options`                     | Signed in, PIN just given    | What the browser needs to make a passkey                                                       |
| `POST /v1/auth/passkeys`                             | Signed in                    | Add the passkey the browser made                                                               |
| `GET /v1/auth/passkeys`                              | Signed in                    | The person's passkeys                                                                          |
| `POST /v1/auth/passkeys/{id}/remove`                 | Signed in, PIN just given    | Remove one of them                                                                             |
| `POST /v1/auth/step-up`                              | Signed in                    | Give the PIN again before a money action                                                       |
| `POST /v1/auth/sign-out`                             | Signed in                    | End this session                                                                               |
| `GET /v1/auth/sessions`                              | Signed in                    | Where the person is signed in                                                                  |
| `POST /v1/auth/sessions/{id}/end`                    | Signed in                    | End one of their sessions                                                                      |
| `GET /v1/staff/deals/{id}/agreement`                 | Staff with the role          | The full record of how a deal was agreed                                                       |
| `GET /v1/staff/work`                                 | Staff                        | The work queue: messages for people this role handles, oldest first                            |
| `GET /v1/staff/disputes/{id}`                        | Staff with the role          | The dispute case, the agreed terms first                                                       |
| `GET /v1/staff/deals/{id}`                           | Staff with the role          | Everything about one deal's money; ledger lines for ledger roles                               |
| `POST /v1/staff/work/{id}/handled`                   | Staff                        | Mark an item handled, with a note; moves no money                                              |
| `POST /v1/staff/disputes/{id}/decide`                | Staff with the role          | Decide a dispute in review: release or refund, what decides it, and why                        |
| `POST /v1/staff/disputes/{id}/final`                 | Staff with the role          | Decide an appeal (another case handler); carried out at once                                   |
| `POST /v1/staff/payouts/{id}/approve`                | Staff with the role          | Approve a payout that is waiting for a person                                                  |
| `GET /v1/staff/switches/payouts-paused`              | Staff with the role          | Whether payouts are paused, and who changed it last and when                                   |
| `PUT /v1/staff/switches/payouts-paused`              | Staff with the role          | Pause or resume all payouts                                                                    |
| `GET /v1/staff/switches/funding-paused`              | Staff with the role          | Whether new payments are paused, and who changed it last and when                              |
| `PUT /v1/staff/switches/funding-paused`              | Staff with the role          | Pause or resume the opening of new payments; payments already open carry on                    |
| `POST /v1/staff/orgs/{id}/keys/revoke-all`           | Staff with the role          | Revoke every API key of one organisation and the webhooks they added, with a reason            |
| `POST /v1/staff/accounts/{id}/sessions/end-all`      | Staff with the role          | End every session of one person and forget their trusted devices, with a reason                |
| `POST /v1/staff/payouts/{id}/requeue`                | Staff with the role          | Send a payout again after fixing what stopped it                                               |
| `POST /v1/staff/refunds/{id}/requeue`                | Staff with the role          | Send a refund again after fixing what stopped it                                               |
| `POST /v1/staff/payouts/{id}/lift-hold`              | Staff with the role          | Lift a hold once the provider no longer says an earlier attempt was made                       |
| `POST /v1/staff/refunds/{id}/lift-hold`              | Staff with the role          | The same for a refund                                                                          |
| `POST /v1/staff/payouts/{id}/resolve-hold`           | Staff with the role          | Resolve a hold as made: the earlier attempt paid the seller, once                              |
| `POST /v1/staff/refunds/{id}/resolve-hold`           | Staff with the role          | The same for a refund                                                                          |
| `GET /healthz`, `GET /readyz`, `GET /openapi.json`   | Anyone                       | Health, readiness, and the API description                                                     |

Every staff action that changes something takes an `Idempotency-Key`, as customer actions do, so a repeated request is carried out once.

How it behaves:

- Every write needs an `Idempotency-Key` header, except starting a payment, which is safe to repeat by itself. A repeat is answered with the stored response and the header `Idempotent-Replayed: true`.
- A body with an unknown field, a wrong type or invalid JSON is refused before anything is done, with a list of what is wrong.
- Every refusal is an RFC 9457 problem with a stable `code`. An unexpected failure tells the caller nothing and reports the error to the operator.
- Someone who is not a party to a deal is told it does not exist.
- Staff permissions are checked in the API from the role table in `04-security-and-standards.md`.
- The HTTP layer does not know how people sign in. It asks an authenticator who is calling: a session made by an SMS code, PIN or passkey (ADR 0005), an organisation's API key, or, in the local sandbox only (`INSECURE_LOCAL_SANDBOX`, on this computer alone), a test header. The server refuses the test header in live mode.

**Running it.** `apps/api/src/runtime` starts the HTTP server and the background worker in one process (`pnpm sandbox`). Settings come from environment variables and are checked at start-up; a wrong value stops the process with a message. The worker does a round of every kind of background work, rests, and repeats; a failure in one kind is reported and does not stop the others. On a stop signal it finishes the round in progress and closes cleanly. Logs are one JSON line per event and carry the kind of error and where it happened, never its message.

**Test mode (the sandbox).** The real API, worker, database and ledger run with a simulated payment provider inside the process, the placeholder rule set, and a directory in which any well-formed name is a verified person. Three extra endpoints under `/v1/test` play the buyer's part at the provider. The service cannot be configured for live mode at all yet, and the server refuses test sign-in or test endpoints in live mode.

Not built yet: real sign-in, API keys, rate limits, pagination and list endpoints, outgoing webhooks, a compiled production build, and running the worker as a separate process.

## 9. Handling 30,000 people at once

**Load estimate.** 30,000 active people, each causing about one request every 20 seconds, is about 1,500 requests per second at peak, of which roughly 150 are writes. Money events (fundings, releases, payouts) are in the low tens per second. A single PostgreSQL primary on a well-sized server handles several thousand simple transactions per second, so writes still fit on one primary with headroom, provided reads are moved off it. This estimate is an assumption until the R6 load test proves it.

**First load run (R1, 29 Nov 2026).** `apps/api/scripts/load-run.ts` drives whole deals (propose, six confirmations, accept, pay, deliver, release, payout) through the sandbox: the real API, worker and PostgreSQL 18.7 with the simulated provider, all on one laptop (Intel Core i7-13620H, 16 GB, Windows, Docker), API and worker in one process with 10 database connections. Each simulated person also re-reads the deal every 250 ms while waiting, which is far more than a real person.

| Run                             | Deals finished | Failed requests | Books balance | Starting a deal, typical / slowest 5% | Payment until money held, typical / slowest 5% | Requests per second |
| ------------------------------- | -------------- | --------------- | ------------- | ------------------------------------- | ---------------------------------------------- | ------------------- |
| 100 people, 3 deals each        | 300 of 300     | 0               | Yes           | 0.10 s / 1.6 s                        | 3.6 s / 4.6 s                                  | 369                 |
| 300 people at once, 1 deal each | 300 of 300     | 0               | Yes           | 3.4 s / 5.9 s                         | 17.8 s / 38.9 s                                | 491                 |

What it showed:

- Correctness held under load in every run: every deal finished, nothing failed, and the ledger checks passed afterwards.
- The first run found a bottleneck: the lock that keeps the platform-wide daily cap exact was held for each whole proposal, and almost every database connection sat waiting on it. It is now taken only for one count at the very end. At 300 at once, starting a deal went from 6.3 s to 3.4 s typical and from 13.2 s to 5.9 s for the slowest 5%. Tests with ten people racing for room for three, with changes of terms racing for the last room, and with acceptances reaching the final check just after midnight confirm the cap stays exact (`races.test.ts`, `limits.test.ts`). Since the security audit (S2) that final check runs when a deal is agreed, not when it is proposed: only agreed deals count.
- The worker now handles the items of a pass eight at a time instead of one by one. From release to the seller being paid went from 20.7 s to 7.3 s typical at 300 at once.
- At 100 at once, payment until money held meets the target of under 5 seconds. A burst of 300 payments in the same second does not yet: about 18 s typical. Here one process ran the API, the worker and the load generator's constant re-reading on 10 shared connections; in production the worker runs on its own machines with its own connections. This is to be measured properly in the R6 load test, on production-like servers, before any tuning.
- This is not the 30,000-user proof. It is a first look at one machine.

**What 30,000 changes compared with a smaller start:** three app servers instead of two; a read replica from day one, not later; 30,000 open live-status connections (about 10,000 per app server), which needs raised connection limits on the servers and the load balancer; and the load test must run at 30,000 simulated users before launch.

**Where the real limits are:** the payment provider's API, the SMS gateway and Telegram (about 30 messages per second to different users without paid broadcast **[Confirmed]**).

| Concern                 | Design                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API capacity            | Stateless replicas behind the load balancer; add replicas to scale                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Database connections    | PgBouncer in transaction mode; small fixed pool per process. No session settings as startup parameters (PgBouncer refuses them): per transaction with `SET LOCAL`, a 15 s `statement_timeout` among them; statements outside a transaction are bounded by the API login's own `statement_timeout` (30 s, `ALTER ROLE`; start-up reports a login without one), except the hourly books check, which sets 10 minutes on its own connection and resets it (audit S6, #199). The database itself has `idle_in_transaction_session_timeout` 30 s (`ALTER DATABASE ... SET`), so a session left open by hand cannot hold the audit log's sealing back (docs/03, section 9). The audit log's check connects with its own login, a member of `escrow_audit` (`AUDIT_DATABASE_URL`), which needs CONNECT on the database (granted to that login, not the role, where environments share a server). Migrations run as their own job (`pnpm migrate`) with the owner's login given to it alone; the serving process never holds it (it migrates at start-up only in the sandbox and tests, and live mode will refuse that). The service refuses to start if its login is a superuser, may make roles, bypasses row-level security, owns a table, or is in the other login's role. The migration login needs CREATEROLE: migrations 0001 and 0049 make the `escrow_app` and `escrow_audit` roles, and PostgreSQL asks for that right even when the role already exists |
| Lock contention         | Per-deal row locks, plus one lock held only for a single count at the end of each acceptance (and each payment-link purchase), which keeps the platform-wide daily cap exact (measured in the first load run; again in R6); ledger is insert-only; shared-account balances are rolled up in the background, not on the write path                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Bursts of callbacks     | Inbox: store, reply, process from queue                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Slow outside services   | Every outside call is queued, rate-limited, retried, and has a timeout and circuit breaker. Built (R6, #175): the payment provider is behind a circuit breaker (`packages/payments/src/guarded.ts`): after five calls in a row with no answer it answers "unavailable" at once for 30 s, then lets one trial call through; Telegram and webhooks wait and retry per message instead                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Double taps and retries | Idempotency keys; unique constraints on provider references                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Live deal status        | Server-sent events, about 10,000 connections per app server; falls back to polling every 15 s. Built (ADR 0010): fed by PostgreSQL LISTEN/NOTIFY from triggers on the deal's records, one listening connection per process (`LIVE_DATABASE_URL`), not Valkey; the stream says only that the deal changed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Heavy reads             | Read replica from day one for dashboards, exports, lists and back-office; the primary serves writes and read-your-own-write requests only. Built (ADR 0011, `READ_REPLICA_URL`): dashboards, deal lists and statements, used only while less than 2 seconds behind; exports are recorded, and the back office records what staff see, so both stay on the primary for now                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Abuse                   | Token-bucket limits per IP, user, organisation and API key                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Static assets           | Long-lived caching, compressed, served from the web servers or a local CDN                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

**Performance targets**

| Measure                                        | Target                                                |
| ---------------------------------------------- | ----------------------------------------------------- |
| Read requests, 95th percentile, in-country     | under 300 ms                                          |
| Write requests, 95th percentile                | under 500 ms                                          |
| Provider callback to "funded", 99th percentile | under 5 s                                             |
| Lost or duplicated money events                | zero                                                  |
| Availability                                   | 99.9%                                                 |
| Ledger data loss on a single failure           | none                                                  |
| Recovery time after losing the primary site    | under 1 hour                                          |
| First page load on a slow 3G phone             | under 3 s; initial JavaScript under 150 KB compressed |

**Proof, not assumption:** the JavaScript budget on every change (`pnpm check:bundle` builds the web app and fails when the scripts any page needs before it works pass 150 KB compressed); nightly k6 load runs against the simulator (built, R6: `infra/load/k6/escrow.js` models people as estimated above, one request every 20 seconds and one in ten a write, with the targets above as its thresholds; `.github/workflows/load.yml` runs it every night at 300 people on one runner, then `load-check` waits for every released deal to be paid out and checks the books; `USERS=30000` is the R6 run, which needs production-like servers); race tests for double release, release versus dispute at the same instant, duplicate callbacks and concurrent funding; fault injection on payout steps.

**Growth path beyond 30,000:** more API and worker replicas → more read replicas → separate worker pool per provider → reporting moved to its own database → only then consider splitting modules into services.

## 10. Deployment

```mermaid
flowchart TB
  subgraph DC[Data centre in Addis Ababa]
    subgraph APP1[VM app-1]
      a1[API, Web, Worker]
      e1[etcd]
    end
    subgraph APP2[VM app-2]
      a2[API, Web, Worker]
      e2[etcd]
    end
    subgraph APP3[VM app-3]
      a3[API, Web, Worker]
      e3[etcd]
    end
    subgraph DB1[VM db-1]
      p1[(PostgreSQL primary<br/>Patroni, PgBouncer)]
    end
    subgraph DB2[VM db-2]
      p2[(PostgreSQL standby<br/>Patroni)]
    end
    subgraph SVC[VM svc-1]
      p3[(Read replica)]
      v[Valkey, object storage, OpenBao, monitoring]
    end
  end
  BK[(Encrypted backups<br/>second location in Ethiopia)]
  p1 -. WAL archive .-> BK
```

- Six virtual machines to start: three app servers, a database primary, a database standby, and one server for the read replica and supporting services. Everything runs in Docker: the images are `infra/docker/api.Dockerfile` (API and worker) and `infra/docker/web.Dockerfile` (web app or back office). Each image is built from a pinned Node base and the lockfile's exact versions, and runs as a user that cannot change its own code. Settings come only from the environment. CI builds all three and starts them against a fresh database on every change (`infra/docker/smoke.sh`); nothing is pushed to a registry yet. Infrastructure is described in OpenTofu so the setup can be rebuilt.
- **Database failover:** Patroni with a three-member etcd quorum on the app servers. Synchronous replication is on, so a confirmed write exists on two machines. If the standby fails, the primary continues alone and raises an alarm.
- **Backups:** continuous WAL archiving and nightly base backups with pgBackRest to a second location; restore is tested every month.
- **Deploys:** rolling, one app VM at a time, with health checks; migrations are backward compatible so old and new code can run together.
- **Environments:** local (Docker on Windows), staging (same layout, simulator and provider test keys), production.
- **Hosting providers:** carrier-neutral data centres exist in Addis Ababa (Wingu Africa, Raxio, RedFox). **[Confirmed]** Whether production must be in Ethiopia from day one is **[Counsel]**; the design assumes yes.
- **Single-site risk:** one data centre is one point of failure. The second-location backup covers data loss; a standby site is an R6 decision, with the options and a recommendation in `docs/standby-site.md`.

## 11. Observability

- OpenTelemetry traces, metrics and logs from every process, into one Grafana, Prometheus and Loki node.
- A trace follows a deal from the API call through the worker to the provider and back.
- Money dashboards: ledger invariant status, coverage ratio (provider balance over customer liabilities), unreconciled items by age, payouts in transit by age, queue depths.
- Alerts page you for: invariant failure, coverage below 100%, reconciliation break older than one day, payout stuck, standby down, queue backlog, error-rate spike.
- Logs never contain personal data or secrets; a redaction test in CI checks this.

**What is built (R6, #173).** Each process serves its measurements in Prometheus's format on a port of its own (`METRICS_PORT`, listening on `METRICS_HOST`, this machine only unless set), which the load balancer never forwards. Written by hand, with no new dependency:

- Requests: counted by method, route pattern and status, and timed into buckets that include the 300 ms and 500 ms targets. A route is its pattern (`/v1/deals/:id`), never the address called, and anything that matches no route is one series: no id reaches the measurements and no caller can add series.
- The worker: when it last finished a round, failures by step, whether the books' last check was clean and when it ran.
- Read from the database, on a connection of its own (never the pool that moves money), in one short read-only transaction, each statement within 2 s and a scrape waiting at most 3 s; read at most once at a time and once every 5 s, through partial indexes on what is still open (migration 0068): messages waiting by topic (for the worker, the bot and the back office's work queue), how long the oldest due one has waited for a worker, callbacks of the process's own provider waiting, messages set aside and when the newest was, payouts and refunds by unfinished state with the longest time one has spent in it, webhook deliveries waiting and the oldest's age, and whether payouts are paused. Every process reports the same figures, so alert rules on them take the largest over the processes. If the database cannot be read in time, the last figures are served again with `escrow_observe_ok` at 0 (review of #173, fixed in #179).
- The process: memory held, and how late it runs what is due.

Alert rules are in `infra/monitoring/alerts.yml`, an example scrape setting in `infra/monitoring/prometheus.yml`, and what to do for each alert in `docs/runbooks.md`; a test checks that every alert reads a measurement the service writes and has its runbook section. Coverage below 100% is part of the books' check, so it alerts through `BooksCheckFailed`. Traces are built (ADR 0012): each API request, each provider call and each message the worker handles is a span, the outbox and inbox carry the trace they were stored in, and spans go in OTLP over HTTP to `OTEL_EXPORTER_OTLP_ENDPOINT`, written by hand like the measurements. Not yet: reconciliation breaks (reconciliation is not built), the standby's health (the database's own exporter, once there are servers), and customer notices, which wait for an SMS sender. The logs stay as they were: one JSON line per event, an error by its kind and code only.

## 12. Failure modes

| Failure                   | What users see                     | What the system does                                                    |
| ------------------------- | ---------------------------------- | ----------------------------------------------------------------------- |
| Payment provider down     | Funding and payouts show "delayed" | Deals continue; payouts queue; funding sessions retry; alert            |
| Callback lost             | Nothing                            | Poll finds the payment; reconciliation is the backstop                  |
| Callback forged           | Nothing                            | Signature fails; verify call fails; logged and alerted                  |
| Worker crashes mid-payout | Nothing                            | Workflow resumes; the idempotent reference prevents a second transfer   |
| Database primary lost     | Seconds of errors                  | Standby promoted; no confirmed write lost                               |
| Telegram blocked          | Telegram users move to web         | Web and SMS carry every step                                            |
| SMS gateway down          | Codes delayed                      | Second gateway if contracted; passkey sign-in unaffected                |
| Bug in a money path       | Possibly a paused payout           | Invariant or reconciliation alarm; payout pause switch; caps limit loss |

## 13. Repository layout

```
apps/
  api/            Fastify app; starts as API or as Worker
  web/            React Router app: web, installable app, Telegram Mini App, hosted checkout
  backoffice/     React app for operators
  bot/            grammY bot (webhook handler mounted in api)
packages/
  domain/         State machines, money type, rules evaluation (pure)
  ledger/         Double-entry ledger
  contracts/      Zod schemas, OpenAPI, event types
  payments/       PaymentProvider interface, simulator, adapters
  ui/             Design tokens and components
  i18n/           Message catalogues
  sdk-js/         Public SDK
  config/         Shared tooling config
infra/            Docker, OpenTofu, monitoring
docs/             This design pack, decision records, runbooks
```

## 14. Decisions to record as ADRs in R1

1. Modular monolith and module boundary rules
   - Recorded so far: `docs/adr/0001-http-framework.md` (Fastify without NestJS)
2. PostgreSQL-backed durable workflows: recorded in `docs/adr/0002-background-jobs.md` (our own outbox; pg-boss as fallback; DBOS not chosen)
3. Front-end framework: recorded in `docs/adr/0003-front-end-framework.md` (React Router 8.5.2 in framework mode; TanStack Start not chosen)
4. Object storage (SeaweedFS versus Garage); MinIO is ruled out because its community edition was archived in Feb 2026 **[Confirmed]**
5. Sign-in library (Better Auth versus Ory Kratos)
6. Row-level security model and test/live separation
7. Ledger account chart
8. Hosting provider and failover policy
