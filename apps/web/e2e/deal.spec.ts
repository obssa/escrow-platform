import { expect, type Page, test } from "@playwright/test";
import { chip, confirmAndAccept, name, paidDeal, personIn, proposeAsSeller } from "./helpers.js";
import { API_URL } from "./stack.js";

/**
 * Two people make one deal from start to finish in a real browser, against the real API, worker
 * and database, with the simulated payment provider.
 */

test("a deal from proposal to the seller being paid", async ({ browser }) => {
  const buyerName = name("buyer");
  const sellerName = name("seller");
  const seller = await personIn(browser, sellerName);
  const buyer = await personIn(browser, buyerName);

  const deal = await proposeAsSeller(seller, buyerName);
  await expect(chip(seller)).toHaveText("Waiting for agreement");
  await expect(seller.getByText("You have accepted.")).toBeVisible();

  await buyer.goto(deal);
  await expect(buyer.getByRole("heading", { level: 1 })).toHaveText("Samsung Galaxy A54, 128 GB, black");
  await expect(buyer.getByText(`You buy Samsung Galaxy A54, 128 GB, black from ${sellerName}.`)).toBeVisible();
  await expect(buyer.getByRole("button", { name: "Accept these terms" })).toBeDisabled();
  await confirmAndAccept(buyer);
  await expect(chip(buyer)).toHaveText("Agreed, waiting for payment");

  await buyer.getByRole("button", { name: /^Pay ETB 20,000\.00$/ }).click();
  await buyer.getByRole("button", { name: "Pay now (test)" }).click();
  // The page updates by itself once the provider has confirmed the payment.
  await expect(chip(buyer)).toHaveText("Money held", { timeout: 20_000 });

  await seller.reload();
  await expect(chip(seller)).toHaveText("Money held");
  // Handed over in person: there is no "delivered" button; the buyer's code does it.
  await expect(seller.getByRole("button", { name: "I have delivered it" })).toHaveCount(0);

  await buyer.reload();
  await expect(buyer.getByText("Give this code to the seller only when you have the item")).toBeVisible();
  await buyer.getByRole("button", { name: "Show my handover code" }).click();
  const code = (await buyer.locator("[data-handover-code]").textContent())?.trim() ?? "";
  expect(code).toMatch(/^\d{6}$/);

  await seller.getByLabel("The buyer's handover code").fill(code);
  await seller.getByRole("button", { name: "Confirm the handover" }).click();
  await expect(chip(seller)).toHaveText(/Money released|Completed/);

  // The worker sends the payout and the provider confirms it.
  await expect(async () => {
    await seller.reload();
    await expect(chip(seller)).toHaveText("Completed");
  }).toPass({ timeout: 20_000 });
  // The seller sees their payout, paid; the buyer is told only that the money was released.
  await expect(seller.getByRole("heading", { name: "Your payout" })).toBeVisible();
  await expect(seller.locator("[data-payout]")).toHaveAttribute("data-payout", "paid");
  await buyer.reload();
  await expect(buyer.getByRole("heading", { name: "Your payout" })).toHaveCount(0);
});

test("a wrong handover code says how many tries are left", async ({ browser }) => {
  const { buyer, seller } = await paidDeal(browser);
  await buyer.getByRole("button", { name: "Show my handover code" }).click();
  const code = (await buyer.locator("[data-handover-code]").textContent())?.trim() ?? "";
  await seller.getByLabel("The buyer's handover code").fill(code === "000000" ? "000001" : "000000");
  await seller.getByRole("button", { name: "Confirm the handover" }).click();
  await expect(seller.getByRole("alert")).toHaveText("That is not the buyer's code. 4 tries left.");
  await expect(chip(seller)).toHaveText("Money held");
});

test("a deal sent by courier is marked delivered by the seller, then accepted by the buyer", async ({ browser }) => {
  const { buyer, seller } = await paidDeal(browser, "Sent by courier or post");
  await seller.getByRole("button", { name: "I have delivered it" }).click();
  await expect(chip(seller)).toHaveText("Buyer is checking");
  // The buyer's page hears of it by itself, without a reload, well before its 15-second check (ADR 0010).
  await expect(chip(buyer)).toHaveText("Buyer is checking", { timeout: 8_000 });
  await buyer.getByRole("button", { name: "Everything is as agreed: release the money" }).click();
  await expect(chip(buyer)).toHaveText(/Money released|Completed/);
  // And the seller's, of the buyer's release.
  await expect(chip(seller)).toHaveText(/Money released|Completed/, { timeout: 8_000 });
});

test("either side cancels a deal nobody has paid, even with JavaScript turned off", async ({ browser }) => {
  const buyerName = name("buyer");
  const seller = await personIn(browser, name("seller"));
  const deal = await proposeAsSeller(seller, buyerName);
  const buyer = await personIn(browser, buyerName, false);
  await buyer.goto(deal);
  await buyer.getByText("Cancel this deal").click();
  await buyer.getByRole("button", { name: "Yes, cancel the deal" }).click();
  await expect(chip(buyer)).toHaveText("Cancelled");
  await expect(buyer.getByText("Nothing was paid, so nothing needs to be returned.")).toBeVisible();
  // A deal that ended has no steps left to show, and nothing left to cancel.
  await expect(buyer.getByRole("heading", { name: "Progress" })).toHaveCount(0);
  await expect(buyer.getByText("Cancel this deal")).toHaveCount(0);
  await seller.reload();
  await expect(chip(seller)).toHaveText("Cancelled");
});

test("money paid after the deal was cancelled is shown going back, not 'nothing was paid'", async ({ browser, request }) => {
  const buyerName = name("buyer");
  const sellerName = name("seller");
  const seller = await personIn(browser, sellerName);
  const deal = await proposeAsSeller(seller, buyerName, "20,000", "Sent by courier or post");
  const buyer = await personIn(browser, buyerName);
  // A page that has not heard of the cancellation yet (its stream not open, or lost): with it, the page would show the
  // deal cancelled at once and offer no payment (ADR 0010).
  await buyer.route("**/deals/*/live**", (route) => route.fulfill({ status: 204 }));
  await buyer.goto(deal);
  await confirmAndAccept(buyer);
  await buyer.getByRole("button", { name: /^Pay ETB 20,000\.00$/ }).click();
  await expect(buyer.getByRole("button", { name: "Pay now (test)" })).toBeVisible();
  // The seller cancels while the buyer is on the payment page; the buyer pays all the same.
  const dealId = deal.split("/").pop() ?? "";
  const cancelled = await request.post(`${API_URL}/v1/deals/${dealId}/cancel`, {
    headers: { "x-test-user": sellerName, "idempotency-key": `cancel-${dealId}` },
  });
  expect(cancelled.status()).toBe(200);
  await buyer.getByRole("button", { name: "Pay now (test)" }).click();
  // The simulated provider took the payment (an alert would say why not).
  await expect(buyer.getByRole("alert")).toHaveCount(0);
  await expect(async () => {
    const seen = await (await request.get(`${API_URL}/v1/deals/${dealId}`, { headers: { "x-test-user": buyerName } })).json();
    expect(seen.moneyBack, JSON.stringify({ state: seen.state, holding: seen.holding, moneyBack: seen.moneyBack })).not.toBeNull();
  }).toPass({ timeout: 20_000 });
  await buyer.reload();
  await expect(buyer.locator(".where")).toHaveText(/Being returned to the buyer|Returned to the buyer/);
  await expect(chip(buyer)).toHaveText("Cancelled");
  await expect(buyer.getByText(/The deal is cancelled\. ETB 20,000\.00 (is on its way back|has been returned) to the buyer\./)).toBeVisible();
});

test("a paid deal is cancelled only when both agree, and the buyer gets the money back", async ({ browser }) => {
  const { buyer, seller } = await paidDeal(browser, "Sent by courier or post");
  // The seller asks, then thinks again.
  await seller.getByText("Ask to cancel").click();
  await seller.getByRole("button", { name: "Ask the buyer to cancel" }).click();
  await expect(seller.getByRole("heading", { name: "You asked to cancel" })).toBeVisible();
  await seller.getByRole("button", { name: "Withdraw my request" }).click();
  await expect(seller.getByRole("heading", { name: "You asked to cancel" })).toHaveCount(0);

  // Asked again: the buyer keeps the deal.
  await seller.getByText("Ask to cancel").click();
  await seller.getByRole("button", { name: "Ask the buyer to cancel" }).click();
  await expect(seller.getByRole("heading", { name: "You asked to cancel" })).toBeVisible();
  await buyer.reload();
  await expect(buyer.getByRole("heading", { name: "The seller asks to cancel" })).toBeVisible();
  await buyer.getByRole("button", { name: "Keep the deal" }).click();
  await expect(buyer.getByRole("heading", { name: "The seller asks to cancel" })).toHaveCount(0);
  await expect(chip(buyer)).toHaveText("Money held");

  // Asked a third time: the buyer agrees, and the money goes back.
  await seller.reload();
  await seller.getByText("Ask to cancel").click();
  await seller.getByRole("button", { name: "Ask the buyer to cancel" }).click();
  await expect(seller.getByRole("heading", { name: "You asked to cancel" })).toBeVisible();
  await buyer.reload();
  await expect(buyer.getByText("If you agree, the deal ends and you get the money back")).toBeVisible();
  await buyer.getByRole("button", { name: "Agree to cancel" }).click();
  await expect(chip(buyer)).toHaveText("Cancelled");
  await expect(buyer.locator(".where")).toHaveText(/Being returned to the buyer|Returned to the buyer/);
  // The worker sends the refund and the provider confirms it.
  await expect(async () => {
    await buyer.reload();
    await expect(buyer.locator(".where")).toHaveText("Returned to the buyer", { timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
});

test("every step of agreeing works with JavaScript turned off", async ({ browser }) => {
  const buyerName = name("buyer");
  const seller = await personIn(browser, name("seller"));
  const deal = await proposeAsSeller(seller, buyerName);

  const buyer = await personIn(browser, buyerName, false);
  await buyer.goto(deal);
  await confirmAndAccept(buyer);
  await expect(chip(buyer)).toHaveText("Agreed, waiting for payment");
});

test("terms that changed after the page was opened cannot be confirmed unseen", async ({ browser, request }) => {
  const buyerName = name("buyer");
  const sellerName = name("seller");
  const seller = await personIn(browser, sellerName);
  const deal = await proposeAsSeller(seller, buyerName);
  const buyer = await personIn(browser, buyerName);
  // A page that has not heard of the change yet (its stream not open, or lost): the server still refuses.
  await buyer.route("**/deals/*/live**", (route) => route.fulfill({ status: 204 }));
  await buyer.goto(deal);

  // Meanwhile the seller changes the price, straight through the API.
  const dealId = deal.split("/").pop() ?? "";
  const current = await (await request.get(`${API_URL}/v1/deals/${dealId}`, { headers: { "x-test-user": sellerName } })).json();
  const changed = await request.post(`${API_URL}/v1/deals/${dealId}/terms`, {
    headers: { "x-test-user": sellerName, "idempotency-key": `change-${dealId}`, "content-type": "application/json" },
    data: { terms: { ...current.terms.document, price: { amount: "10000000", currency: "ETB" } }, reason: "New price" },
  });
  expect(changed.status()).toBe(200);

  await buyer.locator("[data-point=price]").getByRole("button", { name: "I confirm this" }).click();
  await expect(buyer.getByRole("alert")).toContainText("The terms changed since you opened this page");
  await expect(buyer.getByRole("heading", { name: "The terms, version 2" })).toBeVisible();
  await expect(buyer.locator("[data-point=price][data-done=false]")).toBeVisible();
});

test("terms changed by the other side show on the page without reloading it (ADR 0010)", async ({ browser, request }) => {
  const buyerName = name("buyer");
  const sellerName = name("seller");
  const seller = await personIn(browser, sellerName);
  const deal = await proposeAsSeller(seller, buyerName);
  const buyer = await personIn(browser, buyerName);
  await buyer.goto(deal);
  await expect(buyer.getByRole("heading", { name: "The terms, version 1" })).toBeVisible();

  const dealId = deal.split("/").pop() ?? "";
  const current = await (await request.get(`${API_URL}/v1/deals/${dealId}`, { headers: { "x-test-user": sellerName } })).json();
  const changed = await request.post(`${API_URL}/v1/deals/${dealId}/terms`, {
    headers: { "x-test-user": sellerName, "idempotency-key": `live-${dealId}`, "content-type": "application/json" },
    data: { terms: { ...current.terms.document, price: { amount: "10000000", currency: "ETB" } }, reason: "New price" },
  });
  expect(changed.status()).toBe(200);

  // Well before the page's own check every 15 seconds.
  await expect(buyer.getByRole("heading", { name: "The terms, version 2" })).toBeVisible({ timeout: 8_000 });
});

test("the terms form explains what is wrong", async ({ browser }) => {
  const seller = await personIn(browser, name("seller"));
  await seller.goto("/deals/new");
  await seller.getByLabel("The other person").fill(name("buyer"));
  await seller.getByLabel("Exactly what is sold").fill("A phone");
  await seller.getByLabel("Condition").fill("New");
  await seller.getByLabel("Price in birr").fill("lots");
  await seller.getByRole("button", { name: "Send the terms" }).click();
  await expect(seller.getByRole("alert")).toContainText("Write the price in birr");

  await seller.getByLabel("Price in birr").fill("5,000,000");
  await seller.getByRole("button", { name: "Send the terms" }).click();
  await expect(seller.getByRole("alert")).toContainText("This deal is over a limit");
  await expect(seller.getByRole("alert")).toContainText("While the service is new, deals this large are not accepted yet.");

  // A mistake the API finds in the terms is worded here from its code, not shown as the API wrote it.
  await seller.getByLabel("Price in birr").fill("5,000");
  await seller.getByLabel("The buyer accepts the item when all of these are true").fill(["Screen has no cracks", "screen has no cracks"].join("\n"));
  await seller.getByRole("button", { name: "Send the terms" }).click();
  await expect(seller.getByRole("alert")).toContainText("Write each point only once.");
  await expect(seller.getByRole("alert")).not.toContainText("acceptance points must not repeat");
});

test("someone who is not part of a deal cannot see it, and nobody can without signing in", async ({ browser }) => {
  const seller = await personIn(browser, name("seller"));
  const deal = await proposeAsSeller(seller, name("buyer"));

  const stranger = await personIn(browser, name("stranger"));
  const response = await stranger.goto(deal);
  expect(response?.status()).toBe(404);
  await expect(stranger.getByRole("heading", { level: 1 })).toHaveText("Not found");

  const anonymous = await (await browser.newContext()).newPage();
  await anonymous.goto(deal);
  await expect(anonymous).toHaveURL(/\/sign-in\?back=/);
});

test("pages fit a phone screen and have one main heading", async ({ browser }) => {
  const seller = await personIn(browser, name("seller"));
  const deal = await proposeAsSeller(seller, name("buyer"));
  for (const path of ["/", "/deals/new", deal]) {
    await seller.goto(path);
    expect(await seller.locator("h1").count()).toBe(1);
    const overflow = await seller.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  }
});

test("a problem is reported about an agreed point, the money freezes, and an accepted offer settles it", async ({ browser }, info) => {
  const shot = async (page: Page, file: string) => {
    if (process.env["SHOTS"] === "1") await page.screenshot({ path: `test-results/shots/${info.project.name}/${file}.png`, fullPage: true });
  };
  const { seller, deal, buyerName } = await paidDeal(browser, "Sent by courier or post");
  // The buyer reports the problem with JavaScript turned off: the form works all the same.
  const buyer = await personIn(browser, buyerName, false);
  await buyer.goto(deal);
  await buyer.getByText("Report a problem").click();
  await buyer.getByLabel("What went wrong").selectOption({ label: "It was not delivered" });
  await buyer.getByLabel("The delivery").check();
  await buyer.getByLabel("What happened").fill("Nothing arrived by the agreed date.");
  await shot(buyer, "12-report-problem");
  await buyer.getByRole("button", { name: "Open a dispute and freeze the money" }).click();
  await expect(chip(buyer)).toHaveText("Problem reported, money frozen");
  await expect(buyer.getByRole("heading", { name: "The dispute" })).toBeVisible();
  await expect(buyer.locator(".statement")).toHaveText("Nothing arrived by the agreed date.");
  // No second dispute, and the progress steps stand still while the money is frozen.
  await expect(buyer.getByText("Report a problem")).toHaveCount(0);
  await expect(buyer.getByRole("heading", { name: "Progress" })).toHaveCount(0);

  // The seller proposes a refund; the buyer accepts it.
  await seller.reload();
  await expect(seller.getByText("It was not delivered")).toBeVisible();
  await expect(seller.getByRole("button", { name: "I have delivered it" })).toHaveCount(0);
  await seller.getByRole("button", { name: "Refund everything to the buyer" }).click();
  await expect(seller.getByRole("heading", { name: "You offered" })).toBeVisible();
  await shot(seller, "13-offer-made-seller");
  await buyer.reload();
  await expect(buyer.getByRole("heading", { name: "The seller offers" })).toBeVisible();
  // The seller's own offer is the way to agree to a refund: no second "refund" button beside it.
  await expect(buyer.getByRole("button", { name: "Refund everything to the buyer" })).toHaveCount(0);
  await expect(buyer.getByRole("button", { name: "Release the money to the seller" })).toHaveCount(1);
  await shot(buyer, "14-offer-to-answer-buyer");
  await buyer.getByRole("button", { name: "Accept this offer" }).click();
  await expect(chip(buyer)).toHaveText("Cancelled");
  await expect(buyer.getByRole("heading", { name: "The dispute, settled" })).toBeVisible();
  await expect(buyer.getByText("as both sides agreed")).toBeVisible();
  await expect(buyer.locator(".where")).toHaveText(/Being returned to the buyer|Returned to the buyer/);
  await shot(buyer, "15-settled-buyer");
});
