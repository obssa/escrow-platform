import { randomUUID } from "node:crypto";
import { useRef } from "react";
import {
  data,
  Form,
  Link,
  type MetaArgs,
  redirect,
  useActionData,
  useLoaderData,
  useLocation,
  useNavigation,
  useOutletContext,
  useSearchParams,
} from "react-router";
import { api } from "../lib/api.server.js";
import { etb, mayAct } from "../lib/business.js";
import { linksOf, membershipOf, stepUp, termsProblemLines } from "../lib/business.server.js";
import { webConfig } from "../lib/config.server.js";
import { birr, bothCalendars, problemMessage } from "../lib/format.js";
import { metaMessages, useLang, useMessages } from "../lib/lang.js";
import { langOf } from "../lib/lang.server.js";
import { linkAddress, type PublicLink } from "../lib/link.js";
import { categoryOf, LINK_ID, type LinkTermsView, linkState, linkTermsOf, type OrgLink } from "../lib/link-form.js";
import { ConfirmPin, LinkTermsFields } from "../lib/link-terms-fields.js";
import { messagesFor } from "../lib/messages.js";
import { qrDrawing } from "../lib/qr.js";
import { requireSameOrigin, requireUser, throwIfSignedOut } from "../lib/session.server.js";
import type { OrgOutlet } from "./business.org.js";

/**
 * One payment link, as its organisation sees it (ADR 0006, section 3): its address and QR code to share, whether it
 * takes deals now, what a buyer pays and the organisation receives under today's rules, and its terms. An owner or admin
 * changes the terms (a new version, for deals made from then on), confirms a paused link again, or switches it off.
 */

export function meta({ matches }: MetaArgs) {
  return [{ title: metaMessages(matches).business.links.title }];
}

async function theLink(request: Request, params: { org?: string; link?: string }) {
  const caller = await requireUser(request);
  const org = await membershipOf(request, caller, params.org ?? "");
  const id = params.link ?? "";
  const link = LINK_ID.test(id) ? (await linksOf(request, caller, org.id, langOf(request))).find((each) => each.id === id) : undefined;
  if (link === undefined) throw data("Not found", { status: 404 });
  return { caller, org, link };
}

export async function loader({ request, params }: { request: Request; params: { org?: string; link?: string } }) {
  const { caller, link } = await theLink(request, params);
  // What a buyer is quoted now: the public page's own answer, so the two never differ.
  const shown = await api<PublicLink>("GET", `/v1/links/${link.code}`, {});
  const address = linkAddress(webConfig().publicUrl, link.code);
  return {
    link,
    quote: shown.ok ? shown.value.quote : null,
    address,
    qr: qrDrawing(address),
    key: randomUUID(),
    usesPin: caller.kind === "account",
    now: Date.now(),
  };
}

export async function action({ request, params }: { request: Request; params: { org?: string; link?: string } }) {
  requireSameOrigin(request);
  const { caller, org, link } = await theLink(request, params);
  const lang = langOf(request);
  const t = messagesFor(lang).business.links;
  const form = await request.formData();
  const get = (name: string): string => String(form.get(name) ?? "").trim();
  const intent = get("intent");
  const key = get("idempotencyKey");
  const here = `/business/${org.id}/links/${link.id}`;

  if (intent === "disable") {
    if (form.get("sure") !== "yes") return { errors: [t.disableSure] };
    const off = await api<OrgLink>("POST", `/v1/orgs/${org.id}/links/${link.id}/disable`, { user: caller, idempotencyKey: key });
    if (off.ok) return redirect(`${here}?done=disabled`);
    await throwIfSignedOut(request, off.problem);
    return { errors: [problemMessage(off.problem.code, lang)] };
  }

  // Confirming a paused link is its same terms again; changing them is the form's new terms. Both need the PIN.
  let terms: LinkTermsView;
  if (intent === "confirm") terms = link.terms;
  else if (intent === "change") {
    const written = linkTermsOf(get);
    if (!written.ok) return { errors: [t.fix, ...written.problems.map((problem) => t.problems[problem])] };
    terms = written.value;
  } else return { errors: [messagesFor(lang).newDeal.checkForm] };
  const refused = await stepUp(request, caller, form, lang);
  if (refused !== null) return { errors: [refused] };
  const changed = await api<OrgLink>("POST", `/v1/orgs/${org.id}/links/${link.id}/terms`, { user: caller, idempotencyKey: key, body: { terms } });
  if (changed.ok) return redirect(`${here}?done=${intent === "confirm" ? "confirmed" : changed.value.version === link.version ? "same" : "changed"}`);
  await throwIfSignedOut(request, changed.problem);
  return { errors: termsProblemLines(changed.problem, lang) };
}

const DONE = ["changed", "same", "confirmed", "disabled"] as const;

export default function PaymentLink() {
  const { link, quote, address, qr, key, usesPin, now } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const { org } = useOutletContext<OrgOutlet>();
  const busy = useNavigation().state !== "idle";
  const [params] = useSearchParams();
  // Each redirect after an action is a new place: the folds start closed again, so the result shows. An answer with
  // problems is a new place too, but it is not done: the fold stays as it was, open with what the person wrote.
  const location = useLocation();
  const kept = useRef(location.key);
  if (!(result?.errors && result.errors.length > 0)) kept.current = location.key;
  const place = kept.current;
  const lang = useLang();
  const all = useMessages();
  const t = all.business.links;
  const state = linkState(link, now);
  const acts = mayAct(org.role);
  const done = DONE.find((each) => each === params.get("done"));
  const side = qr.size + 2 * qr.margin;

  return (
    <>
      <p>
        <Link to={`/business/${org.id}/links`}>{t.back}</Link>
      </p>
      <div className="row-between">
        <h2>{link.terms.item.title}</h2>
        <span className={`chip ${state === "on" ? "ok" : state === "paused" ? "held" : "muted"}`} data-link-state={state}>
          {t.state[state]}
        </span>
      </div>

      {done !== undefined ? (
        <p className="banner ok" role="status" data-done={done}>
          <span>{t.done[done]}</span>
        </p>
      ) : null}
      {result?.errors && result.errors.length > 0 ? (
        <div className="banner danger" role="alert">
          <div>
            <strong>{result.errors[0]}</strong>
            {result.errors.length > 1 ? (
              <ul>
                {result.errors.slice(1).map((e) => (
                  <li key={e}>{e}</li>
                ))}
              </ul>
            ) : null}
          </div>
        </div>
      ) : null}

      {state === "paused" ? (
        <section className="banner warn" role="status" data-paused>
          <div>
            <strong>{t.pausedHeading}</strong>
            <p>{t.pausedText}</p>
            {acts ? (
              <Form method="post">
                <input type="hidden" name="intent" value="confirm" />
                <input type="hidden" name="idempotencyKey" value={key} />
                {usesPin ? <ConfirmPin /> : null}
                <button type="submit" className="btn btn-primary" disabled={busy}>
                  {t.confirmAgain}
                </button>
              </Form>
            ) : null}
          </div>
        </section>
      ) : null}

      <div className="stats">
        <div className="stat" data-stat="buyerPays">
          <div className="stat-label">{all.deal.terms.buyerPays}</div>
          <div className="stat-value">{quote === null ? "—" : birr(quote.buyerPays)}</div>
        </div>
        <div className="stat" data-stat="youReceive">
          <div className="stat-label">{t.youReceive}</div>
          <div className="stat-value">{quote === null ? "—" : birr(quote.sellerReceives)}</div>
        </div>
        <div className="stat" data-stat="places">
          <div className="stat-label">{t.placesLabel}</div>
          <div className="stat-value">{t.places(link.placesTaken, link.maxDeals)}</div>
          <div className="small muted">{t.dealsMade(link.dealsMade)}</div>
        </div>
      </div>

      {state !== "disabled" ? (
        <section className="card" aria-labelledby="share-heading">
          <h3 id="share-heading">{all.link.shareHeading}</h3>
          <p className="muted">{all.link.shareText}</p>
          <p className="link-address" data-link-address>
            {address}
          </p>
          {/* Dark on light whatever the theme: a phone's camera reads it that way. */}
          <svg className="qr" viewBox={`0 0 ${side} ${side}`} role="img" aria-label={all.link.qrLabel} data-qr shapeRendering="crispEdges">
            <rect className="qr-paper" width={side} height={side} />
            <path className="qr-ink" d={qr.path} />
          </svg>
          <p>
            <Link to={`/l/${link.code}`}>{t.openAsBuyer}</Link>
          </p>
        </section>
      ) : null}

      <section className="card" aria-labelledby="terms-heading">
        <h3 id="terms-heading">{t.termsHeading(link.version)}</h3>
        <dl className="kv">
          <div>
            <dt>{all.deal.terms.price}</dt>
            <dd>{birr(etb(link.terms.price.amount))}</dd>
          </div>
          <div>
            <dt>{all.link.deliveredWithin}</dt>
            <dd>{all.link.within(link.terms.delivery.hours)}</dd>
          </div>
          <div>
            <dt>{all.newDeal.checkTime}</dt>
            <dd>{all.link.within(link.terms.inspectionHours)}</dd>
          </div>
          <div>
            <dt>{all.newDeal.feeLegend}</dt>
            <dd>{all.terms.feePayer[link.terms.feePayer]}</dd>
          </div>
          {link.endsAt !== null ? (
            <div>
              <dt>{all.link.endsAt}</dt>
              <dd>{bothCalendars(link.endsAt, lang).gregorian}</dd>
            </div>
          ) : null}
        </dl>
        <h4 className="after-action">{all.deal.terms.pointsHeading}</h4>
        <ol>
          {link.terms.acceptancePoints.map((point, index) => (
            <li key={index}>{point}</li>
          ))}
        </ol>
        <p className="small muted" data-fingerprint>
          {t.fingerprint(link.fingerprint.slice(0, 12))}
        </p>
      </section>

      {acts && state !== "disabled" ? (
        <details key={`change-${place}`} className="card fold">
          <summary>{t.changeHeading}</summary>
          <p className="muted">{t.changeNote}</p>
          <Form method="post" aria-busy={busy}>
            <input type="hidden" name="intent" value="change" />
            <input type="hidden" name="idempotencyKey" value={key} />
            <LinkTermsFields category={categoryOf(link.terms.category)} terms={link.terms} />
            {usesPin ? <ConfirmPin /> : null}
            <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
              {t.change}
            </button>
          </Form>
        </details>
      ) : null}

      {acts && state !== "disabled" ? (
        <details key={`off-${place}`} className="card fold">
          <summary>{t.disableHeading}</summary>
          <p className="muted">{t.disableNote}</p>
          <Form method="post">
            <input type="hidden" name="intent" value="disable" />
            <input type="hidden" name="idempotencyKey" value={key} />
            <label className="choice">
              <input type="checkbox" name="sure" value="yes" required />
              <span>{t.disableSure}</span>
            </label>
            <button type="submit" className="btn" disabled={busy}>
              {t.disable}
            </button>
          </Form>
        </details>
      ) : null}
    </>
  );
}
