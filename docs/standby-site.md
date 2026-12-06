# Standby site: the options

For the owner's decision in R6 (docs/07, Risks: "standby site decided in R6"). docs/02, section 10 plans one data centre in Addis Ababa. Inside it, Patroni and synchronous replication mean losing the database primary loses no confirmed write. Encrypted backups go to a second location. The target this paper is about: **recovery under one hour after losing the whole primary site** (docs/02, Performance targets).

## What any option must keep

- **Money first, availability second.** Within the data centre, replication is synchronous. Between sites it would be asynchronous, so the copy at the second site can be a few seconds behind. Whatever was written in those seconds is lost on failover: a payment confirmed, a release, a payout sent.
- **A payout lost that way can be paid twice.** A payout's reference at the provider is the payout's own id, made when the deal is released. If the release and its payout are lost, the deal is released again after failover and makes a new payout with a new reference. The provider cannot tell it is the same money. So, whichever option is chosen, failover follows the same order:
  1. Payouts stay paused, which is the books' check's own response too.
  2. The provider's list of transfers for the window around the failure is compared with the copy, by reference and by deal.
  3. Each transfer the copy does not know is recorded before payouts resume.

  Payments the copy lost are found the same way: the provider's callbacks are retried and the poll asks about open payments, but only reconciliation is certain.
- **A person decides to fail over, never a script.** Promoting the second site while the first is still writing would make two sets of books. The first site's database must be fenced (switched off, or cut off from the network) before the second is promoted. Within one site Patroni promotes automatically; between sites it does not.
- **The audit chain shows what was lost.** The service logs each newest audit hash outside the database. After a failover, the last logged hash may be one the promoted copy does not have. That is expected; the gap is the window to reconcile, and is kept as evidence.
- **Where the data may be is a legal question.** docs/04 assumes all personal data and backups stay in Ethiopia. **[Counsel]** A second site outside Ethiopia is not considered here until counsel says it may be.

## The options

| Option                         | What runs at the second site                                                                        | Recovery time                                                                                                 | Data at risk                                                                            | Running cost                               | Fits the 1-hour target                            |
| ------------------------------ | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------- |
| A. Backups only (today's plan) | Nothing; encrypted backups and the write-ahead log archive                                          | Hours: servers to obtain and set up, then a restore (`pnpm drill:restore` measures the restore part)          | Since the last archived log segment: about a minute if `archive_timeout` is set to 60 s | Storage only                               | No                                                |
| B. Pilot light                 | One database server replaying the primary's log; the app servers described in OpenTofu, not running | 30 to 60 minutes: fence, promote, start app servers from the same images, move DNS, reconcile, resume payouts | Seconds (streaming replication), a minute at worst (from the archive)                   | One database server and storage, always on | Yes, if drilled                                   |
| C. Warm standby                | A smaller copy of everything: database replica, one or two app servers, worker stopped              | 10 to 30 minutes: fence, promote, start the worker, move DNS, reconcile                                       | Seconds                                                                                 | About half of the primary site             | Yes                                               |
| D. Both sites serving          | Two writers                                                                                         | n/a                                                                                                           | n/a                                                                                     | n/a                                        | Not for a ledger: one set of books has one writer |

Under every option, reconciliation before payouts resume takes as long as it takes. The hour covers people being able to see their deals and pay again, not payouts flowing.

## Recommendation

**B, pilot light, at launch; C once volume justifies it.**

- B meets the target at the cost of one always-on database server.
- It reuses what exists: the same images, OpenTofu, and pgBackRest's archive as the fallback source of log.
- Moving from B to C later is just starting more servers; nothing about B has to be undone.
- A without B misses the target: getting servers in a new data centre takes longer than an hour.

The decision also needs:

1. **Which second data centre**, and a contract with it. docs/02 names carrier-neutral data centres in Addis Ababa. A second site in another city survives more (power, fibre cuts), but it adds latency to the replication link and makes it harder to reach.
2. **Who may fail over**, and how they are reached at night.
3. **A drill every quarter:** fail over to the second site in test mode, reconcile, and fail back, with the time each step took written down. This is like the monthly restore drill, which then covers option A's part.

## Once decided

These are build steps to add to docs/07 after the decision:

- The second site's servers in OpenTofu.
- The cross-site replica and its lag as a measurement, with an alert when the lag is above 30 seconds.
- A runbook section "Primary site lost" in `docs/incidents.md` covering: fence, promote, start, DNS, reconcile, resume.
- The quarterly drill, scripted like `drill:restore`.
