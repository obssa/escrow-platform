import { webConfig } from "./config.server.js";

/**
 * Calls to the escrow API. The web server is a client of the API like any other (docs/02, section 8):
 * there is no private shortcut into the database.
 */

export interface Problem {
  readonly status: number;
  readonly code: string;
  readonly title: string;
  readonly problems?: readonly string[];
  readonly reasons?: readonly { readonly code: string; readonly side?: string }[];
  readonly missing?: readonly string[];
  readonly issues?: readonly { readonly path: string; readonly message: string }[];
}

export type ApiResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly problem: Problem };

export interface CallOptions {
  readonly user: string;
  readonly body?: unknown;
  /** The key that makes a repeated submission of the same form harmless. */
  readonly idempotencyKey?: string;
}

const UNAVAILABLE: Problem = { status: 503, code: "API_UNAVAILABLE", title: "The service could not be reached. Try again in a moment." };

export async function api<T>(method: "GET" | "POST", path: string, options: CallOptions): Promise<ApiResult<T>> {
  const headers: Record<string, string> = { accept: "application/json", "x-test-user": options.user };
  if (options.idempotencyKey !== undefined) headers["idempotency-key"] = options.idempotencyKey;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  let response: Response;
  try {
    response = await fetch(`${webConfig().apiUrl}${path}`, {
      method,
      headers,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return { ok: false, problem: UNAVAILABLE };
  }
  const body: unknown = await response.json().catch(() => null);
  if (response.ok) return { ok: true, value: body as T };
  if (typeof body === "object" && body !== null && "code" in body) return { ok: false, problem: { ...(body as Problem), status: response.status } };
  return { ok: false, problem: { status: response.status, code: "UNEXPECTED", title: "Something went wrong. Try again." } };
}
