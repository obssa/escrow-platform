import { randomUUID } from "node:crypto";
import { useEffect } from "react";
import { data, Form, Link, useActionData, useLoaderData, useNavigation, useRevalidator } from "react-router";
import { api } from "../lib/api.server.js";
import {
  aboutText,
  DECISION_REASON_LABEL,
  DELIVERY_LABEL,
  type DealView,
  DISPUTE_REASON_LABEL,
  DISPUTE_REASONS,
  DISPUTE_TERM_LABEL,
  FEE_PAYER_LABEL,
  outcomeText,
  plainWords,
  RETURN_LABEL,
  STEPS,
  stepOf,
} from "../lib/deal.js";
import { birr, bothCalendars, KEY_POINT_TEXT, problemMessage, status } from "../lib/format.js";
import { requireSameOrigin, requireUser } from "../lib/session.server.js";

/**
 * One deal, for either side, at every stage. Every action is a real form, so it works before the page
 * has finished loading and with JavaScript off (docs/05, principle 9). Each form carries its own
 * idempotency key, made when the page is drawn, so sending it twice does the thing once.
 */

export function meta() {
  return [{ title: "Your deal" }];
}

const FORMS = [
  "confirm",
  "accept",
  "pay",
  "testPay",
  "deliver",
  "acceptDelivery",
  "handoverCode",
  "handover",
  "cancel",
  "askCancel",
  "answerCancel",
  "withdrawCancel",
  "openDispute",
  "offer",
  "answerOffer",
  "withdrawOffer",
  "appeal",
] as const;

export async function loader({ request, params }: { request: Request; params: { id?: string } }) {
  const userId = await requireUser(request);
  const deal = await api<DealView>("GET", `/v1/deals/${encodeURIComponent(params.id ?? "")}`, { user: userId });
  if (!deal.ok) {
    if (deal.problem.status === 404) throw data("Not found", { status: 404 });
    throw data(problemMessage(deal.problem.code), { status: deal.problem.status });
  }
  const keys = Object.fromEntries(FORMS.map((name) => [name, randomUUID()])) as Record<(typeof FORMS)[number], string>;
  // The server's time, so deadlines on the page do not depend on the clock of the device that shows it.
  return { deal: deal.value, keys, userId, now: Date.now() };
}

interface Payment {
  readonly paymentId: string;
  readonly state: string;
  readonly amount: { readonly amount: string; readonly currency: string };
  readonly checkoutUrl: string | null;
}

type ActionResult = {
  readonly error?: string;
  readonly payment?: Payment;
  readonly paid?: boolean;
  /** The handover code, shown to the buyer once. Null when the same request was answered before (ask again). */
  readonly handoverCode?: string | null;
};

export async function action({ request, params }: { request: Request; params: { id?: string } }): Promise<ActionResult> {
  requireSameOrigin(request);
  const userId = await requireUser(request);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");
  const key = String(form.get("idempotencyKey") ?? "");
  const version = Number(form.get("version"));
  const id = encodeURIComponent(params.id ?? "");
  const call = (path: string, body?: unknown) => api<unknown>("POST", path, { user: userId, idempotencyKey: key, ...(body === undefined ? {} : { body }) });

  let result: Awaited<ReturnType<typeof call>>;
  switch (intent) {
    case "confirm":
      result = await call(`/v1/deals/${id}/key-points/${encodeURIComponent(String(form.get("point") ?? ""))}/confirm`, { version });
      break;
    case "accept":
      result = await call(`/v1/deals/${id}/accept`, { version });
      break;
    case "pay": {
      const payment = await api<Payment>("POST", `/v1/deals/${id}/payments`, { user: userId });
      return payment.ok ? { payment: payment.value } : { error: problemMessage(payment.problem.code) };
    }
    case "testPay": {
      const paid = await api<unknown>("POST", `/v1/test/payments/${encodeURIComponent(String(form.get("paymentId") ?? ""))}/pay`, { user: userId });
      return paid.ok ? { paid: true } : { error: problemMessage(paid.problem.code) };
    }
    case "deliver":
      result = await call(`/v1/deals/${id}/deliver`);
      break;
    case "acceptDelivery":
      result = await call(`/v1/deals/${id}/accept-delivery`);
      break;
    case "cancel":
      result = await call(`/v1/deals/${id}/cancel`);
      break;
    case "askCancel":
      result = await call(`/v1/deals/${id}/cancel-requests`);
      break;
    case "answerCancel":
      result = await call(`/v1/deals/${id}/cancel-requests/${encodeURIComponent(String(form.get("requestId") ?? ""))}/answer`, {
        agree: form.get("agree") === "yes",
      });
      break;
    case "openDispute": {
      // "point:N" or "term:name", from the list of what the dispute can be about.
      const [kind, value] = String(form.get("about") ?? "").split(":");
      const about = kind === "point" ? { point: Number(value) } : { term: value };
      result = await call(`/v1/deals/${id}/disputes`, { reason: String(form.get("reason") ?? ""), statement: String(form.get("statement") ?? ""), ...about });
      if (!result.ok && result.problem.status === 400) return { error: "Choose a reason and what it is about, and say what happened." };
      break;
    }
    case "offer":
      result = await call(`/v1/deals/${id}/dispute-offers`, { kind: String(form.get("kind") ?? "") });
      break;
    case "answerOffer":
      result = await call(`/v1/deals/${id}/dispute-offers/${encodeURIComponent(String(form.get("offerId") ?? ""))}/answer`, {
        accept: form.get("accept") === "yes",
      });
      break;
    case "withdrawOffer":
      result = await call(`/v1/deals/${id}/dispute-offers/${encodeURIComponent(String(form.get("offerId") ?? ""))}/withdraw`);
      break;
    case "appeal":
      result = await call(`/v1/deals/${id}/disputes/appeal`, { statement: String(form.get("statement") ?? "") });
      if (!result.ok && result.problem.status === 400) return { error: "Say why you appeal the decision." };
      break;
    case "withdrawCancel":
      result = await call(`/v1/deals/${id}/cancel-requests/${encodeURIComponent(String(form.get("requestId") ?? ""))}/withdraw`);
      break;
    case "handoverCode": {
      const issued = await api<{ readonly code: string | null }>("POST", `/v1/deals/${id}/handover-code`, { user: userId, idempotencyKey: key });
      return issued.ok ? { handoverCode: issued.value.code } : { error: problemMessage(issued.problem.code) };
    }
    case "handover": {
      const entered = await api<{ readonly accepted: boolean; readonly triesLeft?: number }>("POST", `/v1/deals/${id}/handover`, {
        user: userId,
        idempotencyKey: key,
        body: { code: String(form.get("code") ?? "").trim() },
      });
      if (!entered.ok) return { error: entered.problem.status === 400 ? "Enter the six digits of the buyer's code." : problemMessage(entered.problem.code) };
      if (entered.value.accepted) return {};
      const left = entered.value.triesLeft ?? 0;
      return {
        error:
          left > 0
            ? `That is not the buyer's code. ${left} ${left === 1 ? "try" : "tries"} left.`
            : "That was the last try. The code is locked: the buyer can get a new one.",
      };
    }
    default:
      return { error: "That action is not available." };
  }
  if (!result.ok) {
    if (result.problem.code === "TERMS_CHANGED") return { error: "The terms changed since you opened this page. Read them again below before you confirm." };
    return { error: problemMessage(result.problem.code) };
  }
  return {};
}

function When({ at }: { readonly at: number }) {
  const both = bothCalendars(at);
  return (
    <span>
      {both.gregorian} <span className="muted">({both.ethiopian} in the Ethiopian calendar)</span>
    </span>
  );
}

/** What happens next, for this side, in this state. */
function Next({ deal, now }: { readonly deal: DealView; readonly now: number }) {
  const buyer = deal.yourSide === "buyer";
  switch (deal.state) {
    case "PROPOSED":
      return deal.agreement.yourMissingPoints.length > 0 || !deal.agreement[deal.yourSide].accepted ? (
        <p>Read the terms below, confirm each key point, then accept.</p>
      ) : (
        <p>
          You have accepted. Waiting for the other side to accept by <When at={deal.acceptanceDeadline} />.
        </p>
      );
    case "AGREED":
      return buyer ? (
        <p>Both sides agreed. Pay now; the money is held until you have the item.</p>
      ) : (
        <p>
          Both sides agreed. Waiting for the buyer to pay
          {deal.fundingDeadline ? (
            <>
              {" "}
              by <When at={deal.fundingDeadline} />
            </>
          ) : null}
          . Do not hand over anything yet.
        </p>
      );
    case "ACTIVE":
      if (deal.terms.document.delivery.method === "in_person_code") {
        return buyer ? (
          <p>The money is held. Meet the seller. Give your handover code only when you have the item and it is as agreed.</p>
        ) : (
          <p>The money is held. Hand the item over. When the buyer is happy, they give you a code to enter here.</p>
        );
      }
      return buyer ? (
        <p>The money is held. Wait for the seller to deliver.</p>
      ) : (
        <p>The money is held. You can now deliver. Mark the deal delivered when you have.</p>
      );
    case "DELIVERED":
    case "INSPECTING":
      return buyer ? (
        <p>
          Check the item against every point below
          {deal.inspectionEndsAt ? (
            <>
              {" "}
              before <When at={deal.inspectionEndsAt} />
            </>
          ) : null}
          . Accept when you are happy.
        </p>
      ) : (
        <p>
          The buyer is checking the item
          {deal.inspectionEndsAt ? (
            <>
              {" "}
              until <When at={deal.inspectionEndsAt} />
            </>
          ) : null}
          .
        </p>
      );
    case "ACCEPTED":
      return <p>The money is released to the seller and on its way.</p>;
    case "COMPLETED":
      return <p>Done. The seller has been paid.</p>;
    case "DISPUTED":
      switch (deal.dispute?.state) {
        case "NEGOTIATING":
          if (now >= deal.dispute.negotiationEndsAt) return <p>The money is frozen. The time to agree is over: a case handler takes the case now.</p>;
          return (
            <p>
              The money is frozen. You can agree an outcome together until <When at={deal.dispute.negotiationEndsAt} />; after that a case handler decides.
            </p>
          );
        case "IN_REVIEW":
          return <p>The money is frozen. A case handler is deciding, using the agreed terms and what you both said.</p>;
        case "DECIDED":
          if (deal.dispute.decision !== null && now >= deal.dispute.decision.appealUntil)
            return <p>A case handler has decided, and the time to appeal is over: the decision is being carried out.</p>;
          return (
            <p>
              A case handler has decided. Either side can appeal until <When at={deal.dispute.decision?.appealUntil ?? 0} />; then the decision is carried out.
            </p>
          );
        case "APPEALED":
          return <p>The decision was appealed. Another case handler decides finally; the money stays frozen until then.</p>;
        default:
          return <p>The money is frozen while the problem is settled.</p>;
      }
    case "CANCELLED":
    case "EXPIRED": {
      const ended = deal.state === "CANCELLED" ? "The deal is cancelled." : "The deal expired.";
      // Money may have been paid after all (a payment that went through after the deal ended): it is going back.
      if (deal.moneyBack !== null)
        return deal.moneyBack.returned ? (
          <p>
            {ended} {birr(deal.moneyBack.amount)} has been returned to the buyer.
          </p>
        ) : (
          <p>
            {ended} {birr(deal.moneyBack.amount)} is on its way back to the buyer.
          </p>
        );
      return <p>{ended} Nothing was paid, so nothing needs to be returned.</p>;
    }
    default:
      return <p>{status(deal.state).label}.</p>;
  }
}

function useWaitForPayment(waiting: boolean) {
  const revalidator = useRevalidator();
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => {
      if (revalidator.state === "idle") void revalidator.revalidate();
    }, 1500);
    return () => clearInterval(timer);
  }, [waiting, revalidator]);
}

export default function DealPage() {
  const { deal, keys, now } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const navigation = useNavigation();
  const busy = navigation.state !== "idle";
  const chip = status(deal.state);
  const d = deal.terms.document;
  const q = deal.terms.quote;
  const buyer = deal.yourSide === "buyer";
  const mine = deal.agreement[deal.yourSide];
  const waitingForPayment = deal.state === "AGREED" && result?.paid === true;
  useWaitForPayment(waitingForPayment);

  const held = ["ACTIVE", "DELIVERED", "INSPECTING", "RETURNING", "DISPUTED"].includes(deal.state);
  const inPerson = d.delivery.method === "in_person_code";
  const other = buyer ? "seller" : "buyer";
  const ended = deal.state === "CANCELLED" || deal.state === "EXPIRED";
  const where = held
    ? "Held for this deal"
    : deal.state === "ACCEPTED" || deal.state === "COMPLETED"
      ? "Released to the seller"
      : deal.moneyBack !== null && ended
        ? deal.moneyBack.returned
          ? "Returned to the buyer"
          : "Being returned to the buyer"
        : ended
          ? "Nothing was paid"
          : "Not paid yet";
  const request = deal.state === "ACTIVE" ? deal.cancelRequest : null;
  const theyAsked = request !== null && request.askedBy !== deal.yourSide;

  return (
    <main aria-busy={busy}>
      <section className="card moneybox" aria-labelledby="deal-heading">
        <p className="eyebrow">
          Deal {deal.id.slice(0, 8)} · you are the {deal.yourSide}
        </p>
        <h1 id="deal-heading">{d.item.title}</h1>
        <span className={`chip ${chip.tone}`} data-state={deal.state}>
          {chip.label}
        </span>
        <p className="amount">{birr(deal.moneyBack !== null && ended ? deal.moneyBack.amount : q.buyerPays)}</p>
        <p className="where">{where}</p>
        <div className="next">
          <p className="eyebrow">What happens next</p>
          <Next deal={deal} now={now} />
        </div>
      </section>

      {/* Money this deal could not use (a second or wrong payment) is going back, even while the deal goes on. */}
      {deal.moneyBack !== null && !ended ? (
        <div className="banner" role="status">
          <span>
            {birr(deal.moneyBack.amount)} paid that this deal could not use {deal.moneyBack.returned ? "has been returned" : "is on its way back"} to the buyer.
          </span>
        </div>
      ) : null}

      {result?.error ? (
        <div className="banner danger" role="alert">
          <span>{result.error}</span>
        </div>
      ) : null}

      {deal.dispute !== null && (deal.state === "DISPUTED" || deal.dispute.state === "CLOSED") ? (
        <DisputeCard deal={deal} keys={keys} busy={busy} now={now} />
      ) : null}

      {/* The other side asked to cancel: a decision for this person, so it comes first. */}
      {theyAsked ? (
        <section className="card" aria-labelledby="cancel-asked-heading">
          <h2 id="cancel-asked-heading">The {other} asks to cancel</h2>
          <p>
            If you agree, the deal ends and {buyer ? "you get" : "the buyer gets"} the money back: {birr(q.buyerPays)}
            {buyer ? "" : ". You will not be paid for this deal"}. If you keep the deal, it goes on as agreed.
          </p>
          <div className="actions">
            <Form method="post" replace>
              <input type="hidden" name="intent" value="answerCancel" />
              <input type="hidden" name="requestId" value={request.id} />
              <input type="hidden" name="agree" value="yes" />
              <input type="hidden" name="idempotencyKey" value={`${keys.answerCancel}-yes`} />
              <button type="submit" className="btn btn-block" disabled={busy}>
                Agree to cancel
              </button>
            </Form>
            <Form method="post" replace>
              <input type="hidden" name="intent" value="answerCancel" />
              <input type="hidden" name="requestId" value={request.id} />
              <input type="hidden" name="agree" value="no" />
              <input type="hidden" name="idempotencyKey" value={`${keys.answerCancel}-no`} />
              <button type="submit" className="btn btn-block" disabled={busy}>
                Keep the deal
              </button>
            </Form>
          </div>
        </section>
      ) : null}

      {/* This side's own request, waiting: shown near the top so it is not missed. */}
      {request !== null && !theyAsked ? (
        <section className="card" aria-labelledby="cancel-mine-heading">
          <h2 id="cancel-mine-heading">You asked to cancel</h2>
          <p className="muted">
            Waiting for the {other} to answer. Until they agree, the deal goes on as agreed. Asked <When at={request.askedAt} />.
          </p>
          <Form method="post" replace>
            <input type="hidden" name="intent" value="withdrawCancel" />
            <input type="hidden" name="requestId" value={request.id} />
            <input type="hidden" name="idempotencyKey" value={keys.withdrawCancel} />
            <button type="submit" className="btn btn-block" disabled={busy}>
              Withdraw my request
            </button>
          </Form>
        </section>
      ) : null}

      {/* The one main action for this side, at this stage. */}
      {deal.state === "AGREED" && buyer ? (
        result?.payment && !waitingForPayment ? (
          <section className="card" aria-labelledby="pay-heading">
            <h2 id="pay-heading">Pay {birr(result.payment.amount)}</h2>
            <p className="muted">In test mode the payment page is simulated. With a real provider you would pay with telebirr, CBE Birr or a bank there.</p>
            <Form method="post" replace>
              <input type="hidden" name="intent" value="testPay" />
              <input type="hidden" name="paymentId" value={result.payment.paymentId} />
              <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
                Pay now (test)
              </button>
            </Form>
          </section>
        ) : waitingForPayment ? (
          <div className="banner" role="status">
            <span>
              Payment sent. Waiting for the provider to confirm it; this page updates by itself. <Link to=".">Check again</Link>
            </span>
          </div>
        ) : (
          <Form method="post" replace className="card">
            <input type="hidden" name="intent" value="pay" />
            <input type="hidden" name="idempotencyKey" value={keys.pay} />
            <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
              Pay {birr(q.buyerPays)}
            </button>
          </Form>
        )
      ) : null}

      {deal.state === "ACTIVE" && inPerson && buyer ? (
        <section className="card" aria-labelledby="code-heading">
          <h2 id="code-heading">Your handover code</h2>
          <p className="banner warn" role="note">
            Give this code to the seller only when you have the item and every point below is true. Giving it releases the money to the seller.
          </p>
          {result?.handoverCode ? (
            <p className="handover-code">
              {/* Read out digit by digit, not as one large number. */}
              <span className="visually-hidden">Your handover code: {result.handoverCode.split("").join(" ")}</span>
              <span aria-hidden="true" data-handover-code>
                {result.handoverCode}
              </span>
            </p>
          ) : result?.handoverCode === null ? (
            <p className="muted">This request was answered already. Ask for a new code.</p>
          ) : null}
          <p className="muted">
            The code is shown once: keep this page open, or write the code down, until the seller has entered it. Asking again gives a new code and the old one
            stops working. A deal can have up to ten codes.
          </p>
          <Form method="post" replace>
            <input type="hidden" name="intent" value="handoverCode" />
            <input type="hidden" name="idempotencyKey" value={keys.handoverCode} />
            {/* Once a code is shown, asking again cancels it: a plain button, not the main action. */}
            <button type="submit" className={result?.handoverCode ? "btn btn-block" : "btn btn-primary btn-block"} disabled={busy}>
              {result?.handoverCode ? "Get a new code" : "Show my handover code"}
            </button>
          </Form>
        </section>
      ) : null}

      {deal.state === "ACTIVE" && inPerson && !buyer ? (
        <Form method="post" replace className="card">
          <h2>Enter the buyer's code</h2>
          <p className="muted">The buyer gives you the code when they have the item and it is as agreed. Entering it releases the money to you.</p>
          <label className="field">
            <span>The buyer's handover code</span>
            <input
              name="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              minLength={6}
              maxLength={6}
              required
              className="input code-input"
            />
          </label>
          <input type="hidden" name="intent" value="handover" />
          <input type="hidden" name="idempotencyKey" value={keys.handover} />
          <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
            Confirm the handover
          </button>
        </Form>
      ) : null}

      {deal.state === "ACTIVE" && !inPerson && !buyer ? (
        <Form method="post" replace className="card">
          <input type="hidden" name="intent" value="deliver" />
          <input type="hidden" name="idempotencyKey" value={keys.deliver} />
          <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
            I have delivered it
          </button>
        </Form>
      ) : null}

      {deal.state === "INSPECTING" && buyer ? (
        <Form method="post" replace className="card">
          <p>Accept only if every point below is true. Accepting releases the money to the seller.</p>
          <input type="hidden" name="intent" value="acceptDelivery" />
          <input type="hidden" name="idempotencyKey" value={keys.acceptDelivery} />
          <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
            Everything is as agreed: release the money
          </button>
        </Form>
      ) : null}

      <section className="card" aria-labelledby="terms-heading">
        <h2 id="terms-heading">The terms, version {deal.terms.version}</h2>
        <p>{plainWords(deal)}</p>
        <dl className="kv">
          <div>
            <dt>Price</dt>
            <dd>{birr(q.price)}</dd>
          </div>
          <div>
            <dt>Escrow fee</dt>
            <dd>{birr(q.fee)}</dd>
          </div>
          <div>
            <dt>VAT on the fee</dt>
            <dd>{birr(q.vat)}</dd>
          </div>
          <div className="total">
            <dt>The buyer pays</dt>
            <dd>{birr(q.buyerPays)}</dd>
          </div>
          <div className="total">
            <dt>The seller receives</dt>
            <dd>{birr(q.sellerReceives)}</dd>
          </div>
        </dl>
        <h3 className="after-action">The buyer accepts the item when all of these are true</h3>
        <ol>
          {d.acceptancePoints.map((point) => (
            <li key={point}>{point}</li>
          ))}
        </ol>
        <dl className="kv">
          <div>
            <dt>Condition</dt>
            <dd>{d.item.condition}</dd>
          </div>
          {d.item.included !== "" ? (
            <div>
              <dt>Comes with</dt>
              <dd>{d.item.included}</dd>
            </div>
          ) : null}
          <div>
            <dt>Delivery</dt>
            <dd>{DELIVERY_LABEL[d.delivery.method] ?? d.delivery.method}</dd>
          </div>
          <div>
            <dt>Delivered by</dt>
            <dd>
              <When at={d.delivery.deadline} />
            </dd>
          </div>
          <div>
            <dt>Time to check it</dt>
            <dd>{d.inspectionHours} hours</dd>
          </div>
          <div>
            <dt>Fee</dt>
            <dd>{FEE_PAYER_LABEL[d.feePayer]}</dd>
          </div>
          <div>
            <dt>If a point fails</dt>
            <dd>{RETURN_LABEL[d.returnRule] ?? d.returnRule}</dd>
          </div>
        </dl>
      </section>

      {deal.state === "PROPOSED" && !mine.accepted ? (
        <section className="card" aria-labelledby="confirm-heading">
          <h2 id="confirm-heading">Confirm each key point</h2>
          <p className="muted">You can accept only when you have confirmed all six.</p>
          <ul className="points">
            {Object.entries(KEY_POINT_TEXT).map(([point, text]) => {
              const done = mine.confirmed.includes(point);
              return (
                <li key={point} data-point={point} data-done={done}>
                  <div className="title">{text.title}</div>
                  <p className="detail">{text.detail}</p>
                  {done ? (
                    <span className="done">✓ Confirmed</span>
                  ) : (
                    <Form method="post" replace preventScrollReset>
                      <input type="hidden" name="intent" value="confirm" />
                      <input type="hidden" name="point" value={point} />
                      <input type="hidden" name="version" value={deal.terms.version} />
                      <input type="hidden" name="idempotencyKey" value={`${keys.confirm}-${point}`} />
                      <button type="submit" className="btn" disabled={busy}>
                        I confirm this
                      </button>
                    </Form>
                  )}
                </li>
              );
            })}
          </ul>
          <Form method="post" replace>
            <input type="hidden" name="intent" value="accept" />
            <input type="hidden" name="version" value={deal.terms.version} />
            <input type="hidden" name="idempotencyKey" value={keys.accept} />
            <button type="submit" className="btn btn-primary btn-block" disabled={busy || deal.agreement.yourMissingPoints.length > 0}>
              Accept these terms
            </button>
          </Form>
        </section>
      ) : null}

      {/* A deal that ended without going through: the steps would only mislead. */}
      {/* While the money is frozen the steps stand still; once settled, the deal says where it ended. */}
      {ended || deal.state === "DISPUTED" ? null : (
        <section className="card" aria-labelledby="progress-heading">
          <h2 id="progress-heading">Progress</h2>
          <ol className="timeline">
            {STEPS.map((step) => (
              <li key={step.state} data-step={stepOf(deal.state, step.state)}>
                {step.label}
              </li>
            ))}
          </ol>
        </section>
      )}

      {/* Reporting a problem freezes the money: never the main action, and it says so first. */}
      {canReport(deal, now) ? <ReportProblem deal={deal} keyValue={keys.openDispute} busy={busy} /> : null}

      {/* Cancelling is never the main action: folded away until asked for. */}
      {deal.state === "PROPOSED" || deal.state === "AGREED" ? (
        <details className="card fold">
          <summary>Cancel this deal</summary>
          <p>
            Nothing has been paid, so either side can cancel. The deal ends for both of you.
            {deal.state === "AGREED" && buyer ? " If you have started paying, do not finish: anything paid after the deal is cancelled is sent back." : ""}
          </p>
          <Form method="post" replace>
            <input type="hidden" name="intent" value="cancel" />
            <input type="hidden" name="idempotencyKey" value={keys.cancel} />
            <button type="submit" className="btn btn-block" disabled={busy}>
              Yes, cancel the deal
            </button>
          </Form>
        </details>
      ) : null}

      {deal.state === "ACTIVE" && request === null ? (
        <details className="card fold">
          <summary>Ask to cancel</summary>
          <p>
            The money is held, so the deal can be cancelled only if the {other} agrees. If they do, the buyer gets {birr(q.buyerPays)} back. If something is
            wrong with the item, that is a return or a dispute instead.
          </p>
          <Form method="post" replace>
            <input type="hidden" name="intent" value="askCancel" />
            <input type="hidden" name="idempotencyKey" value={keys.askCancel} />
            <button type="submit" className="btn btn-block" disabled={busy}>
              Ask the {other} to cancel
            </button>
          </Form>
        </details>
      ) : null}
    </main>
  );
}

/** Whether this side may report a problem now. The API decides; this only keeps the form away where it would be refused. */
function canReport(deal: DealView, now: number): boolean {
  if (deal.dispute !== null && deal.dispute.state !== "CLOSED" && deal.dispute.state !== "WITHDRAWN") return false;
  if (["ACTIVE", "DELIVERED", "RETURNING"].includes(deal.state)) return true;
  // While checking, the buyer; after the checking time, where the money is not released by itself, either side.
  return deal.state === "INSPECTING" && (deal.yourSide === "buyer" || (deal.inspectionEndsAt !== null && now >= deal.inspectionEndsAt));
}

function ReportProblem({ deal, keyValue, busy }: { readonly deal: DealView; readonly keyValue: string; readonly busy: boolean }) {
  const points = deal.terms.document.acceptancePoints;
  return (
    <details className="card fold">
      <summary>Report a problem</summary>
      <p>
        Reporting a problem opens a dispute about one of the agreed points. The money is frozen until you agree an outcome together or a case handler decides.
        Use it only if talking to the other side has not worked.
      </p>
      <Form method="post" replace>
        <input type="hidden" name="intent" value="openDispute" />
        <input type="hidden" name="idempotencyKey" value={keyValue} />
        <label className="field">
          <span>What went wrong</span>
          <select name="reason" required defaultValue="">
            <option value="" disabled>
              Choose one
            </option>
            {DISPUTE_REASONS[deal.yourSide].map((reason) => (
              <option key={reason.code} value={reason.code}>
                {reason.label}
              </option>
            ))}
          </select>
        </label>
        <fieldset>
          <legend>Which agreed point is it about?</legend>
          {points.map((point, index) => (
            <label key={point} className="choice">
              <input type="radio" name="about" value={`point:${index}`} required />
              <span>{point}</span>
            </label>
          ))}
          {Object.entries(DISPUTE_TERM_LABEL).map(([term, label]) => (
            <label key={term} className="choice">
              <input type="radio" name="about" value={`term:${term}`} required />
              <span>{label}</span>
            </label>
          ))}
        </fieldset>
        <label className="field">
          <span>What happened</span>
          <textarea name="statement" required maxLength={2000} />
          <small>Both sides and the case handler will read this.</small>
        </label>
        <button type="submit" className="btn btn-block" disabled={busy}>
          Open a dispute and freeze the money
        </button>
      </Form>
    </details>
  );
}

function DisputeCard({
  deal,
  keys,
  busy,
  now,
}: {
  readonly deal: DealView;
  readonly keys: Record<string, string>;
  readonly busy: boolean;
  readonly now: number;
}) {
  const dispute = deal.dispute as NonNullable<DealView["dispute"]>;
  const mine = dispute.openedBy === deal.yourSide;
  const offer = dispute.offer;
  const theirOffer = offer !== null && offer.madeBy !== deal.yourSide;
  const appealOpen = dispute.state === "DECIDED" && dispute.decision !== null && now < dispute.decision.appealUntil;
  // Past the time to agree the API refuses offers; the worker sends the case to review at its next round.
  const agreeing = dispute.state === "NEGOTIATING" && now < dispute.negotiationEndsAt;
  return (
    <section className="card" aria-labelledby="dispute-heading">
      <h2 id="dispute-heading">{dispute.state === "CLOSED" ? "The dispute, settled" : "The dispute"}</h2>
      <dl className="kv">
        <div>
          <dt>Opened by</dt>
          <dd>{mine ? "You" : `The ${dispute.openedBy}`}</dd>
        </div>
        <div>
          <dt>About</dt>
          <dd>{aboutText(deal, dispute.about)}</dd>
        </div>
        <div>
          <dt>Problem</dt>
          <dd>{DISPUTE_REASON_LABEL[dispute.reason] ?? dispute.reason}</dd>
        </div>
      </dl>
      <blockquote className="statement">{dispute.statement}</blockquote>
      {dispute.state === "CLOSED" ? (
        <p>
          <strong>Settled:</strong> {outcomeText(deal, deal.state === "CANCELLED" ? "REFUND" : "RELEASE")}
          {dispute.decision === null ? ", as both sides agreed." : "."}
        </p>
      ) : null}

      {agreeing && offer !== null ? (
        theirOffer ? (
          <section className="offer" aria-labelledby="offer-heading">
            <h3 id="offer-heading">The {offer.madeBy} offers</h3>
            <p>{outcomeText(deal, offer.kind)}. Accepting settles the dispute at once.</p>
            <div className="actions">
              <Form method="post" replace>
                <input type="hidden" name="intent" value="answerOffer" />
                <input type="hidden" name="offerId" value={offer.id} />
                <input type="hidden" name="accept" value="yes" />
                <input type="hidden" name="idempotencyKey" value={`${keys.answerOffer}-yes`} />
                <button type="submit" className="btn btn-block" disabled={busy}>
                  Accept this offer
                </button>
              </Form>
              <Form method="post" replace>
                <input type="hidden" name="intent" value="answerOffer" />
                <input type="hidden" name="offerId" value={offer.id} />
                <input type="hidden" name="accept" value="no" />
                <input type="hidden" name="idempotencyKey" value={`${keys.answerOffer}-no`} />
                <button type="submit" className="btn btn-block" disabled={busy}>
                  Decline
                </button>
              </Form>
            </div>
          </section>
        ) : (
          <div className="offer">
            <h3>You offered</h3>
            <p className="muted">{outcomeText(deal, offer.kind)}. Waiting for the other side to answer.</p>
            <Form method="post" replace>
              <input type="hidden" name="intent" value="withdrawOffer" />
              <input type="hidden" name="offerId" value={offer.id} />
              <input type="hidden" name="idempotencyKey" value={keys.withdrawOffer} />
              <button type="submit" className="btn btn-block" disabled={busy}>
                Withdraw my offer
              </button>
            </Form>
          </div>
        )
      ) : null}

      {agreeing ? (
        <div className="offer">
          <h3>{offer === null ? "Propose an outcome" : "Propose something else"}</h3>
          <p className="muted">The other side can accept it, and then it is carried out at once. A new proposal replaces the open one.</p>
          <div className="actions">
            {(["REFUND", "RELEASE"] as const)
              .filter((kind) => !(theirOffer && offer?.kind === kind))
              .map((kind) => (
                <Form method="post" replace key={kind}>
                  <input type="hidden" name="intent" value="offer" />
                  <input type="hidden" name="kind" value={kind} />
                  <input type="hidden" name="idempotencyKey" value={`${keys.offer}-${kind}`} />
                  <button type="submit" className="btn btn-block" disabled={busy}>
                    {kind === "REFUND" ? "Refund everything to the buyer" : "Release the money to the seller"}
                  </button>
                </Form>
              ))}
          </div>
        </div>
      ) : null}

      {dispute.decision !== null ? (
        <div className="offer">
          <h3>{dispute.appeal !== null ? "The first decision, appealed" : "The case handler's decision"}</h3>
          <p>{outcomeText(deal, dispute.decision.outcome)}.</p>
          <dl className="kv">
            <div>
              <dt>Decided on</dt>
              <dd>{aboutText(deal, dispute.decision.about)}</dd>
            </div>
            <div>
              <dt>Why</dt>
              <dd>{DECISION_REASON_LABEL[dispute.decision.reason] ?? dispute.decision.reason}</dd>
            </div>
          </dl>
          <blockquote className="statement">{dispute.decision.note}</blockquote>
        </div>
      ) : null}

      {dispute.appeal !== null ? (
        <div className="offer">
          <h3>Appealed by {dispute.appeal.by === deal.yourSide ? "you" : `the ${dispute.appeal.by}`}</h3>
          <blockquote className="statement">{dispute.appeal.statement}</blockquote>
          {dispute.appeal.final === null ? (
            <p className="muted">Another case handler decides finally. There is no further appeal.</p>
          ) : (
            <>
              <p>
                <strong>Final decision:</strong> {outcomeText(deal, dispute.appeal.final.outcome)}.
              </p>
              <dl className="kv">
                <div>
                  <dt>Decided on</dt>
                  <dd>{aboutText(deal, dispute.appeal.final.about)}</dd>
                </div>
                <div>
                  <dt>Why</dt>
                  <dd>{DECISION_REASON_LABEL[dispute.appeal.final.reason] ?? dispute.appeal.final.reason}</dd>
                </div>
              </dl>
              <blockquote className="statement">{dispute.appeal.final.note}</blockquote>
            </>
          )}
        </div>
      ) : null}

      {appealOpen ? (
        <Form method="post" replace>
          <input type="hidden" name="intent" value="appeal" />
          <input type="hidden" name="idempotencyKey" value={keys.appeal} />
          <label className="field">
            <span>Appeal the decision</span>
            <textarea name="statement" required maxLength={2000} />
            <small>Another case handler will decide finally. There is no further appeal.</small>
          </label>
          <button type="submit" className="btn btn-block" disabled={busy}>
            Appeal
          </button>
        </Form>
      ) : null}
    </section>
  );
}
