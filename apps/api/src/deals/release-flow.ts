import { createHmac } from "node:crypto";
import {
  type Category,
  type DealEvent,
  type DealState,
  dealMachine,
  decideInspectionElapsed,
  err,
  HOUR_MS,
  type HoldingState,
  holdingMachine,
  hoursAfter,
  type Money,
  money,
  ok,
  type PayoutEvent,
  type PayoutState,
  payoutMachine,
  type Result,
  type RuleSet,
  type RuleSetError,
  releaseAllowed,
  reviewPayout,
  ruleSetVersion,
  toStorable,
  transition,
  unwrap,
} from "@escrow/domain";
import { payoutConfirmed, payoutFailed, payoutSubmitted, post, type Queryable, releaseDecided } from "@escrow/ledger";
import { confirmTransfer, type Destination } from "@escrow/payments";
import { closeWorkFor } from "../backoffice/work.js";
import { transact } from "../platform/db.js";
import { type Answer, canonicalJson, type IdempotencyError, idempotent, type Json, validIdempotencyKey } from "../platform/idempotency.js";
import { publish } from "../platform/queue.js";
import { type Actor, asParty, type DealRow, type DealView, loadDeal, recordEvent, scopeOf, TS, transactAs, UUID, view } from "./agreement-flow.js";
import { type HeldReason, payeeHeldUntil } from "./payee-hold.js";
import { flipSwitch, readSwitch, type SwitchView, writeSwitch } from "./switches.js";

export { type HeldReason, payeeHeldUntil };

import { keyFingerprint } from "../platform/key-fingerprint.js";
import {
  askAboutGivenUp,
  attemptIsDead,
  bookAttemptAsMade,
  endWatch,
  giveUpAttempt,
  type NotMadeError,
  notMadeProblem,
  ownerOfGivenUp,
  providerHadIt,
  providerHasIt,
  providerRefusedIt,
  recordAttempt,
  ruledNotMade,
  rulingOpen,
  statedRefusal,
  type UnknownAttempt,
  unknownTooLong,
  watchedAttempts,
} from "./attempts.js";
import type { FundingContext } from "./funding-flow.js";
import {
  bounded,
  claimSend,
  oldReferenceIsDead,
  PROVIDER_CALL_MS,
  type RequeueError,
  type RequeueReason,
  releaseSend,
  requestAnswered,
  requestStarts,
  SEND_CLAIM_MS,
  type Started,
} from "./sending.js";

/**
 * From delivery to the seller being paid. See docs/03-domain-and-money.md, sections 3, 4 and 9.
 *
 * Money is released for one of two provable reasons: the buyer accepts, or the checking time ends
 * with no dispute in a category that allows automatic release. Releasing only makes the money owed
 * to the seller. Sending it is a separate step that can be delayed, can need a person's approval,
 * and can be paused for everyone with one switch.
 *
 * The provider is never called inside a database transaction.
 */

export interface ReleaseContext extends FundingContext {
  readonly destinations: {
    /** The seller's own verified account to pay into, or null when there is none yet. */
    payoutDestinationOf(userId: string): Promise<Destination | null>;
  };
  readonly secrets: {
    /** The key for the keyed hash of handover codes. Kept outside the database. */
    readonly handoverCode: string;
    /** The key before the last rotation, kept while codes given out under it may still be entered (security audit, S6). */
    readonly handoverCodePrevious?: string | null;
    /** The key for the fingerprint of where each payout attempt was sent. Its own key, named beside each fingerprint. */
    readonly payoutFingerprint: string;
    /** The key before the last rotation, kept while a payout first sent under it may be sent again. */
    readonly payoutFingerprintPrevious?: string;
  };
}

export type ReleaseError =
  | IdempotencyError
  | { readonly code: "NOT_FOUND" }
  /** Acting for an organisation, without a role that allows this. */
  | { readonly code: "FORBIDDEN" }
  | { readonly code: "ONLY_THE_SELLER_DELIVERS" }
  /** An in-person deal is delivered by the buyer's handover code. */
  | { readonly code: "USE_THE_HANDOVER_CODE" }
  | { readonly code: "ONLY_THE_BUYER_ACCEPTS" }
  | { readonly code: "WRONG_STATE"; readonly state: DealState }
  | { readonly code: "RULES_UNAVAILABLE"; readonly reason: RuleSetError["code"] };

/* ---- Small helpers ---- */

export async function setDealState<D extends { readonly id: string; readonly state: DealState }>(
  tx: Queryable,
  ctx: ReleaseContext,
  deal: D,
  event: DealEvent,
  actor: "buyer" | "seller" | "system",
  actorId: string,
  /** Who to name in the deal's history when the machine takes the event from the system on a person's decision. */
  recordAs: { readonly actor: "buyer" | "seller" | "operator"; readonly actorId: string } | null = null,
): Promise<D> {
  const next = unwrap(transition(dealMachine, deal.state, event, actor));
  await tx.query(`UPDATE app.deals SET state = $2, updated_at = ${TS(3)} WHERE id = $1`, [deal.id, next, ctx.now()]);
  await recordEvent(tx, ctx, deal.id, event, deal.state, next, recordAs?.actor ?? actor, recordAs?.actorId ?? actorId);
  // A request to cancel by agreement is only for a deal whose money is simply held: once it moves on, it lapses.
  if (deal.state === "ACTIVE") {
    const lapsed = await tx.query(
      `UPDATE app.cancel_requests SET state = 'LAPSED', closed_by_id = '', closed_at = ${TS(2)} WHERE deal_id = $1 AND state = 'OPEN' RETURNING id`,
      [deal.id, ctx.now()],
    );
    if (lapsed.rows.length > 0) await recordEvent(tx, ctx, deal.id, "cancel_request_lapsed", next, next, "system", "");
  }
  return { ...deal, state: next };
}

export async function recordReleaseDecision(
  tx: Queryable,
  ctx: ReleaseContext,
  dealId: string,
  decision: { readonly kind: string; readonly ruleSetVersion: number; readonly outcome: string },
): Promise<void> {
  await tx.query(`INSERT INTO app.decisions (deal_id, kind, rule_set_version, outcome, record, at) VALUES ($1, $2, $3, $4, $5::jsonb, ${TS(6)})`, [
    dealId,
    decision.kind,
    decision.ruleSetVersion,
    decision.outcome,
    JSON.stringify(toStorable(decision)),
    ctx.now(),
  ]);
}

export function rulesOf(ctx: ReleaseContext, deal: DealRow): Result<RuleSet, ReleaseError> {
  const rules = ruleSetVersion(ctx.ruleSets, deal.rule_set_version, ctx.mode);
  return rules.ok ? rules : err({ code: "RULES_UNAVAILABLE", reason: rules.error.code });
}

const birrAmount = (santim: string): Money => unwrap(money(BigInt(santim)));

/* ---- Delivery and acceptance ---- */

/** The seller says the item has been delivered. The buyer's checking time starts. */
export function markDelivered(
  ctx: ReleaseContext,
  actor: Actor,
  input: { readonly idempotencyKey: string; readonly dealId: string },
): Promise<Result<Answer<DealView>, ReleaseError>> {
  const id = { scope: `${scopeOf(actor)} deals.deliver`, key: input.idempotencyKey, request: { dealId: input.dealId } };
  return transactAs(ctx.pool, actor, (tx) =>
    idempotent(tx, id, async (): Promise<Result<DealView, ReleaseError>> => {
      const found = await asParty(tx, ctx, actor, input.dealId);
      if (!found.ok) return err({ code: "NOT_FOUND" });
      const { deal, side } = found.value;
      if (side !== "seller") return err({ code: "ONLY_THE_SELLER_DELIVERS" });
      if (deal.state !== "ACTIVE") return err({ code: "WRONG_STATE", state: deal.state });
      // An in-person deal is delivered only by the buyer's handover code: the seller cannot mark it delivered alone.
      // A buyer who will not give the code is a matter for a dispute.
      const method = await tx.query("SELECT document -> 'delivery' ->> 'method' AS method FROM app.deal_terms WHERE deal_id = $1 AND version = $2", [
        deal.id,
        deal.terms_version,
      ]);
      if ((method.rows[0] as { method: string }).method === "in_person_code") return err({ code: "USE_THE_HANDOVER_CODE" });

      const terms = await tx.query("SELECT (document ->> 'inspectionHours')::int AS hours FROM app.deal_terms WHERE deal_id = $1 AND version = $2", [
        deal.id,
        deal.terms_version,
      ]);
      const endsAt = hoursAfter(ctx.now(), (terms.rows[0] as { hours: number }).hours);

      const delivered = await setDealState(tx, ctx, deal, "deliver", "seller", actor.userId);
      const inspecting = await setDealState(tx, ctx, delivered, "start_inspection", "system", "");
      await tx.query(`UPDATE app.deals SET inspection_ends_at = ${TS(2)} WHERE id = $1`, [deal.id, endsAt]);
      return ok(await view(tx, { ...inspecting, inspection_ends_at: String(endsAt) }, side));
    }),
  );
}

/** The buyer accepts what was delivered. The held money is released to the seller. */
export function acceptDelivery(
  ctx: ReleaseContext,
  actor: Actor,
  input: { readonly idempotencyKey: string; readonly dealId: string },
): Promise<Result<Answer<DealView>, ReleaseError>> {
  const id = { scope: `${scopeOf(actor)} deals.accept_delivery`, key: input.idempotencyKey, request: { dealId: input.dealId } };
  return transactAs(ctx.pool, actor, (tx) =>
    idempotent(tx, id, async (): Promise<Result<DealView, ReleaseError>> => {
      const found = await asParty(tx, ctx, actor, input.dealId);
      if (!found.ok) return err({ code: "NOT_FOUND" });
      const { deal, side } = found.value;
      if (side !== "buyer") return err({ code: "ONLY_THE_BUYER_ACCEPTS" });
      if (deal.state !== "INSPECTING") return err({ code: "WRONG_STATE", state: deal.state });
      const rules = rulesOf(ctx, deal);
      if (!rules.ok) return rules;

      const accepted = await setDealState(tx, ctx, deal, "accept", "buyer", actor.userId);
      await releaseHoldings(tx, ctx, accepted, rules.value);
      return ok(await view(tx, accepted, side));
    }),
  );
}

interface HoldingRow {
  readonly id: string;
  readonly state: HoldingState;
  readonly amount: string;
  readonly seller_receives: string;
  readonly fee: string;
  readonly vat: string;
}

/**
 * Releases every held, unfrozen holding of an accepted deal: the seller is now owed their part,
 * our fee and its VAT are earned, and a payout is created. Whether that payout may go by itself,
 * and after what delay, is decided by the rule set and recorded.
 */
export async function releaseHoldings(tx: Queryable, ctx: ReleaseContext, deal: DealRow, rules: RuleSet): Promise<void> {
  const now = ctx.now();
  const holdings = await tx.query(
    "SELECT id, state, amount::text AS amount, seller_receives::text AS seller_receives, fee::text AS fee, vat::text AS vat FROM app.holdings WHERE deal_id = $1 AND state <> 'CLOSED' ORDER BY id FOR UPDATE",
    [deal.id],
  );
  for (const holding of holdings.rows as HoldingRow[]) {
    if (!releaseAllowed(deal.state, holding.state)) continue;
    const pending = unwrap(transition(holdingMachine, holding.state, "decide_release", "system"));
    await tx.query(`UPDATE app.holdings SET state = $2, updated_at = ${TS(3)} WHERE id = $1`, [holding.id, pending, now]);

    const sellerReceives = birrAmount(holding.seller_receives);
    const entry = releaseDecided({
      holdingId: holding.id,
      held: birrAmount(holding.amount),
      sellerReceives,
      fee: birrAmount(holding.fee),
      vat: birrAmount(holding.vat),
    });
    unwrap(await post(tx, unwrap(entry)));

    const decision = reviewPayout(rules, { amount: sellerReceives, flagged: false });
    await recordReleaseDecision(tx, ctx, deal.id, decision);
    const needsPerson = decision.outcome === "review";
    const state = needsPerson ? unwrap(transition(payoutMachine, payoutMachine.initial, "require_approval", "system")) : payoutMachine.initial;
    const created = await tx.query(
      `INSERT INTO app.payouts (deal_id, holding_id, state, provider, amount, currency, not_before, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'ETB', ${TS(6)}, ${TS(7)}, ${TS(7)}) RETURNING id`,
      [deal.id, holding.id, state, ctx.provider.code, holding.seller_receives, now + decision.delayHours * HOUR_MS, now],
    );
    const payoutId = (created.rows[0] as { id: string }).id;
    if (needsPerson) await recordPayoutEvent(tx, ctx, payoutId, "require_approval", payoutMachine.initial, state, "system", "");
    await publish(tx, ctx.mode, needsPerson ? "payout.approval_needed" : "payout.send", { payoutId, dealId: deal.id });
  }
}

/* ---- The end of the checking time ---- */

export type Elapsed =
  /** Accepted and released automatically. */
  | "released"
  /** The time is up but a person must decide. */
  | "referred"
  /** Looked at and left alone, for example because the money is frozen by a dispute. */
  | "refused"
  /** Not looked at: the deal is no longer being checked, or its rules cannot be found. It stays due for the next run. */
  | "skipped";

/**
 * Decides what happens to one deal whose checking time may have ended, and records the decision.
 * A deal is accepted and released automatically only when the time is up, the rule set allows it
 * for the category, and all its money is held and not frozen.
 */
export async function checkElapsedInspection(ctx: ReleaseContext, dealId: string): Promise<Elapsed> {
  const outcome = await transact(ctx.pool, async (tx): Promise<Result<Elapsed, never>> => {
    const deal = await loadDeal(tx, ctx, dealId, true);
    if (deal === null || deal.state !== "INSPECTING") return ok("skipped");
    const rules = rulesOf(ctx, deal);
    if (!rules.ok) return ok("skipped");

    const holdings = await tx.query("SELECT state FROM app.holdings WHERE deal_id = $1 AND state <> 'CLOSED' ORDER BY id", [deal.id]);
    const states = (holdings.rows as { state: HoldingState }[]).map((h) => h.state);
    const decision = decideInspectionElapsed(rules.value, {
      category: deal.category as Category,
      deal: deal.state,
      // The first holding that is not simply held decides. A deal with no holding at all has nothing to release.
      holding: states.find((s) => s !== "FUNDED") ?? (states.length > 0 ? "FUNDED" : "CLOSED"),
      // A deal being checked always has an end time. If it somehow has none, it is never "time up".
      inspectionEndsAt: Number(deal.inspection_ends_at ?? Number.POSITIVE_INFINITY),
      now: ctx.now(),
      flagged: false,
    });
    await recordReleaseDecision(tx, ctx, deal.id, decision);

    if (decision.outcome === "allow") {
      const accepted = await setDealState(tx, ctx, deal, "inspection_elapsed", "system", "");
      await releaseHoldings(tx, ctx, accepted, rules.value);
      return ok("released");
    }
    await tx.query(`UPDATE app.deals SET auto_release_checked_at = ${TS(2)} WHERE id = $1`, [deal.id, ctx.now()]);
    if (decision.outcome === "deny") return ok("refused");
    await publish(tx, ctx.mode, "deal.review_needed", { dealId: deal.id, reasons: decision.reasons });
    return ok("referred");
  });
  return unwrap(outcome);
}

/** Looks at every deal whose checking time has ended and that has not been looked at yet. Run on a schedule. */
export async function releaseElapsedInspections(
  ctx: ReleaseContext,
  limit: number,
  onError?: (error: unknown) => void,
): Promise<Record<Elapsed | "error", number>> {
  const tally: Record<Elapsed | "error", number> = { released: 0, referred: 0, refused: 0, skipped: 0, error: 0 };
  const due = await ctx.pool.query(
    `SELECT id FROM app.deals WHERE mode = $1 AND state = 'INSPECTING' AND auto_release_checked_at IS NULL AND inspection_ends_at <= ${TS(2)} ORDER BY inspection_ends_at LIMIT $3`,
    [ctx.mode, ctx.now(), limit],
  );
  for (const row of due.rows) {
    try {
      tally[await checkElapsedInspection(ctx, (row as { id: string }).id)] += 1;
    } catch (error) {
      onError?.(error);
      tally.error += 1;
    }
  }
  return tally;
}

/* ---- Payouts ---- */

interface PayoutRow {
  readonly id: string;
  readonly deal_id: string;
  readonly holding_id: string;
  readonly state: PayoutState;
  readonly amount: string;
  readonly attempt: number;
  readonly not_before: string;
  readonly seller_id: string;
  /** The worker sending it now, if any. */
  readonly sender: string | null;
  /** The reference given to the provider: the payout's id, or a new one after a person requeued it. */
  readonly reference: string;
  /** True when a request whose outcome is unknown went out so recently that the provider may still make it. */
  readonly unanswered_recent: boolean;
  /** Why a person needs to look at it, if they do. */
  readonly attention: string | null;
  /** True while another worker's send claim has not run out. */
  readonly sender_live: boolean;
  /** Set while the payout is held: the provider said an earlier attempt, under `hold_reference`, was made. */
  readonly hold: string | null;
  readonly hold_reference: string | null;
  /** How many requests have gone to the provider for it. */
  readonly requests: number;
}

/** The columns that change while a payout is worked on: read with it, and read again under its lock. */
const LIVE_COLUMNS = `p.state, p.attempt, p.sender, coalesce(p.sender_until > clock_timestamp(), false) AS sender_live,
  coalesce(p.retry_reference, p.id)::text AS reference,
  coalesce(p.unanswered_at > clock_timestamp() - make_interval(secs => ${SEND_CLAIM_MS / 1000}), false) AS unanswered_recent,
  p.attention, p.hold, p.hold_reference::text AS hold_reference, p.requests`;

const PAYOUT_COLUMNS = `p.id, p.deal_id, p.holding_id, p.amount::text AS amount, (extract(epoch FROM p.not_before) * 1000)::bigint::text AS not_before, d.seller_id, ${LIVE_COLUMNS}`;

/** Finds a payout of this mode by its id, or by the reference it was last sent under (a callback names that). */
async function readPayout(db: Queryable, ctx: ReleaseContext, payoutId: string): Promise<PayoutRow | null> {
  if (!UUID.test(payoutId)) return null;
  const result = await db.query(
    `SELECT ${PAYOUT_COLUMNS} FROM app.payouts p JOIN app.deals d ON d.id = p.deal_id WHERE (p.id = $1 OR p.retry_reference = $1) AND d.mode = $2`,
    [payoutId, ctx.mode],
  );
  return (result.rows[0] as PayoutRow | undefined) ?? null;
}

/** Locks the deal, then the payout, and returns the payout's state as it is now. Every writer locks in this order. */
async function lockPayout(tx: Queryable, ctx: ReleaseContext, payout: PayoutRow): Promise<PayoutRow> {
  await loadDeal(tx, ctx, payout.deal_id, true);
  const locked = await tx.query(`SELECT ${LIVE_COLUMNS} FROM app.payouts p WHERE p.id = $1 FOR UPDATE`, [payout.id]);
  return { ...payout, ...(locked.rows[0] as Partial<PayoutRow>) };
}

async function recordPayoutEvent(
  tx: Queryable,
  ctx: ReleaseContext,
  payoutId: string,
  event: string,
  from: PayoutState,
  to: PayoutState,
  actor: "system" | "operator",
  actorId: string,
  reason: string | null = null,
): Promise<void> {
  await tx.query(
    `INSERT INTO app.payout_events (payout_id, event, from_state, to_state, actor, actor_id, at, reason) VALUES ($1, $2, $3, $4, $5, $6, ${TS(7)}, $8)`,
    [payoutId, event, from, to, actor, actorId, ctx.now(), reason],
  );
}

/** Moves a payout through one or more steps of its state machine and records each. Every step must be allowed. */
async function movePayout(
  tx: Queryable,
  ctx: ReleaseContext,
  payout: PayoutRow,
  actor: "system" | "operator",
  actorId: string,
  ...events: PayoutEvent[]
): Promise<PayoutState> {
  let state = payout.state;
  for (const event of events) {
    const next = unwrap(transition(payoutMachine, state, event, actor));
    await recordPayoutEvent(tx, ctx, payout.id, event, state, next, actor, actorId);
    state = next;
  }
  await tx.query(`UPDATE app.payouts SET state = $2, updated_at = ${TS(3)} WHERE id = $1`, [payout.id, state, ctx.now()]);
  return state;
}

/**
 * The same, in a transaction of its own, so the mark and its message are kept together or not at all. Nothing is
 * marked if the payout has moved on to another attempt since `payout` was read: the answer was about the old one.
 */
async function flagPayout(ctx: ReleaseContext, payout: PayoutRow, code: string): Promise<void> {
  unwrap(await transact(ctx.pool, async (tx): Promise<Result<null, never>> => ok(await needsAttention(tx, ctx.mode, payout, code))));
}

/** The same, only when nothing else is marked on it: one reason is never written over another (review of #83). */
async function flagIfClear(ctx: ReleaseContext, payout: PayoutRow, code: string): Promise<void> {
  await transact(ctx.pool, async (tx): Promise<Result<null, never>> => ok(await markIfClear(tx, ctx.mode, payout, code)));
}

async function markIfClear(tx: Queryable, mode: ReleaseContext["mode"], payout: PayoutRow, code: string): Promise<null> {
  const marked = await tx.query("UPDATE app.payouts SET attention = $2 WHERE id = $1 AND attention IS NULL RETURNING 1", [payout.id, code]);
  if (marked.rows.length === 1) await publish(tx, mode, "payout.attention", { payoutId: payout.id, dealId: payout.deal_id, code });
  return null;
}

/**
 * A payout whose outcome has been unknown for a day: a person is told, once, unless something else is already marked on
 * it. Nothing is booked; the money stays in transit until the provider answers or a person settles it with them
 * (review of #127).
 */
async function tellIfSilent(ctx: ReleaseContext, payout: PayoutRow): Promise<void> {
  if (await unknownTooLong(ctx.pool, payout.reference, ctx.now())) await flagIfClear(ctx, payout, "PROVIDER_SILENT");
}

/** Marks a payout as needing a person, once, and queues the message that tells them. Call it inside a transaction. */
async function needsAttention(tx: Queryable, mode: ReleaseContext["mode"], payout: PayoutRow, code: string): Promise<null> {
  const marked = await tx.query(
    "UPDATE app.payouts SET attention = $2 WHERE id = $1 AND attention IS DISTINCT FROM $2 AND coalesce(retry_reference, id)::text = $3 RETURNING 1",
    [payout.id, code, payout.reference],
  );
  if (marked.rows.length === 1) await publish(tx, mode, "payout.attention", { payoutId: payout.id, dealId: payout.deal_id, code });
  return null;
}

/**
 * The provider did not make the transfer. The money is owed to the seller again and a person takes over.
 * `sender` is the claim of the worker whose send was refused: if another worker has claimed the payout since,
 * that worker's send counts and nothing is booked here. A failure the provider reports (`sender` null) is
 * booked whoever is sending, because sending again under the same reference returns that same failure.
 * Either way it is booked only if the payout is still on the attempt the answer was about (`payout.reference`).
 */
async function failPayout(ctx: ReleaseContext, payout: PayoutRow, code: string, sender: string | null, onlyIfQuiet = false, refused = false): Promise<boolean> {
  return unwrap(
    await transact(ctx.pool, async (tx): Promise<Result<boolean, never>> => {
      const current = await lockPayout(tx, ctx, payout);
      if (current.state !== "SUBMITTED" || current.reference !== payout.reference) return ok(false);
      if (sender !== null && current.sender !== sender) return ok(false);
      // Booking a failure because the provider has never heard of the payout needs nothing to be under way, and no
      // request to have gone out since the provider was asked (another worker may have sent it in between).
      if (onlyIfQuiet && (current.sender_live || current.unanswered_recent || current.requests !== payout.requests)) return ok(false);
      await releaseSend(tx, "payouts", current.id, current.sender);
      await movePayout(tx, ctx, current, "system", "", "fail", "give_up");
      // Given up and watched: if the provider later says it was made after all, the payout is held.
      await giveUpAttempt(tx, "payout", current.reference, ctx.now());
      // Refused outright: a person may send it again without the provider having to say it never made it.
      if (refused) await providerRefusedIt(tx, current.reference, ctx.now());
      unwrap(
        await post(
          tx,
          unwrap(payoutFailed({ holdingId: current.holding_id, payoutId: current.id, attempt: current.attempt, amount: birrAmount(current.amount) })),
        ),
      );
      await needsAttention(tx, ctx.mode, current, code);
      return ok(true);
    }),
  );
}

/** A payout whose outcome has stayed unknown, as it is now, for a person to put forward as never made (security audit M2-M3). */
export async function payoutForRuling(ctx: ReleaseContext, payoutId: string, db: Queryable = ctx.pool): Promise<Result<UnknownAttempt, NotMadeError>> {
  const payout = await readPayout(db, ctx, payoutId);
  if (payout === null) return err({ code: "NOT_FOUND" });
  const problem = await notMadeProblem(db, payout, ctx.now());
  if (problem !== null) return err({ code: problem });
  return ok({
    kind: "payout",
    ownerId: payout.id,
    reference: payout.reference,
    attempt: payout.attempt,
    requests: payout.requests,
    amount: birrAmount(payout.amount),
  });
}

/**
 * Books a payout as never made, once two people have ruled so, inside the transaction that records their ruling. Only
 * while it is still the attempt they ruled on, unchanged, and may still be ruled on: the money is owed to the seller
 * again, the reference is given up and watched (a later "made" holds the payout), and a person requeues it.
 */
export async function bookPayoutNotMade(
  tx: Queryable,
  ctx: ReleaseContext,
  ruled: UnknownAttempt,
  by: { readonly operatorId: string; readonly evidence: string },
): Promise<Result<null, NotMadeError>> {
  const payout = await readPayout(tx, ctx, ruled.ownerId);
  if (payout === null) return err({ code: "NOT_FOUND" });
  const current = await lockPayout(tx, ctx, payout);
  if (current.reference !== ruled.reference || current.attempt !== ruled.attempt || current.requests !== ruled.requests) {
    return err({ code: "CHANGED_MEANWHILE" });
  }
  const problem = await notMadeProblem(tx, current, ctx.now());
  if (problem !== null) return err({ code: problem });
  await recordPayoutEvent(tx, ctx, current.id, "approve_not_made", current.state, current.state, "operator", by.operatorId, by.evidence);
  await releaseSend(tx, "payouts", current.id, current.sender);
  await movePayout(tx, ctx, current, "system", "", "fail", "give_up");
  await giveUpAttempt(tx, "payout", current.reference, ctx.now());
  await ruledNotMade(tx, current.reference, ctx.now());
  unwrap(
    await post(tx, unwrap(payoutFailed({ holdingId: current.holding_id, payoutId: current.id, attempt: current.attempt, amount: birrAmount(current.amount) }))),
  );
  await needsAttention(tx, ctx.mode, current, "RULED_NOT_MADE");
  return ok(null);
}

/**
 * Keeps a step of a "not made" ruling in the payout's own history, which is sealed into the audit log: who put it
 * forward or turned it down, and the evidence. The state does not change.
 */
export async function notePayoutRuling(
  tx: Queryable,
  ctx: ReleaseContext,
  payoutId: string,
  event: "propose_not_made" | "refuse_not_made",
  operatorId: string,
  evidence: string,
): Promise<void> {
  const found = await tx.query("SELECT state FROM app.payouts WHERE id = $1", [payoutId]);
  const state = (found.rows[0] as { state: PayoutState }).state;
  await recordPayoutEvent(tx, ctx, payoutId, event, state, state, "operator", operatorId, evidence);
}

/**
 * A payout that cannot be sent as it is waits for a person. One never sent is parked for them to requeue. One that
 * was sent before stays sent (an earlier request may still be made), a person is told, and sending is tried again.
 */
async function parkPayout(ctx: ReleaseContext, payout: PayoutRow, code: string): Promise<"parked" | "held" | "moved"> {
  return unwrap(
    await transact(ctx.pool, async (tx): Promise<Result<"parked" | "held" | "moved", never>> => {
      const current = await lockPayout(tx, ctx, payout);
      if (current.state === "SUBMITTED") {
        await needsAttention(tx, ctx.mode, current, code);
        return ok("held");
      }
      if (current.state !== "QUEUED" && current.state !== "APPROVED") return ok("moved");
      await movePayout(tx, ctx, current, "system", "", "park");
      await needsAttention(tx, ctx.mode, current, code);
      return ok("parked");
    }),
  );
}

const EARLIER_MADE = "PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE";

/**
 * The provider says an attempt we had given up (`madeReference`) was made, so the money may go out twice. The payout is
 * held: one not yet sent is parked, nothing more is sent, approved or requeued, and a person is told. The first hold
 * stands; a later one never replaces it.
 */
async function holdPayout(tx: Queryable, ctx: ReleaseContext, current: PayoutRow, madeReference: string): Promise<void> {
  if (current.state === "QUEUED" || current.state === "APPROVED" || current.state === "AWAITING_APPROVAL") {
    await movePayout(tx, ctx, current, "system", "", "park");
  }
  await tx.query(`UPDATE app.payouts SET hold = $2, hold_reference = $3, held_at = ${TS(4)} WHERE id = $1 AND hold IS NULL`, [
    current.id,
    EARLIER_MADE,
    madeReference,
    ctx.now(),
  ]);
  await needsAttention(tx, ctx.mode, current, EARLIER_MADE);
}

export type PayoutError = { readonly code: "NOT_FOUND" } | { readonly code: "WRONG_PAYOUT_STATE"; readonly state: PayoutState };

/** A held payout can be neither approved nor requeued until a person has lifted the hold. */
export type HeldError = { readonly code: "HELD" };

export type HoldLifted = { readonly payoutId: string; readonly state: PayoutState };

/**
 * A person lifts a hold once they have reconciled it with the provider. The provider is asked again about the attempt
 * it said was made: the hold is lifted only if it now says that attempt was not made. If it still says it was, the
 * money has gone out under that attempt; the payout stays held until the books are corrected (reconciliation tools).
 */
export async function liftPayoutHold(
  ctx: ReleaseContext,
  operatorId: string,
  input: { readonly idempotencyKey: string; readonly payoutId: string },
): Promise<Result<Answer<HoldLifted>, PayoutError | RequeueError | { readonly code: "NOT_HELD" } | IdempotencyError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return err({ code: "IDEMPOTENCY_KEY_INVALID" });
  const payout = await readPayout(ctx.pool, ctx, input.payoutId);
  if (payout === null) return err({ code: "NOT_FOUND" });
  const made = payout.hold_reference;
  // The provider said this reference was made: only its reported failure lifts the hold.
  const old = made === null ? null : await oldReferenceIsDead(ctx.provider, "transfer", { reference: made, amount: birrAmount(payout.amount) }, true);

  const id = { scope: `staff:${operatorId} payouts.lift_hold`, key: input.idempotencyKey, request: { payoutId: payout.id } };
  return transact(ctx.pool, (tx) =>
    idempotent(tx, id, async (): Promise<Result<HoldLifted, PayoutError | RequeueError | { readonly code: "NOT_HELD" }>> => {
      const current = await lockPayout(tx, ctx, payout);
      if (current.hold === null) return err({ code: "NOT_HELD" });
      if (old === null || current.hold_reference !== made) return err({ code: "CHANGED_MEANWHILE" });
      if (old !== "dead") return err({ code: old });
      await tx.query(
        "UPDATE app.payouts SET hold = NULL, hold_reference = NULL, held_at = NULL, attention = CASE WHEN attention = $2 THEN NULL ELSE attention END WHERE id = $1",
        [current.id, EARLIER_MADE],
      );
      await recordPayoutEvent(tx, ctx, current.id, "lift_hold", current.state, current.state, "operator", operatorId, "PROVIDER_CONFIRMED_NOT_MADE");
      return ok({ payoutId: current.id, state: current.state });
    }),
  );
}

export type Requeued = { readonly payoutId: string; readonly state: PayoutState };

/**
 * A person sends a payout again after fixing what stopped it (docs/03, section 3.4). The HTTP layer checks
 * that they are allowed to. Only a payout waiting for a person can be requeued.
 *
 * After a failed attempt, the old reference is checked with the provider first, and the payout goes out under a
 * new reference: a requeue is refused while the provider may still make the old transfer. A payout that needed a
 * person's approval needs it again. The reason is kept with the payout's history.
 */
export async function requeuePayout(
  ctx: ReleaseContext,
  operatorId: string,
  input: { readonly idempotencyKey: string; readonly payoutId: string; readonly reason: RequeueReason },
): Promise<Result<Answer<Requeued>, PayoutError | RequeueError | HeldError | IdempotencyError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return err({ code: "IDEMPOTENCY_KEY_INVALID" });
  const payout = await readPayout(ctx.pool, ctx, input.payoutId);
  if (payout === null) return err({ code: "NOT_FOUND" });
  // Asked before the transaction, never inside it. A repeat of a request that already went through is
  // answered from its stored response below, whatever the provider says now.
  const sentBefore = payout.state === "NEEDS_ATTENTION" && payout.attempt > 0 && !payout.unanswered_recent;
  const old = sentBefore ? await attemptIsDead(ctx.pool, ctx.provider, "transfer", { reference: payout.reference, amount: birrAmount(payout.amount) }) : null;

  const id = { scope: `staff:${operatorId} payouts.requeue`, key: input.idempotencyKey, request: { payoutId: payout.id, reason: input.reason } };
  return transact(ctx.pool, (tx) =>
    idempotent(tx, id, async (): Promise<Result<Requeued, PayoutError | RequeueError | HeldError>> => {
      const current = await lockPayout(tx, ctx, payout);
      if (current.state !== "NEEDS_ATTENTION") return err({ code: "WRONG_PAYOUT_STATE", state: current.state });
      if (current.hold !== null) return err({ code: "HELD" });
      // A request whose answer never came went out so recently that the provider may still make it: "never heard of
      // it" proves nothing yet, so the old reference cannot be given up.
      if (current.unanswered_recent) return err({ code: "REQUEST_MAY_STILL_ARRIVE" });
      // A payout that was sent before goes out under a new reference, and only once the provider has said the old
      // one will never be made. If it changed between the read and the lock, the check was about something else.
      const sent = current.attempt > 0;
      if (sent) {
        if (old === null || current.attempt !== payout.attempt || current.reference !== payout.reference) return err({ code: "CHANGED_MEANWHILE" });
        if (old !== "dead") return err({ code: old });
      }

      const next = unwrap(transition(payoutMachine, current.state, "requeue", "operator"));
      await recordPayoutEvent(tx, ctx, current.id, "requeue", current.state, next, "operator", operatorId, input.reason);
      let state: PayoutState = next;
      // A payout that needed a person's approval before needs it again.
      const approval = await tx.query("SELECT 1 FROM app.payout_events WHERE payout_id = $1 AND event = 'require_approval' LIMIT 1", [current.id]);
      if (approval.rows.length > 0) state = await movePayout(tx, ctx, { ...current, state }, "system", "", "require_approval");
      await tx.query(
        `UPDATE app.payouts SET state = $2, attention = NULL, sender = NULL, sender_until = NULL, unanswered_at = NULL,
                retry_reference = CASE WHEN $3 THEN uuidv7() ELSE retry_reference END, updated_at = ${TS(4)} WHERE id = $1`,
        [current.id, state, sent, ctx.now()],
      );
      if (sent) await giveUpAttempt(tx, "payout", current.reference, ctx.now());
      await publish(tx, ctx.mode, state === "QUEUED" ? "payout.send" : "payout.approval_needed", { payoutId: current.id, dealId: current.deal_id });
      return ok({ payoutId: current.id, state });
    }),
  );
}

export type Approved = { readonly payoutId: string; readonly state: PayoutState };

/** A staff member approves a payout that was waiting for a person. The HTTP layer checks that they are allowed to. */
export function approvePayout(
  ctx: ReleaseContext,
  operatorId: string,
  input: { readonly idempotencyKey: string; readonly payoutId: string },
): Promise<Result<Answer<Approved>, PayoutError | HeldError | { readonly code: "SAME_PERSON" } | IdempotencyError>> {
  const id = { scope: `staff:${operatorId} payouts.approve`, key: input.idempotencyKey, request: { payoutId: input.payoutId } };
  return transact(ctx.pool, (tx) =>
    idempotent(tx, id, async (): Promise<Result<Approved, PayoutError | HeldError | { readonly code: "SAME_PERSON" }>> => {
      const payout = await readPayout(tx, ctx, input.payoutId);
      if (payout === null) return err({ code: "NOT_FOUND" });
      const current = await lockPayout(tx, ctx, payout);
      if (current.state !== "AWAITING_APPROVAL") return err({ code: "WRONG_PAYOUT_STATE", state: current.state });
      if (current.hold !== null) return err({ code: "HELD" });
      // Nobody approves an action they started (docs/04): the person who put it forward again cannot approve it.
      const requeued = await tx.query("SELECT actor_id FROM app.payout_events WHERE payout_id = $1 AND event = 'requeue' ORDER BY id DESC LIMIT 1", [
        current.id,
      ]);
      if ((requeued.rows[0] as { actor_id: string } | undefined)?.actor_id === operatorId) return err({ code: "SAME_PERSON" });
      // Nor does a case handler approve the payout of a dispute they decided, first or on appeal (review of #45-#47).
      const decided = await tx.query(
        "SELECT 1 FROM app.disputes d LEFT JOIN app.dispute_appeals a ON a.dispute_id = d.id WHERE d.deal_id = $1 AND (d.decided_by_id = $2 OR a.final_by_id = $2)",
        [current.deal_id, operatorId],
      );
      if (decided.rows.length > 0) return err({ code: "SAME_PERSON" });
      const state = await movePayout(tx, ctx, current, "operator", operatorId, "approve");
      await publish(tx, ctx.mode, "payout.send", { payoutId: current.id, dealId: payout.deal_id });
      // Its work item is settled with it.
      await closeWorkFor(tx, ctx, { topic: "payout.approval_needed", key: "payoutId", subject: current.id, staffId: operatorId, note: "Approved the payout." });
      return ok({ payoutId: current.id, state });
    }),
  );
}

/** Stops, or allows again, every payout from being sent. Money already with the provider is not affected. */
export async function setPayoutsPaused(ctx: ReleaseContext, operatorId: string, paused: boolean): Promise<void> {
  unwrap(await transact(ctx.pool, async (tx): Promise<Result<null, never>> => ok(await writeSwitch(tx, ctx, "payouts_paused", operatorId, paused))));
}

/**
 * The same, for a person through the API: with an idempotency key, so a repeated request is recorded once. Taking the
 * switch's row lock waits for any payout or refund that is being handed over right now, so once the transaction
 * commits, nothing more is handed to the provider until the switch is turned off again.
 */
export function switchPayouts(
  ctx: ReleaseContext,
  operatorId: string,
  input: { readonly idempotencyKey: string; readonly paused: boolean },
): Promise<Result<Answer<{ readonly paused: boolean }>, IdempotencyError>> {
  return flipSwitch(ctx, "payouts_paused", operatorId, input, "payouts.pause");
}

export async function payoutsPaused(ctx: ReleaseContext): Promise<boolean> {
  return (await payoutSwitch(ctx)).paused;
}

/** The pause switch as staff see it: whether payouts are stopped, and who last changed it and when. */
export function payoutSwitch(ctx: ReleaseContext): Promise<SwitchView> {
  return readSwitch(ctx, "payouts_paused");
}

export type Sent =
  /** It changed between being read and being locked (a person requeued it). Tried again after the usual short wait, with what is true then. */
  | "changed"
  /** The person to be paid trusted a new device or added a passkey lately: held until the rule's hours have passed. */
  | "new_device"
  /** Refused, but an earlier request whose answer never came may still be made. Tried again later. */
  | "in_flight"
  /** Another worker is sending it right now. Tried again later. */
  | "busy"
  /** Handed to the provider. Whether it arrived is found out later by `settlePayout`. */
  | "submitted"
  /** Payouts are paused for everyone. */
  | "paused"
  /** Its delay has not passed yet. */
  | "wait"
  /** It is waiting for a person's approval. */
  | "not_ready"
  /** The provider could not be reached. Sending again is safe. */
  | "retry"
  /** The provider refused it. The money is owed to the seller again and a person is told. */
  | "refused"
  /** The seller has no account to pay into. It is parked for a person. */
  | "no_destination"
  /** Sent before, but the seller now has no account to pay into, or it is held for a person. A person is told; tried again later. */
  | "held"
  /** Already confirmed, or already with a person. Nothing was done. */
  | "nothing_to_do"
  | "unknown";

/**
 * A keyed fingerprint of where an attempt's money goes, kept with the attempt instead of the account itself (account
 * numbers are personal data: docs/04, section 4). Bound to the reference, so it says nothing about any other attempt.
 * Keyed with its own secret, whose fingerprint is kept beside it, so a rotation knows which key made it.
 */
function destinationFingerprint(key: string, reference: string, destination: Destination): string {
  // The account itself, not how its holder's name is written: a corrected name is the same account (review of #84).
  const account: Json = { kind: destination.kind, institution: destination.institution, accountNumber: destination.accountNumber };
  return createHmac("sha256", key)
    .update(`payout-destination:${reference}:${canonicalJson(account)}`)
    .digest("hex");
}

/**
 * Whether a send again under a reference goes where its first send went: null if so, otherwise why not. The fingerprint
 * is remade with the key that made it, the current or the previous one. One made with neither (a key no longer held, or
 * kept before keys were named) cannot say where the money went, so it counts as kept with no fingerprint.
 */
function sameDestination(
  ctx: ReleaseContext,
  before: { readonly destination_hash: string | null; readonly destination_key: string | null },
  reference: string,
  destination: Destination,
): "DESTINATION_CHANGED" | "DESTINATION_UNKNOWN" | null {
  if (before.destination_hash === null || before.destination_key === null) return "DESTINATION_UNKNOWN";
  const keys = [ctx.secrets.payoutFingerprint, ...(ctx.secrets.payoutFingerprintPrevious === undefined ? [] : [ctx.secrets.payoutFingerprintPrevious])];
  const key = keys.find((candidate) => keyFingerprint(candidate, "payout") === before.destination_key);
  if (key === undefined) return "DESTINATION_UNKNOWN";
  return destinationFingerprint(key, reference, destination) === before.destination_hash ? null : "DESTINATION_CHANGED";
}

/**
 * How many payouts not yet paid were first sent under their current reference with a fingerprint key other than the
 * current one: while any are, the previous key must stay configured, or they go to a person when sent again. Ones whose
 * fingerprint names no key (kept before keys were named) are not counted: no key helps them (review of #97).
 */
export async function payoutsOnOtherKeys(ctx: Pick<ReleaseContext, "pool" | "mode" | "secrets">): Promise<number> {
  const found = await ctx.pool.query(
    `SELECT count(*)::int AS n FROM app.payouts p JOIN app.deals d ON d.id = p.deal_id
     JOIN app.transfer_attempts t ON t.reference = coalesce(p.retry_reference, p.id)
     WHERE d.mode = $1 AND p.state <> 'CONFIRMED' AND t.destination_key IS NOT NULL AND t.destination_key <> $2`,
    [ctx.mode, keyFingerprint(ctx.secrets.payoutFingerprint, "payout")],
  );
  return (found.rows[0] as { n: number }).n;
}

/**
 * The account to pay into is no longer the one this reference was first sent to (or the first send kept no
 * fingerprint): nothing more goes out under it. As when the seller has no account, the provider is asked what became
 * of the first request; if it was never made, its failure is booked, so a person can requeue the payout under a new
 * reference to the account now (review of #84). Otherwise it stays sent, and settles as the provider answers.
 */
async function accountChanged(ctx: ReleaseContext, payout: PayoutRow, reason: "DESTINATION_CHANGED" | "DESTINATION_UNKNOWN"): Promise<Sent> {
  if (payout.unanswered_recent) return "held";
  const known = await bounded(confirmTransfer(ctx.provider, "transfer", { reference: payout.reference, amount: birrAmount(payout.amount) }), PROVIDER_CALL_MS, {
    outcome: "retry",
    error: NO_ANSWER.error,
  });
  const neverMade =
    known.outcome === "failed" || (known.outcome === "retry" && known.error.code === "NOT_FOUND" && !(await providerHadIt(ctx.pool, payout.reference)));
  // Booked under the reason that was found: an account with no fingerprint kept is never reported as a changed one
  // (review of #86). A key no longer held shows as unknown, never as changed: each fingerprint names its key (#97).
  return neverMade && (await failPayout(ctx, payout, reason, null, true)) ? "refused" : "held";
}

/**
 * Sends one payout to the provider.
 *
 * Safe to run any number of times and from several workers at once. The payout's id is the
 * reference given to the provider, so the provider makes at most one transfer for it.
 */
export async function sendPayout(ctx: ReleaseContext, payoutId: string): Promise<Sent> {
  const payout = await readPayout(ctx.pool, ctx, payoutId);
  if (payout === null) return "unknown";
  if (payout.state === "AWAITING_APPROVAL") return "not_ready";
  if (payout.state !== "QUEUED" && payout.state !== "APPROVED" && payout.state !== "SUBMITTED") return "nothing_to_do";
  // Held: the provider said an earlier attempt was made. Nothing is done with it until a person lifts the hold.
  if (payout.hold !== null) return "held";
  // Two people are ruling on whether it was ever made: nothing more is sent until they decide (review of #207).
  if (payout.state === "SUBMITTED" && (await rulingOpen(ctx.pool, ctx.mode, "payout", payout.id, ctx.now()))) return "held";
  if (ctx.now() < Number(payout.not_before)) return "wait";
  // Nothing goes to someone who trusted a new device or added a passkey lately (docs/04, threat 3), whether it is sent
  // for the first time or again (review of #81). Asked at the moment of sending, so a takeover after the money was
  // released is caught too; asked again under the payout's lock below.
  const held = await payeeHeldUntil(ctx, payout.seller_id);
  if (held.until > ctx.now()) {
    // No usable rule set, or a payee who is not an account in live mode: a person is told once, rather than every
    // payout waiting in silence; never over another reason already marked (review of #83).
    if (held.reason !== null) await flagIfClear(ctx, payout, held.reason);
    return "new_device";
  }
  // Its cause gone (the rules are back, the payee is an account), such a mark is cleared: it never keeps saying a person
  // must act, nor hides the warning after a new device (review of #87).
  if (payout.attention === "RULES_UNAVAILABLE" || payout.attention === "PAYEE_NOT_ACCOUNT")
    await ctx.pool.query("UPDATE app.payouts SET attention = NULL WHERE id = $1 AND attention = $2", [payout.id, payout.attention]);

  const destination = await ctx.destinations.payoutDestinationOf(payout.seller_id);
  if (destination === null) {
    // Nothing can be sent until the seller has an account to be paid into. The payout waits for a person,
    // who requeues it once that is fixed.
    const parked = await parkPayout(ctx, payout, "NO_DESTINATION");
    if (parked !== "held") return parked === "parked" ? "no_destination" : "nothing_to_do";
    // It was sent before. If the provider says no transfer was ever made under its reference, and nothing is under
    // way, its failure is booked: the money is owed to the seller again and a person can requeue it once the account
    // is added. Otherwise it stays sent and is looked at again later.
    if (payout.unanswered_recent) return "held";
    const known = await bounded(
      confirmTransfer(ctx.provider, "transfer", { reference: payout.reference, amount: birrAmount(payout.amount) }),
      PROVIDER_CALL_MS,
      {
        outcome: "retry",
        error: NO_ANSWER.error,
      },
    );
    const neverMade =
      known.outcome === "failed" || (known.outcome === "retry" && known.error.code === "NOT_FOUND" && !(await providerHadIt(ctx.pool, payout.reference)));
    return neverMade && (await failPayout(ctx, payout, "NO_DESTINATION", null, true)) ? "no_destination" : "held";
  }

  // 1. Under the payout's lock, and holding the pause switch so it cannot be turned on halfway:
  //    stop if payouts are paused, otherwise record that it is being sent. A retry changes nothing here.
  //    Only one worker sends it at a time: this one takes the payout's send claim, or waits for the other.
  const sender = crypto.randomUUID();
  // The payout as it is under the lock: a person may have requeued it, with a new reference, since it was read.
  let locked = payout;
  const go = unwrap(
    await transact(
      ctx.pool,
      async (
        tx,
      ): Promise<
        Result<Started | "paused" | "busy" | "held" | "changed" | "nothing_to_do" | "new_device" | "DESTINATION_CHANGED" | "DESTINATION_UNKNOWN", never>
      > => {
        const current = await lockPayout(tx, ctx, payout);
        locked = current;
        const paused = await tx.query("SELECT is_on FROM app.switches WHERE name = 'payouts_paused' FOR SHARE");
        if ((paused.rows[0] as { is_on: boolean }).is_on) return ok("paused");
        if (current.state !== "QUEUED" && current.state !== "APPROVED" && current.state !== "SUBMITTED") return ok("nothing_to_do");
        // The provider says an earlier attempt was made: nothing more goes out until a person has reconciled it.
        if (current.hold !== null) return ok("held");
        // Requeued since it was read (perhaps with its account changed): try again with what is true now.
        if (current.attempt !== payout.attempt || current.reference !== payout.reference) return ok("changed");
        // Asked again under the payee's account lock, which trusting a device or adding a passkey also takes: one trusted
        // since the first look is seen (review of #81). For an organisation, the accounts of its owners and finance members,
        // and its membership, the same way (review of #117).
        if (UUID.test(payout.seller_id)) {
          await tx.query("SELECT 1 FROM app.accounts WHERE id = $1 FOR SHARE", [payout.seller_id]);
          await tx.query("SELECT app.lock_organisation_payees($1)", [payout.seller_id]);
        }
        if ((await payeeHeldUntil(ctx, payout.seller_id, tx)).until > ctx.now()) return ok("new_device");
        // Sent again under the same reference: only to the account it was first sent to (reviews of #81 and #83). If the
        // account is no longer the same, or the first send kept no fingerprint, nothing more goes out under it: a person
        // looks, while the provider is still asked what became of the first request.
        const sentBefore = await tx.query("SELECT destination_hash, destination_key FROM app.transfer_attempts WHERE reference = $1", [current.reference]);
        const before = sentBefore.rows[0] as { destination_hash: string | null; destination_key: string | null } | undefined;
        const reason = before === undefined ? null : sameDestination(ctx, before, current.reference, destination);
        if (reason !== null) {
          await markIfClear(tx, ctx.mode, current, reason);
          return ok(reason);
        }
        if (!(await claimSend(tx, "payouts", current.id, sender))) return ok("busy");
        if (current.state !== "SUBMITTED") {
          const attempt = current.attempt + 1;
          await movePayout(tx, ctx, current, "system", "", "submit");
          await tx.query("UPDATE app.payouts SET attempt = $2 WHERE id = $1", [current.id, attempt]);
          unwrap(await post(tx, unwrap(payoutSubmitted({ holdingId: current.holding_id, payoutId: current.id, attempt, amount: birrAmount(current.amount) }))));
        }
        // From here until the provider answers, the outcome of this request is unknown.
        const first = await recordAttempt(
          tx,
          "payout",
          current.id,
          current.reference,
          current.state === "SUBMITTED" ? current.attempt : current.attempt + 1,
          ctx.now(),
          {
            hash: destinationFingerprint(ctx.secrets.payoutFingerprint, current.reference, destination),
            key: keyFingerprint(ctx.secrets.payoutFingerprint, "payout"),
          },
        );
        return ok(await requestStarts(tx, "payouts", current.id, first));
      },
    ),
  );
  if (go === "DESTINATION_CHANGED" || go === "DESTINATION_UNKNOWN") return accountChanged(ctx, payout, go);
  if (typeof go === "string") return go;

  // 2. Ask the provider to make the transfer. Not in a transaction. The claim is given up however this ends.
  try {
    return await handOver(ctx, locked, destination, sender, go);
  } finally {
    await releaseSend(ctx.pool, "payouts", payout.id, sender);
  }
}

const NO_ANSWER = { ok: false, error: { code: "UNAVAILABLE" } } as const;

async function handOver(ctx: ReleaseContext, payout: PayoutRow, destination: Destination, sender: string, started: Started): Promise<Sent> {
  const expected = { reference: payout.reference, amount: birrAmount(payout.amount) };
  const transfer = await bounded(ctx.provider.createTransfer({ ...expected, destination }), PROVIDER_CALL_MS, NO_ANSWER);
  // No answer, or cut off: the provider may still make this request, so it stays recorded as unanswered.
  if (!transfer.ok && transfer.error.code === "UNAVAILABLE") {
    await tellIfSilent(ctx, payout);
    return "retry";
  }
  // Accepted: that the provider holds it is recorded before the request counts as answered, so no later step can see an
  // answered request without it (review of #205).
  if (transfer.ok) await providerHasIt(ctx.pool, payout.reference, ctx.now());
  // A request sent again, refused because the reference was used before: the provider has an earlier one under it.
  if (!transfer.ok && transfer.error.code === "REFERENCE_REUSED" && !started.first) await providerHasIt(ctx.pool, payout.reference, ctx.now());
  await requestAnswered(ctx.pool, "payouts", payout.id, sender, started);
  if (!transfer.ok) {
    // Refused outright, and the first request ever sent under this reference: nothing was made under it, so the money is
    // owed to the seller again now. Chapa never says it has no record of a transfer, so asking would only ever give
    // "unknown" (security audit M3). A later request's refusal may be about an earlier one, made or still to be made,
    // whatever was recorded of it: that one is asked about, as before (review of #205).
    if (statedRefusal(transfer.error) && started.first) {
      return (await failPayout(ctx, payout, `PROVIDER_${transfer.error.code}`, sender, false, true)) ? "refused" : "nothing_to_do";
    }
    // A refusal can mean the provider already has a transfer under this reference (an earlier send whose
    // answer was lost). Only when the provider confirms it has none is the money owed to the seller again.
    const known = await bounded(confirmTransfer(ctx.provider, "transfer", expected), PROVIDER_CALL_MS, { outcome: "retry", error: NO_ANSWER.error });
    if (known.outcome === "confirmed" || known.outcome === "not_yet") {
      await providerHasIt(ctx.pool, payout.reference, ctx.now());
      return "submitted";
    }
    // Refused, and the provider cannot say whether it has it: asked again, and after a day a person is told (review of #127).
    if (known.outcome === "retry" && known.error.code !== "NOT_FOUND") {
      await tellIfSilent(ctx, payout);
      return "retry";
    }
    if (known.outcome === "mismatch") {
      await flagPayout(ctx, payout, `${known.reason}_MISMATCH`);
      return "refused";
    }
    // An earlier request whose answer never came may still be made by the provider, so this refusal proves
    // nothing yet. The send is tried again once that time has safely passed (docs/03, section 4.2).
    if (started.earlierMayStillHappen) return "in_flight";
    // Nothing is booked when another worker has taken the payout over since: its send counts.
    return (await failPayout(ctx, payout, `PROVIDER_${transfer.error.code}`, sender)) ? "refused" : "nothing_to_do";
  }
  // The provider's own id for the transfer. Kept whichever worker learns it first.
  await ctx.pool.query("UPDATE app.payouts SET provider_reference = $2 WHERE id = $1 AND provider_reference IS NULL", [
    payout.id,
    transfer.value.providerReference,
  ]);
  return "submitted";
}

export type PayoutSettled = "confirmed" | "failed" | "mismatch" | "not_yet" | "retry" | "already_settled" | "unknown";

/**
 * Asks the provider what happened to one payout and records the answer. When the last payout of
 * a deal is confirmed, the deal is completed.
 */
export async function settlePayout(ctx: ReleaseContext, payoutId: string): Promise<PayoutSettled> {
  // A reference given up after a requeue is asked about as itself, not taken for a question about the current attempt.
  if (UUID.test(payoutId)) {
    const owner = await ownerOfGivenUp(ctx.pool, "payout", payoutId);
    if (owner !== null) return settleGivenUp(ctx, owner, payoutId);
  }
  const payout = await readPayout(ctx.pool, ctx, payoutId);
  if (payout === null) return "unknown";
  if (payout.state !== "SUBMITTED") return "already_settled";

  const outcome = await bounded(
    confirmTransfer(ctx.provider, "transfer", { reference: payout.reference, amount: birrAmount(payout.amount) }),
    PROVIDER_CALL_MS,
    {
      outcome: "retry",
      error: NO_ANSWER.error,
    },
  );
  if (outcome.outcome === "not_yet") {
    // The provider has it, still on its way.
    await providerHasIt(ctx.pool, payout.reference, ctx.now());
    return "not_yet";
  }
  // The provider has never heard of it: our request has not reached it yet. The outbox will send it again.
  if (outcome.outcome === "retry" && outcome.error.code === "NOT_FOUND") return "not_yet";
  if (outcome.outcome === "retry") {
    // Unknown: asked again; after a day a person is told (review of #127).
    await tellIfSilent(ctx, payout);
    return "retry";
  }
  if (outcome.outcome === "mismatch") {
    // An odd answer about an attempt that has been replaced since may mean it was made: hold it. Otherwise a person is told.
    return unwrap(
      await transact(ctx.pool, async (tx): Promise<Result<PayoutSettled, never>> => {
        const current = await lockPayout(tx, ctx, payout);
        if (current.reference !== payout.reference) await holdPayout(tx, ctx, current, payout.reference);
        else await needsAttention(tx, ctx.mode, current, `${outcome.reason}_MISMATCH`);
        return ok("mismatch");
      }),
    );
  }
  if (outcome.outcome === "failed") {
    return (await failPayout(ctx, payout, "TRANSFER_FAILED", null)) ? "failed" : "already_settled";
  }

  const settled = await transact(ctx.pool, async (tx): Promise<Result<PayoutSettled, never>> => {
    const current = await lockPayout(tx, ctx, payout);
    // The provider says this attempt was made, yet the payout has moved on (its failure was booked, or it was
    // requeued under a new reference, both only after the provider said this attempt would never be made). The
    // provider contradicts itself, and the money may go out twice: nothing is booked, a new attempt not yet sent is
    // held, and a person reconciles it with the provider.
    if (current.reference !== payout.reference || (current.state !== "SUBMITTED" && current.state !== "CONFIRMED")) {
      await holdPayout(tx, ctx, current, payout.reference);
      return ok("mismatch");
    }
    if (current.state === "CONFIRMED") return ok("already_settled");
    await bookConfirmed(tx, ctx, current, outcome.amount, outcome.providerCharge);
    return ok("confirmed");
  });
  return unwrap(settled);
}

/** The money left the provider: the payout is confirmed, its holding released, and the deal completed when nothing is left. */
async function bookConfirmed(tx: Queryable, ctx: ReleaseContext, current: PayoutRow, amount: Money, providerCharge: Money): Promise<void> {
  await movePayout(tx, ctx, current, "system", "", "confirm");
  unwrap(await post(tx, unwrap(payoutConfirmed({ payoutId: current.id, holdingId: current.holding_id, provider: ctx.provider.code, amount, providerCharge }))));
  const released = unwrap(transition(holdingMachine, "RELEASE_PENDING", "payout_confirmed", "system"));
  await tx.query(`UPDATE app.holdings SET state = $2, updated_at = ${TS(3)} WHERE id = $1`, [current.holding_id, released, ctx.now()]);
  // The deal is completed when none of its money is left to release, unless it has moved on (for example into a dispute).
  const left = await tx.query("SELECT 1 FROM app.holdings WHERE deal_id = $1 AND state NOT IN ('CLOSED', 'RELEASED')", [current.deal_id]);
  const deals = await tx.query("SELECT state FROM app.deals WHERE id = $1", [current.deal_id]);
  const deal = { id: current.deal_id, state: (deals.rows[0] as { state: DealState }).state };
  if (left.rows.length === 0 && deal.state === "ACCEPTED") await setDealState(tx, ctx, deal, "all_released", "system", "");
}

/**
 * Asks about a reference given up after a requeue. If the provider says it was made after all, the payout is held:
 * the money may have gone out twice. A reported failure ends the watch.
 */
async function settleGivenUp(ctx: ReleaseContext, payoutId: string, reference: string): Promise<PayoutSettled> {
  const payout = await readPayout(ctx.pool, ctx, payoutId);
  if (payout === null) return "unknown";
  const answer = await askAboutGivenUp(ctx.provider, "payout", { reference, amount: birrAmount(payout.amount) });
  if (answer.said === "failed") await endWatch(ctx.pool, reference);
  // Still on its way: recorded, so only a reported failure lets this reference count as dead, even one two people ruled
  // never made (review of #207).
  if (answer.outcome.outcome === "not_yet") await providerHasIt(ctx.pool, reference, ctx.now());
  // No answer: asked again, so a callback met by an outage is not lost.
  if (answer.outcome.outcome === "retry" && answer.outcome.error.code === "UNAVAILABLE") return "retry";
  if (answer.said !== "made") return "already_settled";
  return unwrap(
    await transact(ctx.pool, async (tx): Promise<Result<PayoutSettled, never>> => {
      await holdPayout(tx, ctx, await lockPayout(tx, ctx, payout), reference);
      return ok("mismatch");
    }),
  );
}

export type HoldResolved = { readonly payoutId: string; readonly state: PayoutState };

export type ResolveError =
  | PayoutError
  | IdempotencyError
  | { readonly code: "NOT_HELD" }
  | { readonly code: "CHANGED_MEANWHILE" }
  /** The provider does not, or no longer, confirm the held attempt was made. Lift the hold instead, if it says so. */
  | { readonly code: "PROVIDER_DOES_NOT_CONFIRM" }
  /** The attempt sent after it may be made too, or was: the money went out twice. A person recovers it. */
  | { readonly code: "LATER_ATTEMPT_MAY_BE_MADE" };

/**
 * A person resolves a hold the other way: the provider confirms the attempt it said was made, and the attempt sent
 * after it was never made. The seller was paid once, under the earlier attempt: the books say so, and the payout is
 * confirmed. Refused while the provider does not confirm the earlier attempt, or while the later one may be made.
 */
export async function resolvePayoutHoldAsMade(
  ctx: ReleaseContext,
  operatorId: string,
  input: { readonly idempotencyKey: string; readonly payoutId: string },
): Promise<Result<Answer<HoldResolved>, ResolveError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return err({ code: "IDEMPOTENCY_KEY_INVALID" });
  const payout = await readPayout(ctx.pool, ctx, input.payoutId);
  if (payout === null) return err({ code: "NOT_FOUND" });
  const amount = birrAmount(payout.amount);
  const made = payout.hold_reference === null ? null : await askAboutGivenUp(ctx.provider, "payout", { reference: payout.hold_reference, amount });
  // The later attempt, if one was ever sent, must be one the provider will never make.
  const laterSent = payout.reference !== payout.hold_reference && (payout.state === "SUBMITTED" || payout.attempt > 1);
  const later = laterSent ? await attemptIsDead(ctx.pool, ctx.provider, "transfer", { reference: payout.reference, amount }) : "dead";

  const id = { scope: `staff:${operatorId} payouts.resolve_hold`, key: input.idempotencyKey, request: { payoutId: payout.id } };
  return transact(ctx.pool, (tx) =>
    idempotent(tx, id, async (): Promise<Result<HoldResolved, ResolveError>> => {
      const current = await lockPayout(tx, ctx, payout);
      if (current.hold === null) return err({ code: "NOT_HELD" });
      if (made === null || current.hold_reference !== payout.hold_reference || current.state !== payout.state || current.requests !== payout.requests) {
        return err({ code: "CHANGED_MEANWHILE" });
      }
      if (made.outcome.outcome !== "confirmed") return err({ code: "PROVIDER_DOES_NOT_CONFIRM" });
      if (current.state !== "SUBMITTED" && current.state !== "NEEDS_ATTENTION") return err({ code: "WRONG_PAYOUT_STATE", state: current.state });
      if (later !== "dead" || current.sender_live || current.unanswered_recent) return err({ code: "LATER_ATTEMPT_MAY_BE_MADE" });

      let sent = current;
      if (current.state === "NEEDS_ATTENTION") {
        // Its failure was booked, so the money is owed to the seller again: it goes back in transit, then out.
        const attempt = current.attempt + 1;
        const queued = unwrap(transition(payoutMachine, current.state, "requeue", "operator"));
        await recordPayoutEvent(tx, ctx, current.id, "requeue", current.state, queued, "operator", operatorId, "PROVIDER_CONFIRMED_MADE");
        await movePayout(tx, ctx, { ...current, state: queued }, "system", "", "submit");
        await tx.query("UPDATE app.payouts SET attempt = $2 WHERE id = $1", [current.id, attempt]);
        unwrap(await post(tx, unwrap(payoutSubmitted({ holdingId: current.holding_id, payoutId: current.id, attempt, amount }))));
        sent = { ...current, state: "SUBMITTED", attempt };
      }
      await bookConfirmed(tx, ctx, sent, made.outcome.amount, made.outcome.providerCharge);
      await tx.query(
        "UPDATE app.payouts SET hold = NULL, hold_reference = NULL, held_at = NULL, attention = CASE WHEN attention = $2 THEN NULL ELSE attention END WHERE id = $1",
        [current.id, EARLIER_MADE],
      );
      await recordPayoutEvent(tx, ctx, current.id, "resolve_hold", "SUBMITTED", "CONFIRMED", "operator", operatorId, "PROVIDER_CONFIRMED_MADE");
      // The later attempt is given up and watched, in case the provider ever says it was made too.
      if (current.reference !== payout.hold_reference) await giveUpAttempt(tx, "payout", current.reference, ctx.now());
      // The earlier attempt is now booked as the one that paid: no longer watched, and a later callback about it
      // finds the confirmed payout, or it would hold the payout again.
      await bookAttemptAsMade(tx, "payout", payout.hold_reference as string, ctx.now());
      return ok({ payoutId: current.id, state: "CONFIRMED" as PayoutState });
    }),
  );
}

/** Asks the provider about every payout that was sent and not yet confirmed. This finds a payout whose callback was lost. */
export async function pollSubmittedPayouts(
  ctx: ReleaseContext,
  limit: number,
  onError?: (error: unknown) => void,
): Promise<Record<PayoutSettled | "error", number>> {
  const tally: Record<PayoutSettled | "error", number> = {
    confirmed: 0,
    failed: 0,
    mismatch: 0,
    not_yet: 0,
    retry: 0,
    already_settled: 0,
    unknown: 0,
    error: 0,
  };
  // Each in turn, least recently asked first, so ones that stay unconfirmed for long cannot fill every poll. Each is
  // asked about by its current reference: its id may be an earlier attempt's reference, given up since.
  const open = await ctx.pool.query(
    `UPDATE app.payouts SET asked_at = clock_timestamp()
      WHERE id IN (
        SELECT p.id FROM app.payouts p JOIN app.deals d ON d.id = p.deal_id WHERE p.state = 'SUBMITTED' AND d.mode = $1
         ORDER BY p.asked_at NULLS FIRST, p.id LIMIT $2 FOR UPDATE OF p SKIP LOCKED)
      RETURNING coalesce(retry_reference, id)::text AS id`,
    [ctx.mode, limit],
  );
  // And references given up after a requeue, with a share of their own, in case one was made after all.
  const watched = await watchedAttempts(ctx.pool, "payout", ctx.mode, Math.max(1, Math.ceil(limit / 4)), ctx.now());
  const asking = [...(open.rows as { id: string }[]).map((row) => row.id), ...watched];
  for (const reference of asking) {
    try {
      tally[await settlePayout(ctx, reference)] += 1;
    } catch (error) {
      onError?.(error);
      tally.error += 1;
    }
  }
  return tally;
}
