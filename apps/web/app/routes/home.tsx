import { Form, Link, redirect, useLoaderData } from "react-router";
import { currentUser, requireSameOrigin } from "../lib/session.server.js";

export function meta() {
  return [{ title: "Escrow: pay safely" }];
}

export async function loader({ request }: { request: Request }) {
  return { userId: await currentUser(request) };
}

/** Opening a deal by its number, as someone does who was sent a deal link or code. */
export async function action({ request }: { request: Request }) {
  requireSameOrigin(request);
  const form = await request.formData();
  const id = String(form.get("dealId") ?? "").trim();
  return redirect(id === "" ? "/" : `/deals/${encodeURIComponent(id)}`);
}

export default function Home() {
  const { userId } = useLoaderData<typeof loader>();
  return (
    <main>
      <h1>Pay safely. The money waits in the middle.</h1>
      <p className="muted">
        The buyer pays into escrow. The seller is paid only when the buyer has the item and is happy with it, or when the agreed checking time ends. Both sides
        agree the terms first, point by point.
      </p>
      {userId === null ? (
        <Link to="/sign-in" className="btn btn-primary btn-block">
          Sign in to start
        </Link>
      ) : (
        <>
          <Link to="/deals/new" className="btn btn-primary btn-block">
            Start a deal
          </Link>
          <section className="card after-action" aria-labelledby="open-heading">
            <h2 id="open-heading">Open a deal you were sent</h2>
            <Form method="post">
              <label className="field">
                <span>Deal number</span>
                <input className="input" name="dealId" autoComplete="off" required />
              </label>
              <button type="submit" className="btn">
                Open
              </button>
            </Form>
          </section>
        </>
      )}
    </main>
  );
}
