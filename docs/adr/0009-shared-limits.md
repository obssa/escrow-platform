# ADR 0009: Limits shared by every process of the service (R6)

Date: 6 Dec 2026 · Status: accepted

Until now each process of the API kept its own counts of requests (`accounts/address-limits.ts`): two processes
allowed twice the limit, and a restart forgot every count. R6 runs the service as several processes (docs/02,
section 9), so the limits that guard sign-in, the Mini App and API keys must be counted once for all of them. The
OWASP API Security checklist (docs/money-review.md, API2 and API4) left this, and unknown keys per address, for R6.

## 1. Where the counts are kept

In PostgreSQL, in an unlogged table `app.rate_counts` (migration 0067): one row per limit, partition and window,
with its count of requests.

| Option                    | For                                           | Against                                                                     |
| ------------------------- | --------------------------------------------- | --------------------------------------------------------------------------- |
| PostgreSQL (chosen)       | Already there and watched; nothing new to run | One more small write per limited request                                    |
| Valkey (or another cache) | Built for counters; fast                      | A new service to run, secure, watch and keep available, before it is needed |
| Per process (as before)   | No extra work per request                     | N processes allow N times the limit; a restart forgets everything           |

Unlogged: the counts are not written to the write-ahead log, so they cost little and are not copied to replicas. A
crash of the database forgets them, which lets at most one window's worth through again; nothing in them is a record
of anything. When the load test (R6) shows the writes matter, the same interface (`RateLimiter`) can be backed by
Valkey without touching the routes.

## 2. How a request is counted

- **A sliding window**: the count in this window plus the last window's, weighted by how much of it still overlaps
  (the window of a minute, 15 seconds in, counts three quarters of the last minute). It smooths the edge where a fixed
  window would allow twice the limit across the turn.
- **Counted only while it fits**: one upsert that adds one only if the total stays within the limit, so two processes
  at the same moment cannot both pass the last place. A request refused is not counted: a client that keeps trying
  while refused is not kept out for longer. A request that meets several limits is counted by those it passed before
  the one that refused it, so the narrowest is checked first (a person's before their organisation's).
- **Partitions**: an address (an IPv6 address by its /64, as before), an API key's id, a person's account id, or an
  organisation's id, its members' and its keys' apart.
- **Forgotten**: counts older than two of the longest window are deleted in the worker's polling rounds, a thousand at a time.
- **Tests and a single process** use the same interface counted in memory (`memoryLimiter`); the service uses the
  database (`databaseLimiter`).

| Limit          | Partition    | Quota                                 | Window     |
| -------------- | ------------ | ------------------------------------- | ---------- |
| `code`         | Address      | Sign-in codes asked for               | An hour    |
| `try`          | Address      | Codes, PINs, devices                  | 10 minutes |
| `options`      | Address      | Challenges and pages                  | 10 minutes |
| `mini_app`     | Address      | 60 Mini App requests                  | A minute   |
| `api_key`      | Key          | 600 requests                          | A minute   |
| `unknown_key`  | Address      | 20 keys that are not one              | 10 minutes |
| `person`       | Person       | 600 requests                          | A minute   |
| `organisation` | Organisation | 1,200 requests, members and keys each | A minute   |
| `deals_made`   | Person       | 30 deals proposed or bought           | An hour    |
| `payments`     | Person       | 30 payments started                   | 10 minutes |
| `exports`      | Person       | 20 statement exports                  | An hour    |
| `streams`      | Person       | 60 live streams opened                | 10 minutes |
| `link_miss`    | Address      | 30 link codes that are no link        | 10 minutes |

**Limits by who is asking** (audit S3, Dec 2026; docs/04, section 5). Once the caller is known, and before anything is
read or written, every request of a signed-in person counts for them, and so does the route's own limit (`deals_made`,
`payments`, `exports`, `streams`), whatever the request then finds. A proposal or a purchase through a link sent again
with its Idempotency-Key, whose answer is already kept, is not counted against `deals_made` again: a retry after a lost
answer is never refused (review of #197). Then a request made for an organisation, by a member acting for it with
`X-Escrow-Organisation` or by its key, counts for it: its members and its keys apart, so neither can lock the other
out, and only after membership is checked, so only its own people can use it up. A member using an organisation's own
routes (`/v1/orgs/:id/...`) without the header is counted as a person only. A key is held by its own limit and its
organisation's, not by the per-person ones: an integration makes deals for many buyers.

**Link codes that are no link** are counted like keys that are not keys: per address, and past thirty in ten minutes the
next is refused with 429. A real link is always shown, however many buyers open it from one address (a carrier's
shared address, a link posted in a large channel). When the web app names no address, its misses share one count.
The quotas are first guesses, set well above what one person does; the load test decides whether they change.

**Unknown keys**: each key that is not a key (a revoked one included) is counted against its address; past twenty in
ten minutes the next is refused with 429 instead of 401, which slows guessing. A real key is always looked up and never
refused for what others sent from its address: an old server still sending a revoked key, or a neighbour behind the
same NAT, cannot lock an organisation out (review of #161). Keys carry 256 random bits, so the limit is against load
and noise more than against finding one. The limits per
phone number (codes and tries for one number) stay as they are: they are kept in the database already.

## 3. What a client is told

The fields of draft-ietf-httpapi-ratelimit-headers-12 (an Internet-Draft, not yet a standard; the names may change
before it is one):

- `RateLimit-Policy: "api_key";q=600;w=60`: the limit, its quota and window in seconds.
- `RateLimit: "api_key";a=599;w=42`: how many are still allowed, and the effective window: the seconds until this
  window turns over.
- `Retry-After: 13` with a 429: the seconds until a request would be allowed again, the last window's weight included,
  so never earlier than the effective window's end (the draft's section 5). The same number is the `w` of a refusal.

When a request met more than one limit, the one closest to refusing it is told.

## 4. Known, for later

- The draft may change its field names before it is published; the SDK does not read them yet.
- Telegram's limits (one message a second to a chat, about thirty a second in all; ADR 0008) were kept by each worker
  process. Since #176 they are kept by every worker together, but not with these counts: a count per one-second window
  lets twice the quota through across a window's edge, and with a quota of one holds a chat to one message in two
  seconds. They are paced instead (`telegram/pace.ts`, `app.telegram_pace`): for each chat and for all chats, the
  earliest time the next message may go, timed by the database's clock so workers on different hosts agree. A chat gets
  at most one message in any 1000 ms; all chats a burst of 5, then one each 50 ms: at most 25 in any second. A message
  takes its turn under both or neither, waits when refused, and is never counted as failing. Each worker still sends at
  most 25 a round and one to a chat a round.
- An address behind a shared NAT (a mobile carrier) shares its limits with everyone behind it, as before. The load
  test and the first weeks of live traffic decide whether the quotas need changing.
