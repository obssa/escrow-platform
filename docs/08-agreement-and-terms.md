# 08 · The agreement and its terms

Status: draft for review · Last checked: 29 Nov 2026

Before any money moves, both sides must see the same terms, understand them, and accept them. This document defines how terms are written, shown, accepted, changed and kept as evidence. The screens are in the prototype under "Agreement".

Claim tags ([Confirmed], [Verify], [Counsel]) are defined in `01-system-overview.md`.

---

## 1. Goals

1. A person with no legal or finance background can create clear terms in a few minutes.
2. Neither side can commit without having seen every key point.
3. Both sides accept exactly the same text. A change by either side needs fresh acceptance by both.
4. What was agreed can be proven later, to the parties and to a case handler.
5. A dispute is decided against the agreed terms, not against chat messages.

## 2. Structured terms

Terms are data, not free text. Free text exists only in a few labelled fields (item description, reason for a change).

| Field                 | Type                                             | Notes                                                                    |
| --------------------- | ------------------------------------------------ | ------------------------------------------------------------------------ |
| `template`            | enum                                             | `phone_electronics`, `vehicle`, `service_stages`, `bulk_supply`, `other` |
| `creator_side`        | `buyer` or `seller`                              |                                                                          |
| `item.title`          | text                                             | Exact: model, size, colour                                               |
| `item.condition`      | enum per template                                | For example new sealed, used like new, used with wear                    |
| `item.included`       | text                                             | Accessories, documents                                                   |
| `price`               | Money (santim)                                   |                                                                          |
| `fee_payer`           | `buyer`, `seller`, `split`                       |                                                                          |
| `delivery.method`     | `in_person_code`, `shipped`, `digital`, `stages` |                                                                          |
| `delivery.deadline`   | timestamp                                        | Shown in both calendars                                                  |
| `inspection_hours`    | integer                                          | Bounded by the rule set                                                  |
| `acceptance_points[]` | ordered list of short statements                 | "The item is acceptable when all of these are true"                      |
| `return_rule`         | enum                                             | Return for full refund if a point fails; or no returns, dispute only     |
| `milestones[]`        | optional                                         | Each with deliverable, amount, deadline, inspection hours                |
| `rule_set_version`    | reference                                        | Fixes fees, limits and timers for the life of the deal                   |

**Templates** supply the right fields and a suggested list of acceptance points for the kind of deal. The creator can remove suggested points and add their own. Businesses can save their own templates and reuse them for deals and payment links.

**Acceptance points** are the heart of the terms. They are short, checkable statements ("Storage is 128 GB"). They are used three times: shown at acceptance, ticked by the buyer at handover, and named in any dispute.

## 3. What both sides are shown

Generated from the structured terms, in the reader's language, and identical for both sides apart from "you" wording:

| Part                        | Content                                                                                                                                                                 |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| In plain words              | One short paragraph: who buys what from whom, for how much, by when, how long the buyer has to check, when the seller is paid, what happens if something does not match |
| All terms                   | Every field as a labelled list                                                                                                                                          |
| Points the buyer will check | The acceptance points, numbered                                                                                                                                         |
| The money                   | Price, fee, VAT, what the buyer pays, what the seller receives                                                                                                          |
| What happens if             | A table of outcomes: seller misses the deadline; buyer does not pay; buyer does nothing after delivery; a point fails; both cancel; no agreement in a dispute           |

The plain-words paragraph and the what-happens-if table are produced by fixed sentence templates filled from the data. They are not written by an AI model, so the same terms always produce the same words.

A "listen to the terms" option reads the plain-words paragraph aloud in the reader's language. Planned, not built.

## 4. Before a first deal

A person's first attempt to create or accept a deal goes through a four-card introduction: the money waits in the middle; terms are agreed first; money moves only for clear reasons; costs are shown before commitment. Completion is recorded once per account.

## 5. Accepting

1. The creator completes the terms builder and sends the proposal. The creator's own acceptance is recorded at that moment, for that version.
2. The other party opens the proposal and reads the parts in section 3.
3. The other party confirms each **key point** separately:

| Key point | What is confirmed                                                   |
| --------- | ------------------------------------------------------------------- |
| Price     | What is paid and what is received after fees                        |
| Item      | What must be delivered and that it must pass every acceptance point |
| Deadline  | The delivery deadline and what happens if it is missed              |
| Release   | When and how the money is released, including automatic release     |
| Problem   | That a problem freezes the money and how it is decided              |
| Safety    | Hand over only after "Money held"; never pay outside the platform   |

4. The accept action is disabled until every key point is confirmed.
5. Accepting requires fingerprint or PIN (step-up), the same as releasing money.
6. On acceptance by both sides of the same version, the deal moves from `PROPOSED` to `AGREED` and the buyer can pay.

Either side can decline; nothing is owed.

## 6. Changing terms

- Either side can ask for a change while the deal is `PROPOSED`. After `AGREED` and before funding, a change returns the deal to `PROPOSED`. After funding, terms can change only through a structured offer inside a dispute or by mutual cancellation.
- A change creates a new version. The previous version becomes void immediately.
- The other side sees a comparison: every term, the old value and the new value, with changes highlighted, plus the requester's reason.
- Both sides must accept the new version. The requester's acceptance is recorded when they send it. Key points are confirmed again for the new version.
- No payment can be made while versions are pending.

## 7. What is stored

For every version:

| Record           | Content                                                                                                                              |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Terms document   | The structured terms as canonical JSON, plus the generated plain-words text and what-happens-if table in the language each party saw |
| Fingerprint      | SHA-256 of the canonical document                                                                                                    |
| Rule set version | The fees, limits and timers in force                                                                                                 |

For every acceptance:

| Record     | Content                                                      |
| ---------- | ------------------------------------------------------------ |
| Who        | User, organisation if any, verification level at that moment |
| What       | Version number and fingerprint                               |
| Key points | Each point with the time it was confirmed                    |
| How        | Step-up method used (passkey or PIN), device, IP address     |
| When       | Timestamp                                                    |

All of it is append-only. Voided versions are kept.

The **agreement record** is the view of this data: plain words, parties, acceptance times, confirmed points, terms, acceptance points, money, what-happens-if, version history, fingerprint, and a QR code that opens a verification page. It can be downloaded as a PDF.

Whether this record is sufficient evidence of a binding agreement under the Electronic Transaction Proclamation No. 1205/2020, and what wording the terms of service need, is **[Counsel]**.

## 8. Using the terms after acceptance

| Moment               | Use                                                                                                                                                                                                                                                                         |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Handover or delivery | The buyer goes through the acceptance points one by one. All yes: release is offered. Any no: the buyer is told not to give the handover code and can return the item or open a dispute already linked to that point                                                        |
| Dispute              | The dispute names the acceptance point or term it is about. Evidence is attached to that point                                                                                                                                                                              |
| Case handling        | The case handler's first tab is the agreement: plain words as both saw them, the acceptance points with the disputed one highlighted, who accepted which version and when, each key point confirmed and when. The decision form records which agreed point decides the case |

## 9. Rules for the build

- The terms builder, the generated texts and the acceptance record are money-path code: full tests, idempotency, audit records.
- The same canonical document must produce the same fingerprint on every platform (stable key order, normalised numbers and text).
- Generated sentences have tests in every supported language for every template and delivery method.
- Acceptance must be impossible through the API unless every key point for that version has a confirmation record.
- A payment session cannot be created unless both parties have accepted the current version.

## How this is built so far

The agreement step is working code in `apps/api/src/deals` (`terms.ts`, `agreement-flow.ts`), tested on a real PostgreSQL.

| Rule in this document                           | How the code enforces it                                                                                                                   |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Terms are data, not free text                   | A fixed set of fields with length limits; anything extra is dropped before the fingerprint is taken                                        |
| Both sides accept exactly the same text         | The fingerprint is the SHA-256 of the canonical terms; an acceptance is stored against that fingerprint                                    |
| Accept is locked until six points are confirmed | The accept action is refused and names the points still missing                                                                            |
| A change voids the old version                  | A new version resets the other side's confirmations and acceptance; the asker's acceptance is recorded                                     |
| No payment before agreement                     | The holding the buyer pays into is created only when both sides have accepted the same version                                             |
| No change after money arrives                   | A change is refused unless the holding is still unpaid; an unpaid holding of the old version is closed                                     |
| What was agreed can be proven                   | Every version, confirmation, acceptance, state change and limit decision is stored; the application cannot edit or delete them             |
| Staff see the agreement in a case               | One read returns every version with its reason, every confirmation and acceptance with the person's level and time, and every state change |
| A repeated request does nothing twice           | Every action carries an idempotency key and locks the deal while it runs                                                                   |

Limits are checked when a deal is proposed and again when its terms change. Days and months are counted by the clock in Addis Ababa. Whether monthly limits follow the Gregorian or the Ethiopian month is **[Counsel]**; the code uses the Gregorian month for now. Two deals sent at the same moment cannot both slip under one limit.

Not built yet: the plain-words text and what-happens-if table stored in the language each side saw; the step-up method, device and IP address on each acceptance (these arrive with sign-in); the downloadable agreement record with its QR code; declining a proposal; expiry of an unanswered proposal.
