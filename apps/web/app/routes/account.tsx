import { randomUUID } from "node:crypto";
import { browserSupportsWebAuthn, type PublicKeyCredentialCreationOptionsJSON, startRegistration } from "@simplewebauthn/browser";
import { useEffect, useState } from "react";
import { Form, type MetaArgs, useActionData, useFetcher, useLoaderData } from "react-router";
import { api } from "../lib/api.server.js";
import { problemMessage, whenText } from "../lib/format.js";
import { metaMessages, useLang, useMessages } from "../lib/lang.js";
import { langOf } from "../lib/lang.server.js";
import { messagesFor } from "../lib/messages.js";
import { requireSameOrigin, requireUser, throwIfSignedOut } from "../lib/session.server.js";

/**
 * The person's account (docs/adr/0005-sign-in.md): their passkeys. Adding one asks for the PIN first (step-up), then
 * the device makes the key with the fingerprint, face or screen lock; only its public part comes back. Removing one
 * asks for the PIN too. And their Telegram (docs/adr/0008-telegram.md): a one-use link that opens the bot, and unlinking.
 */

export function meta({ matches }: MetaArgs) {
  return [{ title: metaMessages(matches).account.title }];
}

type Passkey = { readonly id: string; readonly createdAt: number; readonly lastUsedAt: number; readonly backedUp: boolean };

type TelegramLink = { readonly linked: boolean; readonly linkedAt: number | null };

export async function loader({ request }: { request: Request }) {
  const caller = await requireUser(request);
  const link = await api<TelegramLink>("GET", "/v1/telegram/link", { user: caller });
  if (!link.ok) await throwIfSignedOut(request, link.problem);
  // A fresh key for each form shown: sending the same form twice does it once.
  const telegram = { ...(link.ok ? link.value : { linked: false, linkedAt: null }), key: randomUUID() };
  if (caller.kind !== "account") return { real: false, passkeys: [] as Passkey[], telegram };
  const found = await api<{ readonly passkeys: readonly Passkey[] }>("GET", "/v1/auth/passkeys", { user: caller });
  if (!found.ok) await throwIfSignedOut(request, found.problem);
  return { real: true, passkeys: found.ok ? [...found.value.passkeys] : [], telegram };
}

type ActionResult =
  | { readonly error: string }
  | { readonly telegramUrl: string; readonly expiresAt: number }
  | { readonly done: string }
  | { readonly challengeId: string; readonly options: PublicKeyCredentialCreationOptionsJSON };

export async function action({ request }: { request: Request }): Promise<ActionResult> {
  requireSameOrigin(request);
  const caller = await requireUser(request);
  const lang = langOf(request);
  const t = messagesFor(lang);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");
  const refused = async (problem: { readonly status: number; readonly code: string; readonly triesLeft?: number }) => {
    await throwIfSignedOut(request, problem);
    return { error: problem.code === "PIN_WRONG" ? t.signIn.pinWrong(problem.triesLeft ?? 0) : problemMessage(problem.code, lang) };
  };

  // Telegram: for anyone signed in. It never moves money, so no PIN.
  const idempotencyKey = String(form.get("idempotencyKey") ?? "");
  if (intent === "telegram-link") {
    const made = await api<{ readonly url: string | null; readonly expiresAt: number }>("POST", "/v1/telegram/link-code", { user: caller, idempotencyKey });
    if (!made.ok) return refused(made.problem);
    // Sent twice: the link was shown the first time only.
    return made.value.url === null ? { error: t.account.telegram.askAgain } : { telegramUrl: made.value.url, expiresAt: made.value.expiresAt };
  }
  if (intent === "telegram-unlink") {
    const gone = await api("POST", "/v1/telegram/unlink", { user: caller, idempotencyKey });
    return gone.ok ? { done: t.account.telegram.unlinked } : refused(gone.problem);
  }

  if (caller.kind !== "account") return { error: t.account.testOnly };

  // Adding and removing change how the person signs in: the PIN first.
  if (intent === "options" || intent === "remove") {
    const stepped = await api("POST", "/v1/auth/step-up", { user: caller, body: { pin: String(form.get("pin") ?? "") } });
    if (!stepped.ok) return refused(stepped.problem);
  }
  if (intent === "options") {
    const options = await api<{ readonly challengeId: string; readonly options: PublicKeyCredentialCreationOptionsJSON }>("POST", "/v1/auth/passkeys/options", {
      user: caller,
    });
    return options.ok ? options.value : refused(options.problem);
  }
  if (intent === "add") {
    let response: unknown;
    try {
      response = JSON.parse(String(form.get("response") ?? ""));
    } catch {
      return { error: t.account.cancelled };
    }
    const added = await api("POST", "/v1/auth/passkeys", { user: caller, body: { challengeId: String(form.get("challengeId") ?? ""), response } });
    return added.ok ? { done: t.account.addedDone } : refused(added.problem);
  }
  if (intent === "remove") {
    const removed = await api("POST", `/v1/auth/passkeys/${encodeURIComponent(String(form.get("id") ?? ""))}/remove`, { user: caller });
    return removed.ok ? { done: t.account.removed } : refused(removed.problem);
  }
  return { error: t.deal.errors.notAvailable };
}

function PinField({ label }: { readonly label: string }) {
  return (
    <label className="field">
      <span>{label}</span>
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
  );
}

/** Adding a passkey: the PIN goes to this server, which answers with what the device needs; the device then makes the key. */
function AddPasskey() {
  const t = useMessages();
  const options = useFetcher<typeof action>();
  const add = useFetcher<typeof action>();
  const [supported, setSupported] = useState<boolean | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => setSupported(browserSupportsWebAuthn()), []);
  useEffect(() => {
    const data = options.data;
    if (data === undefined || !("options" in data)) return;
    setProblem(null);
    startRegistration({ optionsJSON: data.options as unknown as PublicKeyCredentialCreationOptionsJSON })
      .then((response) => add.submit({ intent: "add", challengeId: data.challengeId, response: JSON.stringify(response) }, { method: "post" }))
      .catch(() => setProblem(t.account.cancelled));
    // Only when new options arrive.
  }, [options.data]);
  const answer = add.data ?? options.data;
  const message = problem ?? (answer !== undefined && "error" in answer ? answer.error : null);
  const done = add.data !== undefined && "done" in add.data ? add.data.done : null;
  if (supported === null) return <p className="muted">{t.account.needsScript}</p>;
  if (!supported) return <p className="muted">{t.account.notSupported}</p>;
  return (
    <options.Form method="post">
      <input type="hidden" name="intent" value="options" />
      {message ? (
        <div className="banner danger" role="alert">
          <span>{message}</span>
        </div>
      ) : null}
      {done ? (
        <div className="banner" role="status">
          <span>{done}</span>
        </div>
      ) : null}
      <PinField label={t.signIn.confirmPin} />
      <button type="submit" className="btn btn-primary btn-block" disabled={options.state !== "idle" || add.state !== "idle"}>
        {options.state !== "idle" || add.state !== "idle" ? t.account.adding : t.account.add}
      </button>
    </options.Form>
  );
}

/** Telegram: linked since when, or a one-use link that opens the bot. */
function Telegram({
  telegram,
  opened,
}: {
  readonly telegram: TelegramLink & { readonly key: string };
  readonly opened: { readonly telegramUrl: string; readonly expiresAt: number } | null;
}) {
  const lang = useLang();
  const t = useMessages();
  return (
    <section className="card" aria-labelledby="telegram-heading">
      <h2 id="telegram-heading">{t.account.telegram.heading}</h2>
      <p className="muted">{t.account.telegram.text}</p>
      {telegram.linked && telegram.linkedAt !== null ? (
        <>
          <p data-telegram="linked">{t.account.telegram.linkedSince(whenText(telegram.linkedAt, lang))}</p>
          <Form method="post" replace>
            <input type="hidden" name="intent" value="telegram-unlink" />
            <input type="hidden" name="idempotencyKey" value={telegram.key} />
            <button type="submit" className="btn">
              {t.account.telegram.unlink}
            </button>
          </Form>
        </>
      ) : opened !== null ? (
        <>
          <a className="btn btn-primary btn-block" href={opened.telegramUrl} target="_blank" rel="noopener noreferrer" data-telegram="open">
            {t.account.telegram.open}
          </a>
          <p className="muted">{t.account.telegram.once(whenText(opened.expiresAt, lang))}</p>
        </>
      ) : (
        <Form method="post" replace>
          <p data-telegram="unlinked">{t.account.telegram.notLinked}</p>
          <input type="hidden" name="intent" value="telegram-link" />
          <input type="hidden" name="idempotencyKey" value={telegram.key} />
          <button type="submit" className="btn btn-primary btn-block">
            {t.account.telegram.link}
          </button>
        </Form>
      )}
    </section>
  );
}

export default function Account() {
  const { real, passkeys, telegram } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const lang = useLang();
  const t = useMessages();
  const opened = result !== undefined && "telegramUrl" in result ? result : null;
  const banners = (
    <>
      {result !== undefined && "done" in result ? (
        <div className="banner" role="status">
          <span>{result.done}</span>
        </div>
      ) : null}
      {result !== undefined && "error" in result ? (
        <div className="banner danger" role="alert">
          <span>{result.error}</span>
        </div>
      ) : null}
    </>
  );
  if (!real)
    return (
      <main>
        <h1>{t.account.title}</h1>
        {banners}
        <p className="muted">{t.account.testOnly}</p>
        <Telegram telegram={telegram} opened={opened} />
      </main>
    );
  return (
    <main>
      <h1>{t.account.title}</h1>
      {result !== undefined && "done" in result ? (
        <div className="banner" role="status">
          <span>{result.done}</span>
        </div>
      ) : null}
      {result !== undefined && "error" in result ? (
        <div className="banner danger" role="alert">
          <span>{result.error}</span>
        </div>
      ) : null}
      <section className="card" aria-labelledby="passkeys-heading">
        <h2 id="passkeys-heading">{t.account.passkeysHeading}</h2>
        <p className="muted">{t.account.passkeysText}</p>
        {passkeys.length === 0 ? <p>{t.account.none}</p> : null}
        <ul className="points">
          {passkeys.map((passkey) => (
            <li key={passkey.id} data-passkey={passkey.id}>
              <div className="title">{t.account.added(whenText(passkey.createdAt, lang))}</div>
              <p className="detail">
                {t.account.lastUsed(whenText(passkey.lastUsedAt, lang))}
                {passkey.backedUp ? ` · ${t.account.synced}` : ""}
              </p>
              <Form method="post" replace>
                <input type="hidden" name="intent" value="remove" />
                <input type="hidden" name="id" value={passkey.id} />
                <PinField label={t.signIn.confirmPin} />
                <button type="submit" className="btn">
                  {t.account.remove}
                </button>
              </Form>
            </li>
          ))}
        </ul>
      </section>
      <section className="card" aria-labelledby="add-heading">
        <h2 id="add-heading">{t.account.addHeading}</h2>
        <AddPasskey />
      </section>
      <Telegram telegram={telegram} opened={opened} />
    </main>
  );
}
