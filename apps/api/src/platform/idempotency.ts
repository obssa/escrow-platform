import { createHash } from "node:crypto";
import { err, ok, type Result } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";

/**
 * Idempotency keys. See docs/02-architecture.md, section 4.
 *
 * Every write request carries a key chosen by the caller. Sent once or ten times, the request is
 * carried out once and every copy gets the same answer. The key and the answer are stored in the
 * same transaction as the change itself.
 */

/** Anything that survives a round trip through JSON unchanged. Amounts travel as strings, never as numbers. */
export type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };

export interface RequestId {
  /** Who is asking and for what, for example "user_123 POST /v1/deals". */
  readonly scope: string;
  /** The caller's Idempotency-Key. */
  readonly key: string;
  /** The request itself. The same key with a different request is refused. */
  readonly request: Json;
}

export type IdempotencyError = { readonly code: "IDEMPOTENCY_KEY_INVALID" } | { readonly code: "IDEMPOTENCY_KEY_REUSED" };

export interface Answer<T> {
  readonly response: T;
  /** True when this request had already been carried out and the stored answer is being returned. */
  readonly replayed: boolean;
}

/** The same value always gives the same text, whatever order its keys were written in. */
export function canonicalJson(value: Json): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${(value as readonly Json[]).map(canonicalJson).join(",")}]`;
  const object = value as { readonly [key: string]: Json };
  const parts = Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key] as Json)}`);
  return `{${parts.join(",")}}`;
}

export function requestHash(request: Json): string {
  return createHash("sha256").update(canonicalJson(request)).digest("hex");
}

const VALID_KEY = /^[\x21-\x7e]{1,200}$/;

/** True for a key of 1 to 200 printable characters. For callers that must refuse a bad key before doing anything else. */
export function validIdempotencyKey(key: string): boolean {
  return VALID_KEY.test(key);
}

/**
 * Runs `work` once per (scope, key). Must be called inside a transaction, with `tx` being that transaction.
 *
 * - First time: runs `work`. On success the answer is stored and returned.
 * - `work` fails: the failure is returned and, because the caller then rolls back, nothing is stored. The same key may be tried again.
 * - Same key and same request again: `work` is not run; the stored answer is returned with `replayed: true`.
 * - Same key, different request: refused.
 * - Two copies at the same moment: the second waits for the first to finish, then gets its answer.
 */
export async function idempotent<T extends Json, E>(
  tx: Queryable,
  id: RequestId,
  work: () => Promise<Result<T, E>>,
): Promise<Result<Answer<T>, E | IdempotencyError>> {
  if (!VALID_KEY.test(id.key) || id.scope.length < 1 || id.scope.length > 200) return err({ code: "IDEMPOTENCY_KEY_INVALID" });
  const hash = requestHash(id.request);

  const claimed = await tx.query(
    "INSERT INTO app.idempotency_keys (scope, key, request_hash, response) VALUES ($1, $2, $3, 'null') ON CONFLICT (scope, key) DO NOTHING RETURNING 1",
    [id.scope, id.key, hash],
  );

  if (claimed.rows.length === 0) {
    const stored = await tx.query("SELECT request_hash, response FROM app.idempotency_keys WHERE scope = $1 AND key = $2", [id.scope, id.key]);
    const row = stored.rows[0] as { request_hash: string; response: T } | undefined;
    // No row means the other copy is in a transaction this one cannot see yet. Report a conflict so the caller's transaction is retried.
    if (row === undefined) throw Object.assign(new Error("idempotency key is in use by a concurrent request"), { code: "40001" });
    if (row.request_hash !== hash) return err({ code: "IDEMPOTENCY_KEY_REUSED" });
    return ok({ response: row.response, replayed: true });
  }

  const result = await work();
  if (!result.ok) return result;
  await tx.query("UPDATE app.idempotency_keys SET response = $3::jsonb WHERE scope = $1 AND key = $2", [id.scope, id.key, JSON.stringify(result.value)]);
  return ok({ response: result.value, replayed: false });
}
