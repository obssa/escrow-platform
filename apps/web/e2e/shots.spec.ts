import { expect, test } from "@playwright/test";

// Screenshots of the main screens for a person to look at. Runs only with SHOTS=1.
test.skip(process.env["SHOTS"] !== "1", "screenshots only on request");

test("screens", async ({ browser }, info) => {
  const dir = `test-results/shots/${info.project.name}`;
  const buyerName = `almaz_${Date.now().toString(36)}`;
  const sellerName = `abebe_${Date.now().toString(36)}`;
  const page = async (who: string, scheme: "light" | "dark") => {
    const context = await browser.newContext({ colorScheme: scheme, viewport: info.project.use.viewport ?? { width: 360, height: 740 } });
    const p = await context.newPage();
    await p.goto("/sign-in");
    await p.getByLabel("Your name").fill(who);
    await p.getByRole("button", { name: "Sign in", exact: true }).click();
    return p;
  };
  const seller = await page(sellerName, "light");
  await seller.screenshot({ path: `${dir}/1-home.png`, fullPage: true });
  await seller.getByRole("link", { name: "Start a deal" }).click();
  await seller.screenshot({ path: `${dir}/2-new-deal.png`, fullPage: true });
  await seller.getByLabel("I am selling").check();
  await seller.getByLabel("The other person").fill(buyerName);
  await seller.getByLabel("Exactly what is sold").fill("Samsung Galaxy A54, 128 GB, black");
  await seller.getByLabel("Condition").fill("Used, like new");
  await seller.getByLabel("Included").or(seller.getByLabel("What comes with it")).fill("Charger and box");
  await seller.getByLabel("Price in birr").fill("38,500");
  await seller.getByRole("button", { name: "Send the terms" }).click();
  await expect(seller).toHaveURL(/\/deals\/[0-9a-f-]{36}$/);
  const deal = new URL(seller.url()).pathname;

  const buyer = await page(buyerName, "dark");
  await buyer.goto(deal);
  await buyer.screenshot({ path: `${dir}/3-review-dark.png`, fullPage: true });
  for (const point of ["price", "item", "deadline"]) await buyer.locator(`[data-point=${point}]`).getByRole("button", { name: "I confirm this" }).click();
  await expect(buyer.locator("[data-point=deadline][data-done=true]")).toBeVisible();
  await buyer.screenshot({ path: `${dir}/4-confirming-dark.png`, fullPage: true });
  for (const point of ["release", "problem", "safety"]) {
    await buyer.locator(`[data-point=${point}]`).getByRole("button", { name: "I confirm this" }).click();
    await expect(buyer.locator(`[data-point=${point}][data-done=true]`)).toBeVisible();
  }
  await buyer.getByRole("button", { name: "Accept these terms" }).click();
  await buyer.getByRole("button", { name: /^Pay ETB/ }).click();
  await buyer.screenshot({ path: `${dir}/5-pay-dark.png`, fullPage: true });
  await buyer.getByRole("button", { name: "Pay now (test)" }).click();
  await expect(buyer.locator(".chip")).toHaveText("Money held", { timeout: 20_000 });
  await seller.reload();
  await seller.screenshot({ path: `${dir}/6-held-seller.png`, fullPage: true });
  await buyer.reload();
  await buyer.getByRole("button", { name: "Show my handover code" }).click();
  await expect(buyer.locator("[data-handover-code]")).toBeVisible();
  await buyer.screenshot({ path: `${dir}/7-handover-code-buyer-dark.png`, fullPage: true });
  await seller.getByLabel("The buyer's handover code").fill("123456");
  await seller.screenshot({ path: `${dir}/8-enter-code-seller.png`, fullPage: true });
  await seller.getByText("Ask to cancel").click();
  await seller.getByRole("button", { name: "Ask the buyer to cancel" }).click();
  await expect(seller.getByRole("heading", { name: "You asked to cancel" })).toBeVisible();
  await seller.screenshot({ path: `${dir}/9-asked-to-cancel-seller.png`, fullPage: true });
  await buyer.reload();
  await buyer.screenshot({ path: `${dir}/10-cancel-asked-buyer-dark.png`, fullPage: true });
  await buyer.getByRole("button", { name: "Agree to cancel" }).click();
  await expect(buyer.locator(".chip")).toHaveText("Cancelled");
  await buyer.screenshot({ path: `${dir}/11-cancelled-buyer-dark.png`, fullPage: true });
});
