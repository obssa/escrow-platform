import { randomUUID } from "node:crypto";
import { Form, useActionData, useLoaderData, useNavigation } from "react-router";
import { api } from "../lib/api.server.js";
import { requireSameOrigin, requireStaff } from "../lib/session.server.js";
import { may } from "../lib/staff.js";
import { Back, Outcome, Section } from "../ui.js";

/**
 * Ending every session of one person and forgetting the devices they trusted, in an account-takeover incident (docs/04,
 * section 9; docs/incidents.md). Administrators, support and compliance, with a reason; never delayed by a second
 * check. Their passkeys are removed and their Telegram unlinked too, so nothing added in a takeover lets anyone back in.
 * The person signs in again with an SMS code and their PIN; a payout to them then waits as after any new device.
 */

export function meta() {
  return [{ title: "End a person's sessions" }];
}

const REASONS = [
  ["takeover_suspected", "Someone else may have their account"],
  ["person_asked", "The person asked"],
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
  const accountId = String(form.get("accountId") ?? "")
    .trim()
    .toLowerCase();
  const result = await api<{
    readonly sessionsEnded: number;
    readonly devicesForgotten: number;
    readonly passkeysRemoved: number;
    readonly telegramUnlinked: number;
  }>("POST", `/v1/staff/accounts/${encodeURIComponent(accountId)}/sessions/end-all`, staff, {
    idempotencyKey: String(form.get("idempotencyKey") ?? ""),
    body: { reason: String(form.get("reason") ?? "") },
  });
  if (!result.ok) return { error: result.problem.title };
  const { sessionsEnded, devicesForgotten, passkeysRemoved, telegramUnlinked } = result.value;
  const many = (n: number, one: string, more: string) => `${n} ${n === 1 ? one : more}`;
  return {
    done: `Signed out of ${many(sessionsEnded, "session", "sessions")}; ${many(devicesForgotten, "trusted device", "trusted devices")} forgotten, ${many(passkeysRemoved, "passkey", "passkeys")} removed, ${many(telegramUnlinked, "Telegram account", "Telegram accounts")} unlinked.`,
  };
}

export default function PersonSessions() {
  const { staff, key } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  return (
    <main className="wide">
      <Back />
      <h1>End a person's sessions</h1>
      <Outcome result={result} />
      <Section title="Sign a person out everywhere">
        <p className="muted">
          Every session the person has ends at once, the devices they trusted are forgotten, their passkeys are removed and their Telegram is unlinked, so
          nothing added by someone else lets them back in. The person signs in again with an SMS code and their PIN, and adds their passkeys and Telegram again;
          a payout to them then waits as after any new device. Use this when someone else may have their account.
        </p>
        {may(staff.role, "account.sessions.end") ? (
          <Form method="post">
            <input type="hidden" name="idempotencyKey" value={key} />
            <label>
              Account id (as on the deal: buyer or seller)
              <input name="accountId" required pattern="[0-9a-fA-F-]{36}" className="mono" autoComplete="off" />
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
              End all their sessions
            </button>
          </Form>
        ) : (
          <p className="muted">Administrators, support and compliance can do this.</p>
        )}
      </Section>
    </main>
  );
}
