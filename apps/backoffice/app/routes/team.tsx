import { randomUUID } from "node:crypto";
import { data, Form, useActionData, useLoaderData, useNavigation } from "react-router";
import { api } from "../lib/api.server.js";
import { config } from "../lib/config.server.js";
import { when } from "../lib/format.js";
import { requireSameOrigin, requireStaff } from "../lib/session.server.js";
import { inviteLink, isRole, may, ROLE_LABEL, ROLES, type Role } from "../lib/staff.js";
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
  readonly kind: "invite" | "role" | "passkey";
  readonly staffId: string | null;
  readonly name: string;
  readonly fromRole: Role | null;
  readonly role: Role;
  readonly proposedBy: string;
  readonly proposedByName: string | null;
  readonly proposedAt: number;
  readonly lapsed: boolean;
  /** Approved, its link not yet used: it can only be withdrawn now. */
  readonly approved: boolean;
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

type Result = { readonly done?: string; readonly error?: string; readonly link?: string; readonly code?: string; readonly who?: string };

/** The link is shown once, in the answer to the form, and never kept by any cache. */
const once = (result: Result) => data(result, { headers: { "Cache-Control": "no-store" } });

/** Without this, the framework sends only cookies from an action's headers, and drops "no-store" (review of #75). */
export function headers({ actionHeaders, loaderHeaders }: { readonly actionHeaders: Headers; readonly loaderHeaders: Headers }): Headers {
  const sent = new Headers(loaderHeaders);
  sent.set("Cache-Control", "no-store");
  for (const [name, value] of actionHeaders) sent.set(name, value);
  return sent;
}

const LINK_LOST = "This was already put forward. Its link is shown only once: if it was lost, withdraw the change and put it forward again.";

export async function action({ request }: { request: Request }) {
  requireSameOrigin(request);
  const staff = await requireStaff(request);
  const form = await request.formData();
  const field = (name: string) => String(form.get(name) ?? "");
  const idempotencyKey = field("idempotencyKey");
  const intent = field("intent");
  const subject = encodeURIComponent(field("subject"));
  if (intent === "invite" || intent === "passkey") {
    const made = await api<{ readonly changeId: string; readonly invite: string | null }>(
      "POST",
      intent === "invite" ? "/v1/staff/team/invites" : `/v1/staff/team/${subject}/passkey`,
      staff,
      intent === "invite" ? { idempotencyKey, body: { name: field("name"), role: field("role") } } : { idempotencyKey },
    );
    if (!made.ok) return once({ error: made.problem.code === "INVALID_REQUEST" ? "Give their name and choose a role." : made.problem.title });
    if (made.value.invite === null) return once({ done: LINK_LOST });
    return once({
      done:
        intent === "invite"
          ? "Put forward. It waits for a second person to approve it."
          : "Put forward. Whoever approves it must first check with them that they asked for a new passkey.",
      link: inviteLink(config().publicUrl, made.value.invite),
    });
  }
  if (intent === "disable") {
    const gone = await api<{ readonly invitedByThem: readonly string[] }>("POST", `/v1/staff/team/${subject}/disable`, staff, { idempotencyKey });
    if (!gone.ok) return once({ error: gone.problem.title });
    const count = gone.value.invitedByThem.length;
    return once({
      done: `Disabled. They are signed out and cannot sign in again, and any link they still held is revoked.${
        count === 0
          ? ""
          : ` They invited ${count} ${count === 1 ? "person" : "people"} who made a passkey: check whether ${count === 1 ? "that person" : "they"} should keep access.`
      }`,
    });
  }
  if (intent === "approve") {
    const approved = await api<{ readonly code: string | null }>("POST", `/v1/staff/team/changes/${subject}/approve`, staff, { idempotencyKey });
    if (!approved.ok) return once({ error: approved.problem.title });
    if (approved.value.code === null) return once({ done: "Approved." });
    // The confirmation code goes to whoever approved, never to whoever put it forward (review of #77).
    return once({ done: "Approved. Their link needs the code below too.", code: approved.value.code, who: field("who") });
  }
  if (intent === "refuse") {
    const refused = await api<{ readonly outcome: string }>("POST", `/v1/staff/team/changes/${subject}/refuse`, staff, { idempotencyKey });
    if (!refused.ok) return once({ error: refused.problem.title });
    return once({ done: refused.value.outcome === "revoked" ? "Withdrawn: the link no longer works." : "Done: the change will not happen." });
  }
  const call: Record<string, () => ReturnType<typeof api>> = {
    role: () => api("POST", `/v1/staff/team/${subject}/role`, staff, { idempotencyKey, body: { role: field("role") } }),
  };
  const done: Record<string, string> = {
    role: "Put forward. The new role takes effect when a second person approves it.",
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
            It works once a second person approves, with a confirmation code that person gives them, and then for 24 hours, on the device they will work from.
            It is not shown again: if it is lost, withdraw the change and put it forward again.
          </p>
        </section>
      ) : null}
      {result?.code ? (
        <section className="card" aria-label="Their confirmation code">
          <h2>Their confirmation code{result.who ? ` for ${result.who}` : ""}</h2>
          <p className="mono code-once" data-code>
            {result.code}
          </p>
          <p className="small">
            Give it to them yourself, by phone or in person, once you are sure it is them. Never to whoever put this forward: the link they hold works only with
            this code, so that no one person can hand over access. It is not shown again.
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
                  ) : change.kind === "passkey" ? (
                    <>
                      New passkey for <strong>{change.name}</strong>: their old one stops working
                    </>
                  ) : (
                    <>
                      <strong>{change.name}</strong>: {roleText(change.fromRole)} → {roleText(change.role)}
                    </>
                  )}
                  {change.lapsed ? <span className="small muted"> · waited too long</span> : null}
                  {change.approved ? <span className="small muted"> · approved, link not yet used</span> : null}
                  {!change.approved && !mine && !aboutMe && change.kind !== "role" ? (
                    <span className="small muted">
                      <br />
                      Approving gives you a code for them: check it is them before you give it.
                    </span>
                  ) : null}
                </td>
                <td>{mine ? "You" : (change.proposedByName ?? <span className="mono">{change.proposedBy}</span>)}</td>
                <td>{when(change.proposedAt)}</td>
                <td>
                  {aboutMe ? (
                    <span className="small muted">About you: someone else decides.</span>
                  ) : (
                    <span className="row-tools">
                      {!mine && !change.lapsed && !change.approved ? (
                        <Form method="post" replace>
                          {hidden("approve", change.changeId)}
                          <input type="hidden" name="who" value={change.name} />
                          <button type="submit" className="btn btn-primary" disabled={busy}>
                            Approve
                          </button>
                        </Form>
                      ) : null}
                      <Form method="post" replace>
                        {hidden("refuse", change.changeId)}
                        <button type="submit" className="btn" disabled={busy}>
                          {change.approved ? "Withdraw link" : change.lapsed ? "Clear" : mine ? "Withdraw" : "Turn down"}
                        </button>
                      </Form>
                    </span>
                  )}
                </td>
              </tr>
            );
          })}
        </Table>
        {changes.some((change) => change.proposedBy === staff.staffId && !change.lapsed && !change.approved) ? (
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
                            <summary>New passkey</summary>
                            <Form method="post" replace>
                              {hidden("passkey", member.staffId)}
                              <p className="small">
                                For someone who lost theirs. A second person approves it after checking with them; making it stops their old passkey.
                              </p>
                              <button type="submit" className="btn" disabled={busy}>
                                Put forward a new passkey for {member.name}
                              </button>
                            </Form>
                          </details>
                          <details>
                            <summary>Disable</summary>
                            <Form method="post" replace>
                              {hidden("disable", member.staffId)}
                              <p className="small">
                                They are signed out at once and cannot sign in again, and links they put forward stop working. To let them back, invite them
                                again.
                              </p>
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
