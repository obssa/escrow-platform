# Escrow platform

An escrow infrastructure platform for Ethiopia. A buyer's money is held with a licensed payment provider and released to the seller only when the agreed conditions are met, or by a documented dispute decision.

One escrow core behind one API, with five surfaces: a standalone web app, Telegram, payment links and hosted checkout, a developer API, and a back-office.

> **Status: design stage.** There is no product code yet and nothing here handles real money. The product name is a placeholder.

## Clickable design prototype

**https://obssa.github.io/escrow-platform/**

Every screen with sample data, in English and Amharic, light and dark, on phone and desktop. It deploys automatically from `main` after all checks pass.

## Design pack

| Document                                                                   | Contents                                                                        |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| [01 System overview](docs/01-system-overview.md)                           | What the system is, surfaces, deal types, principles                            |
| [02 Architecture](docs/02-architecture.md)                                 | Modules, request flow, data, scale design for 30,000 people at once, deployment |
| [03 Deals and money](docs/03-domain-and-money.md)                          | Ledger, state machines, what may move money automatically                       |
| [04 Security and standards](docs/04-security-and-standards.md)             | Threats and controls, sign-in, data protection, standards                       |
| [05 UX and visual design](docs/05-ux-design.md)                            | Principles, tokens, components, screens                                         |
| [06 Engineering practices](docs/06-engineering-practices.md)               | Workflow, CI/CD, testing, code rules                                            |
| [07 Build plan](docs/07-build-plan.md)                                     | Releases, gates, risks                                                          |
| [08 The agreement and its terms](docs/08-agreement-and-terms.md)           | How terms are written, shown, accepted, changed and kept as evidence            |
| [Claims register](docs/claims-register.md)                                 | Every legal and technical claim with its status and source                      |
| [Questions for the payment company](docs/questions-for-payment-company.md) | What the system needs answered by the provider                                  |

## Run it locally

Requires Node 24 and, for anything beyond the prototype, Docker.

```
corepack enable
pnpm install
pnpm serve:prototype     # the clickable design prototype at http://127.0.0.1:4173
pnpm lint
pnpm typecheck
pnpm test                # every unit and database test; starts a PostgreSQL in Docker
pnpm test:prototype      # browser tests; on Windows set PW_CHANNEL=msedge to use installed Edge
```

### The sandbox: the real service with a simulated payment provider

Test mode runs the real API, worker, database and ledger. Only the payment provider and the people are made up. No real money can be involved.

```
copy .env.example .env   # on macOS or Linux: cp .env.example .env
pnpm sandbox:db          # start PostgreSQL in Docker, on 127.0.0.1:54329
pnpm sandbox             # start the service on http://127.0.0.1:8080 (leave it running)
pnpm sandbox:demo        # in a second terminal: run one whole deal and print each step
pnpm sandbox:web         # in another terminal: the web app at http://localhost:5173
```

- In the web app, sign in with any name, start a deal, then sign in with the other name in a second browser (or a private window) to play the other side.
- The API description is at `http://127.0.0.1:8080/openapi.json`.
- In the local sandbox (`INSECURE_LOCAL_SANDBOX=1`, set in `.env.example`) a request says who it is from with a header: `X-Test-User: any_name` for a customer, `X-Test-Staff: any_name:finance` for staff. Any well-formed name is a verified person. This is not security; it exists so the flows can be tried on your own computer. The API, the web app and the back office each refuse the setting unless they listen on this computer only with no proxy in front, and the service refuses it in live mode. Without it, staff are invited with `pnpm --filter @escrow/api staff:invite` and sign in with their passkey. Customers sign in by SMS code, and test mode has no real SMS sender yet: its codes are kept in memory and readable only in the local sandbox, so a test-mode service others can reach has no customer sign-in until an SMS provider is chosen (an owner decision, ADR 0005). With it on, the API also answers only requests whose `Host` is this computer, so a proxy or tunnel in front of it, or a web page that points its own name at this computer, gets `NOT_LOCAL`. If your `.env` was copied before this setting existed, add `INSECURE_LOCAL_SANDBOX=1` to it to keep the name sign-in and `pnpm sandbox:demo`.
- `POST /v1/test/payments/{id}/pay` plays the buyer paying at the provider. There are also `/pay-amount` and `/fail`.
- Stop the database with `docker compose -f infra/local/compose.yaml stop`. Add `down -v` instead of `stop` to delete its data.

## Repository layout

```
apps/api/           The API and background worker
apps/web/           The customer web app (React Router 8, rendered on the server)
packages/domain/    Money, state machines, rules and fees (pure logic)
packages/ledger/    Double-entry ledger on PostgreSQL
packages/payments/  Payment provider interface and simulator
prototype/          Clickable design prototype and design tokens
infra/local/        Local database for development
docs/               Design pack and decision records
tests/              Browser tests for the prototype
scripts/            Small Node scripts
.github/            CI/CD pipeline
```

## Licence

All rights reserved. No licence is granted to use, copy or distribute this code.
