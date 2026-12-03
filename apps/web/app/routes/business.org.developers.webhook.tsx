import { data, Link, type MetaArgs, useLoaderData, useOutletContext } from "react-router";
import { api } from "../lib/api.server.js";
import { membershipOf } from "../lib/business.server.js";
import { type Delivery, ENTITY_ID, type Endpoint, mayManageKeys, PAGE_AFTER } from "../lib/developers.js";
import { problemMessage, whenText } from "../lib/format.js";
import { metaMessages, useLang, useMessages } from "../lib/lang.js";
import { langOf } from "../lib/lang.server.js";
import { requireUser, throwIfSignedOut } from "../lib/session.server.js";
import type { OrgOutlet } from "./business.org.js";

/** One webhook endpoint's deliveries (R4 step 5): what was sent, newest first, how it went, and when it is tried again. */

export function meta({ matches }: MetaArgs) {
  return [{ title: metaMessages(matches).business.developers.deliveriesTitle }];
}

export async function loader({ request, params }: { request: Request; params: { org?: string; endpoint?: string } }) {
  const caller = await requireUser(request);
  const lang = langOf(request);
  const org = await membershipOf(request, caller, params.org ?? "");
  const endpointId = params.endpoint ?? "";
  if (!mayManageKeys(org.role) || !ENTITY_ID.test(endpointId)) throw data("Not found", { status: 404 });
  const asked = new URL(request.url).searchParams.get("after");
  const after = asked !== null && PAGE_AFTER.test(asked) ? asked : null;
  const [endpoints, page] = await Promise.all([
    api<{ readonly endpoints: readonly Endpoint[] }>("GET", `/v1/orgs/${org.id}/webhooks`, { user: caller }),
    api<{ readonly deliveries: readonly Delivery[]; readonly next: string | null }>(
      "GET",
      `/v1/orgs/${org.id}/webhooks/${endpointId}/deliveries${after === null ? "" : `?${new URLSearchParams({ after }).toString()}`}`,
      { user: caller },
    ),
  ]);
  if (!page.ok) {
    await throwIfSignedOut(request, page.problem);
    if (page.problem.status === 404 || page.problem.status === 403) throw data("Not found", { status: 404 });
    throw data(problemMessage(page.problem.code, lang), { status: page.problem.status });
  }
  const endpoint = endpoints.ok ? endpoints.value.endpoints.find((each) => each.id === endpointId) : undefined;
  return { url: endpoint?.url ?? "", deliveries: page.value.deliveries, next: page.value.next, after };
}

export default function Deliveries() {
  const { url, deliveries, next, after } = useLoaderData<typeof loader>();
  const { org } = useOutletContext<OrgOutlet>();
  const lang = useLang();
  const t = useMessages().business.developers;
  const here = `/business/${org.id}/developers`;
  return (
    <>
      <p className="small">
        <Link to={here}>{t.back}</Link>
      </p>
      <h2>{t.deliveriesTitle}</h2>
      <p className="link-address" data-hook-url>
        {url}
      </p>
      {deliveries.length === 0 ? (
        <p className="muted card">{t.noDeliveries}</p>
      ) : (
        <ul className="list" data-deliveries>
          {deliveries.map((each) => (
            <li key={each.id} className="list-row" data-delivery={each.type} data-delivery-state={each.state}>
              <div>
                <Link to={`${here}/deliveries/${each.id}`}>
                  <strong>{each.type}</strong>
                </Link>
                <div className="small muted">
                  {whenText(each.madeAt, lang)} · {t.attempts(each.attempts)}
                  {each.lastStatus !== null ? ` · HTTP ${each.lastStatus}` : ""}
                </div>
              </div>
              <span className={`chip ${each.state === "delivered" ? "ok" : each.state === "failed" ? "danger" : "held"}`}>
                {each.state === "pending" && each.nextAt !== null ? t.nextTry(whenText(each.nextAt, lang)) : t.state[each.state]}
              </span>
            </li>
          ))}
        </ul>
      )}
      <div className="row-between">
        {after !== null ? <Link to="?">{t.newest}</Link> : <span />}
        {next !== null ? (
          <Link to={`?${new URLSearchParams({ after: next }).toString()}`} rel="next">
            {t.older}
          </Link>
        ) : null}
      </div>
    </>
  );
}
