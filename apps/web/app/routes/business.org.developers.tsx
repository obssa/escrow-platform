import { randomUUID } from "node:crypto";
import { data, Form, Link, type MetaArgs, redirect, useActionData, useLoaderData, useNavigation, useOutletContext, useSearchParams } from "react-router";
import { api } from "../lib/api.server.js";
import { membershipOf, stepUp } from "../lib/business.server.js";
import {
  API_SCOPES,
  type ApiKey,
  chosen,
  ENTITY_ID,
  type Endpoint,
  keyLabel,
  mayManageKeys,
  PAGE_AFTER,
  scopesGivable,
  WEBHOOK_EVENTS,
} from "../lib/developers.js";
import { problemMessage, whenText } from "../lib/format.js";
import { metaMessages, useLang, useMessages } from "../lib/lang.js";
import { langOf } from "../lib/lang.server.js";
import { ConfirmPin } from "../lib/link-terms-fields.js";
import { messagesFor } from "../lib/messages.js";
import { requireSameOrigin, requireUser, throwIfSignedOut } from "../lib/session.server.js";
import type { OrgOutlet } from "./business.org.js";

/**
 * An organisation's developer settings (R4 step 5; docs/adr/0007-developer-platform.md): its API keys and its webhook
 * endpoints. For owners, admins and developers. A key or a secret is shown once, here, just after it is made; making a
 * key, adding an endpoint and rotating its secret ask for the PIN again.
 */

export function meta({ matches }: MetaArgs) {
  return [{ title: metaMessages(matches).business.tabs.developers }];
}

async function settingsOf(request: Request, orgId: string) {
  const caller = await requireUser(request);
  const org = await membershipOf(request, caller, orgId);
  // Someone who may not manage keys is not shown the page: the API would refuse it.
  if (!mayManageKeys(org.role)) throw data("Not found", { status: 404 });
  return { caller, org };
}

export async function loader({ request, params }: { request: Request; params: { org?: string } }) {
  const { caller, org } = await settingsOf(request, params.org ?? "");
  const lang = langOf(request);
  // Each list a page at a time, older ones on request: a key or address past the first fifty can still be revoked.
  const asked = new URL(request.url).searchParams;
  const place = (name: string) => {
    const value = asked.get(name);
    return value !== null && PAGE_AFTER.test(value) ? value : null;
  };
  const keysAfter = place("keysAfter");
  const hooksAfter = place("hooksAfter");
  const after = (value: string | null) => (value === null ? "" : `?${new URLSearchParams({ after: value }).toString()}`);
  const [keys, endpoints] = await Promise.all([
    api<{ readonly keys: readonly ApiKey[]; readonly next: string | null }>("GET", `/v1/orgs/${org.id}/keys${after(keysAfter)}`, { user: caller }),
    api<{ readonly endpoints: readonly Endpoint[]; readonly next: string | null }>("GET", `/v1/orgs/${org.id}/webhooks${after(hooksAfter)}`, {
      user: caller,
    }),
  ]);
  for (const answer of [keys, endpoints]) {
    if (!answer.ok) {
      await throwIfSignedOut(request, answer.problem);
      throw data(problemMessage(answer.problem.code, lang), { status: answer.problem.status });
    }
  }
  return {
    keys: keys.ok ? keys.value.keys : [],
    keysNext: keys.ok ? keys.value.next : null,
    keysAfter,
    endpoints: endpoints.ok ? endpoints.value.endpoints : [],
    hooksNext: endpoints.ok ? endpoints.value.next : null,
    hooksAfter,
    givable: scopesGivable(org.role),
    key: randomUUID(),
    usesPin: caller.kind === "account",
  };
}

type ActionResult = {
  readonly error?: string;
  readonly madeKey?: { readonly key: string; readonly view: ApiKey };
  readonly secret?: { readonly value: string; readonly url: string };
};

export async function action({ request, params }: { request: Request; params: { org?: string } }): Promise<ActionResult | Response> {
  requireSameOrigin(request);
  const { caller, org } = await settingsOf(request, params.org ?? "");
  const lang = langOf(request);
  const t = messagesFor(lang).business.developers;
  const form = await request.formData();
  const get = (name: string): string => String(form.get(name) ?? "").trim();
  const intent = get("intent");
  const idempotencyKey = get("idempotencyKey");
  const here = `/business/${org.id}/developers`;
  const refusal = async (problem: { readonly status: number; readonly code: string; readonly reason?: string }) => {
    await throwIfSignedOut(request, problem);
    // Why an address was refused, when the API says.
    const why = problem.code === "WEBHOOK_ADDRESS_REFUSED" && problem.reason !== undefined ? t.addressReason[problem.reason] : undefined;
    return { error: why === undefined ? problemMessage(problem.code, lang) : `${problemMessage(problem.code, lang)} ${why}` };
  };

  if (intent === "revokeKey" || intent === "disableHook") {
    const id = get("id");
    if (!ENTITY_ID.test(id)) return { error: messagesFor(lang).newDeal.checkForm };
    const path = intent === "revokeKey" ? `/v1/orgs/${org.id}/keys/${id}/revoke` : `/v1/orgs/${org.id}/webhooks/${id}/disable`;
    const done = await api("POST", path, { user: caller, idempotencyKey });
    return done.ok ? redirect(`${here}?done=${intent === "revokeKey" ? "revoked" : "disabled"}`) : refusal(done.problem);
  }
  if (intent !== "makeKey" && intent !== "addHook" && intent !== "rotateHook") return { error: messagesFor(lang).newDeal.checkForm };

  const scopes = chosen(form.getAll("scope"), API_SCOPES);
  const events = chosen(form.getAll("event"), WEBHOOK_EVENTS);
  const name = get("name");
  const url = get("url");
  const id = get("id");
  if (intent === "makeKey" && (name === "" || scopes.length === 0)) return { error: t.keyFormProblem };
  if (intent === "addHook" && (url === "" || events.length === 0)) return { error: t.hookFormProblem };
  if (intent === "rotateHook" && !ENTITY_ID.test(id)) return { error: messagesFor(lang).newDeal.checkForm };
  const refused = await stepUp(request, caller, form, lang);
  if (refused !== null) return { error: refused };

  if (intent === "makeKey") {
    const made = await api<{ readonly key: string | null; readonly view: ApiKey }>("POST", `/v1/orgs/${org.id}/keys`, {
      user: caller,
      idempotencyKey,
      body: { name, scopes },
    });
    if (!made.ok) return refusal(made.problem);
    // Shown once: a repeat of the same request is told to revoke it and make another.
    if (made.value.key === null) return { error: t.shownOnce };
    return { madeKey: { key: made.value.key, view: made.value.view } };
  }
  const path = intent === "addHook" ? `/v1/orgs/${org.id}/webhooks` : `/v1/orgs/${org.id}/webhooks/${id}/rotate-secret`;
  const made = await api<{ readonly secret: string | null; readonly endpoint: Endpoint }>("POST", path, {
    user: caller,
    idempotencyKey,
    ...(intent === "addHook" ? { body: { url, events } } : {}),
  });
  if (!made.ok) return refusal(made.problem);
  if (made.value.secret === null) return { error: t.shownOnce };
  return { secret: { value: made.value.secret, url: made.value.endpoint.url } };
}

const DONE = ["revoked", "disabled"] as const;

export default function Developers() {
  const { keys, keysNext, keysAfter, endpoints, hooksNext, hooksAfter, givable, key, usesPin } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const { org } = useOutletContext<OrgOutlet>();
  const busy = useNavigation().state !== "idle";
  const [params] = useSearchParams();
  const lang = useLang();
  const t = useMessages().business.developers;
  const done = DONE.find((each) => each === params.get("done"));
  const here = `/business/${org.id}/developers`;

  return (
    <>
      <h2>{t.title}</h2>
      <p className="muted">{t.intro}</p>
      {done !== undefined ? (
        <p className="banner ok" role="status" data-done={done}>
          <span>{t.done[done]}</span>
        </p>
      ) : null}
      {result?.error ? (
        <div className="banner danger" role="alert">
          <span>{result.error}</span>
        </div>
      ) : null}
      {result?.madeKey ? (
        <section className="card" aria-labelledby="key-made-heading" data-key-made>
          <h3 id="key-made-heading">{t.keyMadeHeading(result.madeKey.view.name)}</h3>
          <p className="muted">{t.keyMadeText}</p>
          <p className="link-address" data-key-value>
            {result.madeKey.key}
          </p>
        </section>
      ) : null}
      {result?.secret ? (
        <section className="card" aria-labelledby="secret-heading" data-secret-made>
          <h3 id="secret-heading">{t.secretHeading(result.secret.url)}</h3>
          <p className="muted">{t.secretText}</p>
          <p className="link-address" data-secret-value>
            {result.secret.value}
          </p>
        </section>
      ) : null}

      <section className="card" aria-labelledby="keys-heading">
        <h3 id="keys-heading">{t.keysHeading}</h3>
        <p className="small muted">{t.keysNote}</p>
        {keys.length === 0 ? (
          <p className="muted">{t.noKeys}</p>
        ) : (
          <ul className="list" data-keys>
            {keys.map((each) => (
              <li key={each.id} className="list-row" data-key={each.lastFour} data-key-state={each.revokedAt === null ? "on" : "revoked"}>
                <div>
                  <strong>{keyLabel(each)}</strong>
                  <div className="small muted">{each.scopes.map((scope) => t.scope[scope]).join(" · ")}</div>
                  <div className="small muted">
                    {each.revokedAt !== null
                      ? each.staffReason !== null
                        ? t.revokedByStaff(whenText(each.revokedAt, lang), t.staffWhy[each.staffReason])
                        : t.revokedAt(whenText(each.revokedAt, lang))
                      : each.lastUsedAt === null
                        ? t.neverUsed
                        : t.lastUsed(whenText(each.lastUsedAt, lang))}
                  </div>
                </div>
                {each.revokedAt === null ? (
                  <Form method="post">
                    <input type="hidden" name="intent" value="revokeKey" />
                    <input type="hidden" name="id" value={each.id} />
                    <input type="hidden" name="idempotencyKey" value={key} />
                    <button type="submit" className="btn" disabled={busy}>
                      {t.revoke}
                    </button>
                  </Form>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        <div className="row-between">
          {keysAfter !== null ? <Link to={here}>{t.newest}</Link> : <span />}
          {keysNext !== null ? (
            <Link to={`${here}?${new URLSearchParams({ keysAfter: keysNext }).toString()}`} rel="next">
              {t.olderKeys}
            </Link>
          ) : null}
        </div>
        <Form method="post" className="after-action" aria-labelledby="make-key-heading">
          <h4 id="make-key-heading">{t.makeKeyHeading}</h4>
          <input type="hidden" name="intent" value="makeKey" />
          <input type="hidden" name="idempotencyKey" value={key} />
          <label className="field">
            <span>{t.keyName}</span>
            <input className="input" name="name" required maxLength={60} placeholder={t.keyNamePlaceholder} />
          </label>
          <fieldset>
            <legend>{t.scopesLegend}</legend>
            {givable.map((scope) => (
              <label key={scope} className="choice">
                <input type="checkbox" name="scope" value={scope} data-scope={scope} />
                <span>
                  <strong>{t.scope[scope]}</strong>
                  <span className="small muted"> · {t.scopeMeans[scope]}</span>
                </span>
              </label>
            ))}
          </fieldset>
          {usesPin ? <ConfirmPin /> : null}
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {t.makeKey}
          </button>
        </Form>
      </section>

      <section className="card" aria-labelledby="hooks-heading">
        <h3 id="hooks-heading">{t.hooksHeading}</h3>
        <p className="small muted">{t.hooksNote}</p>
        {endpoints.length === 0 ? (
          <p className="muted">{t.noHooks}</p>
        ) : (
          <ul className="list" data-hooks>
            {endpoints.map((each) => (
              <li
                key={each.id}
                className="list-row"
                data-hook={each.url}
                data-hook-state={each.disabledAt === null ? "on" : (each.disabledReason ?? "by_member")}
              >
                <div>
                  <Link to={`${here}/webhooks/${each.id}`} className="link-address">
                    {each.url}
                  </Link>
                  <div className="small muted">{each.events.map((event) => t.event[event]).join(" · ")}</div>
                  <div className="small muted">
                    {each.disabledAt !== null
                      ? each.disabledReason === "gone"
                        ? t.hookGone(whenText(each.disabledAt, lang))
                        : each.disabledReason === "by_staff"
                          ? t.hookByStaff(whenText(each.disabledAt, lang))
                          : t.hookOff(whenText(each.disabledAt, lang))
                      : t.since(whenText(each.madeAt, lang))}
                  </div>
                </div>
                {each.disabledAt === null ? (
                  <details className="fold">
                    <summary>{t.manage}</summary>
                    <Form method="post" className="after-action">
                      <input type="hidden" name="intent" value="rotateHook" />
                      <input type="hidden" name="id" value={each.id} />
                      <input type="hidden" name="idempotencyKey" value={key} />
                      <p className="small muted">{t.rotateNote}</p>
                      {usesPin ? <ConfirmPin /> : null}
                      <button type="submit" className="btn" disabled={busy}>
                        {t.rotate}
                      </button>
                    </Form>
                    <Form method="post" className="after-action">
                      <input type="hidden" name="intent" value="disableHook" />
                      <input type="hidden" name="id" value={each.id} />
                      <input type="hidden" name="idempotencyKey" value={key} />
                      <label className="choice">
                        <input type="checkbox" name="sure" value="yes" required />
                        <span>{t.disableSure}</span>
                      </label>
                      <button type="submit" className="btn" disabled={busy}>
                        {t.disable}
                      </button>
                    </Form>
                  </details>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        <div className="row-between">
          {hooksAfter !== null ? <Link to={here}>{t.newest}</Link> : <span />}
          {hooksNext !== null ? (
            <Link to={`${here}?${new URLSearchParams({ hooksAfter: hooksNext }).toString()}`} rel="next">
              {t.olderHooks}
            </Link>
          ) : null}
        </div>
        <Form method="post" className="after-action" aria-labelledby="add-hook-heading">
          <h4 id="add-hook-heading">{t.addHookHeading}</h4>
          <input type="hidden" name="intent" value="addHook" />
          <input type="hidden" name="idempotencyKey" value={key} />
          <label className="field">
            <span>{t.hookUrl}</span>
            <input className="input" name="url" type="url" required maxLength={500} placeholder="https://" inputMode="url" />
            <small>{t.hookUrlHint}</small>
          </label>
          <fieldset>
            <legend>{t.eventsLegend}</legend>
            {WEBHOOK_EVENTS.map((event) => (
              <label key={event} className="choice">
                <input type="checkbox" name="event" value={event} data-event={event} />
                <span>
                  <strong>{t.event[event]}</strong>
                  <span className="small muted"> · {event}</span>
                </span>
              </label>
            ))}
          </fieldset>
          {usesPin ? <ConfirmPin /> : null}
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {t.addHook}
          </button>
        </Form>
      </section>
    </>
  );
}
