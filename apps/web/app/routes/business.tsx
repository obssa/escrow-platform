import { randomUUID } from "node:crypto";
import { Form, Link, type MetaArgs, redirect, useActionData, useLoaderData, useNavigation, useSearchParams } from "react-router";
import { api } from "../lib/api.server.js";
import type { Membership } from "../lib/business.js";
import { problemMessage } from "../lib/format.js";
import { metaMessages, useMessages } from "../lib/lang.js";
import { langOf } from "../lib/lang.server.js";
import { requireSameOrigin, requireUser, throwIfSignedOut } from "../lib/session.server.js";

/** The organisations the person belongs to, and making one (R3 step 6; ADR 0006). */

export function meta({ matches }: MetaArgs) {
  return [{ title: metaMessages(matches).business.title }];
}

export async function loader({ request }: { request: Request }) {
  const caller = await requireUser(request);
  const found = await api<{ readonly organisations: readonly Membership[] }>("GET", "/v1/orgs", { user: caller });
  if (!found.ok) await throwIfSignedOut(request, found.problem);
  return { organisations: found.ok ? [...found.value.organisations] : [], key: randomUUID() };
}

export async function action({ request }: { request: Request }) {
  requireSameOrigin(request);
  const caller = await requireUser(request);
  const form = await request.formData();
  const made = await api<{ readonly id: string }>("POST", "/v1/orgs", {
    user: caller,
    idempotencyKey: String(form.get("idempotencyKey") ?? ""),
    body: { name: String(form.get("name") ?? "").trim() },
  });
  if (made.ok) return redirect(`/business/${encodeURIComponent(made.value.id)}`);
  await throwIfSignedOut(request, made.problem);
  return { error: problemMessage(made.problem.code, langOf(request)) };
}

export default function Business() {
  const { organisations, key } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  const t = useMessages().business;
  const left = useSearchParams()[0].get("left") === "1";
  return (
    <main>
      <h1>{t.title}</h1>
      <p className="muted">{t.intro}</p>
      {left ? (
        <p className="banner ok" role="status" data-left>
          <span>{t.left}</span>
        </p>
      ) : null}

      <section aria-labelledby="yours-heading">
        <h2 id="yours-heading">{t.yours}</h2>
        {organisations.length === 0 ? (
          <p className="muted">{t.none}</p>
        ) : (
          <ul className="list" data-organisations>
            {organisations.map((org) => (
              <li key={org.id} className="list-row">
                <div>
                  <strong>{org.name}</strong>
                  <div className="small muted">{t.yourRole(t.role[org.role] ?? org.role)}</div>
                </div>
                <Link to={`/business/${org.id}`} className="btn" aria-label={`${t.open}: ${org.name}`}>
                  {t.open}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card after-action" aria-labelledby="create-heading">
        <h2 id="create-heading">{t.createHeading}</h2>
        <p className="muted small">{t.createNote}</p>
        {result?.error ? (
          <p className="banner danger" role="alert">
            <span>{result.error}</span>
          </p>
        ) : null}
        <Form method="post">
          <input type="hidden" name="idempotencyKey" value={key} />
          <label className="field">
            <span>{t.name}</span>
            <input className="input" name="name" required maxLength={100} autoComplete="organization" />
          </label>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {t.create}
          </button>
        </Form>
      </section>
      <p className="after-action">
        <Link to="/business/join">{t.joinLink}</Link>
      </p>
    </main>
  );
}
