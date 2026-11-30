import { type Browser, expect, type Page, test } from "@playwright/test";
import { chip, confirmAndAccept, name, personIn, proposeAsSeller } from "./helpers.js";
import { API_URL, BACKOFFICE_URL, WEB_URL } from "./stack.js";

/** The back office in a real browser: staff sign in by role and work through the queue (R2 step 8). */

async function staffIn(browser: Browser, staffId: string, role: string): Promise<Page> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`${BACKOFFICE_URL}/`);
  await expect(page).toHaveURL(/\/sign-in/);
  await page.getByLabel("Your name").fill(staffId);
  await page.getByLabel("Your role").selectOption({ value: role });
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Work queue" })).toBeVisible();
  return page;
}

test("staff sign in by name and role; a bad name is refused", async ({ browser }) => {
  const page = await (await browser.newContext()).newPage();
  await page.goto(`${BACKOFFICE_URL}/sign-in`);
  await page.getByLabel("Your name").fill("not a name!");
  await page.getByLabel("Your role").selectOption({ value: "finance" });
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("alert")).toContainText("Enter a name");
  const finance = await staffIn(browser, name("finance"), "finance");
  await expect(finance.getByText("Finance ·")).toBeVisible();
});

test("money that could not be used reaches finance's queue, and is marked handled with a note", async ({ browser, request }) => {
  // A deal is agreed, and the buyer pays the wrong amount: the money is owed back, and finance is told.
  const buyerName = name("buyer");
  const seller = await personIn(browser, name("seller"));
  const deal = await proposeAsSeller(seller, buyerName, "20,000", "Sent by courier or post");
  const buyer = await personIn(browser, buyerName);
  await buyer.goto(deal);
  await confirmAndAccept(buyer);
  // Wait until the acceptance has landed before paying through the API.
  await expect(chip(buyer)).toHaveText("Agreed, waiting for payment");
  const dealId = deal.split("/").pop() ?? "";
  const payment = await (await request.post(`${API_URL}/v1/deals/${dealId}/payments`, { headers: { "x-test-user": buyerName } })).json();
  const paid = await request.post(`${API_URL}/v1/test/payments/${payment.paymentId}/pay-amount`, {
    headers: { "x-test-user": buyerName, "content-type": "application/json" },
    data: { amount: { amount: "100", currency: "ETB" } },
  });
  expect(paid.status()).toBe(200);

  const finance = await staffIn(browser, name("finance"), "finance");
  const item = finance.locator("[data-topic='payment.unmatched']").filter({ hasText: dealId });
  await expect(async () => {
    await finance.reload();
    await expect(item).toHaveCount(1, { timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  await expect(item.getByRole("heading", { name: "Money that could not be used" })).toBeVisible();

  // Support does not handle money: the item is not in its queue. Read from the API, with the whole queue in view, so
  // an item beyond the first page cannot make this pass.
  const supportQueue = await (await request.get(`${API_URL}/v1/staff/work`, { headers: { "x-test-staff": `${name("support")}:support` } })).json();
  expect(supportQueue.open).toBe(supportQueue.items.length);
  expect(supportQueue.items.filter((item: { topic: string }) => item.topic === "payment.unmatched")).toEqual([]);

  await item.getByLabel("What you did").fill("Checked: the return is on its way.");
  await item.getByRole("button", { name: "Mark handled" }).click();
  await expect(finance.getByRole("status")).toHaveText("Marked handled.");
  await expect(finance.locator("[data-topic='payment.unmatched']").filter({ hasText: dealId })).toHaveCount(0);
});

test("a form sent from another site is refused, and signing out takes a form", async ({ browser, request }) => {
  // Cross-site request forgery: the browser names the page a form came from, and only the app's own pages are accepted.
  for (const [url, field] of [
    [`${BACKOFFICE_URL}/sign-in`, "staffId"],
    [`${WEB_URL}/sign-in`, "name"],
  ] as const) {
    const form = { [field]: "someone", role: "finance" };
    // From another site: React Router refuses it before any action runs (400); our own check would too.
    const forged = await request.post(url, { headers: { origin: "http://evil.example" }, form, maxRedirects: 0 });
    expect([400, 403]).toContain(forged.status());
    // With no Origin at all, which the framework lets through: refused by ours.
    const unnamed = await request.post(url, { form, maxRedirects: 0 });
    expect(unnamed.status()).toBe(403);
    for (const refused of [forged, unnamed]) expect(refused.headers()["set-cookie"]).toBeUndefined();
  }
  const staff = await staffIn(browser, name("finance"), "finance");
  // A link to the sign-out address does not sign anyone out.
  await staff.goto(`${BACKOFFICE_URL}/sign-out`);
  await expect(staff.getByRole("heading", { name: "Work queue" })).toBeVisible();
  await staff.getByRole("button", { name: "Sign out" }).click();
  await expect(staff).toHaveURL(/\/sign-in/);
});
