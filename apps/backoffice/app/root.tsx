import { type ReactNode, useContext } from "react";
import { Form, isRouteErrorResponse, Link, Links, Meta, NavLink, Outlet, Scripts, ScrollRestoration, useRouteError, useRouteLoaderData } from "react-router";
import "../../../prototype/styles/tokens.css";
import "../../web/app/styles/app.css";
import "./styles/backoffice.css";
import { NonceContext } from "./lib/security.js";
import { currentStaff } from "./lib/session.server.js";
import { may, ROLE_LABEL } from "./lib/staff.js";

/** A small icon drawn inline, so no extra request is needed. */
export function links() {
  return [
    {
      rel: "icon",
      href: "data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 32 32%22%3E%3Crect width=%2232%22 height=%2232%22 rx=%227%22 fill=%22%230f1b2d%22/%3E%3Cpath d=%22M9 16h14%22 stroke=%22%234fd1b8%22 stroke-width=%224%22 stroke-linecap=%22round%22/%3E%3C/svg%3E",
    },
  ];
}

export async function loader({ request }: { request: Request }) {
  return { staff: await currentStaff(request) };
}

/**
 * Every page shows staff-only detail (dispute statements, ledger rows, payouts): no cache may keep one, so it is gone
 * from the browser after sign-out (security review, 1 Dec 2026).
 */
export function headers() {
  return { "Cache-Control": "private, no-store", Vary: "Cookie" };
}

export function Layout({ children }: { readonly children: ReactNode }) {
  const data = useRouteLoaderData<typeof loader>("root");
  const nonce = useContext(NonceContext);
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
              <nav className="bo-nav" aria-label="Back office">
                <NavLink to="/" end>
                  Work queue
                </NavLink>
                {may(data.staff.role, "payouts.read") ? <NavLink to="/switches">Switches</NavLink> : null}
                {may(data.staff.role, "org.keys.revoke") ? <NavLink to="/org-keys">Organisation keys</NavLink> : null}
                {may(data.staff.role, "account.sessions.end") ? <NavLink to="/person-sessions">Sessions</NavLink> : null}
                {may(data.staff.role, "staff.approve") ? <NavLink to="/team">Staff</NavLink> : null}
              </nav>
            ) : null}
            {data?.staff ? (
              <span className="who">
                {data.staff.name ?? data.staff.staffId} · {ROLE_LABEL[data.staff.role]} ·{" "}
                <Form method="post" action="/sign-out" reloadDocument className="signout">
                  <button type="submit">Sign out</button>
                </Form>
              </span>
            ) : null}
          </div>
        </header>
        <p className="testmode" role="note">
          Test mode: no real money. Staff may also sign in by a chosen name and role, which live mode does not allow.
        </p>
        {children}
        <ScrollRestoration nonce={nonce} />
        <Scripts nonce={nonce} />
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
