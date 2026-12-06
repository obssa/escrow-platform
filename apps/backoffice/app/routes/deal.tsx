import { randomUUID } from "node:crypto";
import { Form, Link, useActionData, useLoaderData, useNavigation } from "react-router";
import { api } from "../lib/api.server.js";
import { birr, text, when } from "../lib/format.js";
import { requireSameOrigin, requireStaff } from "../lib/session.server.js";
import { may, REQUEUE_REASONS, type Tool, toolsFor, viewReasonIn } from "../lib/staff.js";
import { AskWhy, Back, Id, Outcome, Section, State, Table } from "../ui.js";

/**
 * The deal inspector (docs/03, section 9.2): where one deal's money is and what moved it. Read only, except for the
 * payout and refund tools, each its own API call with its own rules: approve a payout, send one again after fixing
 * what stopped it, or reconcile a hold. The API decides every one; this page only offers the tools that fit.
 */

export function meta() {
  return [{ title: "Deal" }];
}

type Row = Readonly<Record<string, unknown>>;

interface Inspection {
  readonly deal: Row;
  readonly holdings: readonly Row[];
  readonly payments: readonly Row[];
  readonly payouts: readonly Row[] | null;
  readonly refunds: readonly Row[] | null;
  readonly disputes: readonly Row[];
  readonly events: readonly Row[];
  readonly decisions: readonly Row[];
  readonly ledger: readonly (Row & { readonly lines: readonly Row[] })[] | null;
}

export async function loader({ request, params }: { request: Request; params: { id?: string } }) {
  const staff = await requireStaff(request);
  const id = params.id ?? "";
  // Nothing is looked up until the staff member has said why they are opening it (docs/04, section 9).
  const reason = viewReasonIn(request.url);
  // A reason was given in the address, but not one on the list: asked again, saying so.
  const again = new URL(request.url).searchParams.has("reason");
  if (reason === null) return { staff, id, reason, again, error: null, inspection: null };
  const found = await api<Inspection>("GET", `/v1/staff/deals/${encodeURIComponent(id)}?reason=${reason}`, staff);
  if (!found.ok && found.problem.status === 404) throw new Response("Not found", { status: 404 });
  if (!found.ok) return { staff, id, reason, error: found.problem.title, inspection: null };
  // A fresh key for each tool on the page, so sending one twice does it once.
  const keyed = (rows: readonly Row[] | null) => rows?.map((row) => ({ ...row, key: randomUUID() })) ?? null;
  return { staff, id, reason, error: null, inspection: { ...found.value, payouts: keyed(found.value.payouts), refunds: keyed(found.value.refunds) } };
}

const PATH: Readonly<Record<Tool, string>> = { approve: "approve", requeue: "requeue", lift: "lift-hold", resolve: "resolve-hold" };

const DONE: Readonly<Record<Tool, string>> = {
  approve: "Approved. It is sent once any waiting time has passed.",
  requeue: "Put back to be sent.",
  lift: "Hold lifted. It can be sent again.",
  resolve: "Booked as made by the earlier attempt, once.",
};

export async function action({ request }: { request: Request }) {
  requireSameOrigin(request);
  const staff = await requireStaff(request);
  const form = await request.formData();
  const tool = String(form.get("tool") ?? "") as Tool;
  const kind = String(form.get("kind") ?? "");
  if (!Object.hasOwn(PATH, tool) || (kind !== "payout" && kind !== "refund") || (tool === "approve" && kind !== "payout"))
    return { error: "That tool does not exist." };
  // Resolving a hold books money as paid: the person says they checked with the provider first.
  if (tool === "resolve" && form.get("checked") !== "yes") return { error: "Tick the box to say the provider confirmed the earlier attempt." };
  const target = `/v1/staff/${kind}s/${encodeURIComponent(String(form.get("id") ?? ""))}/${PATH[tool]}`;
  const idempotencyKey = String(form.get("idempotencyKey") ?? "");
  const result = await api(
    "POST",
    target,
    staff,
    tool === "requeue" ? { idempotencyKey, body: { reason: String(form.get("reason") ?? "") } } : { idempotencyKey },
  );
  return result.ok ? { done: DONE[tool] } : { error: result.problem.title };
}

function Tools({
  kind,
  transfer,
  role,
  busy,
}: {
  kind: "payout" | "refund";
  transfer: Row & { key: string };
  role: Parameters<typeof toolsFor>[0];
  busy: boolean;
}) {
  const tools = toolsFor(role, kind, { state: transfer["state"], hold: transfer["hold"] } as { state: string; hold: unknown });
  if (tools.length === 0) return null;
  const hidden = (tool: Tool) => (
    <>
      <input type="hidden" name="tool" value={tool} />
      <input type="hidden" name="kind" value={kind} />
      <input type="hidden" name="id" value={String(transfer["id"])} />
      <input type="hidden" name="idempotencyKey" value={`${transfer.key}-${tool}`} />
    </>
  );
  return (
    <div className="tools">
      {tools.includes("approve") ? (
        <Form method="post" replace>
          {hidden("approve")}
          <button type="submit" className="btn btn-primary" disabled={busy}>
            Approve this payout
          </button>
        </Form>
      ) : null}
      {tools.includes("requeue") ? (
        <Form method="post" replace>
          {hidden("requeue")}
          <label className="field">
            <span>What was fixed</span>
            <select name="reason" required defaultValue="">
              <option value="" disabled>
                Choose one
              </option>
              {REQUEUE_REASONS.filter((reason) => kind === "payout" || reason.value !== "APPROVAL_RECONSIDERED").map((reason) => (
                <option key={reason.value} value={reason.value}>
                  {reason.label}
                </option>
              ))}
            </select>
          </label>
          <button type="submit" className="btn" disabled={busy}>
            Send it again
          </button>
        </Form>
      ) : null}
      {tools.includes("lift") ? (
        <Form method="post" replace>
          {hidden("lift")}
          <button type="submit" className="btn" disabled={busy}>
            Lift the hold
          </button>
          <p className="small muted">Refused while the provider still says the earlier attempt was made.</p>
        </Form>
      ) : null}
      {tools.includes("resolve") ? (
        <Form method="post" replace>
          {hidden("resolve")}
          <label className="choice">
            <input type="checkbox" name="checked" value="yes" required />
            <span>The provider confirmed the earlier attempt {kind === "payout" ? "paid the seller" : "gave the money back"}</span>
          </label>
          <button type="submit" className="btn" disabled={busy}>
            Book it as made
          </button>
        </Form>
      ) : null}
    </div>
  );
}

function Transfers({
  kind,
  rows,
  role,
  busy,
}: {
  kind: "payout" | "refund";
  rows: readonly (Row & { key: string })[];
  role: Parameters<typeof toolsFor>[0];
  busy: boolean;
}) {
  // The tools sit under the table, one block per payout or refund that has any: on a phone a wide table scrolls
  // sideways, and a button at its far edge would be out of sight.
  const withTools = rows.filter((row) => toolsFor(role, kind, { state: String(row["state"]), hold: row["hold"] }).length > 0);
  return (
    <>
      <Table head={["Id", "State", "Amount", "Attempt", "Needs", "Hold", "Created"]} empty={rows.length === 0}>
        {rows.map((row) => (
          <tr key={String(row["id"])} data-transfer={String(row["id"])}>
            <td>
              <Id id={row["id"]} />
            </td>
            <td>
              <State state={row["state"]} />
            </td>
            <td className="right">{birr(row["amount"])}</td>
            <td className="right">{text(row["attempt"])}</td>
            <td className="mono">{text(row["attention"])}</td>
            <td className="mono">{text(row["hold"])}</td>
            <td>{when(row["createdAt"])}</td>
          </tr>
        ))}
      </Table>
      {withTools.map((row) => (
        <div key={String(row["id"])} className="tool-block" data-tools={String(row["id"])}>
          <h3>
            {kind === "payout" ? "Payout" : "Refund"} <Id id={row["id"]} /> · {birr(row["amount"])}
          </h3>
          <Tools kind={kind} transfer={row} role={role} busy={busy} />
        </div>
      ))}
    </>
  );
}

export default function Deal() {
  const { staff, id, reason, again, error, inspection } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  if (reason === null)
    return (
      <main className="wide">
        <Back />
        <h1>Deal</h1>
        <p className="mono">{id}</p>
        <AskWhy what="This deal" again={again} />
      </main>
    );
  if (inspection === null)
    return (
      <main className="wide">
        <Back />
        <h1>Deal</h1>
        <Outcome result={{ error: error ?? "" }} />
      </main>
    );
  const { deal } = inspection;
  return (
    <main className="wide">
      <Back />
      <div className="page-head">
        <h1>Deal</h1>
        <State state={deal["state"]} />
      </div>
      <p className="mono">{id}</p>
      <Outcome result={result} />

      <Section title="About the deal">
        <dl className="kv">
          <div>
            <dt>Category</dt>
            <dd>{text(deal["category"])}</dd>
          </div>
          <div>
            <dt>Buyer</dt>
            <dd className="mono">{text(deal["buyerId"])}</dd>
          </div>
          <div>
            <dt>Seller</dt>
            <dd className="mono">{text(deal["sellerId"])}</dd>
          </div>
          <div>
            <dt>Terms version · rule set</dt>
            <dd>
              {text(deal["termsVersion"])} · {text(deal["ruleSetVersion"])}
            </dd>
          </div>
          <div>
            <dt>Proposed</dt>
            <dd>{when(deal["createdAt"])}</dd>
          </div>
          <div>
            <dt>Pay by</dt>
            <dd>{when(deal["fundingDeadline"])}</dd>
          </div>
          <div>
            <dt>Checking ends</dt>
            <dd>{when(deal["inspectionEndsAt"])}</dd>
          </div>
        </dl>
      </Section>

      <Section title="Money held">
        <Table head={["Holding", "State", "Amount", ...(inspection.ledger === null ? [] : ["In the ledger now"])]} empty={inspection.holdings.length === 0}>
          {inspection.holdings.map((row) => (
            <tr key={String(row["id"])}>
              <td>
                <Id id={row["id"]} />
              </td>
              <td>
                <State state={row["state"]} />
              </td>
              <td className="right">{birr(row["amount"])}</td>
              {inspection.ledger === null ? null : <td className="right">{birr(row["held"])}</td>}
            </tr>
          ))}
        </Table>
      </Section>

      <Section title="Payments">
        <Table head={["Payment", "State", "Result", "Amount", "Started", "Watched until"]} empty={inspection.payments.length === 0}>
          {inspection.payments.map((row) => (
            <tr key={String(row["id"])}>
              <td>
                <Id id={row["id"]} />
              </td>
              <td>
                <State state={row["state"]} />
              </td>
              <td className="mono">{text(row["result"] ?? row["reason"])}</td>
              <td className="right">{birr(row["amount"])}</td>
              <td>{when(row["createdAt"])}</td>
              <td>{when(row["watchUntil"])}</td>
            </tr>
          ))}
        </Table>
      </Section>

      {inspection.payouts === null || inspection.refunds === null ? (
        <Section title="Payouts and refunds">
          <p className="muted">Not shown for your role.</p>
        </Section>
      ) : (
        <>
          <Section title="Payouts" id="payouts">
            <Transfers kind="payout" rows={inspection.payouts} role={staff.role} busy={busy} />
          </Section>
          <Section title="Refunds" id="refunds">
            <Transfers kind="refund" rows={inspection.refunds} role={staff.role} busy={busy} />
          </Section>
        </>
      )}

      <Section title="Disputes">
        <Table head={["Dispute", "State", "Opened by", "Reason", "Outcome", "Opened"]} empty={inspection.disputes.length === 0}>
          {inspection.disputes.map((row) => (
            <tr key={String(row["id"])}>
              <td>
                {may(staff.role, "dispute.read") ? <Link to={`/disputes/${String(row["id"])}?reason=${reason}`}>Open the case</Link> : <Id id={row["id"]} />}
              </td>
              <td>
                <State state={row["state"]} />
              </td>
              <td>{text(row["openedBy"])}</td>
              <td className="mono">{text(row["reason"])}</td>
              <td className="mono">{text(row["outcome"])}</td>
              <td>{when(row["openedAt"])}</td>
            </tr>
          ))}
        </Table>
      </Section>

      <Section title="History">
        <Table head={["When", "Event", "From → to", "By"]} empty={inspection.events.length === 0}>
          {inspection.events.map((row, index) => (
            <tr key={`${String(row["at"])}-${index}`}>
              <td>{when(row["at"])}</td>
              <td className="mono">{text(row["event"])}</td>
              <td className="mono">
                {text(row["from"])} → {text(row["to"])}
              </td>
              <td className="mono">
                {text(row["actor"])}
                {row["actorId"] ? ` ${String(row["actorId"])}` : ""}
              </td>
            </tr>
          ))}
        </Table>
      </Section>

      <Section title="Decisions by the rules">
        <Table head={["When", "Kind", "Outcome", "Rule set"]} empty={inspection.decisions.length === 0}>
          {inspection.decisions.map((row, index) => (
            <tr key={`${String(row["at"])}-${index}`}>
              <td>{when(row["at"])}</td>
              <td className="mono">{text(row["kind"])}</td>
              <td className="mono">{text(row["outcome"])}</td>
              <td>{text(row["ruleSetVersion"])}</td>
            </tr>
          ))}
        </Table>
      </Section>

      <Section title="Ledger">
        {inspection.ledger === null ? (
          <p className="muted">Not shown for your role.</p>
        ) : inspection.ledger.length === 0 ? (
          <p className="muted">No entries.</p>
        ) : (
          <ol className="entries">
            {inspection.ledger.map((entry) => (
              <li key={String(entry["id"])}>
                <p>
                  <strong className="mono">{text(entry["event"])}</strong> <span className="muted">· {when(entry["postedAt"])}</span>
                </p>
                <Table head={["Account", "Debit", "Credit"]}>
                  {entry.lines.map((line, index) => (
                    <tr key={`${String(line["account"])}-${index}`}>
                      <td className="mono">{text(line["account"])}</td>
                      <td className="right">{line["direction"] === "debit" ? birr(line["amount"]) : ""}</td>
                      <td className="right">{line["direction"] === "credit" ? birr(line["amount"]) : ""}</td>
                    </tr>
                  ))}
                </Table>
              </li>
            ))}
          </ol>
        )}
      </Section>
    </main>
  );
}
