import { randomUUID } from "node:crypto";
import { Form, useActionData, useLoaderData, useNavigation } from "react-router";
import { api } from "../lib/api.server.js";
import { when } from "../lib/format.js";
import { requireSameOrigin, requireStaff } from "../lib/session.server.js";
import { may } from "../lib/staff.js";
import { Back, Outcome, Section } from "../ui.js";

/**
 * The pause switch (docs/04: payouts and the pause switch). Pausing stops every payout and refund from being handed to
 * the provider until it is allowed again; money already with the provider is not affected. Roles that see payouts read
 * it; administrators and finance change it.
 */

export function meta() {
  return [{ title: "Payouts" }];
}

interface Switch {
  readonly paused: boolean;
  readonly changedById: string;
  readonly changedAt: number;
}

export async function loader({ request }: { request: Request }) {
  const staff = await requireStaff(request);
  const found = await api<Switch>("GET", "/v1/staff/switches/payouts-paused", staff);
  return { staff, error: found.ok ? null : found.problem.title, found: found.ok ? found.value : null, key: randomUUID() };
}

export async function action({ request }: { request: Request }) {
  requireSameOrigin(request);
  const staff = await requireStaff(request);
  const form = await request.formData();
  const paused = form.get("paused") === "true";
  const result = await api<Switch>("PUT", "/v1/staff/switches/payouts-paused", staff, {
    idempotencyKey: String(form.get("idempotencyKey") ?? ""),
    body: { paused },
  });
  if (!result.ok) return { error: result.problem.title };
  return { done: paused ? "Payouts are paused. Nothing more is sent until they are allowed again." : "Payouts are allowed again." };
}

export default function Payouts() {
  const { staff, error, found, key } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  return (
    <main className="wide">
      <Back />
      <h1>Payouts</h1>
      <Outcome result={result ?? (error === null ? undefined : { error })} />
      {found === null ? null : (
        <Section title="The pause switch">
          <div className={`banner ${found.paused ? "danger" : ""}`} role="note" data-paused={found.paused}>
            <span>{found.paused ? "Paused: no payout or refund is being sent." : "Running: payouts and refunds are sent as they become due."}</span>
          </div>
          <p className="small muted">
            Last changed by <span className="mono">{found.changedById}</span>, {when(found.changedAt)}.
          </p>
          {may(staff.role, "payouts.pause") ? (
            <Form method="post" replace>
              <input type="hidden" name="paused" value={String(!found.paused)} />
              <input type="hidden" name="idempotencyKey" value={`${key}-${found.paused ? "allow" : "pause"}`} />
              <button type="submit" className={`btn btn-block ${found.paused ? "btn-primary" : ""}`} disabled={busy}>
                {found.paused ? "Allow payouts again" : "Pause all payouts"}
              </button>
              <p className="small muted">
                {found.paused
                  ? "Payouts and refunds that are due are sent again as the worker reaches them."
                  : "Use this when something looks wrong. Money already with the provider is not affected."}
              </p>
            </Form>
          ) : (
            <p className="muted">Administrators and finance can pause or allow payouts.</p>
          )}
        </Section>
      )}
    </main>
  );
}
