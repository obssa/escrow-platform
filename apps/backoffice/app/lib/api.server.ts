import { isIP } from "node:net";
import { redirect } from "react-router";
import { config } from "./config.server.js";
import { bearerOf, pageOf, type StaffSession } from "./session.server.js";

/** Calls to the escrow API as a staff member. The back office is a client like any other: no shortcut into the database. */

export interface Problem {
  readonly status: number;
  readonly code: string;
  readonly title: string;
}

export type ApiResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly problem: Problem };

const UNAVAILABLE: Problem = { status: 503, code: "API_UNAVAILABLE", title: "The service could not be reached. Try again in a moment." };

export async function api<T>(
  method: "GET" | "POST" | "PUT",
  path: string,
  staff: StaffSession | null,
  options: { readonly body?: unknown; readonly idempotencyKey?: string; readonly bearer?: string; readonly from?: Request } = {},
): Promise<ApiResult<T>> {
  const headers: Record<string, string> = { accept: "application/json" };
  // This app proves itself to the API, and names the staff member's address for the limits on signing in.
  const settings = config();
  if (settings.staffClientSecret !== null) {
    headers["x-escrow-office"] = settings.staffClientSecret;
    const address = options.from === undefined ? null : addressOf(options.from, settings.trustForwardedFor);
    if (address !== null) headers["x-client-address"] = address;
  }
  // A staff member signed in with a passkey sends their API session; the test-mode sign-in, the header the API believes
  // in test mode only; signing in sends neither.
  const bearer = options.bearer ?? (staff === null ? null : bearerOf(staff));
  if (bearer !== null) headers["authorization"] = `Bearer ${bearer}`;
  else if (staff !== null) headers["x-test-staff"] = `${staff.staffId}:${staff.role}`;
  if (options.idempotencyKey !== undefined) headers["idempotency-key"] = options.idempotencyKey;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  let response: Response;
  try {
    response = await fetch(`${config().apiUrl}${path}`, {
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
  if (typeof body === "object" && body !== null && "code" in body && "title" in body) {
    const { code, title } = body as { code: string; title: string };
    // An action that moves money asks the staff member to confirm with their passkey first: to that page, and back.
    if (code === "STAFF_STEP_UP_NEEDED" && staff !== null) throw redirect(`/confirm?back=${encodeURIComponent(pageOf(staff) ?? "/")}`);
    return { ok: false, problem: { status: response.status, code, title } };
  }
  return { ok: false, problem: { status: response.status, code: "UNEXPECTED", title: "Something went wrong. Try again." } };
}

/**
 * The staff member's address: the last X-Forwarded-For entry, which the proxy in front of this app adds, and only when
 * TRUST_FORWARDED_FOR says there is one. Anything that is not an address is never named: the API then counts this
 * app's own address.
 */
export function addressOf(request: Request, trust: boolean): string | null {
  if (!trust) return null;
  const last = (request.headers.get("x-forwarded-for") ?? "").split(",").at(-1)?.trim() ?? "";
  return isIP(last) === 0 ? null : last;
}
