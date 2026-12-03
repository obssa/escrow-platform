# @escrow/sdk

A client for the escrow API with an organisation's API key, and webhook verification. Test mode only for now; not
published until the owner decides (ADR 0007, section 4).

```ts
import { Escrow, verifyWebhook } from "@escrow/sdk";

const escrow = new Escrow({ apiKey: process.env.ESCROW_API_KEY, organisationId: "…", baseUrl: "https://…" });

// A deal the organisation sells. The idempotency key makes a retry after a lost answer safe.
const deal = await escrow.deals.create({ counterpartyId: "…", terms }, { idempotencyKey: order.id });

// A webhook: check the raw body before parsing it. Then read the deal itself before acting on it: a webhook says that
// something happened, the API says what is true now.
const event = verifyWebhook(process.env.ESCROW_WEBHOOK_SECRET, request.headers, rawBody);
if (event.type === "deal.funded") {
  const deal = await escrow.deals.get(String(event.data.dealId));
  /* … */
}
```

- Every method is one API route that takes a key; `ROUTES` lists them with the scope each needs. The API's tests check
  that list against the API itself.
- A refusal is an `EscrowError` with the API's `status`, `code` and problem details. A request that got no answer at all
  is sent once more under the same idempotency key; pass your own key (an order's id) to keep your own retries safe too.
- A webhook secret is rotated by a person in the web app, with the PIN: never with a key.
- Amounts are whole santim as strings (`{ amount: "650000", currency: "ETB" }`), never floating-point numbers.
- `verifyWebhook` follows Standard Webhooks 1.0.0: any one of the signatures in `webhook-signature` may match (two while
  a secret is rotated), and a message more than five minutes old or new is refused. Drop repeats by `webhook-id`.
