import { ok } from "@escrow/domain";
import { accounts, balanceOf, checkLedger } from "@escrow/ledger";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKit, DAY, HOUR, START, value } from "../../test/kit.js";
import { allMigrations } from "../platform/migrations.js";
import { answerCancelRequest, askToCancel } from "./cancel-agreement-flow.js";
import { approveNotMade, listNotMade, proposeNotMade, refuseNotMade } from "./not-made-flow.js";
import { requeueRefund, sendRefund, settleRefund } from "./refund-flow.js";
import { acceptDelivery, markDelivered, requeuePayout, sendPayout, setPayoutsPaused, settlePayout } from "./release-flow.js";

/**
 * Two people book a payout or refund as never made (security audit, Dec 2026, M2-M3), against a provider as strict as
 * Chapa: it never says it has no record of a transfer or refund, so without this the money stays in transit for good.
 */

let db: TestDatabase;
const kit = createKit(() => db, { behaves: "like_chapa" });
const { sim, clock, context, key, active } = kit;
const ETB = (amount: bigint) => ({ amount, currency: "ETB" as const });
/** Monday 30 Nov 2026, 12:00 in Addis Ababa: inside Chapa's transfer hours. */
const MONDAY_NOON = START + DAY;
const A = "finance_1";
const B = "finance_2";

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
  sim.topUp(ETB(100_000_000n));
});
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  clock.now = MONDAY_NOON;
  Object.assign(sim.faults, { callback: "normal", transfers: "succeed", outages: 0, outageAfterEffect: false, resentRefund: "refused", visibleAfterMs: 0 });
  sim.takeDueCallbacks();
  await setPayoutsPaused(context(), "test", false);
});

const one = async (sql: string, params: unknown[] = []) => (await db.app.query(sql, params)).rows[0];
const current = async (table: "payouts" | "refunds", id: string): Promise<string> =>
  (await one(`SELECT coalesce(retry_reference, id)::text AS reference FROM app.${table} WHERE id = $1`, [id])).reference as string;
/** The request's two minutes are over: the provider can no longer make it (the database's clock, not the test's). */
const quiet = (table: "payouts" | "refunds", id: string) =>
  db.owner.query(`UPDATE app.${table} SET unanswered_at = unanswered_at - interval '1 hour', sender_until = NULL WHERE id = $1`, [id]);

/** A payout whose request never reached the provider, its outcome unknown for over a day. */
async function stuckPayout() {
  const deal = await active();
  value(await markDelivered(context(), { userId: deal.seller }, { idempotencyKey: key(), dealId: deal.deal.id }));
  value(await acceptDelivery(context(), { userId: deal.buyer }, { idempotencyKey: key(), dealId: deal.deal.id }));
  const payoutId = (await one("SELECT id FROM app.payouts WHERE deal_id = $1", [deal.deal.id])).id as string;
  Object.assign(sim.faults, { outages: 1, outageAfterEffect: false });
  expect(await sendPayout(context(), payoutId)).toBe("retry");
  await quiet("payouts", payoutId);
  clock.now += DAY + HOUR;
  return { ...deal, payoutId };
}

/** A refund whose request never reached the provider, its outcome unknown for over a day. */
async function stuckRefund() {
  const deal = await active();
  const asked = value(await askToCancel(context(), { userId: deal.buyer }, { idempotencyKey: key(), dealId: deal.deal.id })).response;
  value(
    await answerCancelRequest(
      context(),
      { userId: deal.seller },
      { idempotencyKey: key(), dealId: deal.deal.id, requestId: asked.cancelRequest?.id as string, agree: true },
    ),
  );
  const refund = await one("SELECT r.id, r.payment_id FROM app.refunds r JOIN app.payments p ON p.id = r.payment_id WHERE p.deal_id = $1", [deal.deal.id]);
  const refundId = refund.id as string;
  Object.assign(sim.faults, { outages: 1, outageAfterEffect: false });
  expect(await sendRefund(context(), refundId)).toBe("retry");
  await quiet("refunds", refundId);
  clock.now += DAY + HOUR;
  return { ...deal, refundId, paymentId: refund.payment_id as string };
}

const propose = (kind: "payout" | "refund", id: string, by = A, idempotencyKey = key()) =>
  proposeNotMade(context(), by, { idempotencyKey, kind, id, evidence: "PROVIDER_DASHBOARD_SHOWS_NONE" });

/** A provider that says the transfer or refund under any reference is on its way. */
const stillOnItsWay = (amount: bigint) => {
  const pending = (reference: string) =>
    Promise.resolve(ok({ reference, providerReference: "p1", state: "pending" as const, amount: ETB(amount), charge: ETB(0n), failureReason: null }));
  return context({ provider: kit.providerLike({ verifyTransfer: pending, verifyRefund: pending }) });
};
const amountOf = async (table: "payouts" | "refunds", id: string): Promise<bigint> =>
  BigInt((await one(`SELECT amount::text AS amount FROM app.${table} WHERE id = $1`, [id])).amount as string);
const history = async (table: "payout" | "refund", id: string) =>
  (await db.app.query(`SELECT event, actor, actor_id, reason FROM app.${table}_events WHERE ${table}_id = $1 ORDER BY id`, [id])).rows;

describe("two people book a payout or refund as never made", () => {
  it("a payout: put forward by one, approved by another; the money is owed to the seller again, and it can be sent again", async () => {
    const { payoutId, holdingId } = await stuckPayout();
    const ruling = value(await propose("payout", payoutId)).response;
    expect(ruling).toMatchObject({ kind: "payout", ownerId: payoutId, state: "OPEN", proposedBy: A, evidence: "PROVIDER_DASHBOARD_SHOWS_NONE" });
    expect((await listNotMade(context())).rulings.map((r) => r.id)).toContain(ruling.id);
    // Nobody approves what they put forward.
    expect(await approveNotMade(context(), A, { idempotencyKey: key(), rulingId: ruling.id })).toEqual({ ok: false, error: { code: "SAME_PERSON" } });
    expect(await balanceOf(db.app, accounts.payoutInTransit(payoutId))).toBeGreaterThan(0n);

    const approved = value(await approveNotMade(context(), B, { idempotencyKey: key(), rulingId: ruling.id })).response;
    expect(approved).toMatchObject({ state: "APPROVED", decidedBy: B });
    expect(await one("SELECT state, attention FROM app.payouts WHERE id = $1", [payoutId])).toEqual({ state: "NEEDS_ATTENTION", attention: "RULED_NOT_MADE" });
    expect(await balanceOf(db.app, accounts.payoutInTransit(payoutId))).toBe(0n);
    expect(await balanceOf(db.app, accounts.sellerPayable(holdingId))).toBeGreaterThan(0n);
    expect(
      await one("SELECT ruled_not_made_at IS NOT NULL AS ruled, watch_until IS NOT NULL AS watched FROM app.transfer_attempts WHERE reference::text = $1", [
        payoutId,
      ]),
    ).toEqual({
      ruled: true,
      watched: true,
    });
    expect((await listNotMade(context())).rulings.map((r) => r.id)).not.toContain(ruling.id);

    // Chapa cannot say the old reference was never made; the ruling is enough to send it again.
    value(await requeuePayout(context(), A, { idempotencyKey: key(), payoutId, reason: "PROVIDER_ISSUE_RESOLVED" }));
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
    sim.processOutgoing();
    expect(await settlePayout(context(), await current("payouts", payoutId))).toBe("confirmed");
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("a refund: the money is owed back again, and it can be sent again", async () => {
    const { refundId, paymentId } = await stuckRefund();
    const ruling = value(await propose("refund", refundId, B)).response;
    value(await approveNotMade(context(), A, { idempotencyKey: key(), rulingId: ruling.id }));
    expect(await one("SELECT state, attention FROM app.refunds WHERE id = $1", [refundId])).toEqual({ state: "NEEDS_ATTENTION", attention: "RULED_NOT_MADE" });
    expect(await balanceOf(db.app, accounts.refundInTransit(refundId))).toBe(0n);
    expect(await balanceOf(db.app, accounts.owedBack(paymentId))).toBeGreaterThan(0n);
    value(await requeueRefund(context(), A, { idempotencyKey: key(), refundId, reason: "PROVIDER_ISSUE_RESOLVED" }));
    expect(await sendRefund(context(), refundId)).toBe("submitted");
    sim.processOutgoing();
    expect(await settleRefund(context(), await current("refunds", refundId))).toBe("confirmed");
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("a repeated approval is answered as before, and books nothing twice", async () => {
    const { payoutId, holdingId } = await stuckPayout();
    const ruling = value(await propose("payout", payoutId)).response;
    const idempotencyKey = key();
    value(await approveNotMade(context(), B, { idempotencyKey, rulingId: ruling.id }));
    const payable = await balanceOf(db.app, accounts.sellerPayable(holdingId));
    expect(value(await approveNotMade(context(), B, { idempotencyKey, rulingId: ruling.id })).replayed).toBe(true);
    expect(await balanceOf(db.app, accounts.sellerPayable(holdingId))).toBe(payable);
  });

  it("a repeated proposal is answered as before, even once the payout has moved on", async () => {
    const { payoutId } = await stuckPayout();
    const idempotencyKey = key();
    const ruling = value(await propose("payout", payoutId, A, idempotencyKey)).response;
    value(await approveNotMade(context(), B, { idempotencyKey: key(), rulingId: ruling.id }));
    const again = value(await propose("payout", payoutId, A, idempotencyKey));
    expect(again.replayed).toBe(true);
    expect(again.response.id).toBe(ruling.id);
  });

  it("each step is kept in the payout's own history, with the person and the evidence", async () => {
    const { payoutId } = await stuckPayout();
    const ruling = value(await propose("payout", payoutId)).response;
    value(await approveNotMade(context(), B, { idempotencyKey: key(), rulingId: ruling.id }));
    expect((await history("payout", payoutId)).slice(-4)).toEqual([
      { event: "propose_not_made", actor: "operator", actor_id: A, reason: "PROVIDER_DASHBOARD_SHOWS_NONE" },
      { event: "approve_not_made", actor: "operator", actor_id: B, reason: "PROVIDER_DASHBOARD_SHOWS_NONE" },
      { event: "fail", actor: "system", actor_id: "", reason: null },
      { event: "give_up", actor: "system", actor_id: "", reason: null },
    ]);
  });

  it("and in the refund's, turned down too", async () => {
    const { refundId } = await stuckRefund();
    const ruling = value(await propose("refund", refundId)).response;
    value(await refuseNotMade(context(), B, { idempotencyKey: key(), rulingId: ruling.id }));
    expect((await history("refund", refundId)).slice(-2)).toEqual([
      { event: "propose_not_made", actor: "operator", actor_id: A, reason: "PROVIDER_DASHBOARD_SHOWS_NONE" },
      { event: "refuse_not_made", actor: "operator", actor_id: B, reason: "PROVIDER_DASHBOARD_SHOWS_NONE" },
    ]);
  });
});

describe("after a ruling, the provider still has the last word (review of #207)", () => {
  it("a payout the provider says is on its way is not sent again, whether the requeue or the poll hears it first", async () => {
    const { payoutId } = await stuckPayout();
    const ruling = value(await propose("payout", payoutId)).response;
    value(await approveNotMade(context(), B, { idempotencyKey: key(), rulingId: ruling.id }));
    const pending = stillOnItsWay(await amountOf("payouts", payoutId));
    expect(await requeuePayout(pending, A, { idempotencyKey: key(), payoutId, reason: "PROVIDER_ISSUE_RESOLVED" })).toEqual({
      ok: false,
      error: { code: "PROVIDER_STILL_HAS_IT" },
    });
    // The poll hears it: recorded, so once the provider falls silent again its silence no longer counts as "not made".
    await settlePayout(pending, payoutId);
    expect(await one("SELECT provider_has_it_at IS NOT NULL AS had FROM app.transfer_attempts WHERE reference::text = $1", [payoutId])).toEqual({ had: true });
    expect(await requeuePayout(context(), A, { idempotencyKey: key(), payoutId, reason: "PROVIDER_ISSUE_RESOLVED" })).toEqual({
      ok: false,
      error: { code: "PROVIDER_UNAVAILABLE" },
    });
    expect(await one("SELECT state FROM app.payouts WHERE id = $1", [payoutId])).toEqual({ state: "NEEDS_ATTENTION" });
  });

  it("a refund the provider says is on its way is not sent again either", async () => {
    const { refundId } = await stuckRefund();
    const ruling = value(await propose("refund", refundId)).response;
    value(await approveNotMade(context(), B, { idempotencyKey: key(), rulingId: ruling.id }));
    const pending = stillOnItsWay(await amountOf("refunds", refundId));
    expect(await requeueRefund(pending, A, { idempotencyKey: key(), refundId, reason: "PROVIDER_ISSUE_RESOLVED" })).toEqual({
      ok: false,
      error: { code: "PROVIDER_STILL_HAS_IT" },
    });
    await settleRefund(pending, refundId);
    expect(await requeueRefund(context(), A, { idempotencyKey: key(), refundId, reason: "PROVIDER_ISSUE_RESOLVED" })).toEqual({
      ok: false,
      error: { code: "PROVIDER_UNAVAILABLE" },
    });
  });
});

describe("what cannot be ruled never made", () => {
  it("one whose outcome has been unknown for less than a day", async () => {
    const { payoutId } = await stuckPayout();
    clock.now -= 2 * HOUR;
    expect(await propose("payout", payoutId)).toEqual({ ok: false, error: { code: "TOO_EARLY" } });
  });

  it("one sent again within the day: the day counts from the last request", async () => {
    const { payoutId } = await stuckPayout();
    Object.assign(sim.faults, { outages: 1, outageAfterEffect: false });
    expect(await sendPayout(context(), payoutId)).toBe("retry");
    await quiet("payouts", payoutId);
    clock.now += 2 * HOUR;
    expect(await propose("payout", payoutId)).toEqual({ ok: false, error: { code: "TOO_EARLY" } });
    clock.now += DAY;
    value(await propose("payout", payoutId));
  });

  it("one whose request may still be on its way", async () => {
    const { payoutId } = await stuckPayout();
    await db.owner.query("UPDATE app.payouts SET unanswered_at = now() WHERE id = $1", [payoutId]);
    expect(await propose("payout", payoutId)).toEqual({ ok: false, error: { code: "REQUEST_MAY_STILL_ARRIVE" } });
  });

  it("one the provider once said it holds: only its reported failure says it was not made", async () => {
    const { payoutId } = await stuckPayout();
    await db.owner.query("UPDATE app.transfer_attempts SET provider_has_it_at = now() WHERE reference::text = $1", [payoutId]);
    expect(await propose("payout", payoutId)).toEqual({ ok: false, error: { code: "PROVIDER_HAD_IT" } });
  });

  it("one not sent, or already settled", async () => {
    const deal = await active();
    value(await markDelivered(context(), { userId: deal.seller }, { idempotencyKey: key(), dealId: deal.deal.id }));
    value(await acceptDelivery(context(), { userId: deal.buyer }, { idempotencyKey: key(), dealId: deal.deal.id }));
    const payoutId = (await one("SELECT id FROM app.payouts WHERE deal_id = $1", [deal.deal.id])).id as string;
    expect(await propose("payout", payoutId)).toEqual({ ok: false, error: { code: "NOT_UNKNOWN" } });
    expect(await propose("payout", "01900000-0000-7000-8000-000000000000")).toEqual({ ok: false, error: { code: "NOT_FOUND" } });
  });

  it("one with a ruling already waiting", async () => {
    const { payoutId } = await stuckPayout();
    value(await propose("payout", payoutId));
    expect(await propose("payout", payoutId, B)).toEqual({ ok: false, error: { code: "RULING_OPEN" } });
  });

  it("one the provider, asked once more, says it has: nothing is booked", async () => {
    const { payoutId } = await stuckPayout();
    const ruling = value(await propose("payout", payoutId)).response;
    const shows = context({
      provider: kit.providerLike({
        verifyTransfer: (reference) =>
          Promise.resolve(ok({ reference, providerReference: "p1", state: "pending" as const, amount: ETB(97_700n), charge: ETB(0n), failureReason: null })),
      }),
    });
    expect(await approveNotMade(shows, B, { idempotencyKey: key(), rulingId: ruling.id })).toEqual({ ok: false, error: { code: "PROVIDER_STILL_HAS_IT" } });
    expect(await one("SELECT state FROM app.payouts WHERE id = $1", [payoutId])).toEqual({ state: "SUBMITTED" });
    expect(await one("SELECT state FROM app.not_made_rulings WHERE id = $1", [ruling.id])).toEqual({ state: "OPEN" });
  });

  it("nothing more is sent while a ruling waits, so the attempt ruled on stays the one booked", async () => {
    const { payoutId, refundId } = { ...(await stuckPayout()), ...(await stuckRefund()) };
    const payoutRuling = value(await propose("payout", payoutId)).response;
    const refundRuling = value(await propose("refund", refundId)).response;
    const requests = await one("SELECT requests FROM app.payouts WHERE id = $1", [payoutId]);
    expect(await sendPayout(context(), payoutId)).toBe("held");
    expect(await sendRefund(context(), refundId)).toBe("held");
    expect(await one("SELECT requests FROM app.payouts WHERE id = $1", [payoutId])).toEqual(requests);
    value(await approveNotMade(context(), B, { idempotencyKey: key(), rulingId: payoutRuling.id }));
    // Turned down: sending resumes.
    value(await refuseNotMade(context(), B, { idempotencyKey: key(), rulingId: refundRuling.id }));
    expect(await sendRefund(context(), refundId)).not.toBe("held");
  });

  it("one the provider, asked once more, reports failed: its own handling books that, not a ruling", async () => {
    const { payoutId } = await stuckPayout();
    const ruling = value(await propose("payout", payoutId)).response;
    const amount = await amountOf("payouts", payoutId);
    const failed = context({
      provider: kit.providerLike({
        verifyTransfer: (reference) =>
          Promise.resolve(ok({ reference, providerReference: "p1", state: "failed" as const, amount: ETB(amount), charge: ETB(0n), failureReason: "x" })),
      }),
    });
    expect(await approveNotMade(failed, B, { idempotencyKey: key(), rulingId: ruling.id })).toEqual({ ok: false, error: { code: "PROVIDER_ANSWERED" } });
    expect(await one("SELECT state FROM app.payouts WHERE id = $1", [payoutId])).toEqual({ state: "SUBMITTED" });
  });

  it("one that moved on after it was put forward", async () => {
    const { payoutId } = await stuckPayout();
    const ruling = value(await propose("payout", payoutId)).response;
    await db.owner.query("UPDATE app.payouts SET state = 'NEEDS_ATTENTION' WHERE id = $1", [payoutId]);
    expect(await approveNotMade(context(), B, { idempotencyKey: key(), rulingId: ruling.id })).toEqual({ ok: false, error: { code: "NOT_UNKNOWN" } });
  });

  it("a request without a usable key, or naming nothing", async () => {
    const bad = { idempotencyKey: "has a space" };
    const none = "not-a-uuid";
    expect(await proposeNotMade(context(), A, { ...bad, kind: "payout", id: none, evidence: "PROVIDER_DASHBOARD_SHOWS_NONE" })).toEqual({
      ok: false,
      error: { code: "IDEMPOTENCY_KEY_INVALID" },
    });
    expect(await approveNotMade(context(), A, { ...bad, rulingId: none })).toEqual({ ok: false, error: { code: "IDEMPOTENCY_KEY_INVALID" } });
    expect(await refuseNotMade(context(), A, { ...bad, rulingId: none })).toEqual({ ok: false, error: { code: "IDEMPOTENCY_KEY_INVALID" } });
    expect(await propose("payout", none)).toEqual({ ok: false, error: { code: "NOT_FOUND" } });
    expect(await approveNotMade(context(), A, { idempotencyKey: key(), rulingId: none })).toEqual({ ok: false, error: { code: "NOT_FOUND" } });
  });

  it("one sent again since it was put forward", async () => {
    const { payoutId } = await stuckPayout();
    const ruling = value(await propose("payout", payoutId)).response;
    // A request that went out just before the ruling was put forward, its worker slower than the person.
    await db.owner.query("UPDATE app.payouts SET requests = requests + 1 WHERE id = $1", [payoutId]);
    expect(await approveNotMade(context(), B, { idempotencyKey: key(), rulingId: ruling.id })).toEqual({ ok: false, error: { code: "CHANGED_MEANWHILE" } });
    expect(await one("SELECT state FROM app.payouts WHERE id = $1", [payoutId])).toEqual({ state: "SUBMITTED" });
  });
});

describe("a ruling's own life", () => {
  it("lapses after a day unapproved; a new one may then be put forward", async () => {
    const { payoutId } = await stuckPayout();
    const ruling = value(await propose("payout", payoutId)).response;
    clock.now += DAY;
    expect(await approveNotMade(context(), B, { idempotencyKey: key(), rulingId: ruling.id })).toEqual({ ok: false, error: { code: "CHANGE_CLOSED" } });
    expect((await listNotMade(context())).rulings.map((r) => r.id)).not.toContain(ruling.id);
    const again = value(await propose("payout", payoutId, B)).response;
    expect(await one("SELECT state FROM app.not_made_rulings WHERE id = $1", [ruling.id])).toEqual({ state: "LAPSED" });
    value(await approveNotMade(context(), A, { idempotencyKey: key(), rulingId: again.id }));
  });

  it("turned down, or withdrawn by whoever put it forward, books nothing and cannot then be approved", async () => {
    const { payoutId } = await stuckPayout();
    const ruling = value(await propose("payout", payoutId)).response;
    expect(value(await refuseNotMade(context(), A, { idempotencyKey: key(), rulingId: ruling.id })).response).toMatchObject({ state: "REFUSED", decidedBy: A });
    expect(await approveNotMade(context(), B, { idempotencyKey: key(), rulingId: ruling.id })).toEqual({ ok: false, error: { code: "CHANGE_CLOSED" } });
    expect(await one("SELECT state FROM app.payouts WHERE id = $1", [payoutId])).toEqual({ state: "SUBMITTED" });
  });

  it("is decided once, and what was put forward never changes, whoever writes", async () => {
    const { payoutId } = await stuckPayout();
    const ruling = value(await propose("payout", payoutId)).response;
    await expect(db.owner.query("UPDATE app.not_made_rulings SET evidence = 'PROVIDER_SUPPORT_CONFIRMED_NONE' WHERE id = $1", [ruling.id])).rejects.toThrow(
      /decided once/,
    );
    await expect(
      db.owner.query("UPDATE app.not_made_rulings SET state = 'APPROVED', decided_by = proposed_by, decided_at = now() WHERE id = $1", [ruling.id]),
    ).rejects.toThrow(/check constraint/);
    value(await approveNotMade(context(), B, { idempotencyKey: key(), rulingId: ruling.id }));
    await expect(db.owner.query("UPDATE app.not_made_rulings SET state = 'REFUSED' WHERE id = $1", [ruling.id])).rejects.toThrow(/decided once/);
    await expect(db.owner.query("DELETE FROM app.not_made_rulings WHERE id = $1", [ruling.id])).rejects.toThrow(/decided once/);
    await expect(db.owner.query("UPDATE app.transfer_attempts SET ruled_not_made_at = NULL WHERE reference::text = $1", [payoutId])).rejects.toThrow(
      /set once/,
    );
  });
});
