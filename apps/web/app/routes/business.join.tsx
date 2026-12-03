import { randomUUID } from "node:crypto";
import { useEffect, useRef } from "react";
import { Form, type MetaArgs, redirect, useActionData, useLoaderData, useNavigation } from "react-router";
import { api } from "../lib/api.server.js";
import { problemMessage } from "../lib/format.js";
import { metaMessages, useMessages } from "../lib/lang.js";
import { langOf } from "../lib/lang.server.js";
import { messagesFor } from "../lib/messages.js";
import { requireSameOrigin, requireUser, throwIfSignedOut } from "../lib/session.server.js";
import { inviteOf } from "../lib/team.js";

/**
 * Joining an organisation with an invitation (ADR 0006): the person signs in as themselves and accepts it. The join
 * link carries the invitation after `#`, which the browser never sends: this page copies it into the form, and with
 * JavaScript off the person pastes it.
 */

export function meta({ matches }: MetaArgs) {
  return [{ title: metaMessages(matches).business.join.title }];
}

export async function loader({ request }: { request: Request }) {
  await requireUser(request);
  return { key: randomUUID() };
}

export async function action({ request }: { request: Request }) {
  requireSameOrigin(request);
  const caller = await requireUser(request);
  const lang = langOf(request);
  const form = await request.formData();
  const invite = inviteOf(String(form.get("invite") ?? ""));
  if (invite === null) return { error: messagesFor(lang).business.join.badInvite };
  const joined = await api<{ readonly organisationId: string }>("POST", "/v1/orgs/join", {
    user: caller,
    idempotencyKey: String(form.get("idempotencyKey") ?? ""),
    body: { invite },
  });
  if (joined.ok) return redirect(`/business/${encodeURIComponent(joined.value.organisationId)}`);
  await throwIfSignedOut(request, joined.problem);
  return { error: problemMessage(joined.problem.code, lang) };
}

export default function Join() {
  const { key } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  const t = useMessages().business.join;
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // The invitation from the link's `#` part, then off the address bar, so it is not left in the history. A link opened
    // while this page is already open changes only the `#` part: the page is not loaded again, so it listens for that.
    // What the person typed is kept on the first load; a link opened afterwards is the newer choice.
    const take = (fromNewLink: boolean) => {
      const fromLink = inviteOf(window.location.hash.slice(1));
      if (fromLink !== null && field.current !== null && (fromNewLink || field.current.value === "")) field.current.value = fromLink;
      if (window.location.hash !== "") window.history.replaceState(window.history.state, "", window.location.pathname);
    };
    take(false);
    const onHash = () => take(true);
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  return (
    <main>
      <h1>{t.title}</h1>
      <p className="muted">{t.intro}</p>
      {result?.error ? (
        <div className="banner danger" role="alert">
          <span>{result.error}</span>
        </div>
      ) : null}
      <Form method="post" className="card" aria-busy={busy}>
        <input type="hidden" name="idempotencyKey" value={key} />
        <label className="field">
          <span>{t.invite}</span>
          <input ref={field} className="input" name="invite" required autoComplete="off" spellCheck={false} />
          <small>{t.inviteHint}</small>
        </label>
        <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
          {t.join}
        </button>
      </Form>
    </main>
  );
}
