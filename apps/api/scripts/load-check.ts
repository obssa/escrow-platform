import { checkLedger } from "@escrow/ledger";
import pg from "pg";

/**
 * After a load run (infra/load/k6/escrow.js): waits for every deal the run released to be paid out to its seller, then
 * checks the books. Fails unless every deal the run started is finished (a deal stuck part way, say never funded, fails
 * it: review of #185), at least one deal finished, and the books balance.
 *
 *   RUN=k6_abc pnpm --filter @escrow/api load-check
 */

const RUN = process.env["RUN"] ?? "";
const OWNER = process.env["MIGRATION_DATABASE_URL"] ?? "postgres://escrow_owner:local-owner@127.0.0.1:54329/escrow";
const APP = process.env["DATABASE_URL"] ?? "postgres://escrow_api:local-app@127.0.0.1:54329/escrow";
const WAIT_MS = Number(process.env["WAIT_MS"] ?? 180_000);

if (!/^k6_[A-Za-z0-9_]+$/.test(RUN)) {
  console.error("RUN must name the load run (k6_...), as k6 printed it.");
  process.exit(2);
}

/** The run's whole deals, by state: the deals made only to be read are left out, since nobody pays them. */
async function byState(owner: pg.Client): Promise<Record<string, number>> {
  const found = await owner.query("SELECT state, count(*)::int AS n FROM app.deals WHERE buyer_id LIKE $1 GROUP BY state ORDER BY state", [
    `${RUN.replaceAll("_", "\\_")}\\_b%`,
  ]);
  return Object.fromEntries((found.rows as { state: string; n: number }[]).map((row) => [row.state, row.n]));
}

const owner = new pg.Client({ connectionString: OWNER });
await owner.connect();
const began = Date.now();
let states = await byState(owner);
// Released and not yet paid out: the worker is still sending the payout.
while ((states["ACCEPTED"] ?? 0) > 0 && Date.now() - began < WAIT_MS) {
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  states = await byState(owner);
}
await owner.end();

const app = new pg.Client({ connectionString: APP });
await app.connect();
const books = await checkLedger(app);
await app.end();

const completed = states["COMPLETED"] ?? 0;
const unfinished = Object.entries(states)
  .filter(([state]) => state !== "COMPLETED")
  .reduce((sum, [, n]) => sum + n, 0);
console.log(JSON.stringify({ run: RUN, dealsByState: states, waitedSeconds: Math.round((Date.now() - began) / 1000), booksBalance: books.ok }, null, 2));
if (unfinished > 0) console.error(`${unfinished} deals did not finish within ${WAIT_MS / 1000} s of the run's end.`);
if (completed === 0) console.error("No deal finished.");
if (!books.ok) console.error("The books do not balance.");
process.exit(unfinished === 0 && completed > 0 && books.ok ? 0 : 1);
