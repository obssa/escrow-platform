# Spike: background-job engines

A throwaway test, kept so the result can be checked and run again. Nothing here ships. The decision it led to is `docs/adr/0002-background-jobs.md`.

It runs the same payout-shaped job on three engines (our own outbox, pg-boss, DBOS), directly against PostgreSQL and through PgBouncer in transaction mode, in three scenarios: steady, a worker killed and restarted, and a worker killed and replaced by a different one.

## Run it

Needs Docker. From the repository root:

```
docker compose -f spikes/workflows/compose.yaml up -d --wait
pnpm --filter @escrow/spike-workflows bench            # all engines, about 15 minutes
pnpm --filter @escrow/spike-workflows bench outbox     # one engine
docker compose -f spikes/workflows/compose.yaml down
```

Results are written to `results.json` (or `results-<engine>.json`). Smaller runs: set `STEADY_JOBS`, `CRASH_JOBS` and `PROVIDER_LATENCY_MS`.

## Files

- `src/job.ts`: the job and the simulated provider, and the tables that count what happened.
- `src/worker.ts`: one worker process for one engine.
- `src/bench.ts`: sets up each engine, starts and kills workers, and measures.
