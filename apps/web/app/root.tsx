import type { ReactNode } from "react";
import { Form, isRouteErrorResponse, Link, Links, Meta, Outlet, Scripts, ScrollRestoration, useRouteError, useRouteLoaderData } from "react-router";
import "../../../prototype/styles/tokens.css";
import "./styles/app.css";
import { currentUser } from "./lib/session.server.js";

/** A small icon drawn inline, so no extra request is needed on a slow connection. */
export function links() {
  return [
    {
      rel: "icon",
      href: "data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 32 32%22%3E%3Crect width=%2232%22 height=%2232%22 rx=%227%22 fill=%22%230f1b2d%22/%3E%3Cpath d=%22M9 16h14M16 9v14%22 stroke=%22%234fd1b8%22 stroke-width=%224%22 stroke-linecap=%22round%22/%3E%3C/svg%3E",
    },
  ];
}

export async function loader({ request }: { request: Request }) {
  return { userId: await currentUser(request) };
}

export function Layout({ children }: { readonly children: ReactNode }) {
  const data = useRouteLoaderData<typeof loader>("root");
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="color-scheme" content="light dark" />
        <Meta />
        <Links />
      </head>
      <body>
        <header className="topbar">
          <div className="inner">
            <Link to="/" className="brand">
              Escrow<span>.</span>
            </Link>
            {data?.userId ? (
              <span className="who">
                Signed in as {data.userId} ·{" "}
                <Form method="post" action="/sign-out" reloadDocument className="signout">
                  <button type="submit">Sign out</button>
                </Form>
              </span>
            ) : null}
          </div>
        </header>
        <p className="testmode" role="note">
          Test mode: no real money. Payments go to a simulated provider.
        </p>
        {children}
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

export default function App() {
  return <Outlet />;
}

export function ErrorBoundary() {
  const error = useRouteError();
  const notFound = isRouteErrorResponse(error) && error.status === 404;
  return (
    <main>
      <h1>{notFound ? "Not found" : "Something went wrong"}</h1>
      <p className="muted">
        {notFound ? "There is nothing at this address, or it is not yours to see." : "Try again in a moment. Nothing was paid or released by this error."}
      </p>
      <Link to="/" className="btn">
        Go to the start
      </Link>
    </main>
  );
}
