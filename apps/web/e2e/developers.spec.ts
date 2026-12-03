import { expect, test } from "@playwright/test";
import { name, personIn } from "./helpers.js";
import { API_URL } from "./stack.js";

/**
 * The developer screens (R4 step 5): an owner makes an API key and sees it once, the key reads the organisation's deals,
 * and is revoked; a webhook address is added with its secret shown once, its secret rotated, and switched off. A viewer
 * has no such tab, and the page is not there for them. Against the real API, worker and database.
 */

test("an owner makes and revokes an API key, and adds, rotates and switches off a webhook address", async ({ browser, request }) => {
  const owner = name("developer");
  const page = await personIn(browser, owner);
  await page.goto("/business");
  await page.getByLabel("Its name").fill(`Integrations ${owner}`);
  await page.getByRole("button", { name: "Make it" }).click();
  await expect(page).toHaveURL(/\/business\/[0-9a-f-]{36}$/);
  const orgId = new URL(page.url()).pathname.split("/")[2] as string;

  await page.getByRole("link", { name: "Developers", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/business/${orgId}/developers$`));
  await expect(page.getByText("No keys yet.")).toBeVisible();

  // A key, shown once.
  await page.getByLabel("Its name", { exact: true }).fill("Online shop");
  await page.locator("[data-scope='deals.read']").check();
  await page.getByRole("button", { name: "Make the key" }).click();
  await expect(page.locator("[data-key-made] h3")).toHaveText("Key made: Online shop");
  const presented = ((await page.locator("[data-key-value]").textContent()) ?? "").trim();
  expect(presented).toMatch(/^esk_test_[A-Za-z0-9_-]{43}$/);
  await expect(page.locator(`[data-key="${presented.slice(-4)}"]`)).toHaveAttribute("data-key-state", "on");
  await page.reload();
  await expect(page.locator("[data-key-value]")).toHaveCount(0);

  // It reads the organisation's deals; revoked, it reads nothing.
  const read = () => request.get(`${API_URL}/v1/orgs/${orgId}/deals`, { headers: { authorization: `Bearer ${presented}` } });
  expect((await read()).status()).toBe(200);
  await page
    .locator(`[data-key="${presented.slice(-4)}"]`)
    .getByRole("button", { name: "Revoke" })
    .click();
  await expect(page.locator("[data-done]")).toHaveText("Key revoked: it no longer works.");
  await expect(page.locator(`[data-key="${presented.slice(-4)}"]`)).toHaveAttribute("data-key-state", "revoked");
  expect((await read()).status()).toBe(401);

  // A webhook address, its secret shown once; a form that cannot be sent is said so.
  await page.locator("input[name=url]").fill("http://example.com/escrow-hooks");
  await page.locator("[data-event='refund.paid']").check();
  await page.getByRole("button", { name: "Add the address" }).click();
  await expect(page.getByRole("alert")).toContainText("That address cannot receive webhooks");
  await page.locator("input[name=url]").fill("https://example.com/escrow-hooks");
  await page.locator("[data-event='refund.paid']").check();
  await page.getByRole("button", { name: "Add the address" }).click();
  await expect(page.locator("[data-secret-made] h3")).toHaveText("Signing secret for https://example.com/escrow-hooks");
  const secret = ((await page.locator("[data-secret-value]").textContent()) ?? "").trim();
  expect(secret).toMatch(/^whsec_/);
  const hook = page.locator("[data-hook='https://example.com/escrow-hooks']");
  await expect(hook).toHaveAttribute("data-hook-state", "on");

  // A new secret, shown once.
  await hook.getByText("Manage").click();
  await hook.getByRole("button", { name: "New secret" }).click();
  // Read once the page shows the new one: until then it still shows the first.
  await expect(page.locator("[data-secret-value]")).not.toHaveText(secret);
  const rotated = ((await page.locator("[data-secret-value]").textContent()) ?? "").trim();
  expect(rotated).toMatch(/^whsec_/);
  expect(rotated).not.toBe(secret);

  // Its deliveries: none yet.
  await page.locator("[data-hook='https://example.com/escrow-hooks'] a").click();
  await expect(page.getByText("Nothing sent yet.")).toBeVisible();
  await page.getByRole("link", { name: "Back to developers" }).click();

  // Switched off, for good.
  const again = page.locator("[data-hook='https://example.com/escrow-hooks']");
  await again.getByText("Manage").click();
  await again.getByLabel("Switch this address off for good").check();
  await again.getByRole("button", { name: "Switch off" }).click();
  await expect(page.locator("[data-done]")).toHaveText("Webhook switched off: nothing more is sent to it.");
  await expect(page.locator("[data-hook='https://example.com/escrow-hooks']")).toHaveAttribute("data-hook-state", "by_member");

  // A viewer has no such tab, and the page is not there for them.
  const invited = await request.post(`${API_URL}/v1/orgs/${orgId}/invites`, {
    headers: { "x-test-user": owner, "idempotency-key": `invite-${owner}`, "content-type": "application/json" },
    data: { role: "viewer" },
  });
  const viewer = name("viewer");
  await request.post(`${API_URL}/v1/orgs/join`, {
    headers: { "x-test-user": viewer, "idempotency-key": `join-${viewer}`, "content-type": "application/json" },
    data: { invite: (await invited.json()).invite },
  });
  const theirs = await personIn(browser, viewer);
  await theirs.goto(`/business/${orgId}`);
  await expect(theirs.getByRole("link", { name: "Developers", exact: true })).toHaveCount(0);
  expect((await theirs.goto(`/business/${orgId}/developers`))?.status()).toBe(404);
});
