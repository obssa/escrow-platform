import type { ReactNode } from "react";
import { isRouteErrorResponse, Link, Links, Meta, Outlet, Scripts, ScrollRestoration, useRouteError, useRouteLoaderData } from "react-router";
import "../../../prototype/styles/tokens.css";
import "../../web/app/styles/app.css";
import "./styles/backoffice.css";
import { currentStaff } from "./lib/session.server.js";
import { ROLE_LABEL } from "./lib/staff.js";

export async function loader({ request }: { request: Request }) {
  return { staff: await currentStaff(request) };
}

export function Layout({ children }: { readonly children: ReactNode }) {
  const data = useRouteLoaderData<typeof loader>("root");
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="color-scheme" content="light dark" />
        <meta name="robots" content="noindex" />
        <Meta />
        <Links />
      </head>
      <body className="backoffice">
        <header className="topbar">
          <div className="inner">
            <Link to="/" className="brand">
              Escrow<span>.</span> back office
            </Link>
            {data?.staff ? (
              <span className="who">
                {data.staff.staffId} · {ROLE_LABEL[data.staff.role]} ·{" "}
                <Link to="/sign-out" reloadDocument>
                  Sign out
                </Link>
              </span>
            ) : null}
          </div>
        </header>
        <p className="testmode" role="note">
          Test mode: no real money. Staff sign in by name and role until real staff sign-in is built.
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
      <p className="muted">{notFound ? "There is nothing at this address." : "Try again in a moment. Nothing was changed by this error."}</p>
      <Link to="/" className="btn">
        Back to the work queue
      </Link>
    </main>
  );
}
