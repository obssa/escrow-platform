import type { Authenticator, RequestHeaders } from "../http/auth.js";
import { type AccountContext, sessionFor } from "./account-flow.js";

/**
 * The real authenticator for people (docs/adr/0005-sign-in.md): a session token sent as `Authorization: Bearer`.
 * It may be used in every mode. Staff sign in with passkeys, built later; until then it knows no staff.
 */
export function sessionAuthenticator(ctx: AccountContext): Authenticator {
  return {
    modes: ["test", "live"],
    user: async (headers) => {
      const token = bearer(headers);
      if (token === null) return null;
      const session = await sessionFor(ctx, token);
      return session === null ? null : { userId: session.accountId, session: { sessionId: session.sessionId, provenAt: session.provenAt } };
    },
    staff: () => Promise.resolve(null),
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
    // The second (the real session) is tried first for people: a request that carries one is never taken for the
    // test header beside it.
    user: async (headers) => (await second.user(headers)) ?? first.user(headers),
    staff: async (headers) => (await first.staff(headers)) ?? second.staff(headers),
  };
}
