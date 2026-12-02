import { type ReactNode, useContext } from "react";
import {
  Form,
  isRouteErrorResponse,
  Link,
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
  useLocation,
  useRouteError,
  useRouteLoaderData,
} from "react-router";
import "../../../prototype/styles/tokens.css";
import "./styles/app.css";
import { LANG_NAME, LANGS } from "./lib/i18n.js";
import { useLang, useMessages } from "./lib/lang.js";
import { langOf } from "./lib/lang.server.js";
import { NonceContext } from "./lib/security.js";
import { currentCaller, currentUser } from "./lib/session.server.js";

/** A small icon drawn inline, so no extra request is needed on a slow connection. */
export function links() {
  return [
    {
      rel: "icon",
      href: "data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 32 32%22%3E%3Crect width=%2232%22 height=%2232%22 rx=%227%22 fill=%22%230f1b2d%22/%3E%3Cpath d=%22M9 16h14M16 9v14%22 stroke=%22%234fd1b8%22 stroke-width=%224%22 stroke-linecap=%22round%22/%3E%3C/svg%3E",
    },
  ];
}

/**
 * Every page depends on who is signed in and on the language they chose or their browser asks for, and many show
 * personal details: no shared cache may keep one, and any cache must tell the languages apart.
 */
export function headers() {
  return { "Cache-Control": "private, no-store", Vary: "Cookie, Accept-Language" };
}

export async function loader({ request }: { request: Request }) {
  return { userId: await currentUser(request), real: (await currentCaller(request))?.kind === "account", lang: langOf(request) };
}

export function Layout({ children }: { readonly children: ReactNode }) {
  const data = useRouteLoaderData<typeof loader>("root");
  const lang = useLang();
  const t = useMessages().shell;
  const location = useLocation();
  const nonce = useContext(NonceContext);
  return (
    <html lang={lang}>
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
              {t.brand}
              <span>.</span>
            </Link>
            <Form method="post" action="/language" reloadDocument className="langswitch" aria-label={t.language}>
              <input type="hidden" name="back" value={`${location.pathname}${location.search}`} />
              {LANGS.filter((other) => other !== lang).map((other) => (
                <button key={other} type="submit" name="lang" value={other} lang={other}>
                  {LANG_NAME[other]}
                </button>
              ))}
            </Form>
            {data?.userId ? (
              <span className="who">
                {t.signedInAs(data.userId)} · <Link to="/business">{t.business}</Link> ·{" "}
                {data.real ? (
                  <>
                    <Link to="/account">{t.account}</Link> ·{" "}
                  </>
                ) : null}
                <Form method="post" action="/sign-out" reloadDocument className="signout">
                  <button type="submit">{t.signOut}</button>
                </Form>
              </span>
            ) : null}
          </div>
        </header>
        <p className="testmode" role="note">
          {t.testMode}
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
  const t = useMessages().errors;
  const notFound = isRouteErrorResponse(error) && error.status === 404;
  return (
    <main>
      <h1>{notFound ? t.notFoundTitle : t.brokenTitle}</h1>
      <p className="muted">{notFound ? t.notFoundText : t.brokenText}</p>
      <Link to="/" className="btn">
        {t.toStart}
      </Link>
    </main>
  );
}
