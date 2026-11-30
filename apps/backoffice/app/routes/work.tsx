import { randomUUID } from "node:crypto";
import { Form, Link, useActionData, useLoaderData, useNavigation } from "react-router";
import { api } from "../lib/api.server.js";
import { requireSameOrigin, requireStaff } from "../lib/session.server.js";
import { pageFor, queueLine, ROLE_LABEL, subjects, topicOf } from "../lib/staff.js";

/**
 * The work queue: what the system has asked a person to look at, for this staff member's role, oldest first
 * (docs/03, section 9.1). Marking an item handled says what was done; it moves no money. An item about something still
 * open (a payout waiting for approval, a dispute to decide) cannot be marked handled: the tool that settles it closes it.
 */

export function meta() {
  return [{ title: "Work queue" }];
}

interface WorkItem {
  readonly id: string;
  readonly topic: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly createdAt: number;
}

export async function loader({ request }: { request: Request }) {
  const staff = await requireStaff(request);
  const work = await api<{ readonly items: readonly WorkItem[]; readonly open: number }>("GET", "/v1/staff/work", staff);
  // A fresh key for each form on the page, so sending one twice does it once.
  const items = work.ok ? work.value.items.map((item) => ({ ...item, key: randomUUID() })) : [];
  // When the queue could not be read, how many items wait is unknown: never shown as "nothing waiting".
  return { staff, items, open: work.ok ? work.value.open : null, error: work.ok ? null : work.problem.title, now: Date.now() };
}

export async function action({ request }: { request: Request }) {
  requireSameOrigin(request);
  const staff = await requireStaff(request);
  const form = await request.formData();
  const workId = encodeURIComponent(String(form.get("workId") ?? ""));
  const idempotencyKey = String(form.get("idempotencyKey") ?? "");
  const intent = String(form.get("intent") ?? "");
  const result =
    intent === "retry"
      ? await api("POST", `/v1/staff/work/${workId}/retry`, staff, { idempotencyKey })
      : await api("POST", `/v1/staff/work/${workId}/handled`, staff, { idempotencyKey, body: { note: String(form.get("note") ?? "") } });
  if (result.ok) return { done: intent === "retry" ? "Put back for the system to try again." : "Marked handled." };
  // Only a note that is missing or too long is the person's to fix; any other refusal is said as the API says it.
  const noteMissing = intent !== "retry" && result.problem.code === "INVALID_REQUEST";
  return { error: noteMissing ? "Say what you did, in a few words." : result.problem.title };
}

/** How long ago, in the largest whole unit. */
function age(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${Math.max(minutes, 0)} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.floor(hours / 24)} days`;
}

export default function WorkQueue() {
  const { staff, items, open, error, now } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  return (
    <main className="wide">
      <h1>Work queue</h1>
      <p className="muted">
        For {ROLE_LABEL[staff.role]}: {queueLine(open, items.length)}
      </p>
      {error ? (
        <div className="banner danger" role="alert">
          <span>{error}</span>
        </div>
      ) : null}
      {result && "error" in result ? (
        <div className="banner danger" role="alert">
          <span>{result.error}</span>
        </div>
      ) : null}
      {result && "done" in result ? (
        <div className="banner" role="status">
          <span>{result.done}</span>
        </div>
      ) : null}
      <ol className="queue">
        {items.map((item) => {
          const topic = topicOf(item.topic);
          const page = pageFor(staff.role, item.payload);
          return (
            <li key={item.id} className="card" data-topic={item.topic}>
              <div className="queue-head">
                <h2>{topic.title}</h2>
                <span className="muted">{age(now - item.createdAt)} ago</span>
              </div>
              <p>{topic.todo}</p>
              <dl className="kv">
                {subjects(item.payload).map((subject) => (
                  <div key={subject.label}>
                    <dt>{subject.label}</dt>
                    <dd className="mono">{subject.id}</dd>
                  </div>
                ))}
                {typeof item.payload["code"] === "string" ? (
                  <div>
                    <dt>Code</dt>
                    <dd className="mono">{item.payload["code"]}</dd>
                  </div>
                ) : null}
              </dl>
              {page === null ? null : (
                <Link to={page} className="btn btn-block btn-primary">
                  {page.startsWith("/disputes/") ? "Open the case" : "Open the deal"}
                </Link>
              )}
              {item.topic === "worker.set_aside" ? (
                <Form method="post" replace>
                  <input type="hidden" name="intent" value="retry" />
                  <input type="hidden" name="workId" value={item.id} />
                  <input type="hidden" name="idempotencyKey" value={`${item.key}-retry`} />
                  <button type="submit" className="btn btn-block" disabled={busy}>
                    Retry it
                  </button>
                </Form>
              ) : null}
              <Form method="post" replace className="handled">
                <input type="hidden" name="intent" value="handled" />
                <input type="hidden" name="workId" value={item.id} />
                <input type="hidden" name="idempotencyKey" value={item.key} />
                <label className="field">
                  <span>What you did</span>
                  <input className="input" name="note" required maxLength={2000} />
                </label>
                <button type="submit" className="btn btn-block" disabled={busy}>
                  Mark handled
                </button>
              </Form>
            </li>
          );
        })}
      </ol>
    </main>
  );
}
