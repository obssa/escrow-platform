# ADR 0010: Live deal status (R6)

Date: 7 Dec 2026 · Status: accepted

A deal has two people, and often a business's team, looking at it at once. Until now the deal page showed what was
true when it was loaded: the buyer saw "Money held" only after reloading once the seller had marked the item delivered.
docs/02, section 9, planned server-sent events fed by Valkey pub/sub, about 10,000 connections per app server, falling
back to polling every 15 seconds. This records how it is built.

## 1. Where the changes come from

From PostgreSQL itself: a trigger on the records that change what the deal page shows calls `pg_notify` with the
deal's id (migration 0075), and each API process holds one connection that `LISTEN`s (`platform/live.ts`).

| Option                                  | For                                                                                                   | Against                                                                                                         |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| PostgreSQL LISTEN/NOTIFY (chosen)       | Already there; sent only when the change commits, never for one rolled back; no write path can forget | One connection per process that keeps its session, so not through PgBouncer in transaction mode                 |
| Valkey pub/sub                          | Built for fan-out                                                                                     | A new service to run, secure and watch; every write path must remember to publish, after its commit, or it lies |
| Polling every few seconds from the page | Nothing new                                                                                           | 30,000 pages asking every few seconds is most of the API's reads, for nothing most of the time                  |

The deciding reason is correctness: a trigger runs for every write, whichever code made it, and the notice goes out
only if the transaction commits. Publishing to Valkey from the application would have to happen after each commit, in
every flow that changes a deal, and a crash between the commit and the publish loses it. As in ADR 0009, the same
interface (`LiveFeed`) can be moved to Valkey later without touching the routes.

**What is told.** Only the deal's id, and only that it changed: never the change, a state, an amount or a person. A
page that hears it reads the deal again through the ordinary route, with its ordinary checks, so the stream can never
show more than the page is allowed to see. Notices that are the same in one transaction are sent once.

**What counts as a change.** The deal's state; its terms, confirmations and acceptances; its events; a payment,
payout or refund starting or changing state, or a payout held or released by staff; a cancellation asked or answered;
a dispute opening, changing, or getting an offer or appeal. An update that changes none of these columns (a poll
noting when it last asked the provider) says nothing, so a busy worker does not make every open page reload.

**Cost on the write path.** PostgreSQL takes a lock while a transaction that notified commits, so such commits queue
behind each other for a moment. The writes that notify are the deal's own steps, a few per deal; the nightly load run
(R6) includes them, and the 30,000-user run will show whether they matter. If they do, the trigger can move to a
statement-level one, or the feed to Valkey.

## 2. The connection that listens

- `LIVE_DATABASE_URL`: straight to PostgreSQL, or through a pool in session mode. Through PgBouncer in transaction mode
  `LISTEN` seems to work and hears nothing. Unset, it is `DATABASE_URL`, which is right in the sandbox and the tests.
- At start the service sends a notice through its own pool and checks that the feed hears it; if not, it says so in
  its log (`live`). It still starts: pages then fall back to checking by themselves.
- Lost, it is opened again after 2 seconds. Whatever changed while it was down is unknown, so every page watching is
  told to read its deal again, once when it is lost and once when it is back.

## 3. The stream

`GET /v1/deals/{id}/live` (a person, or a member acting for an organisation that may read deals; not an API key, which
has webhooks): the same check as reading the deal, then `text/event-stream`:

- `retry: 5000`, then `event: ready`; `event: changed` for each change (changes within 250 ms are told once); a comment
  every 25 seconds so proxies do not close a quiet stream; `X-Accel-Buffering: no` so they do not hold events back.
- It ends after 10 minutes and the browser opens it again, so a session that ended or a membership taken away stops it
  within that time.
- At most 10,000 streams per process (`LIVE_BUSY`, 503) and 10 per person (`TOO_MANY_LIVE`, 429). Every stream is ended
  when the server stops.

The web app passes the stream on from its own address (`/deals/{id}/live`): the browser never talks to the API. Any
answer but a stream becomes 204, which tells the browser not to try again. The page then checks every 15 seconds by
itself, and tries the stream again a minute later. While a lost stream is coming back it checks by itself too, and once
back it reads the deal for what it missed. Without JavaScript nothing changes: the page is as fresh as its last load.

## 4. Not done

- The Telegram Mini App and the business's deal list do not listen yet; they read on each open, as before.
- The back office does not: staff reading a case reload it, and each read is recorded with its reason (docs/04).
