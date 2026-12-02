import { Link } from "react-router";
import { etb, type OrgDealRow, orgDealPath } from "./business.js";
import { birr, status, whenText } from "./format.js";
import { useLang, useMessages } from "./lang.js";

/**
 * An organisation's deals as a table: the item, its status (words and a shape, never colour alone), what the
 * organisation receives, and when it was made. On a phone each row stacks, its labels shown beside each value.
 */
export function DealsTable({ orgId, deals }: { readonly orgId: string; readonly deals: readonly OrgDealRow[] }) {
  const lang = useLang();
  const t = useMessages().business.deals;
  return (
    <table className="table" data-deals>
      <thead>
        <tr>
          <th scope="col">{t.item}</th>
          <th scope="col">{t.status}</th>
          <th scope="col" className="num">
            {t.youReceive}
          </th>
          <th scope="col">{t.made}</th>
        </tr>
      </thead>
      <tbody>
        {deals.map((deal) => {
          const chip = status(deal.state, lang);
          return (
            <tr key={deal.id} data-deal={deal.id}>
              <td data-label={t.item}>
                <Link to={orgDealPath(orgId, deal.id)}>{deal.title}</Link>
                {deal.paymentLinkId !== null ? <div className="small muted">{t.fromLink}</div> : null}
              </td>
              <td data-label={t.status}>
                <span className={`chip ${chip.tone}`} data-state={deal.state}>
                  {chip.label}
                </span>
              </td>
              <td data-label={t.youReceive} className="num">
                {birr(etb(deal.sellerReceives))}
              </td>
              <td data-label={t.made} className="small">
                {whenText(deal.createdAt, lang)}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
