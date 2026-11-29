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

Requires Node 24.

```
corepack enable
pnpm install
pnpm serve:prototype     # http://127.0.0.1:4173
pnpm lint
pnpm test:prototype      # on Windows: set PW_CHANNEL=msedge to use installed Edge
```

## Repository layout

```
prototype/   Clickable design prototype and design tokens
docs/        Design pack
tests/       Browser tests for the prototype
scripts/     Small Node scripts
.github/     CI/CD pipeline
```

## Licence

All rights reserved. No licence is granted to use, copy or distribute this code.
