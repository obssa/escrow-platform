# ADR 0006: Organisations, payment links, hosted checkout and statements (R3)

Date: 1 Dec 2026 · Status: accepted for test mode; the items marked **[Owner]** or **[Counsel]** need the owner before live mode

R3 lets a business sell through escrow: an organisation with members and roles, links and QR codes that open a pay-with-escrow page, and statements for its accountant (docs/01, surface 3; docs/05, Business and Hosted checkout). It is built on the simulated provider while R2 waits for the payment company. The public API, API keys, webhooks and the "Pay with escrow" button for shops are R4.

## 1. An organisation is a party

An organisation has its own id (a UUID) and takes part in a deal the way a person does: as the seller (and later the buyer). Its members act for it, each within their role. The deal keeps which organisation it belongs to (`deals.organisation_id`), so its dashboard, statements and isolation all key on one column.

| Part           | Design                                                                                                                                                                                                                                                                                                               |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Organisation   | Name, mode (test or live), the time made, who made it. Live organisations need a business verification (trade licence, TIN, the people behind it) **[Counsel]**, which is not designed yet: until then organisations exist in test mode only                                                                         |
| Members        | People with an account, each with one role: owner, admin, finance, developer, viewer (docs/04). At least one owner at all times. Joining is by a one-time invitation an owner or admin makes, accepted by the person signed in; only its hash is kept                                                                |
| What roles may | Owner: everything, members included. Admin: deals, links, members other than owners. Finance: statements and exports, payout account. Developer: R4 keys and webhooks (nothing yet). Viewer: reads only. A table in `organisations/roles.ts` is the one place this lives, as staff permissions are in `http/auth.ts` |
| Acting for it  | A member acts for the organisation in a deal through its own routes; the deal sees the organisation as the party. Money actions still ask the member's own step-up (ADR 0005). A member leaving or losing a role takes effect on their next request                                                                  |
| Payouts        | To the organisation's own verified account (sandbox stub as for people). The new-device wait (docs/04, threat 3) holds an organisation's payouts when any member who may change its payout account trusted a new device or added a passkey lately                                                                    |

## 2. Tenant isolation

docs/02 asks for row-level security on every table that carries an `organisation_id`, so a mistake in one query cannot show one organisation another's data (docs/04, threat 8).

- Each transaction that acts for an organisation sets `app.tenant` to the organisation's id for that transaction only (`set_config(..., true)`, the same as `SET LOCAL`), right after `BEGIN`, as a query with a parameter (it works through PgBouncer in transaction mode, as the idle limit does). One helper does this (`transactFor`); organisation routes use only it. A connection whose transaction could not be rolled back is thrown away, never given back with the setting on it.
- Policies on the organisation's own tables (members, invitations, payment links, exports): a row is visible only when `app.tenant` is its organisation, or `'*'`, which system work (the worker, staff) sets on purpose. Unset, nothing is visible: these fail closed.
- Policy on deals and what hangs off them: in an organisation's transaction, only that organisation's deals; with `app.tenant` unset (a person's own requests, where `asParty` already decides who sees a deal) or `'*'`, every deal. A person who buys from an organisation must still see their deal.
- What anyone may see of a payment link before signing in (its seller's name, the terms) is read through one `SECURITY DEFINER` function by the link's public code, returning only those fields.
- Tests try to cross tenants on every organisation route and directly in SQL, and the gate for R3 is that none succeeds.

## 3. Payment links and hosted checkout

| Part                   | Design                                                                                                                                                                                                                                                                                                               |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A link                 | Terms the organisation fixes once (what is sold, its condition, price, fee payer, delivery, checking time, acceptance points, return rule), a public code of 10 random characters, an optional limit on how many may buy and an end date. Disabling it stops new deals; deals already made carry on                  |
| The seller agreed once | Making the link is the organisation's acceptance of those terms (recorded with the member and the time, with the link's version). Changing the terms makes a new version; a deal keeps the version it was made from                                                                                                  |
| Buying                 | The buyer opens `/l/<code>` in the web app (or scans its QR code), reads the terms in plain words, signs in, confirms each key point and accepts: a deal is made from the link with the organisation as seller, already agreed, and goes straight to payment. No guest checkout: a buyer is a person with an account |
| QR code                | Drawn by the web app as SVG from the link's address. A small pinned library or our own encoder, chosen when built                                                                                                                                                                                                    |
| Checkout button        | For a shop with no API, an HTML snippet that links to the payment link. The API-driven button is R4                                                                                                                                                                                                                  |

## 4. Statements and exports

An organisation's finance, admin or owner downloads a statement for a period: every deal in it with its state and amounts, and every movement of its money from the ledger (held, released, paid out, refunded, fees and VAT), with totals that match the ledger. CSV first, made on request from the read side; each export is recorded (who, when, which period), since exports are an insider risk (docs/04). Personal details of buyers in a statement are limited to what the organisation already sees in the deal.

## 5. Not in R3

The public API and keys, webhooks, the API checkout button, commission splits (R4); organisations buying; any amount links ("buyer enters the price"); branding beyond the name; live business verification **[Counsel]**.
