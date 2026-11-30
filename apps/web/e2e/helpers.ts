import { type Browser, expect, type Page } from "@playwright/test";

/** What the browser tests share: people signing in, and deals agreed and paid through the real screens. */

export const POINTS = ["price", "item", "deadline", "release", "problem", "safety"] as const;
let serial = 0;
export const name = (role: string): string => `${role}_${Date.now().toString(36)}_${++serial}`;

export async function personIn(browser: Browser, who: string, javaScript = true): Promise<Page> {
  const context = await browser.newContext({ javaScriptEnabled: javaScript });
  const page = await context.newPage();
  await page.goto("/sign-in");
  await page.getByLabel("Your name").fill(who);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByText(`Signed in as ${who}`)).toBeVisible();
  return page;
}

/** The seller writes the terms and sends them to the buyer. Returns the deal's address. */
export async function proposeAsSeller(page: Page, buyer: string, price = "20,000", delivery = "Handed over in person"): Promise<string> {
  await page.getByRole("link", { name: "Start a deal" }).click();
  await page.getByLabel("I am selling").check();
  await page.getByLabel("The other person").fill(buyer);
  await page.getByLabel("Exactly what is sold").fill("Samsung Galaxy A54, 128 GB, black");
  await page.getByLabel("Condition").fill("Used, like new");
  await page.getByLabel("Price in birr").fill(price);
  await page.getByLabel("How it is delivered").selectOption({ label: delivery });
  await page.getByRole("button", { name: "Send the terms" }).click();
  await expect(page).toHaveURL(/\/deals\/[0-9a-f-]{36}$/);
  return new URL(page.url()).pathname;
}

export async function confirmAndAccept(page: Page): Promise<void> {
  for (const point of POINTS) {
    await page.locator(`[data-point=${point}]`).getByRole("button", { name: "I confirm this" }).click();
    await expect(page.locator(`[data-point=${point}][data-done=true]`)).toBeVisible();
  }
  await page.getByRole("button", { name: "Accept these terms" }).click();
}

export const chip = (page: Page) => page.locator(".chip");

/** Both sides agree and the buyer pays. Returns the two pages and the deal's address. */
export async function paidDeal(browser: Browser, delivery?: string) {
  const buyerName = name("buyer");
  const sellerName = name("seller");
  const seller = await personIn(browser, sellerName);
  const buyer = await personIn(browser, buyerName);
  const deal = await proposeAsSeller(seller, buyerName, "20,000", delivery);
  await buyer.goto(deal);
  await confirmAndAccept(buyer);
  await buyer.getByRole("button", { name: /^Pay ETB 20,000\.00$/ }).click();
  await buyer.getByRole("button", { name: "Pay now (test)" }).click();
  await expect(chip(buyer)).toHaveText("Money held", { timeout: 20_000 });
  await seller.reload();
  return { buyer, seller, deal, buyerName, sellerName };
}
