# Incident runbooks

Status: draft · Last checked: 6 Dec 2026

What to do in the incidents `docs/04-security-and-standards.md`, section 9, names. Alerts have their own steps in `docs/runbooks.md`; an incident often starts with one of them. Each section says what to stop first, what to keep, what to check, and who to tell. Where a tool the step needs is not built yet, it says so.

Rules for every incident:

- **Stop the harm first, then look.** Pausing payouts is always safe: nothing is lost, payouts wait (back office: Payouts, the pause switch; or `PUT /v1/staff/switches/payouts-paused`). Only a person switches them on again, and the decision is recorded.
- **Keep the evidence.** Before changing anything, take a copy of the database and keep the service's logs and the logged `audit_head` hashes. Never edit ledger or audit rows; corrections are new reversing entries.
- **Write it down as it happens:** times, what was seen, what was done, by whom. One person leads; one person writes.
- **Tell the owner at once.** Telling customers, the payment company, the regulator or the police is the owner's decision; what the law requires (and how soon) is **[Counsel]**.

## Suspected double payout

A seller says they were paid twice, the provider's report shows two transfers for one payout, or the books' check finds money missing.

1. Pause payouts.
2. Find the deal in the back office. Every payout has one reference, sent again only under that same reference (docs/04, threat 2): compare the transfers in the provider's dashboard with the payout's reference and its attempts on the deal's page.
3. If the provider paid twice under one reference, that is the provider's fault to correct: ask it, in writing, to reverse the second transfer. If two references exist for one payout, it is our bug: keep payouts paused, and find how (the payout's events and the decision records show every step).
4. Run the books' check (it runs every hour, and at each start of a worker) and confirm coverage.
5. Recovering money from the seller, and any reversing entries, follow the owner's decision.

## Coverage below 100%

The books' check says the provider's balance does not cover what is owed to customers (`BooksCheckFailed`, a `coverage` finding). Payouts are paused by the check itself.

1. Compare the provider's dashboard balance with the books' total of customer money, and with the payouts and refunds the provider holds as on their way.
2. A difference the size of one transfer is usually timing: a transfer the provider has taken but not yet confirmed. Wait for the next check.
3. Otherwise, treat it as possibly missing money: keep payouts paused, keep the evidence, and reconcile day by day against the provider's settlement report (reconciliation is not built yet; until it is, this is done by hand from the provider's report).
4. Switch payouts on only when the difference is explained, and record why.

## Provider outage

The payment provider does not answer (`ProviderUnavailable`) or answers wrongly.

1. Nothing to stop: each process stops calling it for 30 seconds at a time, payments cannot start, and payouts and refunds wait under their own references. Nothing is booked on an unanswered call.
2. Check the provider's status page; contact them.
3. If it lasts, say in the app that payments and payouts are delayed. To stop new payments, pause funding in the back office (Switches; `PUT /v1/staff/switches/funding-paused`, administrator or finance): no new payment is opened and no deal is made from a payment link, while a payment already open can still be paid. Deals' times to pay keep running while it is on; whether to extend them afterwards is **the owner's decision**. Switching it off again needs the PIN or passkey again.
4. When it answers again, the worker catches up by itself: watch the backlogs go back to zero, and the next books' check pass.

## A key leaked

A secret is in a log, a commit, a chat, or on a machine that was lost.

1. Find which secret, and where it may have gone.
2. Rotate it. Each has its own procedure, so rotating one never touches another (`.env.example`):
   - `ACCOUNTS_SECRET` (sign-in codes, PINs): set the new value, the old one in `ACCOUNTS_SECRET_PREVIOUS` until people have signed in again.
   - `PAYOUT_FINGERPRINT_SECRET`: the old value in `PAYOUT_FINGERPRINT_SECRET_PREVIOUS` until a start-up reports `payouts_on_previous_key 0`.
   - `WEBHOOK_SECRETS_KEY`: the old value in `WEBHOOK_SECRETS_KEY_PREVIOUS`; secrets are sealed again as they are used.
   - `HANDOVER_CODE_SECRET`: after a leak, change it **without** setting `HANDOVER_CODE_SECRET_PREVIOUS`: the old key and a copy of the database would let someone find every open code. The codes already given out then fail, and buyers ask for new ones. `_PREVIOUS` is for routine rotation only.
   - `API_CLIENT_SECRET`, `STAFF_CLIENT_SECRET`: set the new value in the API and the app that holds it at the same time.
   - The provider's keys, the Telegram bot's token: made again at the provider and with BotFather (the owner's accounts).
3. An organisation's API key: the organisation revokes it in its developer screens (`POST /v1/orgs/:id/keys/:keyId/revoke`). If they cannot act fast enough, staff switch off all of the organisation's keys at once in the back office (Organisation keys; `POST /v1/staff/orgs/:id/keys/revoke-all`, administrator or compliance, with a reason). Webhook addresses added with those keys are switched off too; the organisation's members see why, and make new keys.
4. A webhook endpoint's signing secret: the organisation rotates it in its developer screens.
5. Check the audit log and the provider's dashboard for anything done with the key while it was out.

## Data breach

Personal data may have been seen or taken by someone who should not have it.

1. Stop the leak: close the access (a staff member disabled with `POST /v1/staff/team/:id/disable`, a key revoked, a server taken off the network).
2. Keep the evidence, as above.
3. Find what data, whose, and how many people. The audit log records what staff did; every deal, dispute case and agreement a staff member was shown is in `app.staff_views` (sealed), with the reason they gave, found by staff member or by deal.
4. Tell the owner at once. Whether, when and how to tell the people affected and the authority is **[Counsel]**.

## Account-takeover wave

Many people report sign-ins they did not make, or payouts asked to new accounts (SIM swaps, phishing).

1. Money is guarded by design: an SMS code alone never moves money, a payout waits after a new device is trusted, and changing where money goes needs a passkey or PIN (docs/04, threats 3 and 4). Check those waits are holding: payouts held for a new device show as such on their deals.
2. If payouts to new accounts look wrong, pause payouts.
3. A person ends their own sessions in the app (`GET /v1/auth/sessions`, `POST /v1/auth/sessions/:id/end`). When they cannot, staff end every session of that person in the back office (Sessions; `POST /v1/staff/accounts/:id/sessions/end-all`, administrator, support or compliance, with a reason): their trusted devices are forgotten, their passkeys removed and their Telegram unlinked, and they sign in again with an SMS code and their PIN. A tool for everyone at once is not built.
4. Look for the common cause (a phishing site, one carrier's SIM swaps) and tell the owner, who decides what to tell customers.

## Clone bot or look-alike site

Someone runs a Telegram bot or a site that looks like ours, to take money or codes.

1. Collect evidence: links, screenshots, the bot's username.
2. Report the bot to Telegram and the site to its host and domain registrar (the owner's accounts).
3. Tell customers where the real bot and site are: our bot is the only one that tells people a deal is paid, and the app is the only source of "funded" (docs/04, threat 5).
4. If codes or PINs were taken, follow [Account-takeover wave](#account-takeover-wave).
