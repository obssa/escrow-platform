import { Form, Link, type MetaArgs, redirect, useLoaderData } from "react-router";
import { metaMessages, useMessages } from "../lib/lang.js";
import { currentUser, requireSameOrigin } from "../lib/session.server.js";

export function meta({ matches }: MetaArgs) {
  return [{ title: metaMessages(matches).home.title }];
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
  const t = useMessages().home;
  return (
    <main>
      <h1>{t.heading}</h1>
      <p className="muted">{t.intro}</p>
      {userId === null ? (
        <Link to="/sign-in" className="btn btn-primary btn-block">
          {t.signInToStart}
        </Link>
      ) : (
        <>
          <Link to="/deals/new" className="btn btn-primary btn-block">
            {t.startDeal}
          </Link>
          <section className="card after-action" aria-labelledby="open-heading">
            <h2 id="open-heading">{t.openHeading}</h2>
            <Form method="post">
              <label className="field">
                <span>{t.dealNumber}</span>
                <input className="input" name="dealId" autoComplete="off" required />
              </label>
              <button type="submit" className="btn">
                {t.open}
              </button>
            </Form>
          </section>
        </>
      )}
    </main>
  );
}
