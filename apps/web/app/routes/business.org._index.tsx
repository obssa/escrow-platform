import { data, Link, type MetaArgs, useLoaderData, useOutletContext } from "react-router";
import { api } from "../lib/api.server.js";
import { etb, ORG_ID, type OrgDealPage, type OrgSummary, type Tally } from "../lib/business.js";
import { DealsTable } from "../lib/deals-table.js";
import { birr, problemMessage } from "../lib/format.js";
import { metaMessages, useMessages } from "../lib/lang.js";
import { langOf } from "../lib/lang.server.js";
import { requireUser, throwIfSignedOut } from "../lib/session.server.js";
import type { OrgOutlet } from "./business.org.js";

/** An organisation's dashboard: money held, on its way and paid out, deals waiting for payment, and its latest deals. */

export function meta({ matches }: MetaArgs) {
  return [{ title: metaMessages(matches).business.tabs.dashboard }];
}

const RECENT = 5;

export async function loader({ request, params }: { request: Request; params: { org?: string } }) {
  const caller = await requireUser(request);
  const id = params.org ?? "";
  if (!ORG_ID.test(id)) throw data("Not found", { status: 404 });
  const [summary, deals] = await Promise.all([
    api<OrgSummary>("GET", `/v1/orgs/${id}/summary`, { user: caller }),
    api<OrgDealPage>("GET", `/v1/orgs/${id}/deals`, { user: caller }),
  ]);
  for (const answer of [summary, deals]) {
    if (answer.ok) continue;
    await throwIfSignedOut(request, answer.problem);
    if (answer.problem.status === 404) throw data("Not found", { status: 404 });
    throw data(problemMessage(answer.problem.code, langOf(request)), { status: answer.problem.status });
  }
  return { summary: (summary as { value: OrgSummary }).value, recent: (deals as { value: OrgDealPage }).value.deals.slice(0, RECENT) };
}

function Stat({ label, tally, note, name }: { readonly label: string; readonly tally: Tally; readonly note?: string; readonly name: string }) {
  const t = useMessages().business;
  return (
    <div className="stat" data-stat={name}>
      <div className="stat-label">{label}</div>
      <div className="stat-value">{birr(etb(tally.amount))}</div>
      <div className="small muted">{t.dealCount(tally.deals)}</div>
      {note !== undefined ? <div className="small muted">{note}</div> : null}
    </div>
  );
}

export default function Dashboard() {
  const { summary, recent } = useLoaderData<typeof loader>();
  const { org } = useOutletContext<OrgOutlet>();
  const t = useMessages().business;
  return (
    <>
      <h2 className="visually-hidden">{t.tabs.dashboard}</h2>
      <div className="stats">
        <Stat name="held" label={t.dashboard.held} tally={summary.held} note={t.dashboard.heldNote} />
        <Stat name="payingOut" label={t.dashboard.payingOut} tally={summary.payingOut} />
        <Stat name="paidOut" label={t.dashboard.paidOut} tally={summary.paidOut30Days} />
        <Stat name="unpaid" label={t.dashboard.unpaid} tally={summary.unpaid} />
      </div>
      {summary.disputed > 0 ? (
        <p className="banner warn" role="status">
          <span>{t.dashboard.disputed(summary.disputed)}</span>
        </p>
      ) : null}
      <p className="small muted" data-links-on>
        {summary.linksOn === 0 ? t.dashboard.noLinks : t.dashboard.linksOn(summary.linksOn)}
      </p>

      <section className="card" aria-labelledby="recent-heading">
        <div className="row-between">
          <h2 id="recent-heading">{t.dashboard.recent}</h2>
          <Link to={`/business/${org.id}/deals`}>{t.dashboard.allDeals}</Link>
        </div>
        {recent.length === 0 ? <p className="muted">{t.deals.none}</p> : <DealsTable orgId={org.id} deals={recent} />}
      </section>
    </>
  );
}
