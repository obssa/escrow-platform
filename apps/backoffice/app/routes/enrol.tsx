import { browserSupportsWebAuthn, type PublicKeyCredentialCreationOptionsJSON, startRegistration } from "@simplewebauthn/browser";
import { useEffect, useState } from "react";
import { data, useFetcher } from "react-router";
import { api } from "../lib/api.server.js";
import { requireSameOrigin, signInWithSession } from "../lib/session.server.js";
import { inviteFromHash, isRole, ROLE_LABEL } from "../lib/staff.js";

/**
 * Making a staff member's passkey on their one-time invitation (docs/adr/0005-sign-in.md, section 4). The link was
 * given to them by an administrator, or by the command on the server for the first administrator.
 *
 * The invitation is in the link's fragment (`/enrol#invite=…`), which a browser never sends to any server: it is not in
 * any request line, so no access log, proxy or link scanner that fetches the page ever sees it (review of #74). The page
 * reads it in the browser, drops it from the address bar, and sends it only in the body of its own forms.
 */

export function meta() {
  return [{ title: "Make your passkey" }, { name: "referrer", content: "no-referrer" }];
}

const INVITE = /^[A-Za-z0-9_-]{20,100}$/;

type Opened = { readonly challengeId: string; readonly name: string; readonly role: string; readonly options: PublicKeyCredentialCreationOptionsJSON };

type Answer =
  | { readonly error: string }
  | { readonly opened: Opened & { readonly roleLabel: string } }
  /** The link needs the confirmation code from whoever approved it (review of #77); `wrong` when the one typed was not right. */
  | { readonly needsCode: true; readonly wrong?: string };

/** What is sent back holds who they are and a challenge: never kept by any cache. */
const fresh = (answer: Answer) => data(answer, { headers: { "Cache-Control": "no-store" } });

/** Without this, the framework sends only cookies from an action's headers, and drops "no-store" (review of #75). */
export function headers({ actionHeaders }: { readonly actionHeaders: Headers }): Headers {
  const sent = new Headers(actionHeaders);
  sent.set("Cache-Control", "no-store");
  return sent;
}

export async function action({ request }: { request: Request }) {
  requireSameOrigin(request);
  const form = await request.formData();
  const invite = String(form.get("invite") ?? "");
  if (!INVITE.test(invite)) return fresh({ error: "This link is not complete. Open the whole link you were given." });
  const code = String(form.get("code") ?? "").trim();
  if (form.get("intent") === "open") {
    const opened = await api<Opened>("POST", "/v1/staff-auth/invites/options", null, { body: { invite, ...(code === "" ? {} : { code }) }, from: request });
    if (!opened.ok && opened.problem.code === "CODE_NEEDED") return fresh({ needsCode: true });
    if (!opened.ok && opened.problem.code === "CODE_WRONG") return fresh({ needsCode: true, wrong: opened.problem.title });
    if (!opened.ok) return fresh({ error: opened.problem.title });
    const roleLabel = isRole(opened.value.role) ? ROLE_LABEL[opened.value.role] : opened.value.role;
    return fresh({ opened: { ...opened.value, roleLabel } });
  }
  let response: unknown;
  try {
    response = JSON.parse(String(form.get("response") ?? ""));
  } catch {
    return fresh({ error: "The passkey was not made. Try again." });
  }
  const made = await api<{ readonly session: string }>("POST", "/v1/staff-auth/invites/passkey", null, {
    body: { invite, ...(code === "" ? {} : { code }), challengeId: String(form.get("challengeId") ?? ""), response },
    from: request,
  });
  if (!made.ok) return fresh({ error: made.problem.title });
  return signInWithSession(request, made.value.session, "/");
}

export function loader() {
  return null;
}

export default function Enrol() {
  const open = useFetcher<Answer>();
  const save = useFetcher<{ readonly error?: string }>();
  const [invite, setInvite] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [missing, setMissing] = useState(false);
  const [supported, setSupported] = useState<boolean | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // Once, in the browser: take the invitation from the fragment, drop it from the address bar and history, then ask.
  // Opening the link again in the same tab changes only the fragment, which reloads nothing: it is read again then.
  useEffect(() => {
    setSupported(browserSupportsWebAuthn());
    const read = () => {
      const found = inviteFromHash(window.location.hash);
      window.history.replaceState(null, "", window.location.pathname);
      setMissing(found === null);
      if (found === null) return;
      setInvite(found);
      setCode("");
      open.submit({ intent: "open", invite: found }, { method: "post" });
    };
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, []);

  const answer = open.data;
  const error = missing ? "This link is not complete. Open the whole link you were given." : answer && "error" in answer ? answer.error : null;
  if (error !== null) {
    return (
      <main>
        <h1>Make your passkey</h1>
        <div className="banner danger" role="alert">
          <span>{error}</span>
        </div>
        <p className="muted">An invitation works once, for 24 hours. Ask an administrator for a new one.</p>
      </main>
    );
  }
  if (answer && "needsCode" in answer && invite !== null && open.state === "idle") {
    const send = (event: { preventDefault(): void; currentTarget: HTMLFormElement }) => {
      event.preventDefault();
      const typed = String(new FormData(event.currentTarget).get("code") ?? "");
      setCode(typed);
      open.submit({ intent: "open", invite, code: typed }, { method: "post" });
    };
    return (
      <main>
        <h1>Make your passkey</h1>
        <form className="card" onSubmit={send}>
          <p>
            Your link needs a confirmation code too. The person who approved your invitation gives it to you themselves, by phone or in person. It is not the
            person who sent you the link.
          </p>
          {answer.wrong ? (
            <div className="banner danger" role="alert">
              <span>{answer.wrong}. After five wrong codes the link stops working.</span>
            </div>
          ) : null}
          <label className="field">
            <span>Confirmation code</span>
            <input className="input mono" name="code" required autoComplete="one-time-code" autoCapitalize="characters" spellCheck={false} maxLength={20} />
          </label>
          <button type="submit" className="btn btn-primary btn-block">
            Continue
          </button>
        </form>
      </main>
    );
  }
  // While an invitation is being checked (also when the link changes in the same tab), nothing of an earlier one shows.
  if (!answer || !("opened" in answer) || invite === null || open.state !== "idle") {
    return (
      <main>
        <h1>Make your passkey</h1>
        <p className="muted" role="status">
          Checking your invitation…
        </p>
      </main>
    );
  }
  const page = answer.opened;
  const make = () => {
    setProblem(null);
    startRegistration({ optionsJSON: page.options })
      .then((response) => save.submit({ intent: "make", invite, code, challengeId: page.challengeId, response: JSON.stringify(response) }, { method: "post" }))
      .catch(() => setProblem("The passkey was not made. Reload the page from the link to try again."));
  };
  const message = problem ?? save.data?.error ?? null;
  return (
    <main>
      <h1>Make your passkey</h1>
      <section className="card" aria-labelledby="who-heading">
        <h2 id="who-heading">
          {page.name} · {page.roleLabel}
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
