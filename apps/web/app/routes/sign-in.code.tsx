import { Form, Link, type MetaArgs, redirect, useActionData, useLoaderData, useSearchParams } from "react-router";
import { api } from "../lib/api.server.js";
import { problemMessage } from "../lib/format.js";
import { metaMessages, useMessages } from "../lib/lang.js";
import { langOf } from "../lib/lang.server.js";
import { messagesFor } from "../lib/messages.js";
import { addressOf, keepPending, pendingSignIn, requireSameOrigin, safeBack, withinLimit } from "../lib/session.server.js";

/** The second step of signing in: the six-digit code from the SMS proves the number. */

export function meta({ matches }: MetaArgs) {
  return [{ title: metaMessages(matches).signIn.codeHeading }];
}

export async function loader({ request }: { request: Request }) {
  const pending = await pendingSignIn(request);
  if (pending === null) throw redirect("/sign-in");
  return { label: pending.label };
}

export async function action({ request }: { request: Request }) {
  requireSameOrigin(request);
  const lang = langOf(request);
  const t = messagesFor(lang).signIn;
  const pending = await pendingSignIn(request);
  if (pending === null) return redirect("/sign-in");
  const form = await request.formData();
  const back = safeBack(new URL(request.url).searchParams.get("back"));
  const address = addressOf(request);

  if (form.get("intent") === "resend") {
    if (!withinLimit("code", address, 10, 3_600_000)) return { error: t.tooFast };
    const sent = await api<{ readonly challengeId: string }>("POST", "/v1/auth/codes", { address: addressOf(request), body: { phone: pending.phone } });
    if (!sent.ok) return { error: problemMessage(sent.problem.code, lang) };
    return redirect(`/sign-in/code?back=${encodeURIComponent(back)}`, {
      headers: { "Set-Cookie": await keepPending(request, { challengeId: sent.value.challengeId, label: pending.label, phone: pending.phone }) },
    });
  }

  if (!withinLimit("verify", address, 30, 600_000)) return { error: t.tooFast };
  const proven = await api<{ readonly proof: string; readonly hasAccount: boolean }>(
    "POST",
    `/v1/auth/codes/${encodeURIComponent(pending.challengeId)}/verify`,
    { address: addressOf(request), body: { code: String(form.get("code") ?? "").trim() } },
  );
  if (!proven.ok)
    return { error: proven.problem.code === "CODE_WRONG" ? t.codeWrong(proven.problem.triesLeft ?? 0) : problemMessage(proven.problem.code, lang) };
  return redirect(`/sign-in/pin?back=${encodeURIComponent(back)}`, {
    headers: { "Set-Cookie": await keepPending(request, { ...pending, proof: proven.value.proof, hasAccount: proven.value.hasAccount }) },
  });
}

export default function SignInCode() {
  const { label } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const [params] = useSearchParams();
  const t = useMessages().signIn;
  const back = params.get("back");
  const here = `/sign-in/code${back === null ? "" : `?back=${encodeURIComponent(back)}`}`;
  return (
    <main>
      <h1>{t.codeHeading}</h1>
      <p className="muted">{t.codeSent(label)}</p>
      {result?.error ? (
        <div className="banner danger" role="alert">
          <span>{result.error}</span>
        </div>
      ) : null}
      <Form method="post" action={here} className="card">
        <input type="hidden" name="intent" value="verify" />
        <label className="field">
          <span>{t.codeLabel}</span>
          <input className="input code-input" name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required />
        </label>
        <button type="submit" className="btn btn-primary btn-block">
          {t.checkCode}
        </button>
      </Form>
      <Form method="post" action={here}>
        <input type="hidden" name="intent" value="resend" />
        <button type="submit" className="btn btn-block">
          {t.newCode}
        </button>
      </Form>
      <p className="small after-action">
        <Link to={`/sign-in?another=1${back === null ? "" : `&back=${encodeURIComponent(back)}`}`}>{t.anotherNumber}</Link>
      </p>
    </main>
  );
}
