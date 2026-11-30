import { Form, type MetaArgs, useActionData, useSearchParams } from "react-router";
import { metaMessages, useMessages } from "../lib/lang.js";
import { langOf } from "../lib/lang.server.js";
import { messagesFor } from "../lib/messages.js";
import { isValidName, requireSameOrigin, safeBack, signIn } from "../lib/session.server.js";

export function meta({ matches }: MetaArgs) {
  return [{ title: metaMessages(matches).signIn.title }];
}

/**
 * Test mode only: a person signs in by choosing a name. Any name is a verified test person.
 * Real sign-in with a passkey or PIN (docs/04) replaces this before live mode.
 */
export async function action({ request }: { request: Request }) {
  requireSameOrigin(request);
  const form = await request.formData();
  const name = String(form.get("name") ?? "").trim();
  if (!isValidName(name)) return { error: messagesFor(langOf(request)).signIn.badName };
  return signIn(request, name, safeBack(new URL(request.url).searchParams.get("back")));
}

export default function SignIn() {
  const result = useActionData<typeof action>();
  const [params] = useSearchParams();
  const back = params.get("back");
  const t = useMessages().signIn;
  return (
    <main>
      <h1>{t.heading}</h1>
      <div className="banner warn">
        <span>{t.testNote}</span>
      </div>
      <Form method="post" action={back === null ? "/sign-in" : `/sign-in?back=${encodeURIComponent(back)}`} className="card">
        <label className="field">
          <span>{t.yourName}</span>
          <input className="input" name="name" autoComplete="username" required aria-describedby={result?.error ? "name-error" : undefined} />
          {result?.error ? (
            <small id="name-error" role="alert">
              {result.error}
            </small>
          ) : null}
        </label>
        <button type="submit" className="btn btn-primary btn-block">
          {t.submit}
        </button>
      </Form>
    </main>
  );
}
