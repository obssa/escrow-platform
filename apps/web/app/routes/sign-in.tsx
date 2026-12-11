import { browserSupportsWebAuthn, startAuthentication } from "@simplewebauthn/browser";
import { useEffect, useState } from "react";
import { data, Form, Link, type MetaArgs, redirect, useActionData, useFetcher, useLoaderData, useSearchParams } from "react-router";
import { api } from "../lib/api.server.js";
import { webConfig } from "../lib/config.server.js";
import { problemMessage } from "../lib/format.js";
import { metaMessages, useMessages } from "../lib/lang.js";
import { langOf } from "../lib/lang.server.js";
import { messagesFor } from "../lib/messages.js";
import { normalizePhone } from "../lib/phone.js";
import {
  addressOf,
  currentCaller,
  forgetDevice,
  isValidName,
  keepPending,
  phoneLabel,
  requireSameOrigin,
  safeBack,
  signIn,
  signInAccount,
  trustedDevice,
  withinLimit,
} from "../lib/session.server.js";

/**
 * Signing in (docs/adr/0005-sign-in.md). On a trusted device, the PIN alone; otherwise the phone number, then the SMS
 * code (sign-in/code), then the PIN (sign-in/pin). In test mode a person may also sign in by any name.
 */

export function meta({ matches }: MetaArgs) {
  return [{ title: metaMessages(matches).signIn.title }];
}

export async function loader({ request }: { request: Request }) {
  const device = await trustedDevice(request);
  const another = new URL(request.url).searchParams.get("another") === "1";
  return { device: device === null || another ? null : device.label, sandbox: webConfig().insecureLocalSandbox };
}

const HOUR = 3_600_000;
const TEN_MINUTES = 600_000;

type SignedIn = { readonly accountId: string; readonly session: string; readonly device: string | null };

export async function action({ request }: { request: Request }) {
  requireSameOrigin(request);
  const lang = langOf(request);
  const t = messagesFor(lang).signIn;
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "test");
  const url = new URL(request.url);
  const back = safeBack(url.searchParams.get("back"));
  const address = addressOf(request);

  if (intent === "phone") {
    const phone = normalizePhone(String(form.get("phone") ?? ""));
    if (phone === null) return { error: problemMessage("INVALID_PHONE", lang) };
    if (!withinLimit("code", address, 10, HOUR)) return { error: t.tooFast };
    const sent = await api<{ readonly challengeId: string }>("POST", "/v1/auth/codes", { address: addressOf(request), body: { phone } });
    if (!sent.ok) return { error: problemMessage(sent.problem.code, lang) };
    const cookie = await keepPending(request, { challengeId: sent.value.challengeId, label: phoneLabel(phone), phone });
    return redirect(`/sign-in/code?back=${encodeURIComponent(back)}`, { headers: { "Set-Cookie": cookie } });
  }

  if (intent === "device") {
    const device = await trustedDevice(request);
    if (device === null) return { error: t.deviceForgotten };
    if (!withinLimit("pin", address, 30, TEN_MINUTES)) return { error: t.tooFast };
    const signedIn = await api<SignedIn>("POST", "/v1/auth/device", {
      address: addressOf(request),
      body: { device: device.token, pin: String(form.get("pin") ?? "") },
    });
    if (signedIn.ok) return signInAccount(request, signedIn.value, device.label, back);
    const problem = signedIn.problem;
    if (problem.code === "DEVICE_UNKNOWN") return data({ error: t.deviceForgotten }, { headers: { "Set-Cookie": await forgetDevice() } });
    return { error: problem.code === "PIN_WRONG" ? t.pinWrong(problem.triesLeft ?? 0) : problemMessage(problem.code, lang) };
  }

  // The local sandbox only: any name is a verified test person. A real session open here is ended at the API first.
  if (!webConfig().insecureLocalSandbox) return { error: t.badName };
  const name = String(form.get("name") ?? "").trim();
  if (!isValidName(name)) return { error: t.badName };
  const caller = await currentCaller(request);
  if (caller?.kind === "account") await api("POST", "/v1/auth/sign-out", { user: caller });
  return signIn(request, name, back);
}

/**
 * Signing in with a passkey: shown only where the browser can use one, once the page's script runs. The challenge
 * comes from this server, the device signs it, and this server's answer signs the person in and goes on.
 */
function PasskeySignIn({ back }: { readonly back: string | null }) {
  const t = useMessages().signIn;
  const options = useFetcher<{
    readonly error?: string;
    readonly challengeId?: string;
    readonly options?: Parameters<typeof startAuthentication>[0]["optionsJSON"];
  }>();
  const verify = useFetcher<{ readonly error?: string }>();
  const [supported, setSupported] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const action = `/sign-in/passkey${back === null ? "" : `?back=${encodeURIComponent(back)}`}`;
  useEffect(() => setSupported(browserSupportsWebAuthn()), []);
  useEffect(() => {
    const data = options.data;
    if (data?.options === undefined || data.challengeId === undefined) return;
    const challengeId = data.challengeId;
    setProblem(null);
    startAuthentication({ optionsJSON: data.options })
      .then((response) => verify.submit({ intent: "verify", challengeId, response: JSON.stringify(response) }, { method: "post", action }))
      .catch(() => setProblem(t.passkeyCancelled));
    // Only when new options arrive.
  }, [options.data]);
  if (!supported) return null;
  const message = problem ?? verify.data?.error ?? options.data?.error ?? null;
  return (
    <section className="card" aria-labelledby="passkey-heading">
      {message ? (
        <div className="banner danger" role="alert">
          <span>{message}</span>
        </div>
      ) : null}
      <button
        id="passkey-heading"
        type="button"
        className="btn btn-primary btn-block"
        disabled={options.state !== "idle" || verify.state !== "idle"}
        onClick={() => options.submit({ intent: "options" }, { method: "post", action })}
      >
        {t.passkey}
      </button>
    </section>
  );
}

export default function SignIn() {
  const { device, sandbox } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const [params] = useSearchParams();
  const t = useMessages().signIn;
  const back = params.get("back");
  const here = (extra = "") => `/sign-in?${back === null ? "" : `back=${encodeURIComponent(back)}`}${extra}`;
  const error = result && "error" in result ? result.error : null;
  return (
    <main>
      <h1>{t.heading}</h1>
      <PasskeySignIn back={back} />
      {error ? (
        <div className="banner danger" role="alert">
          <span>{error}</span>
        </div>
      ) : null}

      {device !== null ? (
        <Form method="post" action={here()} className="card">
          <h2>{t.welcomeBack(device)}</h2>
          <input type="hidden" name="intent" value="device" />
          <label className="field">
            <span>{t.pinLabel}</span>
            <input
              className="input code-input"
              name="pin"
              type="password"
              inputMode="numeric"
              pattern="[0-9]{6}"
              maxLength={6}
              autoComplete="current-password"
              required
            />
          </label>
          <button type="submit" className="btn btn-primary btn-block">
            {t.continue}
          </button>
          <p className="small after-action">
            <Link to={here("&another=1")}>{t.anotherNumber}</Link>
          </p>
        </Form>
      ) : (
        <Form method="post" action={here()} className="card">
          <h2>{t.phoneHeading}</h2>
          <input type="hidden" name="intent" value="phone" />
          <label className="field">
            <span>{t.phoneLabel}</span>
            <input className="input" name="phone" type="tel" inputMode="tel" autoComplete="tel" required />
            <small>{t.phoneHint}</small>
          </label>
          <button type="submit" className="btn btn-primary btn-block">
            {t.sendCode}
          </button>
        </Form>
      )}

      {sandbox ? (
        <Form method="post" action={here()} className="card">
          <h2>{t.testHeading}</h2>
          <p className="small muted">{t.testNote}</p>
          <input type="hidden" name="intent" value="test" />
          <label className="field">
            <span>{t.yourName}</span>
            <input className="input" name="name" autoComplete="username" required />
          </label>
          <button type="submit" className="btn btn-block">
            {t.submit}
          </button>
        </Form>
      ) : null}
    </main>
  );
}
