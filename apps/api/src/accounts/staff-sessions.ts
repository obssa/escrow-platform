import { err, ok, type Result } from "@escrow/domain";
import { TS, UUID } from "../deals/agreement-flow.js";
import { transact } from "../platform/db.js";
import { type Answer, type IdempotencyError, idempotent, validIdempotencyKey } from "../platform/idempotency.js";
import type { AccountContext } from "./account-flow.js";

/** Why staff ended a person's sessions. */
export const END_SESSIONS_REASONS = ["takeover_suspected", "person_asked", "other"] as const;
export type EndSessionsReason = (typeof END_SESSIONS_REASONS)[number];

export type Ended = { readonly accountId: string; readonly sessionsEnded: number; readonly devicesForgotten: number };

/**
 * Staff end every session of one person and forget every device they trusted, in an account-takeover incident
 * (docs/04, section 9; docs/incidents.md). Protective, so never delayed by a second check.
 *
 * Whoever held a session is signed out at once. The person signs in again with an SMS code and their PIN or passkey,
 * and the device they sign in on is new: a payout to them waits as after any new device (docs/04, threats 3 and 4). Their
 * passkeys stay theirs. Recorded in their sign-in history, which is sealed, with the staff member and the reason.
 */
export async function endAllSessions(
  ctx: AccountContext,
  staffId: string,
  input: { readonly idempotencyKey: string; readonly accountId: string; readonly reason: EndSessionsReason },
): Promise<Result<Answer<Ended>, IdempotencyError | { readonly code: "NOT_FOUND" }>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return err({ code: "IDEMPOTENCY_KEY_INVALID" });
  if (!UUID.test(input.accountId)) return err({ code: "NOT_FOUND" });
  const request = { accountId: input.accountId, reason: input.reason };
  return transact(ctx.pool, (tx) =>
    idempotent(
      tx,
      { scope: `staff:${staffId} accounts.sessions.end_all`, key: input.idempotencyKey, request },
      async (): Promise<Result<Ended, { readonly code: "NOT_FOUND" }>> => {
        const found = await tx.query("SELECT 1 FROM app.accounts WHERE id = $1 AND mode = $2", [input.accountId, ctx.mode]);
        if (found.rows.length === 0) return err({ code: "NOT_FOUND" });
        const now = ctx.now();
        const sessions = await tx.query(
          `UPDATE app.sessions SET ended_at = ${TS(2)}, end_reason = 'ended_by_staff' WHERE account_id = $1 AND ended_at IS NULL RETURNING 1`,
          [input.accountId, now],
        );
        const devices = await tx.query(`UPDATE app.devices SET revoked_at = ${TS(2)} WHERE account_id = $1 AND revoked_at IS NULL RETURNING 1`, [
          input.accountId,
          now,
        ]);
        await tx.query(`INSERT INTO app.auth_events (mode, account_id, event, by_staff, reason, at) VALUES ($1, $2, 'ended_by_staff', $3, $4, ${TS(5)})`, [
          ctx.mode,
          input.accountId,
          staffId,
          input.reason,
          now,
        ]);
        return ok({ accountId: input.accountId, sessionsEnded: sessions.rows.length, devicesForgotten: devices.rows.length });
      },
    ),
  );
}
