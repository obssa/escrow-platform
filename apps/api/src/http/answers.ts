import { dealMachine, KEY_POINTS, type Result } from "@escrow/domain";
import { z } from "zod";
import type { acceptTerms, confirmKeyPoint, DealView, getDeal, proposeDeal, requestTermsChange } from "../deals/agreement-flow.js";
import type { cancelDeal } from "../deals/cancel-flow.js";
import type { enterHandoverCode, Handover } from "../deals/handover-flow.js";
import type { markDelivered } from "../deals/release-flow.js";
import type { listOrgDeals, OrgDealPage, OrgSummary, orgSummary as summaryOf } from "../organisations/org-deal-list.js";
import type { changeLinkTerms, createLink, disableLink, getLink, LinkPage, LinkView, listLinks } from "../organisations/payment-links.js";
import {
  EXPORT_KINDS,
  type Export,
  type ExportRecord,
  type exportStatement,
  type listExports,
  STATEMENT_ACCOUNTS,
  type Statement,
  type statementOf,
} from "../organisations/statements.js";
import type { DeliveryPage, DeliveryView, getDelivery, listDeliveries, resendDelivery } from "../organisations/webhook-delivery.js";
import {
  type addEndpoint,
  type disableEndpoint,
  type EndpointPage,
  type EndpointView,
  type getEndpoint,
  type listEndpoints,
  WEBHOOK_EVENTS,
} from "../organisations/webhooks.js";
import type { Json } from "../platform/idempotency.js";

/**
 * What each route that takes an organisation's API key answers on success: the body, as a schema. The OpenAPI document
 * shows it, and tests check real answers against it. Keys are the routes' "METHOD path", as in `routes` (server.ts).
 *
 * Each schema is checked against the type the deal code builds when the code compiles: the two must fit each other
 * both ways, so a field added, dropped or changed on one side and not the other is a compile error here.
 */

/* ---- Pieces shared by several answers ---- */

/**
 * Any JSON value. Typed as the code's own `Json`, whose lists are read-only: z.json() accepts exactly the same values,
 * its type only has lists that may be changed. That the one fits the other is checked below.
 */
const json = z.json() as z.ZodType<Json>;

/** An amount: whole santim as a string of digits. */
const santim = z.string().regex(/^\d+$/, "whole santim as a string of digits");

const moneyView = z.object({ amount: santim, currency: z.string() });

/** A time, in milliseconds since 1970. */
const instant = z.number().int();

/** Where the next page starts, or null on the last page. */
const next = z.string().nullable();

const mode = z.enum(["test", "live"]);
const side = z.enum(["buyer", "seller"]);
const keyPoints = z.array(z.enum(KEY_POINTS)).readonly();

/* ---- Deals ---- */

const quoteView = z.object({ price: moneyView, fee: moneyView, vat: moneyView, buyerPays: moneyView, sellerReceives: moneyView });

const sideView = z.object({ confirmed: keyPoints, accepted: z.boolean() });

/** What a dispute or a decision is about: one key point, by its place, or one term. */
const about = z.union([z.object({ point: z.number().int() }), z.object({ term: z.string() })]);

const dealView = z.object({
  id: z.string(),
  mode,
  state: z.enum(dealMachine.states),
  yourSide: side,
  buyerId: z.string(),
  sellerId: z.string(),
  ruleSetVersion: z.number().int(),
  terms: z.object({ version: z.number().int(), fingerprint: z.string(), document: json, quote: quoteView }),
  agreement: z.object({ buyer: sideView, seller: sideView, yourMissingPoints: keyPoints, agreed: z.boolean() }),
  acceptanceDeadline: instant,
  fundingDeadline: instant.nullable(),
  inspectionEndsAt: instant.nullable(),
  holding: z.object({ id: z.string(), state: z.string(), amount: moneyView }).nullable(),
  cancelRequest: z.object({ id: z.string(), askedBy: side, askedAt: instant }).nullable(),
  moneyBack: z.object({ amount: moneyView, returned: z.boolean() }).nullable(),
  payout: z
    .object({
      state: z.string(),
      amount: moneyView,
      notBefore: instant,
      newDeviceUntil: instant.nullable(),
      withStaff: z.boolean(),
      paused: z.boolean(),
    })
    .nullable(),
  dispute: z
    .object({
      id: z.string(),
      state: z.string(),
      openedBy: side,
      reason: z.string(),
      termsVersion: z.number().int(),
      about,
      statement: z.string(),
      negotiationEndsAt: instant,
      offer: z.object({ id: z.string(), kind: z.string(), madeBy: side, madeAt: instant }).nullable(),
      decision: z.object({ outcome: z.string(), about, reason: z.string(), note: z.string(), appealUntil: instant }).nullable(),
      appeal: z
        .object({
          by: side,
          at: instant,
          statement: z.string(),
          final: z.object({ outcome: z.string(), about, reason: z.string(), note: z.string() }).nullable(),
        })
        .nullable(),
    })
    .nullable(),
});

const handover = z.discriminatedUnion("accepted", [
  z.object({ accepted: z.literal(true), deal: dealView }),
  z.object({ accepted: z.literal(false), triesLeft: z.number().int() }),
]);

/* ---- Webhooks ---- */

const endpointView = z.object({
  id: z.string(),
  url: z.string(),
  events: z.array(z.enum(WEBHOOK_EVENTS)).readonly(),
  madeBy: z.string(),
  madeAt: instant,
  secretRotatedAt: instant.nullable(),
  disabledAt: instant.nullable(),
  disabledReason: z.enum(["by_member", "gone", "by_staff"]).nullable(),
});

/** A new endpoint, with its signing secret: null when the request is a repeat, since the secret is shown once. */
const newEndpoint = z.object({ secret: z.string().nullable(), endpoint: endpointView });

const endpointPage = z.object({ endpoints: z.array(endpointView).readonly(), next });

const deliveryView = z.object({
  id: z.string(),
  endpointId: z.string(),
  type: z.string(),
  dealId: z.string(),
  body: z.string(),
  madeAt: instant,
  state: z.enum(["pending", "delivered", "failed"]),
  attempts: z.number().int(),
  nextAt: instant.nullable(),
  lastStatus: z.number().int().nullable(),
  lastError: z.string().nullable(),
  deliveredAt: instant.nullable(),
});

const deliveryPage = z.object({ deliveries: z.array(deliveryView).readonly(), next });

const attemptView = z.object({
  n: z.number().int(),
  at: instant,
  status: z.number().int().nullable(),
  durationMs: z.number(),
  error: z.string().nullable(),
  excerpt: z.string().nullable(),
});

/** One delivery with every attempt to send it. */
const deliveryWithAttempts = z.object({ delivery: deliveryView, attempts: z.array(attemptView).readonly() });

/* ---- Payment links ---- */

const linkView = z.object({
  id: z.string(),
  code: z.string(),
  version: z.number().int(),
  terms: json,
  fingerprint: z.string(),
  maxDeals: z.number().int().nullable(),
  dealsMade: z.number().int(),
  placesTaken: z.number().int(),
  endsAt: instant.nullable(),
  disabled: z.boolean(),
  paused: z.boolean(),
  createdAt: instant,
});

const linkPage = z.object({ links: z.array(linkView).readonly(), next });

/* ---- An organisation's deals, dashboard and statements ---- */

const orgDealRow = z.object({
  id: z.string(),
  state: z.string(),
  title: z.string(),
  price: santim,
  sellerReceives: santim,
  paymentLinkId: z.string().nullable(),
  createdAt: instant,
  updatedAt: instant,
});

const orgDealPage = z.object({ deals: z.array(orgDealRow).readonly(), next });

const tally = z.object({ deals: z.number().int(), amount: santim });

const orgSummary = z.object({
  unpaid: tally,
  held: tally,
  payingOut: tally,
  paidOut30Days: tally,
  disputed: z.number().int(),
  linksOn: z.number().int(),
});

const statementAccount = z.enum(STATEMENT_ACCOUNTS);

const accountTotal = z.object({ account: statementAccount, debit: santim, credit: santim });

const statement = z.object({
  from: z.string(),
  to: z.string(),
  deals: z.number().int(),
  movements: z.number().int(),
  totals: z.array(accountTotal).readonly(),
});

const statementDeal = z.object({
  id: z.string(),
  createdAt: instant,
  state: z.string(),
  title: z.string(),
  price: santim,
  buyerPays: santim,
  sellerFee: santim,
  sellerReceives: santim,
  paymentLinkId: z.string().nullable(),
});

const movement = z.object({
  at: instant,
  entry: z.string(),
  dealId: z.string(),
  event: z.string(),
  account: statementAccount,
  direction: z.enum(["debit", "credit"]),
  amount: santim,
});

const exportFile = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("deals"), from: z.string(), to: z.string(), rows: z.array(statementDeal).readonly() }),
  z.object({ kind: z.literal("movements"), from: z.string(), to: z.string(), rows: z.array(movement).readonly() }),
]);

const exportRecord = z.object({
  id: z.string(),
  kind: z.enum(EXPORT_KINDS),
  from: z.string(),
  to: z.string(),
  rows: z.number().int(),
  by: z.string(),
  madeAt: instant,
});

const exportRecords = z.array(exportRecord).readonly();

/* ---- Every route that takes an organisation's API key ---- */

export const ANSWERS = {
  "POST /v1/deals": dealView,
  "GET /v1/deals/:id": dealView,
  "POST /v1/deals/:id/key-points/:point/confirm": dealView,
  "POST /v1/deals/:id/accept": dealView,
  "POST /v1/deals/:id/terms": dealView,
  "POST /v1/orgs/:id/webhooks": newEndpoint,
  "GET /v1/orgs/:id/webhooks": endpointPage,
  "GET /v1/orgs/:id/webhooks/:endpointId": endpointView,
  "POST /v1/orgs/:id/webhooks/:endpointId/disable": endpointView,
  "GET /v1/orgs/:id/webhooks/:endpointId/deliveries": deliveryPage,
  "GET /v1/orgs/:id/webhook-deliveries/:deliveryId": deliveryWithAttempts,
  "POST /v1/orgs/:id/webhook-deliveries/:deliveryId/resend": deliveryView,
  "POST /v1/orgs/:id/links": linkView,
  "GET /v1/orgs/:id/links": linkPage,
  "GET /v1/orgs/:id/links/:linkId": linkView,
  "GET /v1/orgs/:id/deals": orgDealPage,
  "GET /v1/orgs/:id/summary": orgSummary,
  "GET /v1/orgs/:id/statement": statement,
  "POST /v1/orgs/:id/exports": exportFile,
  "GET /v1/orgs/:id/exports": exportRecords,
  "POST /v1/orgs/:id/links/:linkId/terms": linkView,
  "POST /v1/orgs/:id/links/:linkId/disable": linkView,
  "POST /v1/deals/:id/cancel": dealView,
  "POST /v1/deals/:id/deliver": dealView,
  "POST /v1/deals/:id/handover": handover,
} as const satisfies Readonly<Record<string, z.ZodType>>;

/* ---- Checked when the code compiles: each schema fits its type both ways ---- */

/** True only when A and B fit each other both ways. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/** What a domain function gives on success, for those whose answer has no name of its own. */
type OkOf<F extends (...args: never[]) => Promise<Result<unknown, unknown>>> = Extract<Awaited<ReturnType<F>>, { readonly ok: true }>["value"];

/** The answer z.json() describes is JSON with lists that may be changed: every such value is one of the code's `Json`. */
const jsonFits: [z.infer<ReturnType<typeof z.json>>] extends [Json] ? true : false = true;

const dealViewMatches: Same<z.infer<typeof dealView>, DealView> = true;
const handoverMatches: Same<z.infer<typeof handover>, Handover> = true;
const endpointViewMatches: Same<z.infer<typeof endpointView>, EndpointView> = true;
const newEndpointMatches: Same<z.infer<typeof newEndpoint>, OkOf<typeof addEndpoint>["response"]> = true;
const endpointPageMatches: Same<z.infer<typeof endpointPage>, EndpointPage> = true;
const deliveryViewMatches: Same<z.infer<typeof deliveryView>, DeliveryView> = true;
const deliveryPageMatches: Same<z.infer<typeof deliveryPage>, DeliveryPage> = true;
const deliveryWithAttemptsMatches: Same<z.infer<typeof deliveryWithAttempts>, OkOf<typeof getDelivery>> = true;
const linkViewMatches: Same<z.infer<typeof linkView>, LinkView> = true;
const linkPageMatches: Same<z.infer<typeof linkPage>, LinkPage> = true;
const orgDealPageMatches: Same<z.infer<typeof orgDealPage>, OrgDealPage> = true;
const orgSummaryMatches: Same<z.infer<typeof orgSummary>, OrgSummary> = true;
const statementMatches: Same<z.infer<typeof statement>, Statement> = true;
const exportFileMatches: Same<z.infer<typeof exportFile>, Export> = true;
const exportRecordsMatches: Same<z.infer<typeof exportRecords>, readonly ExportRecord[]> = true;

/** What the function each route calls gives on success: its value, or for an action with an idempotency key, its response. */
type Bodies = {
  "POST /v1/deals": OkOf<typeof proposeDeal>["response"];
  "GET /v1/deals/:id": OkOf<typeof getDeal>;
  "POST /v1/deals/:id/key-points/:point/confirm": OkOf<typeof confirmKeyPoint>["response"];
  "POST /v1/deals/:id/accept": OkOf<typeof acceptTerms>["response"];
  "POST /v1/deals/:id/terms": OkOf<typeof requestTermsChange>["response"];
  "POST /v1/orgs/:id/webhooks": OkOf<typeof addEndpoint>["response"];
  "GET /v1/orgs/:id/webhooks": OkOf<typeof listEndpoints>;
  "GET /v1/orgs/:id/webhooks/:endpointId": OkOf<typeof getEndpoint>;
  "POST /v1/orgs/:id/webhooks/:endpointId/disable": OkOf<typeof disableEndpoint>["response"];
  "GET /v1/orgs/:id/webhooks/:endpointId/deliveries": OkOf<typeof listDeliveries>;
  "GET /v1/orgs/:id/webhook-deliveries/:deliveryId": OkOf<typeof getDelivery>;
  "POST /v1/orgs/:id/webhook-deliveries/:deliveryId/resend": OkOf<typeof resendDelivery>["response"];
  "POST /v1/orgs/:id/links": OkOf<typeof createLink>["response"];
  "GET /v1/orgs/:id/links": OkOf<typeof listLinks>;
  "GET /v1/orgs/:id/links/:linkId": OkOf<typeof getLink>;
  "GET /v1/orgs/:id/deals": OkOf<typeof listOrgDeals>;
  "GET /v1/orgs/:id/summary": OkOf<typeof summaryOf>;
  "GET /v1/orgs/:id/statement": OkOf<typeof statementOf>;
  "POST /v1/orgs/:id/exports": OkOf<typeof exportStatement>;
  "GET /v1/orgs/:id/exports": OkOf<typeof listExports>;
  "POST /v1/orgs/:id/links/:linkId/terms": OkOf<typeof changeLinkTerms>["response"];
  "POST /v1/orgs/:id/links/:linkId/disable": OkOf<typeof disableLink>["response"];
  "POST /v1/deals/:id/cancel": OkOf<typeof cancelDeal>["response"];
  "POST /v1/deals/:id/deliver": OkOf<typeof markDelivered>["response"];
  "POST /v1/deals/:id/handover": OkOf<typeof enterHandoverCode>["response"];
};

type Route = keyof typeof ANSWERS;

/** Each route's line in Bodies, and no other. */
const routesListed: Same<keyof Bodies, Route> = true;

/** Each route's schema against what its function gives: `true` fails to compile for one that does not fit. */
export const ROUTES_MATCH: { readonly [K in Route]: Same<z.infer<(typeof ANSWERS)[K]>, Bodies[K]> } = {
  "POST /v1/deals": true,
  "GET /v1/deals/:id": true,
  "POST /v1/deals/:id/key-points/:point/confirm": true,
  "POST /v1/deals/:id/accept": true,
  "POST /v1/deals/:id/terms": true,
  "POST /v1/orgs/:id/webhooks": true,
  "GET /v1/orgs/:id/webhooks": true,
  "GET /v1/orgs/:id/webhooks/:endpointId": true,
  "POST /v1/orgs/:id/webhooks/:endpointId/disable": true,
  "GET /v1/orgs/:id/webhooks/:endpointId/deliveries": true,
  "GET /v1/orgs/:id/webhook-deliveries/:deliveryId": true,
  "POST /v1/orgs/:id/webhook-deliveries/:deliveryId/resend": true,
  "POST /v1/orgs/:id/links": true,
  "GET /v1/orgs/:id/links": true,
  "GET /v1/orgs/:id/links/:linkId": true,
  "GET /v1/orgs/:id/deals": true,
  "GET /v1/orgs/:id/summary": true,
  "GET /v1/orgs/:id/statement": true,
  "POST /v1/orgs/:id/exports": true,
  "GET /v1/orgs/:id/exports": true,
  "POST /v1/orgs/:id/links/:linkId/terms": true,
  "POST /v1/orgs/:id/links/:linkId/disable": true,
  "POST /v1/deals/:id/cancel": true,
  "POST /v1/deals/:id/deliver": true,
  "POST /v1/deals/:id/handover": true,
};

/** The checks of each schema against its named type, so none is unused. ROUTES_MATCH has one per route. */
export const MATCHES = [
  jsonFits,
  routesListed,
  dealViewMatches,
  handoverMatches,
  endpointViewMatches,
  newEndpointMatches,
  endpointPageMatches,
  deliveryViewMatches,
  deliveryPageMatches,
  deliveryWithAttemptsMatches,
  linkViewMatches,
  linkPageMatches,
  orgDealPageMatches,
  orgSummaryMatches,
  statementMatches,
  exportFileMatches,
  exportRecordsMatches,
] as const;
