import { randomUUID } from "node:crypto";
import { Form, Link, useActionData, useLoaderData, useNavigation } from "react-router";
import { api } from "../lib/api.server.js";
import { birrOf, text, when } from "../lib/format.js";
import { requireSameOrigin, requireStaff } from "../lib/session.server.js";
import { DECISION_REASONS, decidingChoice, decidingText, may, OUTCOME_LABEL, readDeciding, reasonText, TERM_LABEL, viewReasonIn } from "../lib/staff.js";
import { AskWhy, Back, Id, Outcome, Section, State, Table } from "../ui.js";

/**
 * A dispute case (docs/03, sections 8 and 9.2): the agreed terms first, plain to see before anything either side said,
 * then what was raised, the offers, the decision and any appeal, every step, and how the deal was agreed. A case
 * handler decides a dispute in review here; another case handler decides an appeal. The API enforces both.
 */

export function meta() {
  return [{ title: "Dispute case" }];
}

type Row = Readonly<Record<string, unknown>>;

interface Terms {
  readonly category?: string;
  readonly item?: { readonly title?: string; readonly condition?: string; readonly included?: string };
  readonly price?: unknown;
  readonly feePayer?: string;
  readonly delivery?: { readonly method?: string; readonly deadline?: number };
  readonly inspectionHours?: number;
  readonly acceptancePoints?: readonly string[];
  readonly returnRule?: string;
}

interface DisputeCase {
  readonly dispute: Row;
  readonly terms: { readonly document: Terms; readonly quote: Row } | null;
  readonly offers: readonly Row[];
  readonly appeal: Row | null;
  readonly events: readonly Row[];
  readonly agreement: { readonly versions: readonly Row[]; readonly evidence: readonly Row[] };
}

export async function loader({ request, params }: { request: Request; params: { id?: string } }) {
  const staff = await requireStaff(request);
  const id = params.id ?? "";
  // Nothing is looked up until the staff member has said why they are opening it (docs/04, section 9).
  const reason = viewReasonIn(request.url);
  // A reason was given in the address, but not one on the list: asked again, saying so.
  const again = new URL(request.url).searchParams.has("reason");
  if (reason === null) return { staff, id, reason, again, error: null, found: null, key: randomUUID() };
  const found = await api<DisputeCase>("GET", `/v1/staff/disputes/${encodeURIComponent(id)}?reason=${reason}`, staff);
  if (!found.ok && found.problem.status === 404) throw new Response("Not found", { status: 404 });
  return { staff, id, reason, error: found.ok ? null : found.problem.title, found: found.ok ? found.value : null, key: randomUUID() };
}

export async function action({ request, params }: { request: Request; params: { id?: string } }) {
  requireSameOrigin(request);
  const staff = await requireStaff(request);
  const form = await request.formData();
  const final = form.get("intent") === "final";
  const deciding = readDeciding(String(form.get("deciding") ?? ""));
  const outcome = String(form.get("outcome") ?? "");
  if (deciding === null || !Object.hasOwn(OUTCOME_LABEL, outcome)) return { error: "Choose the outcome and the agreed point or term that decides it." };
  const result = await api("POST", `/v1/staff/disputes/${encodeURIComponent(params.id ?? "")}/${final ? "final" : "decide"}`, staff, {
    idempotencyKey: String(form.get("idempotencyKey") ?? ""),
    body: { outcome, ...deciding, reason: String(form.get("reason") ?? ""), note: String(form.get("note") ?? "") },
  });
  if (result.ok) return { done: final ? "Decided finally. The money moves now." : "Decided. The money moves once the appeal time has passed with no appeal." };
  return { error: result.problem.code === "INVALID_REQUEST" ? "Choose a reason and write a note on what decided it." : result.problem.title };
}

/** The agreed terms, with the part the dispute is about marked. */
function AgreedTerms({ terms, point, term }: { terms: Terms; point: unknown; term: unknown }) {
  const marked = (name: string) => (term === name ? "disputed" : undefined);
  return (
    <>
      <dl className="kv">
        <div className={marked("item")}>
          <dt>{TERM_LABEL["item"]}</dt>
          <dd>{text(terms.item?.title)}</dd>
        </div>
        <div className={marked("condition")}>
          <dt>{TERM_LABEL["condition"]}</dt>
          <dd>{text(terms.item?.condition)}</dd>
        </div>
        <div className={marked("included")}>
          <dt>{TERM_LABEL["included"]}</dt>
          <dd>{text(terms.item?.included)}</dd>
        </div>
        <div>
          <dt>Price</dt>
          <dd>{birrOf(terms.price)}</dd>
        </div>
        <div className={marked("delivery")}>
          <dt>{TERM_LABEL["delivery"]}</dt>
          <dd>
            {text(terms.delivery?.method)} by {when(terms.delivery?.deadline)}
          </dd>
        </div>
        <div>
          <dt>Time to check</dt>
          <dd>{text(terms.inspectionHours)} hours</dd>
        </div>
        <div>
          <dt>Fee paid by · returns</dt>
          <dd>
            {text(terms.feePayer)} · {text(terms.returnRule)}
          </dd>
        </div>
      </dl>
      <h3>Acceptance points</h3>
      <ol className="points">
        {(terms.acceptancePoints ?? []).map((words, index) => (
          <li key={index} className={point === index ? "disputed" : undefined} data-point={index}>
            <span className="title">Point {index + 1}:</span> {words}
            {point === index ? <strong> · the dispute is about this point</strong> : null}
          </li>
        ))}
      </ol>
    </>
  );
}

function DecideForm({ intent, terms, chosen, keyValue, busy }: { intent: "decide" | "final"; terms: Terms; chosen: string; keyValue: string; busy: boolean }) {
  const points = terms.acceptancePoints ?? [];
  return (
    <Form method="post" replace className="decide">
      <input type="hidden" name="intent" value={intent} />
      <input type="hidden" name="idempotencyKey" value={`${keyValue}-${intent}`} />
      <fieldset className="field">
        <legend>Outcome</legend>
        {Object.entries(OUTCOME_LABEL).map(([value, label]) => (
          <label key={value} className="choice">
            <input type="radio" name="outcome" value={value} required />
            <span>{label}</span>
          </label>
        ))}
      </fieldset>
      <label className="field">
        <span>What decides it</span>
        <select name="deciding" required defaultValue={chosen}>
          {points.map((point, index) => (
            <option key={index} value={decidingChoice({ point: index })}>
              Point {index + 1}: {point}
            </option>
          ))}
          {Object.entries(TERM_LABEL).map(([term, label]) => (
            <option key={term} value={decidingChoice({ term })}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        <span>Why</span>
        <select name="reason" required defaultValue="">
          <option value="" disabled>
            Choose one
          </option>
          {DECISION_REASONS.map((reason) => (
            <option key={reason.value} value={reason.value}>
              {reason.label}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        <span>Note: what in the evidence decided it</span>
        <textarea className="input" name="note" required maxLength={2000} rows={3} />
      </label>
      <p className="small muted">
        {intent === "final"
          ? "Final: carried out at once. You must not be the case handler who decided first."
          : "Both sides are told. The money moves once the appeal time has passed with no appeal."}
      </p>
      <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
        {intent === "final" ? "Decide the appeal finally" : "Decide the dispute"}
      </button>
    </Form>
  );
}

export default function DisputePage() {
  const { staff, id, reason, again, error, found, key } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  if (reason === null)
    return (
      <main className="wide">
        <Back />
        <h1>Dispute case</h1>
        <p className="mono">{id}</p>
        <AskWhy what="This case" again={again} />
      </main>
    );
  if (found === null)
    return (
      <main className="wide">
        <Back />
        <h1>Dispute case</h1>
        <Outcome result={{ error: error ?? "" }} />
      </main>
    );
  const { dispute, terms, offers, appeal, events, agreement } = found;
  const chosen = decidingChoice(typeof dispute["point"] === "number" ? { point: dispute["point"] } : { term: String(dispute["term"] ?? "item") });
  const canDecide = may(staff.role, "dispute.decide") && terms !== null;
  const decidedFirst = dispute["decidedById"] === staff.staffId;
  return (
    <main className="wide">
      <Back />
      <div className="page-head">
        <h1>Dispute case</h1>
        <State state={dispute["state"]} />
      </div>
      <p className="mono">{id}</p>
      <p>
        <Link to={`/deals/${String(dispute["dealId"])}?reason=${reason}`}>Open the deal</Link>
      </p>
      <Outcome result={result} />

      <Section title="What was agreed">
        {terms === null ? (
          <p className="muted">The terms could not be found.</p>
        ) : (
          <AgreedTerms terms={terms.document} point={dispute["point"]} term={dispute["term"]} />
        )}
        <p className="small muted">Version {text(dispute["termsVersion"])} of the terms: the one both sides accepted.</p>
      </Section>

      <Section title="What was raised">
        <dl className="kv">
          <div>
            <dt>Opened by</dt>
            <dd>
              {text(dispute["openedBy"])} <span className="mono">{text(dispute["openedById"])}</span>
            </dd>
          </div>
          <div>
            <dt>Reason</dt>
            <dd className="mono">{text(dispute["reason"])}</dd>
          </div>
          <div>
            <dt>Opened</dt>
            <dd>{when(dispute["openedAt"])}</dd>
          </div>
          <div>
            <dt>Time to agree ends</dt>
            <dd>{when(dispute["negotiationEndsAt"])}</dd>
          </div>
        </dl>
        <p className="statement">{text(dispute["statement"])}</p>
      </Section>

      <Section title="Offers between the two sides">
        <Table head={["Made by", "Offer", "State", "Made", "Closed"]} empty={offers.length === 0}>
          {offers.map((offer) => (
            <tr key={String(offer["id"])}>
              <td>{text(offer["madeBy"])}</td>
              <td className="mono">{text(offer["kind"])}</td>
              <td>
                <State state={offer["state"]} />
              </td>
              <td>{when(offer["madeAt"])}</td>
              <td>{when(offer["closedAt"])}</td>
            </tr>
          ))}
        </Table>
      </Section>

      {dispute["outcome"] !== null && dispute["outcome"] !== undefined ? (
        <Section title="The decision">
          <dl className="kv">
            <div>
              <dt>Outcome</dt>
              <dd>{OUTCOME_LABEL[String(dispute["outcome"])] ?? text(dispute["outcome"])}</dd>
            </div>
            <div>
              <dt>Decided by</dt>
              <dd>
                <span className="mono">{text(dispute["decidedById"] ?? "both sides, by an offer")}</span> · {when(dispute["decidedAt"])}
              </dd>
            </div>
            <div>
              <dt>What decided it</dt>
              <dd>{decidingText(dispute["decidingPoint"], dispute["decidingTerm"])}</dd>
            </div>
            <div>
              <dt>Why</dt>
              <dd>{reasonText(dispute["decisionReason"])}</dd>
            </div>
            <div>
              <dt>Appeal until</dt>
              <dd>{when(dispute["appealUntil"])}</dd>
            </div>
          </dl>
          <p className="statement">{text(dispute["decisionNote"])}</p>
        </Section>
      ) : null}

      {appeal !== null ? (
        <Section title="The appeal">
          <dl className="kv">
            <div>
              <dt>Appealed by</dt>
              <dd>
                {text(appeal["by"])} <span className="mono">{text(appeal["byId"])}</span> · {when(appeal["at"])}
              </dd>
            </div>
            <div>
              <dt>Final outcome</dt>
              <dd>{appeal["finalOutcome"] ? (OUTCOME_LABEL[String(appeal["finalOutcome"])] ?? text(appeal["finalOutcome"])) : "Not decided yet"}</dd>
            </div>
            {appeal["finalById"] ? (
              <>
                <div>
                  <dt>Decided finally by</dt>
                  <dd>
                    <span className="mono">{text(appeal["finalById"])}</span> · {when(appeal["finalAt"])}
                  </dd>
                </div>
                <div>
                  <dt>What decided it finally</dt>
                  <dd>{decidingText(appeal["finalPoint"], appeal["finalTerm"])}</dd>
                </div>
                <div>
                  <dt>Why</dt>
                  <dd>{reasonText(appeal["finalReason"])}</dd>
                </div>
              </>
            ) : null}
          </dl>
          <p className="statement">{text(appeal["statement"])}</p>
          {appeal["finalNote"] ? <p className="statement">{text(appeal["finalNote"])}</p> : null}
        </Section>
      ) : null}

      {canDecide && dispute["state"] === "IN_REVIEW" ? (
        <Section title="Decide" id="decide">
          <DecideForm intent="decide" terms={(terms as { document: Terms }).document} chosen={chosen} keyValue={key} busy={busy} />
        </Section>
      ) : null}
      {canDecide && dispute["state"] === "APPEALED" ? (
        <Section title="Decide the appeal" id="decide">
          {decidedFirst ? (
            <p className="muted">You decided this dispute first. Another case handler decides the appeal.</p>
          ) : (
            <DecideForm intent="final" terms={(terms as { document: Terms }).document} chosen={chosen} keyValue={key} busy={busy} />
          )}
        </Section>
      ) : null}

      <Section title="Every step">
        <Table head={["When", "Step", "From → to", "By"]} empty={events.length === 0}>
          {events.map((event, index) => (
            <tr key={`${String(event["at"])}-${index}`}>
              <td>{when(event["at"])}</td>
              <td className="mono">{text(event["event"])}</td>
              <td className="mono">
                {text(event["from"])} → {text(event["to"])}
              </td>
              <td className="mono">
                {text(event["actor"])}
                {event["actorId"] ? ` ${String(event["actorId"])}` : ""}
              </td>
            </tr>
          ))}
        </Table>
      </Section>

      <Section title="How the deal was agreed">
        <Table head={["Version", "Proposed by", "Reason for the change", "When", "Fingerprint"]} empty={agreement.versions.length === 0}>
          {agreement.versions.map((version) => (
            <tr key={String(version["version"])}>
              <td>{text(version["version"])}</td>
              <td>{text(version["proposedBy"])}</td>
              <td className="wrap">{text(version["reason"])}</td>
              <td>{when(version["at"])}</td>
              <td>
                <Id id={version["fingerprint"]} />
              </td>
            </tr>
          ))}
        </Table>
        <h3>Confirmations and acceptances</h3>
        <Table head={["When", "Version", "Side", "Person", "Level", "Action", "Point"]} empty={agreement.evidence.length === 0}>
          {agreement.evidence.map((row, index) => (
            <tr key={`${String(row["at"])}-${index}`}>
              <td>{when(row["at"])}</td>
              <td>{text(row["version"])}</td>
              <td>{text(row["side"])}</td>
              <td className="mono">{text(row["userId"])}</td>
              <td>{text(row["level"])}</td>
              <td className="mono">{text(row["action"])}</td>
              <td className="mono">{text(row["point"])}</td>
            </tr>
          ))}
        </Table>
      </Section>
    </main>
  );
}
