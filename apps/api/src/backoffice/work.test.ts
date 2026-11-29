import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKit, failure, START, value } from "../../test/kit.js";
import type { Staff } from "../http/auth.js";
import { allMigrations } from "../platform/migrations.js";
import { publish } from "../platform/queue.js";
import { handleWork, listWork, topicsFor, WORK_TOPICS } from "./work.js";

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
    const item = await queue("test", "payout.attention", { payoutId: "p9", dealId: "d9", code: "PROVIDER_REFUSED" });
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
