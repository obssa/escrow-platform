import { randomUUID } from "node:crypto";
import { data, Form, Link, type MetaArgs, redirect, useActionData, useLoaderData, useNavigation } from "react-router";
import { api } from "../lib/api.server.js";
import { webConfig } from "../lib/config.server.js";
import type { DealView } from "../lib/deal.js";
import { birr, bothCalendars, KEY_POINTS_TEXT, problemMessage } from "../lib/format.js";
import { metaMessages, useLang, useMessages } from "../lib/lang.js";
import { langOf } from "../lib/lang.server.js";
import { LINK_CODE, linkAddress, linkPlainWords, type PublicLink } from "../lib/link.js";
import { labelOf, messagesFor } from "../lib/messages.js";
import { qrDrawing } from "../lib/qr.js";
import { addressOf, currentCaller, requireSameOrigin, requireUser, throwIfSignedOut } from "../lib/session.server.js";

/**
 * Hosted checkout (R3 step 5; ADR 0006, section 3): the page a payment link or its QR code opens. Anyone may read the
 * seller, the terms in plain words and what they would pay; a signed-in buyer confirms each key point and buys, and the
 * deal is made already agreed, so they go straight to paying it. Every action is a real form, so it works with
 * JavaScript off; the QR code is drawn here, on the server.
 */

export function meta({ matches }: MetaArgs) {
  return [{ title: metaMessages(matches).link.title }];
}

export async function loader({ request, params }: { request: Request; params: { code?: string } }) {
  const code = params.code ?? "";
  // Only a code a link can have is ever asked for.
  if (!LINK_CODE.test(code)) throw data("Not found", { status: 404 });
  const found = await api<PublicLink>("GET", `/v1/links/${code}`, { address: addressOf(request) });
  if (!found.ok) {
    if (found.problem.status === 404) throw data("Not found", { status: 404 });
    throw data(problemMessage(found.problem.code, langOf(request)), { status: found.problem.status });
  }
  const address = linkAddress(webConfig().publicUrl, code);
  return {
    link: found.value,
    signedIn: (await currentCaller(request)) !== null,
    // Made when the page is drawn, so sending the form twice makes one deal.
    key: randomUUID(),
    address,
    qr: qrDrawing(address),
  };
}

type ActionResult = { readonly error?: string };

export async function action({ request, params }: { request: Request; params: { code?: string } }): Promise<ActionResult | Response> {
  requireSameOrigin(request);
  const code = params.code ?? "";
  if (!LINK_CODE.test(code)) throw data("Not found", { status: 404 });
  // Signed out (or the session ended while reading): sign in, then back to this page to confirm again.
  const user = await requireUser(request);
  const lang = langOf(request);
  const t = messagesFor(lang).link;
  const form = await request.formData();
  const bought = await api<DealView>("POST", `/v1/links/${code}/deals`, {
    user,
    idempotencyKey: String(form.get("idempotencyKey") ?? ""),
    body: {
      version: Number(form.get("version")),
      confirmed: form.getAll("point").map(String),
      buyerPays: { amount: String(form.get("amount") ?? ""), currency: "ETB" },
    },
  });
  if (bought.ok) return redirect(`/deals/${encodeURIComponent(bought.value.id)}`);
  await throwIfSignedOut(request, bought.problem);
  // Their deal from this link that is not paid yet: that is where to go.
  if (bought.problem.code === "UNPAID_DEAL_OPEN" && typeof bought.problem.dealId === "string")
    return redirect(`/deals/${encodeURIComponent(bought.problem.dealId)}`);
  if (bought.problem.code === "TERMS_CHANGED" || bought.problem.code === "QUOTE_CHANGED") return { error: t.changed };
  if (bought.problem.code === "POINTS_NOT_CONFIRMED") return { error: t.notAllPoints };
  return { error: problemMessage(bought.problem.code, lang) };
}

export default function LinkPage() {
  const { link, signedIn, key, address, qr } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const navigation = useNavigation();
  const lang = useLang();
  const all = useMessages();
  const t = all.link;
  const d = link.terms;
  const q = link.quote;
  const busy = navigation.state !== "idle";
  const side = qr.size + 2 * qr.margin;

  return (
    <main aria-busy={busy}>
      <section className="card moneybox" aria-labelledby="link-heading">
        <p className="eyebrow">{t.eyebrow(link.seller.name)}</p>
        <h1 id="link-heading">{d.item.title}</h1>
        <p className="amount">{birr(q.buyerPays)}</p>
        <p className="where">{t.youPay}</p>
        <p className="muted">{t.howItWorks}</p>
      </section>

      {link.unavailable !== null ? (
        <div className="banner warn" role="status" data-unavailable={link.unavailable}>
          <span>{t.unavailable[link.unavailable]}</span>
        </div>
      ) : null}

      {result?.error ? (
        <div className="banner danger" role="alert">
          <span>{result.error}</span>
        </div>
      ) : null}

      <section className="card" aria-labelledby="link-terms-heading">
        <h2 id="link-terms-heading">{t.termsHeading}</h2>
        <p>{linkPlainWords(link, lang)}</p>
        <dl className="kv">
          <div>
            <dt>{all.deal.terms.price}</dt>
            <dd>{birr(q.price)}</dd>
          </div>
          <div>
            <dt>{all.deal.terms.fee}</dt>
            <dd>{birr(q.fee)}</dd>
          </div>
          <div>
            <dt>{all.deal.terms.vat}</dt>
            <dd>{birr(q.vat)}</dd>
          </div>
          <div className="total">
            <dt>{all.deal.terms.buyerPays}</dt>
            <dd>{birr(q.buyerPays)}</dd>
          </div>
          <div className="total">
            <dt>{all.deal.terms.sellerReceives}</dt>
            <dd>{birr(q.sellerReceives)}</dd>
          </div>
        </dl>
        <h3 className="after-action">{all.deal.terms.pointsHeading}</h3>
        <ol>
          {d.acceptancePoints.map((point, index) => (
            <li key={index}>{point}</li>
          ))}
        </ol>
        <dl className="kv">
          <div>
            <dt>{all.deal.terms.condition}</dt>
            <dd>{d.item.condition}</dd>
          </div>
          {d.item.included !== "" ? (
            <div>
              <dt>{all.deal.terms.comesWith}</dt>
              <dd>{d.item.included}</dd>
            </div>
          ) : null}
          <div>
            <dt>{all.deal.terms.delivery}</dt>
            <dd>{labelOf(all.terms.delivery, d.delivery.method)}</dd>
          </div>
          <div>
            <dt>{t.deliveredWithin}</dt>
            <dd>{t.within(d.delivery.hours)}</dd>
          </div>
          <div>
            <dt>{all.deal.terms.checkTime}</dt>
            <dd>{all.deal.terms.hours(d.inspectionHours)}</dd>
          </div>
          <div>
            <dt>{all.deal.terms.feeLabel}</dt>
            <dd>{labelOf(all.terms.feePayer, d.feePayer)}</dd>
          </div>
          <div>
            <dt>{all.deal.terms.ifFails}</dt>
            <dd>{labelOf(all.terms.returnRule, d.returnRule)}</dd>
          </div>
          {link.endsAt !== null ? (
            <div>
              <dt>{t.endsAt}</dt>
              <dd>{bothCalendars(link.endsAt, lang).gregorian}</dd>
            </div>
          ) : null}
        </dl>
      </section>

      {link.unavailable === null && signedIn ? (
        <Form method="post" replace className="card" aria-labelledby="link-confirm-heading">
          <h2 id="link-confirm-heading">{t.confirmHeading}</h2>
          <p className="muted">{t.confirmNote}</p>
          <ul className="points">
            {Object.entries(KEY_POINTS_TEXT[lang]).map(([point, text]) => (
              <li key={point} data-point={point}>
                <label className="check">
                  {/* Required: the browser itself will not send the form until every point is ticked. */}
                  <input type="checkbox" name="point" value={point} required />
                  <span>
                    <span className="title">{text.title}</span>
                    <span className="detail">{text.detail}</span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
          <input type="hidden" name="version" value={link.version} />
          <input type="hidden" name="amount" value={q.buyerPays.amount} />
          <input type="hidden" name="idempotencyKey" value={key} />
          <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
            {t.buy(birr(q.buyerPays))}
          </button>
        </Form>
      ) : null}

      {link.unavailable === null && !signedIn ? (
        <section className="card" aria-labelledby="link-sign-in-heading">
          <h2 id="link-sign-in-heading">{t.signInHeading}</h2>
          <p className="muted">{t.signInText}</p>
          <Link className="btn btn-primary btn-block" to={`/sign-in?back=${encodeURIComponent(`/l/${link.code}`)}`}>
            {t.signIn}
          </Link>
        </section>
      ) : null}

      <section className="card" aria-labelledby="link-share-heading">
        <h2 id="link-share-heading">{t.shareHeading}</h2>
        <p className="muted">{t.shareText}</p>
        <p className="link-address" data-link-address>
          {address}
        </p>
        {/* Dark on light whatever the theme: a phone's camera reads it that way. */}
        <svg className="qr" viewBox={`0 0 ${side} ${side}`} role="img" aria-label={t.qrLabel} data-qr shapeRendering="crispEdges">
          <rect className="qr-paper" width={side} height={side} />
          <path className="qr-ink" d={qr.path} />
        </svg>
      </section>
    </main>
  );
}
