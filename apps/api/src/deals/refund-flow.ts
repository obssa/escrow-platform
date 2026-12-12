import {
  decideUnmatchedReturn,
  err,
  holdingMachine,
  type Money,
  money,
  ok,
  type PayoutEvent,
  type PayoutState,
  payoutMachine,
  type Result,
  type ReturnReason,
  transition,
  unwrap,
} from "@escrow/domain";
import { post, type Queryable, returnConfirmed, returnFailed, returnSubmitted } from "@escrow/ledger";
import { confirmTransfer } from "@escrow/payments";
import { transact } from "../platform/db.js";
import { type Answer, type IdempotencyError, idempotent, validIdempotencyKey } from "../platform/idempotency.js";
import { publish } from "../platform/queue.js";
import { type Context, loadDeal, recordDecision, TS, UUID } from "./agreement-flow.js";
import {
  askAboutGivenUp,
  attemptIsDead,
  bookAttemptAsMade,
  endWatch,
  giveUpAttempt,
  type NotMadeError,
  notMadeProblem,
  ownerOfGivenUp,
  providerHasIt,
  providerRefusedIt,
  recordAttempt,
  rememberProviderReference,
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
 * Giving money back to the person who paid it. See docs/03-domain-and-money.md, sections 3.3, 3.4 and 4.3.
 *
 * Two kinds, returned by the same steps. A payment that was collected but could not fund its deal (`unallocated`), and
 * the money held for a deal both sides agreed to cancel (`cancelled`, section 4.5). Either way the money was recorded as
 * owed back (`owed_back:<payment>`, one account per payment) in the same transaction that queued its return, so it can
 * never be forgotten, and it goes back to the payment it came from. For a cancelled deal, the holding is marked refunded
 * when the provider confirms.
 *
 * A refund goes through the same steps as a payout (docs/03, section 3.4). Its id is the reference given
 * to the provider, so sending it again can never refund twice. The switch that pauses payouts stops
 * refunds too: it stops all money leaving. The provider is never called inside a database transaction.
 */

interface RefundRow {
  readonly id: string;
  readonly deal_id: string;
  readonly payment_id: string;
  /** The holding refunded, for a deal cancelled by agreement. Null for money that never funded a deal. */
  readonly holding_id: string | null;
  readonly state: PayoutState;
  readonly amount: string;
  readonly attempt: number;
  /** The worker sending it now, if any. */
  readonly sender: string | null;
  /** The reference given to the provider: the refund's id, or a new one after a person requeued it. */
  readonly reference: string;
  /** True when a request whose outcome is unknown went out so recently that the provider may still make it. */
  readonly unanswered_recent: boolean;
  /** True when a request under its reference went out and no answer to it ever came. */
  readonly unanswered: boolean;
  /** Why a person needs to look at it, if they do. */
  readonly attention: string | null;
  /** True while another worker's send claim has not run out. */
  readonly sender_live: boolean;
  /** Set while the refund is held: the provider said an earlier attempt, under `hold_reference`, was made. */
  readonly hold: string | null;
  readonly hold_reference: string | null;
  /** How many requests have gone to the provider for it. */
  readonly requests: number;
}

/** The columns that change while a refund is worked on: read with it, and read again under its lock. */
const LIVE_COLUMNS = `r.state, r.attempt, r.sender, coalesce(r.sender_until > clock_timestamp(), false) AS sender_live,
  coalesce(r.retry_reference, r.id)::text AS reference,
  coalesce(r.unanswered_at > clock_timestamp() - make_interval(secs => ${SEND_CLAIM_MS / 1000}), false) AS unanswered_recent,
  r.unanswered_at IS NOT NULL AS unanswered, r.attention, r.hold, r.hold_reference::text AS hold_reference, r.requests`;

const amountOf = (refund: RefundRow): Money => unwrap(money(BigInt(refund.amount)));

/**
 * Queues the return of an unmatched payment. Called inside the transaction that records the payment as
 * owed back. Safe to call twice for one payment: there is one return per payment.
 */
export async function queueReturn(
  tx: Queryable,
  ctx: FundingContext,
  p: {
    readonly dealId: string;
    readonly ruleSetVersion: number;
    readonly paymentId: string;
    readonly paid: Money;
    readonly providerCharge: Money;
    readonly reason: ReturnReason;
  },
): Promise<void> {
  // How much goes back is a decision, kept with the deal so staff can see why.
  const decision = decideUnmatchedReturn(p.ruleSetVersion, { paid: p.paid, providerCharge: p.providerCharge, reason: p.reason });
  const created = await tx.query(
    `INSERT INTO app.refunds (deal_id, payment_id, source, state, provider, amount, currency, reason, created_at, updated_at)
     VALUES ($1, $2, 'unallocated', $3, $4, $5, $6, $7, ${TS(8)}, ${TS(8)})
     ON CONFLICT (payment_id) WHERE source = 'unallocated' DO NOTHING RETURNING id`,
    [p.dealId, p.paymentId, payoutMachine.initial, ctx.provider.code, decision.toPayer.amount.toString(), decision.toPayer.currency, p.reason, ctx.now()],
  );
  const refund = created.rows[0] as { id: string } | undefined;
  if (refund === undefined) return;
  await recordDecision(tx, p.dealId, decision, ctx.now());
  await recordRefundEvent(tx, ctx, refund.id, "queue", payoutMachine.initial, payoutMachine.initial);
  await publish(tx, ctx.mode, "refund.send", { refundId: refund.id });
}

/**
 * Queues the refund of a holding both sides agreed to cancel. Called inside the transaction that records the held money
 * as owed back (`heldOwedBack`). Safe to call twice for one holding: a holding is refunded once.
 */
export async function queueHoldingRefund(
  tx: Queryable,
  ctx: FundingContext,
  p: {
    readonly dealId: string;
    readonly holdingId: string;
    readonly paymentId: string;
    readonly amount: Money;
    readonly reason: "CANCELLED_BY_AGREEMENT" | "DISPUTE_DECIDED_FOR_BUYER";
  },
): Promise<string | null> {
  const created = await tx.query(
    `INSERT INTO app.refunds (deal_id, payment_id, holding_id, source, state, provider, amount, currency, reason, created_at, updated_at)
     VALUES ($1, $2, $3, 'cancelled', $4, $5, $6, $7, $9, ${TS(8)}, ${TS(8)})
     ON CONFLICT (holding_id) WHERE source = 'cancelled' DO NOTHING RETURNING id`,
    [p.dealId, p.paymentId, p.holdingId, payoutMachine.initial, ctx.provider.code, p.amount.amount.toString(), p.amount.currency, ctx.now(), p.reason],
  );
  const refund = created.rows[0] as { id: string } | undefined;
  if (refund === undefined) return null;
  await recordRefundEvent(tx, ctx, refund.id, "queue", payoutMachine.initial, payoutMachine.initial);
  await publish(tx, ctx.mode, "refund.send", { refundId: refund.id });
  return refund.id;
}

/** Finds a refund of this mode by its id, or by the reference it was last sent under (a callback names that). */
async function readRefund(db: Queryable, ctx: Context, refundId: string): Promise<RefundRow | null> {
  if (!UUID.test(refundId)) return null;
  const result = await db.query(
    `SELECT r.id, r.deal_id, r.payment_id, r.holding_id::text AS holding_id, r.amount::text AS amount, ${LIVE_COLUMNS}
       FROM app.refunds r JOIN app.deals d ON d.id = r.deal_id WHERE (r.id = $1 OR r.retry_reference = $1) AND d.mode = $2`,
    [refundId, ctx.mode],
  );
  return (result.rows[0] as RefundRow | undefined) ?? null;
}

/** Locks the deal, then the refund, and returns the refund as it is now. Every writer locks in this order. */
async function lockRefund(tx: Queryable, ctx: Context, refund: RefundRow): Promise<RefundRow> {
  await loadDeal(tx, ctx, refund.deal_id, true);
  const locked = await tx.query(`SELECT ${LIVE_COLUMNS} FROM app.refunds r WHERE r.id = $1 FOR UPDATE`, [refund.id]);
  return { ...refund, ...(locked.rows[0] as Partial<RefundRow>) };
}

async function recordRefundEvent(
  tx: Queryable,
  ctx: Context,
  refundId: string,
  event: string,
  from: PayoutState,
  to: PayoutState,
  by: { readonly operatorId: string; readonly reason: string } | null = null,
): Promise<void> {
  await tx.query(
    `INSERT INTO app.refund_events (refund_id, event, from_state, to_state, actor, actor_id, at, reason) VALUES ($1, $2, $3, $4, $5, $6, ${TS(7)}, $8)`,
    [refundId, event, from, to, by === null ? "system" : "operator", by?.operatorId ?? "", ctx.now(), by?.reason ?? null],
  );
}

/** Moves a refund through one or more steps of its state machine and records each. Every step must be allowed. */
async function moveRefund(tx: Queryable, ctx: Context, refund: RefundRow, ...events: PayoutEvent[]): Promise<PayoutState> {
  let state = refund.state;
  for (const event of events) {
    const next = unwrap(transition(payoutMachine, state, event, "system"));
    await recordRefundEvent(tx, ctx, refund.id, event, state, next);
    state = next;
  }
  await tx.query(`UPDATE app.refunds SET state = $2, updated_at = ${TS(3)} WHERE id = $1`, [refund.id, state, ctx.now()]);
  return state;
}

/** Marks a refund as needing a person, once, and queues the message that tells them. Call it inside a transaction. */
async function needsAttention(tx: Queryable, ctx: Context, refund: RefundRow, code: string): Promise<null> {
  // Only while the refund is still on the attempt the mark is about: an answer about an older attempt marks nothing.
  const marked = await tx.query(
    "UPDATE app.refunds SET attention = $2 WHERE id = $1 AND attention IS DISTINCT FROM $2 AND coalesce(retry_reference, id)::text = $3 RETURNING 1",
    [refund.id, code, refund.reference],
  );
  if (marked.rows.length === 1) await publish(tx, ctx.mode, "refund.attention", { refundId: refund.id, dealId: refund.deal_id, code });
  return null;
}

/** The same, in a transaction of its own, so the mark and its message are kept together or not at all. */
async function flagRefund(ctx: FundingContext, refund: RefundRow, code: string): Promise<void> {
  unwrap(await transact(ctx.pool, async (tx): Promise<Result<null, never>> => ok(await needsAttention(tx, ctx, refund, code))));
}

/**
 * The provider did not make the refund. The money is owed back again and a person takes over.
 * `sender` is the claim of the worker whose send was refused: if another worker has claimed the refund since,
 * that worker's send counts and nothing is booked here. A failure the provider reports (`sender` null) is
 * booked whoever is sending, because sending again under the same reference returns that same failure.
 */
async function failRefund(ctx: FundingContext, refund: RefundRow, code: string, sender: string | null, refused = false): Promise<boolean> {
  return unwrap(
    await transact(ctx.pool, async (tx): Promise<Result<boolean, never>> => {
      const current = await lockRefund(tx, ctx, refund);
      // Booked only for the attempt the answer was about.
      if (current.state !== "SUBMITTED" || current.reference !== refund.reference) return ok(false);
      if (sender !== null && current.sender !== sender) return ok(false);
      await releaseSend(tx, "refunds", current.id, current.sender);
      await moveRefund(tx, ctx, current, "fail", "give_up");
      // Given up and watched: if the provider later says it was made after all, the refund is held.
      await giveUpAttempt(tx, "refund", current.reference, ctx.now());
      // Refused outright: a person may send it again without the provider having to say it never made it.
      if (refused) await providerRefusedIt(tx, current.reference, ctx.now());
      unwrap(
        await post(tx, unwrap(returnFailed({ paymentId: current.payment_id, refundId: current.id, attempt: current.attempt, amount: amountOf(current) }))),
      );
      await needsAttention(tx, ctx, current, code);
      return ok(true);
    }),
  );
}

export type RefundSent =
  /** It changed between being read and being locked (a person requeued it). Tried again after the usual short wait, with what is true then. */
  | "changed"
  | "submitted"
  /** Refused, but an earlier request whose answer never came may still be made. Tried again later. */
  | "in_flight"
  /** Another worker is sending it right now. Tried again later. */
  | "busy"
  /** Held for a person: the provider says an earlier attempt was made. Looked at again later. */
  | "held"
  /** Payouts and refunds are paused. Tried again later. */
  | "paused"
  /** The provider could not be reached. Tried again later; the same reference is reused. */
  | "retry"
  /** The provider refused, and confirmed it has no refund under this reference. A person takes over. */
  | "refused"
  /**
   * An earlier request's answer never came and the provider does not say it has never heard of it: not sent again
   * (security audit M2). The poll asks about it; after a day a person is told.
   */
  | "awaiting_answer"
  | "nothing_to_do"
  | "unknown";

/**
 * Hands one refund to the provider. Safe to run any number of times: a refund already handed over is sent again under
 * the same reference only after an answer came, or once the provider says it never heard of it (security audit M2).
 */
export async function sendRefund(ctx: FundingContext, refundId: string): Promise<RefundSent> {
  const refund = await readRefund(ctx.pool, ctx, refundId);
  if (refund === null) return "unknown";
  if (refund.state !== "QUEUED" && refund.state !== "SUBMITTED") return "nothing_to_do";
  // Held: the provider said an earlier attempt was made. Nothing is done with it until a person lifts the hold.
  if (refund.hold !== null) return "held";
  // Two people are ruling on whether it was ever made: nothing more is sent until they decide (review of #207).
  if (refund.state === "SUBMITTED" && (await rulingOpen(ctx.pool, ctx.mode, "refund", refund.id, ctx.now()))) return "held";

  // 0. A refund whose earlier request got no answer is not sent again unless the provider says it has never heard of
  //    it (security audit M2). Chapa never says that, and finds a refund only by the id the lost answer held (claims
  //    C8, C15): a refund sent again could be made twice, or be refused for good. So it is asked about instead; the
  //    poll keeps asking, and after a day a person is told.
  //    `unanswered` stays true once a request under this reference lost its answer, even after a later one is answered
  //    (`requestAnswered` keeps the earlier unknown): every later send asks first.
  let neverHeardOf = false;
  if (refund.state === "SUBMITTED" && refund.unanswered) {
    const known = await bounded(confirmTransfer(ctx.provider, "refund", { reference: refund.reference, amount: amountOf(refund) }), PROVIDER_CALL_MS, {
      outcome: "retry",
      error: { code: "UNAVAILABLE", noAnswer: true },
    });
    if (known.outcome === "confirmed" || known.outcome === "not_yet") {
      await providerHasIt(ctx.pool, refund.reference, ctx.now());
      return "submitted";
    }
    if (known.outcome === "retry" && known.error.code !== "NOT_FOUND") {
      await tellIfSilent(ctx, refund);
      // The provider did not answer at all (down, cut off): asked again later, by this job (review of #206). One that
      // answered but cannot say, as Chapa always does here, is left to the poll.
      return known.error.code === "UNAVAILABLE" && known.error.noAnswer === true ? "retry" : "awaiting_answer";
    }
    // Failed, or an odd answer: the poll books it.
    if (known.outcome !== "retry") return "awaiting_answer";
    neverHeardOf = true;
  }

  // 1. Under the refund's lock, and holding the pause switch so it cannot be turned on halfway:
  //    stop if paused, otherwise record that it is being sent. A retry changes nothing here.
  //    Only one worker sends it at a time: this one takes the refund's send claim, or waits for the other.
  const sender = crypto.randomUUID();
  // The refund as it is under the lock: a person may have requeued it, with a new reference, since it was read.
  let locked = refund;
  const go = unwrap(
    await transact(ctx.pool, async (tx): Promise<Result<Started | "paused" | "busy" | "held" | "changed" | "nothing_to_do", never>> => {
      const current = await lockRefund(tx, ctx, refund);
      locked = current;
      const paused = await tx.query("SELECT is_on FROM app.switches WHERE name = 'payouts_paused' FOR SHARE");
      if ((paused.rows[0] as { is_on: boolean }).is_on) return ok("paused");
      if (current.state !== "QUEUED" && current.state !== "SUBMITTED") return ok("nothing_to_do");
      // The provider says an earlier attempt was made: nothing more goes out until a person has reconciled it.
      if (current.hold !== null) return ok("held");
      // Requeued since it was read: try again with what is true now.
      if (current.attempt !== refund.attempt || current.reference !== refund.reference) return ok("changed");
      // A request went out and lost its answer since it was read: the provider was not asked about that one.
      if (current.state === "SUBMITTED" && current.unanswered && !neverHeardOf) return ok("changed");
      // Another worker sent it since the provider was asked: its request was not asked about (review of #206).
      if (current.requests !== refund.requests) return ok("changed");
      if (!(await claimSend(tx, "refunds", current.id, sender))) return ok("busy");
      if (current.state !== "SUBMITTED") {
        const attempt = current.attempt + 1;
        await moveRefund(tx, ctx, current, "submit");
        await tx.query("UPDATE app.refunds SET attempt = $2 WHERE id = $1", [current.id, attempt]);
        unwrap(await post(tx, unwrap(returnSubmitted({ paymentId: current.payment_id, refundId: current.id, attempt, amount: amountOf(current) }))));
      }
      // From here until the provider answers, the outcome of this request is unknown.
      const first = await recordAttempt(
        tx,
        "refund",
        current.id,
        current.reference,
        current.state === "SUBMITTED" ? current.attempt : current.attempt + 1,
        ctx.now(),
      );
      return ok(await requestStarts(tx, "refunds", current.id, first));
    }),
  );
  if (typeof go === "string") return go;

  // 2. Ask the provider to give the money back to the payment it came from. Not in a transaction.
  //    The claim is given up however this ends.
  try {
    return await handOver(ctx, locked, sender, go);
  } finally {
    await releaseSend(ctx.pool, "refunds", refund.id, sender);
  }
}

const NO_ANSWER = { ok: false, error: { code: "UNAVAILABLE" } } as const;

async function handOver(ctx: FundingContext, refund: RefundRow, sender: string, started: Started): Promise<RefundSent> {
  const expected = { reference: refund.reference, amount: amountOf(refund) };
  const made = await bounded(ctx.provider.createRefund({ ...expected, collectionReference: refund.payment_id }), PROVIDER_CALL_MS, NO_ANSWER);
  // No answer, or cut off: the provider may still make this request, so it stays recorded as unanswered.
  if (!made.ok && made.error.code === "UNAVAILABLE") {
    await tellIfSilent(ctx, refund);
    return "retry";
  }
  // Accepted: that the provider holds it is recorded before the request counts as answered, so no later step can see an
  // answered request without it (review of #205).
  if (made.ok) {
    await providerHasIt(ctx.pool, refund.reference, ctx.now());
    await rememberProviderReference(ctx.pool, refund.reference, made.value.providerReference);
  }
  // A request sent again, refused because the reference was used before: the provider has an earlier one under it.
  if (!made.ok && made.error.code === "REFERENCE_REUSED" && !started.first) await providerHasIt(ctx.pool, refund.reference, ctx.now());
  await requestAnswered(ctx.pool, "refunds", refund.id, sender, started);
  if (!made.ok) {
    // Refused outright, and the first request ever sent under this reference: nothing was made under it, so the money is
    // owed back to the buyer again now. Chapa never says it has no record of a refund, so asking would only ever give
    // "unknown" (security audit M3). A later request's refusal may be about an earlier one, made or still to be made,
    // whatever was recorded of it: that one is asked about, as before (review of #205).
    if (statedRefusal(made.error) && started.first) {
      return (await failRefund(ctx, refund, `PROVIDER_${made.error.code}`, sender, true)) ? "refused" : "nothing_to_do";
    }
    // A refusal can mean the provider already has a refund under this reference (an earlier send whose
    // answer was lost). Only when the provider confirms it has none is the money owed back again.
    const known = await bounded(confirmTransfer(ctx.provider, "refund", expected), PROVIDER_CALL_MS, { outcome: "retry", error: NO_ANSWER.error });
    if (known.outcome === "confirmed" || known.outcome === "not_yet") {
      await providerHasIt(ctx.pool, refund.reference, ctx.now());
      return "submitted";
    }
    // Refused, and the provider cannot say whether it has it: asked again, and after a day a person is told (review of #127).
    if (known.outcome === "retry" && known.error.code !== "NOT_FOUND") {
      await tellIfSilent(ctx, refund);
      return "retry";
    }
    if (known.outcome === "mismatch") {
      await flagRefund(ctx, refund, `${known.reason}_MISMATCH`);
      return "refused";
    }
    // An earlier request whose answer never came may still be made by the provider, so this refusal proves
    // nothing yet. The send is tried again once that time has safely passed (docs/03, section 4.3).
    if (started.earlierMayStillHappen) return "in_flight";
    // Nothing is booked when another worker has taken the refund over since: its send counts.
    return (await failRefund(ctx, refund, `PROVIDER_${made.error.code}`, sender)) ? "refused" : "nothing_to_do";
  }
  // The provider's own id for the refund. Kept whichever worker learns it first.
  await ctx.pool.query("UPDATE app.refunds SET provider_reference = $2 WHERE id = $1 AND provider_reference IS NULL", [
    refund.id,
    made.value.providerReference,
  ]);
  return "submitted";
}

const EARLIER_MADE = "PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE";

/**
 * A refund whose outcome has been unknown for a day: a person is told, once, unless something else is already marked on
 * it (one reason never written over another). Nothing is booked; the money stays in transit until the provider answers
 * or a person settles it with them (reviews of #123 and #127).
 */
async function tellIfSilent(ctx: FundingContext, refund: RefundRow): Promise<void> {
  if (!(await unknownTooLong(ctx.pool, refund.reference, ctx.now()))) return;
  await transact(ctx.pool, async (tx): Promise<Result<null, never>> => {
    const marked = await tx.query(
      "UPDATE app.refunds SET attention = 'PROVIDER_SILENT' WHERE id = $1 AND attention IS NULL AND coalesce(retry_reference, id)::text = $2 RETURNING 1",
      [refund.id, refund.reference],
    );
    if (marked.rows.length === 1) await publish(tx, ctx.mode, "refund.attention", { refundId: refund.id, dealId: refund.deal_id, code: "PROVIDER_SILENT" });
    return ok(null);
  });
}

/** A refund whose outcome has stayed unknown, as it is now, for a person to put forward as never made (security audit M2-M3). */
export async function refundForRuling(ctx: FundingContext, refundId: string, db: Queryable = ctx.pool): Promise<Result<UnknownAttempt, NotMadeError>> {
  const refund = await readRefund(db, ctx, refundId);
  if (refund === null) return err({ code: "NOT_FOUND" });
  const problem = await notMadeProblem(db, refund, ctx.now());
  if (problem !== null) return err({ code: problem });
  return ok({ kind: "refund", ownerId: refund.id, reference: refund.reference, attempt: refund.attempt, requests: refund.requests, amount: amountOf(refund) });
}

/**
 * Books a refund as never made, once two people have ruled so, inside the transaction that records their ruling. Only
 * while it is still the attempt they ruled on, unchanged, and may still be ruled on: the money is owed back again, the
 * reference is given up and watched (a later "made" holds the refund), and a person requeues it.
 */
export async function bookRefundNotMade(
  tx: Queryable,
  ctx: FundingContext,
  ruled: UnknownAttempt,
  by: { readonly operatorId: string; readonly evidence: string },
): Promise<Result<null, NotMadeError>> {
  const refund = await readRefund(tx, ctx, ruled.ownerId);
  if (refund === null) return err({ code: "NOT_FOUND" });
  const current = await lockRefund(tx, ctx, refund);
  if (current.reference !== ruled.reference || current.attempt !== ruled.attempt || current.requests !== ruled.requests) {
    return err({ code: "CHANGED_MEANWHILE" });
  }
  const problem = await notMadeProblem(tx, current, ctx.now());
  if (problem !== null) return err({ code: problem });
  await recordRefundEvent(tx, ctx, current.id, "approve_not_made", current.state, current.state, { operatorId: by.operatorId, reason: by.evidence });
  await releaseSend(tx, "refunds", current.id, current.sender);
  await moveRefund(tx, ctx, current, "fail", "give_up");
  await giveUpAttempt(tx, "refund", current.reference, ctx.now());
  await ruledNotMade(tx, current.reference, ctx.now());
  unwrap(await post(tx, unwrap(returnFailed({ paymentId: current.payment_id, refundId: current.id, attempt: current.attempt, amount: amountOf(current) }))));
  await needsAttention(tx, ctx, current, "RULED_NOT_MADE");
  return ok(null);
}

/**
 * Keeps a step of a "not made" ruling in the refund's own history, which is sealed into the audit log: who put it
 * forward or turned it down, and the evidence. The state does not change.
 */
export async function noteRefundRuling(
  tx: Queryable,
  ctx: FundingContext,
  refundId: string,
  event: "propose_not_made" | "refuse_not_made",
  operatorId: string,
  evidence: string,
): Promise<void> {
  const found = await tx.query("SELECT state FROM app.refunds WHERE id = $1", [refundId]);
  const state = (found.rows[0] as { state: PayoutState }).state;
  await recordRefundEvent(tx, ctx, refundId, event, state, state, { operatorId, reason: evidence });
}

export type RefundHoldLifted = { readonly refundId: string; readonly state: PayoutState };

/**
 * A person lifts a refund's hold once they have reconciled it with the provider. The provider is asked again about the
 * attempt it said was made: the hold is lifted only if it now says that attempt was not made.
 */
export async function liftRefundHold(
  ctx: FundingContext,
  operatorId: string,
  input: { readonly idempotencyKey: string; readonly refundId: string },
): Promise<Result<Answer<RefundHoldLifted>, RefundError | RequeueError | { readonly code: "NOT_HELD" } | IdempotencyError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return err({ code: "IDEMPOTENCY_KEY_INVALID" });
  const refund = await readRefund(ctx.pool, ctx, input.refundId);
  if (refund === null) return err({ code: "NOT_FOUND" });
  const made = refund.hold_reference;
  // The provider said this reference was made: only its reported failure lifts the hold.
  const old = made === null ? null : await oldReferenceIsDead(ctx.provider, "refund", { reference: made, amount: amountOf(refund) }, true);

  const id = { scope: `staff:${operatorId} refunds.lift_hold`, key: input.idempotencyKey, request: { refundId: refund.id } };
  return transact(ctx.pool, (tx) =>
    idempotent(tx, id, async (): Promise<Result<RefundHoldLifted, RefundError | RequeueError | { readonly code: "NOT_HELD" }>> => {
      const current = await lockRefund(tx, ctx, refund);
      if (current.hold === null) return err({ code: "NOT_HELD" });
      if (old === null || current.hold_reference !== made) return err({ code: "CHANGED_MEANWHILE" });
      if (old !== "dead") return err({ code: old });
      await tx.query(
        "UPDATE app.refunds SET hold = NULL, hold_reference = NULL, held_at = NULL, attention = CASE WHEN attention = $2 THEN NULL ELSE attention END WHERE id = $1",
        [current.id, EARLIER_MADE],
      );
      await recordRefundEvent(tx, ctx, current.id, "lift_hold", current.state, current.state, { operatorId, reason: "PROVIDER_CONFIRMED_NOT_MADE" });
      return ok({ refundId: current.id, state: current.state });
    }),
  );
}

export type RefundError = { readonly code: "NOT_FOUND" } | { readonly code: "WRONG_REFUND_STATE"; readonly state: PayoutState };

export type RequeuedRefund = { readonly refundId: string; readonly state: PayoutState };

/**
 * A person sends a refund again after fixing what stopped it (docs/03, section 4.3). The HTTP layer checks that
 * they are allowed to. Only a refund waiting for a person can be requeued. The old reference is checked with the
 * provider first and the refund goes out under a new one: a requeue is refused while the provider may still make
 * the old refund. The reason is kept with the refund's history.
 */
export async function requeueRefund(
  ctx: FundingContext,
  operatorId: string,
  input: { readonly idempotencyKey: string; readonly refundId: string; readonly reason: RequeueReason },
): Promise<Result<Answer<RequeuedRefund>, RefundError | RequeueError | { readonly code: "HELD" } | IdempotencyError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return err({ code: "IDEMPOTENCY_KEY_INVALID" });
  const refund = await readRefund(ctx.pool, ctx, input.refundId);
  if (refund === null) return err({ code: "NOT_FOUND" });
  // Asked before the transaction, never inside it. A repeat of a request that already went through is
  // answered from its stored response below, whatever the provider says now.
  const old =
    refund.state === "NEEDS_ATTENTION" && refund.attempt > 0 && !refund.unanswered_recent
      ? await attemptIsDead(ctx.pool, ctx.provider, "refund", { reference: refund.reference, amount: amountOf(refund) })
      : null;

  const id = { scope: `staff:${operatorId} refunds.requeue`, key: input.idempotencyKey, request: { refundId: refund.id, reason: input.reason } };
  return transact(ctx.pool, (tx) =>
    idempotent(tx, id, async (): Promise<Result<RequeuedRefund, RefundError | RequeueError | { readonly code: "HELD" }>> => {
      const current = await lockRefund(tx, ctx, refund);
      if (current.state !== "NEEDS_ATTENTION") return err({ code: "WRONG_REFUND_STATE", state: current.state });
      if (current.hold !== null) return err({ code: "HELD" });
      // A request whose answer never came went out so recently that the provider may still make it.
      if (current.unanswered_recent) return err({ code: "REQUEST_MAY_STILL_ARRIVE" });
      // A refund that was sent before goes out under a new reference, and only once the provider has said the old
      // one will never be made. If it changed between the read and the lock, the check was about something else.
      const sent = current.attempt > 0;
      if (sent) {
        if (old === null || current.attempt !== refund.attempt || current.reference !== refund.reference) return err({ code: "CHANGED_MEANWHILE" });
        if (old !== "dead") return err({ code: old });
      }
      const state = unwrap(transition(payoutMachine, current.state, "requeue", "operator"));
      await recordRefundEvent(tx, ctx, current.id, "requeue", current.state, state, { operatorId, reason: input.reason });
      await tx.query(
        `UPDATE app.refunds SET state = $2, attention = NULL, sender = NULL, sender_until = NULL, unanswered_at = NULL,
                retry_reference = CASE WHEN $3 THEN uuidv7() ELSE retry_reference END, updated_at = ${TS(4)} WHERE id = $1`,
        [current.id, state, sent, ctx.now()],
      );
      if (sent) await giveUpAttempt(tx, "refund", current.reference, ctx.now());
      await publish(tx, ctx.mode, "refund.send", { refundId: current.id });
      return ok({ refundId: current.id, state });
    }),
  );
}

export type RefundSettled = "confirmed" | "failed" | "mismatch" | "not_yet" | "retry" | "already_settled" | "unknown";

/** Asks the provider what happened to one refund and records the answer. Safe to run any number of times. */
export async function settleRefund(ctx: FundingContext, refundId: string): Promise<RefundSettled> {
  // A reference given up after a requeue is asked about as itself, not taken for a question about the current attempt.
  if (UUID.test(refundId)) {
    const owner = await ownerOfGivenUp(ctx.pool, "refund", refundId);
    if (owner !== null) return settleGivenUpRefund(ctx, owner, refundId);
  }
  const refund = await readRefund(ctx.pool, ctx, refundId);
  if (refund === null) return "unknown";
  if (refund.state !== "SUBMITTED") return "already_settled";

  const outcome = await bounded(confirmTransfer(ctx.provider, "refund", { reference: refund.reference, amount: amountOf(refund) }), PROVIDER_CALL_MS, {
    outcome: "retry",
    error: NO_ANSWER.error,
  });
  if (outcome.outcome === "not_yet") {
    // The provider has it, still on its way.
    await providerHasIt(ctx.pool, refund.reference, ctx.now());
    return "not_yet";
  }
  // The provider has never heard of it: our request has not reached it yet. The outbox sends it again; should that
  // stop, a person is still told after a day (review of #206).
  if (outcome.outcome === "retry" && outcome.error.code === "NOT_FOUND") {
    if (refund.unanswered) await tellIfSilent(ctx, refund);
    return "not_yet";
  }
  if (outcome.outcome === "retry") {
    // Unknown (no answer, or nothing to ask the provider by): asked again; after a day a person is told.
    await tellIfSilent(ctx, refund);
    return "retry";
  }
  if (outcome.outcome === "mismatch") {
    // An odd answer about an attempt that has been replaced since may mean it was made: hold it. Otherwise a person is told.
    return unwrap(
      await transact(ctx.pool, async (tx): Promise<Result<RefundSettled, never>> => {
        const current = await lockRefund(tx, ctx, refund);
        if (current.reference !== refund.reference) await holdRefund(tx, ctx, current, refund.reference);
        else await needsAttention(tx, ctx, current, `${outcome.reason}_MISMATCH`);
        return ok("mismatch");
      }),
    );
  }
  if (outcome.outcome === "failed") {
    return (await failRefund(ctx, refund, "REFUND_FAILED", null)) ? "failed" : "already_settled";
  }

  const settled = await transact(ctx.pool, async (tx): Promise<Result<RefundSettled, never>> => {
    const current = await lockRefund(tx, ctx, refund);
    // The provider says this attempt was made, yet the refund has moved on (its failure was booked, or it was
    // requeued, both only after the provider said this attempt would never be made). The provider contradicts
    // itself, and the money may go back twice: nothing is booked, a new attempt not yet sent is held, and a person
    // reconciles it with the provider.
    if (current.reference !== refund.reference || (current.state !== "SUBMITTED" && current.state !== "CONFIRMED")) {
      await holdRefund(tx, ctx, current, refund.reference);
      return ok("mismatch");
    }
    if (current.state === "CONFIRMED") return ok("already_settled");
    await bookReturned(tx, ctx, current, outcome.amount, outcome.providerCharge);
    return ok("confirmed");
  });
  return unwrap(settled);
}

/** The money left the provider: the refund is confirmed. */
async function bookReturned(tx: Queryable, ctx: FundingContext, current: RefundRow, amount: Money, providerCharge: Money): Promise<void> {
  await moveRefund(tx, ctx, current, "confirm");
  unwrap(await post(tx, unwrap(returnConfirmed({ paymentId: current.payment_id, refundId: current.id, provider: ctx.provider.code, amount, providerCharge }))));
  // A refund out of a holding: the holding is now refunded.
  if (current.holding_id !== null) {
    const refunded = unwrap(transition(holdingMachine, "REFUND_PENDING", "refund_confirmed", "system"));
    const moved = await tx.query(`UPDATE app.holdings SET state = $2, updated_at = ${TS(3)} WHERE id = $1 AND state = 'REFUND_PENDING' RETURNING 1`, [
      current.holding_id,
      refunded,
      ctx.now(),
    ]);
    // Its refund was queued as it became REFUND_PENDING, and only this confirms it: anything else is a bug, and stops here.
    if (moved.rows.length !== 1) throw new Error(`holding ${current.holding_id} is not waiting for its refund`);
  }
}

/**
 * The provider says an attempt we had given up (`madeReference`) was made: the money may go back twice. The refund is
 * held: one not yet sent is parked, nothing more is sent or requeued, and a person is told. The first hold stands.
 */
async function holdRefund(tx: Queryable, ctx: FundingContext, current: RefundRow, madeReference: string): Promise<void> {
  if (current.state === "QUEUED") await moveRefund(tx, ctx, current, "park");
  await tx.query(`UPDATE app.refunds SET hold = $2, hold_reference = $3, held_at = ${TS(4)} WHERE id = $1 AND hold IS NULL`, [
    current.id,
    EARLIER_MADE,
    madeReference,
    ctx.now(),
  ]);
  await needsAttention(tx, ctx, current, EARLIER_MADE);
}

/** Asks about a reference given up after a requeue. If the provider says it was made after all, the refund is held. */
async function settleGivenUpRefund(ctx: FundingContext, refundId: string, reference: string): Promise<RefundSettled> {
  const refund = await readRefund(ctx.pool, ctx, refundId);
  if (refund === null) return "unknown";
  const answer = await askAboutGivenUp(ctx.provider, "refund", { reference, amount: amountOf(refund) });
  if (answer.said === "failed") await endWatch(ctx.pool, reference);
  // Still on its way: recorded, so only a reported failure lets this reference count as dead, even one two people ruled
  // never made (review of #207).
  if (answer.outcome.outcome === "not_yet") await providerHasIt(ctx.pool, reference, ctx.now());
  // No answer: asked again, so a callback met by an outage is not lost.
  if (answer.outcome.outcome === "retry" && answer.outcome.error.code === "UNAVAILABLE") return "retry";
  if (answer.said !== "made") return "already_settled";
  return unwrap(
    await transact(ctx.pool, async (tx): Promise<Result<RefundSettled, never>> => {
      await holdRefund(tx, ctx, await lockRefund(tx, ctx, refund), reference);
      return ok("mismatch");
    }),
  );
}

export type RefundHoldResolved = { readonly refundId: string; readonly state: PayoutState };

/**
 * A person resolves a refund's hold the other way: the provider confirms the attempt it said was made, and the attempt
 * sent after it was never made. The money went back once, under the earlier attempt: the books say so.
 */
export async function resolveRefundHoldAsMade(
  ctx: FundingContext,
  operatorId: string,
  input: { readonly idempotencyKey: string; readonly refundId: string },
): Promise<
  Result<
    Answer<RefundHoldResolved>,
    RefundError | IdempotencyError | { readonly code: "NOT_HELD" | "CHANGED_MEANWHILE" | "PROVIDER_DOES_NOT_CONFIRM" | "LATER_ATTEMPT_MAY_BE_MADE" }
  >
> {
  if (!validIdempotencyKey(input.idempotencyKey)) return err({ code: "IDEMPOTENCY_KEY_INVALID" });
  const refund = await readRefund(ctx.pool, ctx, input.refundId);
  if (refund === null) return err({ code: "NOT_FOUND" });
  const amount = amountOf(refund);
  const made = refund.hold_reference === null ? null : await askAboutGivenUp(ctx.provider, "refund", { reference: refund.hold_reference, amount });
  const laterSent = refund.reference !== refund.hold_reference && (refund.state === "SUBMITTED" || refund.attempt > 1);
  const later = laterSent ? await attemptIsDead(ctx.pool, ctx.provider, "refund", { reference: refund.reference, amount }) : "dead";

  const id = { scope: `staff:${operatorId} refunds.resolve_hold`, key: input.idempotencyKey, request: { refundId: refund.id } };
  return transact(ctx.pool, (tx) =>
    idempotent(
      tx,
      id,
      async (): Promise<
        Result<
          RefundHoldResolved,
          RefundError | { readonly code: "NOT_HELD" | "CHANGED_MEANWHILE" | "PROVIDER_DOES_NOT_CONFIRM" | "LATER_ATTEMPT_MAY_BE_MADE" }
        >
      > => {
        const current = await lockRefund(tx, ctx, refund);
        if (current.hold === null) return err({ code: "NOT_HELD" });
        if (made === null || current.hold_reference !== refund.hold_reference || current.state !== refund.state || current.requests !== refund.requests) {
          return err({ code: "CHANGED_MEANWHILE" });
        }
        if (made.outcome.outcome !== "confirmed") return err({ code: "PROVIDER_DOES_NOT_CONFIRM" });
        if (current.state !== "SUBMITTED" && current.state !== "NEEDS_ATTENTION") return err({ code: "WRONG_REFUND_STATE", state: current.state });
        if (later !== "dead" || current.sender_live || current.unanswered_recent) return err({ code: "LATER_ATTEMPT_MAY_BE_MADE" });

        let sent = current;
        if (current.state === "NEEDS_ATTENTION") {
          // Its failure was booked, so the money is owed back again: it goes back in transit, then out.
          const attempt = current.attempt + 1;
          const queued = unwrap(transition(payoutMachine, current.state, "requeue", "operator"));
          await recordRefundEvent(tx, ctx, current.id, "requeue", current.state, queued, { operatorId, reason: "PROVIDER_CONFIRMED_MADE" });
          await moveRefund(tx, ctx, { ...current, state: queued }, "submit");
          await tx.query("UPDATE app.refunds SET attempt = $2 WHERE id = $1", [current.id, attempt]);
          unwrap(await post(tx, unwrap(returnSubmitted({ paymentId: current.payment_id, refundId: current.id, attempt, amount }))));
          sent = { ...current, state: "SUBMITTED", attempt };
        }
        await bookReturned(tx, ctx, sent, made.outcome.amount, made.outcome.providerCharge);
        await tx.query(
          "UPDATE app.refunds SET hold = NULL, hold_reference = NULL, held_at = NULL, attention = CASE WHEN attention = $2 THEN NULL ELSE attention END WHERE id = $1",
          [current.id, EARLIER_MADE],
        );
        await recordRefundEvent(tx, ctx, current.id, "resolve_hold", "SUBMITTED", "CONFIRMED", { operatorId, reason: "PROVIDER_CONFIRMED_MADE" });
        if (current.reference !== refund.hold_reference) await giveUpAttempt(tx, "refund", current.reference, ctx.now());
        // The earlier attempt is now booked as the one that gave the money back: no longer watched, and a later
        // callback about it finds the confirmed refund.
        await bookAttemptAsMade(tx, "refund", refund.hold_reference as string, ctx.now());
        return ok({ refundId: current.id, state: "CONFIRMED" as PayoutState });
      },
    ),
  );
}

/** Asks the provider about every refund that was sent and not yet confirmed. This finds a refund whose callback was lost. */
export async function pollSubmittedRefunds(
  ctx: FundingContext,
  limit: number,
  onError?: (error: unknown) => void,
): Promise<Record<RefundSettled | "error", number>> {
  const tally: Record<RefundSettled | "error", number> = {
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
    `UPDATE app.refunds SET asked_at = clock_timestamp()
      WHERE id IN (
        SELECT r.id FROM app.refunds r JOIN app.deals d ON d.id = r.deal_id WHERE r.state = 'SUBMITTED' AND d.mode = $1
         ORDER BY r.asked_at NULLS FIRST, r.id LIMIT $2 FOR UPDATE OF r SKIP LOCKED)
      RETURNING coalesce(retry_reference, id)::text AS id`,
    [ctx.mode, limit],
  );
  // And references given up after a requeue, with a share of their own, in case one was made after all.
  const watched = await watchedAttempts(ctx.pool, "refund", ctx.mode, Math.max(1, Math.ceil(limit / 4)), ctx.now());
  for (const reference of [...(open.rows as { id: string }[]).map((row) => row.id), ...watched]) {
    try {
      tally[await settleRefund(ctx, reference)] += 1;
    } catch (error) {
      onError?.(error);
      tally.error += 1;
    }
  }
  return tally;
}
