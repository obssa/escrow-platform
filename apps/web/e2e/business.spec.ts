import { expect, test } from "@playwright/test";
import { name, POINTS, personIn } from "./helpers.js";
import { API_URL } from "./stack.js";

/**
 * The business screens (R3 step 6): an owner makes an organisation, sees its dashboard and deals, and opens a deal as
 * the organisation; someone not in it sees nothing. Against the real API, worker and database.
 */

const TERMS = {
  category: "phone_electronics",
  item: { title: "Infinix Hot 40, 128 GB", condition: "New, sealed", included: "Charger" },
  price: { amount: "1200000", currency: "ETB" },
  feePayer: "buyer",
  delivery: { method: "shipped", hours: 72 },
  inspectionHours: 24,
  acceptancePoints: ["It is the model described"],
  returnRule: "return_for_refund",
};

test("an owner makes an organisation, follows its deals, and opens one as the organisation", async ({ browser, request }) => {
  const owner = name("owner");
  const orgName = `Business ${owner}`;
  const page = await personIn(browser, owner);
  await page.getByRole("link", { name: "Business" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Business");
  await page.getByLabel("Its name").fill(orgName);
  await page.getByRole("button", { name: "Make it" }).click();
  await expect(page).toHaveURL(/\/business\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(orgName);
  await expect(page.getByText("Your role: Owner")).toBeVisible();
  const orgId = new URL(page.url()).pathname.split("/")[2] as string;

  // Nothing yet.
  await expect(page.locator("[data-stat=held]")).toContainText("0 deals");
  await expect(page.locator("[data-links-on]")).toHaveText("No payment link is on.");
  await expect(page.getByText("No deals here yet.")).toBeVisible();

  // A link, made through the API, and a buyer's deal through it.
  const json = { "content-type": "application/json" };
  const link = await request.post(`${API_URL}/v1/orgs/${orgId}/links`, {
    headers: { ...json, "x-test-user": owner, "idempotency-key": `link-${owner}` },
    data: { terms: TERMS },
  });
  expect(link.status(), await link.text()).toBe(201);
  const code = (await link.json()).code as string;
  const shown = await (await request.get(`${API_URL}/v1/links/${code}`)).json();
  const buyer = name("buyer");
  const bought = await request.post(`${API_URL}/v1/links/${code}/deals`, {
    headers: { ...json, "x-test-user": buyer, "idempotency-key": `buy-${buyer}` },
    data: { version: shown.version, confirmed: [...POINTS], buyerPays: shown.quote.buyerPays },
  });
  expect(bought.status(), await bought.text()).toBe(201);
  const dealId = (await bought.json()).id as string;

  await page.reload();
  await expect(page.locator("[data-stat=unpaid]")).toContainText("1 deal");
  await expect(page.locator("[data-links-on]")).toHaveText("1 payment link is on.");
  await expect(page.locator(`[data-deal="${dealId}"]`)).toContainText("Infinix Hot 40, 128 GB");
  await expect(page.locator(`[data-deal="${dealId}"] [data-state=AGREED]`)).toBeVisible();

  // The deals tab, by view.
  await page.getByRole("link", { name: "Deals", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/business/${orgId}/deals$`));
  await page.getByRole("link", { name: "Not paid" }).click();
  await expect(page.locator(`[data-deal="${dealId}"]`)).toBeVisible();
  await page.getByRole("link", { name: "Problems" }).click();
  await expect(page.getByText("No deals here yet.")).toBeVisible();
  await page.getByRole("link", { name: "All", exact: true }).click();

  // Opened as the organisation: the page says so.
  await page.locator(`[data-deal="${dealId}"] a`).first().click();
  await expect(page).toHaveURL(new RegExp(`/deals/${dealId}\\?org=${orgId}$`));
  await expect(page.locator("[data-acting-for]")).toHaveText(`You are acting for ${orgName}. What you do here, you do in its name.`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Infinix Hot 40, 128 GB");

  // Someone not in it learns nothing about it, nor about its deal.
  const outsider = await personIn(browser, name("outsider"));
  for (const path of [`/business/${orgId}`, `/business/${orgId}/deals`, `/deals/${dealId}?org=${orgId}`]) {
    const response = await outsider.goto(path);
    expect(response?.status(), path).toBe(404);
  }
  expect((await outsider.goto("/business/not-an-organisation"))?.status()).toBe(404);
});
