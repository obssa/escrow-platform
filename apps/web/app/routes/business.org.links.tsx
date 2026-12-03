import { data, Link, type MetaArgs, useLoaderData, useOutletContext } from "react-router";
import { etb, mayAct, ORG_ID } from "../lib/business.js";
import { linksOf } from "../lib/business.server.js";
import { birr } from "../lib/format.js";
import { metaMessages, useMessages } from "../lib/lang.js";
import { langOf } from "../lib/lang.server.js";
import { linkState } from "../lib/link-form.js";
import { requireUser } from "../lib/session.server.js";
import type { OrgOutlet } from "./business.org.js";

/** An organisation's payment links (ADR 0006, section 3): each one's terms, whether it takes deals now, and its places. */

export function meta({ matches }: MetaArgs) {
  return [{ title: metaMessages(matches).business.tabs.links }];
}

export async function loader({ request, params }: { request: Request; params: { org?: string } }) {
  const caller = await requireUser(request);
  const id = params.org ?? "";
  if (!ORG_ID.test(id)) throw data("Not found", { status: 404 });
  const asked = new URL(request.url).searchParams.get("after");
  // Only a page's place as the API gives it; anything else starts from the newest.
  const after = asked !== null && /^\d{1,15}\.[0-9a-f-]{36}$/.test(asked) ? asked : null;
  const page = await linksOf(request, caller, id, langOf(request), after);
  return { links: page.links, next: page.next, after, now: Date.now() };
}

export default function Links() {
  const { links, next, after, now } = useLoaderData<typeof loader>();
  const { org } = useOutletContext<OrgOutlet>();
  const t = useMessages().business.links;
  return (
    <>
      <div className="row-between">
        <h2>{t.title}</h2>
        {mayAct(org.role) ? (
          <Link to={`/business/${org.id}/links/new`} className="btn btn-primary">
            {t.make}
          </Link>
        ) : null}
      </div>
      <p className="muted">{t.intro}</p>
      {links.length === 0 ? (
        <p className="muted card">{t.none}</p>
      ) : (
        <ul className="list" data-links>
          {links.map((link) => {
            const state = linkState(link, now);
            return (
              <li key={link.id} className="list-row" data-link={link.code}>
                <div>
                  <Link to={`/business/${org.id}/links/${link.id}`}>
                    <strong>{link.terms.item.title}</strong>
                  </Link>
                  <div className="small muted">
                    {birr(etb(link.terms.price.amount))} · {t.places(link.placesTaken, link.maxDeals)} · {t.version(link.version)}
                  </div>
                </div>
                <span className={`chip ${state === "on" ? "ok" : state === "paused" ? "held" : "muted"}`} data-link-state={state}>
                  {t.state[state]}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      <div className="row-between">
        {after !== null ? <Link to={`/business/${org.id}/links`}>{t.newest}</Link> : <span />}
        {next !== null ? (
          <Link to={`/business/${org.id}/links?${new URLSearchParams({ after: next }).toString()}`} rel="next">
            {t.older}
          </Link>
        ) : null}
      </div>
    </>
  );
}
