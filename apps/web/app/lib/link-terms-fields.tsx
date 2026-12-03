import type { Category } from "@escrow/domain";
import { useMessages } from "./lang.js";
import { LINK_DELIVERY_DAYS, LINK_INSPECTION_DAYS, type LinkTermsView, priceText } from "./link-form.js";

/**
 * The fields of a payment link's terms (docs/08: guided, not free text): the same questions as a new deal, except that
 * delivery is a time after buying, since every buyer buys on a different day. `terms` fills them in to change a link.
 */
export function LinkTermsFields({ category, terms }: { readonly category: Category; readonly terms?: LinkTermsView | undefined }) {
  const all = useMessages();
  const t = all.newDeal;
  const words = all.terms;
  const days = terms === undefined ? 3 : terms.delivery.hours / 24;
  return (
    <>
      <input type="hidden" name="category" value={category} />
      <label className="field">
        <span>{t.whatIsSold}</span>
        <input className="input" name="title" required maxLength={120} placeholder={t.whatIsSoldExample} defaultValue={terms?.item.title} />
      </label>
      <div className="row">
        <label className="field">
          <span>{t.condition}</span>
          <input className="input" name="condition" required maxLength={60} placeholder={t.conditionExample} defaultValue={terms?.item.condition} />
        </label>
        <label className="field">
          <span>{t.included}</span>
          <input className="input" name="included" maxLength={300} placeholder={t.includedExample} defaultValue={terms?.item.included} />
        </label>
      </div>

      <div className="row">
        <label className="field">
          <span>{t.price}</span>
          <input
            className="input"
            name="price"
            required
            inputMode="decimal"
            placeholder="58,000"
            defaultValue={terms === undefined ? undefined : priceText(terms.price)}
          />
        </label>
        <label className="field">
          <span>{all.link.deliveredWithin}</span>
          <select name="deliveryDays" defaultValue={String((LINK_DELIVERY_DAYS as readonly number[]).includes(days) ? days : 3)}>
            {LINK_DELIVERY_DAYS.map((n) => (
              <option key={n} value={n}>
                {all.link.within(n * 24)}
              </option>
            ))}
          </select>
          <small>{all.business.links.afterBuying}</small>
        </label>
      </div>

      <fieldset>
        <legend>{t.feeLegend}</legend>
        {(["seller", "buyer", "split"] as const).map((payer) => (
          <label key={payer} className="choice">
            <input type="radio" name="feePayer" value={payer} defaultChecked={(terms?.feePayer ?? "seller") === payer} />
            <span>{words.feePayer[payer]}</span>
          </label>
        ))}
      </fieldset>

      <div className="row">
        <label className="field">
          <span>{t.method}</span>
          <select name="method" defaultValue={terms?.delivery.method ?? "shipped"}>
            {Object.entries(words.delivery).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>{t.checkTime}</span>
          <select name="inspectionHours" defaultValue={String(terms?.inspectionHours ?? 24)}>
            {LINK_INSPECTION_DAYS.map((n) => (
              <option key={n} value={n * 24}>
                {t.days(n)}
              </option>
            ))}
          </select>
        </label>
      </div>

      <label className="field">
        <span>{t.points}</span>
        <textarea name="points" required defaultValue={(terms?.acceptancePoints ?? words.suggestedPoints[category] ?? []).join("\n")} />
        <small>{t.pointsHint}</small>
      </label>

      <fieldset>
        <legend>{t.returnLegend}</legend>
        {Object.entries(words.returnRule).map(([value, label], n) => (
          <label key={value} className="choice">
            <input type="radio" name="returnRule" value={value} defaultChecked={terms === undefined ? n === 0 : terms.returnRule === value} />
            <span>{label}</span>
          </label>
        ))}
      </fieldset>
    </>
  );
}

/** The PIN, given again to confirm a change to a link (docs/04: step-up). Only for a real session. */
export function ConfirmPin() {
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
