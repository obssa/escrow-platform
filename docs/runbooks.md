# Runbooks

Status: draft · Last checked: 6 Dec 2026

What to do when an alert in `infra/monitoring/alerts.yml` fires. Each section has the alert's name as its heading; a test (`apps/api/src/runtime/alerts.test.ts`) checks that every alert has one. The measurements are described in `docs/02-architecture.md`, section 11, and served on each process's `METRICS_PORT`.

Rules that hold in every case:

- Money is never moved by hand in the database. Corrections are new reversing entries, made by the tools that make them.
- When unsure whether money may go out twice or to the wrong place, pause payouts first (back office: Payouts, the pause switch; or `PUT /v1/staff/switches/payouts-paused`), then look. Pausing is always safe: nothing is lost, payouts wait.
- Logs hold no personal data. To see a person's deal, use the back office.
- Write down what was found and done in the work queue item or in the incident record.

## Books check failed

`escrow_books_check_ok` is 0. The worker's hourly check of the books (docs/03, section 2.3) found something wrong, or could not finish. When it finds money wrong (a negative balance, a changed entry, drift, a shortfall in coverage), it pauses payouts and refunds by itself. When it only could not check something (the provider's balance did not come, or the check itself failed), it says so and pauses nothing. While a person has let payouts go on despite a finding, each check says it again, and this alert fires again each hour.

1. Read the service's log for `worker.books` lines: each names what was found (`negative:...`, `tampered:...`, `coverage ...`, `drift ...`) and never personal data.
2. **Coverage below 100%** (the provider's balance does not cover what is owed to customers): compare the provider's dashboard with the books' total of customer money. Do not switch payouts back on until the difference is explained.
3. **Tampered entries or drift**: treat as an incident. Keep payouts paused, take a copy of the database, and check the audit log (`docs/03`, section 9).
4. **Could not finish** (the provider did not answer, or the database failed): nothing was paused for it. See whether the next hourly check passes; if the provider is down, see [Provider unavailable](#provider-unavailable).
5. Once paused, only a person switches payouts back on, after the cause is known. The decision is recorded.

## Books not checked

No check of the books for two hours. The worker checks them once at start and then every hour; the time reads as the start until the first check ends, so a first check that never ends fires this too. Usually the worker is stalled (see [Worker stalled](#worker-stalled)). Find the process whose `escrow_books_last_check_timestamp_seconds` is oldest and read its log.

## Payouts paused

Payouts and refunds have been paused for 15 minutes. If a person paused them, confirm it is still meant. If the books' check paused them (`changed_by` is `system:books` in the back office), follow [Books check failed](#books-check-failed).

## Funding paused

New payments have been paused for 15 minutes (back office, Switches). Buyers cannot start paying and no deal is made from a payment link; a payment already open can still be paid. Confirm it is still meant, and say in the app why paying waits. Deals' times to pay keep running while it is on: look at the deals waiting for payment, and tell the owner, who decides whether to extend them when paying is allowed again. See [docs/incidents.md](incidents.md).

## Sign-in codes withheld

More than 500 sign-in codes were asked for in the last hour, the ceiling in `apps/api/src/accounts/account-flow.ts` (ADR 0005). Past it, codes to numbers without an account are stored and answered as sent but never sent, so people trying to join get no SMS and are not told; people with an account still get theirs, and those who signed in before need none (a trusted device and PIN, or a passkey). Usually someone is asking for codes from many addresses to run up SMS costs. Look at `escrow_http_requests_total` for `POST /v1/auth/codes` and at the 429s by limit (`code`, `code_wide`) to see where it comes from, and block those networks at the edge. Raise the ceiling only if the demand is real, for example after a launch.

## Proxy not named

Requests reach the API from a private address with `X-Forwarded-For`, and `TRUST_PROXY` is empty: a load balancer or reverse proxy was put in front without being named. Every request then counts against the proxy's own address, so one busy proxy makes everyone wait on the same limits (sign-in codes, link reads). Name the proxy's addresses in `TRUST_PROXY` (ADR 0005) and restart, but only if that proxy sets or appends `X-Forwarded-For` itself (an HTTP reverse proxy or application load balancer). A balancer that only passes connections on (TCP mode, a network load balancer, kube-proxy) forwards whatever header the caller wrote: naming it would let anyone choose the address they are counted under and escape the limits by address. For one of those, keep the caller's own source address instead (proxy protocol off, client address preserved), and leave it out of `TRUST_PROXY`. If nothing should be in front, find what sends the header from inside the network.

## Notify queue filling

The database's queue of notices for live deal status (ADR 0010) is over half full. A notice stays queued until every connection that listens has read it, so one listener that stopped reading (a process hung, or a connection held open in a transaction) fills it. Once full, every write that would notify fails: payments, payouts and refunds among them. Find the listening connections (`SELECT pid, application_name, state, xact_start FROM pg_stat_activity WHERE query LIKE 'LISTEN%'`), and restart the API process that holds the stuck one; ending its connection (`pg_terminate_backend`) frees the queue at once, and the process opens a new one by itself. Pages fall back to checking by themselves meanwhile.

## Replica not in use

Dashboards, lists and statements read from the read replica (ADR 0011) only while it is less than two seconds behind the primary; for ten minutes they have read from the primary instead. Nothing is wrong for customers: they are answered, by the primary, which does more work. `escrow_replica_lag_seconds` says how far behind it was when last measured (not a number while it cannot be measured), and the log says `replica` with the reason when it stopped being used: it cannot be reached, its check took too long, it is not a replica (not in recovery), its login has too much power, or reads on it failed (it then rests for up to ten minutes). Check that the replica is running and still streaming from the primary (`SELECT status, sender_host FROM pg_stat_wal_receiver` on it), and how far behind it is (`SELECT client_addr, replay_lag FROM pg_stat_replication` on the primary). A replica that is far behind catches up by itself; one that stopped streaming needs the database team. Never point `READ_REPLICA_URL` at the primary to silence this: the primary already answers.

## Audit log problem

The audit log's watch reported a problem: a record changed, a gap in the chain, a seal that does not match, or the audit check could not run. Read the `worker.audit` lines in the log; these errors are written in full. A changed record is an incident: keep a copy of the database and of the logged `audit_head` hashes, and follow the restore procedure (`pnpm drill:restore` shows how) only after the copy is safe.

## Transfer stuck

A payout or refund was given to the provider more than a day ago and is not confirmed (counted from when it was last sent, not from when it was made). The worker asks the provider about it every polling round.

1. Find its deal in the back office and look up the transfer's reference in the provider's dashboard.
2. If the provider paid it, the next poll confirms it; if the provider's answer is unclear, it goes to a person as `NEEDS_ATTENTION`.
3. Never send it again by hand. A payout is sent again only with **Send it again** on the deal's page, after the provider has said it failed.

## Transfer needs attention

A payout or refund has waited an hour for a person (`NEEDS_ATTENTION`): the provider refused it, the destination is wrong, or its answer was unclear. The work queue item says why. Fix the cause with the seller or buyer, then use **Send it again**, **Lift the hold** or **Book it as made** on the deal's page in the back office. Each is recorded with who did it.

## Work set aside

The worker tried a message many times and gave up, within the last hour (`escrow_queue_newest_set_aside_seconds`). The work queue shows it as `worker.set_aside` with the last error code. Fix the cause (a provider outage, a bad destination), then **Retry it** from the work queue.

## Provider unavailable

The payment provider has not answered for ten minutes: after five calls in a row with no answer, each process stops calling it for 30 seconds, then tries one call (`provider_unavailable` and `provider_answering` in the log). Only no answer counts: no connection, a cut-off, a server error or "too many requests". A refusal, an answer outside its transfer hours or one that cannot be read is an answer, and never opens it. Meanwhile payments cannot start, and payouts, refunds and checks of payments wait; nothing is booked as paid or failed, and each is asked again under its own reference once the provider answers.

1. Check the provider's status page and tell the owner's contact there.
2. If it lasts, tell customers in the app that payments and payouts are delayed (docs/02, section 12).
3. Nothing to undo afterwards: the worker catches up by itself. Watch [Transfers backlog](#transfers-backlog) go back to zero.

## Transfers backlog

A payout or refund that is due has waited five minutes for a worker to take it: the workers are not keeping up, or not taking work at all. A message the worker took and put off (payouts paused, a wait before paying, the provider not answering) is not due again until its wait ends, so it does not count here; a provider that does not answer shows as [Provider unavailable](#provider-unavailable). Check that the workers are running ([Worker stalled](#worker-stalled)) and how busy the database is. Each transfer has one reference, so a slow send never pays twice.

## Callbacks backlog

A provider callback that is due has waited five minutes for a worker to take it. Check the workers and the `worker.inbox` errors. Callbacks are only a hint: the worker also asks the provider about open payments every polling round, so money is still found, only later.

## People work waiting

An item in the back office's work queue has waited more than a day. Open the work queue as a role that handles that topic (the topic is on the alert) and deal with the oldest items.

## Telegram backlog

A Telegram message has waited an hour to be sent. Telegram may be refusing the bot's token (`TELEGRAM_TOKEN_REFUSED` in the log: check the token with the owner), limiting the bot (it waits and tries again by itself), or blocked in the country. Nothing about money depends on Telegram: the web app and its notices carry every step.

## Webhooks backlog

A webhook delivery has been neither delivered nor given up for six hours. Usually one business's receiver is down; deliveries are retried with growing waits and then marked failed, and the business can resend them from its developer screens. If many businesses are affected at once, check the worker and outbound network.

## Service down

Prometheus cannot read one process's measurements. Check that the process is running and healthy (`/healthz`, `/readyz` on the API port), and that the metrics port is reachable from the monitoring node only.

## Worker stalled

A worker has not finished a round for two minutes. A round waits on the database and on outside services, each with a time limit, so a long stall usually means the database is unreachable or the process is stuck. Check `/readyz`, the log, and the database's own state. Restarting a worker is safe: work it held is picked up again after its lease ends.

## Worker step failing

One of the worker's steps failed more than five times in 15 minutes. The log line `worker.<step>` gives the kind and code of the error. A provider outage shows as failures in `outbox`, `poll_payments`, `poll_payouts`; the work is kept and tried again.

## Database figures unreadable

A process cannot read the figures it reports about queues and payouts in time (`escrow_observe_ok` is 0): it reads them on a connection of its own, each statement within 2 s and the whole within 3 s. Meanwhile it serves the last figures it read, so the money alerts see old figures. The log says `metrics` with the error's kind. Usually the database is overloaded or unreachable; check it first.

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
