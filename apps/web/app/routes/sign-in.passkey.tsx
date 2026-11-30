import type { PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/browser";
import { redirect } from "react-router";
import { api } from "../lib/api.server.js";
import { problemMessage } from "../lib/format.js";
import { langOf } from "../lib/lang.server.js";
import { messagesFor } from "../lib/messages.js";
import { addressOf, requireSameOrigin, safeBack, signInAccount, withinLimit } from "../lib/session.server.js";

/**
 * Signing in with a passkey (docs/adr/0005-sign-in.md), called by the sign-in page's script: first a challenge from
 * the API, then the device's signature over it, checked by the API, which starts a session and trusts this device.
 */

type SignedIn = { readonly accountId: string; readonly session: string; readonly device: string | null; readonly label?: string };

type Answer = { readonly error: string } | { readonly challengeId: string; readonly options: PublicKeyCredentialRequestOptionsJSON } | Response;

export async function action({ request }: { request: Request }): Promise<Answer> {
  requireSameOrigin(request);
  const lang = langOf(request);
  const t = messagesFor(lang).signIn;
  const address = addressOf(request);
  if (!withinLimit("pin", address, 30, 600_000)) return { error: t.tooFast };
  const form = await request.formData();
  if (form.get("intent") === "options") {
    const options = await api<{ readonly challengeId: string; readonly options: PublicKeyCredentialRequestOptionsJSON }>("POST", "/v1/auth/passkey/options", {
      address,
    });
    return options.ok ? options.value : { error: problemMessage(options.problem.code, lang) };
  }
  let response: unknown;
  try {
    response = JSON.parse(String(form.get("response") ?? ""));
  } catch {
    return { error: t.passkeyCancelled };
  }
  const signedIn = await api<SignedIn>("POST", "/v1/auth/passkey", { address, body: { challengeId: String(form.get("challengeId") ?? ""), response } });
  if (!signedIn.ok) return { error: problemMessage(signedIn.problem.code, lang) };
  return signInAccount(request, signedIn.value, signedIn.value.label ?? "", safeBack(new URL(request.url).searchParams.get("back")));
}

export function loader() {
  return redirect("/sign-in");
}
