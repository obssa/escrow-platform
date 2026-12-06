import { err, ok, type Result } from "@escrow/domain";
import { TS, UUID } from "../deals/agreement-flow.js";
import { transact } from "../platform/db.js";
import { type Answer, type IdempotencyError, idempotent, validIdempotencyKey } from "../platform/idempotency.js";
import type { AccountContext } from "./account-flow.js";

/** Why staff ended a person's sessions. */
export const END_SESSIONS_REASONS = ["takeover_suspected", "person_asked", "other"] as const;
export type EndSessionsReason = (typeof END_SESSIONS_REASONS)[number];

export type Ended = {
  readonly accountId: string;
  readonly sessionsEnded: number;
  readonly devicesForgotten: number;
  readonly passkeysRemoved: number;
  readonly telegramUnlinked: number;
};

/**
 * Staff end every session of one person and forget every device they trusted, in an account-takeover incident
 * (docs/04, section 9; docs/incidents.md). Protective, so never delayed by a second check.
 *
 * Whoever held a session is signed out at once, and nothing they added lets them back in (review of #183): every passkey is
 * removed (signing in with one needs no SMS code), every Telegram account linked is unlinked, and a link code not yet
 * used no longer works. The person signs in again with an SMS code and their PIN, on a device that is new: a payout to
 * them waits as after any new device (docs/04, threats 3 and 4). They add their passkeys and Telegram again themselves.
 * Recorded in their sign-in history, which is sealed, with the staff member and the reason.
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
        // The account's lock, which every sign-in takes too: one at the same moment ends before this, or starts after it.
        const found = await tx.query("SELECT 1 FROM app.accounts WHERE id = $1 AND mode = $2 FOR UPDATE", [input.accountId, ctx.mode]);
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
        const passkeys = await tx.query(`UPDATE app.passkeys SET removed_at = ${TS(2)} WHERE account_id = $1 AND removed_at IS NULL RETURNING 1`, [
          input.accountId,
          now,
        ]);
        const telegram = await tx.query(
          `UPDATE app.telegram_links SET unlinked_at = ${TS(3)}, unlinked_by = 'by_staff' WHERE mode = $1 AND person_id = $2 AND unlinked_at IS NULL RETURNING 1`,
          [ctx.mode, input.accountId, now],
        );
        await tx.query(
          `UPDATE app.telegram_link_codes SET used_at = ${TS(3)} WHERE mode = $1 AND person_id = $2 AND used_at IS NULL AND expires_at > ${TS(3)}`,
          [ctx.mode, input.accountId, now],
        );
        await tx.query(`INSERT INTO app.auth_events (mode, account_id, event, by_staff, reason, at) VALUES ($1, $2, 'ended_by_staff', $3, $4, ${TS(5)})`, [
          ctx.mode,
          input.accountId,
          staffId,
          input.reason,
          now,
        ]);
        return ok({
          accountId: input.accountId,
          sessionsEnded: sessions.rows.length,
          devicesForgotten: devices.rows.length,
          passkeysRemoved: passkeys.rows.length,
          telegramUnlinked: telegram.rows.length,
        });
      },
    ),
  );
}
