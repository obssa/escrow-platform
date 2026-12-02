import { randomUUID } from "node:crypto";
import { CATEGORIES } from "@escrow/domain";
import { data, Form, Link, type MetaArgs, redirect, useActionData, useLoaderData, useNavigation, useOutletContext, useSearchParams } from "react-router";
import { api } from "../lib/api.server.js";
import { mayAct } from "../lib/business.js";
import { membershipOf, stepUp, termsProblemLines } from "../lib/business.server.js";
import { metaMessages, useMessages } from "../lib/lang.js";
import { langOf } from "../lib/lang.server.js";
import { categoryOf, linkLimitsOf, linkTermsOf, type OrgLink } from "../lib/link-form.js";
import { ConfirmPin, LinkTermsFields } from "../lib/link-terms-fields.js";
import { messagesFor } from "../lib/messages.js";
import { requireSameOrigin, requireUser, throwIfSignedOut } from "../lib/session.server.js";
import type { OrgOutlet } from "./business.org.js";

/**
 * Making a payment link (ADR 0006, section 3): the organisation writes its terms once and accepts them for every deal
 * made from the link. An owner or admin only, and the PIN again (docs/04: step-up), since it commits the organisation.
 */

export function meta({ matches }: MetaArgs) {
  return [{ title: metaMessages(matches).business.links.newTitle }];
}

export async function loader({ request, params }: { request: Request; params: { org?: string } }) {
  const caller = await requireUser(request);
  const org = await membershipOf(request, caller, params.org ?? "");
  // Someone who may not make links is not shown the form: the API would refuse it.
  if (!mayAct(org.role)) throw data("Not found", { status: 404 });
  // A new key each time the form is shown. Sending the same form twice makes one link.
  return { key: randomUUID(), usesPin: caller.kind === "account" };
}

export async function action({ request, params }: { request: Request; params: { org?: string } }) {
  requireSameOrigin(request);
  const caller = await requireUser(request);
  const lang = langOf(request);
  const t = messagesFor(lang).business.links;
  const org = await membershipOf(request, caller, params.org ?? "");
  const form = await request.formData();
  const get = (name: string): string => String(form.get(name) ?? "").trim();
  const terms = linkTermsOf(get);
  const limits = linkLimitsOf(get, Date.now());
  const problems = [...(terms.ok ? [] : terms.problems), ...(limits.ok ? [] : limits.problems)];
  if (!terms.ok || !limits.ok) return { errors: [t.fix, ...problems.map((problem) => t.problems[problem])] };

  const refused = await stepUp(request, caller, form, lang);
  if (refused !== null) return { errors: [refused] };
  const made = await api<OrgLink>("POST", `/v1/orgs/${org.id}/links`, {
    user: caller,
    idempotencyKey: get("idempotencyKey"),
    body: { terms: terms.value, maxDeals: limits.value.maxDeals, endsAt: limits.value.endsAt },
  });
  if (made.ok) return redirect(`/business/${org.id}/links/${encodeURIComponent(made.value.id)}`);
  await throwIfSignedOut(request, made.problem);
  return { errors: termsProblemLines(made.problem, lang) };
}

export default function NewLink() {
  const { key, usesPin } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const { org } = useOutletContext<OrgOutlet>();
  const busy = useNavigation().state !== "idle";
  const [params] = useSearchParams();
  const all = useMessages();
  const t = all.business.links;
  const category = categoryOf(params.get("category"));

  return (
    <>
      <h2>{t.newTitle}</h2>
      <p className="muted">{t.newIntro}</p>

      <Form method="get" className="card" aria-label={all.newDeal.kindLegend}>
        <label className="field">
          <span>{all.newDeal.kindQuestion}</span>
          <select name="category" defaultValue={category}>
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {all.terms.category[c]}
              </option>
            ))}
          </select>
          <small>{all.newDeal.kindHint}</small>
        </label>
        <button type="submit" className="btn">
          {all.newDeal.useKind}
        </button>
      </Form>

      {result?.errors && result.errors.length > 0 ? (
        <div className="banner danger" role="alert">
          <div>
            <strong>{result.errors[0]}</strong>
            {result.errors.length > 1 ? (
              <ul>
                {result.errors.slice(1).map((e) => (
                  <li key={e}>{e}</li>
                ))}
              </ul>
            ) : null}
          </div>
        </div>
      ) : null}

      <Form method="post" className="card" aria-busy={busy}>
        <input type="hidden" name="idempotencyKey" value={key} />
        <LinkTermsFields category={category} />

        <fieldset>
          <legend>{t.limitsLegend}</legend>
          <div className="row">
            <label className="field">
              <span>{t.maxDeals}</span>
              <input className="input" name="maxDeals" inputMode="numeric" pattern="[0-9]*" maxLength={6} />
              <small>{t.maxDealsHint}</small>
            </label>
            <label className="field">
              <span>{t.endsOn}</span>
              <input className="input" type="date" name="endsOn" />
              <small>{t.endsOnHint}</small>
            </label>
          </div>
        </fieldset>

        {usesPin ? <ConfirmPin /> : null}
        <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
          {t.create}
        </button>
        <p className="small muted after-action">{t.createNote(org.name)}</p>
      </Form>
      <p>
        <Link to={`/business/${org.id}/links`}>{t.back}</Link>
      </p>
    </>
  );
}
