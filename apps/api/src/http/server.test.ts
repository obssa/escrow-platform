import { type AddressInfo, connect as connectTcp, type Socket } from "node:net";
import { KEY_POINTS, TERMS_CHECK_CODES } from "@escrow/domain";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import { SIGNATURE_HEADER } from "@escrow/payments";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type CheckedAnswers, checkAnswers, missingFrom } from "../../test/answers.js";
import { SoftAuthenticator } from "../../test/authenticator.js";
import { createKit, START, terms } from "../../test/kit.js";
import { ADDRESS_LIMITS, resetAddressLimits } from "../accounts/address-limits.js";
import { either, sessionAuthenticator } from "../accounts/authenticator.js";
import { setPayoutsPaused } from "../deals/release-flow.js";
import { processInbox, processOutbox } from "../deals/worker.js";
import { LIVE_CHANNEL, type LiveFeed, listenForChanges } from "../platform/live.js";
import { Metrics } from "../platform/metrics.js";
import { allMigrations } from "../platform/migrations.js";
import { followReplica, sqlPositions } from "../platform/replica.js";
import { tracedProvider } from "../platform/traced-provider.js";
import { type FinishedSpan, startTracing, stopTracing } from "../platform/tracing.js";
import { inviteStaff } from "../staff/staff-flow.js";
import { VIEW_REASONS } from "../staff/views.js";
import { allowed, STAFF_PERMISSIONS, testAuthenticator } from "./auth.js";
import { problem } from "./problem.js";
import { buildServer, FORWARDED_IGNORED, HTTP_TIMEOUTS, isLocalHost, LIVE_LIMITS, type LiveLimits, openApi, type Route, routes } from "./server.js";

let db: TestDatabase;
let app: FastifyInstance;
/** Every success answer of a route the document describes, checked against it (R6 step 2). */
let answers: CheckedAnswers;
const kit = createKit(() => db);
const { sim, clock, context, key } = kit;
const pass = { limit: 50, leaseSeconds: 60, retrySeconds: 0 };
const unexpected: unknown[] = [];

interface Options {
  readonly user?: string;
  readonly staff?: string;
  readonly key?: string;
  readonly body?: unknown;
  readonly raw?: string | Buffer;
  readonly headers?: Record<string, string>;
}

/** Sends one request to the server without a network. */
async function call(method: "GET" | "POST" | "PUT", url: string, options: Options = {}) {
  const headers: Record<string, string> = { ...options.headers };
  if (options.user !== undefined) headers["x-test-user"] = options.user;
  if (options.staff !== undefined) headers["x-test-staff"] = options.staff;
  if (options.key !== undefined) headers["idempotency-key"] = options.key;
  const payload = options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  if (payload !== undefined && headers["content-type"] === undefined) headers["content-type"] = "application/json";
  const response = await app.inject({ method, url, headers, ...(payload === undefined ? {} : { payload }) });
  return { status: response.statusCode, headers: response.headers, body: response.body === "" ? null : JSON.parse(response.body) };
}

/** Delivers every callback the simulator has ready to the webhook, exactly as a provider would. */
async function deliverCallbacks(): Promise<number[]> {
  const statuses = [];
  for (const callback of sim.takeDueCallbacks()) {
    const response = await call("POST", "/v1/webhooks/providers/sim", { raw: Buffer.from(callback.rawBody), headers: callback.headers });
    statuses.push(response.status);
  }
  return statuses;
}

async function proposedOverHttp(change: Parameters<typeof terms>[0] = {}) {
  const buyer = kit.person();
  const seller = kit.person();
  const created = await call("POST", "/v1/deals", { user: buyer, key: key(), body: { side: "buyer", counterpartyId: seller, terms: terms(change) } });
  return { buyer, seller, created, dealId: created.body.id as string };
}

async function agreedOverHttp(change: Parameters<typeof terms>[0] = {}) {
  const made = await proposedOverHttp(change);
  for (const point of KEY_POINTS)
    await call("POST", `/v1/deals/${made.dealId}/key-points/${point}/confirm`, { user: made.seller, key: key(), body: { version: 1 } });
  const accepted = await call("POST", `/v1/deals/${made.dealId}/accept`, { user: made.seller, key: key(), body: { version: 1 } });
  return { ...made, accepted };
}

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
  // As in the sandbox: the test header, or a real session.
  app = buildServer({ ctx: context(), auth: either(testAuthenticator(), sessionAuthenticator(context())), onError: (error) => unexpected.push(error) });
  answers = checkAnswers(app);
});
afterAll(async () => {
  await app.close();
  await db.close();
});
beforeEach(async () => {
  clock.now = START;
  unexpected.length = 0;
  Object.assign(sim.faults, { callback: "normal", transfers: "succeed", outages: 0, outageAfterEffect: false });
  sim.takeDueCallbacks();
  await db.owner.query("UPDATE app.inbox SET done_at = now() WHERE done_at IS NULL");
  await db.owner.query("UPDATE app.outbox SET done_at = now() WHERE done_at IS NULL");
  await setPayoutsPaused(context(), "test", false);
});

describe("one deal over HTTP, from proposal to the seller being paid", () => {
  it("runs the whole way using only the public endpoints and the provider's callbacks", async () => {
    const { buyer, seller, created, dealId } = await proposedOverHttp({ price: { amount: "1000000", currency: "ETB" } });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      state: "PROPOSED",
      yourSide: "buyer",
      terms: { version: 1, quote: { sellerReceives: { amount: "982750", currency: "ETB" } } },
    });

    const seen = await call("GET", `/v1/deals/${dealId}`, { user: seller });
    expect(seen.body.agreement.yourMissingPoints).toEqual([...KEY_POINTS]);

    for (const point of KEY_POINTS) {
      const confirmed = await call("POST", `/v1/deals/${dealId}/key-points/${point}/confirm`, { user: seller, key: key(), body: { version: 1 } });
      expect(confirmed.status).toBe(200);
    }
    const agreed = await call("POST", `/v1/deals/${dealId}/accept`, { user: seller, key: key(), body: { version: 1 } });
    expect(agreed.body).toMatchObject({ state: "AGREED", holding: { state: "UNFUNDED", amount: { amount: "1000000", currency: "ETB" } } });

    const payment = await call("POST", `/v1/deals/${dealId}/payments`, { user: buyer });
    expect(payment.status).toBe(200);
    expect(payment.body).toMatchObject({ state: "PENDING", amount: { amount: "1000000", currency: "ETB" } });
    expect(payment.body.checkoutUrl).toContain("https://");

    sim.customerPays(payment.body.paymentId);
    expect(await deliverCallbacks()).toEqual([200]);
    await processInbox(context(), pass);
    expect((await call("GET", `/v1/deals/${dealId}`, { user: buyer })).body.state).toBe("ACTIVE");

    const delivered = await call("POST", `/v1/deals/${dealId}/deliver`, { user: seller, key: key() });
    expect(delivered.body).toMatchObject({ state: "INSPECTING", inspectionEndsAt: START + 24 * 3_600_000 });
    // From here traced (ADR 0012): the buyer's acceptance, the worker sending the payout to the provider, and the
    // provider's callback with its settlement.
    const spans: FinishedSpan[] = [];
    startTracing({ add: (span) => void spans.push(span) }, 1);
    try {
      const accepted = await call("POST", `/v1/deals/${dealId}/accept-delivery`, { user: buyer, key: key() });
      expect(accepted.body.state).toBe("ACCEPTED");

      const traced = { ...context(), provider: tracedProvider(context().provider) };
      await processOutbox(traced, pass);
      sim.processOutgoing();
      expect(await deliverCallbacks()).toEqual([200]);
      await processInbox(traced, pass);
      expect((await call("GET", `/v1/deals/${dealId}`, { user: seller })).body.state).toBe("COMPLETED");
      expect((await call("GET", "/v1/deals/not-a-deal", { user: seller })).body.code).toBe("NOT_FOUND");
    } finally {
      stopTracing();
    }
    const named = (name: string) => spans.find((span) => span.name === name) as FinishedSpan;
    const acceptance = named("POST /v1/deals/:id/accept-delivery");
    expect(acceptance.attributes).toEqual({
      "http.request.method": "POST",
      "http.route": "/v1/deals/:id/accept-delivery",
      "escrow.deal_id": dealId,
      "http.response.status_code": 200,
    });
    // The payout is sent in the buyer's trace, as a child of the request that published it.
    const sending = named("outbox payout.send");
    expect(sending).toMatchObject({ traceId: acceptance.traceId, parentSpanId: acceptance.spanId, kind: "consumer" });
    expect(sending.attributes).toMatchObject({ "escrow.queue": "outbox", "messaging.destination.name": "payout.send", "escrow.outcome": "done" });
    expect(named("provider createTransfer")).toMatchObject({ traceId: acceptance.traceId, parentSpanId: sending.spanId });
    // The provider's callback starts a trace, which its settlement continues.
    const callback = named("POST /v1/webhooks/providers/:code");
    expect(named("inbox transfer")).toMatchObject({ traceId: callback.traceId, parentSpanId: callback.spanId });
    expect(callback.traceId).not.toBe(acceptance.traceId);
    // A refusal is an answer, not a failure; a deal id that is not one is not recorded.
    const refused = spans.filter((span) => span.name === "GET /v1/deals/:id").at(-1) as FinishedSpan;
    expect([
      refused.failed,
      refused.attributes["escrow.outcome"],
      refused.attributes["http.response.status_code"],
      refused.attributes["escrow.deal_id"],
    ]).toEqual([false, "NOT_FOUND", 404, undefined]);
    expect(spans.some((span) => span.failed)).toBe(false);
    expect(unexpected).toEqual([]);
  });
});

describe("changing the terms over HTTP", () => {
  it("makes a new version that the other side has to confirm and accept again", async () => {
    const { dealId, buyer, seller } = await proposedOverHttp();
    const changed = await call("POST", `/v1/deals/${dealId}/terms`, {
      user: seller,
      key: key(),
      body: { terms: terms({ inspectionHours: 48 }), reason: "Need two days to check" },
    });
    expect(changed.status).toBe(200);
    expect(changed.body).toMatchObject({
      state: "PROPOSED",
      terms: { version: 2 },
      agreement: { seller: { accepted: true }, buyer: { accepted: false, confirmed: [] } },
    });
    expect((await call("GET", `/v1/deals/${dealId}`, { user: buyer })).body.agreement.yourMissingPoints).toEqual([...KEY_POINTS]);

    const noReason = await call("POST", `/v1/deals/${dealId}/terms`, { user: seller, key: key(), body: { terms: terms({ inspectionHours: 72 }) } });
    expect([noReason.status, noReason.body.code]).toEqual([400, "INVALID_REQUEST"]);
    const same = await call("POST", `/v1/deals/${dealId}/terms`, {
      user: seller,
      key: key(),
      body: { terms: terms({ inspectionHours: 48 }), reason: "Again" },
    });
    expect([same.status, same.body.code]).toEqual([422, "SAME_TERMS"]);
  });
});

describe("repeats", () => {
  it("the same request with the same key is carried out once and marked as a repeat", async () => {
    const buyer = kit.person();
    const seller = kit.person();
    const request = { user: buyer, key: key(), body: { side: "buyer", counterpartyId: seller, terms: terms() } };
    const first = await call("POST", "/v1/deals", request);
    const again = await call("POST", "/v1/deals", request);
    expect(first.headers["idempotent-replayed"]).toBeUndefined();
    expect(again.status).toBe(201);
    expect(again.headers["idempotent-replayed"]).toBe("true");
    expect(again.body).toEqual(first.body);

    const different = await call("POST", "/v1/deals", { ...request, body: { ...request.body, terms: terms({ inspectionHours: 48 }) } });
    expect(different.status).toBe(409);
    expect(different.body.code).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("a write without an Idempotency-Key is refused", async () => {
    const { dealId, seller } = await proposedOverHttp();
    const missing = await call("POST", `/v1/deals/${dealId}/accept`, { user: seller, body: { version: 1 } });
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe("IDEMPOTENCY_KEY_INVALID");
    const unprintable = await call("POST", `/v1/deals/${dealId}/accept`, { user: seller, key: "has space", body: { version: 1 } });
    expect(unprintable.body.code).toBe("IDEMPOTENCY_KEY_INVALID");
  });
});

describe("who may do what", () => {
  it("nothing about a deal is available without signing in, or to someone who is not a party", async () => {
    const { dealId, buyer } = await proposedOverHttp();
    expect((await call("GET", `/v1/deals/${dealId}`)).status).toBe(401);
    expect((await call("GET", `/v1/deals/${dealId}`, { user: "bad id!" })).status).toBe(401);
    expect((await call("POST", "/v1/deals", { key: key(), body: {} })).body.code).toBe("UNAUTHENTICATED");
    const stranger = await call("GET", `/v1/deals/${dealId}`, { user: kit.person() });
    expect(stranger.status).toBe(404);
    expect((await call("GET", `/v1/deals/${dealId}`, { user: buyer })).status).toBe(200);
  });

  it("each side can do only its own part", async () => {
    const { dealId, buyer, seller } = await agreedOverHttp();
    const sellerPays = await call("POST", `/v1/deals/${dealId}/payments`, { user: seller });
    expect([sellerPays.status, sellerPays.body.code]).toEqual([403, "ONLY_THE_BUYER_PAYS"]);
    const early = await call("POST", `/v1/deals/${dealId}/deliver`, { user: seller, key: key() });
    expect([early.status, early.body.code, early.body.state]).toEqual([409, "WRONG_STATE", "AGREED"]);
    const wrongSide = await call("POST", `/v1/deals/${dealId}/accept-delivery`, { user: seller, key: key() });
    expect([wrongSide.status, wrongSide.body.code]).toEqual([403, "ONLY_THE_BUYER_ACCEPTS"]);
    expect((await call("GET", `/v1/deals/${dealId}`, { user: buyer })).body.state).toBe("AGREED");
  });

  it("a paid deal is cancelled by asking and agreeing; each side does only its own part", async () => {
    const { dealId, buyer, seller } = await agreedOverHttp();
    const payment = await call("POST", `/v1/deals/${dealId}/payments`, { user: buyer });
    sim.customerPays(payment.body.paymentId);
    await deliverCallbacks();
    await processInbox(context(), pass);
    const alone = await call("POST", `/v1/deals/${dealId}/cancel`, { user: seller, key: key() });
    expect([alone.status, alone.body.code]).toEqual([409, "NEEDS_BOTH_SIDES"]);

    const asked = await call("POST", `/v1/deals/${dealId}/cancel-requests`, { user: seller, key: key() });
    expect([asked.status, asked.body.cancelRequest.askedBy]).toEqual([200, "seller"]);
    const requestId = asked.body.cancelRequest.id as string;
    const url = (action: string) => `/v1/deals/${dealId}/cancel-requests/${requestId}/${action}`;
    expect((await call("POST", url("answer"), { user: buyer, key: key(), body: { agree: "yes" } })).status).toBe(400);
    const own = await call("POST", url("answer"), { user: seller, key: key(), body: { agree: true } });
    expect([own.status, own.body.code]).toEqual([403, "ONLY_THE_OTHER_SIDE_ANSWERS"]);
    const notTheirs = await call("POST", url("withdraw"), { user: buyer, key: key() });
    expect([notTheirs.status, notTheirs.body.code]).toEqual([403, "ONLY_THE_ASKER_WITHDRAWS"]);
    const agreed = await call("POST", url("answer"), { user: buyer, key: key(), body: { agree: true } });
    expect([agreed.status, agreed.body.state, agreed.body.holding.state]).toEqual([200, "CANCELLED", "REFUND_PENDING"]);
    const late = await call("POST", url("withdraw"), { user: seller, key: key() });
    expect([late.status, late.body.code]).toEqual([409, "REQUEST_CLOSED"]);
  });

  it("a dispute names exactly one agreed point or term, and freezes the money", async () => {
    const { dealId, buyer, seller } = await agreedOverHttp();
    const payment = await call("POST", `/v1/deals/${dealId}/payments`, { user: buyer });
    sim.customerPays(payment.body.paymentId);
    await deliverCallbacks();
    await processInbox(context(), pass);
    const url = `/v1/deals/${dealId}/disputes`;
    const body = { reason: "NOT_DELIVERED", statement: "Nothing arrived." };
    expect((await call("POST", url, { user: buyer, key: key(), body })).status).toBe(400);
    expect((await call("POST", url, { user: buyer, key: key(), body: { ...body, point: 0, term: "item" } })).status).toBe(400);
    expect((await call("POST", url, { user: buyer, key: key(), body: { ...body, term: "price" } })).status).toBe(400);
    expect((await call("POST", url, { user: buyer, key: key(), body: { ...body, point: 0, statement: "   " } })).status).toBe(400);
    const wrong = await call("POST", url, { user: seller, key: key(), body: { ...body, point: 0 } });
    expect([wrong.status, wrong.body.code]).toEqual([422, "REASON_NOT_FOR_YOUR_SIDE"]);
    const opened = await call("POST", url, { user: buyer, key: key(), body: { ...body, term: "delivery" } });
    expect([opened.status, opened.body.state, opened.body.holding.state, opened.body.dispute.about]).toEqual([200, "DISPUTED", "FROZEN", { term: "delivery" }]);
    const again = await call("POST", url, { user: seller, key: key(), body: { reason: "OTHER", point: 0, statement: "No." } });
    expect([again.status, again.body.code]).toEqual([409, "NOT_DISPUTABLE"]);
  });

  it("an offer settles a dispute when the other side accepts it", async () => {
    const { dealId, buyer, seller } = await agreedOverHttp();
    const payment = await call("POST", `/v1/deals/${dealId}/payments`, { user: buyer });
    sim.customerPays(payment.body.paymentId);
    await deliverCallbacks();
    await processInbox(context(), pass);
    await call("POST", `/v1/deals/${dealId}/disputes`, {
      user: buyer,
      key: key(),
      body: { reason: "NOT_DELIVERED", term: "delivery", statement: "Nothing came." },
    });
    expect((await call("POST", `/v1/deals/${dealId}/dispute-offers`, { user: seller, key: key(), body: { kind: "SPLIT" } })).status).toBe(400);
    const made = await call("POST", `/v1/deals/${dealId}/dispute-offers`, { user: seller, key: key(), body: { kind: "REFUND" } });
    expect([made.status, made.body.dispute.offer.kind]).toEqual([200, "REFUND"]);
    const url = (action: string) => `/v1/deals/${dealId}/dispute-offers/${made.body.dispute.offer.id}/${action}`;
    expect((await call("POST", url("answer"), { user: buyer, key: key(), body: { accept: "yes" } })).status).toBe(400);
    const notTheirs = await call("POST", url("withdraw"), { user: buyer, key: key() });
    expect([notTheirs.status, notTheirs.body.code]).toEqual([403, "ONLY_THE_MAKER_WITHDRAWS"]);
    const accepted = await call("POST", url("answer"), { user: buyer, key: key(), body: { accept: true } });
    expect([accepted.status, accepted.body.state, accepted.body.dispute.state]).toEqual([200, "CANCELLED", "CLOSED"]);
    const late = await call("POST", url("withdraw"), { user: seller, key: key() });
    expect([late.status, late.body.code]).toEqual([404, "OFFER_NOT_FOUND"]);
  });

  it("only a dispute handler or an administrator decides a dispute, and only one in review", async () => {
    const { dealId, buyer } = await agreedOverHttp();
    const payment = await call("POST", `/v1/deals/${dealId}/payments`, { user: buyer });
    sim.customerPays(payment.body.paymentId);
    await deliverCallbacks();
    await processInbox(context(), pass);
    const opened = await call("POST", `/v1/deals/${dealId}/disputes`, {
      user: buyer,
      key: key(),
      body: { reason: "NOT_DELIVERED", term: "delivery", statement: "Nothing came." },
    });
    const url = `/v1/staff/disputes/${opened.body.dispute.id}/decide`;
    const body = { outcome: "REFUND", term: "delivery", reason: "NOT_DELIVERED", note: "Not delivered." };
    expect((await call("POST", url, { staff: "staff_2:finance", key: key(), body })).status).toBe(403);
    expect((await call("POST", url, { staff: "staff_3:dispute_handler", key: key(), body: { ...body, point: 0 } })).status).toBe(400);
    expect((await call("POST", url, { staff: "staff_3:dispute_handler", key: key(), body: { ...body, reason: "BECAUSE" } })).status).toBe(400);
    const early = await call("POST", url, { staff: "staff_3:dispute_handler", key: key(), body });
    expect([early.status, early.body.code]).toEqual([409, "NOT_IN_REVIEW"]);
    expect((await call("POST", "/v1/staff/disputes/not-a-dispute/decide", { staff: "staff_3:dispute_handler", key: key(), body })).status).toBe(404);
  });

  it("an appeal takes a statement; the final decision needs the role and a dispute under appeal", async () => {
    const { dealId, buyer } = await agreedOverHttp();
    const payment = await call("POST", `/v1/deals/${dealId}/payments`, { user: buyer });
    sim.customerPays(payment.body.paymentId);
    await deliverCallbacks();
    await processInbox(context(), pass);
    const opened = await call("POST", `/v1/deals/${dealId}/disputes`, {
      user: buyer,
      key: key(),
      body: { reason: "NOT_DELIVERED", term: "delivery", statement: "Nothing came." },
    });
    expect((await call("POST", `/v1/deals/${dealId}/disputes/appeal`, { user: buyer, key: key(), body: { statement: "  " } })).status).toBe(400);
    const early = await call("POST", `/v1/deals/${dealId}/disputes/appeal`, { user: buyer, key: key(), body: { statement: "Wrong." } });
    expect([early.status, early.body.code]).toEqual([409, "NO_DECISION_TO_APPEAL"]);
    const url = `/v1/staff/disputes/${opened.body.dispute.id}/final`;
    const body = { outcome: "RELEASE", point: 0, reason: "AS_AGREED", note: "Delivered." };
    expect((await call("POST", url, { staff: "staff_2:support", key: key(), body })).status).toBe(403);
    const notYet = await call("POST", url, { staff: "staff_3:dispute_handler", key: key(), body });
    expect([notYet.status, notYet.body.code]).toEqual([409, "NOT_APPEALED"]);
  });

  it("the work queue shows each role its messages for people, and an item is handled with a note", async () => {
    const { dealId, buyer } = await agreedOverHttp();
    const payment = await call("POST", `/v1/deals/${dealId}/payments`, { user: buyer });
    // Paid the wrong amount: the money is owed back and a person is told.
    sim.customerPays(payment.body.paymentId, { amount: 1n, currency: "ETB" });
    await deliverCallbacks();
    await processInbox(context(), pass);
    expect((await call("GET", "/v1/staff/work")).status).toBe(401);
    const queue = await call("GET", "/v1/staff/work", { staff: "staff_1:finance" });
    const item = (queue.body.items as { id: string; topic: string; payload: { dealId: string } }[]).find((i) => i.payload.dealId === dealId);
    expect(item?.topic).toBe("payment.unmatched");
    const support = await call("GET", "/v1/staff/work", { staff: "staff_2:support" });
    expect((support.body.items as { id: string }[]).some((i) => i.id === item?.id)).toBe(false);
    const url = `/v1/staff/work/${item?.id}/handled`;
    expect((await call("POST", url, { staff: "staff_1:finance", key: key(), body: { note: " " } })).status).toBe(400);
    expect((await call("POST", url, { staff: "staff_2:support", key: key(), body: { note: "Mine?" } })).status).toBe(404);
    const handled = await call("POST", url, { staff: "staff_1:finance", key: key(), body: { note: "Return is on its way." } });
    expect([handled.status, handled.body.handledBy]).toEqual([200, "staff_1"]);
    const again = await call("POST", url, { staff: "staff_1:finance", key: key(), body: { note: "Again." } });
    expect([again.status, again.body.code]).toEqual([409, "ALREADY_HANDLED"]);
  });

  it("the deal inspector and the dispute case need a role that may read them; ledger lines need ledger rights", async () => {
    const { dealId } = await agreedOverHttp();
    expect((await call("GET", `/v1/staff/deals/${dealId}?reason=work_queue`, { staff: "staff_4:identity_reviewer" })).status).toBe(403);
    const seen = await call("GET", `/v1/staff/deals/${dealId}?reason=work_queue`, { staff: "staff_1:finance" });
    expect([seen.status, seen.body.deal.state, Array.isArray(seen.body.ledger)]).toEqual([200, "AGREED", true]);
    expect((await call("GET", `/v1/staff/deals/${dealId}?reason=work_queue`, { staff: "staff_2:support" })).body.ledger).toBeNull();
    expect((await call("GET", `/v1/staff/disputes/${crypto.randomUUID()}?reason=work_queue`, { staff: "staff_1:finance" })).status).toBe(403);
    expect((await call("GET", `/v1/staff/disputes/${crypto.randomUUID()}?reason=work_queue`, { staff: "staff_2:support" })).status).toBe(404);
  });

  it("either side cancels a deal not yet paid, once; a stranger cannot", async () => {
    const { dealId, buyer, seller } = await agreedOverHttp();
    expect((await call("POST", `/v1/deals/${dealId}/cancel`, { user: kit.person(), key: key() })).status).toBe(404);
    expect((await call("POST", `/v1/deals/${dealId}/cancel`, { user: seller })).body.code).toBe("IDEMPOTENCY_KEY_INVALID");
    const cancelled = await call("POST", `/v1/deals/${dealId}/cancel`, { user: seller, key: key() });
    expect([cancelled.status, cancelled.body.state]).toEqual([200, "CANCELLED"]);
    const again = await call("POST", `/v1/deals/${dealId}/cancel`, { user: buyer, key: key() });
    expect([again.status, again.body.code]).toEqual([409, "NOT_CANCELLABLE"]);
  });

  it("staff endpoints need a staff member with the right role", async () => {
    const { dealId } = await agreedOverHttp();
    const url = `/v1/staff/deals/${dealId}/agreement?reason=customer_contact`;
    expect((await call("GET", url)).status).toBe(401);
    expect((await call("GET", url, { user: "user_1" })).status).toBe(401);
    for (const bad of ["staff_1", "staff_1:owner", "staff_1:finance:extra", ":finance"]) expect((await call("GET", url, { staff: bad })).status).toBe(401);
    const finance = await call("GET", url, { staff: "staff_1:finance" });
    expect([finance.status, finance.body.code]).toEqual([403, "FORBIDDEN"]);

    const support = await call("GET", url, { staff: "staff_2:support" });
    expect(support.status).toBe(200);
    expect(support.body.versions).toHaveLength(1);
    expect(support.body.evidence.map((e: { action: string }) => e.action)).toEqual(["proposed", ...KEY_POINTS.map(() => "confirmed_point"), "accepted"]);
    expect((await call("GET", "/v1/staff/deals/nope/agreement?reason=work_queue", { staff: "staff_2:support" })).status).toBe(404);
  });

  it("only finance and administrators can pause payouts or approve one, each with an idempotency key", async () => {
    const pause = (staff: string, paused: unknown, k: string | null = key()) =>
      call("PUT", "/v1/staff/switches/payouts-paused", { staff, body: { paused }, ...(k === null ? {} : { key: k }) });
    expect((await pause("staff_2:support", true)).status).toBe(403);
    expect((await pause("staff_1:finance", true)).body).toEqual({ paused: true });
    expect((await pause("staff_3:administrator", false)).body).toEqual({ paused: false });
    expect((await pause("staff_1:finance", "yes")).status).toBe(400);
    expect((await pause("staff_1:finance", true, null)).body.code).toBe("IDEMPOTENCY_KEY_INVALID");
    // The same request twice is recorded once.
    const once = key();
    const events = async () => (await db.app.query("SELECT count(*)::int AS n FROM app.switch_events WHERE changed_by = 'staff_5'")).rows[0].n;
    expect((await pause("staff_5:finance", false, once)).status).toBe(200);
    const repeat = await pause("staff_5:finance", false, once);
    expect([repeat.status, repeat.headers["idempotent-replayed"], await events()]).toEqual([200, "true", 1]);
    // Roles that see payouts read the switch and who changed it last; others may not.
    const seen = await call("GET", "/v1/staff/switches/payouts-paused", { staff: "staff_2:support" });
    expect([seen.status, seen.body.paused, seen.body.changedById, typeof seen.body.changedAt]).toEqual([200, false, "staff_5", "number"]);
    expect((await call("GET", "/v1/staff/switches/payouts-paused", { staff: "staff_6:dispute_handler" })).status).toBe(403);

    // A payout over the approval threshold waits for a person.
    const { dealId, buyer, seller } = await agreedOverHttp({ price: { amount: "15000000", currency: "ETB" } });
    const payment = await call("POST", `/v1/deals/${dealId}/payments`, { user: buyer });
    sim.customerPays(payment.body.paymentId);
    await deliverCallbacks();
    await processInbox(context(), pass);
    await call("POST", `/v1/deals/${dealId}/deliver`, { user: seller, key: key() });
    await call("POST", `/v1/deals/${dealId}/accept-delivery`, { user: buyer, key: key() });
    const payout = await db.app.query("SELECT id, state FROM app.payouts WHERE deal_id = $1", [dealId]);
    expect(payout.rows[0].state).toBe("AWAITING_APPROVAL");

    const url = `/v1/staff/payouts/${payout.rows[0].id}/approve`;
    expect((await call("POST", url, { staff: "staff_4:compliance", key: key() })).status).toBe(403);
    expect((await call("POST", url, { staff: "staff_1:finance" })).body.code).toBe("IDEMPOTENCY_KEY_INVALID");
    expect((await call("POST", url, { staff: "staff_1:finance", key: key() })).body).toEqual({ payoutId: payout.rows[0].id, state: "APPROVED" });
    const twice = await call("POST", url, { staff: "staff_1:finance", key: key() });
    expect([twice.status, twice.body.code, twice.body.state]).toEqual([409, "WRONG_PAYOUT_STATE", "APPROVED"]);
  });

  it("pausing new payments refuses to open one, keeps one already open payable, and books money that arrives (docs/04, section 9)", async () => {
    const pause = (staff: string, paused: unknown, k: string | null = key()) =>
      call("PUT", "/v1/staff/switches/funding-paused", { staff, body: { paused }, ...(k === null ? {} : { key: k }) });
    expect((await pause("staff_2:support", true)).status).toBe(403);
    expect((await pause("staff_1:finance", "yes")).status).toBe(400);
    expect((await pause("staff_1:finance", true, null)).body.code).toBe("IDEMPOTENCY_KEY_INVALID");

    // A payment opened before the pause; one whose opening got no answer (left CREATED); a link to buy from.
    const before = await agreedOverHttp();
    const open = await call("POST", `/v1/deals/${before.dealId}/payments`, { user: before.buyer });
    expect(open.status).toBe(200);
    const unanswered = await agreedOverHttp();
    sim.faults.outages = 1;
    expect((await call("POST", `/v1/deals/${unanswered.dealId}/payments`, { user: unanswered.buyer })).body.code).toBe("PROVIDER_UNAVAILABLE");
    const after = await agreedOverHttp();
    const owner = kit.person();
    const org = (await call("POST", "/v1/orgs", { user: owner, key: key(), body: { name: "Paused Trading PLC" } })).body.id as string;
    kit.levels.set(org, "L2");
    const { delivery: _delivery, ...rest } = terms();
    const link = await call("POST", `/v1/orgs/${org}/links`, {
      user: owner,
      key: key(),
      body: { terms: { ...rest, delivery: { method: "shipped", hours: 48 } } },
    });
    const shown = await call("GET", `/v1/links/${link.body.code}`);
    const buy = { version: 1, confirmed: [...KEY_POINTS], buyerPays: shown.body.quote.buyerPays };

    try {
      expect((await pause("staff_1:finance", true)).body).toEqual({ paused: true });
      const seen = await call("GET", "/v1/staff/switches/funding-paused", { staff: "staff_4:compliance" });
      expect([seen.status, seen.body.paused, seen.body.changedById]).toEqual([200, true, "staff_1"]);
      expect((await call("GET", "/v1/staff/switches/funding-paused", { staff: "staff_6:dispute_handler" })).status).toBe(403);
      // The payouts switch is its own.
      expect((await call("GET", "/v1/staff/switches/payouts-paused", { staff: "staff_4:compliance" })).body.paused).toBe(false);

      // No new payment is opened, and nothing reaches the provider: not a new one, nor one left unopened.
      const refused = await call("POST", `/v1/deals/${after.dealId}/payments`, { user: after.buyer });
      expect([refused.status, refused.body.code]).toEqual([409, "FUNDING_PAUSED"]);
      expect((await db.app.query("SELECT count(*)::int AS n FROM app.payments WHERE deal_id = $1", [after.dealId])).rows).toEqual([{ n: 0 }]);
      expect((await call("POST", `/v1/deals/${unanswered.dealId}/payments`, { user: unanswered.buyer })).body.code).toBe("FUNDING_PAUSED");
      expect((await db.app.query("SELECT state FROM app.payments WHERE deal_id = $1", [unanswered.dealId])).rows).toEqual([{ state: "CREATED" }]);
      // No deal is made from a link, since it could not be paid.
      const bought = await call("POST", `/v1/links/${link.body.code}/deals`, { user: kit.person(), key: key(), body: buy });
      expect([bought.status, bought.body.code]).toEqual([409, "FUNDING_PAUSED"]);
      // The one already open is still the buyer's to pay, and money paid into it is booked.
      const again = await call("POST", `/v1/deals/${before.dealId}/payments`, { user: before.buyer });
      expect([again.status, again.body.paymentId, again.body.checkoutUrl]).toEqual([200, open.body.paymentId, open.body.checkoutUrl]);
      sim.customerPays(open.body.paymentId);
      await deliverCallbacks();
      await processInbox(context(), pass);
      expect((await db.app.query("SELECT state FROM app.holdings WHERE deal_id = $1", [before.dealId])).rows).toEqual([{ state: "FUNDED" }]);

      // Allowed again (a second check of who it is, as for payouts), paying goes on; every change is kept.
      expect((await pause("staff_3:administrator", false)).body).toEqual({ paused: false });
      expect((await call("POST", `/v1/deals/${after.dealId}/payments`, { user: after.buyer })).status).toBe(200);
      expect((await call("POST", `/v1/links/${link.body.code}/deals`, { user: kit.person(), key: key(), body: buy })).status).toBe(201);
      const kept = await db.app.query("SELECT is_on, changed_by FROM app.switch_events WHERE name = 'funding_paused' ORDER BY at, id");
      expect(kept.rows).toEqual([
        { is_on: true, changed_by: "staff_1" },
        { is_on: false, changed_by: "staff_3" },
      ]);
    } finally {
      // Never left on for the tests after this one, whatever failed.
      await db.owner.query("UPDATE app.switches SET is_on = false WHERE name = 'funding_paused'");
    }
  });

  it("records each deal, dispute and agreement a staff member is shown, before showing it, in records only added (docs/04, section 9)", async () => {
    const { dealId, buyer } = await agreedOverHttp();
    const views = async () =>
      (await db.app.query("SELECT staff_id, what, subject_id, reason FROM app.staff_views WHERE deal_id = $1 ORDER BY at, id", [dealId])).rows;
    expect(await views()).toEqual([]);
    // Why it is opened is said first: without a reason from the list, nothing is looked up, shown or recorded.
    for (const query of ["", "?reason=", "?reason=curious", "?reason=work_queue&reason=incident", "?reason=work_queue&note=x"]) {
      const refused = await call("GET", `/v1/staff/deals/${dealId}${query}`, { staff: "staff_7:compliance" });
      expect([refused.status, refused.body.code], query).toEqual([400, query.includes("&") ? "INVALID_REQUEST" : "VIEW_REASON_NEEDED"]);
    }
    expect((await call("GET", `/v1/staff/deals/${dealId}/agreement`, { staff: "staff_8:support" })).body.code).toBe("VIEW_REASON_NEEDED");
    expect((await call("GET", `/v1/staff/disputes/${dealId}`, { staff: "staff_7:compliance" })).body.code).toBe("VIEW_REASON_NEEDED");
    expect(await views()).toEqual([]);
    expect((await call("GET", `/v1/staff/deals/${dealId}?reason=compliance_review`, { staff: "staff_7:compliance" })).status).toBe(200);
    expect((await call("GET", `/v1/staff/deals/${dealId}/agreement?reason=customer_contact`, { staff: "staff_8:support" })).status).toBe(200);
    // Refused or not found: nothing was shown, so nothing is recorded.
    expect((await call("GET", `/v1/staff/deals/${dealId}?reason=work_queue`, { staff: "staff_9:identity_reviewer" })).status).toBe(403);
    expect((await call("GET", `/v1/staff/disputes/${dealId}?reason=work_queue`, { staff: "staff_7:compliance" })).status).toBe(404);
    // A dispute's case is found by its deal too (review of #184): it shows the deal's terms.
    const payment = await call("POST", `/v1/deals/${dealId}/payments`, { user: buyer });
    sim.customerPays(payment.body.paymentId);
    await deliverCallbacks();
    await processInbox(context(), pass);
    const opened = await call("POST", `/v1/deals/${dealId}/disputes`, {
      user: buyer,
      key: key(),
      body: { reason: "NOT_DELIVERED", term: "delivery", statement: "Nothing came." },
    });
    const disputeId = opened.body.dispute.id as string;
    expect((await call("GET", `/v1/staff/disputes/${disputeId}?reason=work_queue`, { staff: "staff_7:compliance" })).status).toBe(200);
    expect(await views()).toEqual([
      { staff_id: "staff_7", what: "deal", subject_id: dealId, reason: "compliance_review" },
      { staff_id: "staff_8", what: "agreement", subject_id: dealId, reason: "customer_contact" },
      { staff_id: "staff_7", what: "dispute", subject_id: disputeId, reason: "work_queue" },
    ]);
    // A view is never recorded without a reason, even by a write straight into the table.
    await expect(
      db.app.query("INSERT INTO app.staff_views (mode, staff_id, what, subject_id, deal_id, at) VALUES ('test', 'staff_7', 'deal', $1, $2, now())", [
        dealId,
        dealId,
      ]),
    ).rejects.toThrow(/a staff view needs its reason/);
    await expect(
      db.app.query(
        "INSERT INTO app.staff_views (mode, staff_id, what, subject_id, deal_id, at, reason) VALUES ('test', 'staff_7', 'deal', $1, $2, now(), 'curious')",
        [dealId, dealId],
      ),
    ).rejects.toThrow(/staff_views_reason_check/);
    await expect(db.owner.query("UPDATE app.staff_views SET staff_id = 'someone_else' WHERE deal_id = $1", [dealId])).rejects.toThrow();
    await expect(db.owner.query("DELETE FROM app.staff_views WHERE deal_id = $1", [dealId])).rejects.toThrow();
    // Every staff read of a deal, a dispute or an agreement is one that records.
    for (const route of routes)
      if (route.access === "staff" && route.method === "GET" && /\/v1\/staff\/(deals|disputes)\//.test(route.path))
        expect(route.records, route.path).toBeDefined();
    // And a route that records but does not ask why is refused when the server is built.
    const recording = routes.find((route) => route.records === "deal") as Route;
    const asksNothing: Route = { method: "GET", path: "/v1/test/staff/views", summary: "-", access: "staff", records: "deal", handle: recording.handle };
    expect(() => buildServer({ ctx: context(), auth: testAuthenticator(), testRoutes: [asksNothing] })).toThrow(/does not ask why/);
    // The description says so too: the reason is required, and one of the list.
    const described = (openApi() as { paths: Record<string, Record<string, { parameters: { name: string; required: boolean; schema: unknown }[] }>> }).paths;
    for (const path of ["/v1/staff/deals/{id}", "/v1/staff/deals/{id}/agreement", "/v1/staff/disputes/{id}"])
      expect(
        described[path]?.["get"]?.parameters.find((parameter) => parameter.name === "reason"),
        path,
      ).toEqual({
        name: "reason",
        in: "query",
        required: true,
        schema: { type: "string", enum: [...VIEW_REASONS] },
      });
  });

  it("only finance and administrators can requeue a payout or refund, with a reason from the list", async () => {
    const { dealId, buyer, seller } = await agreedOverHttp();
    const payment = await call("POST", `/v1/deals/${dealId}/payments`, { user: buyer });
    sim.customerPays(payment.body.paymentId);
    await deliverCallbacks();
    await processInbox(context(), pass);
    await call("POST", `/v1/deals/${dealId}/deliver`, { user: seller, key: key() });
    await call("POST", `/v1/deals/${dealId}/accept-delivery`, { user: buyer, key: key() });
    const payoutId = (await db.app.query("SELECT id FROM app.payouts WHERE deal_id = $1", [dealId])).rows[0].id as string;
    const url = `/v1/staff/payouts/${payoutId}/requeue`;
    const requeue = (staff: string, body: unknown, k: string | null = key()) => call("POST", url, { staff, body, ...(k === null ? {} : { key: k }) });

    expect((await requeue("staff_2:support", { reason: "DESTINATION_FIXED" })).status).toBe(403);
    expect((await requeue("staff_1:finance", { reason: "DESTINATION_FIXED" }, null)).body.code).toBe("IDEMPOTENCY_KEY_INVALID");
    expect((await requeue("staff_1:finance", { reason: "because I said so" })).status).toBe(400);
    expect((await requeue("staff_1:finance", { reason: "DESTINATION_FIXED", note: "x" })).status).toBe(400);
    // Only a payout waiting for a person can be requeued.
    const early = await requeue("staff_1:finance", { reason: "DESTINATION_FIXED" });
    expect([early.status, early.body.code, early.body.state]).toEqual([409, "WRONG_PAYOUT_STATE", "QUEUED"]);
    expect(
      (await call("POST", `/v1/staff/payouts/${crypto.randomUUID()}/requeue`, { staff: "staff_1:finance", key: key(), body: { reason: "DESTINATION_FIXED" } }))
        .status,
    ).toBe(404);

    await db.owner.query("UPDATE app.payouts SET state = 'NEEDS_ATTENTION', attention = 'NO_DESTINATION' WHERE id = $1", [payoutId]);
    const done = await requeue("staff_3:administrator", { reason: "DESTINATION_FIXED" });
    expect([done.status, done.body]).toEqual([200, { payoutId, state: "QUEUED" }]);

    const refund = await call("POST", `/v1/staff/refunds/${crypto.randomUUID()}/requeue`, {
      staff: "staff_1:finance",
      key: key(),
      body: { reason: "BALANCE_TOPPED_UP" },
    });
    expect(refund.status).toBe(404);
    expect(
      (
        await call("POST", `/v1/staff/refunds/${crypto.randomUUID()}/requeue`, {
          staff: "staff_4:compliance",
          key: key(),
          body: { reason: "BALANCE_TOPPED_UP" },
        })
      ).status,
    ).toBe(403);

    // Lifting a hold: the same people, and only on a payout or refund that is held.
    const lift = (kind: string, target: string, staff: string) => call("POST", `/v1/staff/${kind}/${target}/lift-hold`, { staff, key: key() });
    expect((await lift("payouts", payoutId, "staff_2:support")).status).toBe(403);
    const notHeld = await lift("payouts", payoutId, "staff_1:finance");
    expect([notHeld.status, notHeld.body.code]).toEqual([409, "NOT_HELD"]);
    expect((await lift("refunds", crypto.randomUUID(), "staff_1:finance")).status).toBe(404);
    // Resolving a hold as made: the same people, and only on one that is held.
    const resolve = (kind: string, target: string, staff: string) => call("POST", `/v1/staff/${kind}/${target}/resolve-hold`, { staff, key: key() });
    expect((await resolve("payouts", payoutId, "staff_2:support")).status).toBe(403);
    expect((await resolve("payouts", payoutId, "staff_1:finance")).body.code).toBe("NOT_HELD");
    expect((await resolve("refunds", crypto.randomUUID(), "staff_1:finance")).status).toBe(404);
    expect((await call("POST", `/v1/staff/payouts/${payoutId}/lift-hold`, { staff: "staff_1:finance" })).body.code).toBe("IDEMPOTENCY_KEY_INVALID");
  });

  it("ruling a payout never made: finance and administrators, two different people, with evidence from the list", async () => {
    const { dealId, buyer, seller } = await agreedOverHttp();
    const payment = await call("POST", `/v1/deals/${dealId}/payments`, { user: buyer });
    sim.customerPays(payment.body.paymentId);
    await deliverCallbacks();
    await processInbox(context(), pass);
    await call("POST", `/v1/deals/${dealId}/deliver`, { user: seller, key: key() });
    await call("POST", `/v1/deals/${dealId}/accept-delivery`, { user: buyer, key: key() });
    const payoutId = (await db.app.query("SELECT id FROM app.payouts WHERE deal_id = $1", [dealId])).rows[0].id as string;
    const propose = (staff: string, body: unknown = { evidence: "PROVIDER_SUPPORT_CONFIRMED_NONE" }, target = `payouts/${payoutId}`) =>
      call("POST", `/v1/staff/${target}/not-made`, { staff, key: key(), body });

    expect((await propose("staff_2:support")).status).toBe(403);
    expect((await propose("staff_1:finance", { evidence: "I looked" })).status).toBe(400);
    expect((await propose("staff_1:finance", { evidence: "PROVIDER_DASHBOARD_SHOWS_NONE", note: "x" })).status).toBe(400);
    const notSent = await propose("staff_1:finance");
    expect([notSent.status, notSent.body.code]).toEqual([409, "NOT_UNKNOWN"]);
    expect((await propose("staff_1:finance", undefined, `refunds/${crypto.randomUUID()}`)).status).toBe(404);
    expect((await call("GET", "/v1/staff/not-made", { staff: "staff_2:support" })).status).toBe(403);

    // Sent, its request lost to an outage before the provider had it, and a day goes by.
    sim.faults.outages = 1;
    await processOutbox(context(), pass);
    expect((await db.app.query("SELECT state FROM app.payouts WHERE id = $1", [payoutId])).rows[0].state).toBe("SUBMITTED");
    await db.owner.query("UPDATE app.payouts SET unanswered_at = unanswered_at - interval '1 hour', sender_until = NULL WHERE id = $1", [payoutId]);
    clock.now += 25 * 3_600_000;

    const put = await propose("staff_1:finance");
    expect([put.status, put.body.state, put.body.proposedBy]).toEqual([200, "OPEN", "staff_1"]);
    const listed = await call("GET", "/v1/staff/not-made", { staff: "staff_3:administrator" });
    expect(listed.body.rulings.map((r: { id: string }) => r.id)).toContain(put.body.id);
    const decide = (verb: string, staff: string) => call("POST", `/v1/staff/not-made/${put.body.id}/${verb}`, { staff, key: key() });
    expect((await decide("approve", "staff_4:compliance")).status).toBe(403);
    const own = await decide("approve", "staff_1:finance");
    expect([own.status, own.body.code]).toEqual([403, "SAME_PERSON"]);
    const approved = await decide("approve", "staff_3:administrator");
    expect([approved.status, approved.body.state, approved.body.decidedBy]).toEqual([200, "APPROVED", "staff_3"]);
    const late = await decide("refuse", "staff_3:administrator");
    expect([late.status, late.body.code]).toEqual([409, "CHANGE_CLOSED"]);
    expect((await call("POST", `/v1/staff/not-made/${crypto.randomUUID()}/approve`, { staff: "staff_1:finance", key: key() })).status).toBe(404);
    expect((await call("POST", `/v1/staff/not-made/${crypto.randomUUID()}/refuse`, { staff: "staff_1:finance", key: key() })).status).toBe(404);
    expect((await call("POST", `/v1/staff/not-made/${put.body.id}/approve`, { staff: "staff_3:administrator" })).body.code).toBe("IDEMPOTENCY_KEY_INVALID");
  });

  it("the buyer gets the handover code once, and the seller's correct code accepts the deal", async () => {
    const { dealId, buyer, seller } = await agreedOverHttp({ delivery: { method: "in_person_code", deadline: START + 30 * 24 * 3_600_000 } });
    const payment = await call("POST", `/v1/deals/${dealId}/payments`, { user: buyer });
    sim.customerPays(payment.body.paymentId);
    await deliverCallbacks();
    await processInbox(context(), pass);

    const codeUrl = `/v1/deals/${dealId}/handover-code`;
    const request = key();
    const issued = await call("POST", codeUrl, { user: buyer, key: request });
    expect(issued.status).toBe(201);
    expect(issued.body.code).toMatch(/^\d{6}$/);
    const again = await call("POST", codeUrl, { user: buyer, key: request });
    expect([again.status, again.body.code, again.headers["idempotent-replayed"]]).toEqual([201, null, "true"]);
    expect((await call("POST", codeUrl, { user: seller, key: key() })).status).toBe(403);

    const enter = (code: unknown) => call("POST", `/v1/deals/${dealId}/handover`, { user: seller, key: key(), body: { code } });
    expect((await enter("12345")).status).toBe(400);
    expect((await enter(123456)).status).toBe(400);
    const wrong = await enter(issued.body.code === "000000" ? "000001" : "000000");
    expect([wrong.status, wrong.body]).toEqual([200, { accepted: false, triesLeft: 4 }]);
    // The seller cannot mark an in-person deal delivered alone: only the buyer's code does.
    const alone = await call("POST", `/v1/deals/${dealId}/deliver`, { user: seller, key: key() });
    expect([alone.status, alone.body.code]).toEqual([409, "USE_THE_HANDOVER_CODE"]);
    const right = await enter(issued.body.code);
    expect([right.status, right.body.accepted, right.body.deal.state]).toEqual([200, true, "ACCEPTED"]);
  });

  it("the permission table matches the staff roles document", () => {
    expect(STAFF_PERMISSIONS["payout.approve"]).toEqual(["administrator", "finance"]);
    expect(STAFF_PERMISSIONS["payouts.pause"]).toEqual(["administrator", "finance"]);
    expect(STAFF_PERMISSIONS["payout.requeue"]).toEqual(["administrator", "finance"]);
    expect(STAFF_PERMISSIONS["dispute.decide"]).toEqual(["administrator", "dispute_handler"]);
    expect(STAFF_PERMISSIONS["refund.requeue"]).toEqual(["administrator", "finance"]);
    expect(STAFF_PERMISSIONS["transfer.lift_hold"]).toEqual(["administrator", "finance"]);
    expect(allowed({ staffId: "s", role: "dispute_handler" }, "agreement.read")).toBe(true);
    expect(allowed({ staffId: "s", role: "identity_reviewer" }, "agreement.read")).toBe(false);
    for (const route of routes) expect(route.access === "staff").toBe(route.permission !== undefined);
    // Every staff action that changes something takes an idempotency key; signing out changes nothing but the session.
    for (const route of routes)
      if (route.access === "staff" && route.method !== "GET" && route.permission !== "staff.self") expect(route.idempotent, route.path).toBe(true);
  });

  it("the test sign-in can never be used with real money", () => {
    expect(() => buildServer({ ctx: context({ mode: "live" }), auth: testAuthenticator() })).toThrow("must not be used in live mode");
  });
});

describe("refusals", () => {
  it("are problem details with a stable code and nothing internal", async () => {
    const { dealId, seller } = await proposedOverHttp();
    const early = await call("POST", `/v1/deals/${dealId}/accept`, { user: seller, key: key(), body: { version: 1 } });
    expect(early.status).toBe(409);
    expect(early.headers["content-type"]).toContain("application/problem+json");
    expect(early.body).toEqual({
      type: "urn:escrow:problem:points_not_confirmed",
      title: "Every key point must be confirmed before the terms can be accepted",
      status: 409,
      code: "POINTS_NOT_CONFIRMED",
      missing: [...KEY_POINTS],
    });
  });

  it("a body in the wrong form is refused before anything is done, and says what is wrong", async () => {
    const buyer = kit.person();
    const send = (options: Options) => call("POST", "/v1/deals", { user: buyer, key: key(), ...options });
    const good = { side: "buyer", counterpartyId: kit.person(), terms: terms() };

    const notJson = await send({ raw: "{ not json" });
    expect([notJson.status, notJson.body.code]).toEqual([400, "INVALID_REQUEST"]);
    expect(notJson.body.issues).toEqual([{ path: "", message: "the body is not valid JSON" }]);
    expect((await send({ raw: Buffer.from([0xff, 0xfe]) })).status).toBe(400);

    const extra = await send({ body: { ...good, note: "pay me directly" } });
    expect(extra.status).toBe(400);
    const wrongType = await send({ body: { ...good, terms: { ...good.terms, price: { amount: 5800000, currency: "ETB" } } } });
    expect(wrongType.body.issues[0].path).toBe("terms.price.amount");
    expect((await send({ body: { ...good, side: "broker" } })).status).toBe(400);
    expect((await send({})).status).toBe(400);
    expect(unexpected).toEqual([]);
  });

  it("terms that are well formed but not allowed are refused by the deal rules", async () => {
    const buyer = kit.person();
    const seller = kit.person();
    const send = (change: Parameters<typeof terms>[0]) =>
      call("POST", "/v1/deals", { user: buyer, key: key(), body: { side: "buyer", counterpartyId: seller, terms: terms(change) } });
    const noPoints = await send({ acceptancePoints: [] });
    expect([noPoints.status, noPoints.body.code, noPoints.body.problems]).toEqual([422, "INVALID_TERMS", ["there must be 1 to 12 acceptance points"]]);
    expect(noPoints.body.checks).toEqual([{ code: "POINTS_COUNT", min: 1, max: 12 }]);
    // Too many points, or a point too long, are told as codes too, not refused as a malformed request (review of #94).
    const many = await send({ acceptancePoints: Array.from({ length: 13 }, (_, n) => `Point ${n}`) });
    expect([many.status, many.body.checks]).toEqual([422, [{ code: "POINTS_COUNT", min: 1, max: 12 }]]);
    const long = await send({ acceptancePoints: ["x".repeat(141)] });
    expect([long.status, long.body.checks]).toEqual([422, [{ code: "POINT_LENGTH", min: 1, max: 140 }]]);
    const tooBig = await send({ price: { amount: "30000000", currency: "ETB" } });
    expect([tooBig.status, tooBig.body.code]).toEqual([422, "OVER_LIMITS"]);
    expect(tooBig.body.reasons).toContainEqual({ code: "OVER_LAUNCH_CAP_DEAL" });
  });

  it("a provider outage is reported as temporary", async () => {
    const { dealId, buyer } = await agreedOverHttp();
    sim.faults.outages = 1;
    // Traced (ADR 0012): a refusal that says the service failed (5xx) marks its span failed; one that does not, not.
    const spans: FinishedSpan[] = [];
    startTracing({ add: (span) => void spans.push(span) }, 1);
    try {
      const down = await call("POST", `/v1/deals/${dealId}/payments`, { user: buyer });
      expect([down.status, down.body.code]).toEqual([503, "PROVIDER_UNAVAILABLE"]);
      expect((await call("POST", `/v1/deals/${dealId}/payments`, { user: buyer })).status).toBe(200);
      expect((await call("GET", "/healthz")).status).toBe(200);
    } finally {
      stopTracing();
    }
    expect(spans.map((span) => [span.name, span.failed, span.attributes["http.response.status_code"], span.attributes["error.type"]])).toEqual([
      ["POST /v1/deals/:id/payments", true, 503, "PROVIDER_UNAVAILABLE"],
      ["POST /v1/deals/:id/payments", false, 200, undefined],
    ]);
  });

  it("the wrong content type, an oversized body, a bad address and an unknown route are each refused cleanly", async () => {
    const buyer = kit.person();
    const text = await call("POST", "/v1/deals", { user: buyer, key: key(), raw: "side=buyer", headers: { "content-type": "text/plain" } });
    expect([text.status, text.body.code]).toEqual([415, "UNSUPPORTED_MEDIA_TYPE"]);
    const huge = await call("POST", "/v1/deals", { user: buyer, key: key(), raw: JSON.stringify({ filler: "x".repeat(70_000) }) });
    expect([huge.status, huge.body.code]).toEqual([413, "PAYLOAD_TOO_LARGE"]);
    const badUrl = await call("GET", "/v1/deals/%E0%A4%A", { user: buyer });
    expect([badUrl.status, badUrl.body.code]).toEqual([400, "INVALID_REQUEST"]);
    const unknown = await call("GET", "/v1/nothing-here");
    expect([unknown.status, unknown.body.code]).toEqual([404, "NOT_FOUND"]);
    expect(unexpected).toEqual([]);
  });

  it("an unexpected failure tells the caller nothing and tells the operator everything", async () => {
    const broken = buildServer({
      ctx: context({ parties: { levelOf: () => Promise.reject(new Error("directory password=hunter2 is wrong")) } }),
      auth: testAuthenticator(),
      onError: (error) => unexpected.push(error),
    });
    const response = await broken.inject({
      method: "POST",
      url: "/v1/deals",
      headers: { "x-test-user": kit.person(), "idempotency-key": key(), "content-type": "application/json" },
      payload: JSON.stringify({ side: "buyer", counterpartyId: kit.person(), terms: terms() }),
    });
    expect(response.statusCode).toBe(500);
    expect(JSON.parse(response.body)).toEqual({
      type: "urn:escrow:problem:internal",
      title: "Something went wrong on our side",
      status: 500,
      code: "INTERNAL",
    });
    expect(response.body).not.toContain("hunter2");
    expect(unexpected).toHaveLength(1);

    // With nobody listening for errors the answer is the same.
    const silent = buildServer({ ctx: context({ parties: { levelOf: () => Promise.reject(new Error("x")) } }), auth: testAuthenticator() });
    const quiet = await silent.inject({
      method: "POST",
      url: "/v1/deals",
      headers: { "x-test-user": kit.person(), "idempotency-key": key(), "content-type": "application/json" },
      payload: JSON.stringify({ side: "buyer", counterpartyId: kit.person(), terms: terms() }),
    });
    expect(quiet.statusCode).toBe(500);
    await broken.close();
    await silent.close();
  });

  it("only the framework's own errors are treated as the caller's mistake", async () => {
    const failing = (error: Error) => {
      const server = buildServer({ ctx: context({ parties: { levelOf: () => Promise.reject(error) } }), auth: testAuthenticator() });
      return server
        .inject({
          method: "POST",
          url: "/v1/deals",
          headers: { "x-test-user": kit.person(), "idempotency-key": key(), "content-type": "application/json" },
          payload: JSON.stringify({ side: "buyer", counterpartyId: kit.person(), terms: terms() }),
        })
        .finally(() => server.close());
    };
    // A library error that happens to carry a 400 is still our failure, not the caller's.
    expect((await failing(Object.assign(new Error("upstream said no"), { statusCode: 400, code: "ERR_BAD_REQUEST" }))).statusCode).toBe(500);
    expect((await failing(Object.assign(new Error("framework"), { statusCode: 400, code: "FST_ERR_SOMETHING" }))).statusCode).toBe(400);
    expect((await failing(Object.assign(new Error("framework"), { statusCode: 500, code: "FST_ERR_SOMETHING" }))).statusCode).toBe(500);
  });

  it("an error code it does not know is sent as an internal error with no details", () => {
    expect(problem({ code: "SOMETHING_NEW", reason: "secret" })).toEqual({
      status: 500,
      body: { type: "urn:escrow:problem:internal", title: "Something went wrong on our side", status: 500, code: "INTERNAL" },
    });
  });
});

describe("provider callbacks", () => {
  it("are accepted only with a valid signature over the exact bytes sent", async () => {
    const { dealId, buyer } = await agreedOverHttp();
    const payment = await call("POST", `/v1/deals/${dealId}/payments`, { user: buyer });
    sim.customerPays(payment.body.paymentId);
    const [callback] = sim.takeDueCallbacks();
    if (callback === undefined) throw new Error("no callback");
    const raw = Buffer.from(callback.rawBody);
    const url = "/v1/webhooks/providers/sim";

    const forged = sim.forgeCallback("collection", payment.body.paymentId);
    const rejected = await call("POST", url, { raw: Buffer.from(forged.rawBody), headers: forged.headers });
    expect([rejected.status, rejected.body.code]).toEqual([401, "CALLBACK_REJECTED"]);
    // The same content with one space added is different bytes, so the signature no longer matches.
    expect((await call("POST", url, { raw: `${raw.toString("utf8")} `, headers: callback.headers })).status).toBe(401);
    expect((await call("POST", url, { raw })).status).toBe(401);
    expect((await call("POST", "/v1/webhooks/providers/other", { raw, headers: callback.headers })).status).toBe(404);

    // The genuine one is accepted, and accepted again when the provider repeats it.
    expect(await call("POST", url, { raw, headers: { [SIGNATURE_HEADER]: callback.headers[SIGNATURE_HEADER] ?? "" } })).toMatchObject({
      status: 200,
      body: { received: true },
    });
    expect((await call("POST", url, { raw, headers: callback.headers })).status).toBe(200);
    const stored = await db.app.query("SELECT count(*)::int AS n FROM app.inbox WHERE reference = $1", [payment.body.paymentId]);
    expect(stored.rows[0].n).toBe(1);
  });
});

describe("signing in over HTTP (docs/adr/0005-sign-in.md)", () => {
  it("proves a number, sets a PIN, and the session it gives signs the person in", async () => {
    clock.now = START + 400 * 24 * 3_600_000;
    const phone = "+251911505050";
    expect((await call("POST", "/v1/auth/codes", { body: { phone: "0811" } })).body.code).toBe("INVALID_PHONE");
    expect((await call("POST", "/v1/auth/codes", { body: { number: phone } })).body.code).toBe("INVALID_REQUEST");
    const sent = await call("POST", "/v1/auth/codes", { body: { phone: "0911 50 50 50" } });
    expect(sent.status).toBe(202);
    expect((await call("POST", "/v1/auth/codes", { body: { phone } })).status).toBe(429);
    const wrong = await call("POST", `/v1/auth/codes/${sent.body.challengeId}/verify`, { body: { code: "000000" } });
    expect([wrong.status, wrong.body.code, wrong.body.triesLeft]).toEqual([422, "CODE_WRONG", 4]);
    const proven = await call("POST", `/v1/auth/codes/${sent.body.challengeId}/verify`, { body: { code: kit.sms.lastCodeTo(phone) } });
    expect([proven.status, proven.body.hasAccount]).toEqual([200, false]);
    expect((await call("POST", "/v1/auth/pin", { body: { proof: proven.body.proof, pin: "111111" } })).body).toMatchObject({
      code: "WEAK_PIN",
      reason: "TOO_EASY",
    });
    const signedIn = await call("POST", "/v1/auth/pin", { body: { proof: proven.body.proof, pin: "583920" } });
    expect([signedIn.status, signedIn.body.created]).toEqual([200, true]);
    const bearer = { authorization: `Bearer ${signedIn.body.session}` };

    // The session signs the person in, like any other: they can start a deal.
    const listed = await call("GET", "/v1/auth/sessions", { headers: bearer });
    expect([listed.status, listed.body.sessions.length, listed.body.sessions[0].current]).toEqual([200, 1, true]);
    expect((await call("GET", "/v1/deals/01900000-0000-7000-8000-000000000000", { headers: bearer })).status).toBe(404);
    // The test header has no session: session routes refuse it.
    expect((await call("GET", "/v1/auth/sessions", { user: "user_1" })).body.code).toBe("NO_SESSION");

    const stepWrong = await call("POST", "/v1/auth/step-up", { headers: bearer, body: { pin: "000001" } });
    expect([stepWrong.status, stepWrong.body.code, stepWrong.body.triesLeft]).toEqual([422, "PIN_WRONG", 4]);
    expect((await call("POST", "/v1/auth/step-up", { headers: bearer, body: { pin: "583920" } })).status).toBe(200);

    const again = await call("POST", "/v1/auth/device", { body: { device: signedIn.body.device, pin: "583920" } });
    expect([again.status, again.body.device]).toEqual([200, null]);
    const other = { authorization: `Bearer ${again.body.session}` };
    const both = await call("GET", "/v1/auth/sessions", { headers: bearer });
    const otherId = both.body.sessions.find((s: { current: boolean }) => !s.current).id;
    expect((await call("POST", `/v1/auth/sessions/${otherId}/end`, { headers: bearer })).status).toBe(200);
    expect((await call("GET", "/v1/auth/sessions", { headers: other })).status).toBe(401);
    expect((await call("POST", "/v1/auth/device", { body: { device: "d".repeat(43), pin: "583920" } })).status).toBe(401);

    // A money action asks for the PIN again once five minutes have passed since it was last given.
    const nowhere = "/v1/deals/01900000-0000-7000-8000-000000000000/accept-delivery";
    clock.now += 6 * 60_000;
    const stale = await call("POST", nowhere, { headers: bearer, key: key() });
    expect([stale.status, stale.body.code]).toEqual([403, "STEP_UP_NEEDED"]);
    expect((await call("POST", "/v1/auth/step-up", { headers: bearer, body: { pin: "583920" } })).status).toBe(200);
    expect((await call("POST", nowhere, { headers: bearer, key: key() })).body.code).toBe("NOT_FOUND");
    // The test header, which exists only in test mode, is not asked.
    expect((await call("POST", nowhere, { user: "user_1", key: key() })).body.code).toBe("NOT_FOUND");

    expect((await call("POST", "/v1/auth/sign-out", { headers: bearer })).body).toEqual({ signedOut: true });
    expect((await call("GET", "/v1/auth/sessions", { headers: bearer })).status).toBe(401);
  });
});

describe("staff ending a person's sessions in an account-takeover incident (docs/04, section 9)", () => {
  it("signs them out everywhere and forgets their trusted devices, with who and why kept in their sealed history", async () => {
    resetAddressLimits();
    clock.now += 3 * 3_600_000;
    const phone = "+251911606060";
    const sent = await call("POST", "/v1/auth/codes", { body: { phone } });
    const proven = await call("POST", `/v1/auth/codes/${sent.body.challengeId}/verify`, { body: { code: kit.sms.lastCodeTo(phone) } });
    const signedIn = await call("POST", "/v1/auth/pin", { body: { proof: proven.body.proof, pin: "583920" } });
    const second = await call("POST", "/v1/auth/device", { body: { device: signedIn.body.device, pin: "583920" } });
    const bearers = [signedIn.body.session, second.body.session].map((session: string) => ({ authorization: `Bearer ${session}` }));
    for (const headers of bearers) expect((await call("GET", "/v1/auth/sessions", { headers })).status).toBe(200);
    const accountId = (await db.app.query("SELECT account_id FROM app.sessions WHERE ended_at IS NULL ORDER BY created_at DESC LIMIT 1")).rows[0]
      .account_id as string;

    // What someone who took the account over might have added: a passkey, a linked Telegram account and a link code not yet used.
    const at = new Date(clock.now);
    const { mode } = (await db.owner.query("SELECT mode FROM app.accounts WHERE id = $1", [accountId])).rows[0] as { mode: string };
    await db.owner.query(
      "INSERT INTO app.passkeys (account_id, credential_id, public_key, backed_up, created_at, last_used_at) VALUES ($1, 'aaaaBBBBccccDDDD0001', '\\x01', false, $2, $2)",
      [accountId, at],
    );
    await db.owner.query("INSERT INTO app.telegram_links (person_id, mode, telegram_user_id, chat_id, linked_at) VALUES ($1, $2, 990001, 990001, $3)", [
      accountId,
      mode,
      at,
    ]);
    await db.owner.query(
      "INSERT INTO app.telegram_link_codes (code_hash, person_id, mode, made_at, expires_at) VALUES (repeat('ab', 32), $1, $2, $3::timestamptz, $3::timestamptz + interval '10 minutes')",
      [accountId, mode, at],
    );

    const end = (staff: string, body: unknown, id = accountId, k = key()) => call("POST", `/v1/staff/accounts/${id}/sessions/end-all`, { staff, body, key: k });
    expect((await end("staff_1:finance", { reason: "takeover_suspected" })).status).toBe(403);
    expect((await end("staff_2:support", { reason: "because" })).status).toBe(400);
    expect((await end("staff_2:support", { reason: "takeover_suspected" }, "01900000-0000-7000-8000-000000000000")).body.code).toBe("NOT_FOUND");

    const once = key();
    const done = await end("staff_2:support", { reason: "takeover_suspected" }, accountId, once);
    expect([done.status, done.body]).toEqual([200, { accountId, sessionsEnded: 2, devicesForgotten: 1, passkeysRemoved: 1, telegramUnlinked: 1 }]);
    // Nothing they added lets them back in (review of #183): a passkey signs in without an SMS code.
    expect((await db.owner.query("SELECT removed_at IS NOT NULL AS gone FROM app.passkeys WHERE account_id = $1", [accountId])).rows).toEqual([{ gone: true }]);
    expect((await db.owner.query("SELECT unlinked_by FROM app.telegram_links WHERE person_id = $1", [accountId])).rows).toEqual([{ unlinked_by: "by_staff" }]);
    expect((await db.owner.query("SELECT used_at IS NOT NULL AS used FROM app.telegram_link_codes WHERE person_id = $1", [accountId])).rows).toEqual([
      { used: true },
    ]);
    expect((await end("staff_2:support", { reason: "takeover_suspected" }, accountId, once)).body.sessionsEnded).toBe(2);
    // Signed out everywhere, and the trusted device no longer signs in with the PIN alone.
    for (const headers of bearers) expect((await call("GET", "/v1/auth/sessions", { headers })).status).toBe(401);
    expect((await call("POST", "/v1/auth/device", { body: { device: signedIn.body.device, pin: "583920" } })).status).toBe(401);
    const kept = await db.app.query("SELECT event, by_staff, reason FROM app.auth_events WHERE account_id = $1 AND event = 'ended_by_staff'", [accountId]);
    expect(kept.rows).toEqual([{ event: "ended_by_staff", by_staff: "staff_2", reason: "takeover_suspected" }]);
    // With the SMS code and the PIN, the person signs in again.
    clock.now += 2 * 60_000;
    const again = await call("POST", "/v1/auth/codes", { body: { phone } });
    const reproven = await call("POST", `/v1/auth/codes/${again.body.challengeId}/verify`, { body: { code: kit.sms.lastCodeTo(phone) } });
    expect((await call("POST", "/v1/auth/pin", { body: { proof: reproven.body.proof, pin: "583920" } })).status).toBe(200);
    // A second time ends what was opened since.
    expect((await end("staff_3:administrator", { reason: "person_asked" })).body).toEqual({
      accountId,
      sessionsEnded: 1,
      devicesForgotten: 1,
      passkeysRemoved: 0,
      telegramUnlinked: 0,
    });
  });
});

describe("review of #65 and #66: the PIN before every money action, and limits by address", () => {
  /** A person signed in for real whose PIN was given more than five minutes ago. */
  async function staleSession(): Promise<Record<string, string>> {
    resetAddressLimits();
    const phone = `+2519${String(20_000_000 + Math.floor(Math.random() * 70_000_000))}`;
    clock.now += 3 * 3_600_000;
    const sent = await call("POST", "/v1/auth/codes", { body: { phone } });
    const proven = await call("POST", `/v1/auth/codes/${sent.body.challengeId}/verify`, { body: { code: kit.sms.lastCodeTo(phone) } });
    const signedIn = await call("POST", "/v1/auth/pin", { body: { proof: proven.body.proof, pin: "583920" } });
    clock.now += 6 * 60_000;
    return { authorization: `Bearer ${signedIn.body.session}` };
  }

  const deal = "/v1/deals/01900000-0000-7000-8000-000000000000";
  const LINK_TERMS = {
    category: "phone_electronics",
    item: { title: "Phone", condition: "New", included: "" },
    price: { amount: "100000", currency: "ETB" },
    feePayer: "seller",
    delivery: { method: "shipped", hours: 72 },
    inspectionHours: 24,
    acceptancePoints: ["It turns on"],
    returnRule: "return_for_refund",
  };
  const STEP_UP_ROUTES = [
    // Who belongs to an organisation, and in which role, decides who may act on its money.
    ["/v1/orgs/:id/invites", { role: "viewer" }],
    // An API key acts for the organisation without anyone at a screen (ADR 0007).
    ["/v1/orgs/:id/keys", { name: "Shop", scopes: ["deals.read"] }],
    // A webhook's address is told of the organisation's deals.
    ["/v1/orgs/:id/webhooks", { url: "https://hooks.example.com/escrow", events: ["deal.funded"] }],
    ["/v1/orgs/:id/webhooks/:endpointId/rotate-secret", undefined],
    ["/v1/orgs/:id/members/:memberId/role", { role: "viewer" }],
    ["/v1/orgs/:id/members/:memberId/remove", undefined],
    // A payment link's terms are the organisation's acceptance, for every deal made from it.
    ["/v1/orgs/:id/links", { terms: LINK_TERMS }],
    ["/v1/orgs/:id/links/:linkId/terms", { terms: LINK_TERMS }],
    ["/v1/deals/:id/cancel-requests", {}],
    ["/v1/deals/:id/cancel-requests/:requestId/answer", { agree: true }],
    ["/v1/deals/:id/dispute-offers", { kind: "RELEASE" }],
    ["/v1/deals/:id/dispute-offers/:offerId/answer", { accept: true }],
    ["/v1/deals/:id/accept-delivery", undefined],
    ["/v1/deals/:id/handover-code", undefined],
    // Adding or removing a passkey changes how the person signs in.
    ["/v1/auth/passkeys/options", undefined],
    ["/v1/auth/passkeys/:id/remove", undefined],
  ] as const;

  it("asks for the PIN on every action that can move money, and only those (docs/04)", async () => {
    expect(routes.filter((route) => route.stepUp !== undefined).map((route) => route.path)).toEqual(STEP_UP_ROUTES.map(([path]) => path));
    const bearer = await staleSession();
    for (const [path, body] of STEP_UP_ROUTES) {
      const url = path
        .replace(":id", "01900000-0000-7000-8000-000000000000")
        .replace(":requestId", "01900000-0000-7000-8000-000000000001")
        .replace(":offerId", "01900000-0000-7000-8000-000000000002")
        .replace(":memberId", "user_2")
        .replace(":linkId", "01900000-0000-7000-8000-000000000003");
      const refused = await call("POST", url, { headers: bearer, key: key(), ...(body === undefined ? {} : { body }) });
      expect([path, refused.status, refused.body.code]).toEqual([path, 403, "STEP_UP_NEEDED"]);
    }
    // Declining an offer or a request to cancel moves nothing: no PIN.
    expect(
      (await call("POST", `${deal}/dispute-offers/01900000-0000-7000-8000-000000000002/answer`, { headers: bearer, key: key(), body: { accept: false } })).body
        .code,
    ).toBe("NOT_FOUND");
    expect(
      (await call("POST", `${deal}/cancel-requests/01900000-0000-7000-8000-000000000001/answer`, { headers: bearer, key: key(), body: { agree: false } })).body
        .code,
    ).toBe("NOT_FOUND");
  });

  it("fails closed: a caller with no session and not the test header is always asked", async () => {
    const noSession = buildServer({
      ctx: context(),
      auth: { modes: ["test", "live"], user: () => Promise.resolve({ userId: "user_9" }), staff: () => Promise.resolve(null) },
    });
    const response = await noSession.inject({ method: "POST", url: `${deal}/accept-delivery`, headers: { "idempotency-key": key() } });
    expect(JSON.parse(response.body).code).toBe("STEP_UP_NEEDED");
  });

  it("limits codes and tries by the caller's address, and believes a forwarded address only from a trusted proxy", async () => {
    resetAddressLimits();
    const number = () => `+2519${String(30_000_000 + Math.floor(Math.random() * 60_000_000))}`;
    for (let n = 0; n < ADDRESS_LIMITS.codesPerHour; n += 1) expect((await call("POST", "/v1/auth/codes", { body: { phone: number() } })).status).toBe(202);
    const over = await call("POST", "/v1/auth/codes", { body: { phone: number() } });
    expect([over.status, over.body.code]).toEqual([429, "TOO_MANY_REQUESTS"]);
    // An untrusted caller cannot choose its address by the header.
    expect((await call("POST", "/v1/auth/codes", { body: { phone: number() }, headers: { "x-forwarded-for": "203.0.113.7" } })).status).toBe(429);

    resetAddressLimits();
    const behind = buildServer({ ctx: context(), auth: testAuthenticator(), trustProxy: ["127.0.0.1"] });
    const from = (address: string) =>
      behind.inject({
        method: "POST",
        url: "/v1/auth/codes",
        headers: { "content-type": "application/json", "x-forwarded-for": address },
        payload: JSON.stringify({ phone: number() }),
      });
    for (let n = 0; n < ADDRESS_LIMITS.codesPerHour; n += 1) expect((await from("203.0.113.8")).statusCode).toBe(202);
    expect((await from("203.0.113.8")).statusCode).toBe(429);
    expect((await from("203.0.113.9")).statusCode).toBe(202);

    // A caller that is not a trusted proxy cannot choose its address, even where proxies are trusted.
    resetAddressLimits();
    const elsewhere = buildServer({ ctx: context(), auth: testAuthenticator(), trustProxy: ["10.0.0.1"] });
    const untrusted = (forwarded: string) =>
      elsewhere.inject({
        method: "POST",
        url: "/v1/auth/codes",
        remoteAddress: "198.51.100.4",
        headers: { "content-type": "application/json", "x-forwarded-for": forwarded },
        payload: JSON.stringify({ phone: number() }),
      });
    for (let n = 0; n < ADDRESS_LIMITS.codesPerHour; n += 1) expect((await untrusted(`203.0.113.${n}`)).statusCode).toBe(202);
    expect((await untrusted("203.0.113.200")).statusCode).toBe(429);
    // Even a trusted proxy that forwards no address is counted: nothing is skipped without the web app's secret.
    resetAddressLimits();
    const proxyAlone = () =>
      elsewhere.inject({
        method: "POST",
        url: "/v1/auth/codes",
        remoteAddress: "10.0.0.1",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ phone: number() }),
      });
    for (let n = 0; n < ADDRESS_LIMITS.codesPerHour; n += 1) expect((await proxyAlone()).statusCode).toBe(202);
    expect((await proxyAlone()).statusCode).toBe(429);

    // The web app shows its secret: it names the person's address, or none when it limits by address itself.
    resetAddressLimits();
    const secret = "w".repeat(32);
    const reported: unknown[] = [];
    const withSecret = buildServer({ ctx: context(), auth: testAuthenticator(), webClientSecret: secret, onError: (error) => reported.push(error) });
    const fromWeb = (headers: Record<string, string>) =>
      withSecret.inject({
        method: "POST",
        url: "/v1/auth/codes",
        headers: { "content-type": "application/json", ...headers },
        payload: JSON.stringify({ phone: number() }),
      });
    for (let n = 0; n < ADDRESS_LIMITS.codesPerHour; n += 1)
      expect((await fromWeb({ "x-escrow-client": secret, "x-client-address": "203.0.113.50" })).statusCode).toBe(202);
    expect((await fromWeb({ "x-escrow-client": secret, "x-client-address": "203.0.113.50" })).statusCode).toBe(429);
    expect((await fromWeb({ "x-escrow-client": secret, "x-client-address": "203.0.113.51" })).statusCode).toBe(202);
    for (let n = 0; n <= ADDRESS_LIMITS.codesPerHour; n += 1) expect((await fromWeb({ "x-escrow-client": secret })).statusCode).toBe(202);
    // No secret shown: the socket's address is counted, whatever address is named.
    resetAddressLimits();
    for (let n = 0; n < ADDRESS_LIMITS.codesPerHour; n += 1) expect((await fromWeb({ "x-client-address": `203.0.113.${100 + n}` })).statusCode).toBe(202);
    expect((await fromWeb({ "x-client-address": "203.0.113.120" })).statusCode).toBe(429);
    // A secret shown that does not match is a set-up mistake: refused loudly, reported once, never one quiet bucket.
    // Another length or bytes outside ASCII are only wrong: never an error, never a hint.
    for (const wrong of ["x".repeat(32), "short", `${"w".repeat(31)}é`, "w".repeat(64)]) {
      const refused = await fromWeb({ "x-escrow-client": wrong, "x-client-address": "203.0.113.60" });
      expect([refused.statusCode, JSON.parse(refused.body).code]).toEqual([503, "MISCONFIGURED"]);
    }
    expect(reported.length).toBeLessThanOrEqual(1);
    // An API with no secret refuses one shown too: the two apps disagree.
    const without = buildServer({ ctx: context(), auth: testAuthenticator() });
    const shown = await without.inject({
      method: "POST",
      url: "/v1/auth/codes",
      headers: { "content-type": "application/json", "x-escrow-client": secret },
      payload: JSON.stringify({ phone: number() }),
    });
    expect(shown.statusCode).toBe(503);
    // With the secret, an address that is not one names nobody: the web app limits that request itself.
    resetAddressLimits();
    for (let n = 0; n <= ADDRESS_LIMITS.codesPerHour; n += 1)
      expect((await fromWeb({ "x-escrow-client": secret, "x-client-address": "nonsense" })).statusCode).toBe(202);

    // Behind a load balancer that adds the port, a new connection is not a new person.
    resetAddressLimits();
    const balanced = buildServer({ ctx: context(), auth: testAuthenticator(), trustProxy: ["127.0.0.1"] });
    const withPort = (port: number) =>
      balanced.inject({
        method: "POST",
        url: "/v1/auth/codes",
        headers: { "content-type": "application/json", "x-forwarded-for": `203.0.113.77:${port}` },
        payload: JSON.stringify({ phone: number() }),
      });
    for (let n = 0; n < ADDRESS_LIMITS.codesPerHour; n += 1) expect((await withPort(40_000 + n)).statusCode).toBe(202);
    expect((await withPort(50_000)).statusCode).toBe(429);
    // Another person behind the same balancer is counted apart: not everyone in the proxy's one bucket.
    const other = await balanced.inject({
      method: "POST",
      url: "/v1/auth/codes",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.78:40000" },
      payload: JSON.stringify({ phone: number() }),
    });
    expect(other.statusCode).toBe(202);

    resetAddressLimits();
    for (let n = 0; n < ADDRESS_LIMITS.triesPerTenMinutes; n += 1) await call("POST", "/v1/auth/device", { body: { device: "d".repeat(43), pin: "583920" } });
    expect((await call("POST", "/v1/auth/device", { body: { device: "d".repeat(43), pin: "583920" } })).body.code).toBe("TOO_MANY_REQUESTS");
    resetAddressLimits();
  });
});

describe("the service itself", () => {
  it("says when it is running and when it can reach its database", async () => {
    expect(await call("GET", "/healthz")).toMatchObject({ status: 200, body: { status: "ok" } });
    expect(await call("GET", "/readyz")).toMatchObject({ status: 200, body: { status: "ready" } });
    const lost = buildServer({
      ctx: context({ pool: { query: () => Promise.reject(new Error("down")), connect: () => Promise.reject(new Error("down")) } }),
      auth: testAuthenticator(),
    });
    const response = await lost.inject({ method: "GET", url: "/readyz" });
    expect([response.statusCode, JSON.parse(response.body).code]).toEqual([503, "NOT_READY"]);
    await lost.close();
  });

  it("ignores a header that arrives more than once instead of guessing which copy to trust", async () => {
    const response = await app.inject({ method: "GET", url: "/v1/deals/x", headers: { "set-cookie": ["x-test-user=a", "x-test-user=b"] } });
    expect(response.statusCode).toBe(401);
  });

  it("sends the same safety headers on every response", async () => {
    for (const response of [await call("GET", "/healthz"), await call("GET", "/v1/nothing-here"), await call("GET", "/v1/deals/x")]) {
      expect(response.headers["x-content-type-options"]).toBe("nosniff");
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.headers["referrer-policy"]).toBe("no-referrer");
      expect(response.headers["x-request-id"]).toBeTruthy();
    }
  });

  it("describes every endpoint, made from the same table as the routes", async () => {
    const served = await call("GET", "/openapi.json");
    expect(served.status).toBe(200);
    expect(served.body).toEqual(JSON.parse(JSON.stringify(openApi())));
    expect(served.body.openapi).toBe("3.1.0");
    // A refusal's coded mistakes are described, with every code the API can send (docs/05, section 6).
    const problemSchema = served.body.components.schemas.Problem;
    expect(problemSchema.properties.checks.items.properties.code.enum).toEqual([...TERMS_CHECK_CODES]);
    expect(Object.keys(problemSchema.properties)).toEqual(expect.arrayContaining(["code", "checks", "problems", "issues"]));

    const described = Object.entries(served.body.paths as Record<string, Record<string, unknown>>).flatMap(([path, methods]) =>
      Object.keys(methods).map((method) => `${method.toUpperCase()} ${path}`),
    );
    expect(described.sort()).toEqual(routes.map((route) => `${route.method} ${route.path.replace(/:([A-Za-z]+)/g, "{$1}")}`).sort());

    const propose = served.body.paths["/v1/deals"].post;
    expect(propose.parameters).toContainEqual({
      name: "Idempotency-Key",
      in: "header",
      required: true,
      schema: { type: "string", minLength: 1, maxLength: 200 },
    });
    expect(Object.keys(propose.requestBody.content["application/json"].schema.properties)).toEqual(["side", "counterpartyId", "terms"]);
    expect(propose.requestBody.content["application/json"].schema.$schema).toBeUndefined();
    expect(propose["x-access"]).toBe("user");

    const confirm = served.body.paths["/v1/deals/{id}/key-points/{point}/confirm"].post;
    expect(confirm.parameters.map((p: { name: string }) => p.name)).toEqual(["id", "point", "Idempotency-Key"]);
    expect(served.body.paths["/v1/staff/payouts/{id}/approve"].post["x-staff-permission"]).toBe("payout.approve");
    expect(served.body.paths["/v1/deals/{id}"].get.requestBody).toBeUndefined();
  });
});

describe("staff sign-in over HTTP (docs/adr/0005-sign-in.md, section 4)", () => {
  it("enrols on an invitation, then uses the staff session on staff routes until signing out", async () => {
    const made = await inviteStaff(context(), { name: "Meron Alemu", role: "finance", by: "server" });
    if (!made.ok) throw new Error("not invited");
    const device = new SoftAuthenticator("http://localhost:5174", "localhost");

    const options = await call("POST", "/v1/staff-auth/invites/options", { body: { invite: made.value.invite } });
    expect(options.status).toBe(200);
    expect(options.body).toMatchObject({ name: "Meron Alemu", role: "finance" });
    const enrolled = await call("POST", "/v1/staff-auth/invites/passkey", {
      body: { invite: made.value.invite, challengeId: options.body.challengeId, response: device.register(options.body.options) },
    });
    expect(enrolled.status).toBe(201);
    // Used up.
    expect((await call("POST", "/v1/staff-auth/invites/options", { body: { invite: made.value.invite } })).body.code).toBe("INVITE_INVALID");

    const challenge = await call("POST", "/v1/staff-auth/options");
    const signedIn = await call("POST", "/v1/staff-auth/sign-in", {
      body: { challengeId: challenge.body.challengeId, response: device.authenticate(challenge.body.options) },
    });
    expect(signedIn.status).toBe(200);
    const bearer = { authorization: `Bearer ${signedIn.body.session as string}` };
    expect((await call("GET", "/v1/staff-auth/me", { headers: bearer })).body).toEqual({ staffId: made.value.staffId, name: "Meron Alemu", role: "finance" });
    expect((await call("GET", "/v1/staff/work", { headers: bearer })).status).toBe(200);
    // The real session is believed over a test header beside it.
    expect((await call("GET", "/v1/staff-auth/me", { headers: bearer, staff: "someone:administrator" })).body.role).toBe("finance");
    // Finance may not decide disputes, whatever the header says.
    expect((await call("GET", "/v1/staff/disputes/00000000-0000-7000-8000-000000000000?reason=work_queue", { headers: bearer })).status).toBe(403);
    // A staff session is no customer's.
    expect((await call("GET", "/v1/auth/sessions", { headers: bearer })).status).toBe(401);

    expect((await call("POST", "/v1/staff-auth/sign-out", { headers: bearer })).status).toBe(200);
    expect((await call("GET", "/v1/staff-auth/me", { headers: bearer })).status).toBe(401);
  });

  it("refuses the test header as a real staff member, and signing out without a real session", async () => {
    expect((await call("GET", "/v1/staff-auth/me", { staff: "0198a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b:administrator" })).status).toBe(401);
    expect((await call("GET", "/v1/staff-auth/me", { staff: "staff_1:support" })).body).toEqual({ staffId: "staff_1", name: null, role: "support" });
    expect((await call("POST", "/v1/staff-auth/sign-out", { staff: "staff_1:support" })).body.code).toBe("NO_SESSION");
  });

  it("refuses a bad invitation and a wrong passkey with their own problems", async () => {
    expect((await call("POST", "/v1/staff-auth/invites/options", { body: { invite: "x".repeat(43) } })).status).toBe(410);
    expect((await call("POST", "/v1/staff-auth/invites/options", { body: { invite: "short" } })).status).toBe(400);
    const challenge = await call("POST", "/v1/staff-auth/options");
    const stranger = new SoftAuthenticator("http://localhost:5174", "localhost");
    const refused = await call("POST", "/v1/staff-auth/sign-in", {
      body: { challengeId: challenge.body.challengeId, response: stranger.authenticate(challenge.body.options) },
    });
    expect(refused.body.code).toBe("PASSKEY_REFUSED");
  });
});

describe("managing staff over HTTP (docs/04: staff roles and second-person approvals)", () => {
  it("invites, approves, changes a role and disables, each by the roles allowed", async () => {
    const admin = "admin_1:administrator";
    const invited = await call("POST", "/v1/staff/team/invites", { staff: admin, key: key(), body: { name: "Bethlehem Asfaw", role: "support" } });
    expect(invited.status).toBe(201);
    const { changeId, invite } = invited.body as { changeId: string; invite: string };
    expect(typeof invite).toBe("string");
    expect((await call("POST", "/v1/staff-auth/invites/options", { body: { invite } })).body.code).toBe("INVITE_PENDING");
    // Only administrators manage staff; approvers see what waits.
    expect((await call("POST", "/v1/staff/team/invites", { staff: "f_1:finance", key: key(), body: { name: "X", role: "support" } })).status).toBe(403);
    expect((await call("GET", "/v1/staff/team/changes", { staff: "s_1:support" })).status).toBe(403);
    expect((await call("GET", "/v1/staff/team/changes", { staff: "c_1:compliance" })).body.changes).toContainEqual(expect.objectContaining({ changeId }));
    expect((await call("POST", `/v1/staff/team/changes/${changeId}/approve`, { staff: admin, key: key() })).body.code).toBe("SAME_PERSON");
    const approved = await call("POST", `/v1/staff/team/changes/${changeId}/approve`, { staff: "f_1:finance", key: key() });
    expect(approved.status).toBe(200);
    const staffId = approved.body.staffId as string;
    expect((await call("POST", "/v1/staff-auth/invites/options", { body: { invite } })).body.code).toBe("CODE_NEEDED");
    expect((await call("POST", "/v1/staff-auth/invites/options", { body: { invite, code: approved.body.code } })).status).toBe(200);

    const role = await call("POST", `/v1/staff/team/${staffId}/role`, { staff: admin, key: key(), body: { role: "dispute_handler" } });
    expect(role.status).toBe(201);
    expect((await call("POST", `/v1/staff/team/${staffId}/role`, { staff: admin, key: key(), body: { role: "finance" } })).body.code).toBe("CHANGE_OPEN");
    expect((await call("POST", `/v1/staff/team/changes/${role.body.changeId}/refuse`, { staff: "c_1:compliance", key: key() })).body.outcome).toBe("refused");

    expect((await call("GET", "/v1/staff/team", { staff: "f_1:finance" })).status).toBe(403);
    expect((await call("GET", "/v1/staff/team", { staff: admin })).body.members).toContainEqual(
      expect.objectContaining({ staffId, name: "Bethlehem Asfaw", role: "support", enrolled: false, disabledAt: null }),
    );
    expect((await call("POST", `/v1/staff/team/${staffId}/disable`, { staff: admin })).body.code).toBe("IDEMPOTENCY_KEY_INVALID");
    expect((await call("POST", `/v1/staff/team/${staffId}/disable`, { staff: admin, key: key() })).status).toBe(200);
    expect((await call("POST", "/v1/staff-auth/invites/options", { body: { invite } })).body.code).toBe("INVITE_INVALID");
  });
});

describe("review of #74: staff routes answer only the back office, which names each person's address", () => {
  it("refuses staff routes to anyone not showing the back office's secret, once it is set", async () => {
    const office = "o".repeat(32);
    const reported: unknown[] = [];
    const guarded = buildServer({ ctx: context(), auth: testAuthenticator(), officeClientSecret: office, onError: (error) => reported.push(error) });
    const send = (method: "GET" | "POST", url: string, headers: Record<string, string>, body?: unknown) =>
      guarded.inject({
        method,
        url,
        headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
        ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
      });
    const code = (response: { body: string }) => JSON.parse(response.body).code as string;
    // Without the secret, nothing staff answers: not the work queue, not sign-in, not an invitation.
    expect(code(await send("GET", "/v1/staff/work", { "x-test-staff": "f_1:finance" }))).toBe("BACK_OFFICE_ONLY");
    expect(code(await send("POST", "/v1/staff-auth/options", {}))).toBe("BACK_OFFICE_ONLY");
    expect(code(await send("POST", "/v1/staff-auth/invites/options", {}, { invite: "x".repeat(43) }))).toBe("BACK_OFFICE_ONLY");
    // The wrong secret is a set-up mistake, said loudly.
    const wrong = await send("GET", "/v1/staff/work", { "x-test-staff": "f_1:finance", "x-escrow-office": "x".repeat(32) });
    expect([wrong.statusCode, code(wrong)]).toEqual([503, "MISCONFIGURED"]);
    expect(reported.length).toBeLessThanOrEqual(1);
    // With it, staff routes work; customer routes never needed it.
    expect((await send("GET", "/v1/staff/work", { "x-test-staff": "f_1:finance", "x-escrow-office": office })).statusCode).toBe(200);
    expect((await send("GET", "/healthz", {})).statusCode).toBe(200);
    expect((await send("POST", "/v1/auth/codes", {}, { phone: "0911000000" })).statusCode).not.toBe(403);
    // An API without the secret answers staff routes as before (test mode only; live mode will require it).
    const open = buildServer({ ctx: context(), auth: testAuthenticator() });
    expect((await open.inject({ method: "GET", url: "/v1/staff/work", headers: { "x-test-staff": "f_1:finance" } })).statusCode).toBe(200);
  });

  it("counts each staff member's address, and opening an invitation never uses up the tries at signing in", async () => {
    const office = "o".repeat(32);
    const guarded = buildServer({ ctx: context(), auth: testAuthenticator(), officeClientSecret: office });
    const from = (address: string | null, url: string, body?: unknown) =>
      guarded.inject({
        method: "POST",
        url,
        headers: { "content-type": "application/json", "x-escrow-office": office, ...(address === null ? {} : { "x-client-address": address }) },
        payload: JSON.stringify(body ?? {}),
      });
    resetAddressLimits();
    // Link previews and page loads: many, from one address, and refused only after twice the allowance of tries.
    for (let n = 0; n < ADDRESS_LIMITS.triesPerTenMinutes + 5; n += 1)
      expect((await from("198.51.100.7", "/v1/staff-auth/invites/options", { invite: "x".repeat(43) })).statusCode).toBe(410);
    const signIn = await from("198.51.100.7", "/v1/staff-auth/sign-in", { challengeId: "019a0000-0000-7000-8000-000000000000", response: { id: "x" } });
    expect(signIn.statusCode).not.toBe(429);
    for (let n = ADDRESS_LIMITS.triesPerTenMinutes + 5; n < ADDRESS_LIMITS.triesPerTenMinutes * 2; n += 1)
      await from("198.51.100.7", "/v1/staff-auth/invites/options", { invite: "x".repeat(43) });
    expect((await from("198.51.100.7", "/v1/staff-auth/invites/options", { invite: "x".repeat(43) })).statusCode).toBe(429);
    // Someone else, behind the same back office, is counted apart.
    expect((await from("198.51.100.8", "/v1/staff-auth/invites/options", { invite: "x".repeat(43) })).statusCode).toBe(410);
    resetAddressLimits();
  });
});

describe("review of #74 and #75: who may decide staff changes over HTTP, and test names that are never real ones", () => {
  it("refuses deciding or disabling to roles without the right, and a change to one's own access", async () => {
    const invited = await call("POST", "/v1/staff/team/invites", {
      staff: "admin_9:administrator",
      key: key(),
      body: { name: "Kidist Lemma", role: "support" },
    });
    const changeId = invited.body.changeId as string;
    for (const role of ["support", "dispute_handler", "identity_reviewer"]) {
      expect((await call("POST", `/v1/staff/team/changes/${changeId}/approve`, { staff: `x_${role}:${role}`, key: key() })).status, role).toBe(403);
      expect((await call("POST", `/v1/staff/team/changes/${changeId}/refuse`, { staff: `x_${role}:${role}`, key: key() })).status, role).toBe(403);
    }
    for (const role of ["finance", "compliance", "support"])
      expect((await call("POST", `/v1/staff/team/admin_9/disable`, { staff: `y_${role}:${role}`, key: key() })).status, role).toBe(403);
    expect((await call("POST", "/v1/staff/team/admin_9/disable", { staff: "admin_9:administrator", key: key() })).body.code).toBe("OWN_CHANGE");
    expect((await call("POST", "/v1/staff/team/admin_9/passkey", { staff: "admin_9:administrator", key: key() })).body.code).toBe("OWN_CHANGE");
  });

  it("never takes a UUID, however it is written, as a test name", async () => {
    for (const spelling of ["0198a1b2c3d47e5f8a9b0c1d2e3f4a5b", "0198-a1b2-c3d4-7e5f-8a9b-0c1d-2e3f-4a5b", "0198A1B2-C3D4-7E5F-8A9B-0C1D2E3F4A5B"]) {
      expect((await call("GET", "/v1/staff-auth/me", { staff: `${spelling}:administrator` })).status, spelling).toBe(401);
      expect((await call("GET", "/v1/deals/d1", { user: spelling })).status, spelling).toBe(401);
    }
  });
});

describe("review of #195: the local sandbox answers only requests made on its own computer", () => {
  it("refuses any host that is not this computer, before anything else runs, and only when told to", async () => {
    const local = buildServer({ ctx: context(), auth: testAuthenticator(), localOnly: true });
    const as = (app: typeof local, host: string) => app.inject({ method: "GET", url: "/v1/deals/d1", headers: { host, "x-test-user": "person_1" } });
    // A proxy or tunnel in front names its own host; a web page that rebinds its name to this computer names its own.
    for (const host of ["escrow.example.et", "attacker.example:8080", "127.0.0.1.nip.io", "0.0.0.0:8080", "[::2]:8080", "localhost.evil.et"]) {
      const answer = await as(local, host);
      expect([answer.statusCode, answer.json().code], host).toEqual([403, "NOT_LOCAL"]);
    }
    for (const host of ["127.0.0.1:8080", "localhost:8080", "LOCALHOST", "[::1]:8080", "127.0.0.2"])
      expect((await as(local, host)).statusCode, host).not.toBe(403);
    expect((await as(buildServer({ ctx: context(), auth: testAuthenticator() }), "escrow.example.et")).statusCode).not.toBe(403);
    // No Host at all (an HTTP/1.0 request, say) is not this computer either.
    expect([isLocalHost(undefined), isLocalHost(""), isLocalHost("localhost:99999999")]).toEqual([false, false, false]);
    await local.close();
  });
});

describe("review of #76: the back office's secret names addresses only on staff routes", () => {
  it("ignores the back office's headers on customer routes: no address believed, no false alarm", async () => {
    const office = "o".repeat(32);
    const reported: unknown[] = [];
    const guarded = buildServer({ ctx: context(), auth: testAuthenticator(), officeClientSecret: office, onError: (error) => reported.push(error) });
    resetAddressLimits();
    const number = () => `+2519${String(30_000_000 + Math.floor(Math.random() * 60_000_000))}`;
    const codes = (headers: Record<string, string>) =>
      guarded.inject({
        method: "POST",
        url: "/v1/auth/codes",
        headers: { "content-type": "application/json", ...headers },
        payload: JSON.stringify({ phone: number() }),
      });
    for (let n = 0; n < ADDRESS_LIMITS.codesPerHour; n += 1)
      expect((await codes({ "x-escrow-office": office, "x-client-address": `203.0.113.${n + 1}` })).statusCode).toBe(202);
    // Every one counted at the socket's address, whatever it named.
    expect((await codes({ "x-escrow-office": office, "x-client-address": "203.0.113.99" })).statusCode).toBe(429);
    // A junk header on a customer route is nobody's set-up mistake: not refused, not reported.
    expect((await guarded.inject({ method: "GET", url: "/healthz", headers: { "x-escrow-office": "junk" } })).statusCode).toBe(200);
    expect(reported).toEqual([]);
    resetAddressLimits();
  });
});

describe("acting for an organisation (R3 step 3; docs/adr/0006-organisations-and-payment-links.md)", () => {
  it("lets a member act for it on the routes that allow it, within their role, and refuses the header anywhere else", async () => {
    const owner = kit.person();
    const org = (await call("POST", "/v1/orgs", { user: owner, key: key(), body: { name: "Header Trading PLC" } })).body.id as string;
    kit.levels.set(org, "L2");
    const as = (user: string) => ({ user, headers: { "x-escrow-organisation": org } });
    const sold = await call("POST", "/v1/deals", { ...as(owner), key: key(), body: { side: "seller", counterpartyId: kit.person(), terms: terms() } });
    expect(sold.status).toBe(201);
    const dealId = sold.body.id as string;
    expect((await call("GET", `/v1/deals/${dealId}`, as(owner))).status).toBe(200);
    // The owner alone, not acting for it, is no party to its deal.
    expect((await call("GET", `/v1/deals/${dealId}`, { user: owner })).body.code).toBe("NOT_FOUND");
    // Someone not in it, or a route that is not for organisations: refused.
    expect((await call("GET", `/v1/deals/${dealId}`, as(kit.person()))).body.code).toBe("FORBIDDEN");
    expect((await call("POST", `/v1/deals/${dealId}/payments`, { ...as(owner), key: key() })).body.code).toBe("NOT_FOR_ORGANISATIONS");
    expect((await call("GET", "/v1/orgs", as(owner))).body.code).toBe("NOT_FOR_ORGANISATIONS");
    // A viewer reads its deals but does not act in them.
    const invited = await call("POST", `/v1/orgs/${org}/invites`, { user: owner, key: key(), body: { role: "viewer" } });
    const viewer = kit.person();
    expect((await call("POST", "/v1/orgs/join", { user: viewer, key: key(), body: { invite: invited.body.invite } })).status).toBe(200);
    expect((await call("GET", `/v1/deals/${dealId}`, as(viewer))).status).toBe(200);
    const refused = await call("POST", `/v1/deals/${dealId}/key-points/${KEY_POINTS[0]}/confirm`, { ...as(viewer), key: key(), body: { version: 1 } });
    expect([refused.status, refused.body.code]).toEqual([403, "FORBIDDEN"]);
  });
});

describe("payment links over HTTP (R3 step 4)", () => {
  it("makes a link, shows it to anyone by its code, and lets a signed-in buyer buy through it", async () => {
    const owner = kit.person();
    const org = (await call("POST", "/v1/orgs", { user: owner, key: key(), body: { name: "Link Trading PLC" } })).body.id as string;
    kit.levels.set(org, "L2");
    const { delivery: _delivery, ...rest } = terms();
    const made = await call("POST", `/v1/orgs/${org}/links`, {
      user: owner,
      key: key(),
      body: { terms: { ...rest, delivery: { method: "shipped", hours: 48 } }, maxDeals: 5 },
    });
    expect(made.status).toBe(201);
    const code = made.body.code as string;

    // No sign-in needed to read it, and it says nothing of who made it.
    const shown = await call("GET", `/v1/links/${code}`);
    expect(shown.status).toBe(200);
    expect(shown.body.seller).toEqual({ name: "Link Trading PLC" });
    expect(JSON.stringify(shown.body)).not.toContain(owner);
    expect((await call("GET", "/v1/links/nosuchcode")).body.code).toBe("NOT_FOUND");

    const body = { version: 1, confirmed: [...KEY_POINTS], buyerPays: shown.body.quote.buyerPays };
    expect((await call("POST", `/v1/links/${code}/deals`, { key: key(), body })).status).toBe(401);
    // Buying is a person's own: the organisation header is refused.
    expect((await call("POST", `/v1/links/${code}/deals`, { user: owner, headers: { "x-escrow-organisation": org }, key: key(), body })).body.code).toBe(
      "NOT_FOR_ORGANISATIONS",
    );
    const buyer = kit.person();
    const bought = await call("POST", `/v1/links/${code}/deals`, { user: buyer, key: key(), body });
    expect([bought.status, bought.body.state, bought.body.sellerId]).toEqual([201, "AGREED", org]);
    // A second deal by the same buyer, before paying the first, is refused, naming the first.
    const twice = await call("POST", `/v1/links/${code}/deals`, { user: buyer, key: key(), body });
    expect([twice.status, twice.body.code, twice.body.dealId]).toEqual([409, "UNPAID_DEAL_OPEN", bought.body.id]);

    expect((await call("GET", `/v1/orgs/${org}/links`, { user: owner })).body.links[0]).toMatchObject({ code, dealsMade: 1, maxDeals: 5 });
    const off = await call("POST", `/v1/orgs/${org}/links/${made.body.id}/disable`, { user: owner, key: key() });
    expect(off.body.disabled).toBe(true);
    expect((await call("POST", `/v1/links/${code}/deals`, { user: kit.person(), key: key(), body })).body.code).toBe("LINK_UNAVAILABLE");

    // Its deals and dashboard (R3 step 6), with the query checked.
    const listed = await call("GET", `/v1/orgs/${org}/deals?view=unpaid`, { user: owner });
    expect([listed.status, listed.body.deals.map((d: { id: string }) => d.id), listed.body.next]).toEqual([200, [bought.body.id], null]);
    expect((await call("GET", `/v1/orgs/${org}/deals`, { user: owner })).body.deals).toHaveLength(1);
    expect((await call("GET", `/v1/orgs/${org}/deals?view=going`, { user: owner })).body.deals).toEqual([]);
    for (const query of ["view=nope", "view=all&view=unpaid", "colour=red", `after=${"9".repeat(61)}`])
      expect((await call("GET", `/v1/orgs/${org}/deals?${query}`, { user: owner })).body.code).toBe("INVALID_REQUEST");
    expect((await call("GET", `/v1/orgs/${org}/deals`, { user: buyer })).body.code).toBe("NOT_FOUND");
    const summary = await call("GET", `/v1/orgs/${org}/summary`, { user: owner });
    expect([summary.status, summary.body.unpaid.deals, summary.body.linksOn]).toEqual([200, 1, 0]);
    // A route without a query reads none of it.
    expect((await call("GET", `/v1/orgs/${org}/summary?anything=1`, { user: owner })).status).toBe(200);
    // The description names the query's fields.
    const described = (openApi() as { paths: Record<string, { get: { parameters: { name: string; in: string; required: boolean }[] } }> }).paths;
    expect(described["/v1/orgs/{id}/deals"]?.get.parameters.filter((p) => p.in === "query")).toEqual([
      { name: "view", in: "query", required: false, schema: { type: "string" } },
      { name: "after", in: "query", required: false, schema: { type: "string" } },
    ]);

    // Its statement and exports (R3 step 7): both days required and real; an export needs a key and is listed.
    const period = "from=2026-01-01&to=2026-12-31";
    const statement = await call("GET", `/v1/orgs/${org}/statement?${period}`, { user: owner });
    expect([statement.status, statement.body.deals, statement.body.totals.length]).toEqual([200, 1, 7]);

    // With a replica (ADR 0011), the same answers come from it: here a pool that may only read stands in, so any write
    // on these routes would fail. Who may read is still checked on the primary.
    const standIn = new pg.Pool({ connectionString: db.appUri, max: 2, options: "-c default_transaction_read_only=on" });
    // Its lag is measured elsewhere (level), so every query the stand-in sees is a route's read; a read it failed would
    // be said in the log and made again on the primary.
    const failed: unknown[] = [];
    const reads = followReplica({
      primary: db.app,
      replica: standIn,
      positions: sqlPositions(db.app, db.app, "level"),
      checkEveryMs: 20,
      log: { info: () => undefined, error: (_, error) => void failed.push(error) },
    });
    const replicated = buildServer({ ctx: { ...context(), reads }, auth: testAuthenticator() });
    try {
      for (let wait = 0; !reads.inUse && wait < 250; wait += 1) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(reads.inUse).toBe(true);
      const read = async (url: string, user: string) => {
        const answer = await replicated.inject({ method: "GET", url, headers: { "x-test-user": user } });
        return { status: answer.statusCode, body: JSON.parse(answer.body) };
      };
      const fromReplica = [
        await read(`/v1/orgs/${org}/deals?view=unpaid`, owner),
        await read(`/v1/orgs/${org}/summary`, owner),
        await read(`/v1/orgs/${org}/statement?${period}`, owner),
      ];
      expect(fromReplica.map((each) => each.status)).toEqual([200, 200, 200]);
      expect(fromReplica[0]?.body.deals.map((d: { id: string }) => d.id)).toEqual([bought.body.id]);
      expect(fromReplica[1]?.body).toEqual(summary.body);
      expect(fromReplica[2]?.body).toEqual(statement.body);
      expect([standIn.totalCount > 0, failed, reads.inUse]).toEqual([true, [], true]);
      expect((await read(`/v1/orgs/${org}/summary`, buyer)).body.code).toBe("NOT_FOUND");
    } finally {
      await reads.close();
      await replicated.close();
      await standIn.end();
    }
    for (const query of ["from=2026-01-01", "from=2026-02-30&to=2026-03-01", "from=2026-03-01&to=2026-02-01", "from=2025-01-01&to=2026-12-31"])
      expect((await call("GET", `/v1/orgs/${org}/statement?${query}`, { user: owner })).body.code).toBe("INVALID_REQUEST");
    const exportBody = { kind: "deals", from: "2026-01-01", to: "2026-12-31" };
    expect((await call("POST", `/v1/orgs/${org}/exports`, { user: owner, body: exportBody })).body.code).toBe("IDEMPOTENCY_KEY_INVALID");
    const exported = await call("POST", `/v1/orgs/${org}/exports`, { user: owner, key: key(), body: exportBody });
    expect([exported.status, exported.body.kind, exported.body.rows.length]).toEqual([200, "deals", 1]);
    expect((await call("POST", `/v1/orgs/${org}/exports`, { user: owner, key: key(), body: { ...exportBody, kind: "people" } })).body.code).toBe(
      "INVALID_REQUEST",
    );
    const history = await call("GET", `/v1/orgs/${org}/exports`, { user: owner });
    expect(history.body.map((x: { kind: string; by: string }) => [x.kind, x.by])).toEqual([["deals", owner]]);
    expect((await call("GET", `/v1/orgs/${org}/exports`, { user: buyer })).body.code).toBe("NOT_FOUND");
  });
});

describe("what the API answered here", () => {
  it("is what its document says, field for field (R6 step 2)", () => {
    expect(answers.wrong).toEqual([]);
    expect(missingFrom(answers, "server.test.ts")).toEqual([]);
  });
});

describe("live deal status (ADR 0010)", () => {
  it("is refused when the service has no feed, and to anyone who may not read the deal; a HEAD opens nothing", async () => {
    const { dealId, buyer } = await agreedOverHttp();
    const off = await call("GET", `/v1/deals/${dealId}/live`, { user: buyer });
    expect([off.status, off.body.code]).toEqual([503, "LIVE_UNAVAILABLE"]);
    expect((await call("GET", `/v1/deals/${dealId}/live`, { user: kit.person() })).status).toBe(404);
    expect((await call("GET", `/v1/deals/${dealId}/live`)).status).toBe(401);
    expect((await app.inject({ method: "HEAD", url: `/v1/deals/${dealId}/live`, headers: { "x-test-user": buyer } })).statusCode).toBe(404);
    // Its description says it answers with events.
    const described = (openApi() as { paths: Record<string, Record<string, { responses: { "2XX": unknown } }>> }).paths;
    expect(described["/v1/deals/{id}/live"]?.["get"]?.responses["2XX"]).toEqual({
      description: "Server-sent events",
      content: { "text/event-stream": { schema: { type: "string" } } },
    });
  });

  /** A server with its own feed, listening on a port, and a reader for its streams. */
  async function liveServer(
    limits: Partial<LiveLimits>,
    feed: LiveFeed = listenForChanges({ connectionString: db.appUri, report: () => undefined, retryMs: 50 }),
  ) {
    const metrics = new Metrics();
    const server = buildServer({ ctx: context(), auth: testAuthenticator(), live: feed, metrics, liveLimits: limits });
    const url = await server.listen({ host: "127.0.0.1", port: 0 });
    const open = (dealId: string, user: string) => fetch(`${url}/v1/deals/${dealId}/live`, { headers: { "x-test-user": user } });
    const read = (response: Response) => {
      const reader = (response.body as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      const seen = { text: "", ended: false };
      void (async () => {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          seen.text += decoder.decode(value, { stream: true });
        }
      })()
        .catch(() => undefined)
        .finally(() => {
          seen.ended = true;
        });
      return seen;
    };
    return { server, feed, metrics, open, read };
  }
  const until = async (check: () => boolean, what: string) => {
    const deadline = Date.now() + 10_000;
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`not in time: ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  it("streams `changed` for real changes only, within its limits, says it is still there, and is ended when the server stops", async () => {
    const { server, feed, metrics, open, read } = await liveServer({ perProcess: 2, perPerson: 1, lifetimeMs: 60_000, heartbeatMs: 200, settleMs: 20 });
    try {
      await until(() => feed.listening, "listening");
      const { dealId, buyer, seller } = await agreedOverHttp();
      const buyerStream = await open(dealId, buyer);
      expect(buyerStream.status).toBe(200);
      const heard = read(buyerStream);
      await until(() => heard.text.includes("event: ready"), "ready");
      // One stream for each person here; then the process is full.
      const again = await open(dealId, buyer);
      expect([again.status, ((await again.json()) as { code: string }).code]).toEqual([429, "TOO_MANY_LIVE"]);
      const sellerStream = await open(dealId, seller);
      expect(sellerStream.status).toBe(200);
      const sellerHeard = read(sellerStream);
      const full = await open(dealId, buyer);
      expect([full.status, ((await full.json()) as { code: string }).code]).toEqual([503, "LIVE_BUSY"]);
      expect(feed.watching).toBe(2);
      await until(() => heard.text.includes(": still here"), "a heartbeat");
      // Counted by their own gauge, never among the requests' times.
      expect(metrics.render()).toContain("escrow_live_streams 2");

      // A payment is opened: a change. Bookkeeping on it, and a state written as it was, are not.
      heard.text = "";
      await call("POST", `/v1/deals/${dealId}/payments`, { user: buyer });
      await until(() => heard.text.includes("event: changed"), "changed");
      // Opening a payment is two commits (made, then opened at the provider): each a change. Quiet once both are told.
      // Heartbeats keep arriving, so count the changes only.
      const changes = (): number => heard.text.split("event: changed").length - 1;
      let quietSince = changes();
      for (let settled = 0; settled < 3; ) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        settled = changes() === quietSince ? settled + 1 : 0;
        quietSince = changes();
      }
      heard.text = "";
      await db.owner.query("UPDATE app.payments SET watch_asked_at = now() WHERE deal_id = $1", [dealId]);
      await db.owner.query("UPDATE app.payments SET state = state WHERE deal_id = $1", [dealId]);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(heard.text).not.toContain("event: changed");

      // Stopping the server ends both streams at once, rather than waiting out their lives.
      const stopping = Date.now();
      await server.close();
      expect(Date.now() - stopping).toBeLessThan(5_000);
      await until(() => heard.ended && sellerHeard.ended, "both ended");
      expect(feed.watching).toBe(0);
      expect(metrics.render()).not.toMatch(/escrow_http_request_duration_seconds_count\{[^}]*live/);
    } finally {
      await server.close();
      await feed.close();
    }
  });

  it("ends a stream after its lifetime, and frees its place", async () => {
    const { server, feed, open, read } = await liveServer({ perPerson: 2, lifetimeMs: 300, heartbeatMs: 60_000, settleMs: 20 });
    try {
      await until(() => feed.listening, "listening");
      const { dealId, buyer } = await agreedOverHttp();
      // Two pages of one person: each ends in its own time, and each frees its own place.
      const first = read(await open(dealId, buyer));
      const second = read(await open(dealId, buyer));
      await until(() => first.ended && second.ended, "the end of both streams' lifetimes");
      await until(() => feed.watching === 0, "let go");
      const later = await open(dealId, buyer);
      expect(later.status).toBe(200);
      read(later);
      const another = await open(dealId, buyer);
      expect(another.status).toBe(200);
      read(another);
    } finally {
      await server.close();
      await feed.close();
    }
  });

  it("opens no stream while the feed has not proved it hears, and ends those open when it stops hearing", async () => {
    let deaf = false;
    const feed = listenForChanges({
      connectionString: db.appUri,
      report: () => undefined,
      retryMs: 50,
      notify: (payload) => (deaf ? Promise.resolve() : db.app.query("SELECT pg_notify($1, $2)", [LIVE_CHANNEL, payload])),
      proveEveryMs: 100,
      proveWithinMs: 200,
    });
    const { server, open, read } = await liveServer({ heartbeatMs: 50 }, feed);
    try {
      const { dealId, buyer } = await agreedOverHttp();
      await until(() => feed.listening, "proven");
      const heard = read(await open(dealId, buyer));
      await until(() => heard.text.includes("event: ready"), "ready");
      deaf = true;
      await until(() => heard.ended, "ended once the feed stopped hearing");
      const refused = await open(dealId, buyer);
      expect([refused.status, ((await refused.json()) as { code: string }).code]).toEqual([503, "LIVE_UNAVAILABLE"]);
    } finally {
      await server.close();
      await feed.close();
    }
  });

  it("ends a stream whose browser went before it was watched, and frees its place", async () => {
    const real = listenForChanges({ connectionString: db.appUri, report: () => undefined, retryMs: 50 });
    const sockets: Socket[] = [];
    let cut = false;
    // The browser's connection goes while the stream is being set up: by the time it watches, its socket is gone.
    const feed: LiveFeed = {
      watch: (dealId, changed) => {
        if (cut) for (const each of sockets) each.destroy();
        return real.watch(dealId, changed);
      },
      get watching() {
        return real.watching;
      },
      get listening() {
        return real.listening;
      },
      close: () => real.close(),
    };
    const { server, metrics, open, read } = await liveServer({ perPerson: 1, heartbeatMs: 60_000 }, feed);
    try {
      await until(() => feed.listening, "listening");
      const { dealId, buyer } = await agreedOverHttp();
      server.server.on("connection", (socket: Socket) => sockets.push(socket));
      cut = true;
      await expect(open(dealId, buyer)).rejects.toThrow();
      expect(real.watching).toBe(0);
      expect(metrics.render()).toContain("escrow_live_streams 0");
      // Its one place is free again.
      cut = false;
      const again = await open(dealId, buyer);
      expect(again.status).toBe(200);
      const heard = read(again);
      await until(() => heard.text.includes("event: ready"), "ready");
    } finally {
      await server.close();
      await feed.close();
    }
  });
});

describe("audit S4: sign-in codes counted by the wider network that asked", () => {
  it("holds one IPv6 /48 to two hundred codes an hour across its /64s, and keeps the network with each code", async () => {
    resetAddressLimits();
    const ask = (address: string) =>
      app.inject({
        method: "POST",
        url: "/v1/auth/codes",
        remoteAddress: address,
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ phone: `+2519${String(40_000_000 + Math.floor(Math.random() * 9_999_999)).slice(-8)}` }),
      });
    // Wide, as a mobile network may give many customers /64s from one /48 (review of #198).
    for (let n = 0; n < ADDRESS_LIMITS.codesPerHour * 20; n += 1) expect((await ask(`2001:db8:aa:${(n + 1).toString(16)}::1`)).statusCode).toBe(202);
    const over = await ask("2001:db8:aa:ffff::1");
    expect([over.statusCode, JSON.parse(over.body).code, over.headers["ratelimit-policy"]]).toEqual([429, "TOO_MANY_REQUESTS", '"code_wide";q=200;w=3600']);
    expect((await ask("2001:db8:bb:1::1")).statusCode).toBe(202);
    const kept = await db.owner.query("SELECT DISTINCT sender FROM app.phone_codes WHERE sender LIKE '2001:db8:%'");
    expect(kept.rows.map((row) => row.sender).sort()).toEqual(["2001:db8:aa::/48", "2001:db8:bb::/48"]);
  });

  it("keeps an IPv4 address as itself, and puts requests the web app names no address for in one group per number", async () => {
    resetAddressLimits();
    const secret = "w".repeat(32);
    const web = buildServer({ ctx: context(), auth: testAuthenticator(), webClientSecret: secret });
    const number = `+2519${String(50_000_000 + Math.floor(Math.random() * 9_999_999)).slice(-8)}`;
    const ask = (headers: Record<string, string>) =>
      web.inject({
        method: "POST",
        url: "/v1/auth/codes",
        headers: { "content-type": "application/json", ...headers },
        payload: JSON.stringify({ phone: number }),
      });
    expect((await ask({ "x-escrow-client": secret, "x-client-address": "198.51.100.77" })).statusCode).toBe(202);
    expect((await ask({ "x-escrow-client": secret })).statusCode).toBe(202);
    // Another request without an address, in the same minute: the same group, so the number's limit for it applies.
    const again = await ask({ "x-escrow-client": secret });
    expect(JSON.parse(again.body).code).toBe("TOO_MANY_CODES");
    const kept = await db.owner.query("SELECT sender FROM app.phone_codes WHERE phone = $1 ORDER BY created_at, id", [number]);
    expect(kept.rows.map((row) => row.sender)).toEqual(["198.51.100.77", null]);
  });
});

describe("audit S6: a proxy in front that TRUST_PROXY does not name", () => {
  it("counts requests from a private address that carry X-Forwarded-For, and nothing from the internet or once named", async () => {
    const ask = (server: FastifyInstance, remoteAddress: string, forwarded: string | null = "203.0.113.40") =>
      server.inject({ method: "GET", url: "/healthz", remoteAddress, headers: forwarded === null ? {} : { "x-forwarded-for": forwarded } });
    const metrics = new Metrics();
    const unnamed = buildServer({ ctx: context(), auth: testAuthenticator(), metrics });
    await ask(unnamed, "10.0.0.5");
    await ask(unnamed, "10.0.0.5");
    await ask(unnamed, "10.0.0.5", null);
    // An empty header says nothing.
    await ask(unnamed, "10.0.0.5", "");
    // Private addresses however written: IPv4 inside IPv6, and IPv6's own private range.
    await ask(unnamed, "::ffff:10.0.0.5");
    await ask(unnamed, "fd00::1");
    // From the internet (documentation ranges count as reserved) the header is only someone's claim: not a sign of a proxy.
    await ask(unnamed, "1.1.1.1");
    expect(metrics.render()).toMatch(new RegExp(`^${FORWARDED_IGNORED} 4$`, "m"));
    // Named: believed, not counted. A second proxy left out of TRUST_PROXY is still counted (review of #201).
    const named = new Metrics();
    const partly = buildServer({ ctx: context(), auth: testAuthenticator(), metrics: named, trustProxy: ["10.0.0.5"] });
    await ask(partly, "10.0.0.5");
    expect(named.render()).not.toMatch(new RegExp(`^${FORWARDED_IGNORED} [1-9]`, "m"));
    await ask(partly, "10.0.0.6");
    expect(named.render()).toMatch(new RegExp(`^${FORWARDED_IGNORED} 1$`, "m"));
  });
});

describe("audit S6: slow clients cannot hold connections", () => {
  it("closes a connection that goes quiet, and sets a deadline for every request to arrive", async () => {
    const slow = buildServer({ ctx: context(), auth: testAuthenticator(), timeouts: { idleMs: 200 } });
    await slow.listen({ port: 0, host: "127.0.0.1" });
    try {
      expect([slow.server.requestTimeout, HTTP_TIMEOUTS.requestMs]).toEqual([30_000, 30_000]);
      // Longer than the live stream's heartbeat, so a quiet stream is never cut.
      expect(HTTP_TIMEOUTS.idleMs).toBeGreaterThan(LIVE_LIMITS.heartbeatMs);
      const socket = connectTcp((slow.server.address() as AddressInfo).port, "127.0.0.1");
      socket.on("error", () => undefined);
      const started = Date.now();
      const closed = new Promise<number>((resolve) => socket.on("close", () => resolve(Date.now() - started)));
      // Half a request, then nothing.
      socket.write("POST /v1/auth/codes HTTP/1.1\r\nHost: 127.0.0.1\r\n");
      const after = await closed;
      expect(after).toBeGreaterThanOrEqual(150);
      expect(after).toBeLessThan(5_000);
    } finally {
      await slow.close();
    }
  });
});
