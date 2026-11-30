import { randomUUID } from "node:crypto";
import { data, Form, useActionData, useLoaderData, useNavigation } from "react-router";
import { api } from "../lib/api.server.js";
import { config } from "../lib/config.server.js";
import { when } from "../lib/format.js";
import { requireSameOrigin, requireStaff } from "../lib/session.server.js";
import { isRole, may, ROLE_LABEL, ROLES, type Role } from "../lib/staff.js";
import { Back, Outcome, Section, Table } from "../ui.js";

/**
 * Staff and their access (docs/04: staff roles and second-person approvals). Administrators see everyone, put forward
 * invitations and role changes, and disable someone at once. Giving access waits for a second person (administrator,
 * finance or compliance), never the one who put it forward nor the person it is about. The API enforces all of it;
 * this page only offers the tools that fit.
 */

export function meta() {
  return [{ title: "Staff" }, { name: "referrer", content: "no-referrer" }];
}

interface Member {
  readonly staffId: string;
  readonly name: string;
  readonly role: Role;
  readonly createdAt: number;
  readonly disabledAt: number | null;
  readonly enrolled: boolean;
  readonly lastSignedInAt: number | null;
}

interface Change {
  readonly changeId: string;
  readonly kind: "invite" | "role";
  readonly staffId: string | null;
  readonly name: string;
  readonly fromRole: Role | null;
  readonly role: Role;
  readonly proposedBy: string;
  readonly proposedByName: string | null;
  readonly proposedAt: number;
  readonly lapsed: boolean;
}

export async function loader({ request }: { request: Request }) {
  const staff = await requireStaff(request);
  if (!may(staff.role, "staff.approve")) return { staff, allowed: false as const };
  const [changes, team] = await Promise.all([
    api<{ readonly changes: readonly Change[] }>("GET", "/v1/staff/team/changes", staff),
    may(staff.role, "staff.manage") ? api<{ readonly members: readonly Member[] }>("GET", "/v1/staff/team", staff) : Promise.resolve(null),
  ]);
  const error = !changes.ok ? changes.problem.title : team !== null && !team.ok ? team.problem.title : null;
  return {
    staff,
    allowed: true as const,
    error,
    changes: changes.ok ? changes.value.changes : [],
    members: team?.ok ? team.value.members : null,
    // A fresh key for each form on the page, so sending one twice does it once.
    key: randomUUID(),
  };
}

type Result = { readonly done?: string; readonly error?: string; readonly link?: string };

/** The link is shown once, in the answer to the form, and never kept by any cache. */
const once = (result: Result) => data(result, { headers: { "Cache-Control": "no-store" } });

export async function action({ request }: { request: Request }) {
  requireSameOrigin(request);
  const staff = await requireStaff(request);
  const form = await request.formData();
  const field = (name: string) => String(form.get(name) ?? "");
  const idempotencyKey = field("idempotencyKey");
  const intent = field("intent");
  const subject = encodeURIComponent(field("subject"));
  if (intent === "invite") {
    const made = await api<{ readonly changeId: string; readonly invite: string | null }>("POST", "/v1/staff/team/invites", staff, {
      idempotencyKey,
      body: { name: field("name"), role: field("role") },
    });
    if (!made.ok) return once({ error: made.problem.code === "INVALID_REQUEST" ? "Give their name and choose a role." : made.problem.title });
    if (made.value.invite === null)
      return once({ done: "This was already put forward. Its link is shown only once: if it was lost, withdraw the change and put it forward again." });
    return once({
      done: "Put forward. It waits for a second person to approve it.",
      link: `${config().publicUrl}/enrol?invite=${encodeURIComponent(made.value.invite)}`,
    });
  }
  const call: Record<string, () => ReturnType<typeof api>> = {
    role: () => api("POST", `/v1/staff/team/${subject}/role`, staff, { idempotencyKey, body: { role: field("role") } }),
    disable: () => api("POST", `/v1/staff/team/${subject}/disable`, staff, { idempotencyKey }),
    approve: () => api("POST", `/v1/staff/team/changes/${subject}/approve`, staff, { idempotencyKey }),
    refuse: () => api("POST", `/v1/staff/team/changes/${subject}/refuse`, staff, { idempotencyKey }),
  };
  const done: Record<string, string> = {
    role: "Put forward. The new role takes effect when a second person approves it.",
    disable: "Disabled. They are signed out and cannot sign in again.",
    approve: "Approved.",
    refuse: "Done: the change will not happen.",
  };
  const send = call[intent];
  if (send === undefined) return once({ error: "That is not something this page does." });
  const result = await send();
  if (!result.ok)
    return once({ error: intent === "role" && result.problem.code === "INVALID_REQUEST" ? "Choose a role they do not have now." : result.problem.title });
  return once({ done: done[intent] as string });
}

function roleText(role: string | null): string {
  return role !== null && isRole(role) ? ROLE_LABEL[role] : (role ?? "—");
}

function RoleSelect({ id, label, exclude }: { readonly id?: string; readonly label?: string; readonly exclude?: Role }) {
  return (
    <select name="role" required defaultValue="" {...(id === undefined ? {} : { id })} {...(label === undefined ? {} : { "aria-label": label })}>
      <option value="" disabled>
        Choose one
      </option>
      {ROLES.filter((role) => role !== exclude).map((role) => (
        <option key={role} value={role}>
          {ROLE_LABEL[role]}
        </option>
      ))}
    </select>
  );
}

export default function Team() {
  const page = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  if (!page.allowed) {
    return (
      <main>
        <Back />
        <h1>Staff</h1>
        <p className="muted">Staff and their access are for administrators, and for finance and compliance to approve changes.</p>
      </main>
    );
  }
  const { staff, changes, members, key, error } = page;
  const hidden = (intent: string, subject: string) => (
    <>
      <input type="hidden" name="intent" value={intent} />
      <input type="hidden" name="subject" value={subject} />
      <input type="hidden" name="idempotencyKey" value={`${key}-${intent}-${subject}`} />
    </>
  );
  return (
    <main className="wide">
      <Back />
      <h1>Staff</h1>
      <Outcome result={result ?? (error === null ? undefined : { error })} />
      {result?.link ? (
        <section className="card" aria-label="Their invitation link">
          <h2>Their invitation link</h2>
          <label className="field">
            <span>Give it to them yourself, in person or by a private message</span>
            <input className="input mono" readOnly value={result.link} onFocus={(event) => event.currentTarget.select()} />
          </label>
          <p className="small muted">
            It works once a second person approves, and then for 24 hours, on the device they will work from. It is not shown again: if it is lost, withdraw the
            change and put it forward again.
          </p>
        </section>
      ) : null}

      <Section title="Waiting for a second person">
        <Table head={["Change", "Put forward by", "When", ""]} empty={changes.length === 0}>
          {changes.map((change) => {
            const mine = change.proposedBy === staff.staffId;
            const aboutMe = change.staffId === staff.staffId;
            return (
              <tr key={change.changeId} data-change={change.changeId}>
                <td>
                  {change.kind === "invite" ? (
                    <>
                      Invite <strong>{change.name}</strong> as {roleText(change.role)}
                    </>
                  ) : (
                    <>
                      <strong>{change.name}</strong>: {roleText(change.fromRole)} → {roleText(change.role)}
                    </>
                  )}
                  {change.lapsed ? <span className="small muted"> · waited too long</span> : null}
                </td>
                <td>{mine ? "You" : (change.proposedByName ?? <span className="mono">{change.proposedBy}</span>)}</td>
                <td>{when(change.proposedAt)}</td>
                <td>
                  {aboutMe ? (
                    <span className="small muted">About you: someone else decides.</span>
                  ) : (
                    <span className="row-tools">
                      {!mine && !change.lapsed ? (
                        <Form method="post" replace>
                          {hidden("approve", change.changeId)}
                          <button type="submit" className="btn btn-primary" disabled={busy}>
                            Approve
                          </button>
                        </Form>
                      ) : null}
                      <Form method="post" replace>
                        {hidden("refuse", change.changeId)}
                        <button type="submit" className="btn" disabled={busy}>
                          {change.lapsed ? "Clear" : mine ? "Withdraw" : "Turn down"}
                        </button>
                      </Form>
                    </span>
                  )}
                </td>
              </tr>
            );
          })}
        </Table>
        {changes.some((change) => change.proposedBy === staff.staffId && !change.lapsed) ? (
          <p className="small muted">You cannot approve what you put forward: another administrator, finance or compliance must.</p>
        ) : null}
      </Section>

      {members === null ? null : (
        <>
          <Section title="Invite someone">
            <Form key={key} method="post" replace className="tools">
              <input type="hidden" name="intent" value="invite" />
              <input type="hidden" name="idempotencyKey" value={`${key}-invite`} />
              <label className="field">
                <span>Their name</span>
                <input className="input" name="name" required maxLength={100} autoComplete="off" />
              </label>
              <label className="field" htmlFor="invite-role">
                <span>Their role</span>
                <RoleSelect id="invite-role" />
              </label>
              <button type="submit" className="btn btn-primary" disabled={busy}>
                Put forward
              </button>
            </Form>
          </Section>

          <Section title="Everyone">
            <Table head={["Name", "Role", "Passkey", "Last signed in", ""]} empty={members.length === 0}>
              {members.map((member) => {
                const me = member.staffId === staff.staffId;
                return (
                  <tr key={member.staffId} data-member={member.staffId} {...(member.disabledAt === null ? {} : { className: "muted" })}>
                    <td>
                      {member.name}
                      {me ? <span className="small muted"> · you</span> : null}
                    </td>
                    <td>{roleText(member.role)}</td>
                    <td>{member.enrolled ? "Made" : "Not yet"}</td>
                    <td>{member.lastSignedInAt === null ? "Never" : when(member.lastSignedInAt)}</td>
                    <td>
                      {member.disabledAt !== null ? (
                        <span className="small">Disabled {when(member.disabledAt)}</span>
                      ) : me ? null : (
                        <span className="row-tools">
                          <Form method="post" replace aria-label={`New role for ${member.name}`}>
                            {hidden("role", member.staffId)}
                            <RoleSelect label={`New role for ${member.name}`} exclude={member.role} />{" "}
                            <button type="submit" className="btn" disabled={busy}>
                              Change role
                            </button>
                          </Form>
                          <details>
                            <summary>Disable</summary>
                            <Form method="post" replace>
                              {hidden("disable", member.staffId)}
                              <p className="small">They are signed out at once and cannot sign in again. To let them back, invite them again.</p>
                              <button type="submit" className="btn btn-danger" disabled={busy}>
                                Disable {member.name}
                              </button>
                            </Form>
                          </details>
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </Table>
          </Section>
        </>
      )}
    </main>
  );
}
