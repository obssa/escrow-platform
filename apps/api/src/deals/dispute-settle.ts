import { holdingMachine, type OfferKind, type RuleSet, refundAmounts, type Side, transition, unwrap } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { type DealRow, TS } from "./agreement-flow.js";
import { heldMoneyOf, refundHolding } from "./holding-refund.js";
import { type ReleaseContext, releaseHoldings, setDealState } from "./release-flow.js";

/**
 * Carries out the outcome of a dispute on the money it froze (docs/03, section 8): an offer both sides accepted, or a
 * case handler's decision once it can no longer be appealed. Inside the caller's transaction, under the deal's lock,
 * after the caller has checked (and recorded) that it may.
 *
 * - Release: every frozen holding is unfrozen, the deal is ACCEPTED, and the money is released by the usual steps
 *   (fee, VAT and payout review, as when a buyer accepts the item).
 * - Refund: the deal is CANCELLED, and every frozen holding goes back to the buyer by the same steps as a cancel by
 *   agreement, the provider's charge borne as the rule set says.
 */
export async function settleFrozenMoney(
  tx: Queryable,
  ctx: ReleaseContext,
  deal: DealRow,
  outcome: OfferKind,
  rules: RuleSet,
  /** Who made the decision: the side that accepted the offer, or the case handler. Named in the deal's history. */
  by: { readonly actor: Side | "operator"; readonly actorId: string },
): Promise<DealRow> {
  const holdings = await tx.query("SELECT id FROM app.holdings WHERE deal_id = $1 AND state = 'FROZEN' ORDER BY id FOR UPDATE", [deal.id]);
  for (const holding of holdings.rows as { id: string }[]) {
    if (outcome === "REFUND") {
      const money = await heldMoneyOf(tx, holding.id);
      const amounts = unwrap(refundAmounts(rules, money.held, money.collectionCharge));
      await refundHolding(tx, ctx, {
        dealId: deal.id,
        holdingId: holding.id,
        from: "FROZEN",
        paymentId: money.paymentId,
        amounts,
        reason: "DISPUTE_DECIDED_FOR_BUYER",
      });
    } else {
      const funded = unwrap(transition(holdingMachine, "FROZEN", "unfreeze", "system"));
      await tx.query(`UPDATE app.holdings SET state = $2, updated_at = ${TS(3)} WHERE id = $1`, [holding.id, funded, ctx.now()]);
    }
  }
  // Both parties' decision, or a person's carried out by the system: the machines take it from the system.
  const settled = await setDealState(tx, ctx, deal, outcome === "RELEASE" ? "decide_for_seller" : "decide_for_buyer", "system", "", by);
  if (outcome === "RELEASE") await releaseHoldings(tx, ctx, settled, rules);
  return settled;
}
