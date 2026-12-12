import { HOUR_MS, type Mode, type RuleSet, ruleSetAt } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";

/**
 * The payout waiting period after a new device (docs/04, threat 3; docs/adr/0005-sign-in.md): no payout is sent to
 * someone for the rule's hours after a device was trusted on their account or a passkey added to it. For an
 * organisation, after that happened to any owner or finance member, or someone became one. Kept on its own,
 * so the payout code and the deal page ask the same question.
 */

export type HeldReason = "RULES_UNAVAILABLE" | "PAYEE_NOT_ACCOUNT";

/** An account id in its plain form. Ids written any other way are never taken for an account. */
const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface HoldContext {
  readonly pool: Queryable;
  readonly ruleSets: readonly RuleSet[];
  readonly mode: Mode;
  readonly now: () => number;
}

/**
 * Until when no payout may be sent to this person: the hours of the rule set in force after the last time a device was
 * trusted on their account or a passkey added to it. A device or passkey taken away still counts: removing it is no way
 * to shorten the wait. With no usable rule set it holds, and says so: never sent on a guess.
 *
 * Test mode's named people, who are not accounts, are not held. In live mode every payee must be an account in its
 * plain form; anyone else is held (review of #81), so the exemption is never decided by how an id happens to be written.
 */
export async function payeeHeldUntil(
  ctx: HoldContext,
  payeeId: string,
  db: Queryable = ctx.pool,
): Promise<{ readonly until: number; readonly reason: HeldReason | null }> {
  if (!ACCOUNT_ID.test(payeeId)) return ctx.mode === "live" ? { until: Number.MAX_SAFE_INTEGER, reason: "PAYEE_NOT_ACCOUNT" } : { until: 0, reason: null };
  // An organisation is held after a change among the people who may change where it is paid (ADR 0006, section 1).
  const organisation = await db.query(
    "SELECT app.is_organisation($1, $2) AS yes, (extract(epoch FROM app.organisation_payout_changed_at($1::uuid)) * 1000)::bigint::text AS at",
    [payeeId, ctx.mode],
  );
  const asOrganisation = organisation.rows[0] as { yes: boolean; at: string | null };
  const found = asOrganisation.yes
    ? { rows: [{ at: asOrganisation.at }] }
    : await db.query(
        // Asked of the database for the payee, so a transaction acting for someone else still sees it (migration 0080).
        "SELECT (extract(epoch FROM app.person_payout_changed_at($1::uuid)) * 1000)::bigint::text AS at",
        [payeeId],
      );
  const at = (found.rows[0] as { at: string | null }).at;
  if (at === null) return { until: 0, reason: null };
  const rules = ruleSetAt(ctx.ruleSets, ctx.now(), ctx.mode);
  if (!rules.ok) return { until: Number.MAX_SAFE_INTEGER, reason: "RULES_UNAVAILABLE" };
  return { until: Number(at) + rules.value.review.newDeviceHoldHours * HOUR_MS, reason: null };
}
