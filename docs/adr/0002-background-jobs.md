# ADR 0002: Keep our own outbox for background work; pg-boss is the fallback

Date: 29 Nov 2026 · Status: accepted, easy to reverse, confirmed 29 Nov 2026 (ADR 0004) · Answers the R1 technical test "Does DBOS hold up under our payout load and work with PgBouncer?"

## Decision

Background work (sending payouts, handling provider callbacks, the end of the checking time) keeps running on the outbox, callback inbox and worker loop already built in `apps/api` (built in R1 step 7). We do not add DBOS or pg-boss now.

If we later need what a job library offers out of the box (scheduled jobs, priorities, a dead-letter queue, rate limits), **pg-boss** is the fallback: it passed every correctness test below.

**DBOS is not chosen**, although it was the first choice in the original design. This reverses that choice.

## Why this was a question

The design pack said durable workflows should run on a library that keeps its state in our PostgreSQL, first choice DBOS, fallback pg-boss, to be tested in R1. By the time of the test, R1 step 7 had already built an outbox, an inbox and a worker loop, because the deal flow needed them. So the real question became: does either library do the job better than what we have?

## What was tested

The code is in `spikes/workflows`. It never ships. Results are in `spikes/workflows/results.json`.

**The job.** A payout reduced to its shape: a database write, a call to a simulated provider that takes 200 ms, and another database write. The provider fails 1% of calls before doing anything and loses the answer on another 1% after moving the money. Like a real provider, it moves money at most once per reference. So the right answer is always exactly one transfer and one confirmation per job.

**The setup.** PostgreSQL 18.7, and PgBouncer 1.26.1 in transaction mode in front of it (the mode our architecture uses). Two worker processes, each running 20 jobs at a time. DBOS 5.6.0 and pg-boss 12.38.2, the newest versions older than seven days. Run on the owner's Windows machine with Docker.

**The scenarios**, each run directly against PostgreSQL and through PgBouncer:

| Scenario | What happens                                                                                                                                       |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Steady   | 2,000 jobs, nothing goes wrong                                                                                                                     |
| Crash    | 1,000 jobs. When 40% are done, one worker is killed outright while it is holding unfinished jobs. The same worker starts again, as after a restart |
| Replaced | The same, but a different worker starts instead, as when a server is lost for good                                                                 |

## Results

Every job's money moved exactly once in every run. No engine paid twice.

| Engine          | Route     | Steady: jobs per second | Crash: seconds to finish after the kill | Replaced: outcome                   |
| --------------- | --------- | ----------------------: | --------------------------------------: | ----------------------------------- |
| Our outbox      | Direct    |                     126 |                                    11.5 | All finished, 11.6 s after the kill |
| Our outbox      | PgBouncer |                     132 |                                    10.2 | All finished, 11.6 s after the kill |
| pg-boss (tuned) | Direct    |                      76 |                                     9.1 | All finished, 9.3 s after the kill  |
| pg-boss (tuned) | PgBouncer |                      73 |                                    60.6 | All finished, 62.6 s after the kill |
| DBOS            | Direct    |                      38 |                                    16.4 | **20 of 1,000 jobs never finished** |
| DBOS            | PgBouncer |                      37 |                                    15.7 | **20 of 1,000 jobs never finished** |

What the numbers mean:

- **Throughput.** Our payout volume is in the low tens per second at peak (docs/02, section 9), so all three are fast enough. The differences reflect default settings and our test code as much as the engines, and should not be read as a ranking. DBOS was not tuned; its polling could likely be made faster.
- **Crash recovery.** Our outbox waits for the lease of the killed worker to run out (10 s in the test). pg-boss looks for abandoned jobs every 60 s by default; the test set this to 5 s. Even so, through PgBouncer it took about 60 s in both failure runs. The cause was not found.
- **The replaced worker.** When a DBOS worker dies and a different one takes its place, the jobs the dead worker was holding stay unfinished. This is how DBOS is designed, not a fault in the test: on start, a DBOS worker recovers only the jobs it held itself. Someone, or some code, must call `DBOS.recoverWorkflows` with the dead worker's name. Our outbox and pg-boss both hand the jobs to whichever worker is alive.
- **Repeated work.** DBOS repeated no completed step after a crash: it records each step as it finishes. Our outbox and pg-boss rerun a whole job, about 2% extra calls to the provider in the test. This is harmless only because every money step already has its own idempotency key and the provider deduplicates by reference. That rule (CLAUDE.md, rule 2) is what makes rerunning safe.
- **PgBouncer.** All three work in transaction mode. DBOS needs its LISTEN/NOTIFY feature turned off there; it has a setting for this and also detects the pooler by itself.

## Reasons for the decision

1. Our outbox passed every test, including the one DBOS failed, and was the fastest here.
2. It adds no packages. DBOS brings five runtime dependencies and its own database schema with its own migrations. pg-boss brings one package and its own schema.
3. DBOS's main strength is not needed. It records each step of a long-running piece of code so that a crash resumes it where it stopped. Our deals are state machines stored in tables, with timers as rows and every money step safe to repeat. A crash simply leaves a row to be taken again.
4. DBOS's recovery model needs every worker to keep a stable name and needs an action when a server is lost. For one operator, that is one more thing to get wrong during an incident.

## What we now have to build ourselves

Choosing our own code means owning what a library would have given us. Before R2:

- A dead-letter rule: a row that keeps failing goes to a person after a set number of attempts instead of retrying for ever.
- Retry with growing delays, rather than the fixed delay used now.
- A schedule table for daily jobs such as reconciliation.
- Counts of waiting, held and failed rows for the dashboards.
- A timeout on every provider call, shorter than the lease. `apps/api` holds rows for 60 s; the provider calls have no timeout of their own yet. Without one, a call that hangs past the lease lets a second worker start the same payout. The provider reference still stops a second transfer, but the timeout is the proper guard.

## When to look again

If any of these become true: we need workflows that wait for days inside running code; the list above grows into a library of its own; or the load test in R6 shows the outbox is the bottleneck. pg-boss would be the first thing to try, with a fresh look at its slow recovery through PgBouncer.
