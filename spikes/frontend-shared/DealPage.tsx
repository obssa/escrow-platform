import type { ReactNode } from "react";

/**
 * The same screen in both spikes: review a proposed deal, confirm the six key points one by one,
 * then accept. Plain React with no router in it, so the two apps differ only in their framework.
 *
 * `Action` is how each framework sends a confirmation: React Router passes a form button that also
 * works without JavaScript; TanStack Start passes a button that calls a server function.
 */

const LABELS: Readonly<Record<string, string>> = {
  price: "I know what I pay and what the seller receives",
  item: "I know exactly what must be delivered",
  deadline: "I know the delivery deadline and what happens if it is missed",
  release: "I know when and how the money is released",
  problem: "I know a problem freezes the money until it is decided",
  safety: "I will not pay outside the platform",
};

export interface DealView {
  readonly id: string;
  readonly state: string;
  readonly title: string;
  readonly sellerName: string;
  readonly buyerPays: string;
  readonly fee: string;
  readonly vat: string;
  readonly sellerReceives: string;
  readonly inspectionHours: number;
  readonly acceptancePoints: readonly string[];
  readonly confirmed: readonly string[];
}

export interface DealPageProps {
  readonly deal: DealView;
  readonly keyPoints: readonly string[];
  readonly busy: boolean;
  /** Renders the control that confirms one point. */
  readonly confirmControl: (point: string, label: string) => ReactNode;
  /** Renders the accept control; `ready` is false until every point is confirmed. */
  readonly acceptControl: (ready: boolean) => ReactNode;
}

export function DealPage({ deal, keyPoints, busy, confirmControl, acceptControl }: DealPageProps) {
  const missing = keyPoints.filter((p) => !deal.confirmed.includes(p));
  const agreed = deal.state === "AGREED";
  return (
    <main className="page" aria-busy={busy}>
      <p className="eyebrow">Deal {deal.id}</p>
      <h1>{deal.title}</h1>
      <p className="plain">
        You buy this from {deal.sellerName}. You pay ETB {deal.buyerPays}. The money is held until you have checked the item, for up to {deal.inspectionHours}{" "}
        hours. The seller then receives ETB {deal.sellerReceives}.
      </p>

      <table className="money">
        <tbody>
          <tr>
            <th scope="row">You pay</th>
            <td>ETB {deal.buyerPays}</td>
          </tr>
          <tr>
            <th scope="row">Escrow fee (paid by the seller)</th>
            <td>ETB {deal.fee}</td>
          </tr>
          <tr>
            <th scope="row">VAT on the fee</th>
            <td>ETB {deal.vat}</td>
          </tr>
          <tr>
            <th scope="row">The seller receives</th>
            <td>ETB {deal.sellerReceives}</td>
          </tr>
        </tbody>
      </table>

      <h2>What you will check</h2>
      <ol>
        {deal.acceptancePoints.map((point) => (
          <li key={point}>{point}</li>
        ))}
      </ol>

      <h2>Confirm each point</h2>
      <ul className="points">
        {keyPoints.map((point) => {
          const label = LABELS[point] ?? point;
          const done = deal.confirmed.includes(point);
          return (
            <li key={point} data-point={point} data-done={done}>
              {done ? <span className="done">✓ {label}</span> : confirmControl(point, label)}
            </li>
          );
        })}
      </ul>

      {agreed ? (
        <p className="status" role="status">
          You accepted. You can now pay.
        </p>
      ) : (
        <>
          <p className="hint">{missing.length === 0 ? "Every point is confirmed." : `${missing.length} of ${keyPoints.length} points still to confirm.`}</p>
          {acceptControl(missing.length === 0)}
        </>
      )}
    </main>
  );
}
