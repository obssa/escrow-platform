import { webConfig } from "./config.server.js";
import type { Caller } from "./session.server.js";

/**
 * Calls to the escrow API. The web server is a client of the API like any other (docs/02, section 8):
 * there is no private shortcut into the database.
 */

export interface TermsCheck {
  readonly code: string;
  readonly min?: number;
  readonly max?: number;
}

export interface Problem {
  readonly status: number;
  readonly code: string;
  readonly title: string;
  readonly problems?: readonly string[];
  /** The same mistakes in the terms as codes, with the numbers their words need: worded here, in either language. */
  readonly checks?: readonly TermsCheck[];
  readonly reasons?: readonly { readonly code: string; readonly side?: string }[];
  readonly missing?: readonly string[];
  readonly issues?: readonly { readonly path: string; readonly message: string }[];
  /** Wrong codes or PINs that may still be tried, and until when a PIN is locked. */
  readonly triesLeft?: number;
  readonly until?: number;
  /** The buyer's own unpaid deal from a payment link, when they try to buy from it again. */
  readonly dealId?: string;
  /** Why, for a refusal that says (a webhook address: NOT_HTTPS, NOT_PUBLIC, ...). */
  readonly reason?: string;
}

export type ApiResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly problem: Problem };

export interface CallOptions {
  /** Who is calling: a real session (sent as a bearer token) or, in test mode, a name. None for signing in. */
  readonly user?: Caller;
  readonly body?: unknown;
  /** The person's address, passed on so the API can limit sign-in by it (it believes it only from this server). */
  readonly address?: string;
  /** The key that makes a repeated submission of the same form harmless. */
  readonly idempotencyKey?: string;
  /** The organisation the person acts for, when they act for one (ADR 0006): checked by the API against their role. */
  readonly organisation?: string;
}

const UNAVAILABLE: Problem = { status: 503, code: "API_UNAVAILABLE", title: "The service could not be reached. Try again in a moment." };

export async function api<T>(method: "GET" | "POST", path: string, options: CallOptions): Promise<ApiResult<T>> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (options.user?.kind === "account") headers["authorization"] = `Bearer ${options.user.token}`;
  if (options.user?.kind === "test") headers["x-test-user"] = options.user.userId;
  // The API believes the address only with the shared secret; without it, it counts this server's own address.
  const secret = webConfig().apiClientSecret;
  if (secret !== null) headers["x-escrow-client"] = secret;
  if (secret !== null && options.address !== undefined && options.address !== "direct") headers["x-client-address"] = options.address;
  if (options.idempotencyKey !== undefined) headers["idempotency-key"] = options.idempotencyKey;
  if (options.organisation !== undefined) headers["x-escrow-organisation"] = options.organisation;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  let response: Response;
  try {
    response = await fetch(`${webConfig().apiUrl}${path}`, {
      method,
      headers,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      // Never followed: the headers (a secret, a session) must go to the API and nowhere else.
      redirect: "error",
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

/**
 * Opens a deal's live stream at the API (ADR 0010) and hands it on as it comes: `changed` events only, never the deal.
 * It has no time limit of its own; it ends when the browser goes away (the request's signal) or the API ends it. Any
 * answer but a stream is null: the page then checks for changes by itself.
 */
export async function apiStream(
  path: string,
  options: Omit<CallOptions, "body" | "idempotencyKey"> & { readonly signal: AbortSignal },
): Promise<Response | null> {
  const headers: Record<string, string> = { accept: "text/event-stream" };
  if (options.user?.kind === "account") headers["authorization"] = `Bearer ${options.user.token}`;
  if (options.user?.kind === "test") headers["x-test-user"] = options.user.userId;
  const secret = webConfig().apiClientSecret;
  if (secret !== null) headers["x-escrow-client"] = secret;
  if (secret !== null && options.address !== undefined && options.address !== "direct") headers["x-client-address"] = options.address;
  if (options.organisation !== undefined) headers["x-escrow-organisation"] = options.organisation;
  try {
    const response = await fetch(`${webConfig().apiUrl}${path}`, { headers, redirect: "error", signal: options.signal });
    if (response.ok && (response.headers.get("content-type") ?? "").startsWith("text/event-stream") && response.body !== null) return response;
    await response.body?.cancel();
    return null;
  } catch {
    return null;
  }
}
