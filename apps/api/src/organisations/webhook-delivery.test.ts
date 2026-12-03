import { KEY_POINTS } from "@escrow/domain";
import { freshDatabase, sqlStateOf, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKit, failure, HOUR, START, terms, value } from "../../test/kit.js";
import { type Actor, acceptTerms, confirmKeyPoint, getDeal, proposeDeal } from "../deals/agreement-flow.js";
import { cancelDeal } from "../deals/cancel-flow.js";
import { openDispute } from "../deals/dispute-flow.js";
import { settlePayment, startPayment } from "../deals/funding-flow.js";
import { acceptDelivery, markDelivered, sendPayout } from "../deals/release-flow.js";
import { allMigrations } from "../platform/migrations.js";
import { verifyWebhook } from "../platform/standard-webhooks.js";
import { createOrganisation } from "./org-flow.js";
import {
  DELIVERY_LIMITS,
  deliverWebhooks,
  forgetOldExcerpts,
  getDelivery,
  listDeliveries,
  nextTryAt,
  RETRY_SCHEDULE_MS,
  resendDelivery,
} from "./webhook-delivery.js";
import { addEndpoint, openSecret, rotateSecret } from "./webhooks.js";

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
    // A deal the owner makes as a person, not for the organisation, tells the organisation's endpoint nothing.
    await paid({ userId: shop.owner });

    expect(await deliverWebhooks(context(), 50)).toEqual({ sent: 3, delivered: 3, failed: 0 });
    // Sent eight at a time, so in any order.
    const order = ["deal.agreed", "deal.funded", "deal.delivered"];
    const told = hooks.sent
      .map((sent) => [sent.url, bodyOf(sent).type, bodyOf(sent).data])
      .sort((a, b) => order.indexOf(a[1] as string) - order.indexOf(b[1] as string));
    expect(told).toEqual([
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
    // Both may be on their way at once; none is sent after the address said it is gone.
    expect(hooks.sent.length).toBeGreaterThanOrEqual(1);
    const row = (await db.owner.query("SELECT disabled_reason FROM app.webhook_endpoints WHERE id = $1", [hook.endpoint.id])).rows[0];
    expect(row).toEqual({ disabled_reason: "gone" });
    const states = (
      await db.owner.query("SELECT state, last_error FROM app.webhook_deliveries WHERE endpoint_id = $1 ORDER BY made_at, id", [hook.endpoint.id])
    ).rows;
    expect(states.map((row) => (row as { state: string }).state)).toEqual(["failed", "failed"]);
    expect(states.map((row) => (row as { last_error: string }).last_error)).toContain("GONE");
    for (const row of states) expect(["GONE", "ENDPOINT_OFF"]).toContain((row as { last_error: string }).last_error);
    // Later ones are not sent at all.
    await paid(shop.as);
    const before = hooks.sent.length;
    await deliverWebhooks(context(), 50);
    expect(hooks.sent.length).toBe(before);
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

describe("webhooks sent, after the sixty-sixth review", () => {
  it("tell of every move asked for: released, a payout sent, cancelled, disputed", async () => {
    const shop = await business("Every Move PLC");
    await endpoint(shop, ["deal.released", "payout.sent", "deal.cancelled", "deal.disputed"]);
    const released = await paid(shop.as);
    value(await markDelivered(context(), shop.as, { idempotencyKey: key(), dealId: released.id }));
    value(await acceptDelivery(context(), { userId: released.buyer }, { idempotencyKey: key(), dealId: released.id }));
    const payout = (await db.app.query("SELECT id FROM app.payouts WHERE deal_id = $1", [released.id])).rows[0] as { id: string };
    clock.now = START + 25 * HOUR;
    expect(await sendPayout(context(), payout.id)).toBe("submitted");
    clock.now = START;
    const disputed = await paid(shop.as);
    value(await markDelivered(context(), shop.as, { idempotencyKey: key(), dealId: disputed.id }));
    value(
      await openDispute(
        context(),
        { userId: disputed.buyer },
        { idempotencyKey: key(), dealId: disputed.id, reason: "NOT_AS_DESCRIBED", subject: { point: 1 }, statement: "The screen is cracked." },
      ),
    );
    const cancelled = value(
      await proposeDeal(context(), shop.as, { idempotencyKey: key(), side: "seller", counterpartyId: person(), terms: terms() }),
    ).response;
    value(await cancelDeal(context(), shop.as, { idempotencyKey: key(), dealId: cancelled.id }));

    clock.now = START + 26 * HOUR;
    await deliverWebhooks(context(), 50);
    clock.now = START;
    const told = hooks.sent.map((sent) => [bodyOf(sent).type, bodyOf(sent).data["dealId"]]);
    expect(told).toEqual(
      expect.arrayContaining([
        ["deal.released", released.id],
        ["payout.sent", released.id],
        ["deal.disputed", disputed.id],
        ["deal.cancelled", cancelled.id],
      ]),
    );
    const sent = hooks.sent.find((each) => bodyOf(each).type === "payout.sent");
    expect(bodyOf(sent as { body: string }).data).toMatchObject({ payoutId: payout.id, state: "SUBMITTED", amount: { currency: "ETB" } });
  });

  it("are settled only by the worker that still holds them", async () => {
    const shop = await business("Two Workers PLC");
    await endpoint(shop, ["deal.agreed"]);
    await paid(shop.as);
    // The first worker's receiver answers only after its lease has run out and a second worker has taken the delivery
    // over and settled it.
    hooks.answer = (() => {
      clock.now = START + DELIVERY_LIMITS.leaseMs + 1_000;
      hooks.answer = () => ({ status: 200, excerpt: "", retryAfterMs: null });
      return deliverWebhooks(context(), 50).then(() => ({ status: 500, excerpt: "late", retryAfterMs: null }));
    }) as never;
    await deliverWebhooks(context(), 50);
    clock.now = START;
    const rows = (
      await db.owner.query(
        "SELECT d.state, d.attempts, (SELECT count(*)::int FROM app.webhook_attempts a WHERE a.delivery_id = d.id) AS logged FROM app.webhook_deliveries d JOIN app.webhook_endpoints e ON e.id = d.endpoint_id WHERE e.organisation_id = $1",
        [shop.id],
      )
    ).rows;
    // The second's success stands; the first's late failure changed nothing.
    expect(rows).toEqual([{ state: "delivered", attempts: 1, logged: 1 }]);
  });

  it("counts an attempt even when what the receiver said cannot be kept", async () => {
    const shop = await business("Odd Answer PLC");
    const hook = await endpoint(shop, ["deal.agreed"]);
    await paid(shop.as);
    hooks.answer = () => ({ status: 500, excerpt: "bad\u0000answer", retryAfterMs: null });
    const errors: unknown[] = [];
    await deliverWebhooks(context(), 50, (error) => errors.push(error));
    expect(errors).toHaveLength(1);
    const delivery = value(await listDeliveries(context(), { userId: shop.owner }, shop.id, hook.endpoint.id)).deliveries[0];
    expect(delivery).toMatchObject({ state: "pending", attempts: 1, lastStatus: 500 });
    const attempts = value(await getDelivery(context(), { userId: shop.owner }, shop.id, delivery?.id as string)).attempts;
    expect(attempts.map((a) => [a.n, a.status, a.error, a.excerpt])).toEqual([[1, 500, "NOT_RECORDED", null]]);
  });

  it("sends nothing without the key that opens the secrets, opens them with the key before, and fails what no key opens", async () => {
    const shop = await business("Keys Rotated PLC");
    const hook = await endpoint(shop, ["deal.agreed"]);
    // Its own secret rotated too: both it and the one before are sealed under the old key.
    const rotated = value(
      await rotateSecret(context(), { userId: shop.owner }, { idempotencyKey: key(), organisationId: shop.id, endpointId: hook.endpoint.id }),
    ).response;
    await paid(shop.as);
    const settings = context().webhooks;
    // Without a key: nothing sent, nothing failed; the delivery waits.
    expect(await deliverWebhooks(context({ webhooks: { ...settings, secretsKey: null } }), 50)).toEqual({ sent: 0, delivered: 0, failed: 0 });
    // A new key, with the old one as the key before: sent, and the secret sealed again with the new key.
    const newKey = "n".repeat(40);
    expect(await deliverWebhooks(context({ webhooks: { ...settings, secretsKey: newKey, previousSecretsKey: settings.secretsKey } }), 50)).toEqual({
      sent: 1,
      delivered: 1,
      failed: 0,
    });
    const sealed = (await db.owner.query("SELECT secret_sealed FROM app.webhook_endpoints WHERE id = $1", [hook.endpoint.id])).rows[0] as {
      secret_sealed: string;
    };
    const resealed = (await db.owner.query("SELECT previous_sealed FROM app.webhook_endpoints WHERE id = $1", [hook.endpoint.id])).rows[0] as {
      previous_sealed: string;
    };
    expect(openSecret(newKey, hook.endpoint.id, sealed.secret_sealed)).toBe(rotated.secret);
    expect(openSecret(newKey, hook.endpoint.id, resealed.previous_sealed)).toBe(hook.secret);
    // A key nobody sealed with: the next delivery fails, said why.
    await paid(shop.as);
    expect(await deliverWebhooks(context({ webhooks: { ...settings, secretsKey: "u".repeat(40) } }), 50)).toEqual({ sent: 1, delivered: 0, failed: 1 });
    const last = value(await listDeliveries(context(), { userId: shop.owner }, shop.id, hook.endpoint.id)).deliveries[0];
    expect(last).toMatchObject({ state: "failed", lastError: "SECRET_UNREADABLE" });
  });

  it("forgets what receivers answered after a month, and nothing else of an attempt", async () => {
    const shop = await business("Forgetful PLC");
    await endpoint(shop, ["deal.agreed"]);
    await paid(shop.as);
    hooks.answer = () => ({ status: 200, excerpt: "thanks, Abebe", retryAfterMs: null });
    await deliverWebhooks(context(), 50);
    const excerpt = async () =>
      (await db.owner.query("SELECT a.excerpt FROM app.webhook_attempts a WHERE a.organisation_id = $1", [shop.id])).rows as { excerpt: string | null }[];
    expect(await excerpt()).toEqual([{ excerpt: "thanks, Abebe" }]);
    expect(await forgetOldExcerpts(context(), 100)).toBe(0);
    clock.now = START + (DELIVERY_LIMITS.excerptDays + 1) * 86_400_000;
    expect(await forgetOldExcerpts(context(), 100)).toBeGreaterThanOrEqual(1);
    clock.now = START;
    expect(await excerpt()).toEqual([{ excerpt: null }]);
    // Anything else of an attempt stays as it was, even for the database's owner.
    expect(await sqlStateOf(db.owner.query("UPDATE app.webhook_attempts SET status = 999 WHERE organisation_id = $1", [shop.id]))).toBe("23514");
    expect(await sqlStateOf(db.owner.query("UPDATE app.webhook_attempts SET excerpt = 'again' WHERE organisation_id = $1", [shop.id]))).toBe("23514");
    expect(await sqlStateOf(db.owner.query("DELETE FROM app.webhook_attempts WHERE organisation_id = $1", [shop.id]))).toBe("23514");
  });
});
