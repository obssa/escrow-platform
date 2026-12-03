import { KEY_POINTS } from "@escrow/domain";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKit, failure, HOUR, START, terms, value } from "../../test/kit.js";
import { type Actor, acceptTerms, confirmKeyPoint, getDeal, proposeDeal } from "../deals/agreement-flow.js";
import { settlePayment, startPayment } from "../deals/funding-flow.js";
import { markDelivered } from "../deals/release-flow.js";
import { allMigrations } from "../platform/migrations.js";
import { verifyWebhook } from "../platform/standard-webhooks.js";
import { createOrganisation } from "./org-flow.js";
import { deliverWebhooks, getDelivery, listDeliveries, nextTryAt, RETRY_SCHEDULE_MS, resendDelivery } from "./webhook-delivery.js";
import { addEndpoint, rotateSecret } from "./webhooks.js";

/** Webhooks sent (R4 step 4; docs/adr/0007-developer-platform.md, section 3). */

let db: TestDatabase;
const kit = createKit(() => db);
const { clock, context, key, person, levels, destinations, sim, hooks } = kit;

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  clock.now = START;
  hooks.sent.length = 0;
  hooks.answer = () => ({ status: 200, excerpt: "ok", retryAfterMs: null });
  // Each test sees only its own deliveries waiting.
  await db.owner.query("UPDATE app.webhook_deliveries SET state = 'failed' WHERE state = 'pending'");
});

async function business(name: string) {
  const owner = person();
  const { id } = value(await createOrganisation(context(), { userId: owner }, { idempotencyKey: key(), name })).response;
  levels.set(id, "L2");
  destinations.set(id, { kind: "bank", institution: "cbe", accountNumber: "20001", accountName: name });
  return { owner, id, as: { userId: owner, organisation: { id, permission: "deals.act" } } as Actor };
}

async function endpoint(shop: { owner: string; id: string }, events: string[], url = "https://hooks.example.com/escrow") {
  return value(await addEndpoint(context(), { userId: shop.owner }, { idempotencyKey: key(), organisationId: shop.id, url, events })).response;
}

/** A deal the organisation sells, agreed by its buyer and paid. */
async function paid(seller: Actor) {
  const buyer = person();
  const deal = value(await proposeDeal(context(), seller, { idempotencyKey: key(), side: "seller", counterpartyId: buyer, terms: terms() })).response;
  const version = value(await getDeal(context(), { userId: buyer }, deal.id)).terms.version;
  for (const point of KEY_POINTS) value(await confirmKeyPoint(context(), { userId: buyer }, { idempotencyKey: key(), dealId: deal.id, point, version }));
  value(await acceptTerms(context(), { userId: buyer }, { idempotencyKey: key(), dealId: deal.id, version }));
  const payment = value(await startPayment(context(), { userId: buyer }, deal.id));
  sim.customerPays(payment.paymentId);
  expect(await settlePayment(context(), payment.paymentId)).toBe("funded");
  sim.takeDueCallbacks();
  return { id: deal.id, buyer };
}

const bodyOf = (sent: { body: string }) => JSON.parse(sent.body) as { type: string; timestamp: string; data: Record<string, unknown> };

describe("webhooks sent", () => {
  it("tells an organisation's endpoint of its deal's moves it asked for, signed, once each", async () => {
    const shop = await business("Told Shop PLC");
    const hook = await endpoint(shop, ["deal.agreed", "deal.funded", "deal.delivered"]);
    const other = await business("Untold Shop PLC");
    await endpoint(other, ["deal.agreed", "deal.funded"]);
    const deal = await paid(shop.as);
    value(await markDelivered(context(), shop.as, { idempotencyKey: key(), dealId: deal.id }));
    // A person's own deal tells nobody.
    await paid({ userId: person() });

    expect(await deliverWebhooks(context(), 50)).toEqual({ sent: 3, delivered: 3, failed: 0 });
    expect(hooks.sent.map((sent) => [sent.url, bodyOf(sent).type, bodyOf(sent).data])).toEqual([
      [hook.endpoint.url, "deal.agreed", { dealId: deal.id, state: "AGREED" }],
      [hook.endpoint.url, "deal.funded", { dealId: deal.id, state: "ACTIVE" }],
      [hook.endpoint.url, "deal.delivered", { dealId: deal.id, state: "DELIVERED" }],
    ]);
    for (const sent of hooks.sent) {
      const headers = {
        id: sent.headers["webhook-id"] ?? "",
        timestamp: sent.headers["webhook-timestamp"] ?? "",
        signature: sent.headers["webhook-signature"] ?? "",
      };
      expect(headers.id).toMatch(/^msg_[0-9a-f-]{36}$/);
      expect(headers.timestamp).toBe(String(Math.floor(START / 1_000)));
      expect(verifyWebhook(hook.secret as string, headers, sent.body, Math.floor(START / 1_000))).toBe(true);
      expect(sent.headers["content-type"]).toBe("application/json");
      expect(bodyOf(sent).timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    }
    // Nothing more to send.
    expect(await deliverWebhooks(context(), 50)).toEqual({ sent: 0, delivered: 0, failed: 0 });
  });

  it("tries again on its schedule, under the same message id, and gives up after the last try", async () => {
    const shop = await business("Flaky Shop PLC");
    const hook = await endpoint(shop, ["deal.agreed"]);
    await paid(shop.as);
    hooks.answer = () => ({ status: 500, excerpt: "broken", retryAfterMs: null });
    expect(await deliverWebhooks(context(), 50)).toEqual({ sent: 1, delivered: 0, failed: 0 });
    const delivery = value(await listDeliveries(context(), { userId: shop.owner }, shop.id, hook.endpoint.id)).deliveries[0];
    expect(delivery).toMatchObject({ state: "pending", attempts: 1, lastStatus: 500, lastError: null });
    expect(delivery?.nextAt).toBeGreaterThanOrEqual(START + RETRY_SCHEDULE_MS[1]);
    expect(delivery?.nextAt).toBeLessThanOrEqual(START + RETRY_SCHEDULE_MS[1] * 1.1);
    // Not before its time.
    expect((await deliverWebhooks(context(), 50)).sent).toBe(0);

    // Every try after, at its time; the last one fails it for good.
    for (let n = 1; n < RETRY_SCHEDULE_MS.length; n += 1) {
      clock.now += 2 * 86_400_000;
      expect((await deliverWebhooks(context(), 50)).sent, `try ${n + 1}`).toBe(1);
    }
    const ids = new Set(hooks.sent.map((sent) => sent.headers["webhook-id"]));
    expect([hooks.sent.length, ids.size]).toEqual([RETRY_SCHEDULE_MS.length, 1]);
    const seen = value(await getDelivery(context(), { userId: shop.owner }, shop.id, delivery?.id as string));
    expect(seen.delivery).toMatchObject({ state: "failed", attempts: RETRY_SCHEDULE_MS.length, lastError: "HTTP_500", nextAt: null });
    expect(seen.attempts.map((a) => [a.n, a.status, a.excerpt])).toEqual(RETRY_SCHEDULE_MS.map((_, n) => [n + 1, 500, "broken"]));

    // Sent again by hand: at once, the same message; received this time.
    hooks.answer = () => ({ status: 200, excerpt: "", retryAfterMs: null });
    expect(
      value(await resendDelivery(context(), { userId: shop.owner }, { idempotencyKey: key(), organisationId: shop.id, deliveryId: delivery?.id as string }))
        .response.state,
    ).toBe("pending");
    expect(await deliverWebhooks(context(), 50)).toEqual({ sent: 1, delivered: 1, failed: 0 });
    expect(hooks.sent.at(-1)?.headers["webhook-id"]).toBe(`msg_${delivery?.id}`);
  });

  it("waits as long as the receiver asks, and as long as there is no answer", () => {
    expect(nextTryAt(START, 1, null, () => 0)).toBe(START + 5_000);
    expect(nextTryAt(START, 1, 60_000, () => 0)).toBe(START + 60_000);
    expect(nextTryAt(START, 2, null, () => 0.999)).toBeLessThan(START + 330_000);
    expect(nextTryAt(START, RETRY_SCHEDULE_MS.length, null)).toBeNull();
  });

  it("switches an endpoint off when its address says it is gone, and sends nothing more to it", async () => {
    const shop = await business("Gone Shop PLC");
    const hook = await endpoint(shop, ["deal.agreed", "deal.funded"]);
    await paid(shop.as);
    hooks.answer = () => ({ status: 410, excerpt: "", retryAfterMs: null });
    expect(await deliverWebhooks(context(), 50)).toEqual({ sent: 2, delivered: 0, failed: 2 });
    expect(hooks.sent).toHaveLength(1);
    const row = (await db.owner.query("SELECT disabled_reason FROM app.webhook_endpoints WHERE id = $1", [hook.endpoint.id])).rows[0];
    expect(row).toEqual({ disabled_reason: "gone" });
    const states = (
      await db.owner.query("SELECT state, last_error FROM app.webhook_deliveries WHERE endpoint_id = $1 ORDER BY made_at, id", [hook.endpoint.id])
    ).rows;
    expect(states).toEqual([
      { state: "failed", last_error: "GONE" },
      { state: "failed", last_error: "ENDPOINT_OFF" },
    ]);
    const events = (await db.owner.query("SELECT by_id FROM app.organisation_events WHERE webhook_id = $1 AND event = 'webhook_disabled'", [hook.endpoint.id]))
      .rows;
    expect(events).toEqual([{ by_id: "system" }]);
    // And it is not sent again by hand either.
    const id = (await db.owner.query("SELECT id FROM app.webhook_deliveries WHERE endpoint_id = $1 LIMIT 1", [hook.endpoint.id])).rows[0] as { id: string };
    expect(failure(await resendDelivery(context(), { userId: shop.owner }, { idempotencyKey: key(), organisationId: shop.id, deliveryId: id.id }))).toEqual({
      code: "NOT_FOUND",
    });
  });

  it("signs with both secrets for a day after a rotation, then with the new one alone", async () => {
    const shop = await business("Rotated Shop PLC");
    const hook = await endpoint(shop, ["deal.agreed"]);
    const rotated = value(
      await rotateSecret(context(), { userId: shop.owner }, { idempotencyKey: key(), organisationId: shop.id, endpointId: hook.endpoint.id }),
    ).response;
    await paid(shop.as);
    await deliverWebhooks(context(), 50);
    const signature = hooks.sent[0]?.headers["webhook-signature"] ?? "";
    expect(signature.split(" ")).toHaveLength(2);
    const headers = { id: hooks.sent[0]?.headers["webhook-id"] ?? "", timestamp: hooks.sent[0]?.headers["webhook-timestamp"] ?? "", signature };
    for (const secret of [hook.secret, rotated.secret])
      expect(verifyWebhook(secret as string, headers, hooks.sent[0]?.body ?? "", Math.floor(START / 1_000))).toBe(true);

    clock.now = START + 25 * HOUR;
    await paid(shop.as);
    await deliverWebhooks(context(), 50);
    expect(hooks.sent.at(-1)?.headers["webhook-signature"]?.split(" ")).toHaveLength(1);
  });

  it("are the organisation's alone to see and send again", async () => {
    const shop = await business("Own Hooks PLC");
    const hook = await endpoint(shop, ["deal.agreed"]);
    await paid(shop.as);
    await deliverWebhooks(context(), 50);
    const delivery = value(await listDeliveries(context(), { userId: shop.owner }, shop.id, hook.endpoint.id)).deliveries[0];
    const other = await business("Other Hooks PLC");
    expect(failure(await getDelivery(context(), { userId: other.owner }, other.id, delivery?.id as string))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await listDeliveries(context(), { userId: other.owner }, other.id, hook.endpoint.id))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await listDeliveries(context(), { userId: other.owner }, shop.id, hook.endpoint.id))).toEqual({ code: "NOT_FOUND" });
    expect(
      failure(
        await resendDelivery(context(), { userId: other.owner }, { idempotencyKey: key(), organisationId: other.id, deliveryId: delivery?.id as string }),
      ),
    ).toEqual({ code: "NOT_FOUND" });
    expect(failure(await listDeliveries(context(), { userId: shop.owner }, shop.id, hook.endpoint.id, { after: "x" }))).toEqual({ code: "INVALID_REQUEST" });
    expect(failure(await getDelivery(context(), { userId: shop.owner }, shop.id, "nope"))).toEqual({ code: "NOT_FOUND" });
    expect(
      failure(await resendDelivery(context(), { userId: shop.owner }, { idempotencyKey: "", organisationId: shop.id, deliveryId: delivery?.id as string })),
    ).toEqual({
      code: "IDEMPOTENCY_KEY_INVALID",
    });
  });
});
