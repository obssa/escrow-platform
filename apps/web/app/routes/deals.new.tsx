import { randomUUID } from "node:crypto";
import { CATEGORIES, type Category, parseDecimal } from "@escrow/domain";
import { Form, type MetaArgs, redirect, useActionData, useLoaderData, useSearchParams } from "react-router";
import { api } from "../lib/api.server.js";
import type { DealView } from "../lib/deal.js";
import { fieldOfPath, limitMessage, problemMessage, termsCheckMessage } from "../lib/format.js";
import { metaMessages, useMessages } from "../lib/lang.js";
import { langOf } from "../lib/lang.server.js";
import { messagesFor } from "../lib/messages.js";
import { requireSameOrigin, requireUser, throwIfSignedOut } from "../lib/session.server.js";

export function meta({ matches }: MetaArgs) {
  return [{ title: metaMessages(matches).newDeal.title }];
}

export async function loader({ request }: { request: Request }) {
  await requireUser(request);
  // A new key each time the form is shown. Sending the same form twice uses the same key, so the deal is made once.
  return { idempotencyKey: randomUUID() };
}

/** The end of the chosen day in Addis Ababa (UTC+3), as an instant. */
function endOfDay(date: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const at = Date.parse(`${date}T23:59:00+03:00`);
  return Number.isNaN(at) ? null : at;
}

export async function action({ request }: { request: Request }) {
  requireSameOrigin(request);
  const userId = await requireUser(request);
  const lang = langOf(request);
  const t = messagesFor(lang).newDeal;
  const form = await request.formData();
  const get = (name: string): string => String(form.get(name) ?? "").trim();
  const errors: string[] = [];

  const price = parseDecimal(get("price"));
  if (!price.ok) errors.push(t.badPrice);
  const deadline = endOfDay(get("deadline"));
  if (deadline === null) errors.push(t.noDeadline);
  const points = get("points")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (errors.length > 0 || !price.ok || deadline === null) return { errors };

  const body = {
    side: get("side"),
    counterpartyId: get("counterparty"),
    terms: {
      category: get("category"),
      item: { title: get("title"), condition: get("condition"), included: get("included") },
      price: { amount: price.value.amount.toString(), currency: "ETB" },
      feePayer: get("feePayer"),
      delivery: { method: get("method"), deadline },
      inspectionHours: Number(get("inspectionHours")),
      acceptancePoints: points,
      returnRule: get("returnRule"),
    },
  };
  const created = await api<DealView>("POST", "/v1/deals", { user: userId, body, idempotencyKey: get("idempotencyKey") });
  if (created.ok) return redirect(`/deals/${created.value.id}`);

  const p = created.problem;
  await throwIfSignedOut(request, p);
  // What is wrong, in the reader's language (docs/05, section 6): mistakes in the terms from their codes, and fields the
  // API could not read named by this form's own labels. English the API wrote itself is shown only to English readers,
  // and only for a code this app does not know yet.
  const labels = messagesFor(lang).newDeal as unknown as Readonly<Record<string, unknown>>;
  const checks = (p.checks ?? []).map((check, index) => termsCheckMessage(check, lang) ?? (lang === "en" ? (p.problems?.[index] ?? null) : null));
  const fields = [...new Set((p.issues ?? []).map((issue) => fieldOfPath(issue.path)))].map((field) => {
    const label = field === null ? null : labels[field];
    return typeof label === "string" ? t.checkField(label) : t.checkForm;
  });
  const detail = [
    ...checks.filter((line): line is string => line !== null),
    ...(p.checks === undefined && lang === "en" ? (p.problems ?? []) : []),
    ...new Set(fields),
    ...(p.reasons ?? []).map((reason) => limitMessage(reason, lang)),
  ];
  return { errors: [problemMessage(p.code, lang), ...detail] };
}

export default function NewDeal() {
  const { idempotencyKey } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const [params] = useSearchParams();
  const all = useMessages();
  const t = all.newDeal;
  const terms = all.terms;
  const asked = params.get("category") ?? "";
  const category: Category = CATEGORIES.find((known) => known === asked) ?? "phone_electronics";
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);

  return (
    <main>
      <h1>{t.title}</h1>
      <p className="muted">{t.intro}</p>

      <Form method="get" className="card" aria-label={t.kindLegend}>
        <label className="field">
          <span>{t.kindQuestion}</span>
          <select name="category" defaultValue={category}>
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {terms.category[c]}
              </option>
            ))}
          </select>
          <small>{t.kindHint}</small>
        </label>
        <button type="submit" className="btn">
          {t.useKind}
        </button>
      </Form>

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

      <Form method="post" className="card">
        <input type="hidden" name="idempotencyKey" value={idempotencyKey} />
        <input type="hidden" name="category" value={category} />

        <fieldset>
          <legend>{t.sideLegend}</legend>
          <label className="choice">
            <input type="radio" name="side" value="buyer" defaultChecked />
            <span>{t.buying}</span>
          </label>
          <label className="choice">
            <input type="radio" name="side" value="seller" />
            <span>{t.selling}</span>
          </label>
        </fieldset>

        <label className="field">
          <span>{t.otherPerson}</span>
          <input className="input" name="counterparty" required autoComplete="off" />
          <small>{t.otherPersonHint}</small>
        </label>

        <label className="field">
          <span>{t.whatIsSold}</span>
          <input className="input" name="title" required maxLength={120} placeholder={t.whatIsSoldExample} />
        </label>
        <div className="row">
          <label className="field">
            <span>{t.condition}</span>
            <input className="input" name="condition" required maxLength={60} placeholder={t.conditionExample} />
          </label>
          <label className="field">
            <span>{t.included}</span>
            <input className="input" name="included" maxLength={300} placeholder={t.includedExample} />
          </label>
        </div>

        <div className="row">
          <label className="field">
            <span>{t.price}</span>
            <input className="input" name="price" required inputMode="decimal" placeholder="58,000" />
          </label>
          <label className="field">
            <span>{t.deadline}</span>
            <input className="input" type="date" name="deadline" required defaultValue={week} />
          </label>
        </div>

        <fieldset>
          <legend>{t.feeLegend}</legend>
          {(["seller", "buyer", "split"] as const).map((payer, n) => (
            <label key={payer} className="choice">
              <input type="radio" name="feePayer" value={payer} defaultChecked={n === 0} />
              <span>{terms.feePayer[payer]}</span>
            </label>
          ))}
        </fieldset>

        <div className="row">
          <label className="field">
            <span>{t.method}</span>
            <select name="method" defaultValue="in_person_code">
              {Object.entries(terms.delivery).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>{t.checkTime}</span>
            <select name="inspectionHours" defaultValue="24">
              {[1, 2, 3, 7].map((days) => (
                <option key={days} value={days * 24}>
                  {t.days(days)}
                </option>
              ))}
            </select>
          </label>
        </div>

        <label className="field">
          <span>{t.points}</span>
          <textarea name="points" required defaultValue={(terms.suggestedPoints[category] ?? []).join("\n")} />
          <small>{t.pointsHint}</small>
        </label>

        <fieldset>
          <legend>{t.returnLegend}</legend>
          {Object.entries(terms.returnRule).map(([value, label], n) => (
            <label key={value} className="choice">
              <input type="radio" name="returnRule" value={value} defaultChecked={n === 0} />
              <span>{label}</span>
            </label>
          ))}
        </fieldset>

        <button type="submit" className="btn btn-primary btn-block">
          {t.send}
        </button>
        <p className="small muted after-action">{t.sendNote}</p>
      </Form>
    </main>
  );
}
