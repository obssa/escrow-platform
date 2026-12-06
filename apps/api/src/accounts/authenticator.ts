import type { Authenticator, RequestHeaders } from "../http/auth.js";
import { staffSessionFor } from "../staff/staff-flow.js";
import { type AccountContext, sessionFor } from "./account-flow.js";

/**
 * The real authenticator for people (docs/adr/0005-sign-in.md): a session token sent as `Authorization: Bearer`.
 * It may be used in every mode. Staff send their own session the same way: it is looked up among staff sessions only,
 * so a customer's session is never taken for a staff member's, nor the other way round (docs/adr/0005-sign-in.md, 4).
 */
export function sessionAuthenticator(ctx: AccountContext): Authenticator {
  return {
    modes: ["test", "live"],
    user: async (headers, use) => {
      const token = bearer(headers);
      if (token === null) return null;
      const session = await sessionFor(ctx, token, { touch: use?.quiet !== true });
      return session === null ? null : { userId: session.accountId, session: { sessionId: session.sessionId, provenAt: session.provenAt } };
    },
    staff: async (headers) => {
      const token = bearer(headers);
      if (token === null) return null;
      const found = await staffSessionFor(ctx, token);
      return found === null
        ? null
        : { staffId: found.staffId, role: found.role, name: found.name, session: { sessionId: found.sessionId, steppedUpAt: found.steppedUpAt } };
    },
  };
}

function bearer(headers: RequestHeaders): string | null {
  const match = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(headers["authorization"] ?? "");
  return match?.[1] ?? null;
}

/** Tries the first, then the second. It may be used only in the modes both allow: with the test one, test mode only. */
export function either(first: Authenticator, second: Authenticator): Authenticator {
  return {
    modes: first.modes.filter((mode) => second.modes.includes(mode)),
    // The second (the real session) is tried first: a request that carries one is never taken for the test header
    // beside it.
    user: async (headers, use) => (await second.user(headers, use)) ?? first.user(headers, use),
    staff: async (headers) => (await second.staff(headers)) ?? first.staff(headers),
  };
}
