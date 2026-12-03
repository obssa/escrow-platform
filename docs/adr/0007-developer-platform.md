# ADR 0007: The developer platform: API keys, the public API, webhooks, the SDK and commission splits (R4)

Date: 3 Dec 2026 · Status: accepted for test mode; the items marked **[Owner]** or **[Counsel]** need the owner before live mode

R4 lets a business's own software use escrow: a shop or marketplace makes deals, follows them and is told what happens without a person at a screen (docs/01, surface 4; docs/02, section 8). It is built on the simulated provider, in test mode only, like R3. Live keys cannot be made until live mode exists, which waits for the provider's answers and the owner (R2).

## 1. API keys

| Part      | Design                                                                                                                                                                                                                                                                                                                                  |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Whose     | An organisation's, never a person's. A key acts for its organisation as a member would, with the scopes it was given, and is named in every record it leaves (`esk_test_…a1b2`, with who made it).                                                                                                                                      |
| Who makes | Owners, admins and developers (the developer role exists for this, ADR 0006), with step-up (docs/04). The key is shown once.                                                                                                                                                                                                            |
| Its form  | `esk_test_` and 32 random bytes in base64url: a recognisable prefix so a leaked key can be found by secret scanners (docs/04). `esk_live_` is refused until live mode exists.                                                                                                                                                           |
| Stored    | Only its SHA-256 (the key is random and long, so a fast hash is enough; no password hashing), its last four characters, its scopes, who made it and when, when it was last used, and when it was revoked. Never the key.                                                                                                                |
| Scopes    | `deals.read`, `deals.write` (make, deliver, cancel), `links.read`, `links.write`, `statements.read`, `webhooks.manage`. Each route that takes a key names its scope; the member permissions of ADR 0006 still apply on top (a key never does more than its maker's role allowed when it was made, and loses what the role later loses). |
| Revoked   | At once, by owners, admins and developers; a revoked key answers 401 like an unknown one, and is never brought back. A key acts as its maker may: when the maker leaves the organisation, or loses the role a scope needs, the key stops doing it with them. It stays listed, with its maker, to be revoked and replaced.               |
| Limits    | Per key, per minute, as for addresses (docs/02, section 9), with `RateLimit` headers. **[Verify]** the current IETF rate-limit header draft before building.                                                                                                                                                                            |
| Never     | A key cannot sign in, change members, roles, payout accounts or keys, accept terms as a buyer, or pay. Those stay with people.                                                                                                                                                                                                          |

## 2. The public API

- The same routes the web app uses, under `/v1`, with `Authorization: Bearer esk_test_…` as a third way in beside the session and the test header. No private shortcut, no second copy (docs/02, section 8).
- A route takes a key only when it says so (`apiKey: <scope>`), as a route takes acting for an organisation (`actsFor`). The HTTP isolation test (R3 gate) is extended: every key route, tried with another organisation's key, answers 404.
- Idempotency keys on every POST (already), RFC 9457 problems (already), cursor pagination on every list (organisation deals have it; links, keys, endpoints and deliveries get it).
- OpenAPI 3.1 is generated from the Zod contracts (already, `GET /v1/openapi.json`); the key routes and scopes are marked in it.

## 3. Webhooks out

Following Standard Webhooks 1.0.0 (claims register S4):

| Part      | Design                                                                                                                                                                                                                                                                                                                        |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Endpoints | An organisation registers https addresses (`webhook_endpoints`), each with the event types it wants and its own secret (`whsec_` and 32 random bytes, shown once, stored encrypted with a key from the environment, rotatable with both secrets signing for a day).                                                           |
| Events    | From what the deal already records: `deal.agreed`, `deal.funded`, `deal.delivered`, `deal.released`, `deal.cancelled`, `deal.disputed`, `deal.dispute_decided`, `payout.sent`, `payout.paid`, `refund.paid`. Thin payloads: `type`, `timestamp`, and `data` with the ids and state; the receiver reads the rest with its key. |
| Sending   | Through the outbox, by the worker: headers `webhook-id` (the same on every retry, so the receiver can drop repeats), `webhook-timestamp`, `webhook-signature: v1,<base64 HMAC-SHA256 of id.timestamp.body>`. The body is sent byte for byte as signed.                                                                        |
| Retries   | The spec's example schedule: at once, 5 s, 5 min, 30 min, 2 h, 5 h, 10 h, 14 h, 20 h, 24 h, with jitter. Any 2xx is success; a redirect is a failure (never followed); 410 switches the endpoint off; 429, 502 and 504 slow it down. A 15-second timeout.                                                                     |
| Log       | Every attempt kept (status, time taken, never the response body beyond 1 KB), shown to the organisation, with a resend.                                                                                                                                                                                                       |
| Safety    | Only https on port 443, to a name that resolves only to public addresses, checked at registration and again on every send (no private, loopback, link-local or metadata addresses; docs/04, OWASP API7:2023). A webhook never carries personal data beyond what the organisation's own deal holds.                            |

## 4. The SDK

`packages/sdk-js`: a typed client generated from the OpenAPI document, pinned to `/v1`, with an idempotency key made for every POST, and `verifyWebhook(secret, headers, rawBody)` that checks the signature and a five-minute timestamp window (the spec leaves the window to the receiver). No dependencies beyond the platform's `fetch` and `crypto`. Published to npm only with the owner's go-ahead **[Owner]**.

## 5. Commission splits

A broker or marketplace takes an agreed share at release (docs/01). As designed:

- The commission is a term of the deal, shown in the terms and the plain-words summary, confirmed by both sides like the price, and fixed with them (docs/08). It names who receives it (an organisation) and its amount, in santim; the seller's payout is the rest.
- It is paid only on release, from the seller's side, split by the ledger with largest remainder (docs/03); a refund to the buyer carries no commission.
- The receiving organisation is paid as any payee, with its own payout wait.

Open before it is built, for the owner: **[Owner]** whether commission is offered at launch at all; any cap; whether our fee is charged on the commission; **[Counsel]** whether taking commission through escrow needs a licence of its own, and the VAT on it. Until answered, commission is built last in R4 and stays off behind a rule.

## 6. Test mode

Everything in R4 exists in test mode only: test keys, test deals on the simulator, webhooks fired by the simulated provider's events. A test key can never reach a live deal: the mode is part of the key and checked with the organisation's.

## 7. The gate

R4's gate (docs/07): contract tests (every response the API sends matches the OpenAPI document; the SDK, run against the real API in CI, makes and follows a deal and verifies a webhook) and the API security checklist (OWASP API Security Top 10, 2023, item by item, recorded in `docs/money-review.md` with what answers each).

## 8. Not in R4

OAuth client credentials for larger partners (later, docs/04); live keys; an API checkout session beyond the payment link; Telegram (R5).

## 9. How it is built

- **Step 2** (keys): `app.api_keys` (migration 0060) with row-level security like the organisation's other tables; found before any organisation is known through one definer function returning only the key's id, organisation, maker and scopes (`app.api_key_for`), its use noted at most once a minute. `organisations/api-keys.ts` makes, lists and revokes keys (permission `keys.manage`: owners, admins, developers) and finds a request's key. In `http/server.ts` a route takes a key only if it names a scope (`apiKey`); the key acts as its maker for its own organisation, an organisation in the path or header must be its own, step-up is not asked again, and each key has its own limit per minute. Routes that take no key answer `NOT_FOR_API_KEYS`. To begin with, three reads take one; step 3 adds the rest.
- **Step 3** (routes): seventeen routes take a key, each naming its scope: `deals.read` (a deal, the organisation's deals and dashboard), `deals.write` (make a deal as the seller, confirm and accept its terms, change them, cancel one not paid, deliver, enter the handover code), `links.read` and `links.write` (the payment links), `statements.read` (the statement and its exports). None that only a person may do: paying, accepting delivery as the buyer, answering a request to cancel or an offer in a dispute, members, keys, payout accounts. A key's idempotency keys are its own, apart from its maker's. The R3 gate's HTTP test tries another organisation's key on every one of them (#142).
- **Step 3, lists**: links and keys come fifty at a time, newest first, with `after` the previous page's `next` (the last row's time and id), as the organisation's deals do; one link is read by its id. The exports' history stays the newest fifty (#143).
- **After the sixty-fifth review** (#144): the key a request came with is checked again inside the transaction that acts, under `FOR SHARE`, so a key revoked a moment ago does nothing more; then it is named for that transaction (`app.api_key`), and the records of who acted take it from there: deal events, agreement evidence, payment links and their versions, and exports carry `api_key_id` beside the maker. A key's idempotency keys are its own on every route, links and exports included. Removing a member revokes the keys they made. A route that takes a key and acts for no organisation outside `/v1/orgs/:id/` stops the service from starting. All list times are written in whole milliseconds (`TS`), which the pages' places rely on.
- **Known, for later**: the limit per key is kept in each process's memory, so several processes allow that many times the limit, and no `RateLimit` headers are sent yet; both come with the shared limiter of R6. A key with `links.write` changes a link's terms without the PIN asked of a person: a leaked key can change a public link's price, never where money goes. **[Owner]** to confirm this trade-off.
- **Step 4, endpoints** (#145): `app.webhook_endpoints` (migration 0062, row-level security like the organisation's other tables): an https address by name, its events, its secret sealed with AES-256-GCM under a key derived from `WEBHOOK_SECRETS_KEY` (the endpoint's id bound in), at most ten switched on per organisation. Registered, listed, rotated (the secret before signs beside the new one for a day) and switched off for good by owners, admins and developers, or a key with `webhooks.manage`; registering and rotating ask a person for the PIN again. The address must be https on port 443, a name with a dot (not an address, `localhost`, `.local` or `.internal`), and every address the name leads to now must be public (`platform/public-address.ts`: private, loopback, link-local and metadata, carrier, documentation, multicast and reserved ranges refused, in both families). Without `WEBHOOK_SECRETS_KEY` none is registered (`WEBHOOKS_UNAVAILABLE`). Sending comes in the next part.
