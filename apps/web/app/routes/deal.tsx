import { randomUUID } from "node:crypto";
import { useEffect, useRef } from "react";
import { data, Form, Link, type MetaArgs, useActionData, useLoaderData, useLocation, useNavigation, useRevalidator } from "react-router";
import { api } from "../lib/api.server.js";
import { actingFor, type Membership, mayAct } from "../lib/business.js";
import {
  aboutText,
  DECISION_REASONS_LABEL,
  type DealView,
  DISPUTE_REASONS_BY_LANG,
  DISPUTE_TERMS_LABEL,
  disputeReasonLabel,
  newDeviceWarning,
  outcomeText,
  type PayoutView,
  payoutNote,
  plainWords,
  providerCheckout,
  stepOf,
  steps,
} from "../lib/deal.js";
import { acceptRefusedMessage, birr, bothCalendars, KEY_POINTS_TEXT, problemMessage, status } from "../lib/format.js";
import { metaMessages, useLang, useMessages } from "../lib/lang.js";
import { langOf } from "../lib/lang.server.js";
import { type Kept, keepAction, liveUrl, rereader, watchDeal } from "../lib/live.js";
import { labelOf, messagesFor } from "../lib/messages.js";
import { requireSameOrigin, requireUser, throwIfSignedOut } from "../lib/session.server.js";

/**
 * One deal, for either side, at every stage. Every action is a real form, so it works before the page
 * has finished loading and with JavaScript off (docs/05, principle 9). Each form carries its own
 * idempotency key, made when the page is drawn, so sending it twice does the thing once.
 * Every word is in the reader's language (lib/messages.ts); dates are marked {when} in the messages.
 */

export function meta({ matches }: MetaArgs) {
  return [{ title: metaMessages(matches).deal.title }];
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
  // Opened from a business's deals: read, and acted on, as that organisation (ADR 0006); the API checks the role.
  const organisation = actingFor(new URL(request.url));
  const deal = await api<DealView>("GET", `/v1/deals/${encodeURIComponent(params.id ?? "")}`, {
    user: userId,
    ...(organisation === null ? {} : { organisation }),
  });
  if (!deal.ok) {
    // Acting for an organisation one is not in, or may not read for, says nothing about it either (ADR 0006).
    if (deal.problem.status === 404 || (organisation !== null && deal.problem.status === 403)) throw data("Not found", { status: 404 });
    await throwIfSignedOut(request, deal.problem);
    throw data(problemMessage(deal.problem.code, langOf(request)), { status: deal.problem.status });
  }
  const keys = Object.fromEntries(FORMS.map((name) => [name, randomUUID()])) as Record<(typeof FORMS)[number], string>;
  // The server's time, so deadlines on the page do not depend on the clock of the device that shows it.
  // Never the caller itself: its session token stays on this server.
  const memberships = organisation === null ? null : await api<{ readonly organisations: readonly Membership[] }>("GET", "/v1/orgs", { user: userId });
  const membership = memberships?.ok ? memberships.value.organisations.find((each) => each.id === organisation) : undefined;
  // The role decides what the page offers: a member who may only read sees the deal, not actions the API would refuse.
  const actingAs = organisation === null ? null : { name: membership?.name ?? null, mayAct: membership !== undefined && mayAct(membership.role) };
  return { deal: deal.value, keys, usesPin: userId.kind === "account", now: Date.now(), actingAs, organisation };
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
  /**
   * The provider's own checkout page. Shown as a link, which the browser follows by itself with JavaScript on: a redirect
   * answering the form would be blocked by this site's `form-action 'self'` without JavaScript (review of #124).
   */
  readonly checkout?: string;
  readonly paid?: boolean;
  /** The handover code, shown to the buyer once. Null when the same request was answered before (ask again). */
  readonly handoverCode?: string | null;
};

export async function action({ request, params }: { request: Request; params: { id?: string } }): Promise<ActionResult | Response> {
  requireSameOrigin(request);
  const userId = await requireUser(request);
  const lang = langOf(request);
  const t = messagesFor(lang).deal;
  const form = await request.formData();
  // A money action asks for the PIN again (docs/04: step-up): for a real session the form carries it, and it is given
  // to the API first. The test-mode name has no PIN.
  const pin = form.get("pin");
  if (typeof pin === "string" && userId.kind === "account") {
    const stepped = await api("POST", "/v1/auth/step-up", { user: userId, body: { pin } });
    if (!stepped.ok) await throwIfSignedOut(request, stepped.problem);
    if (!stepped.ok)
      return {
        error:
          stepped.problem.code === "PIN_WRONG" ? messagesFor(lang).signIn.pinWrong(stepped.problem.triesLeft ?? 0) : problemMessage(stepped.problem.code, lang),
      };
  }
  const intent = String(form.get("intent") ?? "");
  const key = String(form.get("idempotencyKey") ?? "");
  const version = Number(form.get("version"));
  const id = encodeURIComponent(params.id ?? "");
  // As the organisation the page was opened for, when it was: the deal's own actions, never paying (a buyer's own).
  const organisation = actingFor(new URL(request.url));
  const acting = organisation === null ? {} : { organisation };
  const call = (path: string, body?: unknown) =>
    api<unknown>("POST", path, { user: userId, idempotencyKey: key, ...acting, ...(body === undefined ? {} : { body }) });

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
      if (!payment.ok) return { error: problemMessage(payment.problem.code, lang) };
      // A real provider's checkout (Chapa's test mode): the buyer pays there and comes back. The simulator's is paid here.
      const checkout = providerCheckout(payment.value.checkoutUrl);
      return checkout === null ? { payment: payment.value } : { checkout };
    }
    case "testPay": {
      const paid = await api<unknown>("POST", `/v1/test/payments/${encodeURIComponent(String(form.get("paymentId") ?? ""))}/pay`, { user: userId });
      return paid.ok ? { paid: true } : { error: problemMessage(paid.problem.code, lang) };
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
      if (!result.ok && result.problem.status === 400) return { error: t.report.incomplete };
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
      if (!result.ok && result.problem.status === 400) return { error: t.dispute.appealIncomplete };
      break;
    case "withdrawCancel":
      result = await call(`/v1/deals/${id}/cancel-requests/${encodeURIComponent(String(form.get("requestId") ?? ""))}/withdraw`);
      break;
    case "handoverCode": {
      const issued = await api<{ readonly code: string | null }>("POST", `/v1/deals/${id}/handover-code`, { user: userId, idempotencyKey: key });
      return issued.ok ? { handoverCode: issued.value.code } : { error: problemMessage(issued.problem.code, lang) };
    }
    case "handover": {
      const entered = await api<{ readonly accepted: boolean; readonly triesLeft?: number }>("POST", `/v1/deals/${id}/handover`, {
        user: userId,
        idempotencyKey: key,
        ...acting,
        body: { code: String(form.get("code") ?? "").trim() },
      });
      if (!entered.ok) return { error: entered.problem.status === 400 ? t.enter.sixDigits : problemMessage(entered.problem.code, lang) };
      if (entered.value.accepted) return {};
      const left = entered.value.triesLeft ?? 0;
      return { error: left > 0 ? t.enter.wrong(left) : t.enter.locked };
    }
    default:
      return { error: t.errors.notAvailable };
  }
  if (!result.ok) {
    await throwIfSignedOut(request, result.problem);
    if (result.problem.code === "TERMS_CHANGED") return { error: t.errors.termsChanged };
    if (result.problem.code === "OVER_LIMITS") return { error: acceptRefusedMessage(result.problem.reasons ?? [], lang) };
    return { error: problemMessage(result.problem.code, lang) };
  }
  return {};
}

/** A date in both calendars: in English the Gregorian first, in Amharic the Ethiopian first. */
function When({ at }: { readonly at: number }) {
  const lang = useLang();
  const t = useMessages().deal;
  const both = bothCalendars(at, lang);
  const [main, other] = lang === "am" ? [both.ethiopian, both.gregorian] : [both.gregorian, both.ethiopian];
  return (
    <span>
      {main} <span className="muted">{t.calendarNote(other)}</span>
    </span>
  );
}

/** A message with a date in it: the date goes where the message says {when}. */
function Fill({ text, at }: { readonly text: string; readonly at: number }) {
  const [before = "", after = ""] = text.split("{when}");
  return (
    <>
      {before}
      <When at={at} />
      {after}
    </>
  );
}

/** What happens next, for this side, in this state. */
function Next({ deal, now }: { readonly deal: DealView; readonly now: number }) {
  const lang = useLang();
  const t = useMessages().deal.next;
  const buyer = deal.yourSide === "buyer";
  switch (deal.state) {
    case "PROPOSED":
      return deal.agreement.yourMissingPoints.length > 0 || !deal.agreement[deal.yourSide].accepted ? (
        <p>{t.readConfirm}</p>
      ) : (
        <p>
          <Fill text={t.waitingOther} at={deal.acceptanceDeadline} />
        </p>
      );
    case "AGREED":
      if (buyer) return <p>{t.agreedPay}</p>;
      return <p>{deal.fundingDeadline ? <Fill text={t.agreedWaitBy} at={deal.fundingDeadline} /> : t.agreedWait}</p>;
    case "ACTIVE":
      if (deal.terms.document.delivery.method === "in_person_code") return <p>{buyer ? t.inPersonBuyer : t.inPersonSeller}</p>;
      return <p>{buyer ? t.waitDelivery : t.canDeliver}</p>;
    case "DELIVERED":
    case "INSPECTING":
      if (buyer) return <p>{deal.inspectionEndsAt ? <Fill text={t.checkBefore} at={deal.inspectionEndsAt} /> : t.check}</p>;
      return <p>{deal.inspectionEndsAt ? <Fill text={t.checkingUntil} at={deal.inspectionEndsAt} /> : t.checking}</p>;
    case "ACCEPTED":
      return <p>{t.accepted}</p>;
    case "COMPLETED":
      return <p>{t.completed}</p>;
    case "DISPUTED":
      switch (deal.dispute?.state) {
        case "NEGOTIATING":
          if (now >= deal.dispute.negotiationEndsAt) return <p>{t.agreeOver}</p>;
          return (
            <p>
              <Fill text={t.agreeUntil} at={deal.dispute.negotiationEndsAt} />
            </p>
          );
        case "IN_REVIEW":
          return <p>{t.inReview}</p>;
        case "DECIDED":
          if (deal.dispute.decision !== null && now >= deal.dispute.decision.appealUntil) return <p>{t.decidedOver}</p>;
          return (
            <p>
              <Fill text={t.decidedAppeal} at={deal.dispute.decision?.appealUntil ?? 0} />
            </p>
          );
        case "APPEALED":
          return <p>{t.appealed}</p>;
        default:
          return <p>{t.frozen}</p>;
      }
    case "CANCELLED":
    case "EXPIRED": {
      const ended = deal.state === "CANCELLED" ? t.cancelled : t.expired;
      // Money may have been paid after all (a payment that went through after the deal ended): it is going back.
      if (deal.moneyBack !== null)
        return <p>{deal.moneyBack.returned ? t.returnedBack(ended, birr(deal.moneyBack.amount)) : t.goingBack(ended, birr(deal.moneyBack.amount))}</p>;
      return <p>{t.nothingBack(ended)}</p>;
    }
    default:
      return (
        <p>
          {status(deal.state, lang).label}
          {lang === "am" ? "።" : "."}
        </p>
      );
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

/** The last action's answer, kept while the page reads the deal again (see `keepAction`). */
function useKeptAction<T>(data: T | undefined): T | undefined {
  const { key } = useLocation();
  const kept = useRef<Kept<T> | null>(null);
  kept.current = keepAction(kept.current, key, data);
  return kept.current.data;
}

/** Reads the deal again whenever it changes, as told by its live stream, or every 15 seconds while there is none (ADR 0010). */
function useLiveDeal(dealId: string, organisation: string | null) {
  const revalidator = useRevalidator();
  const latest = useRef(revalidator);
  latest.current = revalidator;
  // One reader for the page's life: a read owed while busy, hidden or offline is made once it is not (review of #191).
  const reader = useRef<ReturnType<typeof rereader> | null>(null);
  reader.current ??= rereader({
    busy: () => latest.current.state !== "idle",
    hidden: () => typeof document !== "undefined" && document.hidden,
    online: () => typeof navigator === "undefined" || navigator.onLine,
    read: () => void latest.current.revalidate(),
  });
  // Each time a read ends: anything heard meanwhile is read now.
  useEffect(() => {
    if (revalidator.state === "idle") reader.current?.settle();
  }, [revalidator.state]);
  useEffect(() => {
    const settle = (): void => reader.current?.settle();
    document.addEventListener("visibilitychange", settle);
    window.addEventListener("online", settle);
    const stop = watchDeal(liveUrl(dealId, organisation), {
      refresh: () => reader.current?.refresh(),
      open: typeof EventSource === "undefined" ? undefined : (url) => new EventSource(url),
    });
    return () => {
      stop();
      document.removeEventListener("visibilitychange", settle);
      window.removeEventListener("online", settle);
    };
  }, [dealId, organisation]);
}

export default function DealPage() {
  const { deal, keys, now, usesPin, actingAs, organisation } = useLoaderData<typeof loader>();
  const result = useKeptAction(useActionData<typeof action>());
  const navigation = useNavigation();
  const lang = useLang();
  const all = useMessages();
  const t = all.deal;
  const busy = navigation.state !== "idle";
  const chip = status(deal.state, lang);
  // With JavaScript on, straight on to the provider's checkout; the link stays for a browser without it.
  const checkout = result?.checkout;
  useEffect(() => {
    if (checkout !== undefined) window.location.assign(checkout);
  }, [checkout]);
  const d = deal.terms.document;
  const q = deal.terms.quote;
  const buyer = deal.yourSide === "buyer";
  const mine = deal.agreement[deal.yourSide];
  const waitingForPayment = deal.state === "AGREED" && result?.paid === true;
  useWaitForPayment(waitingForPayment);
  useLiveDeal(deal.id, organisation);

  const held = ["ACTIVE", "DELIVERED", "INSPECTING", "RETURNING", "DISPUTED"].includes(deal.state);
  const inPerson = d.delivery.method === "in_person_code";
  const other = buyer ? "seller" : "buyer";
  const ended = deal.state === "CANCELLED" || deal.state === "EXPIRED";
  const where = held
    ? t.where.held
    : deal.state === "ACCEPTED" || deal.state === "COMPLETED"
      ? t.where.released
      : deal.moneyBack !== null && ended
        ? deal.moneyBack.returned
          ? t.where.returned
          : t.where.returning
        : ended
          ? t.where.nothingPaid
          : t.where.notPaid;
  const request = deal.state === "ACTIVE" ? deal.cancelRequest : null;
  const theyAsked = request !== null && request.askedBy !== deal.yourSide;

  return (
    <main aria-busy={busy}>
      {actingAs !== null ? (
        <p className="banner" role="note" data-acting-for>
          <span>{actingAs.name === null ? all.business.actingForUnknown : all.business.actingFor(actingAs.name)}</span>
        </p>
      ) : null}
      {actingAs !== null && !actingAs.mayAct ? (
        <p className="banner" role="note" data-read-only>
          <span>{all.business.readOnly}</span>
        </p>
      ) : null}
      {/* Everything below, its forms switched off for a member who may only read. */}
      <fieldset className="plain" disabled={actingAs !== null && !actingAs.mayAct}>
        <section className="card moneybox" aria-labelledby="deal-heading">
          <p className="eyebrow">{t.eyebrow(deal.id.slice(0, 8), deal.yourSide)}</p>
          <h1 id="deal-heading">{d.item.title}</h1>
          <span className={`chip ${chip.tone}`} data-state={deal.state}>
            {chip.label}
          </span>
          <p className="amount">{birr(deal.moneyBack !== null && ended ? deal.moneyBack.amount : q.buyerPays)}</p>
          <p className="where">{where}</p>
          <div className="next">
            <p className="eyebrow">{t.nextHeading}</p>
            <Next deal={deal} now={now} />
          </div>
        </section>

        {/* The seller's own payout: paid, on its way, or why it waits (docs/04, threat 3). */}
        {deal.payout !== null ? <PayoutStatus payout={deal.payout} now={now} /> : null}

        {/* Money this deal could not use (a second or wrong payment) is going back, even while the deal goes on. */}
        {deal.moneyBack !== null && !ended ? (
          <div className="banner" role="status">
            <span>{t.moneyBackBanner(birr(deal.moneyBack.amount), deal.moneyBack.returned)}</span>
          </div>
        ) : null}

        {result?.error ? (
          <div className="banner danger" role="alert">
            <span>{result.error}</span>
          </div>
        ) : null}

        {deal.dispute !== null && (deal.state === "DISPUTED" || deal.dispute.state === "CLOSED") ? (
          <DisputeCard deal={deal} keys={keys} busy={busy} now={now} usesPin={usesPin} />
        ) : null}

        {/* The other side asked to cancel: a decision for this person, so it comes first. */}
        {theyAsked ? (
          <section className="card" aria-labelledby="cancel-asked-heading">
            <h2 id="cancel-asked-heading">{t.cancelAsked.heading(other)}</h2>
            <p>{t.cancelAsked.text(buyer, birr(q.buyerPays))}</p>
            <div className="actions">
              <Form method="post" replace>
                <input type="hidden" name="intent" value="answerCancel" />
                <input type="hidden" name="requestId" value={request.id} />
                <input type="hidden" name="agree" value="yes" />
                <input type="hidden" name="idempotencyKey" value={`${keys.answerCancel}-yes`} />
                {usesPin ? <ConfirmPin /> : null}
                <button type="submit" className="btn btn-block" disabled={busy}>
                  {t.cancelAsked.agree}
                </button>
              </Form>
              <Form method="post" replace>
                <input type="hidden" name="intent" value="answerCancel" />
                <input type="hidden" name="requestId" value={request.id} />
                <input type="hidden" name="agree" value="no" />
                <input type="hidden" name="idempotencyKey" value={`${keys.answerCancel}-no`} />
                <button type="submit" className="btn btn-block" disabled={busy}>
                  {t.cancelAsked.keep}
                </button>
              </Form>
            </div>
          </section>
        ) : null}

        {/* This side's own request, waiting: shown near the top so it is not missed. */}
        {request !== null && !theyAsked ? (
          <section className="card" aria-labelledby="cancel-mine-heading">
            <h2 id="cancel-mine-heading">{t.cancelAsked.mineHeading}</h2>
            <p className="muted">
              <Fill text={t.cancelAsked.mineText(other)} at={request.askedAt} />
            </p>
            <Form method="post" replace>
              <input type="hidden" name="intent" value="withdrawCancel" />
              <input type="hidden" name="requestId" value={request.id} />
              <input type="hidden" name="idempotencyKey" value={keys.withdrawCancel} />
              <button type="submit" className="btn btn-block" disabled={busy}>
                {t.cancelAsked.withdraw}
              </button>
            </Form>
          </section>
        ) : null}

        {/* The one main action for this side, at this stage. */}
        {deal.state === "AGREED" && buyer ? (
          result?.checkout ? (
            <section className="card" aria-labelledby="checkout-heading">
              <h2 id="checkout-heading">{t.pay.toProviderHeading}</h2>
              <p className="muted">{t.pay.providerNote}</p>
              <a href={result.checkout} className="btn btn-primary btn-block" data-checkout rel="noreferrer">
                {t.pay.toProvider}
              </a>
            </section>
          ) : result?.payment && !waitingForPayment ? (
            <section className="card" aria-labelledby="pay-heading">
              <h2 id="pay-heading">{t.pay.heading(birr(result.payment.amount))}</h2>
              <p className="muted">{t.pay.testNote}</p>
              <Form method="post" replace>
                <input type="hidden" name="intent" value="testPay" />
                <input type="hidden" name="paymentId" value={result.payment.paymentId} />
                <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
                  {t.pay.payNow}
                </button>
              </Form>
            </section>
          ) : waitingForPayment ? (
            <div className="banner" role="status">
              <span>
                {t.pay.waiting} <Link to=".">{t.pay.checkAgain}</Link>
              </span>
            </div>
          ) : (
            <Form method="post" replace className="card">
              <input type="hidden" name="intent" value="pay" />
              <input type="hidden" name="idempotencyKey" value={keys.pay} />
              <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
                {t.pay.pay(birr(q.buyerPays))}
              </button>
            </Form>
          )
        ) : null}

        {deal.state === "ACTIVE" && inPerson && buyer ? (
          <section className="card" aria-labelledby="code-heading">
            <h2 id="code-heading">{t.code.heading}</h2>
            <p className="banner warn" role="note">
              {t.code.warn}
            </p>
            {result?.handoverCode ? (
              <p className="handover-code">
                {/* Read out digit by digit, not as one large number. */}
                <span className="visually-hidden">{t.code.spoken(result.handoverCode.split("").join(" "))}</span>
                <span aria-hidden="true" data-handover-code>
                  {result.handoverCode}
                </span>
              </p>
            ) : result?.handoverCode === null ? (
              <p className="muted">{t.code.answered}</p>
            ) : null}
            <p className="muted">{t.code.once}</p>
            <Form method="post" replace>
              <input type="hidden" name="intent" value="handoverCode" />
              <input type="hidden" name="idempotencyKey" value={keys.handoverCode} />
              {usesPin ? <ConfirmPin /> : null}
              {/* Once a code is shown, asking again cancels it: a plain button, not the main action. */}
              <button type="submit" className={result?.handoverCode ? "btn btn-block" : "btn btn-primary btn-block"} disabled={busy}>
                {result?.handoverCode ? t.code.newCode : t.code.show}
              </button>
            </Form>
          </section>
        ) : null}

        {deal.state === "ACTIVE" && inPerson && !buyer ? (
          <Form method="post" replace className="card">
            <h2>{t.enter.heading}</h2>
            <p className="muted">{t.enter.text}</p>
            <label className="field">
              <span>{t.enter.label}</span>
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
              {t.enter.submit}
            </button>
          </Form>
        ) : null}

        {deal.state === "ACTIVE" && !inPerson && !buyer ? (
          <Form method="post" replace className="card">
            <input type="hidden" name="intent" value="deliver" />
            <input type="hidden" name="idempotencyKey" value={keys.deliver} />
            <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
              {t.delivered}
            </button>
          </Form>
        ) : null}

        {deal.state === "INSPECTING" && buyer ? (
          <Form method="post" replace className="card">
            <p>{t.acceptDelivery.text}</p>
            <input type="hidden" name="intent" value="acceptDelivery" />
            <input type="hidden" name="idempotencyKey" value={keys.acceptDelivery} />
            {usesPin ? <ConfirmPin /> : null}
            <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
              {t.acceptDelivery.button}
            </button>
          </Form>
        ) : null}

        <section className="card" aria-labelledby="terms-heading">
          <h2 id="terms-heading">{t.terms.heading(deal.terms.version)}</h2>
          <p>{plainWords(deal, lang)}</p>
          <dl className="kv">
            <div>
              <dt>{t.terms.price}</dt>
              <dd>{birr(q.price)}</dd>
            </div>
            <div>
              <dt>{t.terms.fee}</dt>
              <dd>{birr(q.fee)}</dd>
            </div>
            <div>
              <dt>{t.terms.vat}</dt>
              <dd>{birr(q.vat)}</dd>
            </div>
            <div className="total">
              <dt>{t.terms.buyerPays}</dt>
              <dd>{birr(q.buyerPays)}</dd>
            </div>
            <div className="total">
              <dt>{t.terms.sellerReceives}</dt>
              <dd>{birr(q.sellerReceives)}</dd>
            </div>
          </dl>
          <h3 className="after-action">{t.terms.pointsHeading}</h3>
          <ol>
            {d.acceptancePoints.map((point, index) => (
              <li key={index}>{point}</li>
            ))}
          </ol>
          <dl className="kv">
            <div>
              <dt>{t.terms.condition}</dt>
              <dd>{d.item.condition}</dd>
            </div>
            {d.item.included !== "" ? (
              <div>
                <dt>{t.terms.comesWith}</dt>
                <dd>{d.item.included}</dd>
              </div>
            ) : null}
            <div>
              <dt>{t.terms.delivery}</dt>
              <dd>{labelOf(all.terms.delivery, d.delivery.method)}</dd>
            </div>
            <div>
              <dt>{t.terms.deliveredBy}</dt>
              <dd>
                <When at={d.delivery.deadline} />
              </dd>
            </div>
            <div>
              <dt>{t.terms.checkTime}</dt>
              <dd>{t.terms.hours(d.inspectionHours)}</dd>
            </div>
            <div>
              <dt>{t.terms.feeLabel}</dt>
              <dd>{labelOf(all.terms.feePayer, d.feePayer)}</dd>
            </div>
            <div>
              <dt>{t.terms.ifFails}</dt>
              <dd>{labelOf(all.terms.returnRule, d.returnRule)}</dd>
            </div>
          </dl>
        </section>

        {deal.state === "PROPOSED" && !mine.accepted ? (
          <section className="card" aria-labelledby="confirm-heading">
            <h2 id="confirm-heading">{t.confirm.heading}</h2>
            <p className="muted">{t.confirm.note}</p>
            <ul className="points">
              {Object.entries(KEY_POINTS_TEXT[lang]).map(([point, text]) => {
                const done = mine.confirmed.includes(point);
                return (
                  <li key={point} data-point={point} data-done={done}>
                    <div className="title">{text.title}</div>
                    <p className="detail">{text.detail}</p>
                    {done ? (
                      <span className="done">{t.confirm.done}</span>
                    ) : (
                      <Form method="post" replace preventScrollReset>
                        <input type="hidden" name="intent" value="confirm" />
                        <input type="hidden" name="point" value={point} />
                        <input type="hidden" name="version" value={deal.terms.version} />
                        <input type="hidden" name="idempotencyKey" value={`${keys.confirm}-${point}`} />
                        <button type="submit" className="btn" disabled={busy}>
                          {t.confirm.button}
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
                {t.confirm.accept}
              </button>
            </Form>
          </section>
        ) : null}

        {/* A deal that ended without going through: the steps would only mislead. */}
        {/* While the money is frozen the steps stand still; once settled, the deal says where it ended. */}
        {ended || deal.state === "DISPUTED" ? null : (
          <section className="card" aria-labelledby="progress-heading">
            <h2 id="progress-heading">{t.progress}</h2>
            <ol className="timeline">
              {steps(lang).map((step) => (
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
            <summary>{t.cancel.summary}</summary>
            <p>
              {t.cancel.text}
              {deal.state === "AGREED" && buyer ? t.cancel.startedPaying : ""}
            </p>
            <Form method="post" replace>
              <input type="hidden" name="intent" value="cancel" />
              <input type="hidden" name="idempotencyKey" value={keys.cancel} />
              <button type="submit" className="btn btn-block" disabled={busy}>
                {t.cancel.yes}
              </button>
            </Form>
          </details>
        ) : null}

        {deal.state === "ACTIVE" && request === null ? (
          <details className="card fold">
            <summary>{t.askCancel.summary}</summary>
            <p>{t.askCancel.text(other, birr(q.buyerPays))}</p>
            <Form method="post" replace>
              <input type="hidden" name="intent" value="askCancel" />
              <input type="hidden" name="idempotencyKey" value={keys.askCancel} />
              {usesPin ? <ConfirmPin /> : null}
              <button type="submit" className="btn btn-block" disabled={busy}>
                {t.askCancel.button(other)}
              </button>
            </Form>
          </details>
        ) : null}
      </fieldset>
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
  const lang = useLang();
  const t = useMessages().deal.report;
  const points = deal.terms.document.acceptancePoints;
  return (
    <details className="card fold">
      <summary>{t.summary}</summary>
      <p>{t.text}</p>
      <Form method="post" replace>
        <input type="hidden" name="intent" value="openDispute" />
        <input type="hidden" name="idempotencyKey" value={keyValue} />
        <label className="field">
          <span>{t.whatWrong}</span>
          <select name="reason" required defaultValue="">
            <option value="" disabled>
              {t.chooseOne}
            </option>
            {DISPUTE_REASONS_BY_LANG[lang][deal.yourSide].map((reason) => (
              <option key={reason.code} value={reason.code}>
                {reason.label}
              </option>
            ))}
          </select>
        </label>
        <fieldset>
          <legend>{t.which}</legend>
          {points.map((point, index) => (
            <label key={index} className="choice">
              <input type="radio" name="about" value={`point:${index}`} required />
              <span>{point}</span>
            </label>
          ))}
          {Object.entries(DISPUTE_TERMS_LABEL[lang]).map(([term, label]) => (
            <label key={term} className="choice">
              <input type="radio" name="about" value={`term:${term}`} required />
              <span>{label}</span>
            </label>
          ))}
        </fieldset>
        <label className="field">
          <span>{t.whatHappened}</span>
          <textarea name="statement" required maxLength={2000} />
          <small>{t.readers}</small>
        </label>
        <button type="submit" className="btn btn-block" disabled={busy}>
          {t.submit}
        </button>
      </Form>
    </details>
  );
}

/** The PIN, given again to confirm a money action (docs/04: step-up). Only for a real session. */
function ConfirmPin() {
  const t = useMessages().signIn;
  return (
    <label className="field">
      <span>{t.confirmPin}</span>
      <input
        className="input code-input"
        name="pin"
        type="password"
        inputMode="numeric"
        pattern="[0-9]{6}"
        maxLength={6}
        autoComplete="current-password"
        required
      />
    </label>
  );
}

function DisputeCard({
  deal,
  keys,
  busy,
  now,
  usesPin,
}: {
  readonly deal: DealView;
  readonly keys: Record<string, string>;
  readonly busy: boolean;
  readonly now: number;
  readonly usesPin: boolean;
}) {
  const lang = useLang();
  const all = useMessages().deal;
  const t = all.dispute;
  const dispute = deal.dispute as NonNullable<DealView["dispute"]>;
  const mine = dispute.openedBy === deal.yourSide;
  const offer = dispute.offer;
  const theirOffer = offer !== null && offer.madeBy !== deal.yourSide;
  const appealOpen = dispute.state === "DECIDED" && dispute.decision !== null && now < dispute.decision.appealUntil;
  // Past the time to agree the API refuses offers; the worker sends the case to review at its next round.
  const agreeing = dispute.state === "NEGOTIATING" && now < dispute.negotiationEndsAt;
  const reasonLabel = (code: string) => labelOf(DECISION_REASONS_LABEL[lang], code);
  return (
    <section className="card" aria-labelledby="dispute-heading">
      <h2 id="dispute-heading">{dispute.state === "CLOSED" ? t.settledHeading : t.heading}</h2>
      <dl className="kv">
        <div>
          <dt>{t.openedBy}</dt>
          <dd>{mine ? t.you : all.TheSide[dispute.openedBy]}</dd>
        </div>
        <div>
          <dt>{t.about}</dt>
          <dd>{aboutText(deal, dispute.about, lang)}</dd>
        </div>
        <div>
          <dt>{t.problem}</dt>
          <dd>{disputeReasonLabel(dispute.reason, lang)}</dd>
        </div>
      </dl>
      <blockquote className="statement">{dispute.statement}</blockquote>
      {dispute.state === "CLOSED" ? (
        <p>
          <strong>{t.settled}</strong> {outcomeText(deal, deal.state === "CANCELLED" ? "REFUND" : "RELEASE", lang)}
          {dispute.decision === null ? t.asAgreed : lang === "am" ? "።" : "."}
        </p>
      ) : null}

      {agreeing && offer !== null ? (
        theirOffer ? (
          <section className="offer" aria-labelledby="offer-heading">
            <h3 id="offer-heading">{t.theyOffer(offer.madeBy)}</h3>
            <p>
              {outcomeText(deal, offer.kind, lang)}
              {lang === "am" ? "። " : ". "}
              {t.acceptSettles}
            </p>
            <div className="actions">
              <Form method="post" replace>
                <input type="hidden" name="intent" value="answerOffer" />
                <input type="hidden" name="offerId" value={offer.id} />
                <input type="hidden" name="accept" value="yes" />
                <input type="hidden" name="idempotencyKey" value={`${keys.answerOffer}-yes`} />
                {usesPin ? <ConfirmPin /> : null}
                <button type="submit" className="btn btn-block" disabled={busy}>
                  {t.acceptOffer}
                </button>
              </Form>
              <Form method="post" replace>
                <input type="hidden" name="intent" value="answerOffer" />
                <input type="hidden" name="offerId" value={offer.id} />
                <input type="hidden" name="accept" value="no" />
                <input type="hidden" name="idempotencyKey" value={`${keys.answerOffer}-no`} />
                <button type="submit" className="btn btn-block" disabled={busy}>
                  {t.decline}
                </button>
              </Form>
            </div>
          </section>
        ) : (
          <div className="offer">
            <h3>{t.youOffered}</h3>
            <p className="muted">
              {outcomeText(deal, offer.kind, lang)}
              {lang === "am" ? "። " : ". "}
              {t.waitingAnswer}
            </p>
            <Form method="post" replace>
              <input type="hidden" name="intent" value="withdrawOffer" />
              <input type="hidden" name="offerId" value={offer.id} />
              <input type="hidden" name="idempotencyKey" value={keys.withdrawOffer} />
              <button type="submit" className="btn btn-block" disabled={busy}>
                {t.withdrawOffer}
              </button>
            </Form>
          </div>
        )
      ) : null}

      {agreeing ? (
        <div className="offer">
          <h3>{offer === null ? t.propose : t.proposeElse}</h3>
          <p className="muted">{t.proposeNote}</p>
          <div className="actions">
            {(["REFUND", "RELEASE"] as const)
              .filter((kind) => !(theirOffer && offer?.kind === kind))
              .map((kind) => (
                <Form method="post" replace key={kind}>
                  <input type="hidden" name="intent" value="offer" />
                  <input type="hidden" name="kind" value={kind} />
                  <input type="hidden" name="idempotencyKey" value={`${keys.offer}-${kind}`} />
                  {usesPin ? <ConfirmPin /> : null}
                  <button type="submit" className="btn btn-block" disabled={busy}>
                    {kind === "REFUND" ? t.refundAll : t.releaseAll}
                  </button>
                </Form>
              ))}
          </div>
        </div>
      ) : null}

      {dispute.decision !== null ? (
        <div className="offer">
          <h3>{dispute.appeal !== null ? t.firstAppealed : t.handlerDecision}</h3>
          <p>
            {outcomeText(deal, dispute.decision.outcome, lang)}
            {lang === "am" ? "።" : "."}
          </p>
          <dl className="kv">
            <div>
              <dt>{t.decidedOn}</dt>
              <dd>{aboutText(deal, dispute.decision.about, lang)}</dd>
            </div>
            <div>
              <dt>{t.why}</dt>
              <dd>{reasonLabel(dispute.decision.reason)}</dd>
            </div>
          </dl>
          <blockquote className="statement">{dispute.decision.note}</blockquote>
        </div>
      ) : null}

      {dispute.appeal !== null ? (
        <div className="offer">
          <h3>{t.appealedBy(dispute.appeal.by === deal.yourSide ? t.youLower : all.theSide[dispute.appeal.by])}</h3>
          <blockquote className="statement">{dispute.appeal.statement}</blockquote>
          {dispute.appeal.final === null ? (
            <p className="muted">{t.finalNext}</p>
          ) : (
            <>
              <p>
                <strong>{t.finalDecision}</strong> {outcomeText(deal, dispute.appeal.final.outcome, lang)}
                {lang === "am" ? "።" : "."}
              </p>
              <dl className="kv">
                <div>
                  <dt>{t.decidedOn}</dt>
                  <dd>{aboutText(deal, dispute.appeal.final.about, lang)}</dd>
                </div>
                <div>
                  <dt>{t.why}</dt>
                  <dd>{reasonLabel(dispute.appeal.final.reason)}</dd>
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
            <span>{t.appealLabel}</span>
            <textarea name="statement" required maxLength={2000} />
            <small>{t.appealNote}</small>
          </label>
          <button type="submit" className="btn btn-block" disabled={busy}>
            {t.appealButton}
          </button>
        </Form>
      ) : null}
    </section>
  );
}

function PayoutStatus({ payout, now }: { readonly payout: PayoutView; readonly now: number }) {
  const t = useMessages().deal.payout;
  const note = payoutNote(payout, now);
  return (
    <section className="card" aria-labelledby="payout-heading" data-payout={note.key}>
      <h2 id="payout-heading">{t.heading}</h2>
      <p className="amount">{birr(payout.amount)}</p>
      <p>{"at" in note ? <Fill text={t[note.key]} at={note.at} /> : t[note.key]}</p>
      {newDeviceWarning(payout, note, now) ? (
        <div className="banner danger" role="alert">
          <span>{t.newDeviceWarning}</span>
        </div>
      ) : null}
    </section>
  );
}
