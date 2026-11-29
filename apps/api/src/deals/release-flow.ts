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
import { transact } from "../platform/db.js";
import { type Answer, type IdempotencyError, idempotent } from "../platform/idempotency.js";
import { publish } from "../platform/queue.js";
import { type Actor, asParty, type DealRow, type DealView, loadDeal, recordEvent, TS, UUID, view } from "./agreement-flow.js";
import type { FundingContext } from "./funding-flow.js";
import { bounded, claimSend, PROVIDER_CALL_MS, releaseSend } from "./sending.js";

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
}

export type ReleaseError =
  | IdempotencyError
  | { readonly code: "NOT_FOUND" }
  | { readonly code: "ONLY_THE_SELLER_DELIVERS" }
  | { readonly code: "ONLY_THE_BUYER_ACCEPTS" }
  | { readonly code: "WRONG_STATE"; readonly state: DealState }
  | { readonly code: "RULES_UNAVAILABLE"; readonly reason: RuleSetError["code"] };

/* ---- Small helpers ---- */

async function setDealState<D extends { readonly id: string; readonly state: DealState }>(
  tx: Queryable,
  ctx: ReleaseContext,
  deal: D,
  event: DealEvent,
  actor: "buyer" | "seller" | "system",
  actorId: string,
): Promise<D> {
  const next = unwrap(transition(dealMachine, deal.state, event, actor));
  await tx.query(`UPDATE app.deals SET state = $2, updated_at = ${TS(3)} WHERE id = $1`, [deal.id, next, ctx.now()]);
  await recordEvent(tx, ctx, deal.id, event, deal.state, next, actor, actorId);
  return { ...deal, state: next };
}

async function recordDecision(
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

function rulesOf(ctx: ReleaseContext, deal: DealRow): Result<RuleSet, ReleaseError> {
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
  const id = { scope: `${actor.userId} deals.deliver`, key: input.idempotencyKey, request: { dealId: input.dealId } };
  return transact(ctx.pool, (tx) =>
    idempotent(tx, id, async (): Promise<Result<DealView, ReleaseError>> => {
      const found = await asParty(tx, ctx, actor, input.dealId);
      if (!found.ok) return err({ code: "NOT_FOUND" });
      const { deal, side } = found.value;
      if (side !== "seller") return err({ code: "ONLY_THE_SELLER_DELIVERS" });
      if (deal.state !== "ACTIVE") return err({ code: "WRONG_STATE", state: deal.state });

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
  const id = { scope: `${actor.userId} deals.accept_delivery`, key: input.idempotencyKey, request: { dealId: input.dealId } };
  return transact(ctx.pool, (tx) =>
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
async function releaseHoldings(tx: Queryable, ctx: ReleaseContext, deal: DealRow, rules: RuleSet): Promise<void> {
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
    await recordDecision(tx, ctx, deal.id, decision);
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
    await recordDecision(tx, ctx, deal.id, decision);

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
}

const PAYOUT_COLUMNS = `p.id, p.deal_id, p.holding_id, p.state, p.amount::text AS amount, p.attempt, (extract(epoch FROM p.not_before) * 1000)::bigint::text AS not_before, d.seller_id, p.sender`;

async function readPayout(db: Queryable, ctx: ReleaseContext, payoutId: string): Promise<PayoutRow | null> {
  if (!UUID.test(payoutId)) return null;
  const result = await db.query(`SELECT ${PAYOUT_COLUMNS} FROM app.payouts p JOIN app.deals d ON d.id = p.deal_id WHERE p.id = $1 AND d.mode = $2`, [
    payoutId,
    ctx.mode,
  ]);
  return (result.rows[0] as PayoutRow | undefined) ?? null;
}

/** Locks the deal, then the payout, and returns the payout's state as it is now. Every writer locks in this order. */
async function lockPayout(tx: Queryable, ctx: ReleaseContext, payout: PayoutRow): Promise<PayoutRow> {
  await loadDeal(tx, ctx, payout.deal_id, true);
  const locked = await tx.query("SELECT state, attempt, sender FROM app.payouts WHERE id = $1 FOR UPDATE", [payout.id]);
  return { ...payout, ...(locked.rows[0] as Pick<PayoutRow, "state" | "attempt" | "sender">) };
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
): Promise<void> {
  await tx.query(`INSERT INTO app.payout_events (payout_id, event, from_state, to_state, actor, actor_id, at) VALUES ($1, $2, $3, $4, $5, $6, ${TS(7)})`, [
    payoutId,
    event,
    from,
    to,
    actor,
    actorId,
    ctx.now(),
  ]);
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

/** Marks a payout as needing a person, once, and queues the message that tells them. */
async function needsAttention(db: Queryable, mode: ReleaseContext["mode"], payout: PayoutRow, code: string): Promise<void> {
  const marked = await db.query("UPDATE app.payouts SET attention = $2 WHERE id = $1 AND attention IS DISTINCT FROM $2 RETURNING 1", [payout.id, code]);
  if (marked.rows.length === 1) await publish(db, mode, "payout.attention", { payoutId: payout.id, dealId: payout.deal_id, code });
}

/**
 * The provider did not make the transfer. The money is owed to the seller again and a person takes over.
 * `sender` is the claim of the worker whose send was refused: if another worker has claimed the payout since,
 * that worker's send counts and nothing is booked here. A failure the provider reports (`sender` null) is
 * booked whoever is sending, because sending again under the same reference returns that same failure.
 */
async function failPayout(ctx: ReleaseContext, payout: PayoutRow, code: string, sender: string | null): Promise<boolean> {
  return unwrap(
    await transact(ctx.pool, async (tx): Promise<Result<boolean, never>> => {
      const current = await lockPayout(tx, ctx, payout);
      if (current.state !== "SUBMITTED") return ok(false);
      if (sender !== null && current.sender !== sender) return ok(false);
      await releaseSend(tx, "payouts", current.id, current.sender);
      await movePayout(tx, ctx, current, "system", "", "fail", "give_up");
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

export type PayoutError = { readonly code: "NOT_FOUND" } | { readonly code: "WRONG_PAYOUT_STATE"; readonly state: PayoutState };

export type Approved = { readonly payoutId: string; readonly state: PayoutState };

/** A staff member approves a payout that was waiting for a person. The HTTP layer checks that they are allowed to. */
export function approvePayout(ctx: ReleaseContext, operatorId: string, payoutId: string): Promise<Result<Approved, PayoutError>> {
  return transact(ctx.pool, async (tx): Promise<Result<Approved, PayoutError>> => {
    const payout = await readPayout(tx, ctx, payoutId);
    if (payout === null) return err({ code: "NOT_FOUND" });
    const current = await lockPayout(tx, ctx, payout);
    if (current.state !== "AWAITING_APPROVAL") return err({ code: "WRONG_PAYOUT_STATE", state: current.state });
    const state = await movePayout(tx, ctx, current, "operator", operatorId, "approve");
    await publish(tx, ctx.mode, "payout.send", { payoutId, dealId: payout.deal_id });
    return ok({ payoutId, state });
  });
}

/** Stops, or allows again, every payout from being sent. Money already with the provider is not affected. */
export async function setPayoutsPaused(ctx: ReleaseContext, operatorId: string, paused: boolean): Promise<void> {
  // Taking the switch's row lock waits for any payout that is being handed over right now, so once
  // this returns, no payout is handed to the provider until the switch is turned off again.
  unwrap(
    await transact(ctx.pool, async (tx): Promise<Result<null, never>> => {
      await tx.query(`UPDATE app.switches SET is_on = $1, changed_by = $2, changed_at = ${TS(3)} WHERE name = 'payouts_paused'`, [
        paused,
        operatorId,
        ctx.now(),
      ]);
      await tx.query(`INSERT INTO app.switch_events (name, is_on, changed_by, at) VALUES ('payouts_paused', $1, $2, ${TS(3)})`, [
        paused,
        operatorId,
        ctx.now(),
      ]);
      return ok(null);
    }),
  );
}

export async function payoutsPaused(ctx: ReleaseContext): Promise<boolean> {
  const result = await ctx.pool.query("SELECT is_on FROM app.switches WHERE name = 'payouts_paused'");
  return (result.rows[0] as { is_on: boolean }).is_on;
}

export type Sent =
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
  /** The seller has no account to pay into. A person is told. */
  | "no_destination"
  /** Already confirmed, or already with a person. Nothing was done. */
  | "nothing_to_do"
  | "unknown";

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
  if (ctx.now() < Number(payout.not_before)) return "wait";

  const destination = await ctx.destinations.payoutDestinationOf(payout.seller_id);
  if (destination === null) {
    await needsAttention(ctx.pool, ctx.mode, payout, "NO_DESTINATION");
    return "no_destination";
  }

  // 1. Under the payout's lock, and holding the pause switch so it cannot be turned on halfway:
  //    stop if payouts are paused, otherwise record that it is being sent. A retry changes nothing here.
  //    Only one worker sends it at a time: this one takes the payout's send claim, or waits for the other.
  const sender = crypto.randomUUID();
  const go = unwrap(
    await transact(ctx.pool, async (tx): Promise<Result<"first" | "again" | "paused" | "busy" | "nothing_to_do", never>> => {
      const current = await lockPayout(tx, ctx, payout);
      const paused = await tx.query("SELECT is_on FROM app.switches WHERE name = 'payouts_paused' FOR SHARE");
      if ((paused.rows[0] as { is_on: boolean }).is_on) return ok("paused");
      if (current.state !== "QUEUED" && current.state !== "APPROVED" && current.state !== "SUBMITTED") return ok("nothing_to_do");
      if (!(await claimSend(tx, "payouts", current.id, sender))) return ok("busy");
      if (current.state === "SUBMITTED") return ok("again");
      const attempt = current.attempt + 1;
      await movePayout(tx, ctx, current, "system", "", "submit");
      await tx.query("UPDATE app.payouts SET attempt = $2 WHERE id = $1", [current.id, attempt]);
      unwrap(await post(tx, unwrap(payoutSubmitted({ holdingId: current.holding_id, payoutId: current.id, attempt, amount: birrAmount(current.amount) }))));
      return ok("first");
    }),
  );
  if (go !== "first" && go !== "again") return go;

  // 2. Ask the provider to make the transfer. Not in a transaction. The claim is given up however this ends.
  try {
    return await handOver(ctx, payout, destination, sender, go === "first");
  } finally {
    await releaseSend(ctx.pool, "payouts", payout.id, sender);
  }
}

const NO_ANSWER = { ok: false, error: { code: "UNAVAILABLE" } } as const;

async function handOver(ctx: ReleaseContext, payout: PayoutRow, destination: Destination, sender: string, first: boolean): Promise<Sent> {
  const expected = { reference: payout.id, amount: birrAmount(payout.amount) };
  const transfer = await bounded(ctx.provider.createTransfer({ ...expected, destination }), PROVIDER_CALL_MS, NO_ANSWER);
  if (!transfer.ok) {
    if (transfer.error.code === "UNAVAILABLE") return "retry";
    // A refusal can mean the provider already has a transfer under this reference (an earlier send whose
    // answer was lost). Only when the provider confirms it has none is the money owed to the seller again.
    const known = await bounded(confirmTransfer(ctx.provider, "transfer", expected), PROVIDER_CALL_MS, { outcome: "retry", error: NO_ANSWER.error });
    if (known.outcome === "confirmed" || known.outcome === "not_yet") return "submitted";
    if (known.outcome === "retry" && known.error.code !== "NOT_FOUND") return "retry";
    if (known.outcome === "mismatch") {
      await needsAttention(ctx.pool, ctx.mode, payout, `${known.reason}_MISMATCH`);
      return "refused";
    }
    // A resend may overlap an earlier request the provider is still handling, so its refusal proves nothing.
    // The payout stays sent; a person is told, and the provider's own status still decides.
    if (!first) {
      await needsAttention(ctx.pool, ctx.mode, payout, `RESEND_REFUSED_${transfer.error.code}`);
      return "refused";
    }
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
  const payout = await readPayout(ctx.pool, ctx, payoutId);
  if (payout === null) return "unknown";
  if (payout.state !== "SUBMITTED") return "already_settled";

  const outcome = await confirmTransfer(ctx.provider, "transfer", { reference: payout.id, amount: birrAmount(payout.amount) });
  if (outcome.outcome === "not_yet") return "not_yet";
  // The provider has never heard of it: our request has not reached it yet. The outbox will send it again.
  if (outcome.outcome === "retry") return outcome.error.code === "NOT_FOUND" ? "not_yet" : "retry";
  if (outcome.outcome === "mismatch") {
    await needsAttention(ctx.pool, ctx.mode, payout, `${outcome.reason}_MISMATCH`);
    return "mismatch";
  }
  if (outcome.outcome === "failed") {
    return (await failPayout(ctx, payout, "TRANSFER_FAILED", null)) ? "failed" : "already_settled";
  }

  const settled = await transact(ctx.pool, async (tx): Promise<Result<PayoutSettled, never>> => {
    const current = await lockPayout(tx, ctx, payout);
    if (current.state !== "SUBMITTED") return ok("already_settled");
    await movePayout(tx, ctx, current, "system", "", "confirm");
    const entry = payoutConfirmed({
      payoutId: current.id,
      holdingId: current.holding_id,
      provider: ctx.provider.code,
      amount: outcome.amount,
      providerCharge: outcome.providerCharge,
    });
    unwrap(await post(tx, unwrap(entry)));

    const released = unwrap(transition(holdingMachine, "RELEASE_PENDING", "payout_confirmed", "system"));
    await tx.query(`UPDATE app.holdings SET state = $2, updated_at = ${TS(3)} WHERE id = $1`, [current.holding_id, released, ctx.now()]);
    // The deal is completed when none of its money is left to release, unless it has moved on (for example into a dispute).
    const left = await tx.query("SELECT 1 FROM app.holdings WHERE deal_id = $1 AND state NOT IN ('CLOSED', 'RELEASED')", [current.deal_id]);
    const deals = await tx.query("SELECT state FROM app.deals WHERE id = $1", [current.deal_id]);
    const deal = { id: current.deal_id, state: (deals.rows[0] as { state: DealState }).state };
    if (left.rows.length === 0 && deal.state === "ACCEPTED") await setDealState(tx, ctx, deal, "all_released", "system", "");
    return ok("confirmed");
  });
  return unwrap(settled);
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
  const open = await ctx.pool.query(
    "SELECT p.id FROM app.payouts p JOIN app.deals d ON d.id = p.deal_id WHERE p.state = 'SUBMITTED' AND d.mode = $1 ORDER BY p.id LIMIT $2",
    [ctx.mode, limit],
  );
  for (const row of open.rows) {
    try {
      tally[await settlePayout(ctx, (row as { id: string }).id)] += 1;
    } catch (error) {
      onError?.(error);
      tally.error += 1;
    }
  }
  return tally;
}
