import { err, ok, type Result } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { confirmTransfer } from "@escrow/payments";
import { transact } from "../platform/db.js";
import { type Answer, type IdempotencyError, idempotent, validIdempotencyKey } from "../platform/idempotency.js";
import { MS, TS, UUID } from "./agreement-flow.js";
import { type AttemptKind, type NotMadeError, RULING_WAITS_MS, type UnknownAttempt } from "./attempts.js";
import { bookRefundNotMade, noteRefundRuling, refundForRuling } from "./refund-flow.js";
import { bookPayoutNotMade, notePayoutRuling, payoutForRuling, type ReleaseContext } from "./release-flow.js";
import { bounded, PROVIDER_CALL_MS } from "./sending.js";

/**
 * Two people book a payout or refund as never made (security audit, Dec 2026, M2-M3; migration 0082).
 *
 * Chapa never answers that it has no record of a transfer or refund, and finds a refund only by the id a lost answer
 * held. So a payout or refund whose outcome stays unknown could never leave "sent": a person was told after a day, but
 * nothing they could do moved the money. Now one person, having checked with the provider, puts forward that it was
 * never made, saying how they know (a short code, never free text); a second person approves it within a day. The
 * provider is asked once more before it is booked, and it is booked only while it is still the attempt they ruled on.
 * The reference stays watched, and a requeue still asks the provider about it: only its silence counts as "not made".
 * While a ruling waits, nothing more is sent under the reference. Each step is kept in the payout's or refund's own
 * history (sealed into the audit log) with the person and the evidence.
 */

/** How a person knows the provider never made it. */
export const NOT_MADE_EVIDENCE = ["PROVIDER_DASHBOARD_SHOWS_NONE", "PROVIDER_SUPPORT_CONFIRMED_NONE"] as const;
export type NotMadeEvidence = (typeof NOT_MADE_EVIDENCE)[number];

export { RULING_WAITS_MS };

export type RulingError =
  | NotMadeError
  | IdempotencyError
  /** A ruling on this payout or refund is already waiting for a second person. */
  | { readonly code: "RULING_OPEN" }
  /** Decided, or waited too long. */
  | { readonly code: "CHANGE_CLOSED" }
  /** Nobody approves what they put forward. */
  | { readonly code: "SAME_PERSON" }
  /** Asked once more, the provider says it has it, made or on its way. */
  | { readonly code: "PROVIDER_STILL_HAS_IT" }
  /** Asked once more, the provider reports it failed, or answers oddly: the usual handling books that, not a ruling. */
  | { readonly code: "PROVIDER_ANSWERED" };

export type Ruling = {
  readonly id: string;
  readonly kind: AttemptKind;
  /** The payout's or refund's id. */
  readonly ownerId: string;
  readonly reference: string;
  readonly attempt: number;
  readonly evidence: NotMadeEvidence;
  readonly proposedBy: string;
  readonly proposedAt: number;
  readonly state: "OPEN" | "APPROVED" | "REFUSED" | "LAPSED";
  readonly decidedBy: string | null;
  readonly decidedAt: number | null;
};

const COLUMNS = `id, kind, owner_id::text AS "ownerId", reference::text AS reference, attempt, evidence, proposed_by AS "proposedBy",
  ${MS("proposed_at")} AS "proposedAt", state, decided_by AS "decidedBy", ${MS("decided_at")} AS "decidedAt"`;

type RulingRow = Ruling & { readonly requests: number };

const asRuling = (row: Record<string, unknown>): Ruling => ({
  id: row["id"] as string,
  kind: row["kind"] as AttemptKind,
  ownerId: row["ownerId"] as string,
  reference: row["reference"] as string,
  attempt: Number(row["attempt"]),
  evidence: row["evidence"] as NotMadeEvidence,
  proposedBy: row["proposedBy"] as string,
  proposedAt: Number(row["proposedAt"]),
  state: row["state"] as Ruling["state"],
  decidedBy: (row["decidedBy"] as string | null) ?? null,
  decidedAt: row["decidedAt"] === null ? null : Number(row["decidedAt"]),
});

async function readRuling(db: Queryable, ctx: ReleaseContext, rulingId: string, lock: boolean): Promise<RulingRow | null> {
  if (!UUID.test(rulingId)) return null;
  const found = await db.query(`SELECT ${COLUMNS}, requests FROM app.not_made_rulings WHERE id = $1 AND mode = $2${lock ? " FOR UPDATE" : ""}`, [
    rulingId,
    ctx.mode,
  ]);
  const row = found.rows[0] as Record<string, unknown> | undefined;
  return row === undefined ? null : { ...asRuling(row), requests: Number(row["requests"]) };
}

const lapsed = (ruling: Ruling, now: number): boolean => now - ruling.proposedAt >= RULING_WAITS_MS;

/** The payout or refund as it is now, if it may be ruled never made. */
const unknownAttempt = (ctx: ReleaseContext, kind: AttemptKind, id: string, db: Queryable = ctx.pool): Promise<Result<UnknownAttempt, NotMadeError>> =>
  kind === "payout" ? payoutForRuling(ctx, id, db) : refundForRuling(ctx, id, db);

/** Keeps a step of a ruling in the payout's or refund's own history. */
const noteRuling = (
  tx: Queryable,
  ctx: ReleaseContext,
  ruling: { readonly kind: AttemptKind; readonly ownerId: string; readonly evidence: string },
  event: "propose_not_made" | "refuse_not_made",
  operatorId: string,
): Promise<void> =>
  ruling.kind === "payout"
    ? notePayoutRuling(tx, ctx, ruling.ownerId, event, operatorId, ruling.evidence)
    : noteRefundRuling(tx, ctx, ruling.ownerId, event, operatorId, ruling.evidence);

/** A person who has checked with the provider puts forward that a payout or refund was never made. */
export async function proposeNotMade(
  ctx: ReleaseContext,
  operatorId: string,
  input: { readonly idempotencyKey: string; readonly kind: AttemptKind; readonly id: string; readonly evidence: NotMadeEvidence },
): Promise<Result<Answer<Ruling>, RulingError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return err({ code: "IDEMPOTENCY_KEY_INVALID" });
  if (!UUID.test(input.id)) return err({ code: "NOT_FOUND" });
  const id = {
    scope: `staff:${operatorId} not_made.propose`,
    key: input.idempotencyKey,
    request: { kind: input.kind, id: input.id.toLowerCase(), evidence: input.evidence },
  };
  // Checked inside the stored work, so a repeat of a proposal that went through is answered as it was, whatever has
  // happened to the payout or refund since (review of #207).
  return transact(ctx.pool, (tx) =>
    idempotent(tx, id, async (): Promise<Result<Ruling, RulingError>> => {
      const found = await unknownAttempt(ctx, input.kind, input.id, tx);
      if (!found.ok) return found;
      const attempt = found.value;
      const now = ctx.now();
      // A ruling that waited too long no longer stands in the way of a new one.
      await tx.query(
        `UPDATE app.not_made_rulings SET state = 'LAPSED', decided_at = ${TS(4)}
          WHERE kind = $1 AND owner_id = $2 AND mode = $3 AND state = 'OPEN' AND proposed_at <= ${TS(5)}`,
        [attempt.kind, attempt.ownerId, ctx.mode, now, now - RULING_WAITS_MS],
      );
      const made = await tx.query(
        `INSERT INTO app.not_made_rulings (mode, kind, owner_id, reference, attempt, requests, evidence, proposed_by, proposed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ${TS(9)})
         ON CONFLICT (kind, owner_id) WHERE state = 'OPEN' DO NOTHING RETURNING ${COLUMNS}`,
        [ctx.mode, attempt.kind, attempt.ownerId, attempt.reference, attempt.attempt, attempt.requests, input.evidence, operatorId, now],
      );
      const row = made.rows[0] as Record<string, unknown> | undefined;
      if (row === undefined) return err({ code: "RULING_OPEN" });
      const ruling = asRuling(row);
      await noteRuling(tx, ctx, ruling, "propose_not_made", operatorId);
      return ok(ruling);
    }),
  );
}

/**
 * A second person approves the ruling: the provider is asked once more, and the payout or refund is booked as never
 * made only while it is still the attempt ruled on and may still be ruled on.
 */
export async function approveNotMade(
  ctx: ReleaseContext,
  operatorId: string,
  input: { readonly idempotencyKey: string; readonly rulingId: string },
): Promise<Result<Answer<Ruling>, RulingError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return err({ code: "IDEMPOTENCY_KEY_INVALID" });
  const ruling = await readRuling(ctx.pool, ctx, input.rulingId, false);
  if (ruling === null) return err({ code: "NOT_FOUND" });
  const found = await unknownAttempt(ctx, ruling.kind, ruling.ownerId);
  // Asked before the transaction, never inside it, whenever there is something to rule on. A repeat of a request that
  // already went through is answered from its stored response below, whatever the provider says now.
  const asked = found.ok
    ? await bounded(
        confirmTransfer(ctx.provider, ruling.kind === "payout" ? "transfer" : "refund", { reference: ruling.reference, amount: found.value.amount }),
        PROVIDER_CALL_MS,
        { outcome: "retry", error: { code: "UNAVAILABLE" } } as const,
      )
    : null;

  const id = { scope: `staff:${operatorId} not_made.approve`, key: input.idempotencyKey, request: { rulingId: ruling.id } };
  return transact(ctx.pool, (tx) =>
    idempotent(tx, id, async (): Promise<Result<Ruling, RulingError>> => {
      const current = await readRuling(tx, ctx, ruling.id, true);
      if (current === null) return err({ code: "NOT_FOUND" });
      const now = ctx.now();
      if (current.state !== "OPEN" || lapsed(current, now)) return err({ code: "CHANGE_CLOSED" });
      if (current.proposedBy === operatorId) return err({ code: "SAME_PERSON" });
      if (!found.ok) return found;
      // Asked whenever it was found.
      const answer = asked as NonNullable<typeof asked>;
      if (answer.outcome === "confirmed" || answer.outcome === "not_yet") return err({ code: "PROVIDER_STILL_HAS_IT" });
      if (answer.outcome !== "retry") return err({ code: "PROVIDER_ANSWERED" });
      const ruled: UnknownAttempt = { ...found.value, reference: current.reference, attempt: current.attempt, requests: current.requests };
      const by = { operatorId, evidence: current.evidence };
      const booked = ruled.kind === "payout" ? await bookPayoutNotMade(tx, ctx, ruled, by) : await bookRefundNotMade(tx, ctx, ruled, by);
      if (!booked.ok) return booked;
      const decided = await tx.query(
        `UPDATE app.not_made_rulings SET state = 'APPROVED', decided_by = $2, decided_at = ${TS(3)} WHERE id = $1 RETURNING ${COLUMNS}`,
        [current.id, operatorId, now],
      );
      return ok(asRuling(decided.rows[0] as Record<string, unknown>));
    }),
  );
}

/** Anyone allowed to rule turns a ruling down, or the person who put it forward withdraws it. Nothing is booked. */
export async function refuseNotMade(
  ctx: ReleaseContext,
  operatorId: string,
  input: { readonly idempotencyKey: string; readonly rulingId: string },
): Promise<Result<Answer<Ruling>, RulingError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return err({ code: "IDEMPOTENCY_KEY_INVALID" });
  const id = { scope: `staff:${operatorId} not_made.refuse`, key: input.idempotencyKey, request: { rulingId: input.rulingId } };
  return transact(ctx.pool, (tx) =>
    idempotent(tx, id, async (): Promise<Result<Ruling, RulingError>> => {
      const current = await readRuling(tx, ctx, input.rulingId, true);
      if (current === null) return err({ code: "NOT_FOUND" });
      const now = ctx.now();
      if (current.state !== "OPEN" || lapsed(current, now)) return err({ code: "CHANGE_CLOSED" });
      await noteRuling(tx, ctx, current, "refuse_not_made", operatorId);
      const decided = await tx.query(
        `UPDATE app.not_made_rulings SET state = 'REFUSED', decided_by = $2, decided_at = ${TS(3)} WHERE id = $1 RETURNING ${COLUMNS}`,
        [current.id, operatorId, now],
      );
      return ok(asRuling(decided.rows[0] as Record<string, unknown>));
    }),
  );
}

/** The rulings waiting for a second person, oldest first. */
export async function listNotMade(ctx: ReleaseContext): Promise<{ readonly rulings: readonly Ruling[] }> {
  const found = await ctx.pool.query(
    `SELECT ${COLUMNS} FROM app.not_made_rulings WHERE mode = $1 AND state = 'OPEN' AND proposed_at > ${TS(2)} ORDER BY proposed_at, id LIMIT 200`,
    [ctx.mode, ctx.now() - RULING_WAITS_MS],
  );
  return { rulings: (found.rows as Record<string, unknown>[]).map(asRuling) };
}
