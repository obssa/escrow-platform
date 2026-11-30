import { randomUUID } from "node:crypto";
import { CATEGORIES, parseDecimal } from "@escrow/domain";
import { Form, redirect, useActionData, useLoaderData, useSearchParams } from "react-router";
import { api } from "../lib/api.server.js";
import { CATEGORY_LABEL, DELIVERY_LABEL, type DealView, FEE_PAYER_LABEL, RETURN_LABEL, SUGGESTED_POINTS } from "../lib/deal.js";
import { limitMessage, problemMessage } from "../lib/format.js";
import { requireSameOrigin, requireUser } from "../lib/session.server.js";

export function meta() {
  return [{ title: "Start a deal" }];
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
  const form = await request.formData();
  const get = (name: string): string => String(form.get(name) ?? "").trim();
  const errors: string[] = [];

  const price = parseDecimal(get("price"));
  if (!price.ok) errors.push("Write the price in birr, for example 58,000 or 58000.50.");
  const deadline = endOfDay(get("deadline"));
  if (deadline === null) errors.push("Choose the delivery date.");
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
  const detail = [...(p.problems ?? []), ...(p.reasons ?? []).map(limitMessage), ...(p.issues ?? []).map((issue) => `${issue.path}: ${issue.message}`)];
  return { errors: [problemMessage(p.code), ...detail] };
}

export default function NewDeal() {
  const { idempotencyKey } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const [params] = useSearchParams();
  const category = (CATEGORIES as readonly string[]).includes(params.get("category") ?? "") ? (params.get("category") as string) : "phone_electronics";
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);

  return (
    <main>
      <h1>Start a deal</h1>
      <p className="muted">Write the terms once. The other side reads them, confirms each key point and accepts before anyone pays.</p>

      <Form method="get" className="card" aria-label="Kind of deal">
        <label className="field">
          <span>What kind of deal is it?</span>
          <select name="category" defaultValue={category}>
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {CATEGORY_LABEL[c]}
              </option>
            ))}
          </select>
          <small>Choosing a kind fills in suggested points to check.</small>
        </label>
        <button type="submit" className="btn">
          Use this kind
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
          <legend>Are you buying or selling?</legend>
          <label className="choice">
            <input type="radio" name="side" value="buyer" defaultChecked />
            <span>I am buying</span>
          </label>
          <label className="choice">
            <input type="radio" name="side" value="seller" />
            <span>I am selling</span>
          </label>
        </fieldset>

        <label className="field">
          <span>The other person</span>
          <input className="input" name="counterparty" required autoComplete="off" />
          <small>Their name in this service.</small>
        </label>

        <label className="field">
          <span>Exactly what is sold</span>
          <input className="input" name="title" required maxLength={120} placeholder="Samsung Galaxy A54, 128 GB, black" />
        </label>
        <div className="row">
          <label className="field">
            <span>Condition</span>
            <input className="input" name="condition" required maxLength={60} placeholder="Used, like new" />
          </label>
          <label className="field">
            <span>What comes with it</span>
            <input className="input" name="included" maxLength={300} placeholder="Charger and box" />
          </label>
        </div>

        <div className="row">
          <label className="field">
            <span>Price in birr</span>
            <input className="input" name="price" required inputMode="decimal" placeholder="58,000" />
          </label>
          <label className="field">
            <span>Delivered by</span>
            <input className="input" type="date" name="deadline" required defaultValue={week} />
          </label>
        </div>

        <fieldset>
          <legend>Who pays the escrow fee?</legend>
          {(["seller", "buyer", "split"] as const).map((payer, n) => (
            <label key={payer} className="choice">
              <input type="radio" name="feePayer" value={payer} defaultChecked={n === 0} />
              <span>{FEE_PAYER_LABEL[payer]}</span>
            </label>
          ))}
        </fieldset>

        <div className="row">
          <label className="field">
            <span>How it is delivered</span>
            <select name="method" defaultValue="in_person_code">
              {Object.entries(DELIVERY_LABEL).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Time for the buyer to check it</span>
            <select name="inspectionHours" defaultValue="24">
              <option value="24">1 day</option>
              <option value="48">2 days</option>
              <option value="72">3 days</option>
              <option value="168">7 days</option>
            </select>
          </label>
        </div>

        <label className="field">
          <span>The buyer accepts the item when all of these are true</span>
          <textarea name="points" required defaultValue={(SUGGESTED_POINTS[category] ?? []).join("\n")} />
          <small>One point per line. Short and checkable, for example "The screen has no cracks".</small>
        </label>

        <fieldset>
          <legend>If a point fails</legend>
          {Object.entries(RETURN_LABEL).map(([value, label], n) => (
            <label key={value} className="choice">
              <input type="radio" name="returnRule" value={value} defaultChecked={n === 0} />
              <span>{label}</span>
            </label>
          ))}
        </fieldset>

        <button type="submit" className="btn btn-primary btn-block">
          Send the terms
        </button>
        <p className="small muted after-action">Sending counts as your acceptance of these terms. Nothing is paid until the other side accepts too.</p>
      </Form>
    </main>
  );
}
