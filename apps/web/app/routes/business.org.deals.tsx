import { data, Link, type MetaArgs, useLoaderData, useOutletContext } from "react-router";
import { api } from "../lib/api.server.js";
import { afterOf, DEAL_VIEWS, dealsQuery, dealViewOf, ORG_ID, type OrgDealPage } from "../lib/business.js";
import { DealsTable } from "../lib/deals-table.js";
import { problemMessage } from "../lib/format.js";
import { metaMessages, useMessages } from "../lib/lang.js";
import { langOf } from "../lib/lang.server.js";
import { requireUser, throwIfSignedOut } from "../lib/session.server.js";
import type { OrgOutlet } from "./business.org.js";

/** An organisation's deals, newest first, fifty a page, by view: all, not paid, going, problems, completed, ended. */

export function meta({ matches }: MetaArgs) {
  return [{ title: metaMessages(matches).business.tabs.deals }];
}

export async function loader({ request, params }: { request: Request; params: { org?: string } }) {
  const caller = await requireUser(request);
  const id = params.org ?? "";
  if (!ORG_ID.test(id)) throw data("Not found", { status: 404 });
  const url = new URL(request.url);
  const view = dealViewOf(url.searchParams.get("view"));
  const after = afterOf(url.searchParams.get("after"));
  const page = await api<OrgDealPage>("GET", `/v1/orgs/${id}/deals${dealsQuery(view, after)}`, { user: caller });
  if (!page.ok) {
    await throwIfSignedOut(request, page.problem);
    if (page.problem.status === 404) throw data("Not found", { status: 404 });
    throw data(problemMessage(page.problem.code, langOf(request)), { status: page.problem.status });
  }
  return { view, after, page: page.value };
}

export default function Deals() {
  const { view, after, page } = useLoaderData<typeof loader>();
  const { org } = useOutletContext<OrgOutlet>();
  const t = useMessages().business.deals;
  const base = `/business/${org.id}/deals`;
  return (
    <>
      <h2 className="visually-hidden">{t.title(org.name)}</h2>
      <nav className="segmented" aria-label={t.viewsLabel}>
        {DEAL_VIEWS.map((each) => (
          <Link key={each} to={`${base}${dealsQuery(each, null)}`} aria-current={each === view ? "page" : undefined}>
            {t.views[each]}
          </Link>
        ))}
      </nav>
      <section className="card">
        {page.deals.length === 0 ? <p className="muted">{t.none}</p> : <DealsTable orgId={org.id} deals={page.deals} />}
        <div className="row-between">
          {after !== null ? <Link to={`${base}${dealsQuery(view, null)}`}>{t.newest}</Link> : <span />}
          {page.next !== null ? (
            <Link to={`${base}${dealsQuery(view, page.next)}`} rel="next">
              {t.older}
            </Link>
          ) : null}
        </div>
      </section>
    </>
  );
}
