import {
  decideUnmatchedReturn,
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
import { publish } from "../platform/queue.js";
import { type Context, loadDeal, recordDecision, TS, UUID } from "./agreement-flow.js";
import type { FundingContext } from "./funding-flow.js";
import { bounded, claimSend, PROVIDER_CALL_MS, releaseSend } from "./sending.js";

/**
 * Giving money back to the person who paid it. See docs/03-domain-and-money.md, sections 3.3, 3.4 and 4.3.
 *
 * So far one kind: a payment that was collected but could not fund its deal. The money was recorded as
 * owed back (`owed_back:<payment>`, one account per payment) in the same transaction that queued its return, so it can never be
 * forgotten. It is returned in full, to the payment it came from; the provider's charge stays our expense.
 *
 * A refund goes through the same steps as a payout (docs/03, section 3.4). Its id is the reference given
 * to the provider, so sending it again can never refund twice. The switch that pauses payouts stops
 * refunds too: it stops all money leaving. The provider is never called inside a database transaction.
 */

interface RefundRow {
  readonly id: string;
  readonly deal_id: string;
  readonly payment_id: string;
  readonly state: PayoutState;
  readonly amount: string;
  readonly attempt: number;
  /** The worker sending it now, if any. */
  readonly sender: string | null;
}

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

async function readRefund(db: Queryable, ctx: Context, refundId: string): Promise<RefundRow | null> {
  if (!UUID.test(refundId)) return null;
  const result = await db.query(
    `SELECT r.id, r.deal_id, r.payment_id, r.state, r.amount::text AS amount, r.attempt, r.sender
       FROM app.refunds r JOIN app.deals d ON d.id = r.deal_id WHERE r.id = $1 AND d.mode = $2`,
    [refundId, ctx.mode],
  );
  return (result.rows[0] as RefundRow | undefined) ?? null;
}

/** Locks the deal, then the refund, and returns the refund as it is now. Every writer locks in this order. */
async function lockRefund(tx: Queryable, ctx: Context, refund: RefundRow): Promise<RefundRow> {
  await loadDeal(tx, ctx, refund.deal_id, true);
  const locked = await tx.query("SELECT state, attempt, sender FROM app.refunds WHERE id = $1 FOR UPDATE", [refund.id]);
  return { ...refund, ...(locked.rows[0] as Pick<RefundRow, "state" | "attempt" | "sender">) };
}

async function recordRefundEvent(tx: Queryable, ctx: Context, refundId: string, event: string, from: PayoutState, to: PayoutState): Promise<void> {
  await tx.query(
    `INSERT INTO app.refund_events (refund_id, event, from_state, to_state, actor, actor_id, at) VALUES ($1, $2, $3, $4, 'system', '', ${TS(5)})`,
    [refundId, event, from, to, ctx.now()],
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

/** Marks a refund as needing a person, once, and queues the message that tells them. */
async function needsAttention(db: Queryable, ctx: Context, refund: RefundRow, code: string): Promise<void> {
  const marked = await db.query("UPDATE app.refunds SET attention = $2 WHERE id = $1 AND attention IS DISTINCT FROM $2 RETURNING 1", [refund.id, code]);
  if (marked.rows.length === 1) await publish(db, ctx.mode, "refund.attention", { refundId: refund.id, dealId: refund.deal_id, code });
}

/**
 * The provider did not make the refund. The money is owed back again and a person takes over.
 * `sender` is the claim of the worker whose send was refused: if another worker has claimed the refund since,
 * that worker's send counts and nothing is booked here. A failure the provider reports (`sender` null) is
 * booked whoever is sending, because sending again under the same reference returns that same failure.
 */
async function failRefund(ctx: FundingContext, refund: RefundRow, code: string, sender: string | null): Promise<boolean> {
  return unwrap(
    await transact(ctx.pool, async (tx): Promise<Result<boolean, never>> => {
      const current = await lockRefund(tx, ctx, refund);
      if (current.state !== "SUBMITTED") return ok(false);
      if (sender !== null && current.sender !== sender) return ok(false);
      await releaseSend(tx, "refunds", current.id, current.sender);
      await moveRefund(tx, ctx, current, "fail", "give_up");
      unwrap(
        await post(tx, unwrap(returnFailed({ paymentId: current.payment_id, refundId: current.id, attempt: current.attempt, amount: amountOf(current) }))),
      );
      await needsAttention(tx, ctx, current, code);
      return ok(true);
    }),
  );
}

export type RefundSent =
  | "submitted"
  /** Another worker is sending it right now. Tried again later. */
  | "busy"
  /** Payouts and refunds are paused. Tried again later. */
  | "paused"
  /** The provider could not be reached. Tried again later; the same reference is reused. */
  | "retry"
  /** The provider refused, and confirmed it has no refund under this reference. A person takes over. */
  | "refused"
  | "nothing_to_do"
  | "unknown";

/**
 * Hands one refund to the provider. Safe to run any number of times: a refund already handed over is
 * sent again under the same reference, which the provider treats as the same refund.
 */
export async function sendRefund(ctx: FundingContext, refundId: string): Promise<RefundSent> {
  const refund = await readRefund(ctx.pool, ctx, refundId);
  if (refund === null) return "unknown";
  if (refund.state !== "QUEUED" && refund.state !== "SUBMITTED") return "nothing_to_do";

  // 1. Under the refund's lock, and holding the pause switch so it cannot be turned on halfway:
  //    stop if paused, otherwise record that it is being sent. A retry changes nothing here.
  //    Only one worker sends it at a time: this one takes the refund's send claim, or waits for the other.
  const sender = crypto.randomUUID();
  const go = unwrap(
    await transact(ctx.pool, async (tx): Promise<Result<"first" | "again" | "paused" | "busy" | "nothing_to_do", never>> => {
      const current = await lockRefund(tx, ctx, refund);
      const paused = await tx.query("SELECT is_on FROM app.switches WHERE name = 'payouts_paused' FOR SHARE");
      if ((paused.rows[0] as { is_on: boolean }).is_on) return ok("paused");
      if (current.state !== "QUEUED" && current.state !== "SUBMITTED") return ok("nothing_to_do");
      if (!(await claimSend(tx, "refunds", current.id, sender))) return ok("busy");
      if (current.state === "SUBMITTED") return ok("again");
      const attempt = current.attempt + 1;
      await moveRefund(tx, ctx, current, "submit");
      await tx.query("UPDATE app.refunds SET attempt = $2 WHERE id = $1", [current.id, attempt]);
      unwrap(await post(tx, unwrap(returnSubmitted({ paymentId: current.payment_id, refundId: current.id, attempt, amount: amountOf(current) }))));
      return ok("first");
    }),
  );
  if (go !== "first" && go !== "again") return go;

  // 2. Ask the provider to give the money back to the payment it came from. Not in a transaction.
  //    The claim is given up however this ends.
  try {
    return await handOver(ctx, refund, sender, go === "first");
  } finally {
    await releaseSend(ctx.pool, "refunds", refund.id, sender);
  }
}

const NO_ANSWER = { ok: false, error: { code: "UNAVAILABLE" } } as const;

async function handOver(ctx: FundingContext, refund: RefundRow, sender: string, first: boolean): Promise<RefundSent> {
  const expected = { reference: refund.id, amount: amountOf(refund) };
  const made = await bounded(ctx.provider.createRefund({ ...expected, collectionReference: refund.payment_id }), PROVIDER_CALL_MS, NO_ANSWER);
  if (!made.ok) {
    if (made.error.code === "UNAVAILABLE") return "retry";
    // A refusal can mean the provider already has a refund under this reference (an earlier send whose
    // answer was lost). Only when the provider confirms it has none is the money owed back again.
    const known = await bounded(confirmTransfer(ctx.provider, "refund", expected), PROVIDER_CALL_MS, { outcome: "retry", error: NO_ANSWER.error });
    if (known.outcome === "confirmed" || known.outcome === "not_yet") return "submitted";
    if (known.outcome === "retry" && known.error.code !== "NOT_FOUND") return "retry";
    if (known.outcome === "mismatch") {
      await needsAttention(ctx.pool, ctx, refund, `${known.reason}_MISMATCH`);
      return "refused";
    }
    // A resend may overlap an earlier request the provider is still handling, so its refusal proves nothing.
    // The refund stays sent; a person is told, and the provider's own status still decides.
    if (!first) {
      await needsAttention(ctx.pool, ctx, refund, `RESEND_REFUSED_${made.error.code}`);
      return "refused";
    }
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

export type RefundSettled = "confirmed" | "failed" | "mismatch" | "not_yet" | "retry" | "already_settled" | "unknown";

/** Asks the provider what happened to one refund and records the answer. Safe to run any number of times. */
export async function settleRefund(ctx: FundingContext, refundId: string): Promise<RefundSettled> {
  const refund = await readRefund(ctx.pool, ctx, refundId);
  if (refund === null) return "unknown";
  if (refund.state !== "SUBMITTED") return "already_settled";

  const outcome = await confirmTransfer(ctx.provider, "refund", { reference: refund.id, amount: amountOf(refund) });
  if (outcome.outcome === "not_yet") return "not_yet";
  // The provider has never heard of it: our request has not reached it yet. The outbox will send it again.
  if (outcome.outcome === "retry") return outcome.error.code === "NOT_FOUND" ? "not_yet" : "retry";
  if (outcome.outcome === "mismatch") {
    await needsAttention(ctx.pool, ctx, refund, `${outcome.reason}_MISMATCH`);
    return "mismatch";
  }
  if (outcome.outcome === "failed") {
    return (await failRefund(ctx, refund, "REFUND_FAILED", null)) ? "failed" : "already_settled";
  }

  const settled = await transact(ctx.pool, async (tx): Promise<Result<RefundSettled, never>> => {
    const current = await lockRefund(tx, ctx, refund);
    if (current.state !== "SUBMITTED") return ok("already_settled");
    await moveRefund(tx, ctx, current, "confirm");
    const entry = returnConfirmed({
      paymentId: current.payment_id,
      refundId: current.id,
      provider: ctx.provider.code,
      amount: outcome.amount,
      providerCharge: outcome.providerCharge,
    });
    unwrap(await post(tx, unwrap(entry)));
    return ok("confirmed");
  });
  return unwrap(settled);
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
  const open = await ctx.pool.query(
    "SELECT r.id FROM app.refunds r JOIN app.deals d ON d.id = r.deal_id WHERE r.state = 'SUBMITTED' AND d.mode = $1 ORDER BY r.id LIMIT $2",
    [ctx.mode, limit],
  );
  for (const row of open.rows) {
    try {
      tally[await settleRefund(ctx, (row as { id: string }).id)] += 1;
    } catch (error) {
      onError?.(error);
      tally.error += 1;
    }
  }
  return tally;
}
