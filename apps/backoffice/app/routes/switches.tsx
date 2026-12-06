import { randomUUID } from "node:crypto";
import { Form, useActionData, useLoaderData, useNavigation } from "react-router";
import { api } from "../lib/api.server.js";
import { when } from "../lib/format.js";
import { requireSameOrigin, requireStaff } from "../lib/session.server.js";
import { may, type Permission, type Role } from "../lib/staff.js";
import { Back, Outcome, Section } from "../ui.js";

/**
 * The switches for an incident (docs/04, section 9; docs/incidents.md). Pausing payouts stops every payout and refund
 * from being handed to the provider; pausing new payments stops new payments from being opened there. Neither touches
 * money already with the provider, and money that arrives is still booked. Roles that see payouts read them;
 * administrators and finance change them. Switching one on again asks staff to confirm with their passkey.
 */

export function meta() {
  return [{ title: "Switches" }];
}

interface Switch {
  readonly paused: boolean;
  readonly changedById: string;
  readonly changedAt: number;
}

const SWITCHES = {
  payouts: {
    path: "/v1/staff/switches/payouts-paused",
    permission: "payouts.pause",
    title: "Payouts",
    paused: "Paused: no payout or refund is being sent.",
    running: "Running: payouts and refunds are sent as they become due.",
    pause: "Pause all payouts",
    allow: "Allow payouts again",
    whenRunning: "Use this when something looks wrong. Money already with the provider is not affected.",
    whenPaused: "Payouts and refunds that are due are sent again as the worker reaches them.",
    done: ["Payouts are paused. Nothing more is sent until they are allowed again.", "Payouts are allowed again."],
  },
  funding: {
    path: "/v1/staff/switches/funding-paused",
    permission: "funding.pause",
    title: "New payments",
    paused: "Paused: buyers cannot start paying. Payments already open can still be paid, and are booked.",
    running: "Running: buyers can start paying for agreed deals.",
    pause: "Pause new payments",
    allow: "Allow new payments again",
    whenRunning: "Use this when the provider is failing, or money coming in must stop. Buyers are told to try again later.",
    whenPaused: "Deals' times to pay keep running while this is on.",
    done: ["New payments are paused. Buyers are told to try again later.", "New payments are allowed again."],
  },
} as const satisfies Record<string, { readonly path: string; readonly permission: Permission } & Record<string, unknown>>;

type Name = keyof typeof SWITCHES;
const isName = (value: unknown): value is Name => typeof value === "string" && Object.hasOwn(SWITCHES, value);

export async function loader({ request }: { request: Request }) {
  const staff = await requireStaff(request);
  const [payouts, funding] = await Promise.all([api<Switch>("GET", SWITCHES.payouts.path, staff), api<Switch>("GET", SWITCHES.funding.path, staff)]);
  const error = !payouts.ok ? payouts.problem.title : !funding.ok ? funding.problem.title : null;
  return { staff, error, found: { payouts: payouts.ok ? payouts.value : null, funding: funding.ok ? funding.value : null }, key: randomUUID() };
}

export async function action({ request }: { request: Request }) {
  requireSameOrigin(request);
  const staff = await requireStaff(request);
  const form = await request.formData();
  const name = form.get("switch");
  if (!isName(name)) return { error: "No such switch." };
  const paused = form.get("paused") === "true";
  const result = await api<Switch>("PUT", SWITCHES[name].path, staff, { idempotencyKey: String(form.get("idempotencyKey") ?? ""), body: { paused } });
  if (!result.ok) return { error: result.problem.title };
  return { done: SWITCHES[name].done[paused ? 0 : 1] };
}

function OneSwitch({ name, found, role, busy, pageKey }: { name: Name; found: Switch; role: Role; busy: boolean; pageKey: string }) {
  const words = SWITCHES[name];
  return (
    <Section title={words.title} id={name}>
      <div className={`banner ${found.paused ? "danger" : ""}`} role="note" data-paused={found.paused}>
        <span>{found.paused ? words.paused : words.running}</span>
      </div>
      <p className="small muted">
        Last changed by <span className="mono">{found.changedById}</span>, {when(found.changedAt)}.
      </p>
      {may(role, words.permission) ? (
        <Form method="post" replace>
          <input type="hidden" name="switch" value={name} />
          <input type="hidden" name="paused" value={String(!found.paused)} />
          <input type="hidden" name="idempotencyKey" value={`${pageKey}-${name}-${found.paused ? "allow" : "pause"}`} />
          <button type="submit" className={`btn btn-block ${found.paused ? "btn-primary" : ""}`} disabled={busy}>
            {found.paused ? words.allow : words.pause}
          </button>
          <p className="small muted">{found.paused ? words.whenPaused : words.whenRunning}</p>
        </Form>
      ) : (
        <p className="muted">Administrators and finance can change this.</p>
      )}
    </Section>
  );
}

export default function Switches() {
  const { staff, error, found, key } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  return (
    <main className="wide">
      <Back />
      <h1>Switches</h1>
      <Outcome result={result ?? (error === null ? undefined : { error })} />
      {(["payouts", "funding"] as const).map((name) => {
        const one = found[name];
        return one === null ? null : <OneSwitch key={name} name={name} found={one} role={staff.role} busy={busy} pageKey={key} />;
      })}
    </main>
  );
}
