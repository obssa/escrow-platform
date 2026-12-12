# 03 · Deals and money

Status: draft for review · Last checked: 29 Nov 2026

This is the part of the system that must never be wrong. All amounts in examples are illustrations, not real fees or limits.

---

## 1. Money rules

- Every amount is a whole number of **santim** stored as `bigint`, with the currency code `ETB`. No decimals, no floating point, anywhere.
- One `Money` type in `packages/domain` is the only way to add, subtract, split or compare amounts.
- **Splitting** (fees, commission, milestones) uses largest-remainder allocation: parts always add up exactly to the whole, and leftover santim go to a named party by rule.
- **Rounding** of fee and VAT follows Ethiopian invoice rules. **[Counsel]** Until confirmed, round half up to the santim.
- Every calculation is a pure function with property tests proving that parts sum to the total and nothing is negative.

## 2. The ledger

A double-entry ledger, append-only. A **journal entry** records one business event and has two or more **postings** whose debits equal credits.

### 2.1 Accounts

| Account                         | Type      | Meaning                                                                                                                                                                                        |
| ------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provider_balance:<provider>`   | Asset     | Money sitting at the payment provider                                                                                                                                                          |
| `provider_pending:<provider>`   | Asset     | Confirmed by the provider but not yet available, if the provider separates these                                                                                                               |
| `operating_buffer:<provider>`   | Equity    | Our own money kept at the provider to cover its charges                                                                                                                                        |
| `deal_held:<holding_id>`        | Liability | Held for a deal; belongs to neither party yet                                                                                                                                                  |
| `seller_payable:<holding_id>`   | Liability | Released to the seller, not yet sent                                                                                                                                                           |
| `payout_in_transit:<payout_id>` | Liability | Transfer submitted, not yet confirmed                                                                                                                                                          |
| `refund_in_transit:<refund_id>` | Liability | Refund submitted, not yet confirmed                                                                                                                                                            |
| `unallocated_receipts`          | Liability | Money received that matches no payment at all                                                                                                                                                  |
| `owed_back:<payment_id>`        | Liability | A payment collected but not used for its deal, owed back to whoever paid it. Its running balance may never go below zero, so the ledger refuses to give back more than that payment brought in |
| `vat_payable`                   | Liability | VAT collected on our fee                                                                                                                                                                       |
| `fee_revenue`                   | Revenue   | Our escrow fee                                                                                                                                                                                 |
| `provider_charges`              | Expense   | What the provider charges us                                                                                                                                                                   |

### 2.2 Example entries (deal of 10,000.00; our fee 300.00 paid by the seller; VAT 45.00; provider charge 150.00)

| Event                                                                   | Debit                                                   | Credit                                                                 |
| ----------------------------------------------------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------- |
| Funding confirmed                                                       | `provider_balance` 9,850.00 · `provider_charges` 150.00 | `deal_held` 10,000.00                                                  |
| Release decided                                                         | `deal_held` 10,000.00                                   | `seller_payable` 9,655.00 · `fee_revenue` 300.00 · `vat_payable` 45.00 |
| Payout submitted                                                        | `seller_payable` 9,655.00                               | `payout_in_transit` 9,655.00                                           |
| Payout confirmed                                                        | `payout_in_transit` 9,655.00                            | `provider_balance` 9,655.00                                            |
| Payout failed                                                           | `payout_in_transit` 9,655.00                            | `seller_payable` 9,655.00                                              |
| Refund decided and submitted (instead of release)                       | `deal_held` 10,000.00                                   | `refund_in_transit` 10,000.00                                          |
| Refund confirmed                                                        | `refund_in_transit` 10,000.00                           | `provider_balance` 10,000.00                                           |
| Payment collected but not usable (wrong amount, deal no longer waiting) | `provider_balance` 9,850.00 · `provider_charges` 150.00 | `owed_back` 10,000.00                                                  |
| Return submitted                                                        | `owed_back` 10,000.00                                   | `refund_in_transit` 10,000.00                                          |
| Return confirmed                                                        | `refund_in_transit` 10,000.00                           | `provider_balance` 10,000.00                                           |
| Money arrives that matches no payment                                   | `provider_balance`                                      | `unallocated_receipts`                                                 |

**Why the operating buffer exists.** In the example the provider keeps 150.00, so only 9,850.00 arrives while we owe 10,000.00. On a release our fee covers the gap. On a refund it does not, and Chapa does not return its charge on refunds **[Confirmed]**. So we keep our own money at the provider as a buffer, and the rule set decides who finally bears provider charges on a refund (for example a disclosed non-refundable processing charge). Whether such a charge is allowed is **[Counsel]**.

### 2.3 Checks that must always hold

| #   | Check                                                                           | When                                     |
| --- | ------------------------------------------------------------------------------- | ---------------------------------------- |
| 1   | Every journal entry balances                                                    | Database constraint, on every insert     |
| 2   | All accounts together sum to zero (trial balance)                               | After every test; hourly in production   |
| 3   | No `deal_held`, `seller_payable` or in-transit account is ever negative         | Database constraint                      |
| 4   | For each holding: held = funded − released − refunded                           | Property test; nightly                   |
| 5   | **Coverage:** the provider's reported balance ≥ all customer liabilities        | Daily, against the provider's own report |
| 6   | Ledger `provider_balance` equals the provider's report after timing differences | Daily reconciliation                     |

If check 2, 3, 5 or 6 fails, payouts pause automatically and you are alerted. Built (#110): the worker runs checks 1 to 5, the tamper and chart checks, and coverage against the provider's own balance, at start-up and every hour (`deals/books.ts`); anything wrong switches the pause on (recorded as `system:books`) and is logged in full; only a person switches payouts on again, and while the books stay wrong each hour pauses them again. A provider that does not answer is said, not paused for. Coverage counts the payouts and refunds the provider has already taken in hand (in transit in our books) towards what is owed, so money on its way is not a shortfall; findings a person has looked at and allowed payouts despite are said each hour but do not pause again, while new or changed ones do (#113). Before live: the books' sums and the pause switch cover both modes together, so test and live must never share a database. Check 6 needs reconciliation, not built yet. The operating buffer at the provider (our own money, which covers its charges) is part of what makes coverage hold.

### 2.4 Performance

Balances of per-deal accounts are kept in a row updated in the same transaction, under the deal's lock. Balances of shared accounts (`provider_balance`, `fee_revenue` and others) are **not** updated on the write path; a background job rolls them up from the journal. This removes the one row every payment would otherwise queue behind.

### 2.5 Reconciliation

Every day a workflow pulls the provider's report and matches each line to a ledger entry by provider reference. Results: matched, missing in ledger, missing at provider, amount differs. Unmatched lines go to the back-office queue with their age. Nothing is auto-corrected; a person posts the correcting entry with a reason.

### 2.6 How the database enforces this

The rules above do not depend on the application behaving well. They are built into PostgreSQL (`packages/ledger/migrations`), and tests run against a real PostgreSQL to prove each one.

| Guarantee                                       | How it is enforced                                                                                                                                                |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Only one way to write                           | The application's database role can read the ledger but cannot insert, update or delete. It can only call one function, `ledger.post`                             |
| Every entry balances                            | The function checks it when the entry is written. A second check runs at commit for every row, however it was written                                             |
| Held, payable and in-transit never below 0      | Each posting updates a running balance in the same transaction. A constraint on that balance refuses anything below zero, and the whole entry is undone           |
| Nothing is changed or deleted, or it is noticed | Triggers refuse update, delete and truncate on entries and postings, for every role including the owner                                                           |
| The same event is written once                  | Each entry carries a key made from the event's own id. The same key with the same content returns the first entry. The same key with different content is refused |
| An entry is all or nothing                      | It is one statement, run in the same transaction as the state change it belongs to                                                                                |

What the tests prove, among other things: twenty copies of one event arriving together are written once; ten releases of the same money arriving together result in exactly one release; and random sequences of fundings, releases, payouts, refunds, failures and repeats leave the database equal to a simple model, with checks 1 to 4 passing after every single step.

Limits to know:

- The role that owns these tables, and any superuser, can switch the triggers off. So the ledger also makes tampering visible afterwards: each entry is fingerprinted from what is stored (its event, reference and every line), lines can be added only by the transaction that created the entry, and the standing checks recompute every fingerprint and compare the chart of accounts with the code. A test switches a guard off, edits an entry so it still balances, and confirms the checks report it. In production the owner role is a separate login used only for migrations. Found by the first independent review; see `docs/money-review.md`.
- Checks 1 to 4 read the whole journal. That is fine for tests and scheduled jobs at launch size; the background roll-up in 2.4 replaces the full read later.
- Checks 5 and 6 need the provider's own report. The functions exist; the daily job that feeds them comes with the payment provider work.
- Splitting held money between both sides after a dispute is not written yet. It comes with disputes.

## 3. State machines

There are five. The tables in `packages/domain/src/machines.ts` are the source of truth; the diagrams below are drawn from them. Each is a table of allowed transitions, with the actor allowed to trigger it and the conditions that must hold. A transition not in the table is rejected.

### 3.1 Deal

```mermaid
stateDiagram-v2
  [*] --> DRAFT
  DRAFT --> PROPOSED: creator sends
  PROPOSED --> AGREED: other party accepts
  PROPOSED --> PROPOSED: change requested, new version
  AGREED --> PROPOSED: terms changed before payment
  PROPOSED --> EXPIRED: not accepted in time
  AGREED --> ACTIVE: required holding funded
  AGREED --> EXPIRED: not funded in time
  ACTIVE --> DELIVERED: seller marks delivered (not an in-person deal)
  ACTIVE --> ACCEPTED: handover code used and the rule set releases at once
  DELIVERED --> INSPECTING: inspection period starts
  INSPECTING --> ACCEPTED: buyer accepts or timer ends with no dispute
  INSPECTING --> RETURNING: buyer rejects, return agreed
  RETURNING --> CANCELLED: seller confirms return received
  ACCEPTED --> COMPLETED: all holdings released
  DRAFT --> CANCELLED: creator cancels (DRAFT lasts only while a deal is created)
  PROPOSED --> CANCELLED: either party cancels
  AGREED --> CANCELLED: either party cancels before funding
  ACTIVE --> CANCELLED: both agree, or seller misses deadline
  ACTIVE --> DISPUTED: either party
  DELIVERED --> DISPUTED: either party
  INSPECTING --> DISPUTED: buyer; either side after the checking time where it does not release by itself
  RETURNING --> DISPUTED: either party
  DISPUTED --> ACCEPTED: decision for seller
  DISPUTED --> CANCELLED: decision for buyer
  DISPUTED --> COMPLETED: split decision carried out
  COMPLETED --> [*]
  CANCELLED --> [*]
  EXPIRED --> [*]
```

The terms of a deal are versioned. Any change after the first acceptance returns the deal to `PROPOSED` and both parties must accept again. The accepted terms are stored as a canonical document with its SHA-256 hash, time, and device details, as evidence of the agreement.

For milestone deals each milestone has its own cycle: `PENDING → IN_PROGRESS → SUBMITTED → INSPECTING → ACCEPTED`, with `REJECTED` returning to `IN_PROGRESS`. The deal completes when every milestone is accepted or cancelled.

#### Agreement steps inside `PROPOSED`

The full specification is in `08-agreement-and-terms.md`. In short:

- A proposal carries one terms version. The creator's acceptance of that version is recorded when it is sent.
- The other party must confirm each key point (price, item, deadline, release, problem, safety). Each confirmation is its own record with a time.
- Accepting is rejected unless every key point for that version has a confirmation record, and it needs passkey or PIN.
- A change request creates the next version and voids the previous one. Both parties must accept the same version, identified by its fingerprint.
- The deal moves to `AGREED` only when both acceptances reference the current version. A payment session cannot be created before that.

### 3.2 Holding (the money inside a deal)

```mermaid
stateDiagram-v2
  [*] --> UNFUNDED
  UNFUNDED --> PART_FUNDED: payment below the required amount
  PART_FUNDED --> FUNDED: remaining amount paid
  UNFUNDED --> FUNDED: full amount paid
  UNFUNDED --> CLOSED: deal ended before any payment
  PART_FUNDED --> REFUND_PENDING: funding window ends
  FUNDED --> FROZEN: dispute opened or compliance hold
  FROZEN --> FUNDED: hold lifted
  FUNDED --> RELEASE_PENDING: release decided
  FROZEN --> RELEASE_PENDING: decision for seller
  FUNDED --> REFUND_PENDING: refund decided
  FROZEN --> REFUND_PENDING: decision for buyer
  FROZEN --> SPLIT_PENDING: split decision
  RELEASE_PENDING --> RELEASED: payout confirmed
  REFUND_PENDING --> REFUNDED: refund confirmed
  SPLIT_PENDING --> SETTLED: payout and refund confirmed
  RELEASED --> [*]
  REFUNDED --> [*]
  SETTLED --> [*]
  CLOSED --> [*]
```

### 3.3 Payment attempt

`CREATED → PENDING → SUCCEEDED | FAILED | EXPIRED`. A succeeded attempt is then classified:

| Case                                         | Handling                                                                                                                             |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Exact amount                                 | Allocated to the holding                                                                                                             |
| Underpaid                                    | Planned: holding becomes `PART_FUNDED` and the buyer is asked for the rest. Built so far: everything paid is sent back (section 4.3) |
| Overpaid                                     | Planned: required amount allocated, the excess refunded. Built so far: everything paid is sent back (section 4.3)                    |
| Paid after the deal expired or was cancelled | Recorded as owed back for that payment (`owed_back`), then sent back automatically (section 4.3)                                     |
| Paid twice                                   | Second payment refunded automatically                                                                                                |
| Payer name does not match the buyer          | Allocated but the holding is frozen for review, if the provider reports the payer name                                               |

### 3.4 Payout and refund

`QUEUED → SUBMITTED → CONFIRMED`. Over the review threshold: `QUEUED → AWAITING_APPROVAL → APPROVED → SUBMITTED`, or `→ NEEDS_ATTENTION` if rejected. A failed transfer goes `SUBMITTED → FAILED → NEEDS_ATTENTION`. A payout that cannot be sent as it is (for example the seller has no account to be paid into) is parked: `QUEUED → NEEDS_ATTENTION`. The machine also allows `FAILED → SUBMITTED` for automatic retries; none are made yet, because a refused transfer usually needs a person.

**Requeueing (built).** A person with the payout permission (administrator or finance) sends a payout or refund that waits for them again, once the cause is fixed: `NEEDS_ATTENTION → QUEUED`, with a reason from a fixed list (`DESTINATION_FIXED`, `BALANCE_TOPPED_UP`, `PROVIDER_ISSUE_RESOLVED`, `APPROVAL_RECONSIDERED`) and an idempotency key. The code is `requeuePayout` in `apps/api/src/deals/release-flow.ts` and `requeueRefund` in `refund-flow.ts`.

- After a failed attempt, the old reference is checked with the provider first. The requeue is refused while the provider reports it as made or still in hand (`PROVIDER_STILL_HAS_IT`: a person reconciles it with the provider), cannot be asked, or answers oddly. Only a reported failure, or a provider that has never heard of it, lets it go; or a reference the provider refused outright (below), which it never held: then the provider is not asked (security audit M3, #205).
- The new attempt goes out under a new reference, because a provider may keep answering a failed reference with that failure. The payout or refund keeps its id and its ledger history; each attempt has its own ledger entries.
- It is refused while a request under the old reference went out less than 2 minutes ago without an answer (`REQUEST_MAY_STILL_ARRIVE`): the provider may still make it, so "never heard of it" proves nothing yet. That the provider never makes a request received later than that is an assumption to check with it **[Verify]**.
- A payout that needed a person's approval before needs it again: requeueing never skips an approval, the approvers are told, and the person who requeued it cannot approve it (`SAME_PERSON`).
- A failure, a mismatch or a success is only ever booked for the attempt the provider's answer was about. A "made" answer about an attempt that has been replaced since contradicts what the provider said earlier: nothing is booked, a person is told (`PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE`), and the payout or refund is **held**. A hold is kept apart from the attention note, records which reference the provider said was made, and is never replaced by a later mark. While it stands, nothing is sent, approved or requeued; an attempt not yet sent (queued, approved, or awaiting approval) is parked. This is checked even when the new attempt has already been made, which is the case where the money may have gone out twice. A person with the reconciliation permission (administrator or finance) lifts the hold once they have reconciled it with the provider; the provider is asked again about the attempt it said was made, and the hold is lifted only if it now says that attempt was not made. If it still says it was, the money went out under it, and the person resolves the hold the other way: once the provider confirms the earlier attempt was made and the attempt sent after it was never made (and cannot still be), the payout or refund is booked as made once, under the earlier attempt, and confirmed. If both attempts were made, the money went out twice: that is for a person to recover, outside this flow.

**"Not made", ruled by two people (built, security audit M2-M3, #207).** Chapa never answers "not found" for a payout or refund, so an attempt whose request may never have reached it stays unknown: nothing books it as failed, and it is never sent again. Two people settle it. The code is `apps/api/src/deals/not-made-flow.ts`.

1. A person with the permission `transfer.rule_not_made` (administrator or finance) puts forward that the provider confirms it was not made, with the evidence: its dashboard shows none, or its support confirmed none (`POST /v1/staff/payouts/{id}/not-made`, or `/refunds/{id}/not-made`; step-up and an idempotency key). It is refused unless the attempt is sent and still unknown, no hold stands, no request under it went out in the last 2 minutes (`REQUEST_MAY_STILL_ARRIVE`), the provider never said it had it (`PROVIDER_HAD_IT`), and the last request under it went out over a day ago (`TOO_EARLY`; a dashboard may not show a recent one). One ruling is open per payout or refund (`RULING_OPEN`), and while it waits nothing more is sent under the reference, so the attempt ruled on stays the one booked.
2. A second person approves (`POST /v1/staff/not-made/{id}/approve`); the one who put it forward cannot (`SAME_PERSON`). The provider is asked once more first: if it now has the transfer (`PROVIDER_STILL_HAS_IT`) or has answered about it (`PROVIDER_ANSWERED`), nothing is booked. If the reference, attempt or number of requests changed since it was put forward, nothing is booked (`CHANGED_MEANWHILE`). Anyone allowed to rule may refuse it instead, and sending resumes; an open ruling lapses after a day (it is marked lapsed when the next one is put forward).
3. On approval the attempt is booked as failed, as for a refusal: the money is owed again in the ledger, the attempt is given up and marked ruled not made, and the payout or refund waits for a person, who requeues it under a new reference. The requeue still asks the provider about the ruled reference: if it says it has it, made or on its way, the requeue is refused; only its silence, all Chapa gives for a transfer it never received, counts as "never heard of it". A ruling is a person's judgement, and the provider may still be making it (review of #207). The poll hearing "on its way" about it records that the provider has it, so later silence no longer counts either.

Rulings are kept in `app.not_made_rulings`: decided once, what was put forward never changes, the approver differs from the one who put it forward (all enforced by the database), and only staff work sees them. Each step (put forward, approved, turned down) is also kept in the payout's or refund's own history with the person and the evidence, which is sealed into the audit log. If the provider still makes a ruled transfer later, the reference is given up and watched for three days like any other (below), and a "made" answer holds the payout or refund. For a refund under Chapa that watch sees nothing: Chapa finds a refund only by the id the lost answer held, so the evidence the two people rely on, and later the reconciliation against the provider's report (M5), are the only guards; a second refund of the same payment would also meet the provider's refundable cap.

**Every reference is remembered** (`app.transfer_attempts`). A reference given up after a requeue is watched for three days: a callback naming it, or the poll asking about it in turn (with a share of each poll of its own), finds a "made" answer whenever it comes, and holds the payout or refund. An answer that cannot be ruled out (an odd amount or charge on a transfer the provider calls made) counts as made. A reference whose failure was booked is given up and watched the same way, so a late "made" about it holds the payout too. A reported failure ends the watch. Resolving a hold as made books the earlier attempt as the one that paid: it is never watched or given up again, so a later callback about it changes nothing. Each time a reference is given up (its failure booked, then a requeue days later) the watch runs again from that moment. Payouts and refunds still sent are asked about in turn, each by its current reference, so ones that stay unconfirmed cannot fill every poll.

- The person, the reason and the time are kept with the payout's or refund's history. Nothing is changed if it moved on while the request was being handled (`CHANGED_MEANWHILE`).

Our reference for a transfer is created once and reused on every retry, so the provider treats retries as the same transfer.

### 3.5 Dispute

`OPEN → NEGOTIATING → IN_REVIEW → DECIDED → CLOSED`, with `WITHDRAWN` from `OPEN` or `NEGOTIATING`, one `APPEALED → FINAL` step where the rule set allows, and `REFERRED_EXTERNAL` for arbitration or court.

### 3.6 Rules across machines

- A deal becomes `ACTIVE` only when its required holding is `FUNDED`.
- Opening a dispute freezes every holding of the deal that is not already released.
- A release needs the deal in `ACCEPTED`, or the milestone in `ACCEPTED`, and the holding in `FUNDED`.
- A frozen holding can leave `FROZEN` only by a recorded decision.
- Nothing may move after `RELEASED`, `REFUNDED` or `SETTLED`. A later problem is a new case, never an edit.

## 4. What may move money automatically

| Trigger                                                    | Condition                                                                                   | Automatic?                               |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ---------------------------------------- |
| Funding recorded                                           | Valid callback and provider verify call both succeed                                        | Yes                                      |
| Release                                                    | Buyer taps release and confirms with passkey or PIN                                         | Yes                                      |
| Release                                                    | Correct handover code entered                                                               | Yes                                      |
| Release                                                    | Inspection timer ended, no dispute, auto-release allowed for the category                   | Yes                                      |
| Refund                                                     | Funding window ended on a part-funded holding; overpayment; duplicate; payment after expiry | Yes                                      |
| Refund                                                     | Both parties agree to cancel                                                                | Yes                                      |
| Release or refund                                          | Dispute decision                                                                            | Only after a person records the decision |
| Payout over the review threshold                           | —                                                                                           | Needs approval                           |
| Anything flagged by risk rules, name mismatch or screening | —                                                                                           | Never; goes to a person                  |

AI may summarise evidence, translate and suggest a queue priority. It never changes a state.

### 4.1 How a payment is recorded (built)

The code is `apps/api/src/deals/funding-flow.ts`.

1. The buyer asks to pay. A payment row is created for exactly the amount in the agreed terms. Its id is the reference given to the provider, so asking twice continues the same payment. A holding has one open payment at a time. If the provider already has a checkout under that reference but its answer was lost (Chapa refuses a reference used before and the lost answer held the checkout's only address), the payment is closed on our side with the reason `CHECKOUT_LOST` and watched like one closed by expiry, so money paid into it after all is found and sent back; a new payment with a reference of its own is opened in its place, once per request (security audit M4, #204). Only a payment older than twice the provider call limit is treated so: the call to open a checkout is given up after that limit, so a younger one may still be opened by a request under way (a double click), and the buyer is asked to try again shortly.
2. The provider's callback is checked and stored. It only names a payment.
3. A worker asks the provider what happened to that payment. A scheduled poll asks about every open payment too, which is how a payment with a lost callback is found.
4. In one transaction, under the deal's lock: the payment is marked collected, the ledger entry is written, the holding becomes `FUNDED`, and when every holding of the deal is funded the deal becomes `ACTIVE`.

| What the provider says                                    | What happens                                                                                                                                 |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Paid, exact amount, and the deal is waiting for money     | Funded. The deal becomes active                                                                                                              |
| Paid, but a different amount                              | Not funded. The money is recorded as owed back for that payment (`owed_back`), sent back (section 4.3), and a message is queued for a person |
| Paid, but the deal is no longer waiting (expired, closed) | Same: owed back, message queued                                                                                                              |
| Failed or expired                                         | The payment is closed. The buyer can start another                                                                                           |
| Still pending                                             | Nothing. It is asked again later                                                                                                             |
| No answer                                                 | Nothing. It is asked again later                                                                                                             |

Tests cover each row, plus ten workers settling one payment at the same moment (recorded once) and the same callback arriving three times (stored once).

Money that is collected but cannot be used is sent back automatically (section 4.3). Deals nobody paid in time expire (section 4.4). Part payments are still to come.

Every automatic action writes a **decision record**: trigger, inputs, rule set version, result. The back-office can show "why did this happen" for any movement.

### 4.2 From delivery to the seller being paid (built)

The code is `apps/api/src/deals/release-flow.ts` and `worker.ts`.

1. The seller marks the deal delivered. The buyer's checking time starts, for the hours agreed in the terms.
2. The money is released for one of two reasons: the buyer accepts, or the checking time ends with nothing frozen in a category that allows automatic release. In any other case at the end of the checking time, the decision is recorded and a message is queued for a person.
3. Releasing writes the ledger entry (the seller is owed their part; fee and VAT are earned) and creates a payout. It does not send money.
4. The rule set decides whether the payout may go by itself and after what delay. A payout over the approval threshold waits for a staff member.
5. A worker sends each payout that is ready. The payout's id is the reference given to the provider, so sending it again never pays twice.
6. The provider's answer is read with a verify call, started by its callback or by the poll. When the last payout of a deal is confirmed, the deal is `COMPLETED`.

| Situation                                                          | What happens                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Payouts are paused                                                 | Nothing is sent. Payouts stay queued until the switch is turned off                                                                                                                                                                                                                                                                         |
| The payout is delayed or awaits approval                           | It is not sent before its time, or before a staff member approves it                                                                                                                                                                                                                                                                        |
| The provider does not answer                                       | It is sent again later with the same reference                                                                                                                                                                                                                                                                                              |
| The transfer was made but the answer was lost                      | Sending again returns the same transfer; it is paid once                                                                                                                                                                                                                                                                                    |
| The provider or the bank refuses the transfer                      | The money is owed to the seller again in the ledger, and a message is queued for a person. A refusal the provider states (it said no, not "reference used before"), of the first request ever sent under the reference, is booked at once: Chapa never says it has no record, so asking would only give "unknown" (security audit M3, #205) |
| The provider's answer does not match what we sent                  | It is never treated as paid. A message is queued for a person, once                                                                                                                                                                                                                                                                         |
| Two workers try to send the same payout                            | One sends; the other waits. A slow worker whose refusal was overtaken by another worker's send books nothing                                                                                                                                                                                                                                |
| A refusal while an earlier request may still be made               | Nothing is booked yet. The send waits until that request could no longer be made (2 minutes), then the refusal is booked                                                                                                                                                                                                                    |
| The provider reports a charge below zero or in another currency    | It is never booked. A message is queued for a person                                                                                                                                                                                                                                                                                        |
| The seller has no account to pay into                              | Nothing is sent. The payout is parked for a person, who requeues it once the account is added                                                                                                                                                                                                                                               |
| A payout already sent, whose seller now has no account to pay into | It stays sent while an earlier request may still be made or the provider shows it in progress, and a person is told. Once the provider says it never made it, the failure is booked and a person can requeue it after adding the account                                                                                                    |
| The money is frozen                                                | It is not released by an acceptance or by the end of the checking time                                                                                                                                                                                                                                                                      |

Tests cover each row, one whole deal with every balance checked at each stage, and ten workers sending or settling the same payout at the same moment.

Not built yet: the handover code; refunds out of a holding; disputes; the back-office screens that read the queued messages.

### 4.3 Sending back money that could not be used (built)

The code is `apps/api/src/deals/refund-flow.ts`.

1. When a collected payment cannot fund its deal (section 4.1), the same transaction records it as owed back in that payment's own account (`owed_back:<payment_id>`), creates a refund for **everything the buyer paid**, keeps a decision record (`unmatched_return`) of why and how much, and queues it. It cannot be recorded without its return being queued. A person is also told, because money that could not be used can point to a mistake.
   Money held for a deal both sides agreed to cancel is returned by the same steps (section 4.5).

2. A refund follows the same steps as a payout (section 3.4). Its id is the reference given to the provider, and it names the payment it gives money back to, so the money returns the way it came. One payment has at most one such refund.
3. A worker hands it to the provider. The ledger moves it from owed back to `refund_in_transit`. When the provider confirms it, by callback or by the poll, it leaves our balance.

| Situation                                                                             | What happens                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Payouts are paused                                                                    | Refunds are not sent either: the switch stops all money leaving                                                                                                                                                                                                                                                                                                                                                                            |
| The provider does not answer                                                          | It is sent again later with the same reference                                                                                                                                                                                                                                                                                                                                                                                             |
| The refund was made but the answer was lost                                           | Not sent again: it is asked about, and counts as sent if the provider has it (security audit M2, #206). A provider that cannot find it (Chapa, which finds a refund only by the id the lost answer held) leaves it waiting; after a day a person is told. Once the provider confirms it was never made, two people book it as not made (section 3.4, #207)                                                                                 |
| The provider refuses, and confirms it has none, or refuses outright (as for a payout) | The money is owed back again in the ledger, and a message is queued for a person                                                                                                                                                                                                                                                                                                                                                           |
| The provider refuses but says it has one                                              | Nothing is booked as failed; the refund is followed up as sent                                                                                                                                                                                                                                                                                                                                                                             |
| The provider or the bank could not make the refund                                    | The money is owed back again, and a message is queued for a person                                                                                                                                                                                                                                                                                                                                                                         |
| The provider's answer does not match what we sent                                     | It is never treated as returned. A message is queued for a person, once                                                                                                                                                                                                                                                                                                                                                                    |
| Two workers try to send the same refund                                               | One sends; the other waits. A slow worker whose refusal was overtaken by another worker's send books nothing                                                                                                                                                                                                                                                                                                                               |
| A refusal while an earlier request may still be made                                  | Nothing is booked yet. The send waits until that request could no longer be made (2 minutes), then the refusal is booked                                                                                                                                                                                                                                                                                                                   |
| An earlier request's answer never came                                                | Not sent again unless the provider says it has never heard of it: it is asked about, counted as sent if the provider has it, and otherwise left to the poll; after a day a person is told (security audit M2, #206). With Chapa a request that never reached it looks the same and waits too; one the provider did not answer at all is asked again. Chapa finds a refund only by the id the lost answer held, and may make one sent again |
| The provider reports a charge below zero or in another currency                       | It is never booked. A message is queued for a person                                                                                                                                                                                                                                                                                                                                                                                       |

**Who bears the provider's charge.** The provider keeps its charge on the original payment and does not return it on a refund **[Confirmed]** for Chapa. For money that could not be used, the platform bears that charge and returns the whole amount: the person did not get a deal, and keeping part of it would need a disclosed rule that counsel has approved **[Counsel]**. The operating buffer (section 2.2) covers the difference. A refund the provider refuses because our balance is too low goes to a person.

Tests cover each row, one return followed through every ledger balance, ten workers sending or settling the same refund at the same moment, and a second worker or a person changing a refund while the first waits for its lock.

A person can requeue a refund that waits for them, as for a payout (section 3.4).

### 4.4 Deals that run out of time (built)

The code is `apps/api/src/deals/expiry-flow.ts`; the decision is `decideExpiry` in `packages/domain/src/decisions.ts`. A worker step looks for overdue deals in every round that polls the provider (it asks the provider, so it never holds up the other work).

| Deal       | Expires when                                                                           | Event                |
| ---------- | -------------------------------------------------------------------------------------- | -------------------- |
| `PROPOSED` | The time to accept (rule set: `acceptanceHours`) has passed                            | `acceptance_elapsed` |
| `AGREED`   | The time to pay (rule set: `fundingHours`) has passed, and no payment may still arrive | `funding_elapsed`    |

1. Before an agreed deal expires, every payment of it still in progress is settled with the provider. A buyer who paid in time gets the deal, even if the provider's message was lost.
2. It does not expire while the provider cannot say whether the buyer paid, nor within the grace time (rule set: `paymentGraceMinutes`, 30 in the placeholder) while the provider still shows a payment in progress. Such a deal is looked at again a minute later, so it never crowds out the others; so is one that cannot be decided or whose expiry fails. A deal held open a day past its deadline because the provider gives no usable answer is reported to a person, once. A payment begun just in time, after the provider was asked, makes the deal wait for the next look, so it gets its grace too.
3. Under the deal's lock: payments still shown as in progress are closed on our side, the empty holding closes, the deal becomes `EXPIRED` with a decision record (`deal_expiry`), and a message is queued so both people can be told. An expired deal no longer counts against anyone's limits.
4. A payment closed this way is still asked about for three days, each in turn and with a share of every poll of its own, so open payments never crowd it out. A definite "not paid" from the provider ends the watch early; an answer that cannot be right is reported once and ends it too. If the provider reports it paid after all, it is recorded as owed back and sent back automatically (section 4.3). After that, the daily reconciliation is the safety net.

An agreed deal past its time to pay cannot be brought back by changing its terms (`FUNDING_WINDOW_CLOSED`). A payment and the expiry at the same instant are serialised by the deal's lock: the deal ends up either active, or expired with the money owed back, never both. Tests cover each row and that race.

How long the provider's checkout stays open after its expiry time decides the right grace time **[Verify]**.

### 4.5 Cancelling (built)

The code is `apps/api/src/deals/cancel-flow.ts`; the decision is `decideCancel` in `packages/domain/src/decisions.ts`. Endpoint: `POST /v1/deals/{id}/cancel`.

| Deal       | Who may cancel           | What happens                                                                                                           |
| ---------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `PROPOSED` | Either side, alone       | The deal is `CANCELLED`. Nothing was paid                                                                              |
| `AGREED`   | Either side, alone       | As above, once the provider has been asked about every payment in progress (below)                                     |
| `ACTIVE`   | Both sides, by agreement | One side asks, the other agrees: the buyer gets the money back (below). One side alone is refused (`NEEDS_BOTH_SIDES`) |
| Later      | Nobody                   | `NOT_CANCELLABLE`. After delivery, a problem is a return or a dispute                                                  |

1. Before an agreed deal is cancelled, every payment of it still in progress is settled with the provider, outside any transaction. A buyer who has paid gets the deal, even if the provider's message was lost: the deal is then active, and one side alone can no longer cancel it.
2. While the provider gives no answer, the deal is not cancelled (`PROVIDER_UNANSWERED`); the person tries again. An answer that cannot be right is reported to a person and refuses this try; that payment is then closed, so the next try goes ahead.
3. A payment the provider still shows as in progress does not stop the cancel. A payment stays open until the time to pay ends, which can be days, so waiting for it would let an abandoned payment block the cancel. It is closed on our side (`DEAL_CANCELLED`) and watched until three days after its checkout stops being payable (its own time to pay; that the provider stops taking payment then is **[Verify]**, question 32), like an expired deal's (section 4.4): paid after all, it is recorded as owed back and sent back automatically (section 4.3), with the provider's charge borne by the platform.
4. A payment started after the provider was asked is never closed unasked: the cancel is refused (`PAYMENT_JUST_STARTED`) and the next try settles it first. A payment closed while the provider was still opening it hands the buyer no place to pay, and "never heard of it" from the provider does not end its watch: the request to open it may have reached the provider after all.
5. Under the deal's lock: the open payments close, the empty holding closes, the deal becomes `CANCELLED` with the side that cancelled in the deal's history, a decision record (`deal_cancel`) is kept, and a message is queued so the other side can be told. A cancelled deal no longer counts against anyone's limits.

The request carries an idempotency key, so a repeated tap cancels once. A payment and a cancel at the same moment are serialised by the deal's lock: the deal ends up active, or cancelled with any late money owed back, never both. Tests cover each row and that race.

#### By agreement, once the money is held

The code is `apps/api/src/deals/cancel-agreement-flow.ts`; the decision is `decideMutualCancel`. Endpoints: `POST /v1/deals/{id}/cancel-requests`, then `…/cancel-requests/{requestId}/answer` (`{ "agree": true | false }`) or `…/withdraw`.

Every step (asked, withdrawn, declined, agreed) is written to the deal's history with the side and the person, and that history cannot be changed.

1. Either side asks. A deal has at most one open request; asking again changes nothing, and if the other side has already asked, they answer that request instead (`OTHER_SIDE_ASKED`). The other side is to be told.
2. Only the other side answers (`ONLY_THE_OTHER_SIDE_ANSWERS`); only the side that asked withdraws. A request is answered once (`REQUEST_CLOSED`), and the answer names the request, so an old one cannot be agreed by mistake.
3. A request is only for a deal whose money is simply held. When the deal moves on (marked delivered, or accepted with the handover code), every open request lapses in the same transaction, so agreeing and the handover code at the same moment end with the money either refunded or released, never both. A test runs that race.
4. Agreeing does everything in one transaction under the deal's lock. The money held (read from the ledger) is recorded as owed back to the payment that funded it (`held_owed_back`). The provider does not return its charge on a refund; the rule set says who bears it (`refund.providerChargeBorneBy`, the platform in the placeholder; whether the buyer may bear it is a question for counsel). When the buyer bears it, that part is kept (`refund_charge_kept`) and the rest goes back. The refund is queued, the holding waits for it (`REFUND_PENDING`), the deal is `CANCELLED` (`mutual_cancel`), and a decision record (`mutual_cancel`) keeps the amounts and why.
5. The refund then goes by the same steps as any money owed back (section 4.3): sending, holds and requeues included. When the provider confirms it, the holding is `REFUNDED`. The deal shows both sides the money going back (`moneyBack`), however it came to be owed, including a payment made after the deal was cancelled or expired.
6. Only money simply held is refunded this way. If any holding of the deal is frozen or part paid, agreeing is refused (`MONEY_NOT_SIMPLY_HELD`) and nothing changes, so a deal is never cancelled with money left in it. A holding funded by more than one payment (part payments are not built) stops the transaction with an error; nothing changes. Telling a person about it comes with the back office.

## 5. Rules engine

Limits, fees and timers are data, not code. A **rule set** is a versioned, dated table. A deal stores the rule set version it was created under and keeps it for its whole life.

| Rule group        | Examples of what it sets                                                                                                                |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Limits            | Largest deal, daily and monthly totals, per verification level and category                                                             |
| Fees              | Percentage tiers, minimum and maximum, who pays, VAT treatment                                                                          |
| Timers            | Acceptance window, funding window, payment grace after the funding window, delivery deadline, inspection period, auto-release on or off |
| Review thresholds | Amount above which a payout needs approval or a delay; amount that requires a higher verification level                                 |
| Launch caps       | Hard ceiling per deal and per day for the whole platform                                                                                |
| Dispute           | Who may open one and when, negotiation length, appeal allowed or not                                                                    |

Actual limits by verification level are **[Counsel]**; the system ships with placeholders and refuses to go live until an operator has signed off a rule set.

Changing a rule set: draft → preview against the last 30 days of deals (what would have changed) → activate with a start date → logged. The preview is built with the back-office; the rest is in `packages/domain`.

### 5.1 How the fee is worked out

- The fee table is **graduated**. Each band's rate applies only to the part of the price inside that band, like income tax bands. A larger price therefore never has a smaller fee, and there is no jump at a band edge.
- Each band's part is rounded half up to the santim, the parts are added, then the minimum and maximum are applied.
- The terms say who pays: the buyer, the seller, or both. When both pay, each pays half, and an odd santim goes to the side the rule set names.
- VAT is worked out on each side's own share of the fee, so each side's receipt is correct by itself. With a shared fee the two VAT amounts can differ by one santim from VAT on the whole fee. Whether this is the right invoice treatment is **[Counsel]**.
- Always true, and proven by property tests over random fee tables: **what the buyer pays = what the seller receives + our fee + VAT**.
- A deal whose fee and VAT would leave the seller nothing is refused. A rule set whose smallest deal has this problem is itself rejected.

Example with the placeholder table (1.5% up to 100,000.00, 1% up to 1,000,000.00, 0.5% above; minimum 20.00; VAT 15%). These numbers are illustrations, not decided fees.

| Price      | Who pays the fee | Fee      | VAT    | Buyer pays | Seller receives |
| ---------- | ---------------- | -------- | ------ | ---------- | --------------- |
| 58,000.00  | Seller           | 870.00   | 130.50 | 58,000.00  | 56,999.50       |
| 58,000.00  | Buyer            | 870.00   | 130.50 | 59,000.50  | 58,000.00       |
| 58,000.00  | Both             | 870.00   | 130.50 | 58,500.25  | 57,499.75       |
| 250,000.00 | Seller           | 3,000.00 | 450.00 | 250,000.00 | 246,550.00      |

### 5.2 Decision records

Each automatic choice is made by a pure function of its inputs and one rule set. The answer is a decision record with the kind of question, the inputs, the rule set version, an outcome and the reasons.

| Outcome  | Meaning                         |
| -------- | ------------------------------- |
| `allow`  | Go ahead automatically          |
| `deny`   | Refuse, and show the reasons    |
| `review` | Stop and put it before a person |

| Decision             | Question                                                                                                                                                                                                  | Possible outcomes            |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `deal_limits`        | May this deal be agreed, given both sides' levels and what they and the platform already used? Recorded as an early answer when terms are written, and as the check that holds when both sides agree (S2) | allow, deny                  |
| `payout_review`      | May this payout be sent without a person, and after what delay?                                                                                                                                           | allow, review                |
| `inspection_elapsed` | The checking time ended. May the deal be accepted automatically?                                                                                                                                          | allow, deny, review          |
| `handover_code`      | The correct code was entered. Release at once, or start the checking time?                                                                                                                                | allow, deny                  |
| `platform_daily_cap` | Is the platform still within its daily cap, this deal included? Checked exactly, last                                                                                                                     | allow (a refusal rolls back) |
| `unmatched_return`   | Money that could not fund its deal: how much goes back?                                                                                                                                                   | allow                        |
| `deal_expiry`        | Has the time to accept or to pay run out, with no payment that may still arrive?                                                                                                                          | allow, deny                  |
| `deal_cancel`        | May this side cancel the deal alone, now?                                                                                                                                                                 | allow, deny                  |
| `mutual_cancel`      | Both sides agreed to cancel a paid deal: how much goes back, and how much is kept for the provider's charge?                                                                                              | allow, deny                  |
| `open_dispute`       | May this side open a dispute now, and when does the time to agree end?                                                                                                                                    | allow, deny                  |
| `dispute_offer`      | Both sides accepted an offer: is it still in time, on frozen money, and how much goes back?                                                                                                               | allow, deny                  |
| `dispute_case`       | May this case be decided now, and until when may it be appealed?                                                                                                                                          | allow, deny                  |
| `dispute_carry_out`  | Is a decided case past its appeal time, its money still frozen?                                                                                                                                           | allow, deny                  |
| `dispute_appeal`     | May this side appeal the decision now?                                                                                                                                                                    | allow, deny                  |
| `dispute_final`      | May this case handler decide the appeal (another person, frozen money)?                                                                                                                                   | allow, deny                  |

A limit check lists every limit the deal breaks, so the screen can explain all of them at once. A flag from risk rules, a name mismatch or screening can only turn an automatic action into a review or a slower path. It can never cause money to move.

**Which deals count, and on which day.** Daily and monthly limits, and the platform's daily cap, count only deals both sides agreed to (AGREED or any later state but CANCELLED and EXPIRED), at the amount each will hold under its current terms, on the day both sides agreed to them. A proposal, or terms changed and not yet accepted again, counts for nothing: before the security audit of December 2026 (S2) it counted from the moment it was sent, so ten unpaid proposals could fill the platform's day and naming someone as the other side used up their own limits (migration 0077). Writing or changing terms still runs the same limit check, as an early answer that the deal would not fit; the check that holds runs when the other side accepts, under the same locks, and over a limit the acceptance is refused and the proposal stays open. Every check in one transaction uses the same instant, so a request still in progress at midnight is counted on the day it began. The platform's cap is checked last, under one lock, and that check is kept as its own decision record (`platform_daily_cap`), at acceptance (or, for a deal bought through a payment link, which is agreed at once, when it is made).

### 5.3 Which rule set applies

- A new deal uses the newest version already in force at the moment it is created.
- An existing deal always uses the version it was created under, with one exception: when both sides agree, the limits and the platform's daily cap are checked under that version and also under the version in force that day, and the deal must fit both. A lowered limit then binds from the day it starts, even for proposals made before it (review of #196). Fees, timers and everything else stay with the deal's own version.
- **Test mode** may use the placeholder rule set. **Live mode** uses only a rule set that an operator has signed off. If the newest version in force is not signed off, live mode stops; it does not fall back to an older version.
- A rule set with any mistake (for example fee bands out of order, or a limit that does not rise from deal to day to month) is never handed out in either mode.

## 6. Verification levels

| Level | Who                      | Requires                                                                |
| ----- | ------------------------ | ----------------------------------------------------------------------- |
| L0    | Anyone                   | Phone number confirmed. Can browse and draft, cannot move money         |
| L1    | Individual               | Fayda identity check with consent                                       |
| L2    | Individual, larger deals | L1 plus source of funds and address                                     |
| B1    | Business                 | Trade licence, tax number, the people who own and control it each at L1 |
| B2    | Business, larger deals   | B1 plus enhanced checks                                                 |

Payouts go only to an account in the verified person's or business's own name. Changing a payout account needs passkey or PIN confirmation and starts a waiting period before the new account can receive money.

## 7. Handover code

For in-person delivery. When the holding is funded the buyer gets a 6-digit code and a QR code. At handover, if satisfied, the buyer shows it; the seller enters or scans it. Rules:

- Stored hashed; five wrong tries lock it and alert both parties.
- The buyer's screen says plainly: give this code only when you have the item and are satisfied.
- Using the code marks the deal delivered and, by rule set, either releases at once or starts a short inspection period.
- A new code can be issued by the buyer after passkey or PIN confirmation.

**Built (API).** The code is `apps/api/src/deals/handover-flow.ts`.

- Only for a deal agreed as an in-person handover, while its money is held (`ACTIVE`). Only the buyer gets the code; only the seller enters it.
- The buyer asks for the code when they need it. It is six random digits, shown once and never stored readable: only an HMAC-SHA-256 of it, keyed by a server secret held outside the database (`HANDOVER_CODE_SECRET`), and bound to the deal. A plain hash would not do: one million possible codes are undone in seconds from a copy of the database. Asking again replaces the code and resets the tries. A repeat of the same request is answered without the code.
- A wrong code is an answer, not an error: it is recorded and counts, so guessing is never free. The fifth wrong try locks the code and both people are to be told (`deal.handover_locked`); the buyer can then ask for a new one.
- A correct code is a decision record (`handover_code`). By the rule set (`handoverReleasesAtOnce`) it releases the money at once, or marks the deal delivered and starts the checking time agreed in the terms. Money not simply held (frozen, for example) is never released by a code.
- At most ten codes per deal: the tenth tells a person (a seller who keeps locking the code to wear the buyer down meets a limit), and more are refused.
- Handover codes are kept as a keyed hash with `HANDOVER_CODE_SECRET`, which keys nothing else (#97). Changing it alone makes every open code wrong: buyers then ask for a new one. For a routine rotation the old value goes in `HANDOVER_CODE_SECRET_PREVIOUS`: a code a buyer already holds is checked against both keys (always both, so the time taken says nothing), new codes use the new key, and start-up reports `handover_codes_open_from_before`, the open codes given out before it started; the old value may go once a start-up after the change reports 0 (audit S6, #200). After a leak, never keep the old key: with it and a copy of the database every open code can be found by trying all million, so rotate without it (docs/incidents.md). A replay of an entry made before the change, with the same idempotency key, is refused as a different request; the seller reloads the deal, which shows whether the first entry went through.
- The fingerprint of where each payout attempt was sent has its own key, `PAYOUT_FINGERPRINT_SECRET`. Every key the API holds (handover, accounts, payout fingerprint, the previous handover, accounts and payout keys, and the web app's and back office's client secrets) must differ from every other, so a key kept for one purpose is never reused for another (#99). Each fingerprint keeps that key's own fingerprint beside it (Argon2id with a salt of its own, never the key), so a send again under the same reference is checked with the key that made it; both are worked out at start-up. To rotate it, the old value goes in `PAYOUT_FINGERPRINT_SECRET_PREVIOUS`: start-up reports `payouts_on_previous_key`, the payouts not yet paid whose current reference was first sent under another named key, whenever there are any or a previous key is kept, and the old value may go only when every instance runs the new key and a start-up reports zero. A fingerprint made with a key no longer configured, or kept before keys were named (not counted: no key helps it), cannot say where the money went: such a payout goes to a person as one sent with no fingerprint (`DESTINATION_UNKNOWN`), who requeues it once the provider says the first request was never made. While old and new code run side by side during the first deploy of #97, old code reads a newly keyed fingerprint as a changed account: the money is safe (a person looks), only the reason differs, so drain old instances first.
- An in-person deal is delivered only by the code: the seller cannot mark it delivered alone (`USE_THE_HANDOVER_CODE`). A buyer who will not give the code is a matter for a dispute. Deals sent by courier or done as a service are still marked delivered by the seller, then accepted by the buyer.
- Screens: the buyer asks for the code on the deal page and sees it once, under a warning to give it only when every point is true; the seller types it in. A wrong code says how many tries are left.
- Not built yet: the step-up confirmation (passkey or PIN) for issuing a code, which comes with real sign-in, and the QR code.

## 8. Disputes

1. **Open.** Either party, inside the allowed window, picks a reason and adds evidence. Holdings freeze.
2. **Negotiate.** Structured offers only: full release, full refund, a split with amounts, or return then refund. Accepting an offer is a decision both parties made; it executes automatically.
3. **Review.** If no agreement by the deadline, a case handler reviews. The case screen shows the agreed terms, the timeline, all evidence with hashes, and each side's statement.
4. **Decide.** The handler records the outcome and written reasons from a template. Only then does money move.
5. **Escalate.** Large or contested cases can be referred to arbitration or court; money stays frozen until a final outcome.

A dispute names the agreed point or term it is about, and each piece of evidence is attached to that point. The case handler sees the agreement first and records which agreed point decides the case.

Evidence cannot be edited or deleted once submitted. Who may decide disputes, and whether our decision binds the parties, is **[Counsel]**.

### 8.1 Opening a dispute (built)

The code is `apps/api/src/deals/dispute-flow.ts`; the decision is `decideOpenDispute`. Endpoint: `POST /v1/deals/{id}/disputes` with a reason, exactly one agreed point (its place in the list of acceptance points) or term (`item`, `condition`, `included`, `delivery`), and the opener's statement (up to 2,000 characters).

| Deal                               | Who may open one                                                                                                                                                                                                                        |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ACTIVE`, `DELIVERED`, `RETURNING` | Either side                                                                                                                                                                                                                             |
| `INSPECTING`                       | The buyer, while checking. When the checking time ends: nobody where the money is released by itself (`CHECKING_TIME_OVER`); either side where it is not (a vehicle, a service in stages), so the money never waits with no way forward |
| Anything else                      | Nobody: not paid yet, already released, already in a dispute (`NOT_DISPUTABLE`)                                                                                                                                                         |

- Reasons are codes. The buyer: not delivered, not as described, damaged, not working, other. The seller: the buyer has the item and will not confirm it (does not give the handover code or accept), other. A side cannot give the other side's reasons.
- Opening it, in one transaction under the deal's lock: every holding freezes (`FROZEN`), the deal is `DISPUTED`, any open request to cancel lapses, and the dispute starts its time to agree (rule set: `dispute.negotiationHours`, 72 in the placeholder). The deal's history, the dispute's own history (rows only added) and a decision record (`open_dispute`) say who opened it and when; a message is queued for the other side.
- A frozen holding and a disputed deal release nothing: the buyer accepting, the end of the checking time and the handover code are all refused. Releasing and disputing at the same moment are serialised by the deal's lock; tests run each pair at once (accept and dispute, the end of the checking time and a last-moment dispute, the handover code and the seller's dispute) and in each order.
- The statement is personal data: shown to both sides and the case handler, never logged.
- Next: review, decision and appeal by a case handler, then evidence files and the screens.

### 8.2 Offers (built)

The code is `apps/api/src/deals/dispute-offer-flow.ts`; the decision is `decideAcceptOffer`. Endpoints: `POST /v1/deals/{id}/dispute-offers` (`{ "kind": "RELEASE" | "REFUND" }`), then `…/dispute-offers/{offerId}/answer` (`{ "accept": true | false }`) or `…/withdraw`.

1. While the dispute is in its time to agree, either side offers an outcome: release everything to the seller, or refund everything to the buyer. A dispute has one open offer; a new one from either side replaces it (a counter-offer).
2. Only the other side answers; only the maker withdraws. An answer names the offer, so an old one cannot be accepted by mistake.
3. Accepting is a decision both parties made, carried out at once in one transaction under the deal's lock, and only while the time to agree lasts and the money is frozen by the dispute:
   - **Release:** the money is unfrozen and released by the usual steps (the deal is `ACCEPTED`; fee, VAT and payout review as when a buyer accepts the item).
   - **Refund:** the deal is `CANCELLED` and the money goes back to the buyer by the same steps as a cancel by agreement (`held_owed_back`; the provider's charge borne as the rule set says).
   - The dispute is `DECIDED` and at once `CLOSED`: both parties made the decision, so there is nothing to appeal. A decision record (`dispute_offer`) keeps what was decided and the amounts; the dispute's history (rows only added) says who made, declined, withdrew and accepted each offer.
4. A split (part to each side) is not offered yet. Which fee applies to a split, and who pays it, is the owner's decision.

### 8.3 Review and the case handler's decision (built)

The code is `apps/api/src/deals/case-flow.ts`; the decisions are `decideCase` and `decideCarryOut`. Endpoint: `POST /v1/staff/disputes/{id}/decide` (permission `dispute.decide`: administrator, dispute handler).

1. When the time to agree ends without an accepted offer, the worker (in its polling rounds) sends the dispute to review (`IN_REVIEW`); an open offer lapses, and a message is queued for a case handler.
2. The case handler records the outcome (release or refund), exactly one agreed point or term that decides it, a reason from the template (not delivered, not as agreed, as agreed, no evidence, other) and a note both sides will read. The dispute is `DECIDED`; the decision record (`dispute_case`) keeps who decided what, on what, with the checks that allowed it, and the dispute's history has the case handler's id.
3. The money stays frozen until the decision can no longer be appealed (rule set: `dispute.appealAllowed`, `dispute.appealHours`, 48 in the placeholder). Then the worker carries it out by the same steps as an accepted offer (release: unfreeze and release as usual; refund: the shared holding refund), records `dispute_carry_out`, and closes the dispute. A rule set with no appeal has it carried out at once.
4. Not built yet: the case screen with the agreement first (step 8, back office), evidence files, and referral to arbitration or court. Two-person checking of large decisions needs a second person on staff (section 9).

### 8.4 Appeals (built)

The code is `apps/api/src/deals/case-flow.ts`; the decisions are `decideAppeal` and `decideFinal`. Endpoints: `POST /v1/deals/{id}/disputes/appeal` (`{ "statement": "…" }`) and `POST /v1/staff/disputes/{id}/final` (permission `dispute.decide`).

1. Before the appeal time ends, and where the rule set allows appeals, either side may appeal a case handler's decision, in their own words. The dispute is `APPEALED`; the decision is not carried out, and the money stays frozen.
2. A case handler other than the one who decided first makes the final decision (`SAME_PERSON` otherwise), recorded like the first: outcome, what decides it, why. It is carried out at once by the same steps (`settleFrozenMoney`), and the dispute closes. There is no second appeal.
3. While one person runs the platform, an appeal waits for a second case handler: the money stays frozen until there is one. This is deliberate: a second look by the same person is not a second look. It is listed for the owner with the other two-person rules (section 9).
4. The deal shows both sides the first decision (outcome, what decides it, the reason and note, until when it may be appealed), the appeal in the appellant's words, and the final decision in full. The first decision is kept as it was; the final one is stored with the appeal. Every decision record (rows only added) keeps the note both sides read.

## 9. Running safely with one operator

Two-person approval is impossible while one person runs the platform. Until staff join:

- Platform-wide hard caps per deal and per day, set low.
- Payouts over a threshold wait for a set delay and need your approval with passkey.
- A "pause all payouts" switch, and automatic pause on any failed ledger check.
- Every back-office action is in the hash-chained audit log, including your own. How it is built (#89, hardened in #90 to #95):
  - What is sealed: deal, payout, refund, dispute, staff, sign-in and switch events, decisions and handled work. These tables refuse changes and deletions in the database itself; the database, not the application, says which transaction wrote each record. Not sealed: the ledger (it has its own fingerprints, section 2), and tables that change by design (deals, payouts, staff changes), whose every change is an event that is sealed.
  - How: the worker seals each committed record into one chain of hashes (`audit.seal`), a fair share per table each round, each table's records in the order their transactions began, once no older transaction on the database server can still be running, so none is ever passed over. A record's hash is over the columns of its table's newest layout, in one fixed form whatever the session's time zone or formats; a table whose columns or their types differ from its newest layout is not sealed at all until a layout is added, so no record is sealed half covered.
  - What shows: every round the worker runs `audit.check`, which goes over the whole log again and again a slice at a time: the seals added since its last look; a rolling slice of all seals, each one's link to the seal before it and its record as stored now; and a rolling slice of each table's records behind the seal, each of which must have its seal. Each slice's cycle ends where the log stood when it began, so it always comes round, however fast records arrive. So a record changed or deleted, a seal changed or deleted with its record, and a record added behind the seal all show, and keep showing each time the slices come round until put right; a lasting problem never stops the rest from being checked. The last seal already checked must still be there unchanged: newest records cut off with their seals (and the head wound back) are reported every round until put right. It also reports a record stamped beyond any transaction the server has reached, a table waiting for a layout, and a record that has waited ten minutes or more to be sealed. A new problem is reported at once and by name, twenty at a time, those never said or said longest ago first, even while another lasts; one already reported is said again every ten minutes, and is forgotten only after a day unseen. The check follows new seals faster than they are made, so the newest seals it has not yet checked are only those of about the last round. `audit.verify` reads the whole log at once, for a person or a test.
  - What does not show: the newest records cut off with their seals before the check has passed them (about a round), which shows only by comparing the logged heads; an edit made before the record is sealed (a round at most, longer while sealing is held back, which raises the alarm); a record added with a fresh transaction by the database's owner with the guards off (it is sealed like any other: it shows only by not matching what the application did); a rewrite of the whole chain, or a cut-off tail with the check's own place (`audit.checkpoint`) wound back too, unless the logged heads are compared.
  - Outside the database: the chain's newest hash goes into the service's log after every sealing (`audit_head`). Kept on another machine, those lines show even a rewrite of the whole chain; comparing them is a manual step until a tool does it.
  - Rules for later work: a sealed table only gains columns, and the migration that adds one adds a new layout for it (the check names a table that differs). Renaming, dropping or changing the type of a sealed column, or renaming a value of an enum type a sealed column uses, breaks the earlier seals of that table and is not done. Moving a sealed table (partitioning it, copying its rows) needs its own design first: copied rows would be stamped again. Restores keep the log as it is when transaction ids carry over (a physical backup, pg_upgrade). A logical copy (pg_dump, logical replication) keeps the ids as data, but the new server counts from its own, usually lower, place: until it passes every id in the copy, records it writes sort before ones already sealed and are never sealed, and records copied before they were sealed wait (the watch says so: "stamped beyond any transaction"). The procedure, with the application stopped on both sides (#100, made complete in #102): (1) on the old server, `SELECT * FROM audit.verify()` returns nothing; the head (`audit.head`, and the last `audit_head` logged) and the server's next transaction id (`SELECT pg_snapshot_xmax(pg_current_snapshot())`) are written down; (2) the copy is made and restored whole: the roles first (`pg_dumpall --roles-only`, its `escrow_` lines; a dump does not carry roles, and its grants need them), then `pg_dump -Fc` of the whole database, restored with `pg_restore` into an empty database, with no migrations run there first. Never `--data-only` into a migrated schema: the stamping trigger would give every record a new id and the whole log would fail its check (and the rows the migrations add would clash). With logical replication instead: the schema from `pg_dump --schema-only`, a publication `FOR ALL TABLES` (the `audit` and `ledger` schemas included), and before the cut-over every sequence set from the old server (`setval`), since logical replication does not copy them; (3) as the owner, `SELECT * FROM audit.restore_state('<old next id>')` gives the gap in transaction ids, the target, and any id sequence left behind its table (`audit.seals`, `ledger.entries`; read from the sequence itself, so one set to be called next counts right): a sequence named there is set to its table's highest id before anything else; at a gap of 0, go to (5). The target covers every id in the copy that is compared with the current transaction's (the audit records and seals, the ledger's entries, staff changes) and the old server's next id, so ids handed out but recorded nowhere are passed too; (4) the gap is closed. On a server we run: stop it cleanly (`pg_controldata` says "shut down"), take a file-level backup, then `pg_resetwal -e` with an epoch above the old server's (the old next id divided by 2^32, plus one); the epoch is kept nowhere else, so any higher value is safe for the database, but the old WAL is discarded, so standbys and base backups for point-in-time recovery are made again afterwards. On a managed server, where that is not allowed: `SET synchronous_commit = off; CALL audit.advance_xid('<old next id>')` as the owner, outside any transaction block. It works out its own target and uses one committed transaction per id, about 350,000 a second locally and some 38 MB of WAL per million: check disk space and expect replicas and the WAL archive to lag. It is refused above a billion ids, and when the ids it would use, with the oldest unfrozen transaction on the server, would come within reach of wraparound protection (vacuum first): then a physical restore, or a server whose counter can be set; (5) `audit.restore_state` shows a gap of 0 and nothing behind, `SELECT * FROM audit.verify()` returns nothing on the new server, and `audit.head` matches what was written down; only then does the application start, and its first `audit_head` matches too. Both helpers are the owner's only. The restore drill (`pnpm drill:restore`, #106) runs these steps for real on two throwaway servers in Docker, with sealed and unsealed records and an old server that has counted further, and checks each step; it passed on 1 Dec 2026. The tests copy a record ahead and set a sequence back; the drill is run by hand, not in CI. When a cut-off tail is reported and cannot be put back (later seals already link to the wound-back head), the owner records what was lost, with the logged heads, and only then moves `audit.checkpoint` to the last seal: until then the check keeps saying so, and checks new seals only once a cycle. A transaction left idle for 30 seconds is ended by the server, so a forgotten one cannot hold sealing back: the API sets `idle_in_transaction_session_timeout` inside each of its transactions (`SET LOCAL`, which a pooler in transaction mode allows; #98, fixed in #99). `pg_snapshot_xmin` is server-wide, so a session opened by hand holds sealing back too, the owner's and a superuser's most of all: a deployment sets the same for the whole database (`ALTER DATABASE ... SET`, as `infra/local/init.sql` does). That is a default, not a guard: any session can set it otherwise for itself, and a session in another database on the same server (`postgres`, say) holds sealing back too. So the stall alarm stays the guard: when it says sealing waits, the oldest open transaction on the server (`pg_stat_activity`, `backend_xid` and `backend_xmin`, as a role that may read all of it) is the one to end. A transaction so ended fails with the server's reason and is not tried again; its connection is closed, not used again. The check moves its own place on each time it runs and tells what it finds only to whoever ran it, so only its own role may run it (`escrow_audit`, #105): the worker runs it through a login of that role (`AUDIT_DATABASE_URL`), and a session of the application's role is refused. Without that login the log is still sealed and watched, but not checked, and start-up says so; live mode will require it.

When a second approver exists, two-person approval turns on for large payouts, manual ledger entries, rule set changes and limit overrides. The person who creates an action cannot approve it.

Rules already built that need a second person, and so wait while there is only one (owner decision: keep them strict, or relax them until staff join):

- A payout put forward again (requeued) is approved by someone else.
- A payout produced by a dispute is not approved by a case handler who decided that dispute, first or on appeal.
- An appeal is decided by a case handler other than the one who decided first: while there is one, an appealed dispute's money stays frozen.
- Not built yet: a second person for dispute decisions above a threshold (docs/04).

### 9.1 The work queue (built)

The code is `apps/api/src/backoffice/work.ts`. Endpoints: `GET /v1/staff/work` and `POST /v1/staff/work/{id}/handled` (`{ "note": "…" }`).

Every message the system queues for a person is a work item: a payout waiting for approval or needing attention, a refund or payment needing attention, money that could not be used, a deal to review, a locked handover code, a dispute in review or appealed. Each role sees only the items it handles (finance: money; dispute handler: disputes; support and compliance: deal reviews; administrator: all), in its mode, oldest first. Marking an item handled records who, in which role, and what they did, in rows only ever added to; it moves no money, since the tools that do (approve, requeue, lift or resolve a hold, decide a dispute) have their own routes and rules. Messages for customers (to be sent by SMS) and work for the worker are not in the queue.

The queue never loses a live signal (review of #50):

- An item cannot be marked handled while what it is about is still open (`STILL_OPEN`): a payout waiting for approval, a payout or refund needing attention or held, a dispute in review or under appeal, work the worker set aside and not yet put back. The tool that settles it closes the item: approving a payout, deciding a dispute, deciding an appeal, each recording who.
- Work the worker set aside after failing again and again (a payout or refund not sent, a callback not handled) is an item for finance and administrators, with a retry (`POST /v1/staff/work/{id}/retry`) that puts it back for the worker; sending and settling are safe to repeat. If it fails as often again, a new item appears.
- A note on a payout or refund that went through after all is history, not open work; a hold is always open. A deal held up for a person stays open while the reason lasts, since each is reported once only: referred at the end of its checking time (while still being checked), stuck before expiry (while still proposed or agreed), or out of handover codes (while still active). Deal reviews are for support, compliance and administrators.
- The worker sets work aside and raises its alert in one transaction, so neither happens without the other.
- The list says how many items are open in all, beyond the 50 it shows.

### 9.2 What staff read (built)

The code is `apps/api/src/backoffice/cases.ts`. Both are read only; every change has its own route and rules.

- **The dispute case** (`GET /v1/staff/disputes/{id}`; administrator, support, dispute handler, compliance): the agreed terms the dispute is about first, then the dispute (who opened it, about what, in their words), every offer, the decision and its note, the appeal and the final decision, every step with who took it, and how the deal was agreed (every version, confirmation and acceptance).
- **The deal inspector** (`GET /v1/staff/deals/{id}`; every role but identity reviewer): the deal, its holdings with what the ledger holds for each, its payments, payouts and refunds (state, attempt, note, hold), disputes, history and decisions. The ledger entries of its holdings and payments, line by line, only for roles with ledger rights (administrator, finance, compliance).
- Each role reads what docs/04 gives it: payouts and refunds for roles that see payouts (administrator, support, finance, compliance); what the ledger holds and its lines for ledger roles (administrator, finance, compliance). What customers and case handlers wrote (statements, notes) is free text that can hold personal details: shown to administrators, dispute handlers and compliance, hidden from support, whose view of personal details is masked.
- People appear by their ids only.

## 10. Tests this document requires

- Every allowed transition is tested; every disallowed pair is tested to be rejected.
- Model-based tests run thousands of random sequences of actions against the machines and the ledger and assert the checks in 2.3 after each step.
- Race tests: two releases at once; release and dispute in the same instant; the same callback twice; two fundings at once.
- Each payment case in 3.3 has a test.
- Mutation testing on `packages/domain` and `packages/ledger`.
