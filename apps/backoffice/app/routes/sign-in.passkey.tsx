import type { PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/browser";
import { redirect } from "react-router";
import { api } from "../lib/api.server.js";
import { requireSameOrigin, safeBack, signInWithSession } from "../lib/session.server.js";

/**
 * Signing a staff member in with their passkey, called by the sign-in page's script: first a challenge from the API,
 * then the device's signature over it, checked by the API, which starts a short staff session.
 */

type Answer = { readonly error: string } | { readonly challengeId: string; readonly options: PublicKeyCredentialRequestOptionsJSON } | Response;

export async function action({ request }: { request: Request }): Promise<Answer> {
  requireSameOrigin(request);
  const form = await request.formData();
  if (form.get("intent") === "options") {
    const options = await api<{ readonly challengeId: string; readonly options: PublicKeyCredentialRequestOptionsJSON }>(
      "POST",
      "/v1/staff-auth/options",
      null,
      { from: request },
    );
    return options.ok ? options.value : { error: options.problem.title };
  }
  let response: unknown;
  try {
    response = JSON.parse(String(form.get("response") ?? ""));
  } catch {
    return { error: "The passkey was not used. Try again." };
  }
  const signedIn = await api<{ readonly session: string }>("POST", "/v1/staff-auth/sign-in", null, {
    body: { challengeId: String(form.get("challengeId") ?? ""), response },
    from: request,
  });
  if (!signedIn.ok) return { error: signedIn.problem.title };
  return signInWithSession(request, signedIn.value.session, safeBack(new URL(request.url).searchParams.get("back")));
}

export function loader() {
  return redirect("/sign-in");
}
