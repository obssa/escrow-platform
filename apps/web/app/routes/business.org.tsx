import { data, NavLink, Outlet, useLoaderData } from "react-router";
import { api } from "../lib/api.server.js";
import { type Membership, ORG_ID } from "../lib/business.js";
import { mayManageKeys } from "../lib/developers.js";
import { useMessages } from "../lib/lang.js";
import { requireUser, throwIfSignedOut } from "../lib/session.server.js";
import { mayExport } from "../lib/statement.js";

/**
 * One organisation's section: its name, the reader's role, and its tabs. Someone not in it is shown "not found", as the
 * API answers them (ADR 0006: someone not in it learns nothing about it).
 */

export async function loader({ request, params }: { request: Request; params: { org?: string } }) {
  const caller = await requireUser(request);
  const id = params.org ?? "";
  if (!ORG_ID.test(id)) throw data("Not found", { status: 404 });
  const found = await api<{ readonly organisations: readonly Membership[] }>("GET", "/v1/orgs", { user: caller });
  if (!found.ok) await throwIfSignedOut(request, found.problem);
  const org = found.ok ? found.value.organisations.find((each) => each.id === id) : undefined;
  if (org === undefined) throw data("Not found", { status: 404 });
  return { org };
}

export type OrgOutlet = { readonly org: Membership };

export default function OrgSection() {
  const { org } = useLoaderData<typeof loader>();
  const t = useMessages().business;
  return (
    <main className="wide">
      <p className="eyebrow">{t.yourRole(t.role[org.role] ?? org.role)}</p>
      <h1>{org.name}</h1>
      <nav className="tabs" aria-label={t.tabsLabel}>
        <NavLink to={`/business/${org.id}`} end>
          {t.tabs.dashboard}
        </NavLink>
        <NavLink to={`/business/${org.id}/deals`}>{t.tabs.deals}</NavLink>
        <NavLink to={`/business/${org.id}/links`}>{t.tabs.links}</NavLink>
        <NavLink to={`/business/${org.id}/team`}>{t.tabs.team}</NavLink>
        {mayExport(org.role) ? <NavLink to={`/business/${org.id}/statements`}>{t.tabs.statements}</NavLink> : null}
        {mayManageKeys(org.role) ? <NavLink to={`/business/${org.id}/developers`}>{t.tabs.developers}</NavLink> : null}
      </nav>
      <Outlet context={{ org } satisfies OrgOutlet} />
    </main>
  );
}
