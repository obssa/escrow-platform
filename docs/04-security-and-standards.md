# 04 · Security and standards

Status: draft for review · Last checked: 29 Nov 2026

Claim tags ([Confirmed], [Verify], [Counsel]) are defined in `01-system-overview.md`.

---

## 1. What we are protecting, and from whom

| Asset                                                             | Worst outcome                                                        |
| ----------------------------------------------------------------- | -------------------------------------------------------------------- |
| Customer money at the provider                                    | Paid to the wrong person, paid twice, or stolen                      |
| Ledger and audit records                                          | Altered so a theft or error cannot be seen                           |
| Identity data (Fayda details, documents, bank and wallet numbers) | Leaked or misused                                                    |
| Accounts                                                          | Taken over and used to release or redirect money                     |
| Provider and signing keys                                         | Used to move money or forge callbacks                                |
| The platform's name                                               | Fake bots and fake "payment received" messages that borrow our trust |

| Attacker                        | Typical move                                                                   |
| ------------------------------- | ------------------------------------------------------------------------------ |
| Fraudulent buyer or seller      | Fake delivery, fake payment proof, false dispute, selling the same thing twice |
| Account thief                   | SIM swap, phishing, stolen phone, Telegram account takeover                    |
| Impersonator                    | Clone bot, look-alike site, fake support agent                                 |
| Outside attacker                | API abuse, injection, forged callbacks, dependency attack                      |
| Insider or compromised operator | Manual payout, changed payout account, edited rule, data export                |
| Colluding pair                  | Buyer and seller laundering money through fake deals                           |
| Our own bugs                    | A code change that double pays or loses a payment                              |

## 2. Top threats and the control for each

| #   | Threat                                     | Controls                                                                                                                            |
| --- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Forged or replayed payment callback        | Signature check on raw body; provider verify call; unique provider reference; inbox dedupe                                          |
| 2   | Double payout from retry, race or crash    | Idempotency keys; per-deal lock; one transfer reference reused on retry; no state after `RELEASED`; race tests                      |
| 3   | Account takeover by SIM swap               | SMS code never authorises money; passkey or device PIN required; new device or recovery starts a payout waiting period              |
| 4   | Payout redirected to an attacker's account | Payout account must match the verified name; change needs passkey or PIN; waiting period; both parties and the owner are notified   |
| 5   | Fake payment screenshot                    | The app is the only source of "funded"; sellers are told this at every step; public verify page                                     |
| 6   | Clone bot or look-alike site               | One published bot handle and domain; verify page; signed receipts with QR; reporting flow                                           |
| 7   | Insider moves money                        | Roles with least privilege; no direct database access; approval for large payouts; hash-chained audit log; alerts on manual entries |
| 8   | One organisation reads another's data      | Row-level security in the database, by organisation and by person (audit S5); tests that try to cross tenants and people            |
| 9   | Stolen API key                             | Keys hashed at rest, scoped, rotatable, separate test and live; rate limits; optional IP allow-list; anomaly alerts                 |
| 10  | Malicious evidence upload                  | Type and size limits; virus scan; stored outside the web root; served from a separate domain with download headers                  |
| 11  | Compromised npm package                    | Frozen lockfile; release-age delay before adopting new versions; install scripts off; dependency audit and bill of materials in CI  |
| 12  | Money laundering through fake deals        | Verification levels; limits; monitoring rules; review queue; reporting workflow                                                     |
| 13  | A bug in money code                        | Ledger checks; daily reconciliation; property and mutation tests; launch caps; automatic payout pause                               |
| 14  | Leak of identity data                      | Field encryption; minimal collection; logged, reasoned access; no personal data in logs                                             |

## 3. Sign-in and authorisation

How it is built, and what still needs the owner: `docs/adr/0005-sign-in.md`.

**People**

- Account identifier: phone number, confirmed by SMS code. The code proves the phone number only; it never authorises a money action.
- Primary sign-in: **passkey** on the device. Fallback where passkeys are unavailable: a 6-digit PIN checked on the server (Argon2id, attempt limits) together with a trusted-device token. Accounts on the fallback get lower limits by rule set.
- **Step-up** (passkey or PIN again) for: funding confirmation where applicable, release, handover code reissue, payout account change, API key creation, team role changes.
- **Recovery** needs the SMS code plus a re-run of the identity check, then a waiting period before any payout.
- Sessions: short-lived, rotating, bound to the device; listed and revocable by the user.
- Telegram: the Mini App's `initData` is validated on the server (HMAC with the bot token, freshness window). It links a Telegram account to a user; it does not replace sign-in for money actions.

**Organisations**

- Roles: owner, admin, finance, developer, viewer. Role checks in the application layer and tenant checks in the database.
- API keys: secret, per organisation and mode, scoped, shown once, stored hashed, with a recognisable prefix so leaks can be detected.
- Larger partners later: OAuth 2 client credentials with sender-constrained tokens, following the FAPI 2.0 security profile. **[Verify]** current FAPI 2.0 and OAuth 2.1 status at build time.

**Operators**

- Back-office reachable only through a private network. Passkey sign-in required, no fallback.
- Roles: support, identity reviewer, dispute handler, finance, compliance, administrator. No role can both create and approve a money action.
- Viewing personal data needs a stated reason; the view is logged. Built (#184): every deal, dispute case and agreement a staff member is shown is recorded first, with who, what, which deal (a dispute's too, so every view of one deal is found together) and when (`app.staff_views`, only added and sealed into the audit chain); what cannot be recorded is not shown. The reason is asked first: each of those reads takes `?reason=` from a fixed list (work queue, the customer contacted us, a dispute, a money check, a compliance review, an incident), and is refused with `VIEW_REASON_NEEDED` before anything is looked up without one. The reason is kept with the view; a trigger in the database refuses a new view without one (a trigger, not a table check, so a restore can still copy the views recorded before this, which have none; review of #190). It is a code, never free text, so the record holds nothing typed about a customer. The back office asks "Why are you opening it?" before a deal or a case is shown; opened from the work queue, the queue item is the reason, and moving between a case and its deal carries the reason along. The reason rides in the page's address, so it is what the person says, not something proven: a link one staff member passes to another carries the first one's reason, and the second is not asked again. Like every reason given, it is checked afterwards against the record, not when it is said. Views recorded before this was built (#184) have no reason.

### Staff roles and permissions

"View" is read only. "Act" means the role can decide or change. The prototype's admin dashboard demonstrates this table with a role switcher.

| Area                         | Administrator | Support | Identity reviewer | Dispute handler | Finance | Compliance |
| ---------------------------- | ------------- | ------- | ----------------- | --------------- | ------- | ---------- |
| Queues and overview          | View          | View    | View              | View            | View    | View       |
| Dispute cases                | Act           | View    | —                 | Act             | —       | View       |
| Identity reviews             | Act           | —       | Act               | —               | —       | View       |
| Customer personal details    | Act           | Masked  | Act               | Masked          | —       | Act        |
| Payouts and the pause switch | Act           | View    | —                 | —               | Act     | View       |
| Ledger and reconciliation    | Act           | —       | —                 | —               | Act     | View       |
| Second-person approvals      | Act           | —       | —                 | —               | Act     | Act        |
| Risk alerts                  | Act           | —       | —                 | —               | —       | Act        |
| Rules: limits, fees, timers  | Act           | —       | —                 | —               | View    | View       |
| Staff and roles              | Act           | —       | —                 | —               | —       | —          |
| Audit log                    | View          | —       | —                 | —               | —       | View       |
| Ending a person's sessions   | Act           | Act     | —                 | —               | —       | Act        |

Requeueing a payout or refund that waits for a person is part of "Payouts and the pause switch": administrator and finance, with a reason code and an idempotency key. It never skips an approval the payout needed, and the person who requeued a payout cannot approve it: someone else must. While one person runs the platform alone, such a payout waits for a second person; the launch caps keep these rare. Lifting a hold (the provider said an earlier attempt was made) is part of "Ledger and reconciliation": administrator and finance, and only once the provider no longer says so. Booking a payout or refund as not made, once the provider confirms it never made it (docs/03, section 3.4), is part of "Ledger and reconciliation" too (`transfer.rule_not_made`): administrator and finance, with step-up; one person puts it forward with the evidence and a second, different person approves it.

Switching off every API key of one organisation at once (an incident: a key leaked, abuse) is administrator and compliance, with a reason from a list (`POST /v1/staff/orgs/{id}/keys/revoke-all`). Like disabling a staff member it is never delayed by a second check; each key revoked is in the organisation's own history, by the staff member, with the reason, which its members see beside the key. A webhook address added with one of the keys is switched off with them, since one added with a leaked key could be the attacker's; addresses members added themselves stay on (review of #182).

Ending every session of one person (an account-takeover incident) forgets the devices they trusted, removes their passkeys and unlinks their Telegram, so nothing added during a takeover lets anyone back in; the person signs in again with an SMS code and their PIN (review of #183). It is administrator, support and compliance, with a reason from a list (`POST /v1/staff/accounts/{id}/sessions/end-all`): the one place support acts, because a person who has lost their account calls support first, and ending sessions only takes access away. It is never delayed by a second check, and is kept in the person's sealed sign-in history with the staff member and the reason.

"Second-person approvals" covers manual ledger entries, rule changes, limit overrides, role changes and invitations of new staff (docs/adr/0005-sign-in.md, section 4). Disabling a staff member is not one: an administrator does it alone and at once, because taking access away must never wait. Approving a payout that waits for a person belongs to "Payouts and the pause switch", so it is administrator and finance only; compliance sees it.

What people wrote is kept apart from the masking of personal details. The statements and notes in a dispute and the reason given for changing terms are free text: they can hold a phone number or a name that no rule can mask reliably. So only the roles that decide or oversee cases read them (administrator, dispute handler, compliance); support sees "(hidden for your role)" in their place. The agreed terms themselves (what is sold, its condition, the acceptance points) are the deal, so every role that may read a case sees them in full. "Masked" for support and the dispute handler applies to personal detail fields (names, phone numbers, ID and account numbers): case views name people only by their ids. Finance does not read dispute cases; the deal inspector shows it each dispute's state, reason code and outcome, which are codes, because they explain why money is frozen or moved.

Rules that hold for every role, including Administrator:

- Nobody can approve an action they created.
- Large payouts, dispute decisions above the threshold, manual ledger entries, rule changes, limit overrides and role changes need a second person.
- Viewing personal data needs a stated reason, and the reason is recorded with the view.
- The audit log's records refuse changes and deletions; an edit to a sealed record or its seal made by switching the guards off shows, as the worker goes over the whole log again and again (docs/03, section 9, says what shows and what does not).
- Permissions are enforced in the API for every request; hiding a button is never the control.

## 4. Data protection

Governing law: Personal Data Protection Proclamation No. 1321/2024, enforced by the Ethiopian Communications Authority. **[Confirmed]**

| Topic                    | Design                                                                                                                   | Tag       |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------ | --------- |
| Lawful basis and consent | Explicit consent screens for identity checks; purpose stated per data item; consent record stored                        | [Counsel] |
| Minimisation             | Collect only what a verification level requires; no document kept if the Fayda result is enough                          | —         |
| Residency                | All personal data and backups stored in Ethiopia (localisation is in Art. 22; exact scope unclear)                       | [Counsel] |
| Transfers abroad         | None by design. Covered by Arts. 18–21; sensitive data abroad needs the regulator's approval                             | [Verify]  |
| Breach notification      | Runbook to notify the authority and affected people without undue delay (Arts. 43–44). No fixed hour count was confirmed | [Verify]  |
| Retention                | Keep what anti-money-laundering law requires for the required period, then delete or anonymise                           | [Counsel] |
| Rights                   | Export and correction requests handled from the back-office                                                              | —         |
| Impact assessment        | A written assessment before launch                                                                                       | [Counsel] |

Technical measures: TLS 1.3 everywhere (database connections included: live mode will require `sslmode=verify-full`, not built yet); encryption at rest for database, backups and object storage; per-field encryption for ID numbers, account numbers and documents with keys in OpenBao and scheduled rotation; keyed hashes for lookup; separate keys per environment. As built: a provider's callback is kept as the bytes that arrived only until it is handled and 30 days after (audit S6, #200; the period is [Counsel]); the handover key, like the accounts and payout fingerprint keys, can be rotated with a `_PREVIOUS` setting.

## 5. API and web security

- All input validated by Zod schemas at the edge; all output shaped by schemas (no accidental field leaks).
- Object-level authorisation checked in every use case, plus row-level security underneath.
- Strict Content Security Policy, HSTS, same-site cookies, CSRF protection for session requests, no secrets in the browser. As built (#111): both web apps send, on every page, a policy that runs scripts only from the site and with that response's nonce (`script-src 'self' 'nonce-…' 'strict-dynamic'`; React Router's own inline scripts carry it), no framing (`frame-ancestors 'none'`, `X-Frame-Options: DENY`), forms posting only to the site, `nosniff` and `Referrer-Policy: same-origin`; HSTS where the app is served over https. Left off in development, where Vite injects scripts of its own. The back office's pages are never cached (`private, no-store`).
- CSRF, as built in the web app and the back office: every form action first checks that the browser's `Origin` header is the app's own configured address (`PUBLIC_URL`); a request without it, or from any other address, including a sibling on the same site, is refused with 403. React Router also refuses an action whose `Origin` names a different host. Signing out is a form, never a link. Cookies are `HttpOnly`, `SameSite` (strict for staff), and HTTPS-only whenever the app is served over HTTPS. After sign-in only the app's own pages are followed, read the way a browser reads the address.
- Rate limits per IP, user, organisation and key; stricter on sign-in, code entry and deal creation. As built: by
  address on sign-in and on link codes that are no link, by key, by person on every route and again on making deals,
  starting payments, exports and live streams, and by organisation (ADR 0009, section 2; audit S3, #197).
- Timeouts, so a slow or hostile client cannot hold the service (audit S6, #199): a request must arrive whole within
  30 s (Node checks every 30 s, so a slow one is cut within 30 to 60 s) and a connection silent for 60 s is closed;
  each statement in a transaction may run 15 s, and one outside a transaction is bounded by the API login's own
  `statement_timeout` (30 s, reported at start-up when missing; the books check alone sets 10 minutes on its own
  connection, as it reads the whole journal). Sign-in
  runs Argon2 only when it can succeed: a proof that is not good, or a PIN that is locked or blocked, is refused first.
- Webhooks in: signature, timestamp window, replay protection. Webhooks out: signed, timestamped. A webhook address
  whose name does not resolve, resolves to nothing, or resolves to a private address gets the same refusal
  (`NOT_PUBLIC`), so registering addresses cannot be used to learn which internal names exist (audit S6).
- A proxy put in front of the API without being named in `TRUST_PROXY` is counted
  (`escrow_forwarded_for_ignored_total`, alert ProxyNotNamed in `docs/runbooks.md`): otherwise every caller would
  share the proxy's own address and its limits (audit S6). Only a proxy that sets or appends the header itself is named;
  behind a balancer that only passes connections on, the caller's own source address is kept instead.
- Payment pages are the provider's hosted pages; card data never touches our systems, which keeps us outside PCI DSS scope. **[Verify]** PCI DSS current version and scope rules.
- Dependency and container scanning in CI; patch deadlines: critical 48 hours, high 7 days, others 30 days.

## 6. Money integrity controls

See `03-domain-and-money.md`. In short: append-only ledger the application cannot edit; six standing checks; daily reconciliation; automatic payout pause on a failed check; launch caps; payout delay and approval over a threshold; decision records for every automatic action.

## 7. Anti-fraud and compliance hooks

The system provides the tools; the policies behind them are **[Counsel]**.

- Verification levels with limits (rule set).
- Screening of names against sanctions lists and politically exposed persons, re-run when lists change. List sources and provider **[Verify]**.
- Monitoring rules: many small deals just under a limit; the same two parties trading back and forth; deal created and cancelled right after funding; new account with a large deal; payer name mismatch; many buyers paying one new seller.
- Alerts open a case in the back-office. A case can freeze a holding or an account.
- A workflow to prepare a suspicious-transaction report for the Financial Intelligence Service, with the screen designed so staff cannot tip off the customer. Report format **[Verify]**.
- Governing law: Proclamation No. 780/2013 and its 2025 revision. The revision's number was not confirmed. **[Verify]**

## 8. Supply chain and build

- pnpm with a frozen lockfile; install scripts disabled by default; new package versions adopted only after a release-age delay; a short allow-list for packages that need scripts.
- CI on every change: type check, lint, tests, static analysis (Semgrep or CodeQL), secret scan (gitleaks), dependency audit (osv-scanner), container scan (Trivy), CycloneDX bill of materials. Built so far (1 Dec 2026): type check, lint, tests, CodeQL, gitleaks, `pnpm audit` with dated exceptions; osv-scanner, Trivy, the bill of materials and signed images come with the deployment work, before live mode (there is no container image yet).
- Release images are signed; production runs only signed images. The API image carries no test files, and its
  measurements listen inside the container only unless `METRICS_HOST` is set (audit S6).
- Production secrets live only in OpenBao; CI gets short-lived credentials.
- Branch protection on `main`; every change through a pull request with passing checks.

## 9. Operations

- Backups: continuous WAL archive and nightly base backup, encrypted, to a second location in Ethiopia; monthly restore test with a written result.
- Incident runbooks (`docs/incidents.md`): suspected double payout, coverage below 100%, provider outage, key leak, data breach, account-takeover wave, clone bot. What to do for each alert: `docs/runbooks.md`.
- Kill switches: pause payouts; pause new funding (#181: no new payment is opened at the provider; one already open can still be paid, and money that arrives is booked); disable a provider (both pauses together, while there is one provider); disable an organisation's keys (#182: back office, Organisation keys). Back office: Switches. Each change is kept with who made it; switching one on again asks for the staff member's passkey.
- In an account-takeover wave: staff end every session of one person, forget their trusted devices, remove their passkeys and unlink their Telegram (#183: back office, Sessions).
- Before live money: an independent penetration test and a review of money-path code by someone other than the author. After launch: a published way to report vulnerabilities.

## 10. Standards we design to

| Standard                                              | Use                                                                  | Tag                                     |
| ----------------------------------------------------- | -------------------------------------------------------------------- | --------------------------------------- |
| OWASP ASVS 5.0.0 (released 30 May 2025)               | Level 2 everywhere; Level 3 for sign-in, money paths and back-office | [Confirmed]                             |
| OWASP API Security Top 10 (2023)                      | Checklist for every endpoint                                         | [Verify]                                |
| ISO/IEC 27001:2022                                    | Shape of the security programme; certification later                 | [Verify]                                |
| ISO/IEC 27701:2025 (now a standalone standard)        | Privacy management                                                   | [Confirmed]                             |
| NIST Cybersecurity Framework 2.0                      | Overall programme structure                                          | [Verify]                                |
| NIST SP 800-63-4                                      | Strength of identity checks and sign-in methods                      | [Verify]                                |
| PCI DSS v4.0.1                                        | Stay out of scope by using provider-hosted payment pages             | [Verify]                                |
| FAPI 2.0 security profile                             | Partner API for larger integrators                                   | [Verify]                                |
| FATF Recommendations                                  | Risk-based customer checks, record keeping                           | [Verify]                                |
| ISO 22301                                             | Continuity and recovery planning                                     | [Verify]                                |
| ISO 10002                                             | Complaint handling                                                   | [Verify]                                |
| UNCITRAL Technical Notes on Online Dispute Resolution | Dispute process design                                               | [Verify]                                |
| NIST SSDF (SP 800-218) and SLSA                       | Build pipeline integrity                                             | [Verify]                                |
| WCAG 2.2 level AA                                     | Accessibility of every screen                                        | [Verify]                                |
| RFC 9457                                              | API error format                                                     | [Verify]                                |
| Standard Webhooks                                     | Webhook signing format                                               | [Confirmed] (1.0.0, claims register S4) |

A control list (`docs/security/controls.md`, written in R1) maps each control in this document to the standard clauses it satisfies and to the test that proves it.

## 11. Security testing

| Layer              | Test                                                                                                    |
| ------------------ | ------------------------------------------------------------------------------------------------------- |
| Unit and property  | Authorisation rules; state machine rejections; ledger checks                                            |
| Integration        | Cross-tenant access attempts; forged and replayed callbacks; expired and reused idempotency keys        |
| End to end         | Account takeover scenarios; payout account change with waiting period; step-up prompts                  |
| Automated scanning | Static analysis, dependency, container and secret scans on every change; dynamic scan of staging weekly |
| Manual             | Threat model review each release; penetration test before live money and yearly                         |
| Drills             | Restore from backup monthly; payout pause and key rotation each quarter                                 |
