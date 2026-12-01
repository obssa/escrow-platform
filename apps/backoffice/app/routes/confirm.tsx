import { browserSupportsWebAuthn, startAuthentication } from "@simplewebauthn/browser";
import { useEffect, useState } from "react";
import { redirect, useFetcher, useSearchParams } from "react-router";
import { api } from "../lib/api.server.js";
import { requireSameOrigin, requireStaff, safeBack } from "../lib/session.server.js";

/**
 * Confirming with the passkey before an action that moves money or changes the team (security review, 1 Dec 2026). The
 * API allows such actions for five minutes after; the staff member is then back on the page they came from, to do it.
 */

type Options = { readonly error?: string; readonly challengeId?: string; readonly options?: Parameters<typeof startAuthentication>[0]["optionsJSON"] };

export async function loader({ request }: { request: Request }) {
  await requireStaff(request);
  return null;
}

export async function action({ request }: { request: Request }): Promise<Options | Response> {
  requireSameOrigin(request);
  const staff = await requireStaff(request);
  const form = await request.formData();
  if (form.get("intent") === "options") {
    const options = await api<{ readonly challengeId: string; readonly options: NonNullable<Options["options"]> }>(
      "POST",
      "/v1/staff-auth/step-up/options",
      staff,
      {
        from: request,
      },
    );
    return options.ok ? options.value : { error: options.problem.title };
  }
  let response: unknown;
  try {
    response = JSON.parse(String(form.get("response") ?? ""));
  } catch {
    return { error: "The passkey was not used. Try again." };
  }
  const confirmed = await api<{ readonly steppedUpUntil: number }>("POST", "/v1/staff-auth/step-up", staff, {
    body: { challengeId: String(form.get("challengeId") ?? ""), response },
    from: request,
  });
  if (!confirmed.ok) return { error: confirmed.problem.code === "PASSKEY_REFUSED" ? "That passkey was not accepted. Use your own." : confirmed.problem.title };
  return redirect(safeBack(new URL(request.url).searchParams.get("back")));
}

export default function Confirm() {
  const [params] = useSearchParams();
  const back = params.get("back");
  const options = useFetcher<Options>();
  const verify = useFetcher<{ readonly error?: string }>();
  const [supported, setSupported] = useState<boolean | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const action = `/confirm${back === null ? "" : `?back=${encodeURIComponent(back)}`}`;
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
    <main>
      <h1>Confirm it is you</h1>
      <section className="card" aria-labelledby="confirm-heading">
        <h2 id="confirm-heading">With your passkey</h2>
        <p className="muted">
          This moves money or changes who works here, so it asks for your fingerprint, face or screen lock again. Then you are back where you were, and for the
          next five minutes you are not asked again.
        </p>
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
          Confirm with your passkey
        </button>
      </section>
    </main>
  );
}
