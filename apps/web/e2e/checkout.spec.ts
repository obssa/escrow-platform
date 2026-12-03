import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import { chip, name, POINTS, personIn } from "./helpers.js";
import { API_URL } from "./stack.js";

/**
 * Hosted checkout (R3 step 5; ADR 0006, section 3): a business sells through a payment link; a buyer opens it, reads
 * the terms before signing in, signs in, confirms each key point, buys, and pays. Against the real API, worker and
 * database, with the simulated provider.
 */

const TERMS = {
  category: "phone_electronics",
  item: { title: "Tecno Spark 20, 256 GB", condition: "New, sealed", included: "Charger" },
  price: { amount: "1500000", currency: "ETB" },
  feePayer: "buyer",
  delivery: { method: "shipped", hours: 72 },
  inspectionHours: 24,
  acceptancePoints: ["It is the model described", "It switches on and works"],
  returnRule: "return_for_refund",
};

/** A business, made through the API by its owner, with one payment link. Returns the link's code. */
async function businessLink(
  request: APIRequestContext,
  options: { maxDeals?: number } = {},
): Promise<{ code: string; owner: string; orgName: string; orgId: string }> {
  const owner = name("owner");
  const orgName = `Shop ${owner}`;
  const json = { "x-test-user": owner, "content-type": "application/json" };
  const org = await request.post(`${API_URL}/v1/orgs`, { headers: { ...json, "idempotency-key": `org-${owner}` }, data: { name: orgName } });
  expect(org.ok(), await org.text()).toBe(true);
  const orgId = (await org.json()).id as string;
  const link = await request.post(`${API_URL}/v1/orgs/${orgId}/links`, {
    headers: { ...json, "idempotency-key": `link-${owner}` },
    data: { terms: TERMS, ...options },
  });
  expect(link.status()).toBe(201);
  return { code: (await link.json()).code as string, owner, orgName, orgId };
}

async function tickEveryPoint(page: Page): Promise<void> {
  for (const point of POINTS) await page.locator(`[data-point=${point}] input[type=checkbox]`).check();
}

const BUY = /^Agree and go to payment, ETB 15,\d{3}\.\d{2}$/;

test("a buyer reads a payment link, signs in, confirms each point, buys and pays", async ({ browser, request }) => {
  const { code, orgName } = await businessLink(request);

  // Anyone with the link reads the seller, the terms and the price before signing in.
  const visitor = await (await browser.newContext()).newPage();
  await visitor.goto(`/l/${code}`);
  await expect(visitor.getByRole("heading", { level: 1 })).toHaveText("Tecno Spark 20, 256 GB");
  await expect(visitor.getByText(`${orgName} sells through escrow`)).toBeVisible();
  await expect(visitor.getByText(`You buy Tecno Spark 20, 256 GB from ${orgName}`)).toBeVisible();
  await expect(visitor.locator("[data-qr]")).toBeVisible();
  await expect(visitor.locator("[data-link-address]")).toHaveText(new RegExp(`/l/${code}$`));
  await expect(visitor.getByRole("button", { name: BUY })).toHaveCount(0);

  // Signing in comes back to the link.
  await visitor.getByRole("link", { name: "Sign in to buy" }).click();
  const buyerName = name("buyer");
  await visitor.getByLabel("Your name").fill(buyerName);
  await visitor.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(visitor).toHaveURL(new RegExp(`/l/${code}$`));

  // Every point must be ticked: the browser does not send the form before.
  await visitor.getByRole("button", { name: BUY }).click();
  await expect(visitor).toHaveURL(new RegExp(`/l/${code}$`));
  await tickEveryPoint(visitor);
  await visitor.getByRole("button", { name: BUY }).click();
  await expect(visitor).toHaveURL(/\/deals\/[0-9a-f-]{36}$/);
  const deal = new URL(visitor.url()).pathname;
  // Made already agreed by both sides: straight to paying.
  await expect(chip(visitor)).toHaveText("Agreed, waiting for payment");

  // Buying again before paying goes to the same deal; nothing new is made.
  await visitor.goto(`/l/${code}`);
  await tickEveryPoint(visitor);
  await visitor.getByRole("button", { name: BUY }).click();
  await expect(visitor).toHaveURL(new RegExp(`${deal}$`));

  await visitor.getByRole("button", { name: /^Pay ETB 15,/ }).click();
  await visitor.getByRole("button", { name: "Pay now (test)" }).click();
  await expect(chip(visitor)).toHaveText("Money held", { timeout: 20_000 });
});

test("the whole journey: a link bought and paid, delivered by the business from its screens, accepted, and the money on its way to it", async ({
  browser,
  request,
}) => {
  const { code, owner, orgName, orgId } = await businessLink(request);

  // The buyer buys through the link and pays.
  const buyer = await personIn(browser, name("buyer"));
  await buyer.goto(`/l/${code}`);
  await tickEveryPoint(buyer);
  await buyer.getByRole("button", { name: BUY }).click();
  await expect(buyer).toHaveURL(/\/deals\/[0-9a-f-]{36}$/);
  const dealId = new URL(buyer.url()).pathname.split("/")[2] as string;
  await buyer.getByRole("button", { name: /^Pay ETB 15,/ }).click();
  await buyer.getByRole("button", { name: "Pay now (test)" }).click();
  await expect(chip(buyer)).toHaveText("Money held", { timeout: 20_000 });

  // The business sees the money held for it, opens the deal from its own deals, and delivers it in its name.
  const business = await personIn(browser, owner);
  await business.goto(`/business/${orgId}`);
  await expect(business.locator("[data-stat=held]")).toContainText("1 deal");
  await business.getByRole("link", { name: "Deals", exact: true }).click();
  await business.locator(`[data-deal="${dealId}"] a`).first().click();
  await expect(business).toHaveURL(new RegExp(`/deals/${dealId}\\?org=${orgId}$`));
  await expect(business.locator("[data-acting-for]")).toContainText(orgName);
  await business.getByRole("button", { name: "I have delivered it" }).click();
  await expect(chip(business)).toHaveText("Buyer is checking");

  // The buyer finds it as agreed and releases the money.
  await buyer.reload();
  await buyer.getByRole("button", { name: "Everything is as agreed: release the money" }).click();
  await expect(chip(buyer)).toHaveText(/Money released|Completed/);

  // The business's dashboard: nothing held any more, the deal's money on its way to it (a new business's first payout
  // waits a day), and never counted twice.
  await expect(async () => {
    await business.goto(`/business/${orgId}`);
    await expect(business.locator("[data-stat=held]")).toContainText("0 deals", { timeout: 1_000 });
    await expect(business.locator("[data-stat=payingOut]")).toContainText("1 deal", { timeout: 1_000 });
  }).toPass({ timeout: 30_000 });
  // Its statement shows the money held and released for it.
  await business.getByRole("link", { name: "Statements", exact: true }).click();
  await expect(business.locator("[data-count=deals]")).toHaveText("1 deal made");
  await expect(business.locator("[data-total=seller_payable] [data-credit]")).toHaveText("ETB 15,000.00");
});

test("buying through a link works with JavaScript off, and a sold-out link says so", async ({ browser, request }) => {
  const { code } = await businessLink(request, { maxDeals: 1 });
  const buyer = await personIn(browser, name("buyer"), false);
  await buyer.goto(`/l/${code}`);
  await tickEveryPoint(buyer);
  await buyer.getByRole("button", { name: BUY }).click();
  await expect(buyer).toHaveURL(/\/deals\/[0-9a-f-]{36}$/);

  // Its one place is taken by that deal until it is paid or ends.
  const other = await personIn(browser, name("buyer"));
  await other.goto(`/l/${code}`);
  await expect(other.locator("[data-unavailable=sold_out]")).toHaveText("Sold out: this link has made all the deals it may.");
  await expect(other.getByRole("button", { name: BUY })).toHaveCount(0);
});

test("an address that is not a link's finds nothing", async ({ page }) => {
  for (const path of ["/l/abcdefghjk", "/l/NOT-A-CODE"]) {
    const response = await page.goto(path);
    expect(response?.status()).toBe(404);
  }
});
