import { expect, type Page, test } from "@playwright/test";
import { BACKOFFICE_URL } from "./stack.js";

/**
 * The pages' security headers (docs/04, section 5; security review, 1 Dec 2026): a strict Content Security Policy with
 * a nonce per response, no framing, and no cache of a back-office page. The pages still run their own scripts under it.
 */

/** Collects every report of something the policy blocked. */
function blocked(page: Page): string[] {
  const reports: string[] = [];
  page.on("console", (message) => {
    if (/Content Security Policy|Content-Security-Policy/i.test(message.text())) reports.push(message.text());
  });
  return reports;
}

test("the web app sends a strict policy with a fresh nonce, and its own scripts still run under it", async ({ page }) => {
  const reports = blocked(page);
  const first = await page.goto("/sign-in");
  const policy = first?.headers()["content-security-policy"] ?? "";
  expect(policy).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]{20,}' 'strict-dynamic'/);
  expect(policy).toContain("frame-ancestors 'none'");
  expect(first?.headers()["x-frame-options"]).toBe("DENY");
  expect(first?.headers()["x-content-type-options"]).toBe("nosniff");
  // Over plain http (here) there is no HSTS; it is sent only where the app is served over https.
  expect(first?.headers()["strict-transport-security"]).toBeUndefined();
  // A new nonce each time.
  const again = await page.request.get("/sign-in");
  expect(again.headers()["content-security-policy"]).not.toBe(policy);
  // The page's scripts ran (the passkey button is shown only by script), and nothing was blocked.
  await expect(page.getByRole("button", { name: "Sign in with a passkey" })).toBeVisible();
  expect(reports).toEqual([]);
});

test("the back office sends the same policy, and keeps no page in any cache", async ({ page }) => {
  const reports = blocked(page);
  const first = await page.goto(`${BACKOFFICE_URL}/`);
  expect(first?.headers()["content-security-policy"] ?? "").toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]{20,}' 'strict-dynamic'/);
  expect(first?.headers()["cache-control"]).toBe("private, no-store");
  expect(reports).toEqual([]);
});
