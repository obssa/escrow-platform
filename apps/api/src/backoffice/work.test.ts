import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKit, failure, START, value } from "../../test/kit.js";
import { HANDOVER_CODES } from "../deals/handover-flow.js";
import { acceptDelivery, approvePayout, markDelivered } from "../deals/release-flow.js";
import type { Staff } from "../http/auth.js";
import { allMigrations } from "../platform/migrations.js";
import { forgetCallbackBodies, publish, storeCallback } from "../platform/queue.js";
import { HANDOVER_CODE_LIMIT, handleWork, listWork, retrySetAside, topicsFor, WORK_TOPICS } from "./work.js";

/** The back office's work queue (R2 step 8): messages for people, by role, each handled once with a note. */

let db: TestDatabase;
const kit = createKit(() => db);
const { context, key } = kit;
const finance: Staff = { staffId: "finance_1", role: "finance" };
const handler: Staff = { staffId: "handler_1", role: "dispute_handler" };

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
});
afterAll(async () => {
  await db.close();
});

const queue = (mode: "test" | "live", topic: string, payload: Record<string, string>) => publish(db.app, mode, topic, payload);

describe("the work queue", () => {
  it("each role sees only the messages it handles, of its mode, oldest first; nothing for the worker or for customers", async () => {
    const approval = await queue("test", "payout.approval_needed", { payoutId: "p1", dealId: "d1" });
    const review = await queue("test", "dispute.review_needed", { disputeId: "x1", dealId: "d2" });
    const unmatched = await queue("test", "payment.unmatched", { paymentId: "m1", dealId: "d3" });
    await queue("live", "payout.approval_needed", { payoutId: "p2", dealId: "d4" });
    await queue("test", "payout.send", { payoutId: "p3", dealId: "d5" });
    await queue("test", "deal.cancelled", { dealId: "d6", by: "buyer" });

    const seen = (await listWork(context(), finance, 50)).items;
    expect(seen.map((item) => item.id)).toEqual([approval, unmatched]);
    expect(seen[0]).toMatchObject({ topic: "payout.approval_needed", payload: { payoutId: "p1", dealId: "d1" } });
    expect(typeof seen[0]?.createdAt).toBe("number");
    expect((await listWork(context(), handler, 50)).items.map((item) => item.id)).toEqual([review]);
    expect((await listWork(context({ mode: "live" }), finance, 50)).items).toHaveLength(1);
    expect((await listWork(context(), { staffId: "id_1", role: "identity_reviewer" }, 50)).items).toEqual([]);
    expect((await listWork(context(), finance, 1)).items).toHaveLength(1);
    // Every role's topics are ones the table names.
    expect(topicsFor("administrator")).toEqual(Object.keys(WORK_TOPICS));
  });

  it("an item is handled once, by a role that handles it, with a note; who and why is kept", async () => {
    clockAt(START + 1_000);
    const item = await queue("test", "payout.attention", { payoutId: crypto.randomUUID(), dealId: "d9", code: "PROVIDER_REFUSED" });
    expect(failure(await handleWork(context(), handler, { idempotencyKey: key(), workId: item, note: "Not mine." }))).toEqual({ code: "NOT_FOUND" });
    const request = key();
    const handled = value(await handleWork(context(), finance, { idempotencyKey: request, workId: item, note: "  Asked the provider; requeued.  " }));
    expect(handled.response).toEqual({ id: item, handledBy: "finance_1", at: START + 1_000 });
    expect(value(await handleWork(context(), finance, { idempotencyKey: request, workId: item, note: "Asked the provider; requeued." })).replayed).toBe(true);
    expect(failure(await handleWork(context(), finance, { idempotencyKey: key(), workId: item, note: "Again." }))).toEqual({ code: "ALREADY_HANDLED" });
    expect(await db.app.query("SELECT staff_id, staff_role, note FROM app.work_handled WHERE outbox_id = $1", [item]).then((r) => r.rows)).toEqual([
      { staff_id: "finance_1", staff_role: "finance", note: "Asked the provider; requeued." },
    ]);
    expect((await listWork(context(), finance, 50)).items.map((i) => i.id)).not.toContain(item);
    expect(failure(await handleWork(context(), finance, { idempotencyKey: key(), workId: "not-an-id", note: "x" }))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await handleWork(context(), finance, { idempotencyKey: "", workId: item, note: "x" }))).toEqual({ code: "IDEMPOTENCY_KEY_INVALID" });
    expect(failure(await handleWork(context({ mode: "live" }), finance, { idempotencyKey: key(), workId: item, note: "x" }))).toEqual({ code: "NOT_FOUND" });
  });
});

function clockAt(now: number): void {
  kit.clock.now = now;
}

describe("review of #50: the queue never loses a live signal", () => {
  const admin: Staff = { staffId: "admin_1", role: "administrator" };

  it("a payout waiting for approval cannot be marked handled; approving it closes its item", async () => {
    kit.clock.now = START + 2_000;
    const deal = await kit.active({ price: { amount: "15000000", currency: "ETB" } });
    value(await markDelivered(context(), { userId: deal.seller }, { idempotencyKey: key(), dealId: deal.deal.id }));
    value(await acceptDelivery(context(), { userId: deal.buyer }, { idempotencyKey: key(), dealId: deal.deal.id }));
    const payoutId = (await db.app.query("SELECT id FROM app.payouts WHERE deal_id = $1", [deal.deal.id])).rows[0].id as string;
    const item = (await listWork(context(), finance, 200)).items.find((i) => (i.payload as { payoutId?: string }).payoutId === payoutId);
    expect(item?.topic).toBe("payout.approval_needed");
    expect(failure(await handleWork(context(), finance, { idempotencyKey: key(), workId: item?.id as string, note: "Will look later." }))).toEqual({
      code: "STILL_OPEN",
    });
    value(await approvePayout(context(), "finance_2", { idempotencyKey: key(), payoutId }));
    expect((await listWork(context(), finance, 200)).items.some((i) => i.id === item?.id)).toBe(false);
    expect((await db.app.query("SELECT staff_id, staff_role, note FROM app.work_handled WHERE outbox_id = $1", [item?.id])).rows).toEqual([
      { staff_id: "finance_2", staff_role: "by_action", note: "Approved the payout." },
    ]);
  });

  it("a callback set aside for a person keeps its bytes past 30 days, so a retry still works (review of #200)", async () => {
    await storeCallback(db.app, "kept", { eventId: "evt_kept", kind: "collection", reference: "pay_kept" }, new TextEncoder().encode("{}"));
    const row = (await db.app.query("SELECT id FROM app.inbox WHERE provider = 'kept'")).rows[0].id as string;
    // Set aside as setAside() does it, long ago.
    await db.owner.query("UPDATE app.inbox SET done_at = now() - interval '40 days', dead_at = now() - interval '40 days', last_error = 'BOOM' WHERE id = $1", [
      row,
    ]);
    expect(await forgetCallbackBodies(db.app, Date.now(), 1_000)).toBe(0);
    const alert = await queue("test", "worker.set_aside", { queue: "inbox", rowId: row, code: "BOOM" });
    value(await retrySetAside(context(), finance, { idempotencyKey: key(), workId: alert }));
    expect((await db.app.query("SELECT done_at, dead_at, raw_body IS NOT NULL AS kept FROM app.inbox WHERE id = $1", [row])).rows[0]).toEqual({
      done_at: null,
      dead_at: null,
      kept: true,
    });
  });

  it("work the worker set aside is seen, cannot be dismissed, and is put back for the worker by a retry", async () => {
    const row = await queue("test", "payout.send", { payoutId: "p-dead", dealId: "d-dead" });
    await db.owner.query("UPDATE app.outbox SET done_at = now(), dead_at = now(), failures = 12, last_error = 'BOOM' WHERE id = $1", [row]);
    const alert = await queue("test", "worker.set_aside", { queue: "outbox", rowId: row, code: "BOOM" });
    for (const who of [admin, finance]) expect((await listWork(context(), who, 200)).items.map((i) => i.id)).toContain(alert);
    expect(failure(await handleWork(context(), finance, { idempotencyKey: key(), workId: alert, note: "Seen." }))).toEqual({ code: "STILL_OPEN" });
    expect(value(await retrySetAside(context(), finance, { idempotencyKey: key(), workId: alert })).response.handledBy).toBe("finance_1");
    expect((await db.app.query("SELECT done_at, dead_at, failures FROM app.outbox WHERE id = $1", [row])).rows[0]).toEqual({
      done_at: null,
      dead_at: null,
      failures: 0,
    });
    expect(failure(await retrySetAside(context(), finance, { idempotencyKey: key(), workId: alert }))).toEqual({ code: "ALREADY_HANDLED" });
    // Only set-aside work is retried, by a role that handles it, of its mode.
    const other = await queue("test", "payment.unmatched", { paymentId: "m2", dealId: "d2" });
    expect(failure(await retrySetAside(context(), finance, { idempotencyKey: key(), workId: other }))).toEqual({ code: "NOT_RETRYABLE" });
    expect(failure(await retrySetAside(context(), handler, { idempotencyKey: key(), workId: alert }))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await retrySetAside(context({ mode: "live" }), finance, { idempotencyKey: key(), workId: alert }))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await retrySetAside(context(), finance, { idempotencyKey: key(), workId: "nope" }))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await retrySetAside(context(), finance, { idempotencyKey: "", workId: alert }))).toEqual({ code: "IDEMPOTENCY_KEY_INVALID" });
    // A set-aside alert whose row is no longer set aside (the worker has it back) cannot be retried, but can be marked handled.
    const stale = await queue("test", "worker.set_aside", { queue: "outbox", rowId: row, code: "BOOM" });
    expect(failure(await retrySetAside(context(), finance, { idempotencyKey: key(), workId: stale }))).toEqual({ code: "NOT_RETRYABLE" });
    value(await handleWork(context(), finance, { idempotencyKey: key(), workId: stale, note: "Already back in the queue." }));
  });

  it("a payout that went through after all leaves no open item; a hold always does (review of #52)", async () => {
    const deal = await kit.active();
    value(await markDelivered(context(), { userId: deal.seller }, { idempotencyKey: key(), dealId: deal.deal.id }));
    value(await acceptDelivery(context(), { userId: deal.buyer }, { idempotencyKey: key(), dealId: deal.deal.id }));
    const payoutId = (await db.app.query("SELECT id FROM app.payouts WHERE deal_id = $1", [deal.deal.id])).rows[0].id as string;
    const item = await queue("test", "payout.attention", { payoutId, dealId: deal.deal.id, code: "NO_DESTINATION" });
    await db.owner.query("UPDATE app.payouts SET attention = 'NO_DESTINATION' WHERE id = $1", [payoutId]);
    expect(failure(await handleWork(context(), finance, { idempotencyKey: key(), workId: item, note: "x" }))).toEqual({ code: "STILL_OPEN" });
    await db.owner.query("UPDATE app.payouts SET state = 'CONFIRMED' WHERE id = $1", [payoutId]);
    await db.owner.query("UPDATE app.payouts SET hold = 'PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE', hold_reference = id, held_at = now() WHERE id = $1", [
      payoutId,
    ]);
    expect(failure(await handleWork(context(), finance, { idempotencyKey: key(), workId: item, note: "x" }))).toEqual({ code: "STILL_OPEN" });
    await db.owner.query("UPDATE app.payouts SET hold = NULL, hold_reference = NULL, held_at = NULL WHERE id = $1", [payoutId]);
    value(await handleWork(context(), finance, { idempotencyKey: key(), workId: item, note: "Paid in the end." }));
  });

  it("a deal referred to a person while being checked stays open until it moves on; support and compliance see it", async () => {
    const deal = await kit.active();
    value(await markDelivered(context(), { userId: deal.seller }, { idempotencyKey: key(), dealId: deal.deal.id }));
    await db.owner.query("UPDATE app.deals SET auto_release_checked_at = now() WHERE id = $1", [deal.deal.id]);
    const item = await queue("test", "deal.review_needed", { dealId: deal.deal.id });
    const support: Staff = { staffId: "support_1", role: "support" };
    expect(topicsFor("support")).toContain("deal.review_needed");
    expect(topicsFor("compliance")).toContain("deal.review_needed");
    expect(failure(await handleWork(context(), support, { idempotencyKey: key(), workId: item, note: "Called them." }))).toEqual({ code: "STILL_OPEN" });
    value(await acceptDelivery(context(), { userId: deal.buyer }, { idempotencyKey: key(), dealId: deal.deal.id }));
    value(await handleWork(context(), support, { idempotencyKey: key(), workId: item, note: "The buyer accepted." }));
    const list = await listWork(context(), admin, 1);
    expect(list.items).toHaveLength(1);
    expect(list.open).toBeGreaterThan(1);
  });
});

describe("review of #53 and #54: a held-up deal stays open for each reason", () => {
  const support: Staff = { staffId: "support_2", role: "support" };

  it("stuck before expiry, or out of handover codes, it cannot be marked handled while that lasts", async () => {
    expect(HANDOVER_CODE_LIMIT).toBe(HANDOVER_CODES);
    const stuck = await kit.agreed();
    await db.owner.query("UPDATE app.deals SET expiry_flagged_at = now() WHERE id = $1", [stuck.deal.id]);
    const stuckItem = await queue("test", "deal.review_needed", { dealId: stuck.deal.id });
    expect(failure(await handleWork(context(), support, { idempotencyKey: key(), workId: stuckItem, note: "Told them to wait." }))).toEqual({
      code: "STILL_OPEN",
    });
    await db.owner.query("UPDATE app.deals SET state = 'EXPIRED' WHERE id = $1", [stuck.deal.id]);
    value(await handleWork(context(), support, { idempotencyKey: key(), workId: stuckItem, note: "It expired." }));

    const codes = await kit.active();
    await db.owner.query("INSERT INTO app.handover_codes (deal_id, code_hash, issued_at, issued_count) VALUES ($1, $2, now(), $3)", [
      codes.deal.id,
      "a".repeat(64),
      HANDOVER_CODES,
    ]);
    const codesItem = await queue("test", "deal.review_needed", { dealId: codes.deal.id });
    expect(failure(await handleWork(context(), support, { idempotencyKey: key(), workId: codesItem, note: "x" }))).toEqual({ code: "STILL_OPEN" });
    // Once the deal is no longer waiting for the handover, the codes no longer hold it up.
    await db.owner.query("UPDATE app.deals SET state = 'COMPLETED' WHERE id = $1", [codes.deal.id]);
    value(await handleWork(context(), support, { idempotencyKey: key(), workId: codesItem, note: "Handed over in the end." }));
  });

  it("review of #55-#57: one code short of the limit does not hold the item open (the count is checked, not only the row)", async () => {
    const fewer = await kit.active();
    await db.owner.query("INSERT INTO app.handover_codes (deal_id, code_hash, issued_at, issued_count) VALUES ($1, $2, now(), $3)", [
      fewer.deal.id,
      "b".repeat(64),
      HANDOVER_CODES - 1,
    ]);
    const item = await queue("test", "deal.review_needed", { dealId: fewer.deal.id });
    value(await handleWork(context(), support, { idempotencyKey: key(), workId: item, note: "Still has a code left." }));
  });
});
