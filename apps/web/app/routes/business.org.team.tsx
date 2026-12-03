import { randomUUID } from "node:crypto";
import { data, Form, type MetaArgs, redirect, useActionData, useLoaderData, useNavigation, useOutletContext, useSearchParams } from "react-router";
import { api } from "../lib/api.server.js";
import { ORG_ID, type OrgRole } from "../lib/business.js";
import { stepUp } from "../lib/business.server.js";
import { webConfig } from "../lib/config.server.js";
import { problemMessage, whenText } from "../lib/format.js";
import { metaMessages, useLang, useMessages } from "../lib/lang.js";
import { langOf } from "../lib/lang.server.js";
import { ConfirmPin } from "../lib/link-terms-fields.js";
import { messagesFor } from "../lib/messages.js";
import { requireSameOrigin, requireUser, throwIfSignedOut } from "../lib/session.server.js";
import { INVITE_ID, joinAddress, MEMBER_ID, mayRemove, ORG_ROLES, rolesGivable, type Team } from "../lib/team.js";
import type { OrgOutlet } from "./business.org.js";

/**
 * An organisation's team (ADR 0006; docs/04, Organisations): its members and their roles, and its open invitations.
 * An owner or admin invites, changes roles and removes, each with the PIN again (step-up); only an owner makes or
 * unmakes an owner, and one owner always stays. Anyone may leave.
 */

export function meta({ matches }: MetaArgs) {
  return [{ title: metaMessages(matches).business.tabs.team }];
}

async function teamOf(request: Request, orgId: string) {
  const caller = await requireUser(request);
  if (!ORG_ID.test(orgId)) throw data("Not found", { status: 404 });
  const found = await api<Team>("GET", `/v1/orgs/${orgId}`, { user: caller });
  if (!found.ok) {
    await throwIfSignedOut(request, found.problem);
    if (found.problem.status === 404 || found.problem.status === 403) throw data("Not found", { status: 404 });
    throw data(problemMessage(found.problem.code, langOf(request)), { status: found.problem.status });
  }
  return { caller, team: found.value };
}

export async function loader({ request, params }: { request: Request; params: { org?: string } }) {
  const { caller, team } = await teamOf(request, params.org ?? "");
  return { team, me: caller.userId, key: randomUUID(), usesPin: caller.kind === "account" };
}

type ActionResult = { readonly error?: string; readonly invite?: { readonly address: string; readonly role: OrgRole; readonly expiresAt: number } };

export async function action({ request, params }: { request: Request; params: { org?: string } }): Promise<ActionResult | Response> {
  requireSameOrigin(request);
  const { caller, team } = await teamOf(request, params.org ?? "");
  const lang = langOf(request);
  const form = await request.formData();
  const get = (name: string): string => String(form.get(name) ?? "").trim();
  const intent = get("intent");
  const key = get("idempotencyKey");
  const here = `/business/${team.id}/team`;
  const refusal = async (problem: { readonly status: number; readonly code: string }) => {
    await throwIfSignedOut(request, problem);
    return { error: problemMessage(problem.code, lang) };
  };

  if (intent === "revoke") {
    const invite = get("invite");
    if (!INVITE_ID.test(invite)) return { error: messagesFor(lang).newDeal.checkForm };
    const revoked = await api("POST", `/v1/orgs/${team.id}/invites/${invite}/revoke`, { user: caller, idempotencyKey: key });
    return revoked.ok ? redirect(`${here}?done=revoked`) : refusal(revoked.problem);
  }

  const role = get("role");
  const member = get("member");
  if (intent === "invite" ? !(ORG_ROLES as readonly string[]).includes(role) : !MEMBER_ID.test(member)) return { error: messagesFor(lang).newDeal.checkForm };
  if (intent !== "invite" && intent !== "role" && intent !== "remove") return { error: messagesFor(lang).newDeal.checkForm };
  const refused = await stepUp(request, caller, form, lang);
  if (refused !== null) return { error: refused };

  if (intent === "invite") {
    const made = await api<{ readonly invite: string | null; readonly expiresAt: number }>("POST", `/v1/orgs/${team.id}/invites`, {
      user: caller,
      idempotencyKey: key,
      body: { role },
    });
    if (!made.ok) return refusal(made.problem);
    // Shown once: a repeat of the same request is told to withdraw it and make another.
    if (made.value.invite === null) return { error: messagesFor(lang).business.team.inviteShownOnce };
    return { invite: { address: joinAddress(webConfig().publicUrl, made.value.invite), role: role as OrgRole, expiresAt: made.value.expiresAt } };
  }
  if (intent === "role") {
    const changed = await api("POST", `/v1/orgs/${team.id}/members/${encodeURIComponent(member)}/role`, { user: caller, idempotencyKey: key, body: { role } });
    return changed.ok ? redirect(`${here}?done=role`) : refusal(changed.problem);
  }
  const removed = await api("POST", `/v1/orgs/${team.id}/members/${encodeURIComponent(member)}/remove`, { user: caller, idempotencyKey: key });
  if (!removed.ok) return refusal(removed.problem);
  return redirect(member === caller.userId ? "/business?left=1" : `${here}?done=removed`);
}

const DONE = ["role", "removed", "revoked"] as const;

export default function TeamPage() {
  const { team, me, key, usesPin } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const { org } = useOutletContext<OrgOutlet>();
  const busy = useNavigation().state !== "idle";
  const [params] = useSearchParams();
  const lang = useLang();
  const all = useMessages();
  const t = all.business.team;
  const roles = all.business.role;
  const done = DONE.find((each) => each === params.get("done"));
  const invitable = rolesGivable(team.role, null);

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
      {result?.invite ? (
        <section className="card" aria-labelledby="invite-made-heading" data-invite-made>
          <h3 id="invite-made-heading">{t.inviteMadeHeading(roles[result.invite.role] ?? result.invite.role)}</h3>
          <p className="muted">{t.inviteMadeText(whenText(result.invite.expiresAt, lang))}</p>
          <p className="link-address" data-invite-address>
            {result.invite.address}
          </p>
        </section>
      ) : null}

      <section className="card" aria-labelledby="members-heading">
        <h3 id="members-heading">{t.membersHeading(team.members.length)}</h3>
        <ul className="list" data-members>
          {team.members.map((member) => {
            const self = member.memberId === me;
            const givable = self ? [] : rolesGivable(team.role, member.role);
            return (
              <li key={member.memberId} className="list-row" data-member={member.label}>
                <div>
                  <strong>{member.label}</strong>
                  {self ? <span className="small muted"> · {t.you}</span> : null}
                  <div className="small muted">
                    <span data-member-role>{roles[member.role] ?? member.role}</span> · {t.since(whenText(member.addedAt, lang))}
                  </div>
                </div>
                {givable.length > 0 || mayRemove(team.role, member.role, self) ? (
                  <details className="fold">
                    <summary>{self ? t.leaveHeading : t.manage}</summary>
                    {givable.length > 0 ? (
                      <Form method="post" className="after-action">
                        <input type="hidden" name="intent" value="role" />
                        <input type="hidden" name="member" value={member.memberId} />
                        <input type="hidden" name="idempotencyKey" value={key} />
                        <label className="field">
                          <span>{t.newRole}</span>
                          <select name="role" defaultValue={member.role}>
                            {givable.map((role) => (
                              <option key={role} value={role}>
                                {roles[role] ?? role}
                              </option>
                            ))}
                          </select>
                        </label>
                        {usesPin ? <ConfirmPin /> : null}
                        <button type="submit" className="btn" disabled={busy}>
                          {t.changeRole}
                        </button>
                      </Form>
                    ) : null}
                    {mayRemove(team.role, member.role, self) ? (
                      <Form method="post" className="after-action">
                        <input type="hidden" name="intent" value="remove" />
                        <input type="hidden" name="member" value={member.memberId} />
                        <input type="hidden" name="idempotencyKey" value={key} />
                        <p className="small muted">{self ? t.leaveNote(org.name) : t.removeNote}</p>
                        {usesPin ? <ConfirmPin /> : null}
                        <button type="submit" className="btn" disabled={busy}>
                          {self ? t.leave : t.remove(member.label)}
                        </button>
                      </Form>
                    ) : null}
                  </details>
                ) : null}
              </li>
            );
          })}
        </ul>
      </section>

      {invitable.length > 0 ? (
        <section className="card" aria-labelledby="invites-heading">
          <h3 id="invites-heading">{t.invitesHeading}</h3>
          {team.invites.length === 0 ? (
            <p className="muted">{t.noInvites}</p>
          ) : (
            <ul className="list" data-invites>
              {team.invites.map((invite) => (
                <li key={invite.id} className="list-row" data-invite={invite.id}>
                  <div>
                    <strong>{roles[invite.role] ?? invite.role}</strong>
                    <div className="small muted">{t.expires(whenText(invite.expiresAt, lang))}</div>
                  </div>
                  <Form method="post">
                    <input type="hidden" name="intent" value="revoke" />
                    <input type="hidden" name="invite" value={invite.id} />
                    <input type="hidden" name="idempotencyKey" value={key} />
                    <button type="submit" className="btn" disabled={busy}>
                      {t.revoke}
                    </button>
                  </Form>
                </li>
              ))}
            </ul>
          )}

          <Form method="post" className="after-action" aria-labelledby="invite-heading">
            <h4 id="invite-heading">{t.inviteHeading}</h4>
            <p className="small muted">{t.inviteNote}</p>
            <input type="hidden" name="intent" value="invite" />
            <input type="hidden" name="idempotencyKey" value={key} />
            <label className="field">
              <span>{t.inviteRole}</span>
              <select name="role" defaultValue="viewer">
                {invitable.map((role) => (
                  <option key={role} value={role}>
                    {roles[role] ?? role}
                  </option>
                ))}
              </select>
            </label>
            <dl className="kv small">
              {invitable.map((role) => (
                <div key={role}>
                  <dt>{roles[role] ?? role}</dt>
                  <dd>{t.roleMeans[role]}</dd>
                </div>
              ))}
            </dl>
            {usesPin ? <ConfirmPin /> : null}
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {t.invite}
            </button>
          </Form>
        </section>
      ) : null}
    </>
  );
}
