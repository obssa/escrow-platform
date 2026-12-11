import { browserSupportsWebAuthn, startAuthentication } from "@simplewebauthn/browser";
import { useEffect, useState } from "react";
import { data, Form, useActionData, useFetcher, useLoaderData, useSearchParams } from "react-router";
import { config } from "../lib/config.server.js";
import { requireSameOrigin, safeBack, signInForTest } from "../lib/session.server.js";
import { isRole, isStaffId, ROLE_LABEL, ROLES } from "../lib/staff.js";

/**
 * Staff sign in with their passkey (docs/adr/0005-sign-in.md, section 4): no PIN, no SMS, no other way. In the local
 * sandbox only (INSECURE_LOCAL_SANDBOX) a second card signs in by a chosen name and role, for trying the back office
 * out; it exists nowhere else (security audit, S1).
 */

export function loader() {
  return { sandbox: config().insecureLocalSandbox };
}

export function meta() {
  return [{ title: "Sign in to the back office" }];
}

export async function action({ request }: { request: Request }) {
  requireSameOrigin(request);
  if (!config().insecureLocalSandbox) return data({ error: "Sign in with your passkey." }, { status: 400 });
  const form = await request.formData();
  const staffId = String(form.get("staffId") ?? "").trim();
  const role = String(form.get("role") ?? "");
  if (!isStaffId(staffId) || !isRole(role)) return data({ error: "Enter a name of letters, digits, - or _, and choose a role." }, { status: 400 });
  return signInForTest(request, { staffId, role }, safeBack(new URL(request.url).searchParams.get("back")));
}

type Options = { readonly error?: string; readonly challengeId?: string; readonly options?: Parameters<typeof startAuthentication>[0]["optionsJSON"] };

/** The passkey card: the challenge comes from this server, the device signs it, and this server's answer signs them in. */
function PasskeySignIn({ back }: { readonly back: string | null }) {
  const options = useFetcher<Options>();
  const verify = useFetcher<{ readonly error?: string }>();
  const [supported, setSupported] = useState<boolean | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const action = `/sign-in/passkey${back === null ? "" : `?back=${encodeURIComponent(back)}`}`;
  useEffect(() => setSupported(browserSupportsWebAuthn()), []);
  useEffect(() => {
    const answer = options.data;
    if (answer?.options === undefined || answer.challengeId === undefined) return;
    const challengeId = answer.challengeId;
    setProblem(null);
    startAuthentication({ optionsJSON: answer.options })
      .then((response) => verify.submit({ intent: "verify", challengeId, response: JSON.stringify(response) }, { method: "post", action }))
      .catch(() => setProblem("The passkey was not used. Try again."));
    // Only when new options arrive.
  }, [options.data]);
  const message = problem ?? verify.data?.error ?? options.data?.error ?? null;
  return (
    <section className="card" aria-labelledby="passkey-heading">
      <h2 id="passkey-heading">With your passkey</h2>
      <p className="muted">Your fingerprint, face or screen lock, on the device where you made it.</p>
      {supported === false ? (
        <div className="banner danger" role="alert">
          <span>This browser cannot use passkeys. Use the device where you made yours, in an up-to-date browser.</span>
        </div>
      ) : null}
      {message ? (
        <div className="banner danger" role="alert">
          <span>{message}</span>
        </div>
      ) : null}
      <button
        type="button"
        className="btn btn-primary btn-block"
        disabled={supported !== true || options.state !== "idle" || verify.state !== "idle"}
        onClick={() => options.submit({ intent: "options" }, { method: "post", action })}
      >
        Sign in with your passkey
      </button>
    </section>
  );
}

export default function SignIn() {
  const result = useActionData<typeof action>();
  const { sandbox } = useLoaderData<typeof loader>();
  const [params] = useSearchParams();
  return (
    <main>
      <h1>Sign in to the back office</h1>
      {params.get("signed-out") === "unconfirmed" ? (
        <div className="banner" role="status">
          <span>
            You are signed out on this browser, but the service could not confirm it. Your session ends by itself after 30 minutes unused, or at once when you
            sign in again.
          </span>
        </div>
      ) : null}
      <PasskeySignIn back={params.get("back")} />
      {sandbox ? (
        <>
          <h2>Test mode only</h2>
          <p className="muted">
            Sign in by a name and role you choose, to try the back office out. It exists only on a back office this computer alone can reach.
          </p>
          {result?.error ? (
            <div className="banner danger" role="alert">
              <span>{result.error}</span>
            </div>
          ) : null}
          <Form method="post" action={`/sign-in?${params.toString()}`} className="card">
            <label className="field">
              <span>Your name</span>
              <input className="input" name="staffId" required autoComplete="username" />
            </label>
            <label className="field">
              <span>Your role</span>
              <select name="role" required defaultValue="">
                <option value="" disabled>
                  Choose one
                </option>
                {ROLES.map((role) => (
                  <option key={role} value={role}>
                    {ROLE_LABEL[role]}
                  </option>
                ))}
              </select>
            </label>
            <button type="submit" className="btn btn-block">
              Sign in
            </button>
          </Form>
        </>
      ) : null}
    </main>
  );
}
