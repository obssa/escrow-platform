import { isDeepStrictEqual } from "node:util";
import type { FastifyInstance } from "fastify";
import type { z } from "zod";
import { ANSWERS } from "../src/http/answers.js";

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
