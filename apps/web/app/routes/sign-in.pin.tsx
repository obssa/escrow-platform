import { data, Form, Link, type MetaArgs, redirect, useActionData, useLoaderData, useSearchParams } from "react-router";
import { api } from "../lib/api.server.js";
import { problemMessage } from "../lib/format.js";
import { metaMessages, useMessages } from "../lib/lang.js";
import { langOf } from "../lib/lang.server.js";
import { messagesFor } from "../lib/messages.js";
import { addressOf, keepPending, pendingSignIn, requireSameOrigin, safeBack, signInAccount, withinLimit } from "../lib/session.server.js";

/** The last step of signing in: a new person chooses a PIN; someone known enters theirs. This device is then trusted. */

export function meta({ matches }: MetaArgs) {
  return [{ title: metaMessages(matches).signIn.enterHeading }];
}

export async function loader({ request }: { request: Request }) {
  const pending = await pendingSignIn(request);
  if (pending?.proof === undefined) throw redirect("/sign-in");
  return { label: pending.label, hasAccount: pending.hasAccount === true };
}

type SignedIn = { readonly accountId: string; readonly session: string; readonly device: string | null };

export async function action({ request }: { request: Request }) {
  requireSameOrigin(request);
  const lang = langOf(request);
  const t = messagesFor(lang).signIn;
  const pending = await pendingSignIn(request);
  if (pending?.proof === undefined) return redirect("/sign-in");
  const form = await request.formData();
  const pin = String(form.get("pin") ?? "");
  if (pending.hasAccount !== true && pin !== String(form.get("pinAgain") ?? "")) return { error: t.pinsDiffer, startAgain: false };
  if (!withinLimit("pin", addressOf(request), 30, 600_000)) return { error: t.tooFast, startAgain: false };
  const signedIn = await api<SignedIn>("POST", "/v1/auth/pin", { address: addressOf(request), body: { proof: pending.proof, pin } });
  if (signedIn.ok) return signInAccount(request, signedIn.value, pending.label, safeBack(new URL(request.url).searchParams.get("back")));
  const problem = signedIn.problem;
  // The proof is used or too old: the person starts again from the number.
  if (problem.code === "PROOF_INVALID")
    return data({ error: problemMessage(problem.code, lang), startAgain: true }, { headers: { "Set-Cookie": await keepPending(request, null) } });
  return { error: problem.code === "PIN_WRONG" ? t.pinWrong(problem.triesLeft ?? 0) : problemMessage(problem.code, lang), startAgain: false };
}

export default function SignInPin() {
  const { label, hasAccount } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const [params] = useSearchParams();
  const t = useMessages().signIn;
  const back = params.get("back");
  const pinInput = (name: string, label: string, autoComplete: string) => (
    <label className="field">
      <span>{label}</span>
      <input
        className="input code-input"
        name={name}
        type="password"
        inputMode="numeric"
        pattern="[0-9]{6}"
        maxLength={6}
        autoComplete={autoComplete}
        required
      />
    </label>
  );
  return (
    <main>
      <h1>{hasAccount ? t.enterHeading : t.chooseHeading}</h1>
      <p className="muted">{hasAccount ? t.welcomeBack(label) : t.chooseText}</p>
      {result?.error ? (
        <div className="banner danger" role="alert">
          <span>{result.error}</span>
          {result.startAgain ? (
            <>
              {" "}
              <Link to="/sign-in">{t.startAgain}</Link>
            </>
          ) : null}
        </div>
      ) : null}
      <Form method="post" action={`/sign-in/pin${back === null ? "" : `?back=${encodeURIComponent(back)}`}`} className="card">
        {hasAccount ? (
          pinInput("pin", t.pinLabel, "current-password")
        ) : (
          <>
            {pinInput("pin", t.pinNew, "new-password")}
            {pinInput("pinAgain", t.pinAgain, "new-password")}
          </>
        )}
        <button type="submit" className="btn btn-primary btn-block">
          {hasAccount ? t.continue : t.setPin}
        </button>
      </Form>
    </main>
  );
}
