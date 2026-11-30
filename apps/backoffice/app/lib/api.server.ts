import { config } from "./config.server.js";
import type { StaffSession } from "./session.server.js";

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
  staff: StaffSession,
  options: { readonly body?: unknown; readonly idempotencyKey?: string } = {},
): Promise<ApiResult<T>> {
  const headers: Record<string, string> = { accept: "application/json", "x-test-staff": `${staff.staffId}:${staff.role}` };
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
    return { ok: false, problem: { status: response.status, code, title } };
  }
  return { ok: false, problem: { status: response.status, code: "UNEXPECTED", title: "Something went wrong. Try again." } };
}
