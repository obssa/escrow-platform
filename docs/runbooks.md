# Runbooks

Status: draft · Last checked: 6 Dec 2026

What to do when an alert in `infra/monitoring/alerts.yml` fires. Each section has the alert's name as its heading; a test (`apps/api/src/runtime/alerts.test.ts`) checks that every alert has one. The measurements are described in `docs/02-architecture.md`, section 11, and served on each process's `METRICS_PORT`.

Rules that hold in every case:

- Money is never moved by hand in the database. Corrections are new reversing entries, made by the tools that make them.
- When unsure whether money may go out twice or to the wrong place, pause payouts first (back office: Payouts, the pause switch; or `PUT /v1/staff/switches/payouts-paused`), then look. Pausing is always safe: nothing is lost, payouts wait.
- Logs hold no personal data. To see a person's deal, use the back office, which records who looked.
- Write down what was found and done in the work queue item or in the incident record.

## Books check failed

`escrow_books_check_ok` is 0. The worker's hourly check of the books (docs/03, section 2.3) found something wrong, or could not finish. When it finds something, it pauses payouts and refunds by itself.

1. Read the service's log for `worker.books` lines: each names what was found (`negative:...`, `tampered:...`, `coverage ...`, `drift ...`) and never personal data.
2. **Coverage below 100%** (the provider's balance does not cover what is owed to customers): compare the provider's dashboard with the books' total of customer money. Do not switch payouts back on until the difference is explained.
3. **Tampered entries or drift**: treat as an incident. Keep payouts paused, take a copy of the database, and check the audit log (`docs/03`, section 9).
4. **Could not finish** (the provider did not answer, or the database failed): see whether the next hourly check passes. Payouts stay paused until a person switches them on.
5. Only a person switches payouts back on, after the cause is known. The decision is recorded.

## Books not checked

No check of the books for two hours. The worker checks them once at start and then every hour. Usually the worker is stalled (see [Worker stalled](#worker-stalled)) or every worker was restarted often. Find the process whose `escrow_books_last_check_timestamp_seconds` is oldest and read its log.

## Payouts paused

Payouts and refunds have been paused for 15 minutes. If a person paused them, confirm it is still meant. If the books' check paused them (`changed_by` is `system:books` in the back office), follow [Books check failed](#books-check-failed).

## Audit log problem

The audit log's watch reported a problem: a record changed, a gap in the chain, a seal that does not match, or the audit check could not run. Read the `worker.audit` lines in the log; these errors are written in full. A changed record is an incident: keep a copy of the database and of the logged `audit_head` hashes, and follow the restore procedure (`pnpm drill:restore` shows how) only after the copy is safe.

## Transfer stuck

A payout or refund was given to the provider more than a day ago and is not confirmed. The worker asks the provider about it every polling round.

1. Find its deal in the back office and look up the transfer's reference in the provider's dashboard.
2. If the provider paid it, the next poll confirms it; if the provider's answer is unclear, it goes to a person as `NEEDS_ATTENTION`.
3. Never send it again by hand. A payout is sent again only through **Requeue**, after the provider has said it failed.

## Transfer needs attention

A payout or refund has waited an hour for a person (`NEEDS_ATTENTION`): the provider refused it, the destination is wrong, or its answer was unclear. The work queue item says why. Fix the cause with the seller or buyer, then use **Requeue** or **Resolve hold** on the deal's page in the back office. Each is recorded with who did it.

## Work set aside

The worker tried a message many times and gave up (`escrow_queue_set_aside` went up). The work queue shows it as `worker.set_aside` with the last error code. Fix the cause (a provider outage, a bad destination), then **Retry** it from the work queue.

## Provider unavailable

The payment provider has not answered for ten minutes: after five calls in a row with no answer, each process stops calling it for 30 seconds, then tries one call (`provider_unavailable` and `provider_answering` in the log). Only no answer counts: no connection, a cut-off, a server error or "too many requests". A refusal, an answer outside its transfer hours or one that cannot be read is an answer, and never opens it. Meanwhile payments cannot start, and payouts, refunds and checks of payments wait; nothing is booked as paid or failed, and each is asked again under its own reference once the provider answers.

1. Check the provider's status page and tell the owner's contact there.
2. If it lasts, tell customers in the app that payments and payouts are delayed (docs/02, section 12).
3. Nothing to undo afterwards: the worker catches up by itself. Watch [Transfers backlog](#transfers-backlog) go back to zero.

## Transfers backlog

A payout or refund that is due has waited five minutes to be sent. Check, in order: is the worker running ([Worker stalled](#worker-stalled))? Are payouts paused (then this is expected)? Is the provider failing (`worker.outbox` errors in the log)? Each transfer has one reference, so a slow send never pays twice.

## Callbacks backlog

A provider callback that is due has waited five minutes. Check the worker and the `worker.inbox` errors. Callbacks are only a hint: the worker also asks the provider about open payments every polling round, so money is still found, only later.

## People work waiting

An item in the back office's work queue has waited more than a day. Open the work queue as a role that handles that topic (the topic is on the alert) and deal with the oldest items.

## Telegram backlog

A Telegram message that is due has waited 15 minutes. Telegram may be refusing the bot's token (`TELEGRAM_TOKEN_REFUSED` in the log: check the token with the owner), limiting the bot (it waits and tries again by itself), or blocked in the country. Nothing about money depends on Telegram: the web app and its notices carry every step.

## Webhooks backlog

A webhook delivery that is due has waited an hour. Usually one business's receiver is down; deliveries are retried with growing waits and then marked failed, and the business can resend them from its developer screens. If many businesses are affected at once, check the worker and outbound network.

## Service down

Prometheus cannot read one process's measurements. Check that the process is running and healthy (`/healthz`, `/readyz` on the API port), and that the metrics port is reachable from the monitoring node only.

## Worker stalled

A worker has not finished a round for two minutes. A round waits on the database and on outside services, each with a time limit, so a long stall usually means the database is unreachable or the process is stuck. Check `/readyz`, the log, and the database's own state. Restarting a worker is safe: work it held is picked up again after its lease ends.

## Worker step failing

One of the worker's steps failed more than five times in 15 minutes. The log line `worker.<step>` gives the kind and code of the error. A provider outage shows as failures in `outbox`, `poll_payments`, `poll_payouts`; the work is kept and tried again.

## Database figures unreadable

The service cannot read the figures it reports about queues and payouts (`escrow_observe_ok` is 0), so other alerts may be blind. The log says `metrics` with the error's kind. Usually the database is overloaded or unreachable; check it first.

## Error rate

More than 1% of requests end in a server error. The log has a `request` line for each, with the error's kind and code, never its message. Look for one route or one cause; check the database and the provider.

## Slow requests

The slowest 5% of reads (300 ms) or writes (500 ms) are over target (docs/02, section 9). Find the slow route from `escrow_http_request_duration_seconds` by route, then check the database (locks, slow queries) and the number of processes.

## Event loop lag

A process runs what is due more than half a second late: it is short of CPU, or something is doing heavy work in one go. Check the machine's load and the process's memory (`escrow_process_resident_memory_bytes`).

## Not yet measured

- **Reconciliation breaks** (docs/03, section 2.5; check 6): reconciliation against the provider's settlement report is not built yet. It needs the provider's report format.
- **Database standby down, backups late**: measured by the database's own exporter once the servers exist (docs/02, section 10).
- **Customer notices** (cancelled, disputed and the rest) wait in the outbox for a sender of their own, SMS, which waits on the owner's choice of provider. They are not measured until something sends them.
