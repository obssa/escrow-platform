import { createHash, timingSafeEqual } from "node:crypto";
import { type Result, TERMS_CHECK_CODES } from "@escrow/domain";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import {
  type AccountContext,
  endSession,
  listSessions,
  type SessionInfo,
  sendCode,
  signInOnDevice,
  signInWithProof,
  signOut,
  steppedUp,
  stepUp,
  verifyCode,
} from "../accounts/account-flow.js";
import { networkKey } from "../accounts/address-limits.js";
import { plainAddress } from "../accounts/addresses.js";
import { addPasskey, listPasskeys, passkeyRegistrationOptions, passkeySignInOptions, removePasskey, signInWithPasskey } from "../accounts/passkey-flow.js";
import { endAllSessions } from "../accounts/staff-sessions.js";
import { agreementFor, getDisputeCase, inspectDeal } from "../backoffice/cases.js";
import { handleWork, listWork, retrySetAside } from "../backoffice/work.js";
import { type Actor, acceptTerms, confirmKeyPoint, getDeal, proposeDeal, requestTermsChange, scopeOf, UUID } from "../deals/agreement-flow.js";
import { answerCancelRequest, askToCancel, withdrawCancelRequest } from "../deals/cancel-agreement-flow.js";
import { cancelDeal } from "../deals/cancel-flow.js";
import { appealDispute, decideAppealFinally, decideDispute } from "../deals/case-flow.js";
import { openDispute } from "../deals/dispute-flow.js";
import { answerOffer, makeOffer, withdrawOffer } from "../deals/dispute-offer-flow.js";
import { fundingSwitch, receiveProviderCallback, startPayment, switchFunding } from "../deals/funding-flow.js";
import { enterHandoverCode, issueHandoverCode } from "../deals/handover-flow.js";
import { buyFromLink } from "../deals/link-deal-flow.js";
import { approveNotMade, listNotMade, proposeNotMade, refuseNotMade } from "../deals/not-made-flow.js";
import { liftRefundHold, requeueRefund, resolveRefundHoldAsMade } from "../deals/refund-flow.js";
import {
  acceptDelivery,
  approvePayout,
  liftPayoutHold,
  markDelivered,
  payoutSwitch,
  type ReleaseContext,
  requeuePayout,
  resolvePayoutHoldAsMade,
  switchPayouts,
} from "../deals/release-flow.js";
import { type ApiScope, KEY_LIMITS, keyCaller, listKeys, makeKey, revokeAllKeys, revokeKey } from "../organisations/api-keys.js";
import { DEAL_VIEWS, type DealListView, listOrgDeals, orgSummary } from "../organisations/org-deal-list.js";
import {
  acceptInvite,
  changeRole,
  createOrganisation,
  inviteMember,
  organisationFor,
  organisationsOf,
  removeMember,
  revokeInvite,
} from "../organisations/org-flow.js";
import { changeLinkTerms, createLink, disableLink, getLink, listLinks, publicLink } from "../organisations/payment-links.js";
import { type OrgPermission, orgMay } from "../organisations/roles.js";
import { EXPORT_KINDS, exportStatement, listExports, statementOf } from "../organisations/statements.js";
import { getDelivery, listDeliveries, resendDelivery } from "../organisations/webhook-delivery.js";
import { addEndpoint, disableEndpoint, getEndpoint, listEndpoints, rotateSecret, type WebhookContext } from "../organisations/webhooks.js";
import { type Answer, type Json, validIdempotencyKey } from "../platform/idempotency.js";
import type { LiveFeed } from "../platform/live.js";
import type { Metrics } from "../platform/metrics.js";
import { isPublicAddress } from "../platform/public-address.js";
import { LIMITS, type Limit, type RateLimiter, rateLimitHeaders, type Verdict } from "../platform/rate-limits.js";
import type { Reads } from "../platform/replica.js";
import { type Attributes, annotate, failSpan, inSpan } from "../platform/tracing.js";
import { enrol, enrolOptions, staffSignIn, staffSignInOptions, staffSignOut, staffSteppedUp, staffStepUp, staffStepUpOptions } from "../staff/staff-flow.js";
import { approveChange, disableStaff, listChanges, listTeam, proposeInvite, proposePasskey, proposeRole, refuseChange } from "../staff/team-flow.js";
import { recordView, VIEW_REASONS, type Viewed, viewReasonOf } from "../staff/views.js";
import { miniAppDeal, miniAppDeals } from "../telegram/mini-app.js";
import { fromTelegram, handleUpdate, linkOf, makeLinkCode, type TelegramContext, unlink } from "../telegram/telegram.js";
import { ANSWERS } from "./answers.js";
import { type Authenticator, allowed, type RequestHeaders, type Staff, type StaffPermission } from "./auth.js";
import { problem, Refusal } from "./problem.js";
import {
  appealBody,
  cancelAnswerBody,
  changeTermsBody,
  codeBody,
  decideBody,
  devicePinBody,
  disputeBody,
  endSessionsBody,
  handledBody,
  handoverBody,
  keysOffBody,
  linkBuyBody,
  linkCreateBody,
  linkTermsBody,
  miniAppBody,
  notMadeBody,
  offerAnswerBody,
  offerBody,
  orgCreateBody,
  orgJoinBody,
  orgRoleBody,
  passkeyBody,
  passkeySignInBody,
  pauseBody,
  phoneBody,
  pinBody,
  proofPinBody,
  proposeBody,
  requeueBody,
  seenVersionBody,
  staffEnrolBody,
  staffInviteBody,
  teamInviteBody,
  teamRoleBody,
} from "./schemas.js";

/**
 * The HTTP layer. See docs/02-architecture.md, section 8.
 *
 * It is deliberately thin: it works out who is calling, checks the form of the request, calls one
 * function of the deal code, and turns the result into a response. No business rule lives here.
 * One table (`routes`) describes every endpoint; the routes and the API description are both
 * made from it, so they cannot drift apart.
 */

type Access =
  /** Anyone: health checks and the API description. */
  | "public"
  /** A signed-in customer. */
  | "user"
  /** A signed-in staff member with the named permission. */
  | "staff"
  /** A payment provider, proven by the signature on the body. */
  | "provider";

/**
 * Runs a request in a server span (ADR 0012). A refusal is an answer: the span records its code and its status, and
 * is marked failed only when the status says the service failed (5xx); the refusal still goes on to be answered as a
 * problem.
 */
async function traced<T>(name: string, attributes: Attributes, work: () => Promise<T>): Promise<T> {
  const held: { refused?: Refusal } = {};
  const done = await inSpan(name, "server", attributes, async () => {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      const status = problem(error.error).status;
      annotate({ "escrow.outcome": error.error.code, "http.response.status_code": status });
      if (status >= 500) failSpan(error.error);
      held.refused = error;
      return null;
    }
  });
  if (held.refused !== undefined) throw held.refused;
  return done as T;
}

/** Everything a request may need: the deal and money code's context, and the accounts'. */
export type ServerContext = ReleaseContext &
  AccountContext &
  Pick<WebhookContext, "webhooks"> &
  Pick<TelegramContext, "telegram" | "pacer"> & {
    readonly limiter: RateLimiter;
    /** A replica for dashboards, lists and statements (ADR 0011); unset, they read from the primary. */
    readonly reads?: Reads;
  };

export interface Call {
  readonly ctx: ServerContext;
  readonly params: Readonly<Record<string, string>>;
  readonly headers: RequestHeaders;
  /** The body, already checked against the route's schema. */
  readonly body: unknown;
  /** The query string, already checked against the route's schema; empty for a route without one. */
  readonly query: unknown;
  /** The body exactly as it arrived. */
  readonly raw: Uint8Array;
  readonly idempotencyKey: string;
  readonly actor: Actor;
  readonly staff: Staff;
  /**
   * The caller's address: the socket's, or behind a trusted proxy (TRUST_PROXY) the one it forwards. Null when a
   * trusted proxy forwarded none: then it is limiting by address itself (the web app does), and the API does not
   * count all its users as one.
   */
  readonly address: string | null;
  /** Counts this request against a limit for a partition (an address, a key), refusing it when over (R6). */
  readonly limit: (limit: Limit, partition: string) => Promise<void>;
}

export interface RouteResponse {
  readonly status: number;
  readonly body: Json;
  readonly replayed?: boolean;
  /** For a route marked `live`: the deal whose changes are streamed instead of a body (ADR 0010). */
  readonly live?: { readonly dealId: string; readonly person: string };
}

export interface Route {
  readonly method: "GET" | "POST" | "PUT";
  readonly path: string;
  readonly summary: string;
  readonly access: Access;
  readonly permission?: StaffPermission;
  /** True when the caller must send an Idempotency-Key header. */
  readonly idempotent?: boolean;
  /**
   * True for a money action that needs the PIN (or passkey) given again within the last few minutes (docs/04,
   * section 3: step-up). Asked of real sessions; the test-mode header, which exists only in test mode, has none.
   */
  readonly stepUp?: boolean | ((body: unknown) => boolean);
  /**
   * A route a member may use for an organisation they belong to, with the `X-Escrow-Organisation` header, and what
   * their role must allow (ADR 0006, section 1). Any other route refuses the header.
   */
  readonly actsFor?: OrgPermission;
  /**
   * A route an organisation's API key may use, and the scope the key needs (ADR 0007, sections 1 and 2). Any other
   * route refuses a key. The key's maker's role is still checked as for the person.
   */
  readonly apiKey?: ApiScope;
  /**
   * A staff action that moves money or changes the team: the staff member must have confirmed with their passkey in the
   * last five minutes (security review, 1 Dec 2026). The test-mode header, which exists only in test mode, is not asked.
   */
  readonly staffStepUp?: boolean | ((body: unknown) => boolean);
  /**
   * A staff read that shows a customer's personal data: the staff member says why first (`?reason=`, one of
   * VIEW_REASONS), and each successful answer is recorded before it is sent, with who, what and why (`app.staff_views`;
   * docs/04, section 9). If it cannot be recorded, it is not sent. Such a route takes `viewQuery` as its query.
   */
  readonly records?: Viewed;
  /** Answers with server-sent events, a `changed` event each time the deal changes, instead of a JSON body (ADR 0010). */
  readonly live?: true;
  /**
   * A limit of the route's own, for a signed-in person, besides the one on all their requests (docs/04, section 5). A
   * key is held by its own limit and its organisation's.
   */
  readonly rate?: Limit;
  /**
   * For an idempotent route with a limit of its own: the scope its answers are kept under, so a request sent again with
   * the same key, whose answer is already kept, is not counted against that limit again (review of #197).
   */
  readonly replayScope?: (actor: Actor) => string;
  readonly body?: z.ZodType;
  /** The query string's fields, each a string, optional or not. A route without it takes none. */
  readonly query?: z.ZodObject<Record<string, z.ZodType<string | undefined>>>;
  handle(call: Call): Promise<RouteResponse>;
}

type Failure = { readonly code: string } & Readonly<Record<string, unknown>>;

/** A result from the deal code as a response: the value on success, a problem on failure. */
function plain<T extends Json>(result: Result<T, Failure>, status = 200): RouteResponse {
  if (!result.ok) throw new Refusal(result.error.code, result.error);
  return { status, body: result.value };
}

/** The same for an action that carries an idempotency key: a repeat is marked as such. */
function answer<T extends Json>(result: Result<Answer<T>, Failure>, status = 200): RouteResponse {
  if (!result.ok) throw new Refusal(result.error.code, result.error);
  return { status, body: result.value.response, replayed: result.value.replayed };
}

const param = (call: Call, name: string): string => call.params[name] as string;
const id = (call: Call): string => param(call, "id");

const statementQuery = z.object({ from: z.string().max(10), to: z.string().max(10) });
const exportBody = z.object({ kind: z.enum(EXPORT_KINDS), from: z.string().max(10), to: z.string().max(10) }).strict();
/** A list's page: `after` is the previous page's `next`. */
const pageQuery = z.object({ after: z.string().max(60).optional() });
/** A staff read that records: why it is opened, checked against the list by `viewReasonOf`, so a missing one gets its own code. */
const viewQuery = z.object({ reason: z.string().max(40).optional() });
const webhookBody = z.object({ url: z.string().min(1).max(500), events: z.array(z.string().max(40)).min(1).max(10) }).strict();
const keyBody = z.object({ name: z.string().min(1).max(KEY_LIMITS.nameLength), scopes: z.array(z.string().max(30)).min(1).max(6) }).strict();

const orgDealsQuery = z.object({
  view: z.enum(Object.keys(DEAL_VIEWS) as [DealListView, ...DealListView[]]).optional(),
  after: z.string().max(60).optional(),
});

export const routes: readonly Route[] = [
  {
    method: "GET",
    path: "/healthz",
    summary: "The process is running.",
    access: "public",
    handle: () => Promise.resolve({ status: 200, body: { status: "ok" } }),
  },
  {
    method: "GET",
    path: "/readyz",
    summary: "The process can reach its database.",
    access: "public",
    handle: async ({ ctx }) => {
      try {
        await ctx.pool.query("SELECT 1");
        return { status: 200, body: { status: "ready" } };
      } catch {
        throw new Refusal("NOT_READY");
      }
    },
  },
  {
    method: "POST",
    path: "/v1/deals",
    summary: "Propose a deal: write the terms and send them to the other side.",
    access: "user",
    rate: LIMITS.dealsMade,
    replayScope: (actor) => `${scopeOf(actor)} deals.propose`,
    apiKey: "deals.write",
    actsFor: "deals.act",
    idempotent: true,
    body: proposeBody,
    handle: async ({ ctx, actor, idempotencyKey, body }) =>
      answer(await proposeDeal(ctx, actor, { idempotencyKey, ...(body as z.infer<typeof proposeBody>) }), 201),
  },
  {
    method: "GET",
    path: "/v1/deals/:id",
    summary: "A deal as the caller sees it: the terms, the money breakdown and where each side stands.",
    access: "user",
    actsFor: "org.read",
    apiKey: "deals.read",
    handle: async (call) => plain(await getDeal(call.ctx, call.actor, id(call))),
  },
  {
    method: "GET",
    path: "/v1/deals/:id/live",
    summary:
      "Server-sent events: `changed` each time the deal changes, so the page reads it again. Nothing about the deal is in the stream. It ends after ten minutes; the browser opens it again.",
    access: "user",
    rate: LIMITS.streams,
    actsFor: "org.read",
    live: true,
    handle: async (call) => {
      // Only someone who may read the deal hears of its changes: the same check as reading it.
      plain(await getDeal(call.ctx, call.actor, id(call)));
      return { status: 200, body: null, live: { dealId: id(call), person: call.actor.userId } };
    },
  },
  {
    method: "POST",
    path: "/v1/deals/:id/key-points/:point/confirm",
    summary: "Confirm one of the six key points of the version of the terms the person was shown.",
    access: "user",
    apiKey: "deals.write",
    actsFor: "deals.act",
    idempotent: true,
    body: seenVersionBody,
    handle: async (call) =>
      answer(
        await confirmKeyPoint(call.ctx, call.actor, {
          idempotencyKey: call.idempotencyKey,
          dealId: id(call),
          point: param(call, "point"),
          version: (call.body as z.infer<typeof seenVersionBody>).version,
        }),
      ),
  },
  {
    method: "POST",
    path: "/v1/deals/:id/accept",
    summary: "Accept the version of the terms the person was shown. Refused until every key point is confirmed, and if the terms changed since.",
    access: "user",
    apiKey: "deals.write",
    actsFor: "deals.act",
    idempotent: true,
    body: seenVersionBody,
    handle: async (call) =>
      answer(
        await acceptTerms(call.ctx, call.actor, {
          idempotencyKey: call.idempotencyKey,
          dealId: id(call),
          version: (call.body as z.infer<typeof seenVersionBody>).version,
        }),
      ),
  },
  {
    method: "POST",
    path: "/v1/deals/:id/terms",
    summary: "Ask for different terms. Makes a new version that both sides must accept.",
    access: "user",
    apiKey: "deals.write",
    actsFor: "deals.act",
    idempotent: true,
    body: changeTermsBody,
    handle: async (call) =>
      answer(
        await requestTermsChange(call.ctx, call.actor, {
          idempotencyKey: call.idempotencyKey,
          dealId: id(call),
          ...(call.body as z.infer<typeof changeTermsBody>),
        }),
      ),
  },
  {
    method: "POST",
    path: "/v1/orgs",
    summary: "Make an organisation (a business account), with the person making it as its first owner.",
    access: "user",
    idempotent: true,
    body: orgCreateBody,
    handle: async (call) =>
      answer(
        await createOrganisation(call.ctx, call.actor, { idempotencyKey: call.idempotencyKey, name: (call.body as z.infer<typeof orgCreateBody>).name }),
        201,
      ),
  },
  {
    method: "GET",
    path: "/v1/orgs",
    summary: "The organisations the caller belongs to, with their role in each.",
    access: "user",
    handle: async (call) => ({ status: 200, body: { organisations: (await organisationsOf(call.ctx, call.actor)) as unknown as Json } }),
  },
  {
    method: "GET",
    path: "/v1/orgs/:id",
    summary: "One organisation as a member sees it: its members, and its open invitations for those who manage members.",
    access: "user",
    handle: async (call) => plain((await organisationFor(call.ctx, call.actor, id(call))) as Result<Json, Failure>),
  },
  {
    method: "POST",
    path: "/v1/orgs/:id/invites",
    summary: "An owner or admin invites someone with a role. The invitation is shown once.",
    access: "user",
    idempotent: true,
    stepUp: true,
    body: orgRoleBody,
    handle: async (call) =>
      answer(
        await inviteMember(call.ctx, call.actor, {
          idempotencyKey: call.idempotencyKey,
          organisationId: id(call),
          role: (call.body as z.infer<typeof orgRoleBody>).role,
        }),
        201,
      ),
  },
  {
    method: "POST",
    path: "/v1/orgs/:id/invites/:inviteId/revoke",
    summary: "An owner or admin withdraws an invitation not yet used.",
    access: "user",
    idempotent: true,
    handle: async (call) =>
      answer(
        await revokeInvite(call.ctx, call.actor, {
          idempotencyKey: call.idempotencyKey,
          organisationId: id(call),
          inviteId: (call.params as Readonly<Record<string, string>>)["inviteId"] ?? "",
        }),
      ),
  },
  {
    method: "POST",
    path: "/v1/orgs/:id/keys",
    summary: "An owner, admin or developer makes an API key for the organisation, with scopes their role allows. The key is shown once.",
    access: "user",
    idempotent: true,
    stepUp: true,
    body: keyBody,
    handle: async (call) => {
      const body = call.body as z.infer<typeof keyBody>;
      return answer(await makeKey(call.ctx, call.actor, { idempotencyKey: call.idempotencyKey, organisationId: id(call), ...body }), 201);
    },
  },
  {
    method: "POST",
    path: "/v1/orgs/:id/webhooks",
    summary: "Registers an https address to be told of the organisation's deals, with the events it wants. Its signing secret is shown once.",
    access: "user",
    apiKey: "webhooks.manage",
    idempotent: true,
    stepUp: true,
    body: webhookBody,
    handle: async (call) => {
      const body = call.body as z.infer<typeof webhookBody>;
      return answer(
        (await addEndpoint(call.ctx, call.actor, { idempotencyKey: call.idempotencyKey, organisationId: id(call), ...body })) as Result<Answer<Json>, Failure>,
        201,
      );
    },
  },
  {
    method: "GET",
    path: "/v1/orgs/:id/webhooks",
    summary: "The organisation's webhook endpoints, newest first, fifty at a time; never their secrets.",
    access: "user",
    apiKey: "webhooks.manage",
    query: pageQuery,
    handle: async (call) =>
      plain((await listEndpoints(call.ctx, call.actor, id(call), { after: (call.query as z.infer<typeof pageQuery>).after })) as Result<Json, Failure>),
  },
  {
    method: "POST",
    path: "/v1/orgs/:id/webhooks/:endpointId/rotate-secret",
    summary:
      "A new signing secret for an endpoint, shown once; the one before keeps signing beside it for a day. A person, with the PIN: never an API key, which could then sign for the organisation.",
    access: "user",
    idempotent: true,
    stepUp: true,
    handle: async (call) =>
      answer(
        (await rotateSecret(call.ctx, call.actor, {
          idempotencyKey: call.idempotencyKey,
          organisationId: id(call),
          endpointId: param(call, "endpointId"),
        })) as Result<Answer<Json>, Failure>,
      ),
  },
  {
    method: "GET",
    path: "/v1/orgs/:id/webhooks/:endpointId",
    summary: "One of the organisation's webhook endpoints; never its secret.",
    access: "user",
    apiKey: "webhooks.manage",
    handle: async (call) => plain((await getEndpoint(call.ctx, call.actor, id(call), param(call, "endpointId"))) as Result<Json, Failure>),
  },
  {
    method: "POST",
    path: "/v1/orgs/:id/webhooks/:endpointId/disable",
    summary: "Switches a webhook endpoint off, for good.",
    access: "user",
    apiKey: "webhooks.manage",
    idempotent: true,
    handle: async (call) =>
      answer(
        (await disableEndpoint(call.ctx, call.actor, {
          idempotencyKey: call.idempotencyKey,
          organisationId: id(call),
          endpointId: param(call, "endpointId"),
        })) as Result<Answer<Json>, Failure>,
      ),
  },
  {
    method: "GET",
    path: "/v1/orgs/:id/webhooks/:endpointId/deliveries",
    summary: "An endpoint's deliveries, newest first, fifty at a time: what was sent, how it went, when it is tried again.",
    access: "user",
    apiKey: "webhooks.manage",
    query: pageQuery,
    handle: async (call) =>
      plain(
        (await listDeliveries(call.ctx, call.actor, id(call), param(call, "endpointId"), { after: (call.query as z.infer<typeof pageQuery>).after })) as Result<
          Json,
          Failure
        >,
      ),
  },
  {
    method: "GET",
    path: "/v1/orgs/:id/webhook-deliveries/:deliveryId",
    summary: "One delivery, with every attempt to send it: when, the answer's status and its first characters, or why none came.",
    access: "user",
    apiKey: "webhooks.manage",
    handle: async (call) => plain((await getDelivery(call.ctx, call.actor, id(call), param(call, "deliveryId"))) as Result<Json, Failure>),
  },
  {
    method: "POST",
    path: "/v1/orgs/:id/webhook-deliveries/:deliveryId/resend",
    summary: "Sends a delivery again, at once, under the same message id.",
    access: "user",
    apiKey: "webhooks.manage",
    idempotent: true,
    handle: async (call) =>
      answer(
        (await resendDelivery(call.ctx, call.actor, {
          idempotencyKey: call.idempotencyKey,
          organisationId: id(call),
          deliveryId: param(call, "deliveryId"),
        })) as Result<Answer<Json>, Failure>,
      ),
  },
  {
    method: "GET",
    path: "/v1/orgs/:id/keys",
    summary: "The organisation's API keys, newest first, revoked ones too, fifty at a time; never the keys themselves. Owners, admins, developers.",
    access: "user",
    query: pageQuery,
    handle: async (call) =>
      plain((await listKeys(call.ctx, call.actor, id(call), { after: (call.query as z.infer<typeof pageQuery>).after })) as Result<Json, Failure>),
  },
  {
    method: "POST",
    path: "/v1/orgs/:id/keys/:keyId/revoke",
    summary: "An owner, admin or developer revokes an API key, at once.",
    access: "user",
    idempotent: true,
    handle: async (call) =>
      answer(
        (await revokeKey(call.ctx, call.actor, {
          idempotencyKey: call.idempotencyKey,
          organisationId: id(call),
          keyId: param(call, "keyId"),
        })) as Result<Answer<Json>, Failure>,
      ),
  },
  {
    method: "POST",
    path: "/v1/orgs/join",
    summary: "Join an organisation with an invitation, signed in as yourself.",
    access: "user",
    idempotent: true,
    body: orgJoinBody,
    handle: async (call) =>
      answer(await acceptInvite(call.ctx, call.actor, { idempotencyKey: call.idempotencyKey, invite: (call.body as z.infer<typeof orgJoinBody>).invite })),
  },
  {
    method: "POST",
    path: "/v1/orgs/:id/members/:memberId/role",
    summary: "An owner or admin changes a member's role. Only an owner makes or unmakes an owner; one owner always stays.",
    access: "user",
    idempotent: true,
    stepUp: true,
    body: orgRoleBody,
    handle: async (call) =>
      answer(
        await changeRole(call.ctx, call.actor, {
          idempotencyKey: call.idempotencyKey,
          organisationId: id(call),
          memberId: (call.params as Readonly<Record<string, string>>)["memberId"] ?? "",
          role: (call.body as z.infer<typeof orgRoleBody>).role,
        }),
      ),
  },
  {
    method: "POST",
    path: "/v1/orgs/:id/members/:memberId/remove",
    summary: "An owner or admin removes a member, or a member leaves. One owner always stays.",
    access: "user",
    idempotent: true,
    stepUp: true,
    handle: async (call) =>
      answer(
        await removeMember(call.ctx, call.actor, {
          idempotencyKey: call.idempotencyKey,
          organisationId: id(call),
          memberId: (call.params as Readonly<Record<string, string>>)["memberId"] ?? "",
        }),
      ),
  },
  {
    method: "POST",
    path: "/v1/orgs/:id/links",
    summary: "An owner or admin makes a payment link: terms the organisation accepts once, for every deal made from it.",
    access: "user",
    apiKey: "links.write",
    idempotent: true,
    stepUp: true,
    body: linkCreateBody,
    handle: async (call) =>
      answer(
        await createLink(call.ctx, call.actor, {
          idempotencyKey: call.idempotencyKey,
          organisationId: id(call),
          ...(call.body as z.infer<typeof linkCreateBody>),
        }),
        201,
      ),
  },
  {
    method: "GET",
    path: "/v1/orgs/:id/links",
    summary: "An organisation's payment links, newest first, fifty at a time, for any member. `after` is the previous page's `next`.",
    access: "user",
    apiKey: "links.read",
    query: pageQuery,
    handle: async (call) =>
      plain((await listLinks(call.ctx, call.actor, id(call), { after: (call.query as z.infer<typeof pageQuery>).after })) as Result<Json, Failure>),
  },
  {
    method: "GET",
    path: "/v1/orgs/:id/links/:linkId",
    summary: "One of the organisation's payment links, for any member.",
    access: "user",
    apiKey: "links.read",
    handle: async (call) => plain((await getLink(call.ctx, call.actor, id(call), param(call, "linkId"))) as Result<Json, Failure>),
  },
  {
    method: "GET",
    path: "/v1/orgs/:id/deals",
    summary: "An organisation's deals, newest first, fifty at a time, for any member. `view` narrows them; `after` is the previous page's `next`.",
    access: "user",
    apiKey: "deals.read",
    query: orgDealsQuery,
    handle: async (call) => {
      const query = call.query as z.infer<typeof orgDealsQuery>;
      return plain(
        (await listOrgDeals(call.ctx, call.actor, id(call), { view: (query.view ?? "all") as DealListView, after: query.after })) as Result<Json, Failure>,
      );
    },
  },
  {
    method: "GET",
    path: "/v1/orgs/:id/summary",
    summary: "An organisation's dashboard, for any member: deals waiting for payment, money held, on its way and paid out.",
    access: "user",
    apiKey: "deals.read",
    handle: async (call) => plain((await orgSummary(call.ctx, call.actor, id(call))) as Result<Json, Failure>),
  },
  {
    method: "GET",
    path: "/v1/orgs/:id/statement",
    summary: "An organisation's statement for a period of days (`from`, `to`, both included): its deals and each account's totals. Owners, admins, finance.",
    access: "user",
    apiKey: "statements.read",
    query: statementQuery,
    handle: async (call) => plain((await statementOf(call.ctx, call.actor, id(call), call.query as z.infer<typeof statementQuery>)) as Result<Json, Failure>),
  },
  {
    method: "POST",
    path: "/v1/orgs/:id/exports",
    summary: "An owner, admin or finance member exports a period's deals or ledger movements, every row. Each export is recorded.",
    access: "user",
    rate: LIMITS.exports,
    apiKey: "statements.read",
    idempotent: true,
    body: exportBody,
    handle: async (call) =>
      plain(
        (await exportStatement(call.ctx, call.actor, id(call), {
          idempotencyKey: call.idempotencyKey,
          ...(call.body as z.infer<typeof exportBody>),
        })) as Result<Json, Failure>,
      ),
  },
  {
    method: "GET",
    path: "/v1/orgs/:id/exports",
    summary: "The organisation's newest exports: who downloaded which period, and when. Owners, admins, finance.",
    access: "user",
    apiKey: "statements.read",
    handle: async (call) => plain((await listExports(call.ctx, call.actor, id(call))) as Result<Json, Failure>),
  },
  {
    method: "POST",
    path: "/v1/orgs/:id/links/:linkId/terms",
    summary: "An owner or admin changes a payment link's terms: a new version for deals made from now on.",
    access: "user",
    apiKey: "links.write",
    idempotent: true,
    stepUp: true,
    body: linkTermsBody,
    handle: async (call) =>
      answer(
        await changeLinkTerms(call.ctx, call.actor, {
          idempotencyKey: call.idempotencyKey,
          organisationId: id(call),
          linkId: param(call, "linkId"),
          terms: (call.body as z.infer<typeof linkTermsBody>).terms,
        }),
      ),
  },
  {
    method: "POST",
    path: "/v1/orgs/:id/links/:linkId/disable",
    summary: "An owner or admin switches a payment link off for good. Deals already made from it carry on.",
    access: "user",
    apiKey: "links.write",
    idempotent: true,
    handle: async (call) =>
      answer(await disableLink(call.ctx, call.actor, { idempotencyKey: call.idempotencyKey, organisationId: id(call), linkId: param(call, "linkId") })),
  },
  {
    method: "GET",
    path: "/v1/links/:code",
    summary: "A payment link as anyone with it sees it: the seller's name, the terms, and what a deal made now would cost.",
    access: "public",
    handle: async (call) => {
      const found = await publicLink(call.ctx, param(call, "code"));
      // Only codes that are no link are counted: guessing is slowed, and a real link is never refused (review of #197).
      if (!found.ok && found.error.code === "NOT_FOUND") await call.limit(LIMITS.linkMisses, call.address ?? WEB_WITHOUT_ADDRESS);
      return plain(found as Result<Json, Failure>);
    },
  },
  {
    method: "POST",
    path: "/v1/links/:code/deals",
    summary: "Buy through a payment link: the deal is made from the version read, with every key point confirmed, agreed and ready to pay.",
    access: "user",
    rate: LIMITS.dealsMade,
    replayScope: (actor) => `${actor.userId} links.buy`,
    idempotent: true,
    body: linkBuyBody,
    handle: async (call) =>
      answer(
        await buyFromLink(call.ctx, call.actor, {
          idempotencyKey: call.idempotencyKey,
          code: param(call, "code"),
          ...(call.body as z.infer<typeof linkBuyBody>),
        }),
        201,
      ),
  },
  {
    method: "POST",
    path: "/v1/deals/:id/cancel",
    summary: "Either side cancels a deal that is not paid yet. Once the money is held, cancelling needs both sides.",
    access: "user",
    apiKey: "deals.write",
    actsFor: "deals.act",
    idempotent: true,
    handle: async (call) => answer(await cancelDeal(call.ctx, call.actor, { idempotencyKey: call.idempotencyKey, dealId: id(call) })),
  },
  {
    method: "POST",
    path: "/v1/deals/:id/cancel-requests",
    summary: "One side asks to cancel a paid deal. If the other side agrees, the buyer gets the money back.",
    access: "user",
    actsFor: "deals.act",
    idempotent: true,
    stepUp: true,
    handle: async (call) => answer(await askToCancel(call.ctx, call.actor, { idempotencyKey: call.idempotencyKey, dealId: id(call) })),
  },
  {
    method: "POST",
    path: "/v1/deals/:id/cancel-requests/:requestId/answer",
    summary: "The other side agrees to cancel (the deal is cancelled and the buyer refunded) or declines.",
    access: "user",
    actsFor: "deals.act",
    idempotent: true,
    stepUp: (body) => (body as z.infer<typeof cancelAnswerBody>).agree,
    body: cancelAnswerBody,
    handle: async (call) =>
      answer(
        await answerCancelRequest(call.ctx, call.actor, {
          idempotencyKey: call.idempotencyKey,
          dealId: id(call),
          requestId: param(call, "requestId"),
          agree: (call.body as z.infer<typeof cancelAnswerBody>).agree,
        }),
      ),
  },
  {
    method: "POST",
    path: "/v1/deals/:id/cancel-requests/:requestId/withdraw",
    summary: "The side that asked to cancel takes the request back.",
    access: "user",
    actsFor: "deals.act",
    idempotent: true,
    handle: async (call) =>
      answer(await withdrawCancelRequest(call.ctx, call.actor, { idempotencyKey: call.idempotencyKey, dealId: id(call), requestId: param(call, "requestId") })),
  },
  {
    method: "POST",
    path: "/v1/deals/:id/disputes",
    summary: "Open a dispute about one agreed point or term. The money freezes until the two sides agree or a person decides.",
    access: "user",
    actsFor: "deals.act",
    idempotent: true,
    body: disputeBody,
    handle: async (call) => {
      const body = call.body as z.infer<typeof disputeBody>;
      return answer(
        await openDispute(call.ctx, call.actor, {
          idempotencyKey: call.idempotencyKey,
          dealId: id(call),
          reason: body.reason,
          subject: body.point === undefined ? { term: body.term as NonNullable<typeof body.term> } : { point: body.point },
          statement: body.statement,
        }),
      );
    },
  },
  {
    method: "POST",
    path: "/v1/deals/:id/dispute-offers",
    summary: "Offer an outcome to a dispute: release everything to the seller, or refund everything to the buyer. Replaces any open offer.",
    access: "user",
    actsFor: "deals.act",
    idempotent: true,
    stepUp: true,
    body: offerBody,
    handle: async (call) =>
      answer(
        await makeOffer(call.ctx, call.actor, { idempotencyKey: call.idempotencyKey, dealId: id(call), kind: (call.body as z.infer<typeof offerBody>).kind }),
      ),
  },
  {
    method: "POST",
    path: "/v1/deals/:id/dispute-offers/:offerId/answer",
    summary: "The other side accepts the offer (it is carried out at once and the dispute is settled) or declines it.",
    access: "user",
    actsFor: "deals.act",
    idempotent: true,
    stepUp: (body) => (body as z.infer<typeof offerAnswerBody>).accept,
    body: offerAnswerBody,
    handle: async (call) =>
      answer(
        await answerOffer(call.ctx, call.actor, {
          idempotencyKey: call.idempotencyKey,
          dealId: id(call),
          offerId: param(call, "offerId"),
          accept: (call.body as z.infer<typeof offerAnswerBody>).accept,
        }),
      ),
  },
  {
    method: "POST",
    path: "/v1/deals/:id/dispute-offers/:offerId/withdraw",
    summary: "The side that made an offer takes it back.",
    access: "user",
    actsFor: "deals.act",
    idempotent: true,
    handle: async (call) =>
      answer(await withdrawOffer(call.ctx, call.actor, { idempotencyKey: call.idempotencyKey, dealId: id(call), offerId: param(call, "offerId") })),
  },
  {
    method: "POST",
    path: "/v1/deals/:id/disputes/appeal",
    summary: "Either side appeals a case handler's decision before its appeal time ends. Another case handler decides finally.",
    access: "user",
    actsFor: "deals.act",
    idempotent: true,
    body: appealBody,
    handle: async (call) =>
      answer(
        await appealDispute(call.ctx, call.actor, {
          idempotencyKey: call.idempotencyKey,
          dealId: id(call),
          statement: (call.body as z.infer<typeof appealBody>).statement,
        }),
      ),
  },
  {
    method: "POST",
    path: "/v1/deals/:id/payments",
    summary: "Start or continue paying for an agreed deal. Safe to repeat: a deal has one open payment at a time.",
    access: "user",
    rate: LIMITS.payments,
    handle: async (call) => plain(await startPayment(call.ctx, call.actor, id(call))),
  },
  {
    method: "POST",
    path: "/v1/deals/:id/deliver",
    summary: "The seller marks the deal delivered. The buyer's checking time starts.",
    access: "user",
    apiKey: "deals.write",
    actsFor: "deals.act",
    idempotent: true,
    handle: async (call) => answer(await markDelivered(call.ctx, call.actor, { idempotencyKey: call.idempotencyKey, dealId: id(call) })),
  },
  {
    method: "POST",
    path: "/v1/deals/:id/accept-delivery",
    summary: "The buyer accepts what was delivered. The held money is released to the seller.",
    access: "user",
    idempotent: true,
    stepUp: true,
    handle: async (call) => answer(await acceptDelivery(call.ctx, call.actor, { idempotencyKey: call.idempotencyKey, dealId: id(call) })),
  },
  {
    method: "POST",
    path: "/v1/deals/:id/handover-code",
    summary: "The buyer gets the handover code, to give the seller only once they have the item and are satisfied. A new one replaces the last.",
    access: "user",
    idempotent: true,
    stepUp: true,
    handle: async (call) => {
      const issued = await issueHandoverCode(call.ctx, call.actor, { idempotencyKey: call.idempotencyKey, dealId: id(call) });
      if (!issued.ok) throw new Refusal(issued.error.code, issued.error);
      // The code is shown once and never stored readable: a repeated request is answered without it.
      return { status: 201, body: { ...issued.value.response, code: issued.value.code }, replayed: issued.value.replayed };
    },
  },
  {
    method: "POST",
    path: "/v1/deals/:id/handover",
    summary: "The seller enters the code the buyer gave. A correct code accepts the deal; five wrong ones lock it.",
    access: "user",
    apiKey: "deals.write",
    actsFor: "deals.act",
    idempotent: true,
    body: handoverBody,
    handle: async (call) =>
      answer(
        await enterHandoverCode(call.ctx, call.actor, {
          idempotencyKey: call.idempotencyKey,
          dealId: id(call),
          code: (call.body as z.infer<typeof handoverBody>).code,
        }),
      ),
  },
  {
    method: "POST",
    path: "/v1/webhooks/telegram",
    summary: "Where Telegram sends the bot's updates. Answered only with Telegram's secret header; each update handled once.",
    access: "provider",
    handle: async ({ ctx, raw, headers }) => {
      // Not Telegram, or Telegram is off: nothing is here.
      if (!fromTelegram(ctx.telegram, headers["x-telegram-bot-api-secret-token"])) throw new Refusal("NOT_FOUND");
      let update: unknown = null;
      try {
        update = JSON.parse(Buffer.from(raw).toString("utf8"));
      } catch {
        // Answered all the same: Telegram would only send it again.
      }
      await handleUpdate(ctx, update);
      return { status: 200, body: {} };
    },
  },
  {
    method: "POST",
    path: "/v1/telegram/link-code",
    summary: "A one-use code, and the address that opens the bot with it, to link the person's Telegram. Shown once; ten minutes.",
    access: "user",
    idempotent: true,
    handle: async (call) => answer(await makeLinkCode(call.ctx, call.actor, { idempotencyKey: call.idempotencyKey }), 201),
  },
  {
    method: "GET",
    path: "/v1/telegram/link",
    summary: "Whether the person's Telegram is linked, and since when; never the Telegram account itself.",
    access: "user",
    handle: async (call) => ({ status: 200, body: (await linkOf(call.ctx, call.actor)) as unknown as Json }),
  },
  {
    method: "POST",
    path: "/v1/telegram/unlink",
    summary: "Unlinks the person's Telegram; the bot says so in the chat.",
    access: "user",
    idempotent: true,
    handle: async (call) => answer(await unlink(call.ctx, call.actor, { idempotencyKey: call.idempotencyKey })),
  },
  {
    method: "POST",
    path: "/v1/telegram/mini-app/deals",
    summary: "Inside Telegram: the deals of the person whose linked account Telegram's Mini App data is about, to read only.",
    access: "public",
    body: miniAppBody,
    handle: async (call) => {
      await miniAppFrom(call);
      return plain((await miniAppDeals(call.ctx, (call.body as z.infer<typeof miniAppBody>).initData)) as unknown as Result<Json, Failure>);
    },
  },
  {
    method: "POST",
    path: "/v1/telegram/mini-app/deals/:id",
    summary: "Inside Telegram: one of that person's deals, as the web app shows it, to read only. Anything that moves money opens the web app.",
    access: "public",
    body: miniAppBody,
    handle: async (call) => {
      await miniAppFrom(call);
      return plain((await miniAppDeal(call.ctx, (call.body as z.infer<typeof miniAppBody>).initData, id(call))) as unknown as Result<Json, Failure>);
    },
  },
  {
    method: "POST",
    path: "/v1/webhooks/providers/:code",
    summary: "Where a payment provider sends its callbacks. The signature is checked on the raw body.",
    access: "provider",
    handle: async ({ ctx, params, raw, headers }) => {
      if (params["code"] !== ctx.provider.code) throw new Refusal("NOT_FOUND");
      const received = await receiveProviderCallback(ctx, raw, headers);
      if (!received.accepted) throw new Refusal("CALLBACK_REJECTED");
      // The same answer whether this was the first copy or a repeat: the provider only needs to know we have it.
      return { status: 200, body: { received: true } };
    },
  },
  {
    method: "POST",
    path: "/v1/auth/codes",
    summary: "Send a six-digit code by SMS to prove a phone number. The answer is the same whether or not the number has an account.",
    access: "public",
    body: phoneBody,
    handle: async (call) => {
      // By address and by its wider network; the code is counted for the number and that network too (S4).
      const sender = call.address === null ? null : networkKey(call.address);
      if (call.address !== null && sender !== null) {
        await call.limit(LIMITS.codes, call.address);
        await call.limit(LIMITS.codesWide, sender);
      }
      return plain(await sendCode(call.ctx, { phone: (call.body as z.infer<typeof phoneBody>).phone, sender }), 202);
    },
  },
  {
    method: "POST",
    path: "/v1/auth/codes/:id/verify",
    summary: "Check the code. The right one gives a one-time proof of the number, to set or enter the PIN, and says whether it has an account.",
    access: "public",
    body: codeBody,
    handle: async (call) => {
      await tryFrom(call);
      return plain(await verifyCode(call.ctx, { challengeId: id(call), code: (call.body as z.infer<typeof codeBody>).code }));
    },
  },
  {
    method: "POST",
    path: "/v1/auth/pin",
    summary: "With the proof: make the account and set the PIN, or enter it. Trusts this device and starts a session.",
    access: "public",
    body: proofPinBody,
    handle: async (call) => {
      await tryFrom(call);
      return plain(await signInWithProof(call.ctx, call.body as z.infer<typeof proofPinBody>));
    },
  },
  {
    method: "POST",
    path: "/v1/auth/device",
    summary: "On a device trusted before: the PIN alone starts a session.",
    access: "public",
    body: devicePinBody,
    handle: async (call) => {
      await tryFrom(call);
      return plain(await signInOnDevice(call.ctx, call.body as z.infer<typeof devicePinBody>));
    },
  },
  {
    method: "POST",
    path: "/v1/auth/passkeys/options",
    summary: "What the browser needs to make a passkey for this account. Asks for the PIN given in the last few minutes.",
    access: "user",
    stepUp: true,
    handle: async (call) => ({ status: 200, body: (await passkeyRegistrationOptions(call.ctx, sessionOf(call))) as unknown as Json }),
  },
  {
    method: "POST",
    path: "/v1/auth/passkeys",
    summary: "Add the passkey the browser made, checked against the challenge from the options.",
    access: "user",
    body: passkeyBody,
    handle: async (call) => {
      const body = call.body as z.infer<typeof passkeyBody>;
      return plain(
        await addPasskey(call.ctx, sessionOf(call), { challengeId: body.challengeId, response: body.response as unknown as RegistrationResponseJSON }),
        201,
      );
    },
  },
  {
    method: "GET",
    path: "/v1/auth/passkeys",
    summary: "This person's passkeys.",
    access: "user",
    handle: async (call) => ({ status: 200, body: { passkeys: [...(await listPasskeys(call.ctx, sessionOf(call)))] } }),
  },
  {
    method: "POST",
    path: "/v1/auth/passkeys/:id/remove",
    summary: "Remove one of this person's passkeys. Asks for the PIN given in the last few minutes.",
    access: "user",
    stepUp: true,
    handle: async (call) => plain(await removePasskey(call.ctx, sessionOf(call), id(call))),
  },
  {
    method: "POST",
    path: "/v1/auth/passkey/options",
    summary: "A challenge to sign in with a passkey, for any passkey of this site.",
    access: "public",
    handle: async (call) => {
      if (call.address !== null) await call.limit(LIMITS.options, call.address);
      return { status: 200, body: (await passkeySignInOptions(call.ctx)) as unknown as Json };
    },
  },
  {
    method: "POST",
    path: "/v1/auth/passkey",
    summary: "Sign in with a passkey: its signature over the challenge, with the person verified on their device. Trusts this device.",
    access: "public",
    body: passkeySignInBody,
    handle: async (call) => {
      await tryFrom(call);
      const body = call.body as z.infer<typeof passkeySignInBody>;
      return plain(
        await signInWithPasskey(call.ctx, {
          challengeId: body.challengeId,
          response: body.response as unknown as AuthenticationResponseJSON,
          device: body.device,
        }),
      );
    },
  },
  {
    method: "POST",
    path: "/v1/auth/step-up",
    summary: "Give the PIN again in this session, before a money action.",
    access: "user",
    body: pinBody,
    handle: async (call) => plain(await stepUp(call.ctx, sessionOf(call), call.body as z.infer<typeof pinBody>)),
  },
  {
    method: "POST",
    path: "/v1/auth/sign-out",
    summary: "End this session.",
    access: "user",
    handle: async (call) => {
      await signOut(call.ctx, sessionOf(call));
      return { status: 200, body: { signedOut: true } };
    },
  },
  {
    method: "GET",
    path: "/v1/auth/sessions",
    summary: "Where this person is signed in: their open sessions, newest first.",
    access: "user",
    handle: async (call) => ({ status: 200, body: { sessions: [...(await listSessions(call.ctx, sessionOf(call)))] } }),
  },
  {
    method: "POST",
    path: "/v1/auth/sessions/:id/end",
    summary: "End one of this person's sessions, on any device.",
    access: "user",
    handle: async (call) => plain(await endSession(call.ctx, sessionOf(call), id(call))),
  },
  {
    method: "POST",
    path: "/v1/staff-auth/invites/options",
    summary: "For a staff invitation: what the browser needs to make the staff member's passkey, and who it is for.",
    access: "public",
    body: staffInviteBody,
    handle: async (call) => {
      // Opening the page is not a try at signing in: it counts with challenges, so link previews and page loads never
      // lock staff out of signing in (review of #74). Guessing an invitation is hopeless: 32 random bytes.
      await optionsFrom(call);
      return plain((await enrolOptions(call.ctx, call.body as z.infer<typeof staffInviteBody>)) as unknown as Result<Json, Failure>);
    },
  },
  {
    method: "POST",
    path: "/v1/staff-auth/invites/passkey",
    summary: "Keep the passkey made on a staff invitation, use the invitation up, and start a staff session.",
    access: "public",
    body: staffEnrolBody,
    handle: async (call) => {
      await tryFrom(call);
      const body = call.body as z.infer<typeof staffEnrolBody>;
      return plain(
        await enrol(call.ctx, {
          invite: body.invite,
          code: body.code,
          challengeId: body.challengeId,
          response: body.response as unknown as RegistrationResponseJSON,
        }),
        201,
      );
    },
  },
  {
    method: "POST",
    path: "/v1/staff-auth/options",
    summary: "A challenge for a staff member to sign in with their passkey.",
    access: "public",
    handle: async (call) => {
      await optionsFrom(call);
      return { status: 200, body: (await staffSignInOptions(call.ctx)) as unknown as Json };
    },
  },
  {
    method: "POST",
    path: "/v1/staff-auth/sign-in",
    summary: "Sign a staff member in with their passkey, with the person verified on their device. Starts a short staff session.",
    access: "public",
    body: passkeyBody,
    handle: async (call) => {
      await tryFrom(call);
      const body = call.body as z.infer<typeof passkeyBody>;
      return plain(await staffSignIn(call.ctx, { challengeId: body.challengeId, response: body.response as unknown as AuthenticationResponseJSON }));
    },
  },
  {
    method: "POST",
    path: "/v1/staff-auth/step-up/options",
    summary: "A challenge for a signed-in staff member to confirm with their own passkey before an action that moves money.",
    access: "staff",
    permission: "staff.self",
    handle: async (call) => {
      await optionsFrom(call);
      return { status: 200, body: (await staffStepUpOptions(call.ctx, call.staff.staffId)) as unknown as Json };
    },
  },
  {
    method: "POST",
    path: "/v1/staff-auth/step-up",
    summary: "Confirm with the passkey: actions that move money or change the team are allowed in this session for five minutes.",
    access: "staff",
    permission: "staff.self",
    body: passkeyBody,
    handle: async (call) => {
      await tryFrom(call);
      if (call.staff.session === undefined) throw new Refusal("NO_SESSION");
      const body = call.body as z.infer<typeof passkeyBody>;
      return plain(
        await staffStepUp(
          call.ctx,
          { staffId: call.staff.staffId, sessionId: call.staff.session.sessionId },
          { challengeId: body.challengeId, response: body.response as unknown as AuthenticationResponseJSON },
        ),
      );
    },
  },
  {
    method: "GET",
    path: "/v1/staff-auth/me",
    summary: "Who this staff session belongs to: their id, name and role now.",
    access: "staff",
    permission: "staff.self",
    handle: (call) => Promise.resolve({ status: 200, body: { staffId: call.staff.staffId, name: call.staff.name ?? null, role: call.staff.role } }),
  },
  {
    method: "POST",
    path: "/v1/staff-auth/sign-out",
    summary: "End this staff session.",
    access: "staff",
    permission: "staff.self",
    handle: async (call) => {
      if (call.staff.session === undefined) throw new Refusal("NO_SESSION");
      await staffSignOut(call.ctx, { staffId: call.staff.staffId, sessionId: call.staff.session.sessionId });
      return { status: 200, body: { signedOut: true } };
    },
  },
  {
    method: "GET",
    path: "/v1/staff/team",
    summary: "Everyone on the staff: role, whether they made their passkey, when they last signed in, whether disabled.",
    access: "staff",
    permission: "staff.manage",
    handle: async ({ ctx }) => ({ status: 200, body: await listTeam(ctx) }),
  },
  {
    method: "POST",
    path: "/v1/staff/team/invites",
    summary:
      "Put forward a new staff member. Their one-time link is returned now, once, and works only after a second person approves; a repeat of the request returns no link.",
    access: "staff",
    permission: "staff.manage",
    idempotent: true,
    body: teamInviteBody,
    staffStepUp: true,
    handle: async ({ ctx, staff, body, idempotencyKey }) =>
      answer(await proposeInvite(ctx, staff, { idempotencyKey, ...(body as z.infer<typeof teamInviteBody>) }), 201),
  },
  {
    method: "POST",
    path: "/v1/staff/team/:id/role",
    summary: "Put forward a new role for a staff member. It takes effect when a second person approves it.",
    access: "staff",
    permission: "staff.manage",
    idempotent: true,
    body: teamRoleBody,
    staffStepUp: true,
    handle: async (call) =>
      answer(
        await proposeRole(call.ctx, call.staff, {
          idempotencyKey: call.idempotencyKey,
          staffId: id(call),
          role: (call.body as z.infer<typeof teamRoleBody>).role,
        }),
        201,
      ),
  },
  {
    method: "POST",
    path: "/v1/staff/team/:id/passkey",
    summary:
      "Put forward a new passkey for someone who lost theirs. Its one-time link is returned now, once, and works only after a second person approves; making it removes their old passkeys.",
    access: "staff",
    permission: "staff.manage",
    idempotent: true,
    staffStepUp: true,
    handle: async (call) => answer(await proposePasskey(call.ctx, call.staff, { idempotencyKey: call.idempotencyKey, staffId: id(call) }), 201),
  },
  {
    method: "POST",
    path: "/v1/staff/team/:id/disable",
    summary: "Disable a staff member at once: no more sign-in, their sessions end, and changes waiting on them are cancelled.",
    access: "staff",
    permission: "staff.manage",
    idempotent: true,
    staffStepUp: true,
    handle: async (call) => answer(await disableStaff(call.ctx, call.staff, { idempotencyKey: call.idempotencyKey, staffId: id(call) })),
  },
  {
    method: "GET",
    path: "/v1/staff/team/changes",
    summary: "Changes to who has access that wait for a second person, oldest first.",
    access: "staff",
    permission: "staff.approve",
    handle: async ({ ctx }) => ({ status: 200, body: await listChanges(ctx) }),
  },
  {
    method: "POST",
    path: "/v1/staff/team/changes/:id/approve",
    summary: "Approve a change to who has access. Never one's own, nor one about oneself.",
    access: "staff",
    permission: "staff.approve",
    idempotent: true,
    staffStepUp: true,
    handle: async (call) => answer(await approveChange(call.ctx, call.staff, { idempotencyKey: call.idempotencyKey, changeId: id(call) })),
  },
  {
    method: "POST",
    path: "/v1/staff/team/changes/:id/refuse",
    summary: "Turn a change down; whoever put it forward withdraws it the same way.",
    access: "staff",
    permission: "staff.approve",
    idempotent: true,
    handle: async (call) => answer(await refuseChange(call.ctx, call.staff, { idempotencyKey: call.idempotencyKey, changeId: id(call) })),
  },
  {
    method: "GET",
    path: "/v1/staff/work",
    summary: "The work queue: messages for people that this staff member's role handles, oldest first (at most 50).",
    access: "staff",
    permission: "work.handle",
    handle: async (call) => ({ status: 200, body: await listWork(call.ctx, call.staff, 50) }),
  },
  {
    method: "POST",
    path: "/v1/staff/work/:id/handled",
    summary: "Mark a work item handled, saying what was done. It moves no money: the tools that do have their own routes.",
    access: "staff",
    permission: "work.handle",
    idempotent: true,
    body: handledBody,
    handle: async (call) =>
      answer(
        await handleWork(call.ctx, call.staff, {
          idempotencyKey: call.idempotencyKey,
          workId: id(call),
          note: (call.body as z.infer<typeof handledBody>).note,
        }),
      ),
  },
  {
    method: "POST",
    path: "/v1/staff/work/:id/retry",
    summary: "Put work the worker set aside back for it to try again (a payout or refund to send, a callback to handle).",
    access: "staff",
    permission: "work.handle",
    idempotent: true,
    handle: async (call) => answer(await retrySetAside(call.ctx, call.staff, { idempotencyKey: call.idempotencyKey, workId: id(call) })),
  },
  {
    method: "GET",
    path: "/v1/staff/disputes/:id",
    summary: "A dispute case: the agreed terms first, then the statements, offers, decision, appeal and every step, with how the deal was agreed.",
    access: "staff",
    permission: "dispute.read",
    records: "dispute",
    query: viewQuery,
    handle: async (call) => plain(await getDisputeCase(call.ctx, call.staff, id(call))),
  },
  {
    method: "GET",
    path: "/v1/staff/deals/:id",
    summary:
      "Everything about one deal's money: holdings, payments, payouts, refunds, disputes, history, decisions, and the ledger for roles with ledger rights.",
    access: "staff",
    permission: "deal.inspect",
    records: "deal",
    query: viewQuery,
    handle: async (call) => plain(await inspectDeal(call.ctx, call.staff, id(call))),
  },
  {
    method: "GET",
    path: "/v1/staff/deals/:id/agreement",
    summary: "For staff handling a case: every version of the terms, every confirmation and acceptance, every state change.",
    access: "staff",
    permission: "agreement.read",
    records: "agreement",
    query: viewQuery,
    handle: async (call) => plain(await agreementFor(call.ctx, call.staff, id(call))),
  },
  {
    method: "POST",
    path: "/v1/staff/payouts/:id/approve",
    summary: "Approve a payout that is waiting for a person.",
    access: "staff",
    permission: "payout.approve",
    idempotent: true,
    staffStepUp: true,
    handle: async (call) => answer(await approvePayout(call.ctx, call.staff.staffId, { idempotencyKey: call.idempotencyKey, payoutId: id(call) })),
  },
  {
    method: "POST",
    path: "/v1/staff/orgs/:id/keys/revoke-all",
    summary: "Revoke every API key of one organisation at once, with a reason, in an incident. Never delayed by a second check.",
    access: "staff",
    permission: "org.keys.revoke",
    idempotent: true,
    body: keysOffBody,
    handle: async ({ ctx, staff, body, idempotencyKey, params }) =>
      answer(
        (await revokeAllKeys(ctx, staff.staffId, {
          idempotencyKey,
          organisationId: String(params["id"]),
          reason: (body as z.infer<typeof keysOffBody>).reason,
        })) as Result<Answer<Json>, Failure>,
      ),
  },
  {
    method: "POST",
    path: "/v1/staff/accounts/:id/sessions/end-all",
    summary: "End every session of one person and forget the devices they trusted, with a reason. Never delayed by a second check.",
    access: "staff",
    permission: "account.sessions.end",
    idempotent: true,
    body: endSessionsBody,
    handle: async ({ ctx, staff, body, idempotencyKey, params }) =>
      answer(
        await endAllSessions(ctx, staff.staffId, {
          idempotencyKey,
          accountId: String(params["id"]),
          reason: (body as z.infer<typeof endSessionsBody>).reason,
        }),
      ),
  },
  {
    method: "GET",
    path: "/v1/staff/switches/payouts-paused",
    summary: "Whether every payout is stopped, and who last changed the switch and when.",
    access: "staff",
    permission: "payouts.read",
    handle: async ({ ctx }) => ({ status: 200, body: await payoutSwitch(ctx) }),
  },
  {
    method: "PUT",
    path: "/v1/staff/switches/payouts-paused",
    summary: "Stop every payout from being sent, or allow them again.",
    access: "staff",
    permission: "payouts.pause",
    idempotent: true,
    body: pauseBody,
    staffStepUp: (body) => !(body as z.infer<typeof pauseBody>).paused,
    handle: async ({ ctx, staff, body, idempotencyKey }) =>
      answer(await switchPayouts(ctx, staff.staffId, { idempotencyKey, paused: (body as z.infer<typeof pauseBody>).paused })),
  },
  {
    method: "GET",
    path: "/v1/staff/switches/funding-paused",
    summary: "Whether new payments are stopped from being opened, and who last changed the switch and when.",
    access: "staff",
    permission: "payouts.read",
    handle: async ({ ctx }) => ({ status: 200, body: await fundingSwitch(ctx) }),
  },
  {
    method: "PUT",
    path: "/v1/staff/switches/funding-paused",
    summary: "Stop new payments from being opened at the provider, or allow them again. Payments already open carry on.",
    access: "staff",
    permission: "funding.pause",
    idempotent: true,
    body: pauseBody,
    staffStepUp: (body) => !(body as z.infer<typeof pauseBody>).paused,
    handle: async ({ ctx, staff, body, idempotencyKey }) =>
      answer(await switchFunding(ctx, staff.staffId, { idempotencyKey, paused: (body as z.infer<typeof pauseBody>).paused })),
  },
  {
    method: "POST",
    path: "/v1/staff/disputes/:id/decide",
    summary:
      "A case handler decides a dispute in review: release or refund, the agreed point or term that decides it, and why. The money moves once it can no longer be appealed.",
    access: "staff",
    permission: "dispute.decide",
    idempotent: true,
    body: decideBody,
    staffStepUp: true,
    handle: async (call) => {
      const body = call.body as z.infer<typeof decideBody>;
      return answer(
        await decideDispute(call.ctx, call.staff.staffId, {
          idempotencyKey: call.idempotencyKey,
          disputeId: id(call),
          outcome: body.outcome,
          deciding: body.point === undefined ? { term: body.term as NonNullable<typeof body.term> } : { point: body.point },
          reason: body.reason,
          note: body.note,
        }),
      );
    },
  },
  {
    method: "POST",
    path: "/v1/staff/disputes/:id/final",
    summary: "A case handler other than the one who decided first decides an appeal. Final: carried out at once.",
    access: "staff",
    permission: "dispute.decide",
    idempotent: true,
    body: decideBody,
    staffStepUp: true,
    handle: async (call) => {
      const body = call.body as z.infer<typeof decideBody>;
      return answer(
        await decideAppealFinally(call.ctx, call.staff.staffId, {
          idempotencyKey: call.idempotencyKey,
          disputeId: id(call),
          outcome: body.outcome,
          deciding: body.point === undefined ? { term: body.term as NonNullable<typeof body.term> } : { point: body.point },
          reason: body.reason,
          note: body.note,
        }),
      );
    },
  },
  {
    method: "POST",
    path: "/v1/staff/payouts/:id/requeue",
    summary: "Send a payout again after fixing what stopped it. Refused while the provider may still make an earlier attempt.",
    access: "staff",
    permission: "payout.requeue",
    idempotent: true,
    body: requeueBody,
    staffStepUp: true,
    handle: async (call) =>
      answer(
        await requeuePayout(call.ctx, call.staff.staffId, {
          idempotencyKey: call.idempotencyKey,
          payoutId: id(call),
          reason: (call.body as z.infer<typeof requeueBody>).reason,
        }),
      ),
  },
  {
    method: "POST",
    path: "/v1/staff/payouts/:id/lift-hold",
    summary: "Lift the hold on a payout once the provider no longer says the earlier attempt was made. Refused while it still says so.",
    access: "staff",
    permission: "transfer.lift_hold",
    idempotent: true,
    staffStepUp: true,
    handle: async (call) => answer(await liftPayoutHold(call.ctx, call.staff.staffId, { idempotencyKey: call.idempotencyKey, payoutId: id(call) })),
  },
  {
    method: "POST",
    path: "/v1/staff/refunds/:id/lift-hold",
    summary: "Lift the hold on a refund once the provider no longer says the earlier attempt was made. Refused while it still says so.",
    access: "staff",
    permission: "transfer.lift_hold",
    idempotent: true,
    staffStepUp: true,
    handle: async (call) => answer(await liftRefundHold(call.ctx, call.staff.staffId, { idempotencyKey: call.idempotencyKey, refundId: id(call) })),
  },
  {
    method: "POST",
    path: "/v1/staff/payouts/:id/resolve-hold",
    summary:
      "Resolve a hold the other way: the provider confirms the earlier attempt paid the seller, and the later one was never made. The payout is booked as paid once.",
    access: "staff",
    permission: "transfer.lift_hold",
    idempotent: true,
    staffStepUp: true,
    handle: async (call) => answer(await resolvePayoutHoldAsMade(call.ctx, call.staff.staffId, { idempotencyKey: call.idempotencyKey, payoutId: id(call) })),
  },
  {
    method: "POST",
    path: "/v1/staff/refunds/:id/resolve-hold",
    summary: "The same for a refund: the provider confirms the earlier attempt gave the money back, and the later one was never made.",
    access: "staff",
    permission: "transfer.lift_hold",
    idempotent: true,
    staffStepUp: true,
    handle: async (call) => answer(await resolveRefundHoldAsMade(call.ctx, call.staff.staffId, { idempotencyKey: call.idempotencyKey, refundId: id(call) })),
  },
  {
    method: "POST",
    path: "/v1/staff/refunds/:id/requeue",
    summary: "Send a refund again after fixing what stopped it. Refused while the provider may still make an earlier attempt.",
    access: "staff",
    permission: "refund.requeue",
    idempotent: true,
    body: requeueBody,
    staffStepUp: true,
    handle: async (call) =>
      answer(
        await requeueRefund(call.ctx, call.staff.staffId, {
          idempotencyKey: call.idempotencyKey,
          refundId: id(call),
          reason: (call.body as z.infer<typeof requeueBody>).reason,
        }),
      ),
  },
  {
    method: "POST",
    path: "/v1/staff/payouts/:id/not-made",
    summary: "Put forward that a payout whose outcome stayed unknown for a day was never made. A second person approves it.",
    access: "staff",
    permission: "transfer.rule_not_made",
    idempotent: true,
    body: notMadeBody,
    staffStepUp: true,
    handle: async (call) =>
      answer(
        await proposeNotMade(call.ctx, call.staff.staffId, {
          idempotencyKey: call.idempotencyKey,
          kind: "payout",
          id: id(call),
          evidence: (call.body as z.infer<typeof notMadeBody>).evidence,
        }),
      ),
  },
  {
    method: "POST",
    path: "/v1/staff/refunds/:id/not-made",
    summary: "Put forward that a refund whose outcome stayed unknown for a day was never made. A second person approves it.",
    access: "staff",
    permission: "transfer.rule_not_made",
    idempotent: true,
    body: notMadeBody,
    staffStepUp: true,
    handle: async (call) =>
      answer(
        await proposeNotMade(call.ctx, call.staff.staffId, {
          idempotencyKey: call.idempotencyKey,
          kind: "refund",
          id: id(call),
          evidence: (call.body as z.infer<typeof notMadeBody>).evidence,
        }),
      ),
  },
  {
    method: "GET",
    path: "/v1/staff/not-made",
    summary: "Rulings that a payout or refund was never made, waiting for a second person, oldest first.",
    access: "staff",
    permission: "transfer.rule_not_made",
    handle: async ({ ctx }) => ({ status: 200, body: await listNotMade(ctx) }),
  },
  {
    method: "POST",
    path: "/v1/staff/not-made/:id/approve",
    summary: "Approve a ruling someone else put forward: the provider is asked once more, then the money is owed again.",
    access: "staff",
    permission: "transfer.rule_not_made",
    idempotent: true,
    staffStepUp: true,
    handle: async (call) => answer(await approveNotMade(call.ctx, call.staff.staffId, { idempotencyKey: call.idempotencyKey, rulingId: id(call) })),
  },
  {
    method: "POST",
    path: "/v1/staff/not-made/:id/refuse",
    summary: "Turn down or withdraw a ruling that a payout or refund was never made. Nothing is booked.",
    access: "staff",
    permission: "transfer.rule_not_made",
    idempotent: true,
    staffStepUp: true,
    handle: async (call) => answer(await refuseNotMade(call.ctx, call.staff.staffId, { idempotencyKey: call.idempotencyKey, rulingId: id(call) })),
  },
];

/* ---- Turning a request into a call ---- */

function headersOf(request: FastifyRequest): RequestHeaders {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) if (typeof value === "string") headers[name] = value;
  return headers;
}

function parseBody(route: Route, raw: Uint8Array): unknown {
  if (route.body === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    throw new Refusal("INVALID_REQUEST", { issues: [{ path: "", message: "the body is not valid JSON" }] });
  }
  const parsed = route.body.safeParse(value);
  if (!parsed.success)
    throw new Refusal("INVALID_REQUEST", { issues: parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })) });
  return parsed.data;
}

/**
 * The query string, checked against the route's schema: a field given twice, or one the route does not take, is refused.
 * A route without a schema reads none of it.
 */
function parseQuery(route: Route, given: unknown): unknown {
  if (route.query === undefined) return {};
  const fields = given !== null && typeof given === "object" ? (given as Record<string, unknown>) : {};
  const parsed = route.query.strict().safeParse(fields);
  if (!parsed.success)
    throw new Refusal("INVALID_REQUEST", { issues: parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })) });
  return parsed.data;
}

const NOBODY: Actor = { userId: "" };

/**
 * The caller's address, for the limits on signing in. By default the socket's, or behind a proxy named in TRUST_PROXY
 * the one it forwards. The web app proves itself with the shared API_CLIENT_SECRET and names the person's address in
 * X-Client-Address; when it does not know the address it names none, and the API leaves the count to the web app,
 * which limits by address itself, instead of counting all its users as one. Without the secret, nothing is skipped.
 */
/** When each setting's mismatch was last reported: one timer each, so one app's mistake never hides the other's. */
const mismatchReportedAt = new Map<string, number>();

/** The secrets the API's own clients show (API_CLIENT_SECRET for the web app, STAFF_CLIENT_SECRET for the back office). */
export interface Clients {
  readonly web?: string | undefined;
  readonly office?: string | undefined;
}

/** Compared as digests: always 32 bytes, so nothing about the secret's length shows and no input can throw. */
function sameSecret(presented: string | undefined, secret: string | undefined): boolean {
  if (presented === undefined || secret === undefined) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(presented), digest(secret));
}

/**
 * A secret shown that does not match (or none set here) is a set-up mistake, never quietly one shared limit: the request
 * is refused, and the first such refusal in an hour is reported, so the mistake shows at the first sign-in.
 */
function misconfigured(setting: string, report: (error: unknown) => void): never {
  if (Date.now() - (mismatchReportedAt.get(setting) ?? Number.NEGATIVE_INFINITY) > 3_600_000) {
    mismatchReportedAt.set(setting, Date.now());
    report(new Error(`${setting}: a caller sent a client secret this API does not accept; set the same value in that app and the API`));
  }
  throw new Refusal("MISCONFIGURED");
}

function callerAddress(request: FastifyRequest, headers: RequestHeaders, clients: Clients, forStaff: boolean, report: (error: unknown) => void): string | null {
  // A proxy's entry may carry a port ("203.0.113.9:51234"): without the port, or else the socket's own address.
  const own = plainAddress(request.ip) ?? plainAddress(request.socket.remoteAddress ?? "") ?? "unknown";
  const web = headers["x-escrow-client"];
  if (web !== undefined) {
    if (sameSecret(web, clients.web)) return plainAddress(headers["x-client-address"] ?? "");
    misconfigured("API_CLIENT_SECRET", report);
  }
  // The back office names the staff member's address when it knows it; it keeps no limits of its own, so when it does
  // not, its own address is counted (review of #74). Only on staff routes: its secret names nobody's address elsewhere,
  // and anywhere else the header is ignored (review of #76).
  const office = headers["x-escrow-office"];
  if (forStaff && office !== undefined) {
    if (sameSecret(office, clients.office)) return plainAddress(headers["x-client-address"] ?? "") ?? own;
    misconfigured("STAFF_CLIENT_SECRET", report);
  }
  return own;
}

/**
 * Staff sign-in and every staff route answer only the back office (review of #74; docs/04: the back office is reached
 * only through the private network). It proves itself with STAFF_CLIENT_SECRET, so a staff token or an invitation
 * taken elsewhere is worth nothing from the internet. Required in live mode; in test mode, once the secret is set.
 */
function isForStaff(route: Route): boolean {
  return route.access === "staff" || route.path.startsWith("/v1/staff-auth/");
}

function backOfficeOnly(route: Route, mode: string, clients: Clients, headers: RequestHeaders, report: (error: unknown) => void): void {
  if (!isForStaff(route) || (clients.office === undefined && mode !== "live") || sameSecret(headers["x-escrow-office"], clients.office)) return;
  // A secret shown that does not match is the back office set up wrongly; none at all is someone else.
  if (headers["x-escrow-office"] !== undefined) misconfigured("STAFF_CLIENT_SECRET", report);
  throw new Refusal("BACK_OFFICE_ONLY");
}

/**
 * Limits by who is asking (docs/04, section 5), checked once they are known and before anything is read or written.
 * Narrowest first, so a request one person is refused for never spends their organisation's allowance (review of
 * #197): every request of a person counts for them, and a route's own limit too, unless it is a request sent again
 * whose answer is kept; then every request for an organisation counts for it, its members' apart from its keys', and
 * only after membership is checked, so only its own people can use it. A key's own limit is counted where it is
 * checked (keyActor).
 */
async function withinRates(route: Route, ctx: ServerContext, request: FastifyRequest, actor: Actor, idempotencyKey: string): Promise<void> {
  const person = route.access === "user" && actor.apiKey === undefined;
  if (person) {
    await checkLimit(ctx, request, LIMITS.person, actor.userId);
    if (route.rate !== undefined && !(await kept(ctx, route, actor, idempotencyKey))) await checkLimit(ctx, request, route.rate, actor.userId);
  }
  const organisation = actor.apiKey?.organisationId ?? actor.organisation?.id;
  if (organisation !== undefined) await checkLimit(ctx, request, LIMITS.organisation, `${actor.apiKey === undefined ? "members" : "keys"}:${organisation}`);
}

/** Whether the answer to this idempotent request is already kept: it is a request sent again, and does nothing new. */
async function kept(ctx: ServerContext, route: Route, actor: Actor, idempotencyKey: string): Promise<boolean> {
  if (route.replayScope === undefined || !validIdempotencyKey(idempotencyKey)) return false;
  const found = await ctx.pool.query("SELECT 1 FROM app.idempotency_keys WHERE scope = $1 AND key = $2 AND response <> 'null'::jsonb", [
    route.replayScope(actor),
    idempotencyKey,
  ]);
  return found.rows.length > 0;
}

/** Where link codes that are no link are counted when the web app could not name the person's address. */
const WEB_WITHOUT_ADDRESS = "web-without-address";

/** Counts a try at a code, a PIN or a device from the caller's address, and refuses once there were too many. */
async function tryFrom(call: Call): Promise<void> {
  if (call.address !== null) await call.limit(LIMITS.tries, call.address);
}

/** The Mini App's routes are open to anyone and check a signature each time: limited by address (review of #154). */
async function miniAppFrom(call: Call): Promise<void> {
  if (call.address !== null) await call.limit(LIMITS.miniApp, call.address);
}

/** Counts a challenge or a page asked for, apart from tries, with twice their allowance. */
async function optionsFrom(call: Call): Promise<void> {
  if (call.address !== null) await call.limit(LIMITS.options, call.address);
}

/** The session of a person signed in for real. The test-mode header has none, so session routes refuse it. */
function sessionOf(call: Call): SessionInfo {
  if (call.actor.session === undefined) throw new Refusal("NO_SESSION");
  return { accountId: call.actor.userId, ...call.actor.session };
}
const NO_STAFF: Staff = { staffId: "", role: "support" };

/**
 * A request that came with an organisation's API key (ADR 0007, sections 1 and 2): only on a route that takes one,
 * with the scope it needs, for the key's own organisation, and while its maker still may. It acts as its maker for
 * the organisation; an organisation in the header must be the key's own. Limited per key.
 */
async function keyActor(
  route: Route,
  ctx: ServerContext,
  request: FastifyRequest,
  headers: RequestHeaders,
  presented: string,
  address: string | null,
): Promise<Actor> {
  if (route.access !== "user" || route.apiKey === undefined) throw new Refusal("NOT_FOR_API_KEYS");
  const key = await keyCaller(ctx, presented);
  // Keys that are not keys are counted per address, and past the limit refused with 429 rather than 401, which slows
  // guessing. A real key is never refused for what others sent from its address (review of #161).
  if (key === null) {
    if (address !== null) await checkLimit(ctx, request, LIMITS.unknownKeys, address);
    throw new Refusal("UNAUTHENTICATED");
  }
  await checkLimit(ctx, request, LIMITS.apiKey, key.keyId);
  if (!key.scopes.includes(route.apiKey)) throw new Refusal("FORBIDDEN");
  const named = headers["x-escrow-organisation"];
  if (named !== undefined && named !== key.organisationId) throw new Refusal("FORBIDDEN");
  // An organisation's own route: only the key's organisation, and to any other it is not there.
  const params = request.params as Readonly<Record<string, string>>;
  if (route.path.startsWith("/v1/orgs/:id") && params["id"] !== key.organisationId) throw new Refusal("NOT_FOUND");
  const maker = { userId: key.madeBy, apiKey: { id: key.keyId, organisationId: key.organisationId } };
  if (route.actsFor === undefined) return maker;
  // Checked here, and again inside the transaction, as for a person (deals/agreement-flow.ts, transactAs).
  const membership = (await organisationsOf(ctx, maker)).find((each) => each.id === key.organisationId);
  if (membership === undefined || !orgMay(membership.role, route.actsFor)) throw new Refusal("FORBIDDEN");
  return { ...maker, organisation: { id: key.organisationId, permission: route.actsFor } };
}

async function callFor(
  route: Route,
  ctx: ServerContext,
  auth: Authenticator,
  request: FastifyRequest,
  clients: Clients,
  report: (error: unknown) => void,
): Promise<Call> {
  const headers = headersOf(request);
  backOfficeOnly(route, ctx.mode, clients, headers, report);
  let actor = NOBODY;
  let staff = NO_STAFF;
  const address = callerAddress(request, headers, clients, isForStaff(route), report);
  const presented = /^Bearer (esk_\S+)$/.exec(headers["authorization"] ?? "")?.[1];
  if (presented !== undefined) actor = await keyActor(route, ctx, request, headers, presented, address);
  else if (route.access === "user") {
    const found = await auth.user(headers, route.live === true ? { quiet: true } : {});
    if (found === null) throw new Refusal("UNAUTHENTICATED");
    actor = found;
  }
  const organisation = headers["x-escrow-organisation"];
  if (organisation !== undefined && actor.apiKey === undefined) {
    if (route.access !== "user" || route.actsFor === undefined) throw new Refusal("NOT_FOR_ORGANISATIONS");
    // Checked here, and again inside the transaction (deals/agreement-flow.ts, transactAs).
    const membership = (await organisationsOf(ctx, actor)).find((each) => each.id === organisation);
    if (membership === undefined || !orgMay(membership.role, route.actsFor)) throw new Refusal("FORBIDDEN");
    actor = { ...actor, organisation: { id: membership.id, permission: route.actsFor } };
  }
  if (route.access === "staff") {
    const found = await auth.staff(headers);
    if (found === null) throw new Refusal("UNAUTHENTICATED");
    if (route.permission === undefined || !allowed(found, route.permission)) throw new Refusal("FORBIDDEN");
    staff = found;
  }
  const idempotencyKey = headers["idempotency-key"] ?? "";
  await withinRates(route, ctx, request, actor, idempotencyKey);
  if (route.idempotent === true && idempotencyKey === "") throw new Refusal("IDEMPOTENCY_KEY_INVALID");

  const raw = request.body instanceof Uint8Array ? request.body : new Uint8Array();
  const body = parseBody(route, raw);
  const query = parseQuery(route, request.query);
  // Step-up fails closed: only the test-mode header, which exists only in test mode, is not asked (docs/04).
  const stepUpNeeded = route.stepUp === true || (typeof route.stepUp === "function" && route.stepUp(body));
  if (
    stepUpNeeded &&
    !(actor.test === true && ctx.mode === "test") &&
    // A key was made with step-up and is a secret of its own: it is not asked again (ADR 0007, section 1).
    actor.apiKey === undefined &&
    (actor.session === undefined || !steppedUp(ctx, { accountId: actor.userId, ...actor.session }))
  )
    throw new Refusal("STEP_UP_NEEDED");
  const staffStepUpNeeded = route.staffStepUp === true || (typeof route.staffStepUp === "function" && route.staffStepUp(body));
  if (
    staffStepUpNeeded &&
    !(staff.session === undefined && ctx.mode === "test") &&
    (staff.session === undefined || !staffSteppedUp(ctx, staff.session.steppedUpAt ?? null))
  )
    throw new Refusal("STAFF_STEP_UP_NEEDED");
  return {
    ctx,
    params: request.params as Readonly<Record<string, string>>,
    headers,
    body,
    query,
    raw,
    idempotencyKey,
    actor,
    staff,
    address,
    limit: (limit, partition) => checkLimit(ctx, request, limit, partition),
  };
}

/** Where each request stands against the limits it met: the tightest is told in its answer's headers. */
const verdicts = new WeakMap<FastifyRequest, Verdict>();

/** Counts a request against a limit, keeps where it stands for the answer, and refuses it when over. */
async function checkLimit(ctx: ServerContext, request: FastifyRequest, limit: Limit, partition: string): Promise<void> {
  const verdict = await ctx.limiter(limit, partition, ctx.now());
  const before = verdicts.get(request);
  if (before === undefined || (before.allowed && (!verdict.allowed || verdict.available < before.available))) verdicts.set(request, verdict);
  if (!verdict.allowed) throw new Refusal("TOO_MANY_REQUESTS");
}

/* ---- The API description ---- */

/**
 * A refusal, as RFC 9457 problem details. Besides the four fields every problem has, a refusal may carry details
 * (problem.ts, DETAILS); the ones a client words for its reader are described here (docs/05, section 6).
 */
const PROBLEM_SCHEMA = {
  type: "object",
  required: ["type", "title", "status", "code"],
  properties: {
    type: { type: "string" },
    title: { type: "string", description: "In English, for people reading logs: a client shows its own words for `code`." },
    status: { type: "integer" },
    code: { type: "string", description: "What went wrong, as a stable code: what a client words for its reader." },
    checks: {
      type: "array",
      description:
        "INVALID_TERMS: each mistake in the terms as a code, with the limits its words need, in the order of `problems`. A client words these in its reader's language.",
      items: {
        type: "object",
        required: ["code"],
        properties: { code: { type: "string", enum: [...TERMS_CHECK_CODES] }, min: { type: "integer" }, max: { type: "integer" } },
        additionalProperties: false,
      },
    },
    problems: {
      type: "array",
      items: { type: "string" },
      description: "INVALID_TERMS: the same mistakes as `checks`, in English, for a client that does not know a code yet.",
    },
    issues: {
      type: "array",
      description: "A request the API could not read: where (`path`, dotted) and why, in English.",
      items: { type: "object", required: ["path", "message"], properties: { path: { type: "string" }, message: { type: "string" } } },
    },
  },
  additionalProperties: true,
};

/** An OpenAPI 3.1 description of every route, made from the same table the server is made from. */
function securityOf(route: Route): Json {
  if (route.access === "user") return route.apiKey === undefined ? [{ session: [] }] : [{ session: [] }, { apiKey: [route.apiKey] }];
  if (route.access === "staff") return [{ staffSession: [] }];
  return [];
}

export function openApi(): Json {
  const paths: Record<string, Record<string, Json>> = {};
  for (const route of routes) {
    const path = route.path.replace(/:([A-Za-z]+)/g, "{$1}");
    const parameters: Json[] = [...route.path.matchAll(/:([A-Za-z]+)/g)].map((match) => ({
      name: match[1] as string,
      in: "path",
      required: true,
      schema: { type: "string" },
    }));
    // A read that records a view always needs its reason, one of the list; the schema leaves it optional only so that a
    // missing one is refused with its own code.
    for (const [name, field] of Object.entries(route.query?.shape ?? {}))
      parameters.push(
        route.records !== undefined && name === "reason"
          ? { name, in: "query", required: true, schema: { type: "string", enum: [...VIEW_REASONS] } }
          : { name, in: "query", required: !field.safeParse(undefined).success, schema: { type: "string" } },
      );
    if (route.idempotent === true)
      parameters.push({ name: "Idempotency-Key", in: "header", required: true, schema: { type: "string", minLength: 1, maxLength: 200 } });
    const operation: Record<string, Json> = {
      summary: route.summary,
      parameters,
      "x-access": route.access,
      responses: {
        "2XX": successOf(route),
        default: {
          description: "A problem, as RFC 9457 problem details",
          content: { "application/problem+json": { schema: { $ref: "#/components/schemas/Problem" } } },
        },
      },
    };
    if (route.permission !== undefined) operation["x-staff-permission"] = route.permission;
    // How it is called: a person's session (or, where it says so, an organisation's API key with its scope; ADR 0007,
    // section 2), a staff member's session, or neither.
    if (route.apiKey !== undefined) operation["x-api-key-scope"] = route.apiKey;
    operation["security"] = securityOf(route);
    if (route.stepUp !== undefined) operation["x-step-up"] = route.stepUp === true ? "always" : "when it moves money";
    if (route.body !== undefined) {
      const { $schema: _dialect, ...schema } = z.toJSONSchema(route.body) as Record<string, Json>;
      operation["requestBody"] = { required: true, content: { "application/json": { schema } } };
    }
    paths[path] = { ...paths[path], [route.method.toLowerCase()]: operation };
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "Escrow API",
      version: "0.1.0",
      description: "Amounts are whole santim sent as strings. Errors are RFC 9457 problem details with a stable `code`.",
    },
    paths,
    components: {
      schemas: { Problem: PROBLEM_SCHEMA, Json: JSON_VALUE },
      securitySchemes: {
        session: { type: "http", scheme: "bearer", description: "A person's session, from signing in (ADR 0005)." },
        staffSession: { type: "http", scheme: "bearer", description: "A staff member's session, through the back office only." },
        apiKey: {
          type: "http",
          scheme: "bearer",
          description:
            "An organisation's API key (`esk_test_…`), on the routes marked with a scope (`x-api-key-scope`). It acts for its organisation as the member who made it may, within its scopes.",
        },
      },
    },
  };
}

/** Any JSON value, as one shared schema: the terms of a deal or a link are a document of their own. */
const JSON_VALUE: Json = {
  description: "Any JSON value.",
  anyOf: [
    { type: "string" },
    { type: "number" },
    { type: "boolean" },
    { type: "null" },
    { type: "array", items: { $ref: "#/components/schemas/Json" } },
    { type: "object", additionalProperties: { $ref: "#/components/schemas/Json" } },
  ],
};

/** True for the piece Zod writes for a JSON value: one of six kinds of value, lists and objects of it again. */
function isJsonPiece(piece: Readonly<Record<string, Json>>): boolean {
  const anyOf = piece["anyOf"];
  return Array.isArray(anyOf) && anyOf.length === 6;
}

/**
 * An answer's schema for the document. A JSON value refers to the shared `Json` schema, never to a `$defs` of its own,
 * which would not resolve inside the document (review of #162). Objects do not say `additionalProperties: false`: a
 * field may be added to an answer, and clients ignore the fields they do not know (ADR 0007).
 */
export function forDocument(schema: z.ZodType): Json {
  const { $schema: _dialect, $defs, ...body } = z.toJSONSchema(schema, { io: "output" }) as Record<string, Json>;
  for (const piece of Object.values(($defs ?? {}) as Record<string, Readonly<Record<string, Json>>>))
    if (!isJsonPiece(piece)) throw new Error("an answer repeats a schema other than a JSON value: give it a component of its own");
  return opened(body);
}

/** A schema with every `$defs` reference pointed at the shared `Json`, and no object closed to more fields. */
function opened(piece: Json): Json {
  if (Array.isArray(piece)) return piece.map(opened);
  if (typeof piece !== "object" || piece === null) return piece;
  const out: Record<string, Json> = {};
  for (const [name, inner] of Object.entries(piece)) {
    if (name === "additionalProperties" && inner === false) continue;
    out[name] = name === "$ref" && typeof inner === "string" && inner.startsWith("#/$defs/") ? "#/components/schemas/Json" : opened(inner);
  }
  return out;
}

/** A route's success: its body's schema where the document describes it (answers.ts; every route that takes a key). */
function successOf(route: Route): Json {
  if (route.live === true) return { description: "Server-sent events", content: { "text/event-stream": { schema: { type: "string" } } } };
  const schema = (ANSWERS as Readonly<Record<string, z.ZodType>>)[`${route.method} ${route.path}`];
  if (schema === undefined) return { description: "Success" };
  return { description: "Success", content: { "application/json": { schema: forDocument(schema) } } };
}

/* ---- The server ---- */

/** Requests that came through a proxy TRUST_PROXY does not name (S6). */
export const FORWARDED_IGNORED = "escrow_forwarded_for_ignored_total";

export interface ServerOptions {
  readonly ctx: ServerContext;
  readonly auth: Authenticator;
  /** Extra endpoints that exist only in test mode, such as making the simulated customer pay. Not part of the API description. */
  readonly testRoutes?: readonly Route[];
  /** Called with anything unexpected that was turned into a 500. Never called for an ordinary refusal. */
  readonly onError?: (error: unknown) => void;
  /** Proxies whose X-Forwarded-For is believed for the caller's address (TRUST_PROXY): a reverse proxy, a load balancer. */
  readonly trustProxy?: readonly string[];
  /** The secret the web app shows to name the person's address (API_CLIENT_SECRET). Unset: nobody can. */
  readonly webClientSecret?: string;
  /** The secret the back office shows (STAFF_CLIENT_SECRET). Set: staff routes answer nothing else. Live mode needs it. */
  readonly officeClientSecret?: string;
  /** Where each request's answer and time are counted (docs/02, section 11). */
  readonly metrics?: Metrics;
  /** Where deals' changes are heard (ADR 0010). Unset: the live route answers LIVE_UNAVAILABLE, and pages check by themselves. */
  readonly live?: LiveFeed;
  /** How many live streams one process and one person may hold, how long each lasts, and how often it says it is still there. */
  readonly liveLimits?: Partial<LiveLimits>;
  /**
   * The local sandbox (INSECURE_LOCAL_SANDBOX): every request must name this computer as its host. A proxy or tunnel in
   * front names its own, public, host, and a web page that rebinds its name to this computer names its own name, so
   * neither reaches the routes and headers that trust whoever calls (review of #195).
   */
  readonly localOnly?: boolean;
  /** How long a request may take to arrive, and how long a connection may say nothing. */
  readonly timeouts?: Partial<HttpTimeouts>;
}

export interface HttpTimeouts {
  /** The whole request, headers and body, must arrive within this: a client sending a byte at a time is cut off. */
  readonly requestMs: number;
  /** A connection that sends and receives nothing for this long is closed. Longer than the live stream's heartbeat. */
  readonly idleMs: number;
}

/**
 * Without these a client that opens connections and sends slowly holds them for ever (security audit, Dec 2026, S6).
 * Node checks the request timeout every 30 s, so a slow request is cut between 30 and 60 s.
 */
export const HTTP_TIMEOUTS: HttpTimeouts = { requestMs: 30_000, idleMs: 60_000 };

/** A Host header naming this computer: localhost, 127.x.x.x or [::1], with or without a port. */
export function isLocalHost(host: string | undefined): boolean {
  const name = /^(\[[^\]]*\]|[^:]*)(:\d{1,5})?$/.exec(host ?? "")?.[1]?.toLowerCase();
  return name === "localhost" || name === "[::1]" || (name !== undefined && /^127(\.\d{1,3}){3}$/.test(name));
}

export interface LiveLimits {
  readonly perProcess: number;
  readonly perPerson: number;
  readonly lifetimeMs: number;
  readonly heartbeatMs: number;
  /** Changes within this time are told once. */
  readonly settleMs: number;
}

/**
 * About 10,000 connections per app server (docs/02, section 9). A stream ends after 10 minutes and the browser opens it
 * again, so a session that ended or a membership that was taken away stops it within that time. A comment every 25 s
 * keeps proxies from closing a quiet one.
 */
export const LIVE_LIMITS: LiveLimits = { perProcess: 10_000, perPerson: 10, lifetimeMs: 10 * 60_000, heartbeatMs: 25_000, settleMs: 250 };
/** How long the browser waits before opening a lost stream again. */
const LIVE_RETRY_MS = 5_000;

const BODY_LIMIT = 64 * 1024;

type PlainReply = { code(status: number): { type(contentType: string): { send(body: unknown): unknown } } };

export function buildServer(options: ServerOptions): FastifyInstance {
  const { ctx, auth } = options;
  if (!auth.modes.includes(ctx.mode)) throw new Error(`this authenticator must not be used in ${ctx.mode} mode`);
  if (options.testRoutes !== undefined && ctx.mode !== "test") throw new Error("test routes must not be used in live mode");
  // A route that takes an API key acts for the key's organisation: on its deals, or under its own address. Never as the
  // key's maker on their own (review of #141).
  for (const route of routes)
    if (route.apiKey !== undefined && route.actsFor === undefined && !route.path.startsWith("/v1/orgs/:id/"))
      throw new Error(`${route.method} ${route.path} takes an API key but acts for no organisation`);
  // A read that records a view asks why first (docs/04, section 9).
  for (const route of [...routes, ...(options.testRoutes ?? [])])
    if (route.records !== undefined && route.query !== viewQuery) throw new Error(`${route.method} ${route.path} records a view but does not ask why`);

  const refuse = (reply: unknown, error: Failure): unknown => {
    const { status, body } = problem(error);
    return (reply as PlainReply).code(status).type("application/problem+json").send(body);
  };

  const timeouts = { ...HTTP_TIMEOUTS, ...options.timeouts };
  const app = Fastify({
    trustProxy: options.trustProxy === undefined || options.trustProxy.length === 0 ? false : [...options.trustProxy],
    bodyLimit: BODY_LIMIT,
    requestTimeout: timeouts.requestMs,
    connectionTimeout: timeouts.idleMs,
    logger: false,
    // A request the framework rejects before any route runs, such as a malformed address, gets the same kind of answer as any other.
    frameworkErrors: (_error, _request, reply) => refuse(reply, { code: "INVALID_REQUEST" }),
  });

  if (options.localOnly === true)
    app.addHook("onRequest", async (request, reply) => {
      if (!isLocalHost(request.headers.host)) return refuse(reply, { code: "NOT_LOCAL" });
      return undefined;
    });

  // Bodies are kept as the exact bytes that arrived. Routes parse them; the webhook checks its signature on them.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) => done(null, body));

  app.addHook("onSend", async (request, reply) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Cache-Control", "no-store");
    reply.header("Referrer-Policy", "no-referrer");
    reply.header("X-Request-Id", request.id);
    const verdict = verdicts.get(request);
    if (verdict !== undefined) for (const [name, value] of Object.entries(rateLimitHeaders(verdict))) reply.header(name, value);
  });

  // Each request counted by its route's pattern, never the address it was called on: no id reaches the measurements, and
  // an address that matches no route counts as one series, whatever it was.
  const { metrics } = options;
  const liveRoutes = new Set(routes.filter((route) => route.live === true).map((route) => route.path));
  if (metrics !== undefined)
    app.addHook("onResponse", async (request, reply) => {
      // A live stream lasts minutes by design: it is counted by its own gauge, never as a slow read (review of #191).
      if (request.routeOptions.url !== undefined && liveRoutes.has(request.routeOptions.url)) return;
      const labels = { method: request.method, route: request.routeOptions.url ?? "unmatched" };
      metrics.count("escrow_http_requests_total", "Requests answered, by method, route and status.", { ...labels, status: String(reply.statusCode) });
      metrics.observe("escrow_http_request_duration_seconds", "Time to answer a request, by method and route.", labels, reply.elapsedTime / 1000);
    });

  // A proxy in front that TRUST_PROXY does not name: every request then seems to come from the proxy, so everyone
  // shares its address's limits. Counted when a request from a private address carries X-Forwarded-For and the header
  // was not believed (security audit, Dec 2026, S6), also when TRUST_PROXY names another proxy but not this one (review
  // of #201). From a public address the header is only someone's claim, and ignored as it should be.
  if (metrics !== undefined)
    app.addHook("onRequest", async (request) => {
      if ((request.headers["x-forwarded-for"] ?? "").toString().trim() === "") return;
      const from = plainAddress(request.socket.remoteAddress ?? "");
      if (from !== null && !isPublicAddress(from) && plainAddress(request.ip) === from)
        metrics.count(FORWARDED_IGNORED, "Requests from a private address carrying X-Forwarded-For while TRUST_PROXY is empty: a proxy not named.");
    });

  app.setNotFoundHandler((_request, reply) => refuse(reply, { code: "NOT_FOUND" }));
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof Refusal) return refuse(reply, error.error);
    // Only the framework's own errors say something about the request. An error from anywhere else is ours, whatever it claims.
    const { code, statusCode } = error as { code?: unknown; statusCode?: unknown };
    if (typeof code === "string" && code.startsWith("FST_ERR_") && typeof statusCode === "number" && statusCode < 500) {
      if (statusCode === 413) return refuse(reply, { code: "PAYLOAD_TOO_LARGE" });
      if (statusCode === 415) return refuse(reply, { code: "UNSUPPORTED_MEDIA_TYPE" });
      return refuse(reply, { code: "INVALID_REQUEST" });
    }
    // Anything else is a bug or an outage. The caller learns nothing about it; the operator does.
    options.onError?.(error);
    return refuse(reply, { code: "INTERNAL" });
  });

  const description = openApi();
  app.get("/openapi.json", (_request, reply) => reply.send(description));

  for (const route of [...routes, ...(options.testRoutes ?? [])]) {
    const answer = async (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> => {
      const call = await callFor(route, ctx, auth, request, { web: options.webClientSecret, office: options.officeClientSecret }, (error) =>
        options.onError?.(error),
      );
      // The deal it is about, to follow it through the worker: only an id the service made, never what a caller typed.
      const dealId = call.params["id"];
      if (route.path.startsWith("/v1/deals/:id") && dealId !== undefined && UUID.test(dealId)) annotate({ "escrow.deal_id": dealId });
      // Why it is opened is said before anything is looked up, and every answer it gets is recorded with it.
      const viewed = route.records === undefined ? null : { what: route.records, reason: viewReasonOf(call.query) };
      const response = await route.handle(call);
      if (viewed !== null && response.status === 200) await recordView(ctx, call.staff.staffId, viewed.what, String(call.params["id"]), viewed.reason);
      if (response.replayed === true) reply.header("Idempotent-Replayed", "true");
      // Only a live route answers with `live`.
      if (response.live !== undefined) return stream(request, reply, response.live);
      annotate({ "http.response.status_code": response.status });
      return reply.code(response.status).send(response.body);
    };
    app.route({
      method: route.method,
      url: route.path,
      // A HEAD of a stream would hold a stream's place for its whole life, with nothing to show for it.
      ...(route.live === true ? { exposeHeadRoute: false } : {}),
      handler: (request, reply) =>
        // Each request in a span of its own (ADR 0012), named by its route's pattern; a refusal is an answer, not a
        // failure. Not the live streams, which last minutes, nor the health checks, which are asked every few seconds.
        route.live === true || route.path === "/healthz" || route.path === "/readyz"
          ? answer(request, reply)
          : traced(`${route.method} ${route.path}`, { "http.request.method": route.method, "http.route": route.path }, () => answer(request, reply)),
    });
  }

  // Live streams (ADR 0010): counted per process and per person, each ended when the server stops; none opened after.
  const limits: LiveLimits = { ...LIVE_LIMITS, ...options.liveLimits };
  const streams = new Set<() => void>();
  const perPerson = new Map<string, number>();
  let closing = false;
  const counted = (): void => metrics?.set("escrow_live_streams", "Live deal status streams open in this process.", {}, streams.size);
  counted();
  app.addHook("preClose", async () => {
    closing = true;
    for (const end of [...streams]) end();
  });
  function stream(request: FastifyRequest, reply: FastifyReply, live: NonNullable<RouteResponse["live"]>): FastifyReply {
    const feed = options.live;
    // A feed that has not proved it hears would tell the page "ready" and then nothing: the page checks by itself instead.
    if (feed === undefined || !feed.listening || closing) throw new Refusal("LIVE_UNAVAILABLE");
    if (streams.size >= limits.perProcess) throw new Refusal("LIVE_BUSY");
    const held = perPerson.get(live.person) ?? 0;
    if (held >= limits.perPerson) throw new Refusal("TOO_MANY_LIVE");
    perPerson.set(live.person, held + 1);

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "x-request-id": request.id,
      // A proxy in front must pass each event on at once, never hold it back to fill a buffer.
      "x-accel-buffering": "no",
    });
    raw.write(`retry: ${LIVE_RETRY_MS}\n\nevent: ready\ndata: {}\n\n`);
    let settling: ReturnType<typeof setTimeout> | null = null;
    const changed = (): void => {
      if (settling !== null) return;
      settling = setTimeout(() => {
        settling = null;
        raw.write("event: changed\ndata: {}\n\n");
      }, limits.settleMs);
    };
    const stop = feed.watch(live.dealId, changed);
    // A feed that stopped hearing ends the stream: the browser comes back, is refused, and checks by itself meanwhile.
    const beat = setInterval(() => (feed.listening ? raw.write(": still here\n\n") : end()), limits.heartbeatMs);
    // Spread, so streams opened together (after a deploy) do not all end, and come back, together.
    const ends = setTimeout(() => end(), limits.lifetimeMs * (0.8 + Math.random() * 0.4));
    let ended = false;
    const end = (): void => {
      if (ended) return;
      ended = true;
      stop();
      clearInterval(beat);
      clearTimeout(ends);
      if (settling !== null) clearTimeout(settling);
      streams.delete(end);
      // Counted when it opened, so it is there.
      const left = (perPerson.get(live.person) as number) - 1;
      if (left <= 0) perPerson.delete(live.person);
      else perPerson.set(live.person, left);
      counted();
      raw.end();
    };
    streams.add(end);
    counted();
    raw.on("close", end);
    raw.on("error", end);
    // Gone before it was watched: nothing would ever end it.
    if (raw.destroyed || request.raw.socket.destroyed) end();
    return reply;
  }
  return app;
}
