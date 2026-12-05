import { isDeepStrictEqual } from "node:util";
import type { FastifyInstance } from "fastify";
import type { z } from "zod";
import { ANSWERS } from "../src/http/answers.js";

/**
 * Which tests check which routes' answers against a real answer of their own: between them, every route in `ANSWERS`
 * (contract.test.ts checks that none is left out).
 */
export const CHECKED_BY = {
  "server.test.ts": [
    "POST /v1/deals",
    "GET /v1/deals/:id",
    "POST /v1/deals/:id/key-points/:point/confirm",
    "POST /v1/deals/:id/accept",
    "POST /v1/deals/:id/terms",
    "POST /v1/deals/:id/deliver",
    "POST /v1/deals/:id/handover",
    "POST /v1/deals/:id/cancel",
  ],
  "sdk.test.ts": [
    "POST /v1/deals",
    "GET /v1/deals/:id",
    "GET /v1/orgs/:id/deals",
    "GET /v1/orgs/:id/summary",
    "POST /v1/deals/:id/cancel",
    "POST /v1/orgs/:id/links",
    "GET /v1/orgs/:id/links",
    "GET /v1/orgs/:id/links/:linkId",
    "POST /v1/orgs/:id/links/:linkId/terms",
    "POST /v1/orgs/:id/links/:linkId/disable",
    "POST /v1/orgs/:id/webhooks",
    "GET /v1/orgs/:id/webhooks",
    "GET /v1/orgs/:id/webhooks/:endpointId",
    "GET /v1/orgs/:id/webhooks/:endpointId/deliveries",
    "GET /v1/orgs/:id/webhook-deliveries/:deliveryId",
    "POST /v1/orgs/:id/webhook-deliveries/:deliveryId/resend",
    "POST /v1/orgs/:id/webhooks/:endpointId/disable",
    "GET /v1/orgs/:id/statement",
    "POST /v1/orgs/:id/exports",
    "GET /v1/orgs/:id/exports",
  ],
} as const;

/** The routes a test checked that it says it checks, as `CHECKED_BY` lists them: none missing. */
export const missingFrom = (checked: CheckedAnswers, file: keyof typeof CHECKED_BY): readonly string[] =>
  CHECKED_BY[file].filter((route) => !checked.seen.has(route));

/** What a test's server answered on the routes the document describes the body of, and any answer that did not fit. */
export interface CheckedAnswers {
  /** Each route answered with success at least once. */
  readonly seen: Set<string>;
  /** Each success answer whose body is not what the document says, with why. */
  readonly wrong: string[];
}

/**
 * Checks every success answer of a route in `ANSWERS` (src/http/answers.ts) against its schema, whoever called it: the
 * body must fit, with no field the schema does not describe. Added to a test's server before its first request.
 */
export function checkAnswers(app: FastifyInstance): CheckedAnswers {
  const checked: CheckedAnswers = { seen: new Set(), wrong: [] };
  app.addHook("onSend", async (request, reply, payload) => {
    const name = `${request.method} ${request.routeOptions.url ?? ""}`;
    const schema = (ANSWERS as Readonly<Record<string, z.ZodType>>)[name];
    const text = typeof payload === "string" ? payload : Buffer.isBuffer(payload) ? payload.toString("utf8") : null;
    if (schema === undefined || reply.statusCode < 200 || reply.statusCode >= 300 || text === null) return payload;
    checked.seen.add(name);
    const body: unknown = JSON.parse(text);
    const parsed = schema.safeParse(body);
    if (!parsed.success) checked.wrong.push(`${name}: ${parsed.error.message}`);
    else if (!isDeepStrictEqual(parsed.data, body)) checked.wrong.push(`${name}: a field the document does not describe, in ${text.slice(0, 400)}`);
    return payload;
  });
  return checked;
}
