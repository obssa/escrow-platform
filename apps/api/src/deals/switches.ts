import { ok, type Result } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { transact } from "../platform/db.js";
import { type Answer, type IdempotencyError, idempotent } from "../platform/idempotency.js";
import { type Context, MS, TS } from "./agreement-flow.js";

/**
 * The switches staff can flip in an incident (docs/04, section 9), each a row of `app.switches` with every change kept in
 * `app.switch_events`:
 *
 * - `payouts_paused`: no payout or refund is handed to the provider (release-flow.ts, refund-flow.ts).
 * - `funding_paused`: no new payment is opened at the provider (funding-flow.ts). Payments already open carry on, and
 *   money that arrives is still confirmed and booked: a pause never refuses money that was paid.
 */
export const SWITCHES = ["payouts_paused", "funding_paused"] as const;
export type SwitchName = (typeof SWITCHES)[number];

export type SwitchView = {
  readonly paused: boolean;
  readonly changedById: string;
  readonly changedAt: number;
};

/**
 * Sets a switch and records who did it. Taking the switch's row lock waits for any transaction that read it with
 * FOR SHARE and has not finished (handing a payout or refund over), so once this commits, nothing that checks it that way
 * starts. Starting a payment reads it without FOR SHARE: a start already past its check may still open its payment.
 */
export async function writeSwitch(tx: Queryable, ctx: Context, name: SwitchName, operatorId: string, on: boolean): Promise<null> {
  await tx.query(`UPDATE app.switches SET is_on = $2, changed_by = $3, changed_at = ${TS(4)} WHERE name = $1`, [name, on, operatorId, ctx.now()]);
  await tx.query(`INSERT INTO app.switch_events (name, is_on, changed_by, at) VALUES ($1, $2, $3, ${TS(4)})`, [name, on, operatorId, ctx.now()]);
  return null;
}

/** The same, for a person through the API: with an idempotency key, so a repeated request is recorded once. */
export function flipSwitch(
  ctx: Context,
  name: SwitchName,
  operatorId: string,
  input: { readonly idempotencyKey: string; readonly paused: boolean },
  scope: string,
): Promise<Result<Answer<{ readonly paused: boolean }>, IdempotencyError>> {
  const id = { scope: `staff:${operatorId} ${scope}`, key: input.idempotencyKey, request: { paused: input.paused } };
  return transact(ctx.pool, (tx) =>
    idempotent(tx, id, async (): Promise<Result<{ readonly paused: boolean }, never>> => {
      await writeSwitch(tx, ctx, name, operatorId, input.paused);
      return ok({ paused: input.paused });
    }),
  );
}

/** A switch as staff see it: whether it is on, and who last changed it and when. */
export async function readSwitch(ctx: Context, name: SwitchName): Promise<SwitchView> {
  const result = await ctx.pool.query(
    `SELECT is_on AS paused, changed_by AS "changedById", ${MS("changed_at")} AS "changedAt" FROM app.switches WHERE name = $1`,
    [name],
  );
  const row = result.rows[0] as { paused: boolean; changedById: string; changedAt: string };
  return { paused: row.paused, changedById: row.changedById, changedAt: Number(row.changedAt) };
}
