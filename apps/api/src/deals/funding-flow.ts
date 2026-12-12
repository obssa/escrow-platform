import {
  type DealState,
  dealMachine,
  dealMayActivate,
  err,
  type HoldingState,
  holdingMachine,
  type Money,
  money,
  ok,
  type PaymentEvent,
  type PaymentState,
  paymentMachine,
  type Result,
  transition,
  unwrap,
} from "@escrow/domain";
import { type Entry, fundingConfirmed, post, type Queryable, unmatchedPayment } from "@escrow/ledger";
import { confirmCollection, type Headers, type PaymentProvider, receiveCallback } from "@escrow/payments";
import { transact } from "../platform/db.js";
import type { Answer, IdempotencyError } from "../platform/idempotency.js";
import { publish, storeCallback } from "../platform/queue.js";
import { type Actor, asParty, type Context, loadDeal, type MoneyView, MS, recordEvent, TS, transactAs, UUID } from "./agreement-flow.js";
import { queueReturn } from "./refund-flow.js";
import { bounded, PROVIDER_CALL_MS } from "./sending.js";
import { flipSwitch, readSwitch, type SwitchView } from "./switches.js";

/**
 * Paying into a holding. See docs/02-architecture.md, section 7, and docs/03, sections 3 and 4.
 *
 * The rule that matters: a holding becomes funded only when the provider itself, asked directly,
 * says the exact amount was paid. A callback only makes us ask sooner. When a callback never
 * comes, the poll asks anyway.
 *
 * The provider is never called inside a database transaction.
 */

/** Pauses, or allows again, the opening of new payments, for a person through the API (docs/04, section 9). */
export function switchFunding(
  ctx: Context,
  operatorId: string,
  input: { readonly idempotencyKey: string; readonly paused: boolean },
): Promise<Result<Answer<{ readonly paused: boolean }>, IdempotencyError>> {
  return flipSwitch(ctx, "funding_paused", operatorId, input, "funding.pause");
}

/** The funding switch as staff see it. */
export function fundingSwitch(ctx: Context): Promise<SwitchView> {
  return readSwitch(ctx, "funding_paused");
}

export interface FundingContext extends Context {
  readonly provider: PaymentProvider;
}

export type FundingError =
  | { readonly code: "NOT_FOUND" }
  /** Acting for an organisation, without a role that allows this. */
  | { readonly code: "FORBIDDEN" }
  | { readonly code: "ONLY_THE_BUYER_PAYS" }
  | { readonly code: "WRONG_STATE"; readonly state: DealState }
  | { readonly code: "FUNDING_WINDOW_CLOSED" }
  /** Staff paused new payments in an incident (docs/04, section 9). Nothing was taken; try again later. */
  | { readonly code: "FUNDING_PAUSED" }
  /** The provider did not answer. Nothing is lost: asking again continues the same payment. */
  | { readonly code: "PROVIDER_UNAVAILABLE" }
  | { readonly code: "PROVIDER_REFUSED"; readonly reason: string };

export type PaymentView = {
  readonly paymentId: string;
  readonly state: PaymentState;
  readonly amount: MoneyView;
  /** Where the buyer pays. */
  readonly checkoutUrl: string | null;
  readonly expiresAt: number;
};

interface PaymentRow {
  readonly id: string;
  readonly deal_id: string;
  readonly holding_id: string;
  readonly state: PaymentState;
  readonly amount: string;
  readonly currency: string;
  readonly checkout_url: string | null;
  readonly expires_at: string;
}

const PAYMENT_COLUMNS = `id, deal_id, holding_id, state, amount::text AS amount, currency, checkout_url, ${MS("expires_at")} AS expires_at`;
const PAYMENT_COLUMNS_JOINED = `p.id, p.deal_id, p.holding_id, p.state, p.amount::text AS amount, p.currency, p.checkout_url, ${MS("p.expires_at")} AS expires_at`;
const amountOf = (payment: PaymentRow): Money => unwrap(money(BigInt(payment.amount)));

const paymentView = (payment: PaymentRow): PaymentView => ({
  paymentId: payment.id,
  state: payment.state,
  amount: { amount: payment.amount, currency: payment.currency },
  checkoutUrl: payment.checkout_url,
  expiresAt: Number(payment.expires_at),
});

/** Moves a payment through one or more steps of its state machine. Every step must be allowed. */
function advance(from: PaymentState, ...events: PaymentEvent[]): PaymentState {
  return events.reduce((state, event) => unwrap(transition(paymentMachine, state, event, "system")), from);
}

async function setPayment(
  tx: Queryable,
  ctx: Context,
  id: string,
  state: PaymentState,
  extra: { readonly result?: "funded" | "unmatched"; readonly reason?: string } = {},
): Promise<void> {
  await tx.query(`UPDATE app.payments SET state = $2, result = $3, reason = $4, updated_at = ${TS(5)} WHERE id = $1`, [
    id,
    state,
    extra.result ?? null,
    extra.reason ?? null,
    ctx.now(),
  ]);
}

/**
 * The buyer asks to pay. Returns the payment and where to pay it.
 *
 * Safe to repeat: a holding has one open payment at a time, and the payment's id is the reference
 * given to the provider, so asking twice continues the same payment. A second is opened only in place of one
 * whose checkout the provider opened but whose answer was lost (security audit M4).
 */
export function startPayment(ctx: FundingContext, actor: Actor, dealId: string): Promise<Result<PaymentView, FundingError>> {
  return openPayment(ctx, actor, dealId, false);
}

/**
 * How long a request to open a checkout can still be running: the call is given up after `PROVIDER_CALL_MS`. Only a
 * payment older than this can have lost its answer for good; a younger one may still be opened by the request under way.
 */
const OPENING_MS = 2 * PROVIDER_CALL_MS;
const NO_ANSWER = { ok: false, error: { code: "UNAVAILABLE" } } as const;

/** How long a payment closed on our side is still asked about, past its own time to pay. Reconciliation covers the rest. */
export const LATE_PAYMENT_WATCH_MS = 3 * 24 * 3_600_000;

async function openPayment(ctx: FundingContext, actor: Actor, dealId: string, replaced: boolean): Promise<Result<PaymentView, FundingError>> {
  // 1. Find or create the open payment, under the deal's lock.
  const opened = await transactAs(ctx.pool, actor, async (tx): Promise<Result<PaymentRow, FundingError>> => {
    const found = await asParty(tx, ctx, actor, dealId);
    if (!found.ok) return err({ code: "NOT_FOUND" });
    const { deal, side } = found.value;
    if (side !== "buyer") return err({ code: "ONLY_THE_BUYER_PAYS" });
    if (deal.state !== "AGREED") return err({ code: "WRONG_STATE", state: deal.state });
    const now = ctx.now();
    if (deal.funding_deadline === null || now > Number(deal.funding_deadline)) return err({ code: "FUNDING_WINDOW_CLOSED" });

    const holdings = await tx.query("SELECT id, amount::text AS amount, currency FROM app.holdings WHERE deal_id = $1 AND state = 'UNFUNDED'", [deal.id]);
    const holding = holdings.rows[0] as { id: string; amount: string; currency: string } | undefined;
    if (holding === undefined) return err({ code: "WRONG_STATE", state: deal.state });

    const existing = await tx.query(`SELECT ${PAYMENT_COLUMNS} FROM app.payments WHERE holding_id = $1 AND state IN ('CREATED', 'PENDING')`, [holding.id]);
    const open = existing.rows[0] as PaymentRow | undefined;
    // One already open at the provider is the buyer's to pay, paused or not: the money may be on its way.
    if (open?.state === "PENDING") return ok(open);
    // Paused (docs/04, section 9): nothing new is opened at the provider. A start already past this point may still open
    // its payment; money paid into any open payment is still confirmed and booked.
    const paused = await tx.query("SELECT is_on FROM app.switches WHERE name = 'funding_paused'");
    if ((paused.rows[0] as { is_on: boolean }).is_on) return err({ code: "FUNDING_PAUSED" });
    if (open !== undefined) return ok(open);

    const created = await tx.query(
      `INSERT INTO app.payments (deal_id, holding_id, state, provider, amount, currency, expires_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, ${TS(7)}, ${TS(8)}, ${TS(8)}) RETURNING ${PAYMENT_COLUMNS}`,
      [deal.id, holding.id, paymentMachine.initial, ctx.provider.code, holding.amount, holding.currency, Number(deal.funding_deadline), now],
    );
    return ok(created.rows[0] as PaymentRow);
  });
  if (!opened.ok) return opened;
  const payment = opened.value;
  if (payment.state === "PENDING") return ok(paymentView(payment));

  // 2. Ask the provider to open it. Not in a transaction.
  //    Given up after a time, so a request that reached the provider has either recorded its answer by `OPENING_MS` or never will.
  const session = await bounded(
    ctx.provider.createCollection({
      reference: payment.id,
      amount: amountOf(payment),
      description: `Deal ${dealId}`,
      expiresAt: Number(payment.expires_at),
      // After paying at the provider's own checkout, the buyer comes back to this deal.
      returnPath: `/deals/${dealId}`,
    }),
    PROVIDER_CALL_MS,
    NO_ANSWER,
  );
  // The provider already has a checkout under this reference: an earlier request whose answer was lost opened it (security
  // audit M4). Chapa refuses a reference used before, even for the same amount (claim C2), and the lost answer held the
  // only address of that checkout, so the buyer could never pay this payment. It is closed on our side and watched, so
  // money paid into it after all is found and sent back, and a new payment with a reference of its own is opened.
  if (!session.ok && session.error.code === "REFERENCE_REUSED") {
    const current = await readOpening(ctx, payment.id);
    // Another copy of this request opened it and recorded where to pay: that is the buyer's.
    if (current?.state === "PENDING") return ok(paymentView(current));
    // Old enough that no request can still be opening it: its answer is lost for good. Once per request.
    if (!replaced && current?.state === "CREATED" && ctx.now() - current.created_at > OPENING_MS) {
      await closeLostCheckout(ctx, payment);
      // Whether this request closed it or another copy had already opened or closed it, what is true now decides.
      return openPayment(ctx, actor, dealId, true);
    }
    // A copy of this request may still be opening it (a double click): its answer decides. The buyer tries again shortly.
    if (current?.state === "CREATED") return err({ code: "PROVIDER_UNAVAILABLE" });
    // Closed meanwhile, by another copy that found its checkout lost or by the deal's end: what is true now decides.
    if (!replaced) return openPayment(ctx, actor, dealId, true);
  }
  if (!session.ok)
    return err(session.error.code === "UNAVAILABLE" ? { code: "PROVIDER_UNAVAILABLE" } : { code: "PROVIDER_REFUSED", reason: session.error.code });

  // 3. Record where the buyer pays. If another copy of this request got here first, this changes nothing.
  const pending = advance("CREATED", "submit");
  const recorded = await ctx.pool.query(
    `UPDATE app.payments SET state = $2, provider_reference = $3, checkout_url = $4, updated_at = ${TS(5)} WHERE id = $1 AND state = 'CREATED' RETURNING 1`,
    [payment.id, pending, session.value.providerReference, session.value.checkoutUrl, ctx.now()],
  );
  if (recorded.rows.length === 1) return ok(paymentView({ ...payment, state: pending, checkout_url: session.value.checkoutUrl }));
  // Not recorded: another copy opened it first, or the payment was closed meanwhile (the deal was cancelled or expired
  // while the provider was opening it). The buyer is given somewhere to pay only while the payment is open.
  const now = await ctx.pool.query(
    `SELECT ${PAYMENT_COLUMNS_JOINED}, d.state AS deal_state FROM app.payments p JOIN app.deals d ON d.id = p.deal_id WHERE p.id = $1`,
    [payment.id],
  );
  const current = now.rows[0] as PaymentRow & { deal_state: DealState };
  return current.state === "PENDING" ? ok(paymentView(current)) : err({ code: "WRONG_STATE", state: current.deal_state });
}

/** A payment as it is now, with when it was made, and the state of its deal. */
async function readOpening(ctx: FundingContext, paymentId: string): Promise<(PaymentRow & { created_at: number }) | undefined> {
  const now = await ctx.pool.query(`SELECT ${PAYMENT_COLUMNS_JOINED}, ${MS("p.created_at")} AS created_at FROM app.payments p WHERE p.id = $1`, [paymentId]);
  const row = now.rows[0] as (PaymentRow & { created_at: string | number }) | undefined;
  return row === undefined ? undefined : { ...row, created_at: Number(row.created_at) };
}

/** Closes a payment whose checkout the provider opened but whose address was lost, if it is still waiting to be opened. */
async function closeLostCheckout(ctx: FundingContext, payment: PaymentRow): Promise<void> {
  const closed = unwrap(transition(paymentMachine, "CREATED", "expire", "system"));
  const now = ctx.now();
  await ctx.pool.query(
    `UPDATE app.payments SET state = $2, reason = 'CHECKOUT_LOST', watch_until = ${TS(4)}, updated_at = ${TS(3)} WHERE id = $1 AND state = 'CREATED'`,
    [payment.id, closed, now, Math.max(now, Number(payment.expires_at)) + LATE_PAYMENT_WATCH_MS],
  );
}

/**
 * Takes in a callback from the provider. A callback with a bad signature is dropped.
 * A genuine one is stored once, however many times it arrives, to be handled by the worker.
 */
export async function receiveProviderCallback(
  ctx: FundingContext,
  rawBody: Uint8Array,
  headers: Headers,
): Promise<{ readonly accepted: boolean; readonly stored: boolean }> {
  const received = receiveCallback(ctx.provider, rawBody, headers);
  if (received.outcome === "rejected") return { accepted: false, stored: false };
  return { accepted: true, stored: await storeCallback(ctx.pool, ctx.provider.code, received.callback, rawBody) };
}

export type Settled =
  /** The exact amount was paid and the holding is now funded. */
  | "funded"
  /** Money was collected but could not be used. It is recorded as owed back, and a person is told. */
  | "unmatched"
  | "failed"
  | "not_yet"
  /** The provider could not be reached. */
  | "retry"
  /** This payment was settled earlier. Nothing was done. */
  | "already_settled"
  /** The provider gave an answer that cannot be right. Nothing was recorded; a person is told. */
  | "anomaly"
  | "unknown";

/**
 * Asks the provider what happened to one payment and records the answer.
 *
 * Safe to run any number of times and from several workers at once: the payment's row lock and
 * the ledger's idempotency key make sure the money is recorded once.
 */
export async function settlePayment(ctx: FundingContext, paymentId: string): Promise<Settled> {
  if (!UUID.test(paymentId)) return "unknown";
  // Only this mode's payments. A payment of the other mode is not this worker's to touch.
  const read = await ctx.pool.query(
    `SELECT ${PAYMENT_COLUMNS_JOINED} FROM app.payments p JOIN app.deals d ON d.id = p.deal_id WHERE p.id = $1 AND d.mode = $2`,
    [paymentId, ctx.mode],
  );
  const payment = read.rows[0] as PaymentRow | undefined;
  if (payment === undefined) return "unknown";
  if (payment.state === "SUCCEEDED") return "already_settled";
  const closed = payment.state === "FAILED" || payment.state === "EXPIRED";

  // Cut off like every provider call, so one slow answer cannot hold a worker; an answer that comes too late is asked for again.
  const outcome = await bounded(confirmCollection(ctx.provider, { reference: payment.id, amount: amountOf(payment) }), PROVIDER_CALL_MS, {
    outcome: "retry",
    error: { code: "UNAVAILABLE" },
  } as const);
  if (outcome.outcome === "not_yet") return closed ? "already_settled" : "not_yet";
  if (outcome.outcome === "retry") {
    // Never heard of: not proof it will never be paid. A request to open it may still have been in flight when it was
    // closed (review of #37), so the watch runs its course.
    if (closed) return "already_settled";
    // The provider has never heard of a payment we have not finished opening: the buyer cannot have paid it.
    return outcome.error.code === "NOT_FOUND" && payment.state === "CREATED" ? "not_yet" : "retry";
  }
  if (closed && outcome.outcome === "failed") {
    await endWatch(ctx, payment.id);
    return "already_settled";
  }

  const settled = await transact(ctx.pool, async (tx): Promise<Result<Settled, never>> => {
    // Deal first, then payment: every writer takes locks in this order.
    const deal = await loadDeal(tx, ctx, payment.deal_id, true);
    const locked = await tx.query("SELECT state FROM app.payments WHERE id = $1 FOR UPDATE", [payment.id]);
    const state = (locked.rows[0] as { state: PaymentState }).state;
    if (deal === null || state === "SUCCEEDED" || (closed && state !== payment.state)) return ok("already_settled");
    const lateSuccess = state === "FAILED" || state === "EXPIRED";
    const toPending: PaymentEvent[] = state === "CREATED" ? ["submit"] : [];
    // Closed on our side since it was read (its deal expired, or its checkout was lost): a failure changes nothing more.
    if (lateSuccess && outcome.outcome === "failed") {
      await tx.query("UPDATE app.payments SET watch_until = NULL WHERE id = $1", [payment.id]);
      return ok("already_settled");
    }

    if (outcome.outcome === "failed") {
      await setPayment(tx, ctx, payment.id, advance(state, ...toPending, outcome.state === "expired" ? "expire" : "fail"));
      return ok("failed");
    }

    // An answer that cannot be right, or money in a currency or for a reference we did not ask for:
    // nothing goes into the ledger. The attempt is closed and a person looks at it with the provider.
    if (outcome.outcome === "invalid" || (outcome.outcome === "mismatch" && outcome.reason !== "AMOUNT")) {
      const reason = outcome.outcome === "invalid" ? `PROVIDER_${outcome.reason}` : `${outcome.reason}_MISMATCH`;
      if (!lateSuccess) await setPayment(tx, ctx, payment.id, advance(state, ...toPending, "fail"), { reason });
      // A person is told once; a payment that was being watched is no longer asked about.
      if (lateSuccess) await tx.query("UPDATE app.payments SET watch_until = NULL WHERE id = $1", [payment.id]);
      await publish(tx, ctx.mode, "payment.attention", { paymentId: payment.id, dealId: deal.id, reason });
      return ok("anomaly");
    }

    const holdings = await tx.query("SELECT state FROM app.holdings WHERE id = $1 FOR UPDATE", [payment.holding_id]);
    const holding = (holdings.rows[0] as { state: string }).state;
    const usable = !lateSuccess && outcome.outcome === "funded" && deal.state === "AGREED" && holding === "UNFUNDED";
    const collected = lateSuccess ? advance(state, "late_success") : advance(state, ...toPending, "confirm");

    let entry: Result<Entry, unknown>;
    if (usable) {
      entry = fundingConfirmed({
        paymentId: payment.id,
        holdingId: payment.holding_id,
        provider: ctx.provider.code,
        paid: outcome.paid,
        providerCharge: outcome.providerCharge,
      });
      await setPayment(tx, ctx, payment.id, collected, { result: "funded" });
      const funded = unwrap(transition(holdingMachine, "UNFUNDED", "full_payment", "system"));
      await tx.query(`UPDATE app.holdings SET state = $2, updated_at = ${TS(3)} WHERE id = $1`, [payment.holding_id, funded, ctx.now()]);
      // A deal becomes active only when every holding it needs is funded.
      const all = await tx.query("SELECT state FROM app.holdings WHERE deal_id = $1 AND state <> 'CLOSED'", [deal.id]);
      if (dealMayActivate(all.rows.map((row) => (row as { state: HoldingState }).state))) {
        const active = unwrap(transition(dealMachine, deal.state, "funded", "system"));
        await tx.query(`UPDATE app.deals SET state = $2, updated_at = ${TS(3)} WHERE id = $1`, [deal.id, active, ctx.now()]);
        await recordEvent(tx, ctx, deal.id, "funded", deal.state, active, "system", "");
      }
    } else {
      const reason = lateSuccess ? "LATE_SUCCESS" : outcome.outcome === "mismatch" ? "AMOUNT_MISMATCH" : "DEAL_NOT_WAITING_FOR_MONEY";
      entry = unmatchedPayment({ paymentId: payment.id, provider: ctx.provider.code, paid: outcome.paid, providerCharge: outcome.providerCharge });
      if (lateSuccess) await tx.query("UPDATE app.payments SET watch_until = NULL WHERE id = $1", [payment.id]);
      await setPayment(tx, ctx, payment.id, collected, { result: "unmatched", reason });
      // The money goes back in full, to the payment it came from. Queued in this transaction, so it is never forgotten.
      await queueReturn(tx, ctx, {
        dealId: deal.id,
        ruleSetVersion: deal.rule_set_version,
        paymentId: payment.id,
        paid: outcome.paid,
        providerCharge: outcome.providerCharge,
        reason,
      });
      // A person is told too: money that could not be used can point to a mistake worth looking at.
      await publish(tx, ctx.mode, "payment.unmatched", { paymentId: payment.id, dealId: deal.id, reason });
    }
    // These entries always balance and only add to a balance, so a refusal would be a bug. unwrap stops loudly.
    unwrap(await post(tx, unwrap(entry)));
    return ok(usable ? "funded" : "unmatched");
  });
  return unwrap(settled);
}

/** The provider has said a watched payment was not paid: it is no longer asked about. */
async function endWatch(ctx: FundingContext, paymentId: string): Promise<void> {
  await ctx.pool.query("UPDATE app.payments SET watch_until = NULL WHERE id = $1 AND watch_until IS NOT NULL", [paymentId]);
}

/**
 * Asks the provider about every payment that is still open, oldest first.
 * This is what finds a payment whose callback was lost. Run it on a schedule.
 */
export async function pollOpenPayments(ctx: FundingContext, limit: number, onError?: (error: unknown) => void): Promise<Record<Settled | "error", number>> {
  const tally: Record<Settled | "error", number> = {
    funded: 0,
    unmatched: 0,
    failed: 0,
    not_yet: 0,
    retry: 0,
    already_settled: 0,
    anomaly: 0,
    unknown: 0,
    error: 0,
  };
  // Each open payment in turn, least recently asked first, so with more than one poll takes none is left out.
  const open = await ctx.pool.query(
    `UPDATE app.payments SET watch_asked_at = clock_timestamp()
      WHERE id IN (
        SELECT p.id FROM app.payments p JOIN app.deals d ON d.id = p.deal_id
         WHERE p.state IN ('CREATED', 'PENDING') AND d.mode = $1
         ORDER BY p.watch_asked_at NULLS FIRST, p.id LIMIT $2 FOR UPDATE OF p SKIP LOCKED)
      RETURNING id`,
    [ctx.mode, limit],
  );
  // Watches whose time is over are ended, so they no longer take room in the watch.
  await ctx.pool.query(
    `UPDATE app.payments p SET watch_until = NULL FROM app.deals d
      WHERE d.id = p.deal_id AND d.mode = $2 AND p.watch_until IS NOT NULL AND p.watch_until <= ${TS(1)}`,
    [ctx.now(), ctx.mode],
  );
  // Payments closed because their deal expired while the provider still showed them in progress, each in turn
  // and with a share of the poll of their own: if one is paid after all, it is found here and sent back (section 4.4).
  const watched = await ctx.pool.query(
    `UPDATE app.payments SET watch_asked_at = clock_timestamp()
      WHERE id IN (
        SELECT p.id FROM app.payments p JOIN app.deals d ON d.id = p.deal_id
         WHERE p.watch_until > ${TS(3)} AND d.mode = $1
         ORDER BY p.watch_asked_at NULLS FIRST, p.id LIMIT $2 FOR UPDATE OF p SKIP LOCKED)
      RETURNING id`,
    [ctx.mode, Math.max(1, Math.ceil(limit / 4)), ctx.now()],
  );
  // One payment that fails to settle must not stop the others from being checked.
  for (const row of [...open.rows, ...watched.rows]) {
    try {
      tally[await settlePayment(ctx, (row as { id: string }).id)] += 1;
    } catch (error) {
      onError?.(error);
      tally.error += 1;
    }
  }
  return tally;
}
