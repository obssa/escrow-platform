import { KEY_POINTS, type Level, PLACEHOLDER_RULE_SET } from "@escrow/domain";
import type { TestDatabase } from "@escrow/ledger/testing";
import { type Destination, type PaymentProvider, Simulator } from "@escrow/payments";
import type { AccountContext } from "../src/accounts/account-flow.js";
import { SimulatedSms } from "../src/accounts/sms.js";
import { acceptTerms, confirmKeyPoint, type DealView, getDeal, proposeDeal } from "../src/deals/agreement-flow.js";
import { settlePayment, startPayment } from "../src/deals/funding-flow.js";
import type { ReleaseContext } from "../src/deals/release-flow.js";
import type { Terms } from "../src/deals/terms.js";
import type { WebhookContext } from "../src/organisations/webhooks.js";
import { memoryLimiter, type RateLimiter } from "../src/platform/rate-limits.js";
import type { TelegramAnswer } from "../src/platform/telegram-client.js";
import type { WebhookAnswer, WebhookRequest } from "../src/platform/webhook-transport.js";
import type { Pacer } from "../src/telegram/pace.js";
import type { TelegramContext } from "../src/telegram/telegram.js";

/** A pacer that gives every message its turn at once. */
export const everyTurn: Pacer = () => Promise.resolve({ allowed: true });

/** Everything the service is given, as the tests give it. */
export type KitContext = ReleaseContext &
  AccountContext &
  Pick<WebhookContext, "webhooks"> &
  Pick<TelegramContext, "telegram" | "pacer"> & { readonly limiter: RateLimiter };

/** Shared by the deal-flow tests: a clock the test controls, made-up people, a simulated provider and shortcuts to reach a state. */

export const START = Date.UTC(2026, 10, 29, 9, 0, 0);
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

type Outcome<T, E> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E };

export function value<T, E>(result: Outcome<T, E>): T {
  if (!result.ok) throw new Error(`expected a success, got ${JSON.stringify(result.error)}`);
  return result.value;
}

export function failure<T, E>(result: Outcome<T, E>): E {
  if (result.ok) throw new Error("expected a failure");
  return result.error;
}

export const terms = (change: Partial<Terms> = {}): Terms => ({
  category: "phone_electronics",
  item: { title: "Samsung Galaxy A54, 128 GB, black", condition: "Used, like new", included: "Charger and box" },
  price: { amount: "100000", currency: "ETB" },
  feePayer: "seller",
  delivery: { method: "shipped", deadline: START + 30 * DAY },
  inspectionHours: 24,
  acceptancePoints: ["Storage is 128 GB", "Screen has no cracks"],
  returnRule: "return_for_refund",
  ...change,
});

/** How the kit is made: `behaves: "like_chapa"` gives a simulator as strict as the Chapa adapter (security audit M0). */
export interface KitOptions {
  readonly behaves?: "kind" | "like_chapa";
}

export function createKit(db: () => TestDatabase, options: KitOptions = {}) {
  const clock = { now: START };
  let serial = 0;
  const levels = new Map<string, Level>();
  const destinations = new Map<string, Destination>();
  /** Where a webhook's name leads, when a test says so. */
  const names = new Map<string, readonly string[]>();
  /** What the bot was asked to do, and how Telegram answers (yes unless a test says otherwise). */
  const bot: {
    calls: { method: string; payload: Readonly<Record<string, unknown>> }[];
    answer: (method: string, payload: Readonly<Record<string, unknown>>) => TelegramAnswer;
  } = { calls: [], answer: () => ({ ok: true, result: {} }) };
  /** The webhooks sent, and how the receiver answers (200 unless a test says otherwise). */
  const hooks: { sent: WebhookRequest[]; answer: (request: WebhookRequest) => WebhookAnswer } = {
    sent: [],
    answer: () => ({ status: 200, excerpt: "ok", retryAfterMs: null }),
  };
  const sim = new Simulator({ secret: "kit-secret", now: () => clock.now, behaves: options.behaves ?? "kind" });
  const sms = new SimulatedSms();

  const person = (level: Level = "L2"): string => {
    serial += 1;
    const id = `user_${serial}`;
    levels.set(id, level);
    // Chapa names banks by its numeric code, and the strict simulator, as the adapter, refuses any other.
    const institution = options.behaves === "like_chapa" ? "128" : "cbe";
    destinations.set(id, { kind: "bank", institution, accountNumber: `1000${serial}`, accountName: `Person ${serial}` });
    return id;
  };
  const key = (): string => `key-${++serial}`;
  const context = (change: Partial<KitContext> = {}): KitContext => ({
    pool: db().app,
    ruleSets: [PLACEHOLDER_RULE_SET],
    mode: "test",
    now: () => clock.now,
    parties: { levelOf: (id) => Promise.resolve(levels.get(id) ?? null) },
    provider: sim,
    destinations: { payoutDestinationOf: (id) => Promise.resolve(destinations.get(id) ?? null) },
    sms,
    secrets: { handoverCode: "h".repeat(32), accounts: "a".repeat(64), payoutFingerprint: "f".repeat(32) },
    // Names lead where the test says; any other to a public address (93.184.215.14, a documentation-free example).
    webhooks: {
      secretsKey: "w".repeat(32),
      resolve: (host: string) => Promise.resolve(names.get(host) ?? ["93.184.215.14"]),
      send: (request: WebhookRequest) => {
        hooks.sent.push(request);
        return Promise.resolve(hooks.answer(request));
      },
    },
    // Limits counted in this process; platform/rate-limits.test.ts tries the shared ones.
    limiter: memoryLimiter(),
    // Every message its turn: Telegram's paces, by the database's clock, are tried on their own (telegram.test.ts).
    pacer: everyTurn,
    // A bot that is set up, whose calls the tests read and answer.
    telegram: {
      botToken: `12345678:${"t".repeat(35)}`,
      webhookSecret: "s".repeat(40),
      botUsername: "escrow_test_bot",
      webOrigin: "https://escrow.example",
      call: (method: string, payload: Readonly<Record<string, unknown>>) => {
        bot.calls.push({ method, payload });
        return Promise.resolve(bot.answer(method, payload));
      },
    },
    passkeys: { origin: "http://localhost:5173", rpID: "localhost", rpName: "Escrow" },
    staffPasskeys: { origin: "http://localhost:5174", rpID: "localhost", rpName: "Escrow" },
    ...change,
  });

  /** A buyer proposes to a seller. */
  const proposed = async (change: Partial<Terms> = {}): Promise<{ deal: DealView; buyer: string; seller: string }> => {
    const buyer = person();
    const seller = person();
    const answer = value(
      await proposeDeal(context(), { userId: buyer }, { idempotencyKey: key(), side: "buyer", counterpartyId: seller, terms: terms(change) }),
    );
    return { deal: answer.response, buyer, seller };
  };

  /** The given person confirms every key point and accepts. */
  const agree = async (dealId: string, userId: string): Promise<DealView> => {
    // Confirms and accepts the version the person can see now, as a real client would.
    const version = value(await getDeal(context(), { userId }, dealId)).terms.version;
    for (const point of KEY_POINTS) value(await confirmKeyPoint(context(), { userId }, { idempotencyKey: key(), dealId, point, version }));
    return value(await acceptTerms(context(), { userId }, { idempotencyKey: key(), dealId, version })).response;
  };

  /** A deal both sides have agreed, ready to be paid. */
  const agreed = async (change: Partial<Terms> = {}): Promise<{ deal: DealView; buyer: string; seller: string; holdingId: string }> => {
    const made = await proposed(change);
    const deal = await agree(made.deal.id, made.seller);
    if (deal.holding === null) throw new Error("an agreed deal must have a holding");
    return { ...made, deal, holdingId: deal.holding.id };
  };

  /** A deal the buyer has paid for: the money is held and the seller can deliver. */
  const active = async (change: Partial<Terms> = {}) => {
    const made = await agreed(change);
    const payment = value(await startPayment(context(), { userId: made.buyer }, made.deal.id));
    sim.customerPays(payment.paymentId);
    if ((await settlePayment(context(), payment.paymentId)) !== "funded") throw new Error("the payment was not funded");
    // The payment was found by asking the provider, so its callback is not needed.
    sim.takeDueCallbacks();
    return made;
  };

  /**
   * A provider that behaves like the simulator except for the calls a test replaces. Every other call
   * goes to the simulator itself, which keeps private state and so cannot be copied.
   */
  const providerLike = (replace: Partial<PaymentProvider>): PaymentProvider =>
    new Proxy(sim, {
      get(target, property) {
        if (property in replace) return replace[property as keyof PaymentProvider];
        const member: unknown = Reflect.get(target, property, target);
        return typeof member === "function" ? member.bind(target) : member;
      },
    }) as PaymentProvider;

  return { clock, sim, sms, levels, destinations, names, hooks, bot, person, key, context, proposed, agree, agreed, active, providerLike };
}
