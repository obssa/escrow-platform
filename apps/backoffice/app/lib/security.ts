import { createContext } from "react";

/**
 * The headers every page carries (docs/04, section 5; security review, 1 Dec 2026). Scripts run only from this site
 * and with this response's nonce (React Router's own inline scripts get it); nothing may frame a page, nor a form post
 * anywhere else. HSTS only where the app is served over https. Kept the same in the web app and the back office (a test
 * compares the two files).
 */
export function securityHeaders(nonce: string, https: boolean): Readonly<Record<string, string>> {
  return {
    "Content-Security-Policy": [
      "default-src 'self'",
      `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`,
      "style-src 'self'",
      "img-src 'self' data:",
      "font-src 'self'",
      "connect-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join("; "),
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
    ...(https ? { "Strict-Transport-Security": "max-age=31536000; includeSubDomains" } : {}),
  };
}

/** This response's nonce, for the scripts the root writes. Empty in the browser, where it is not needed. */
export const NonceContext = createContext<string | undefined>(undefined);
