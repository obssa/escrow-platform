import type pg from "pg";

/**
 * The job every engine runs: a payout, cut down to its shape.
 *
 *   1. reserve   a database write, safe to repeat (like "payout submitted" in the ledger)
 *   2. provider  a call to the outside world that takes time and sometimes fails
 *   3. confirm   a database write, safe to repeat (like "payout confirmed")
 *
 * The simulated provider records every call it receives, and moves money only once per
 * reference, as a real provider does with an idempotency reference. So for N jobs the
 * right answer is always: exactly N transfers and N confirmations. Extra calls are
 * harmless but show how much work an engine repeats after a crash.
 */

export const SCHEMA = `
  DROP SCHEMA IF EXISTS spike CASCADE;
  CREATE SCHEMA spike;
  CREATE TABLE spike.jobs (job_id text PRIMARY KEY, enqueued_at timestamptz NOT NULL DEFAULT clock_timestamp());
  CREATE TABLE spike.reserved (job_id text PRIMARY KEY);
  CREATE TABLE spike.confirmed (job_id text PRIMARY KEY, at timestamptz NOT NULL DEFAULT clock_timestamp());
  CREATE TABLE spike.provider_calls (id bigint GENERATED ALWAYS AS IDENTITY, job_id text NOT NULL);
  CREATE TABLE spike.provider_transfers (job_id text PRIMARY KEY);
  CREATE TABLE spike.handler_runs (id bigint GENERATED ALWAYS AS IDENTITY, job_id text NOT NULL, worker text NOT NULL);
`;

export interface JobSettings {
  /** How long the provider takes to answer, in milliseconds. */
  readonly providerLatencyMs: number;
  /** Share of calls that fail before the provider does anything. */
  readonly failBefore: number;
  /** Share of calls where the provider moves the money but the answer is lost. */
  readonly failAfter: number;
}

/** 200 ms is a realistic time for a payout call to a provider. */
export const SETTINGS: JobSettings = { providerLatencyMs: Number(process.env["PROVIDER_LATENCY_MS"] ?? 200), failBefore: 0.01, failAfter: 0.01 };

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class ProviderError extends Error {}

export function steps(db: pg.Pool, settings: JobSettings, worker: string) {
  return {
    started: async (jobId: string): Promise<void> => {
      await db.query("INSERT INTO spike.handler_runs (job_id, worker) VALUES ($1, $2)", [jobId, worker]);
    },
    reserve: async (jobId: string): Promise<void> => {
      await db.query("INSERT INTO spike.reserved (job_id) VALUES ($1) ON CONFLICT DO NOTHING", [jobId]);
    },
    provider: async (jobId: string): Promise<void> => {
      await pause(settings.providerLatencyMs);
      if (Math.random() < settings.failBefore) throw new ProviderError("provider unavailable");
      await db.query(
        `WITH c AS (INSERT INTO spike.provider_calls (job_id) VALUES ($1))
         INSERT INTO spike.provider_transfers (job_id) VALUES ($1) ON CONFLICT DO NOTHING`,
        [jobId],
      );
      if (Math.random() < settings.failAfter) throw new ProviderError("answer lost");
    },
    confirm: async (jobId: string): Promise<void> => {
      await db.query("INSERT INTO spike.confirmed (job_id) VALUES ($1) ON CONFLICT DO NOTHING", [jobId]);
    },
  };
}

export type Steps = ReturnType<typeof steps>;

/** The whole job in one go, for engines that retry a job as a whole. */
export async function wholeJob(s: Steps, jobId: string): Promise<void> {
  await s.started(jobId);
  await s.reserve(jobId);
  await s.provider(jobId);
  await s.confirm(jobId);
}
