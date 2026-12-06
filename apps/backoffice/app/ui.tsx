import type { ReactNode } from "react";
import { Form, Link } from "react-router";
import { toneOf, VIEW_REASONS } from "./lib/staff.js";

/** Small pieces every back-office page uses. Colours, type and spacing come from the design tokens only. */

/** A state as a chip: its own name, coloured by how it stands. */
export function State({ state }: { readonly state: unknown }) {
  const name = typeof state === "string" ? state : "UNKNOWN";
  return <span className={`chip ${toneOf(name)}`}>{name}</span>;
}

/** What happened after a form was sent: done, or refused and why. */
export function Outcome({ result }: { readonly result: { readonly done?: string; readonly error?: string } | undefined }) {
  if (result?.error)
    return (
      <div className="banner danger" role="alert">
        <span>{result.error}</span>
      </div>
    );
  if (result?.done)
    return (
      <div className="banner" role="status">
        <span>{result.done}</span>
      </div>
    );
  return null;
}

export function Back() {
  return (
    <p className="back">
      <Link to="/">← Work queue</Link>
    </p>
  );
}

/** A section with a heading, as a card. */
export function Section({ title, children, id }: { readonly title: string; readonly children: ReactNode; readonly id?: string }) {
  return (
    <section className="card" aria-label={title} {...(id === undefined ? {} : { id })}>
      <h2>{title}</h2>
      {children}
    </section>
  );
}

/** A table that scrolls inside its card on a phone, never the page. */
export function Table({ head, children, empty }: { readonly head: readonly string[]; readonly children: ReactNode; readonly empty?: boolean }) {
  if (empty) return <p className="muted">None.</p>;
  return (
    <div className="tablewrap">
      <table>
        <thead>
          <tr>
            {head.map((label) => (
              <th key={label} scope="col">
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

/** An id, short enough to read, whole for copying and searching. */
export function Id({ id }: { readonly id: unknown }) {
  const value = typeof id === "string" ? id : "—";
  return (
    <span className="mono" title={value}>
      {value.length > 13 ? `${value.slice(0, 8)}…` : value}
    </span>
  );
}

/**
 * Asked before a deal or a dispute case is shown: why it is being opened. The answer goes in the address, the API
 * records it with the view, and nothing is looked up until it is given (docs/04, section 9). A plain GET form, so it
 * works without JavaScript.
 */
export function AskWhy({ what, again }: { readonly what: string; readonly again: boolean }) {
  return (
    <Section title="Why are you opening it?">
      {again ? (
        <div className="banner danger" role="alert">
          <span>Choose one reason from the list.</span>
        </div>
      ) : null}
      <p>{what} holds people's personal details. Say why you are opening it: your answer is kept with the record of who looked at it and when.</p>
      <Form method="get" className="ask-why">
        <fieldset className="field">
          <legend>Reason</legend>
          {VIEW_REASONS.map(({ value, label }) => (
            <label key={value} className="choice">
              <input type="radio" name="reason" value={value} required />
              <span>{label}</span>
            </label>
          ))}
        </fieldset>
        <button type="submit" className="btn btn-primary">
          Open it
        </button>
      </Form>
    </Section>
  );
}
