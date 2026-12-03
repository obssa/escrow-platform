import { randomUUID } from "node:crypto";
import { data, Form, Link, type MetaArgs, redirect, useActionData, useLoaderData, useNavigation, useOutletContext, useSearchParams } from "react-router";
import { api } from "../lib/api.server.js";
import { membershipOf } from "../lib/business.server.js";
import { type Attempt, type Delivery, ENTITY_ID, mayManageKeys, prettyBody } from "../lib/developers.js";
import { problemMessage, whenText } from "../lib/format.js";
import { metaMessages, useLang, useMessages } from "../lib/lang.js";
import { langOf } from "../lib/lang.server.js";
import { requireSameOrigin, requireUser, throwIfSignedOut } from "../lib/session.server.js";
import type { OrgOutlet } from "./business.org.js";

/** One webhook delivery (R4 step 5): what was sent, every attempt to send it, and sending it again. */

export function meta({ matches }: MetaArgs) {
  return [{ title: metaMessages(matches).business.developers.deliveryTitle }];
}

async function deliveryOf(request: Request, params: { org?: string; delivery?: string }) {
  const caller = await requireUser(request);
  const org = await membershipOf(request, caller, params.org ?? "");
  const deliveryId = params.delivery ?? "";
  if (!mayManageKeys(org.role) || !ENTITY_ID.test(deliveryId)) throw data("Not found", { status: 404 });
  return { caller, org, deliveryId };
}

export async function loader({ request, params }: { request: Request; params: { org?: string; delivery?: string } }) {
  const { caller, org, deliveryId } = await deliveryOf(request, params);
  const found = await api<{ readonly delivery: Delivery; readonly attempts: readonly Attempt[] }>(
    "GET",
    `/v1/orgs/${org.id}/webhook-deliveries/${deliveryId}`,
    {
      user: caller,
    },
  );
  if (!found.ok) {
    await throwIfSignedOut(request, found.problem);
    if (found.problem.status === 404 || found.problem.status === 403) throw data("Not found", { status: 404 });
    throw data(problemMessage(found.problem.code, langOf(request)), { status: found.problem.status });
  }
  return { ...found.value, key: randomUUID() };
}

export async function action({ request, params }: { request: Request; params: { org?: string; delivery?: string } }) {
  requireSameOrigin(request);
  const { caller, org, deliveryId } = await deliveryOf(request, params);
  const form = await request.formData();
  const sent = await api("POST", `/v1/orgs/${org.id}/webhook-deliveries/${deliveryId}/resend`, {
    user: caller,
    idempotencyKey: String(form.get("idempotencyKey") ?? ""),
  });
  if (sent.ok) return redirect(`/business/${org.id}/developers/deliveries/${deliveryId}?done=resent`);
  await throwIfSignedOut(request, sent.problem);
  return { error: problemMessage(sent.problem.code, langOf(request)) };
}

export default function DeliveryPage() {
  const { delivery, attempts, key } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const { org } = useOutletContext<OrgOutlet>();
  const busy = useNavigation().state !== "idle";
  const [params] = useSearchParams();
  const lang = useLang();
  const t = useMessages().business.developers;
  return (
    <>
      <p className="small">
        <Link to={`/business/${org.id}/developers/webhooks/${delivery.endpointId}`}>{t.backToDeliveries}</Link>
      </p>
      <h2>{delivery.type}</h2>
      {params.get("done") === "resent" ? (
        <p className="banner ok" role="status" data-done="resent">
          <span>{t.resent}</span>
        </p>
      ) : null}
      {result?.error ? (
        <div className="banner danger" role="alert">
          <span>{result.error}</span>
        </div>
      ) : null}
      <section className="card" data-delivery-state={delivery.state}>
        <dl className="kv">
          <div>
            <dt>{t.stateLabel}</dt>
            <dd>{delivery.state === "pending" && delivery.nextAt !== null ? t.nextTry(whenText(delivery.nextAt, lang)) : t.state[delivery.state]}</dd>
          </div>
          {delivery.lastError !== null ? (
            <div data-delivery-error={delivery.lastError}>
              <dt>{t.why}</dt>
              <dd>
                {t.failedBecause[delivery.lastError] ?? (delivery.lastError.startsWith("HTTP_") ? `HTTP ${delivery.lastError.slice(5)}` : delivery.lastError)}
              </dd>
            </div>
          ) : null}
          <div>
            <dt>{t.messageId}</dt>
            <dd className="link-address">msg_{delivery.id}</dd>
          </div>
          <div>
            <dt>{t.made}</dt>
            <dd>{whenText(delivery.madeAt, lang)}</dd>
          </div>
        </dl>
        <h3>{t.body}</h3>
        <pre className="code-block" data-delivery-body>
          {prettyBody(delivery.body)}
        </pre>
        {delivery.state !== "pending" ? (
          <Form method="post" className="after-action">
            <input type="hidden" name="idempotencyKey" value={key} />
            <p className="small muted">{t.resendNote}</p>
            <button type="submit" className="btn" disabled={busy}>
              {t.resend}
            </button>
          </Form>
        ) : null}
      </section>
      <section>
        <h3>{t.attemptsHeading}</h3>
        {attempts.length === 0 ? (
          <p className="muted card">{t.noAttempts}</p>
        ) : (
          <ul className="list" data-attempts>
            {attempts.map((attempt) => (
              <li key={attempt.n} className="list-row" data-attempt={attempt.n}>
                <div>
                  <strong>{attempt.status !== null ? `HTTP ${attempt.status}` : (t.noAnswer[attempt.error ?? "CONNECTION"] ?? attempt.error)}</strong>
                  <div className="small muted">
                    {whenText(attempt.at, lang)} · {t.took(attempt.durationMs)}
                  </div>
                  {attempt.excerpt ? <pre className="code-block small">{attempt.excerpt}</pre> : null}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
