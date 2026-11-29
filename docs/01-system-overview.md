# 01 · System overview

Status: draft for review · Last checked: 29 Nov 2026 · `[PRODUCT_NAME]` is a placeholder.

Claim tags used across this design pack:

- **[Confirmed]** checked against a source on the date above; the source is listed in `claims-register.md`.
- **[Verify]** the build agent must confirm it against a primary source before relying on it.
- **[Counsel]** only a licensed Ethiopian lawyer or the regulator can answer it.

---

## 1. What we are building

An **escrow infrastructure platform** for Ethiopia. A buyer's money is held with a licensed payment company and released to the seller only when the agreed conditions are met, or by a documented dispute decision.

It is one **escrow core** behind one API. Everything a person or a business touches is a client of that API:

| #   | Surface                            | Who uses it                                 | What it does                                                                            |
| --- | ---------------------------------- | ------------------------------------------- | --------------------------------------------------------------------------------------- |
| 1   | Web app (phone-first, installable) | Individuals and businesses                  | Create, accept, fund, track, release and dispute deals                                  |
| 2   | Telegram                           | Telegram buyers, sellers, channel owners    | The same web app opened inside Telegram, plus a bot for deal cards and notifications    |
| 3   | Payment links and hosted checkout  | Sellers with or without a website; shoppers | A link, QR code or "Pay with escrow" button, with the seller's branding                 |
| 4   | Developer API                      | Marketplaces, shops, business software      | REST API, webhooks, SDK, test mode and live mode                                        |
| 5   | Back-office                        | You, later your staff                       | Work queue, deal inspector, identity review, disputes, reconciliation, rules, audit log |

The platform works fully without Telegram. Telegram access in Ethiopia can be interrupted, so the web app and SMS must cover every step on their own.

## 2. Who the actors are

| Actor             | Description                                                                                             |
| ----------------- | ------------------------------------------------------------------------------------------------------- |
| Buyer             | Pays into a deal. Individual or business                                                                |
| Seller            | Delivers and gets paid. Individual or business                                                          |
| Broker / platform | A third party that brings buyer and seller together and may take a commission (a marketplace, an agent) |
| Organisation      | A business account with members, roles, API keys, branding and statements                               |
| Operator          | Back-office staff: support, identity reviewer, dispute handler, finance, compliance                     |
| Payment provider  | The licensed company that collects, holds and pays out the money                                        |
| Identity provider | Fayda national ID, for verifying individuals                                                            |

## 3. Deal types the core supports

| Type                                | Description                                                               |
| ----------------------------------- | ------------------------------------------------------------------------- |
| Single payment                      | One amount, one delivery, one release                                     |
| Milestones                          | Several stages, each with its own amount, deliverable and inspection      |
| Multi-part funding                  | Several payments fund one large deal, because wallets cap single payments |
| Commission split                    | A broker or marketplace takes an agreed share at release                  |
| In-person handover                  | Buyer gives a one-time code at handover to release the money              |
| Shipped goods                       | Delivery proof, inspection period, return flow                            |
| Services and digital goods          | Deliverable submitted in-app, inspection, release                         |
| Telegram ad placement, channel sale | Later release; each needs a technical test first (see `07-build-plan.md`) |

## 4. Design principles

1. **Customer money is always covered.** At every moment the balance at the payment provider is at least what we owe to customers. This is checked daily against the provider's own report.
2. **Payment state comes only from the provider.** Never from a screenshot, a redirect or the client.
3. **Only provable rules move money automatically.** Judgement calls, risk scores and AI output can suggest and route; a person decides.
4. **Every decision can be explained.** Each automated or human decision stores its inputs, the rule version and the actor.
5. **Nothing is edited, only added.** Money records and audit records are append-only.
6. **One operator can run it safely.** Few moving parts, hard caps at launch, a single switch to pause payouts.
7. **Clear to the user.** Every deal screen answers: where is the money now, what happens next, and by when.
8. **Local first.** Amharic and English at launch, Ethiopian and Gregorian dates, ETB, slow networks, SMS fallback.

## 5. What the system is not

- Not a wallet. Users do not keep a spendable balance; money exists only inside a deal and leaves by payout or refund.
- Not a lender. No advances against held funds.
- No crypto, stablecoins or Telegram Stars for holding or settling funds. **[Counsel]** confirm against the NBE virtual assets notice of July 2026.
- ETB only. No foreign currency.
- Not the legal owner of customer funds. The legal structure of the holding arrangement is **[Counsel]**.

## 6. Key decisions (detail in the other documents)

| Area                              | Decision                                                                                         |
| --------------------------------- | ------------------------------------------------------------------------------------------------ |
| Shape                             | Modular monolith: one API process, one worker process                                            |
| Language                          | TypeScript, Node.js LTS                                                                          |
| Database                          | PostgreSQL with a synchronous standby                                                            |
| Timers and multi-step money flows | Durable workflows stored in PostgreSQL                                                           |
| Front end                         | One React Router 8 app, rendered on the server, for web, installable app and Telegram (ADR 0003) |
| Money holder                      | A licensed payment company; one adapter first, behind an interface                               |
| Ledger                            | Own double-entry ledger in integer santim                                                        |
| Tenancy                           | Organisations isolated by database row-level security; test and live modes                       |
| Scale target                      | 30,000 people at once, with a growth path that needs no rewrite                                  |
| Team                              | One developer with AI agents; staff roles switch on later                                        |

## 7. What depends on the ground work

The build can start without these, but each one changes configuration or scope when the answer arrives:

| Open item                                                                              | Affects                                     |
| -------------------------------------------------------------------------------------- | ------------------------------------------- |
| Which payment provider is signed, and its limits, fees, refund rules and holding terms | Payment adapter, fee policy, deal size caps |
| Whether we may launch directly or only inside the NBE sandbox                          | Caps, reporting, launch date                |
| Whether production must be hosted in Ethiopia from day one                             | Hosting choice                              |
| Who may legally decide disputes                                                        | Dispute workflow and terms of service       |
| Fayda relying-party access                                                             | Identity verification flow                  |
| VAT treatment of our fee and invoice rules                                             | Fee calculation and receipts                |

## 8. Glossary

| Term              | Meaning                                                                                                             |
| ----------------- | ------------------------------------------------------------------------------------------------------------------- |
| Deal              | An agreement between a buyer and a seller that the platform protects                                                |
| Holding           | One unit of held money inside a deal. A single-payment deal has one holding; a milestone deal has one per milestone |
| Funding           | The buyer's payment(s) into a holding                                                                               |
| Release           | The decision that a holding now belongs to the seller                                                               |
| Payout            | The transfer of released money to the seller's bank or wallet                                                       |
| Refund            | The transfer of held money back to the buyer                                                                        |
| Inspection period | Time the buyer has to check the delivery before automatic release                                                   |
| Handover code     | One-time code the buyer gives the seller in person to confirm delivery                                              |
| Ledger            | The append-only accounting record of every movement of money                                                        |
| Reconciliation    | Daily proof that our ledger matches the provider's records                                                          |
| Rule set          | A versioned table of limits, fees and timers                                                                        |
| Santim            | 1/100 of a birr; all amounts are stored as whole santim                                                             |
