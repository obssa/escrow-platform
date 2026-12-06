import { randomUUID } from "node:crypto";
import { Form, useActionData, useLoaderData, useNavigation } from "react-router";
import { api } from "../lib/api.server.js";
import { requireSameOrigin, requireStaff } from "../lib/session.server.js";
import { may } from "../lib/staff.js";
import { Back, Outcome, Section } from "../ui.js";

/**
 * Switching off every API key of one organisation at once, in an incident (docs/04, section 9; docs/incidents.md: a key
 * leaked, abuse). Administrators and compliance, with a reason; never delayed by a second check. The organisation's
 * members see the keys as revoked by staff, with the reason, and can make new ones. Webhook addresses added with the keys
 * are switched off too (review of #182).
 */

export function meta() {
  return [{ title: "Organisation keys" }];
}

const REASONS = [
  ["key_leaked", "A key leaked"],
  ["abuse", "Abuse"],
  ["organisation_asked", "The organisation asked"],
  ["other", "Other"],
] as const;

export async function loader({ request }: { request: Request }) {
  const staff = await requireStaff(request);
  return { staff, key: randomUUID() };
}

export async function action({ request }: { request: Request }) {
  requireSameOrigin(request);
  const staff = await requireStaff(request);
  const form = await request.formData();
  const organisationId = String(form.get("organisationId") ?? "")
    .trim()
    .toLowerCase();
  const result = await api<{ readonly revoked: readonly string[]; readonly endpointsOff: readonly string[] }>(
    "POST",
    `/v1/staff/orgs/${encodeURIComponent(organisationId)}/keys/revoke-all`,
    staff,
    {
      idempotencyKey: String(form.get("idempotencyKey") ?? ""),
      body: { reason: String(form.get("reason") ?? "") },
    },
  );
  if (!result.ok) return { error: result.problem.title };
  const n = result.value.revoked.length;
  const hooks = result.value.endpointsOff.length;
  if (n === 0) return { done: "The organisation had no keys in use. Nothing changed." };
  const also = hooks === 0 ? "" : ` ${hooks} ${hooks === 1 ? "webhook address they added was" : "webhook addresses they added were"} switched off too.`;
  return { done: `${n} ${n === 1 ? "key was" : "keys were"} switched off.${also}` };
}

export default function OrgKeys() {
  const { staff, key } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  return (
    <main className="wide">
      <Back />
      <h1>Organisation keys</h1>
      <Outcome result={result} />
      <Section title="Switch off all of an organisation's keys">
        <p className="muted">
          Every API key the organisation has in this mode stops working at once, and every webhook address added with one of them is switched off, since it
          could be an attacker's. Its members see them as switched off by staff, with the reason, and can make new ones. Use this when a key has leaked or is
          being abused.
        </p>
        {may(staff.role, "org.keys.revoke") ? (
          <Form method="post">
            <input type="hidden" name="idempotencyKey" value={key} />
            <label>
              Organisation id
              <input name="organisationId" required pattern="[0-9a-fA-F-]{36}" className="mono" autoComplete="off" />
            </label>
            <label>
              Why
              <select name="reason" required defaultValue="">
                <option value="" disabled>
                  Choose
                </option>
                {REASONS.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <button type="submit" className="btn btn-block" disabled={busy}>
              Switch off all its keys
            </button>
          </Form>
        ) : (
          <p className="muted">Administrators and compliance can do this.</p>
        )}
      </Section>
    </main>
  );
}
