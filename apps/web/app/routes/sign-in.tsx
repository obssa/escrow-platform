import { Form, useActionData, useSearchParams } from "react-router";
import { isValidName, requireSameOrigin, safeBack, signIn } from "../lib/session.server.js";

export function meta() {
  return [{ title: "Sign in (test mode)" }];
}

/**
 * Test mode only: a person signs in by choosing a name. Any name is a verified test person.
 * Real sign-in with a passkey or PIN (docs/04) replaces this before live mode.
 */
export async function action({ request }: { request: Request }) {
  requireSameOrigin(request);
  const form = await request.formData();
  const name = String(form.get("name") ?? "").trim();
  if (!isValidName(name)) return { error: "Use 1 to 100 letters, numbers, hyphens or underscores." };
  return signIn(request, name, safeBack(new URL(request.url).searchParams.get("back")));
}

export default function SignIn() {
  const result = useActionData<typeof action>();
  const [params] = useSearchParams();
  const back = params.get("back");
  return (
    <main>
      <h1>Sign in</h1>
      <div className="banner warn">
        <span>Test mode. Choose any name; nothing is checked and no real money can move. Use a second name in another browser to play the other side.</span>
      </div>
      <Form method="post" action={back === null ? "/sign-in" : `/sign-in?back=${encodeURIComponent(back)}`} className="card">
        <label className="field">
          <span>Your name</span>
          <input className="input" name="name" autoComplete="username" required aria-describedby={result?.error ? "name-error" : undefined} />
          {result?.error ? (
            <small id="name-error" role="alert">
              {result.error}
            </small>
          ) : null}
        </label>
        <button type="submit" className="btn btn-primary btn-block">
          Sign in
        </button>
      </Form>
    </main>
  );
}
