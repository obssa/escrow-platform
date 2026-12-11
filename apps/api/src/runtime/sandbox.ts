import { randomBytes, randomUUID } from "node:crypto";
import { type Level, money, unwrap } from "@escrow/domain";
import { bufferToppedUp, post } from "@escrow/ledger";
import { ChapaProvider, type Destination, type PaymentProvider, Simulator } from "@escrow/payments";
import { z } from "zod";
import { normalizePhone } from "../accounts/phone.js";
import { SimulatedSms } from "../accounts/sms.js";
import type { PartyDirectory } from "../deals/agreement-flow.js";
import { receiveProviderCallback } from "../deals/funding-flow.js";
import type { ReleaseContext } from "../deals/release-flow.js";
import { STAFF_ROLES } from "../http/auth.js";
import { Refusal } from "../http/problem.js";
import type { Call, Route, RouteResponse } from "../http/server.js";
import type { Pool } from "../platform/db.js";
import { inviteStaff } from "../staff/staff-flow.js";
import type { Config } from "./config.js";

/**
 * The sandbox: everything test mode needs in place of the outside world.
 *
 * - A simulated payment provider, living in this process.
 * - A directory in which every well-formed user id is a verified person with a made-up bank account.
 * - Test-only endpoints that play the customer's part at the provider ("the buyer pays now").
 * - Our own money at the simulated provider (the operating buffer), put there when the sandbox starts and recorded in the
 *   ledger, as operations will do in live mode: the provider keeps its charge on a refund, and the buffer covers it.
 *
 * None of this can be reached in live mode: the server refuses to start with test routes there.
 */

const USER_ID = /^[A-Za-z0-9_-]{1,100}$/;
const SANDBOX_LEVEL: Level = "L2";
/** The operating buffer the sandbox starts with: 1,000,000.00 birr. */
const SANDBOX_BUFFER = unwrap(money(100_000_000n));

/** Chapa's test mode in place of the simulator (runtime/config.ts). */
export interface ChapaSandbox {
  readonly secretKey: string;
  readonly webhookSecret: string | null;
  readonly bankCode: string | null;
  readonly account: string;
  /** The web app's origin the buyer comes back to after paying, to their deal's page. */
  readonly returnUrl: string;
  /** For Chapa's own id of each refund, which it verifies refunds by. */
  readonly pool: Pool;
}

/** The sandbox's Chapa settings from the configuration, or null for the simulator. Buyers come back to the web app, to their deal. */
export function chapaSandbox(config: Pick<Config, "chapa" | "passkeyOrigin">, pool: Pool): ChapaSandbox | null {
  return config.chapa === null ? null : { ...config.chapa, returnUrl: config.passkeyOrigin, pool };
}

/** What the start reports about Chapa: never the keys, only whether callbacks and payouts are on. */
export function chapaReport(chapa: ChapaSandbox): Readonly<Record<string, string>> {
  return { provider: "chapa", mode: "test", webhooks: chapa.webhookSecret === null ? "off" : "on", payouts: chapa.bankCode === null ? "off" : "on" };
}

export interface Sandbox {
  readonly provider: PaymentProvider;
  /** The simulated SMS provider: sign-in codes are kept here instead of being sent. */
  readonly sms: SimulatedSms;
  readonly parties: PartyDirectory;
  readonly destinations: ReleaseContext["destinations"];
  /** The simulated provider's routes: pay, pay a wrong amount, fail. Each needs a signed-in person. */
  readonly routes: readonly Route[];
  /**
   * Routes for one person trying the service on their own computer, which trust whoever calls: any number's last
   * sign-in code, and a staff invitation for any role. Mounted only with INSECURE_LOCAL_SANDBOX (security audit, S1).
   */
  readonly insecureRoutes: readonly Route[];
  /** Does what the provider would do by itself: finishes waiting payouts and delivers its callbacks. Run before each worker pass. */
  pump(ctx: ReleaseContext): Promise<void>;
}

// A payment of nothing is not a payment, even in the sandbox.
const positive = z.object({ amount: z.string().regex(/^[1-9]\d{0,17}$/, "must be more than zero, in whole santim"), currency: z.literal("ETB") }).strict();
const payAmountBody = z.object({ amount: positive }).strict();
const staffInviteTestBody = z.object({ name: z.string().min(1).max(100), role: z.enum(STAFF_ROLES) }).strict();

export function createSandbox(now: () => number, chapa: ChapaSandbox | null = null): Sandbox {
  // The simulator lives in this process, so its signing secret never needs to leave it.
  const simulator = new Simulator({ secret: randomBytes(32).toString("hex"), now });
  const provider = chapa === null ? simulator : chapaProvider(chapa);
  const sms = new SimulatedSms();

  const act = (result: ReturnType<Simulator["customerPays"]>): RouteResponse => {
    if (result.ok) return { status: 200, body: { state: result.value } };
    if (result.error.code === "NOT_FOUND") throw new Refusal("NOT_FOUND");
    throw new Refusal("TEST_ACTION_REFUSED", { reason: result.error.reason });
  };
  const paymentId = (call: Call): string => call.params["id"] as string;
  let buffered = false;

  // With Chapa, the buyer pays on its test checkout: the routes that pay at the simulator are left out.
  const simulatorRoutes: Route[] = [
    {
      method: "POST",
      path: "/v1/test/payments/:id/pay",
      summary: "Test mode only: the customer pays this payment in full at the simulated provider.",
      access: "user",
      handle: (call) => Promise.resolve(act(simulator.customerPays(paymentId(call)))),
    },
    {
      method: "POST",
      path: "/v1/test/payments/:id/pay-amount",
      summary: "Test mode only: the customer pays a different amount, to see how a mismatch is handled.",
      access: "user",
      body: payAmountBody,
      handle: (call) => {
        const { amount } = call.body as z.infer<typeof payAmountBody>;
        return Promise.resolve(act(simulator.customerPays(paymentId(call), { amount: BigInt(amount.amount), currency: amount.currency })));
      },
    },
    {
      method: "POST",
      path: "/v1/test/payments/:id/fail",
      summary: "Test mode only: the customer gives up, or their bank declines.",
      access: "user",
      handle: (call) => Promise.resolve(act(simulator.customerFails(paymentId(call)))),
    },
  ];
  const routes: Route[] = chapa === null ? simulatorRoutes : [];
  const insecureRoutes: Route[] = [
    {
      method: "POST",
      path: "/v1/test/staff-invites",
      summary: "Test mode only: invite a staff member, as the command on the server does, and give the one-time invitation.",
      access: "public",
      body: staffInviteTestBody,
      handle: async (call) => {
        const body = call.body as z.infer<typeof staffInviteTestBody>;
        const made = await inviteStaff(call.ctx, { name: body.name, role: body.role, by: "sandbox" });
        if (!made.ok) throw new Refusal(made.error.code);
        return { status: 201, body: made.value };
      },
    },
    {
      method: "GET",
      path: "/v1/test/sms/:phone",
      summary: "Test mode only: the last sign-in code sent to a number, which a real phone would have received.",
      access: "public",
      handle: (call) => {
        const phone = normalizePhone(call.params["phone"] ?? "");
        const code = phone === null ? null : sms.lastCodeTo(phone);
        if (code === null) throw new Refusal("NOT_FOUND");
        return Promise.resolve({ status: 200, body: { code } });
      },
    },
  ];

  return {
    provider,
    sms,
    parties: { levelOf: (userId) => Promise.resolve(USER_ID.test(userId) ? SANDBOX_LEVEL : null) },
    destinations: {
      payoutDestinationOf: (userId): Promise<Destination | null> => {
        if (!USER_ID.test(userId)) return Promise.resolve(null);
        // With Chapa, every test payout goes to the one test account set for it; without a bank code, nowhere (a person looks).
        if (chapa !== null)
          return Promise.resolve(
            chapa.bankCode === null ? null : { kind: "wallet", institution: chapa.bankCode, accountNumber: chapa.account, accountName: userId.slice(0, 50) },
          );
        return Promise.resolve({ kind: "bank", institution: "sandbox-bank", accountNumber: `SBX-${userId}`, accountName: userId });
      },
    },
    routes,
    insecureRoutes,
    pump: async (ctx) => {
      // Chapa does its own work; its callbacks, if any reach us, come to the provider route, and the poll asks the rest.
      if (chapa !== null) return;
      // The first time: put the operating buffer at the provider, and record it. The simulator lives only in this
      // process, so each start puts its own.
      if (!buffered) {
        unwrap(await post(ctx.pool, unwrap(bufferToppedUp({ transferId: randomUUID(), provider: ctx.provider.code, amount: SANDBOX_BUFFER }))));
        simulator.topUp(SANDBOX_BUFFER);
        buffered = true;
      }
      simulator.processOutgoing();
      for (const callback of simulator.takeDueCallbacks()) await receiveProviderCallback(ctx, callback.rawBody, callback.headers);
    },
  };
}

function chapaProvider(chapa: ChapaSandbox): PaymentProvider {
  return new ChapaProvider({
    secretKey: chapa.secretKey,
    webhookSecret: chapa.webhookSecret ?? undefined,
    returnUrl: chapa.returnUrl,
    refundIdOf: async (reference) => {
      // The id Chapa gave this attempt, never another attempt's (review of #121).
      const found = await chapa.pool.query("SELECT provider_reference FROM app.transfer_attempts WHERE kind = 'refund' AND reference::text = $1", [reference]);
      return (found.rows[0] as { provider_reference: string | null } | undefined)?.provider_reference ?? null;
    },
  });
}
