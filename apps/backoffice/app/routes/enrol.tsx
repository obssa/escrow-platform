import { browserSupportsWebAuthn, type PublicKeyCredentialCreationOptionsJSON, startRegistration } from "@simplewebauthn/browser";
import { useEffect, useState } from "react";
import { useFetcher, useLoaderData } from "react-router";
import { api } from "../lib/api.server.js";
import { requireSameOrigin, signInWithSession } from "../lib/session.server.js";
import { isRole, ROLE_LABEL } from "../lib/staff.js";

/**
 * Making a staff member's passkey on their one-time invitation (docs/adr/0005-sign-in.md, section 4). The link was
 * given to them by an administrator, or by the command on the server for the first administrator. The invitation is
 * checked when the page opens; the passkey is made only when they press the button, and the invitation is used up once
 * it is kept. They are then signed in.
 */

export function meta() {
  return [{ title: "Make your passkey" }, { name: "referrer", content: "no-referrer" }];
}

const INVITE = /^[A-Za-z0-9_-]{20,100}$/;

type Opened = { readonly challengeId: string; readonly name: string; readonly role: string; readonly options: PublicKeyCredentialCreationOptionsJSON };

export async function loader({ request }: { request: Request }) {
  const invite = new URL(request.url).searchParams.get("invite") ?? "";
  if (!INVITE.test(invite)) return { ready: false as const, error: "This link is not complete. Open the whole link you were given." };
  const opened = await api<Opened>("POST", "/v1/staff-auth/invites/options", null, { body: { invite } });
  if (!opened.ok) return { ready: false as const, error: opened.problem.title };
  const role = isRole(opened.value.role) ? ROLE_LABEL[opened.value.role] : opened.value.role;
  return { ready: true as const, invite, name: opened.value.name, role, challengeId: opened.value.challengeId, options: opened.value.options };
}

export async function action({ request }: { request: Request }) {
  requireSameOrigin(request);
  const form = await request.formData();
  let response: unknown;
  try {
    response = JSON.parse(String(form.get("response") ?? ""));
  } catch {
    return { error: "The passkey was not made. Try again." };
  }
  const made = await api<{ readonly session: string }>("POST", "/v1/staff-auth/invites/passkey", null, {
    body: { invite: String(form.get("invite") ?? ""), challengeId: String(form.get("challengeId") ?? ""), response },
  });
  if (!made.ok) return { error: made.problem.title };
  return signInWithSession(request, made.value.session, "/");
}

export default function Enrol() {
  const page = useLoaderData<typeof loader>();
  const save = useFetcher<{ readonly error?: string }>();
  const [supported, setSupported] = useState<boolean | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => setSupported(browserSupportsWebAuthn()), []);
  if (!page.ready) {
    return (
      <main>
        <h1>Make your passkey</h1>
        <div className="banner danger" role="alert">
          <span>{page.error}</span>
        </div>
        <p className="muted">An invitation works once, for 24 hours. Ask an administrator for a new one.</p>
      </main>
    );
  }
  const make = () => {
    setProblem(null);
    startRegistration({ optionsJSON: page.options as unknown as PublicKeyCredentialCreationOptionsJSON })
      .then((response) => save.submit({ invite: page.invite, challengeId: page.challengeId, response: JSON.stringify(response) }, { method: "post" }))
      .catch(() => setProblem("The passkey was not made. Reload the page to try again."));
  };
  const message = problem ?? save.data?.error ?? null;
  return (
    <main>
      <h1>Make your passkey</h1>
      <section className="card" aria-labelledby="who-heading">
        <h2 id="who-heading">
          {page.name} · {page.role}
        </h2>
        <p>
          You sign in to the back office with a passkey only: your fingerprint, face or screen lock on this device. There is no password, and nobody else can
          sign in as you.
        </p>
        <p className="muted">Make it on the device you will work from. If you lose it, an administrator invites you again.</p>
        {supported === false ? (
          <div className="banner danger" role="alert">
            <span>This browser cannot make passkeys. Open the link in an up-to-date browser on the device you will work from.</span>
          </div>
        ) : null}
        {message ? (
          <div className="banner danger" role="alert">
            <span>{message}</span>
          </div>
        ) : null}
        <button type="button" className="btn btn-primary btn-block" disabled={supported !== true || save.state !== "idle"} onClick={make}>
          Make my passkey
        </button>
      </section>
    </main>
  );
}
