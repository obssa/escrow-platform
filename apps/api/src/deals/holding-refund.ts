import { holdingMachine, type Money, money, transition, unwrap } from "@escrow/domain";
import { accounts, balanceOf, heldOwedBack, post, type Queryable, refundChargeKept } from "@escrow/ledger";
import { TS } from "./agreement-flow.js";
import type { FundingContext } from "./funding-flow.js";
import { queueHoldingRefund } from "./refund-flow.js";

/**
 * Giving the money held for a deal back to the buyer: when both sides agree to cancel (section 4.5), and when a dispute
 * is settled for the buyer (section 8). One set of steps for both, inside the caller's transaction and under the deal's
 * lock. The money is recorded as owed back to the payment that funded it and returned by the same steps as any money
 * owed back (section 4.3); the holding waits for the refund (REFUND_PENDING) until the provider confirms it.
 */

export interface HeldMoney {
  /** The payment that funded the holding. Part payments are not built: a funded holding has exactly one. */
  readonly paymentId: string;
  /** What is held, from the ledger. */
  readonly held: Money;
  /** What the provider kept when the buyer paid. It does not give it back on a refund. */
  readonly collectionCharge: Money;
}

/** The money in a holding, and where it came from. */
export async function heldMoneyOf(tx: Queryable, holdingId: string): Promise<HeldMoney> {
  const funding = await tx.query("SELECT id FROM app.payments WHERE holding_id = $1 AND result = 'funded'", [holdingId]);
  if (funding.rows.length !== 1) throw new Error(`holding ${holdingId} has ${funding.rows.length} funding payments; expected one`);
  const paymentId = (funding.rows[0] as { id: string }).id;
  const charge = await tx.query(
    `SELECT coalesce(sum(p.amount), 0)::text AS amount FROM ledger.postings p JOIN ledger.entries e ON e.id = p.entry_id
      WHERE e.idempotency_key = $1 AND p.account_kind = 'provider_charges' AND p.direction = 'debit'`,
    [`payment_collected:${paymentId}`],
  );
  return {
    paymentId,
    held: unwrap(money(await balanceOf(tx, accounts.dealHeld(holdingId)))),
    collectionCharge: unwrap(money(BigInt((charge.rows[0] as { amount: string }).amount))),
  };
}

/** Queues the refund of one holding: what goes back to the buyer, and what is kept for the provider's charge. */
export async function refundHolding(
  tx: Queryable,
  ctx: FundingContext,
  p: {
    readonly dealId: string;
    readonly holdingId: string;
    readonly from: "FUNDED" | "FROZEN";
    readonly paymentId: string;
    readonly amounts: { readonly toBuyer: Money; readonly kept: Money };
    /** Why the money goes back. */
    readonly reason: "CANCELLED_BY_AGREEMENT" | "DISPUTE_DECIDED_FOR_BUYER";
  },
): Promise<void> {
  const refundId = await queueHoldingRefund(tx, ctx, {
    dealId: p.dealId,
    holdingId: p.holdingId,
    paymentId: p.paymentId,
    amount: p.amounts.toBuyer,
    reason: p.reason,
  });
  // A holding still held has never been refunded, so its refund is always new.
  if (refundId === null) throw new Error(`holding ${p.holdingId} already has a refund`);
  unwrap(await post(tx, unwrap(heldOwedBack({ holdingId: p.holdingId, paymentId: p.paymentId, amount: p.amounts.toBuyer }))));
  if (p.amounts.kept.amount > 0n) unwrap(await post(tx, unwrap(refundChargeKept({ holdingId: p.holdingId, refundId, amount: p.amounts.kept }))));
  const pending = unwrap(transition(holdingMachine, p.from, "decide_refund", "system"));
  await tx.query(`UPDATE app.holdings SET state = $2, updated_at = ${TS(3)} WHERE id = $1`, [p.holdingId, pending, ctx.now()]);
}
