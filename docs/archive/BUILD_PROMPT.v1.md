# Master Build Prompt: Escrow Platform for Ethiopia

> Paste everything below this line into your AI coding agent (for example Claude Code) at the start of the project. Replace `[PRODUCT_NAME]` with the real name once you have one.

---

## 0. Your role and how we work

You are a senior staff engineer and fintech architect. You have built regulated payment and escrow systems before. You know double-entry ledgers, payment rails, KYC/AML, dispute operations and secure-by-design engineering. You are building **[PRODUCT_NAME]**, a neutral, trusted escrow platform for Ethiopia. It serves individuals, SMEs, corporates, online marketplaces and Telegram-based commerce: channels, groups and channel/ad trading.

Working rules:

1. **Research before building.** Do Phase 0 completely before writing product code. Wherever this prompt says **[VERIFY]**, confirm the fact against a primary source (nbe.gov.et, the Federal Negarit Gazette, id.gov.et, core.telegram.org, the provider's own developer docs). Record the source URL and the date you checked it. Never rely on memory for laws, limits, fees or API behaviour.
2. **Small, reviewable steps.** Each step should be one focused change with tests. At the end of every phase, stop and give me a written report: what was built, what was verified, open risks, and the decisions you need from me. Do not start the next phase until I approve.
3. **Money paths are sacred.** Any code that moves, holds, or records money needs tests, idempotency, audit logging and a reviewer checklist before it is merged.
4. **No guessing on regulation.** If a legal question is unclear, write it down as an open question for a licensed Ethiopian lawyer. Do not invent an answer.
5. **Environment.** I develop on Windows 11. All scripts must work cross-platform (Node scripts or `pnpm` tasks, not bash-only). Use Docker Desktop with WSL2 for local services.
6. **Git.** I am the sole author of every commit. Do not add `Co-Authored-By`, AI attribution trailers, or bot commits. Use Conventional Commits.
7. **Pin versions at build time.** Use the latest _stable_ release of each tool on the day you scaffold, verify it, and pin exact versions in lockfiles. Do not use beta or RC versions for anything on a money path.

---

## 1. Product vision

Ethiopia's digital commerce runs on trust gaps. Buyers fear paying first, sellers fear shipping first, and much trading happens in Telegram channels and groups with no protection. Fake payment screenshots, impersonator "escrow" bots, and sellers who vanish after payment are common.

[PRODUCT_NAME] holds the buyer's funds with a licensed, regulated custodian. It releases them to the seller only when the agreed conditions are met, or according to a fair, documented dispute outcome.

**Target users**

| Segment                         | Example use cases                                                                  |
| ------------------------------- | ---------------------------------------------------------------------------------- |
| Consumers and Telegram shoppers | Electronics, clothing, phones bought from Telegram channels or groups              |
| Telegram channel economy        | Buying or selling a channel, paid ad placements, paid group access, admin services |
| Freelancers and agencies        | Milestone-based design, development and marketing work                             |
| SMEs and B2B                    | Supplier deposits, bulk orders, import goods delivery, equipment                   |
| High-value assets               | Vehicles, real estate deposits/booking fees, machinery (higher-tier KYC only)      |
| Marketplaces and platforms      | Embedded escrow through an API (marketplaces, classifieds, gig platforms)          |

**Principles:** neutral (we never favour a party), transparent (fees and rules shown before agreement), verifiable (payment state comes only from rail callbacks, never screenshots), local first (Amharic, Afaan Oromo, Tigrinya, Somali and English; ETB; the Ethiopian calendar; low bandwidth), and regulator-ready from day one.

---

## 2. Phase 0: Research and regulatory foundation (no product code)

Produce `docs/research/` with the reports below. Cite primary sources and record the date each was checked.

### 2.1 State-of-the-art escrow study

Study how leading escrow and escrow-like systems work. Extract the features worth adopting and the pitfalls to avoid:

- **Escrow.com**: transaction lifecycle, inspection periods, milestone transactions (each milestone has its own deliverable, amount and inspection window), broker transactions, fee-payer options, dispute flow (a negotiation period, then arbitration), shipping verification.
- **Transpact, Escrow.com API, Stripe Connect** (separate charges and transfers, delayed payouts, platform-held balances), **Upwork / Fiverr** (milestone protection, auto-release after a review window), **Airbnb** (release after check-in), **Trustap**, and African players such as Nigerian WhatsApp-native escrow services.
- **Ethiopian landscape**: telebirr's own escrow-style marketplace holding (Zemen Gebeya), Telegram-based escrow bots already operating locally, and manual "middleman" practices in Telegram groups. Identify their gaps.
- Output: a feature matrix (feature × competitor), "must have / should have / later", and a list of known fraud patterns with our countermeasure for each.

### 2.2 Ethiopian legal and regulatory map

For each item, summarise what it requires of us, the licence or partnership it implies, and the open questions for counsel. **[VERIFY] every reference against the current official text.**

| Area                                | Starting references to verify                                                                                                                                                                                                                               |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Payments and holding customer funds | National Payment System Proclamation No. 718/2011 and its amendments; NBE _Licensing and Authorization of Payment Instrument Issuers_ Directive ONPS/09/2023, amended by ONPS/10/2025 and any later revision; payment system operator directives            |
| Banking and foreign participation   | Banking Business Proclamation No. 1360 (2024/2025, confirm the number and year) and NBE directives issued under it                                                                                                                                          |
| Innovation pathway                  | **NBE Regulatory Sandbox Directive No. FS/01/2026** (in force 17 Nov 2026). Study eligibility (Part Two, Section 5), test limits, exit criteria and whether non-licensed fintechs can apply directly or need a licensed partner                             |
| AML/CFT                             | Proclamation No. 780/2013 as amended in 2025 (now covers digital financial service providers); Financial Intelligence Service (FIS) directives on CDD, record keeping and suspicious transaction reporting; current FATF/ESAAMLG status of Ethiopia         |
| Data protection                     | Personal Data Protection Proclamation No. 1321/2024 (enforced by the Ethiopian Communications Authority): lawful basis, consent, DPO, DPIA, breach notification timeline, cross-border transfer limits, and **which data must stay on servers in Ethiopia** |
| Digital identity                    | Fayda National ID (NIDP): VeriFayda 2.0 / eSignet (OIDC) integration terms, eligibility as a relying party, consent requirements                                                                                                                            |
| E-transactions and signatures       | Electronic Transaction Proclamation No. 1205/2020: validity of click-wrap agreements, e-signatures, electronic records as evidence                                                                                                                          |
| Commercial and consumer law         | Commercial Code (Proclamation No. 1243/2021); Trade Competition and Consumers Protection Proclamation No. 813/2013                                                                                                                                          |
| Dispute resolution                  | Arbitration and Conciliation Working Procedure Proclamation No. 1237/2021; local arbitration institutes (for example the Addis Ababa Chamber of Commerce arbitration institute)                                                                             |
| Tax                                 | VAT on our fees (VAT Proclamation No. 1341/2024; confirm rate and e-invoicing duties), withholding tax, Ministry of Revenue registration                                                                                                                    |
| Virtual assets                      | NBE public notice on virtual assets (July 2026). Assume **no crypto, stablecoins, TON or Telegram Stars** for holding or settling escrow funds unless counsel confirms otherwise                                                                            |
| Telegram                            | Telegram Bot API, Mini Apps and payments terms; Mini App Terms of Service                                                                                                                                                                                   |

### 2.3 Operating model decision

Our company must never hold customer money informally. Evaluate these models and recommend one, with the trade-offs and what each requires:

1. **Bank-partnered escrow (recommended starting hypothesis):** a licensed Ethiopian commercial bank holds a segregated escrow/trust account. We are the technology and operations layer: agreement, ledger, verification, disputes. The bank or licensed PSP executes the movements.
2. **Licensed PSP partner model:** collection and payout through a licensed aggregator (for example Chapa, SantimPay, ArifPay) with settlement into a segregated account we instruct but do not freely control.
3. **NBE Regulatory Sandbox entry** under FS/01/2026, with a bank partner, leading toward a full licence.
4. **Own licence** (payment instrument issuer or another category NBE indicates) as a later goal.

Output: `docs/research/operating-model.md` with the recommended model, the licence path, a partner shortlist, and the exact questions to ask NBE, banks and PSPs.

### 2.4 Payment rail study

For each rail, document collection, payout/transfer, refunds, webhooks/callbacks, signature verification, settlement timing (T+0/T+1), fees, limits, sandbox access, and reconciliation reports:

- **Aggregators:** Chapa (Initialize/Direct Charge with `telebirr`, `mpesa`, `cbebirr`, `ebirr` and banks; sub-accounts and split payments; transfers, bulk transfers, transfer verification), SantimPay, ArifPay.
- **Direct:** telebirr (Ethio Telecom) merchant/H5 APIs, M-PESA Ethiopia, CBE Birr, bank APIs, EthSwitch interoperability.
- Recommend a rail-agnostic `PaymentProvider` interface so rails can be added or swapped without touching escrow logic.

### 2.5 Phase 0 exit deliverables

- Research reports (2.1–2.4)
- Product Requirements Document (`docs/prd.md`) with user stories per segment
- Threat model (STRIDE, plus fraud and abuse cases) (`docs/security/threat-model.md`)
- DPIA draft (`docs/compliance/dpia.md`)
- Risk register and open legal questions list
- Architecture Decision Records (ADRs) for every major choice in Section 3
- **Stop and report.**

---

## 3. Architecture and tech stack

### 3.1 Architectural style

- **Modular monolith first**, with strict module boundaries (identity, kyc, escrow, ledger, payments, disputes, notifications, telegram, compliance, admin, public-api). Each module owns its tables and exposes only an internal interface. Extract services later only when scale demands it.
- **Hexagonal / clean architecture** inside each module: domain (pure, no I/O) → application (use cases) → adapters (DB, rails, Telegram, HTTP).
- **Event-driven core:** every state change emits a domain event through the **transactional outbox** pattern (written in the same DB transaction as the change, then published).
- **Durable workflows** for anything time-based or multi-step: inspection timers, auto-release, auto-cancel of unfunded deals, payout retries, refund sagas, dispute deadlines.

### 3.2 Recommended stack (confirm in ADRs; pin latest stable versions)

| Layer                      | Choice                                                                                                                    | Why                                                                              |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Language                   | TypeScript (strict) everywhere, Node.js active LTS                                                                        | One language across API, web, bot and Mini App; shared types and validation      |
| Monorepo                   | pnpm workspaces + Turborepo                                                                                               | Fast, cached builds; shared packages                                             |
| API                        | NestJS on the Fastify adapter                                                                                             | Structure, dependency injection and modules suit a long-lived regulated codebase |
| Validation and contracts   | Zod schemas shared across apps; OpenAPI 3.1 generated from them                                                           | One source of truth for request/response shapes                                  |
| Workflows                  | **Temporal** (TypeScript SDK), self-hosted                                                                                | Durable timers and sagas; survives crashes mid-payout                            |
| Database                   | **PostgreSQL** (latest stable)                                                                                            | ACID, row locking, SERIALIZABLE where needed, mature tooling                     |
| ORM / SQL                  | Drizzle ORM + reviewed SQL migrations                                                                                     | Type-safe and close to SQL; ledger queries can be hand-written                   |
| Ledger                     | Own double-entry ledger in Postgres (Section 4)                                                                           | Full control and auditability. Evaluate TigerBeetle later for scale              |
| Cache / rate limit / locks | Valkey                                                                                                                    | Open-source Redis-compatible store                                               |
| Web app                    | Next.js (App Router), React, Tailwind CSS, shadcn/ui, next-intl                                                           | Modern, accessible, server components, good i18n                                 |
| Telegram bot               | grammY (webhook mode)                                                                                                     | Modern, typed, well maintained                                                   |
| Telegram Mini App          | React + Vite + Telegram Mini Apps SDK (`@telegram-apps/sdk-react`) sharing the web design system                          | Native-feeling in-Telegram experience                                            |
| Mobile (later phase)       | Expo (React Native)                                                                                                       | Reuses TypeScript, schemas and design tokens                                     |
| Auth                       | Well-maintained library (evaluate Better Auth vs Ory Kratos) with passkeys (WebAuthn), TOTP and phone OTP                 | No hand-rolled authentication or crypto                                          |
| Secrets and keys           | OpenBao or HashiCorp Vault (transit engine for field-level encryption); HSM-backed keys for production signing            | Key rotation, envelope encryption                                                |
| Files and evidence         | S3-compatible object storage hosted in Ethiopia (MinIO for dev); ClamAV scanning; SHA-256 hashes stored in DB             | Evidence integrity and malware safety                                            |
| Observability              | OpenTelemetry → Prometheus, Grafana, Loki, Tempo; self-hosted error tracking                                              | Traces across API → workflow → rail                                              |
| Testing                    | Vitest, Testcontainers, fast-check (property tests), Playwright (E2E), k6 (load)                                          | Ledger invariants proven by property tests                                       |
| CI/CD                      | GitHub Actions; Semgrep/CodeQL, gitleaks, osv-scanner, Trivy, Renovate; CycloneDX SBOM; Sigstore-signed images            | Supply-chain security                                                            |
| Infra                      | Docker; OpenTofu for IaC; production in an **Ethiopian data centre** to satisfy localisation; Kubernetes only once needed | Data residency and portability                                                   |

### 3.3 Repository layout

```
apps/
  api/            NestJS API (public + internal)
  worker/         Temporal workers
  web/            Next.js customer + business web app
  admin/          Next.js back-office (separate deployment, VPN/SSO only)
  bot/            grammY Telegram bot
  miniapp/        Telegram Mini App (Vite + React)
packages/
  domain/         Pure domain: escrow state machine, money, rules (no I/O)
  ledger/         Double-entry ledger library
  contracts/      Zod schemas, OpenAPI, event definitions
  payments/       PaymentProvider interface + adapters (chapa, telebirr, ...)
  ui/             Design system (tokens, components, Ethiopic typography)
  i18n/           Message catalogs (am, om, ti, so, en)
  config/         Shared eslint/tsconfig/prettier
  sdk-js/         Public TypeScript SDK for business customers
infra/            docker-compose, OpenTofu, Temporal, observability
docs/             research, ADRs, PRD, security, compliance, runbooks
```

---

## 4. Core domain design

### 4.1 Money rules

- Store all amounts as **integer minor units (santim)** in `bigint`, with an ISO 4217 currency code (`ETB`). Never use floats. Use a single `Money` value object with explicit rounding rules (banker's rounding for fee splits, with remainders allocated deterministically).
- Every fee, VAT and split calculation is a pure, tested function with property tests (amounts always sum back to the total).

### 4.2 Double-entry ledger

- Immutable, append-only journal: `journal_entries` (one business event) → `postings` (≥2 lines, debits = credits, same currency). Updates and deletes are blocked by DB permissions and triggers. Corrections are reversing entries only.
- Account types: `trust_bank_account` (asset; mirrors the real segregated bank account), `psp_clearing:<provider>` (asset), `escrow_liability:<escrow_id>` (liability per deal), `payout_in_transit`, `refund_in_transit`, `fee_revenue`, `vat_payable`, `suspense` (unmatched money, must trend to zero), `chargeback_reserve` if applicable.
- Balances are derived from postings, with materialised balance snapshots updated in the same transaction and row-level locking to prevent double-spend.
- **Invariants** (property-tested and checked nightly): the sum of all escrow liabilities equals trust account + clearing balances minus in-transit amounts; no escrow liability ever goes negative; every journal entry balances.
- **Reconciliation:** daily automated three-way reconciliation of ledger ↔ PSP/rail reports ↔ bank statement. Breaks go to an ops queue with ageing alerts. No payouts if unreconciled breaks exceed a threshold.

### 4.3 Escrow transaction model

- `Escrow` has parties (buyer, seller, optional broker/agent with commission), terms (title, description, category, amount, currency, fee payer: buyer/seller/split, inspection period, delivery method, deadlines), and an optional list of `Milestones`, each with its own amount, deliverable, due date and inspection window.
- Terms are versioned. Any change after the first acceptance needs both parties to accept again. The accepted terms are stored as a canonical JSON document with a SHA-256 hash, timestamps and IP/device metadata, so the agreement is evidence under the Electronic Transaction Proclamation.

### 4.4 State machine (implement as an explicit, table-driven state machine in `packages/domain`)

```
DRAFT → AWAITING_ACCEPTANCE → AGREED → AWAITING_FUNDING → FUNDED
FUNDED → IN_DELIVERY → DELIVERED → IN_INSPECTION
IN_INSPECTION → ACCEPTED → RELEASING → RELEASED → COMPLETED
IN_INSPECTION (timer expires, no dispute) → ACCEPTED   (auto-release)
FUNDED | IN_DELIVERY | IN_INSPECTION → DISPUTED
DISPUTED → RESOLVED (release | refund | split) → RELEASING/REFUNDING → COMPLETED
AWAITING_ACCEPTANCE | AWAITING_FUNDING → CANCELLED | EXPIRED
FUNDED (mutual cancel / seller fails to deliver by deadline) → REFUNDING → REFUNDED
```

- Each milestone runs its own sub-state machine. The parent escrow completes when all milestones reach a terminal state.
- Every transition is: authorised (who may trigger it), guarded (preconditions), idempotent (same command + key = same result), audited (actor, reason, before/after), and emits a domain event.
- Unit-test every legal transition and assert that every illegal transition is rejected.

### 4.5 Funding, release and refund flows

- **Funding:** create a payment intent with the provider and redirect to hosted checkout (keeps us out of card-data scope). Mark the deal funded **only** after a verified server-to-server callback _and_ a verify-transaction API call. Never trust the client, a redirect URL, or a screenshot.
- **Release:** a Temporal workflow posts the ledger entries (liability → payout in transit + fee revenue + VAT payable), calls the payout API with an idempotency key, polls or awaits the callback, and settles or retries with exponential backoff. It escalates to ops after N failures and never double-pays.
- **Refund:** the mirror saga back to the buyer's original method where possible.
- Payouts above a configurable threshold require **maker-checker** (four-eyes) approval in admin.

### 4.6 Disputes

Tiered process, configurable per category:

1. **Raise:** either party, within the allowed window, with a reason code and evidence (photos, video, documents, chat exports, delivery proof). Funds freeze.
2. **Negotiation window** (for example 3–7 days, configurable): structured offers (full release, full refund, partial split, return-and-refund) inside the platform.
3. **Platform mediation:** a trained case handler reviews the evidence and issues a reasoned decision under the published dispute policy, with SLA timers.
4. **Escalation:** for high-value or contested cases, refer to arbitration or court per the user agreement. Funds stay held until a final decision or court order.

- Evidence is immutable (stored with hash, uploader and timestamp). Every decision is recorded with reasoning, and decisions feed the parties' reputation and risk scores.

### 4.7 Fees

- Tiered percentage with a minimum and maximum per category. Fee payer is chosen at agreement time. Fees and VAT are shown before acceptance and on the receipt. Fee schedules are versioned and the version used is stored on each escrow.

---

## 5. Identity, KYC/KYB, AML and risk

- **Tiered KYC with limits** (exact limits **[VERIFY]** against NBE/FIS rules):
  - Tier 0: phone verified, browse and create drafts only.
  - Tier 1: Fayda-verified individual (VeriFayda 2.0 / eSignet OIDC with consent), plus selfie liveness if required. Standard limits.
  - Tier 2: enhanced due diligence (source of funds, address) for high-value deals.
  - Business (KYB): trade licence and TIN verification, registration documents, ultimate beneficial owners (each UBO KYC'd), authorised signatories.
- **Screening:** sanctions (UN consolidated list and any Ethiopian lists), PEP screening, adverse media for higher tiers. Re-screen on list updates.
- **Transaction monitoring:** rules engine (velocity, round-tripping, many-to-one patterns, deal-then-immediate-cancel, mismatched names between payer and buyer, new account + high value) with a risk score per user and per deal. Alerts go to a case-management queue.
- **Suspicious transaction reports:** workflow to prepare and file with the FIS in the required format, with tipping-off protections in the UI.
- **Record retention** per AML law (**[VERIFY]** period). Retention also has to satisfy data-protection minimisation, so document how both are met.
- **Payer/payee name matching:** the funding account holder name should match the buyer (or approved payer). Payouts go only to verified accounts in the seller's own name.

---

## 6. Telegram integration (first-class channel)

### 6.1 Bot (grammY, webhook mode, secret token verified)

- **Inline mode:** type `@[bot] 2500 iPhone 13 128GB` in any chat to create a deal card with a deep link (`t.me/[bot]?startapp=deal_<id>`). The counterparty opens it and accepts in the Mini App.
- **Group and channel mode:** admins add the bot to show a verifiable "Protected by [PRODUCT_NAME]" badge. Sellers post deal links. The bot can pin rules and answer "is this deal real?" by deal code.
- **Notifications:** funding confirmed, shipped, inspection ending, dispute updates, payout sent, in the user's language.
- **Anti-impersonation:** publish the single official bot handle on the website. Show a "verify this bot" check. Report and track clone bots. The bot **never** asks for passwords, OTPs or PINs, and never says "payment received" based on anything except our backend's verified state.

### 6.2 Mini App

- All sensitive actions (accept terms, fund, confirm delivery, release, dispute) happen in the Mini App or web app, never through free-text bot commands.
- **Validate `initData` on the server** on every session: HMAC-SHA256 with the bot token, or the Ed25519 third-party signature flow. Enforce `auth_date` freshness. Telegram identity _links_ an account but is **not enough on its own** for money actions; require our own session plus step-up (OTP or passkey) for funding, release and payout-account changes.
- Respect Telegram theme parameters, safe areas, the back button and the main button. Keep the bundle small for slow networks.

### 6.3 Telegram channel-economy flows

- **Channel/group ownership sale:** seller adds our bot as admin. We snapshot metadata (title, member count, creation info available via the API). After funding, the seller transfers ownership. The bot verifies with `getChatAdministrators` that the buyer's Telegram user ID is now `creator` and the seller is removed or demoted as agreed. Only then does inspection start. Document Telegram's own ownership-transfer restrictions (2FA, waiting periods) **[VERIFY]** and build timers around them.
- **Paid ad placement:** the advertiser funds. The channel owner publishes. The bot (as admin, or through channel post updates) verifies the post exists and stays up for the agreed duration (for example 24/48 hours) without edits, then auto-releases. If the post is removed early, a pro-rata refund rule applies.
- **Paid group access and services:** milestone or time-based release.
- Abuse cases: fake member counts, bot-inflated audiences, recovery of a sold channel by the old owner. Define the evidence and the post-sale protection window.

---

## 7. Business and platform features

- **Business dashboard:** team members with roles, bulk deals, statements, CSV/PDF exports, reconciliation reports, VAT invoices.
- **Public REST API** (OpenAPI 3.1, versioned `/v1`): create escrow, attach parties, payment links, events, disputes. Idempotency keys on every POST. Errors follow RFC 9457 Problem Details. Cursor pagination. Rate limits per key.
- **Webhooks:** signed per the Standard Webhooks specification (HMAC, timestamp, replay protection), retries with backoff, delivery log and manual redelivery in the dashboard.
- **Sandbox environment** with test keys and simulated rails. TypeScript SDK and copy-paste examples.
- **Payment links and hosted escrow checkout** for sellers who have no website.
- **Embedded escrow for marketplaces:** platform-as-broker with commission split.
- **Reputation:** verified-deal counts, dispute ratio, badges. Gaming resistant: only completed, funded deals count.

---

## 8. Admin back-office (separate app, SSO + VPN/zero-trust access only)

- RBAC plus attribute rules: support, KYC reviewer, dispute handler, finance, compliance officer, admin. Least privilege. No single role can both create and approve a payout.
- Queues: KYC/KYB review, disputes (with SLA timers), AML alerts, reconciliation breaks, failed payouts.
- Maker-checker for manual ledger adjustments, payouts over threshold, limit overrides and account unfreezes.
- **Tamper-evident audit log:** every admin and system action, hash-chained, exportable for regulators and auditors. Admins can view PII only with a stated reason, and that access is itself logged.
- Regulatory reporting exports (formats **[VERIFY]** with NBE and FIS).

---

## 9. Security and international standards

Design to these, and keep a control-mapping document (`docs/security/controls.md`):

- **OWASP ASVS 5.0**: Level 2 baseline, Level 3 for authentication, money paths and admin. **OWASP API Security Top 10 (2023)**. **OWASP MASVS** for mobile later.
- **ISO/IEC 27001:2022** ISMS-ready controls, **ISO/IEC 27701** for privacy, **NIST CSF 2.0** for the overall programme, **NIST SP 800-63-4** for identity assurance and authenticator choices.
- **PCI DSS v4.0.1**: stay out of scope by using provider-hosted checkout only. Never touch card data.
- **FATF Recommendations** (risk-based approach, CDD, record keeping, wire transfer information) applied through the Ethiopian AML/CFT framework.
- **WCAG 2.2 AA** accessibility.

Concrete controls:

- TLS 1.3 everywhere; HSTS; strict CSP; secure cookies; CSRF protection; no secrets in code (scanned in CI).
- Field-level encryption for national ID numbers, bank accounts and documents (envelope encryption via Vault/OpenBao transit) and encryption at rest for DB, backups and object storage.
- MFA (passkeys preferred) for all users above Tier 0. Step-up authentication for release, payout-account changes and new-device logins. A cooling-off period after changing a payout account.
- Device and session management with revocation. Rate limiting and bot protection on auth and deal creation.
- Least-privilege DB roles (the app cannot UPDATE/DELETE ledger tables). Separate migration role.
- Backups with point-in-time recovery, encrypted off-site copies **inside Ethiopia**, and quarterly restore drills. Defined RPO/RTO.
- Incident response plan, including data-breach notification within the Proclamation 1321/2024 deadline **[VERIFY]**.
- Before launch: independent penetration test and secure code review of money paths. After launch: a responsible-disclosure / bug-bounty programme.

---

## 10. Localisation and UX

- Languages: Amharic, Afaan Oromo, Tigrinya, Somali, English. ICU message format. All strings in catalogs from day one, never hard-coded.
- Ethiopic script fonts tested for legibility (for example Noto Sans Ethiopic). Ethiopian calendar shown alongside Gregorian where users expect it. ETB formatting.
- Low-bandwidth first: fast first load, offline-tolerant states, image compression, SMS fallbacks for critical notifications.
- Clear, calm, professional design. Every deal screen shows **where the money is right now**, what happens next, and the exact deadline. Plain-language terms and dispute policy, in every supported language.

---

## 11. Build phases (stop and report at the end of each)

| Phase                          | Scope                                                                                                                                                                                   | Exit criteria                                                                                |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| **0. Research and regulation** | Section 2                                                                                                                                                                               | Reports, PRD, threat model, DPIA, ADRs, operating-model recommendation approved              |
| **1. Foundations**             | Monorepo, tooling, CI security gates, Docker dev stack (Postgres, Valkey, Temporal, MinIO, Vault/OpenBao, observability), config, logging, error model, i18n scaffolding, design tokens | `pnpm dev` runs everything on Windows; CI green with all scanners                            |
| **2. Identity and access**     | Sign-up, phone OTP, passkeys, TOTP, sessions, devices, RBAC, audit log                                                                                                                  | ASVS L3 auth checklist passes; tests cover account takeover cases                            |
| **3. Ledger**                  | `packages/ledger`, accounts, journal, balances, invariants, reconciliation framework                                                                                                    | Property tests prove invariants over thousands of random scenarios                           |
| **4. Escrow core**             | Domain model, state machine, milestones, terms versioning and hashing, fees/VAT, Temporal workflows (timers, auto-release, expiry)                                                      | Every transition tested; workflows survive worker crashes in tests                           |
| **5. Payments**                | `PaymentProvider` interface, first rail adapter (per Phase 0 recommendation), simulated rail for tests, callbacks, verify calls, payouts, refunds, daily reconciliation                 | End-to-end funded → released → reconciled in sandbox; no double payout under fault injection |
| **6. KYC/KYB and compliance**  | Fayda integration, KYB, tier limits, screening, monitoring rules, case management, STR workflow                                                                                         | Limits enforced on every money path; compliance officer can work all queues                  |
| **7. Disputes**                | Evidence, negotiation offers, mediation, decisions, freezes, SLA timers                                                                                                                 | Full dispute lifecycle E2E tested, including split outcomes                                  |
| **8. Web app**                 | Customer and business web app, deal pages, dashboard, receipts, notifications                                                                                                           | Playwright E2E for all core journeys in all languages; WCAG 2.2 AA audit                     |
| **9. Telegram**                | Bot, inline mode, group badge, Mini App, channel-sale and ad-placement verification flows                                                                                               | initData validation tested; anti-impersonation in place; E2E on Telegram test environment    |
| **10. Business API**           | Public API, webhooks, sandbox, SDK, developer docs, payment links                                                                                                                       | Contract tests from OpenAPI; webhook signature verification sample apps                      |
| **11. Admin back-office**      | All queues, maker-checker, reporting exports, PII access controls                                                                                                                       | Four-eyes enforced; audit log verifiable                                                     |
| **12. Hardening**              | Load tests, chaos/fault injection on payment paths, pentest, DR drill, runbooks, monitoring/alerting, legal documents finalised with counsel                                            | Pentest findings fixed; restore drill passed; runbooks complete                              |
| **13. Pilot**                  | Regulatory sandbox or partner-bank pilot with capped limits and selected merchants and Telegram channels                                                                                | Agreed pilot KPIs met; regulator/partner sign-off                                            |
| **14. Launch and iterate**     | Gradual limit increases, mobile app, more rails, analytics                                                                                                                              |                                                                                              |

For every phase, include: the ADRs written, tests added (unit, integration, E2E, property), security checklist results, updated docs and runbooks, and known limitations.

---

## 12. Quality bar and Definition of Done (every change)

- Types strict, lint clean, formatted. No `any` on domain or money code.
- Tests: domain logic ≥ 95% branch coverage; every bug fix starts with a failing test.
- Idempotency, authorisation and audit logging reviewed for every endpoint that changes state.
- No PII in logs (structured logging with redaction tested).
- Migrations are backward compatible (expand → migrate → contract).
- Docs and OpenAPI updated in the same change.
- Feature flags for anything not yet approved for production.

---

## 13. What to deliver first

Start with **Phase 0 only**. Your first response should contain:

1. Your research plan for Section 2, with the primary sources you will check.
2. Any clarifying questions you need from me (business entity status, target first segment, existing bank/PSP relationships, budget for licensing and pentest).
3. A proposed timeline for Phase 0.

Then carry out the research and stop with the Phase 0 report.
