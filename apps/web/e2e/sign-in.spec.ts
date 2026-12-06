import { type Browser, expect, type Page, test } from "@playwright/test";
import { chip, confirmAndAccept, name, personIn } from "./helpers.js";
import { API_URL } from "./stack.js";

/** Real sign-in (docs/adr/0005-sign-in.md): a phone number proven by an SMS code, a PIN, a trusted device, step-up. */

/** A new Ethiopian mobile number for each person. */
const newNumber = (): string => `09${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;

/** The code the simulated SMS provider would have sent, as a real phone would show it. */
async function smsCode(page: Page, number: string): Promise<string> {
  const response = await page.request.get(`${API_URL}/v1/test/sms/${encodeURIComponent(number)}`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as { code: string }).code;
}

/** Signs up a new number with a PIN, in a new browser. */
async function signUp(browser: Browser, number: string, pin = "583920"): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto("/sign-in");
  await page.getByLabel("Your phone number").fill(number);
  await page.getByRole("button", { name: "Send me a code" }).click();
  await expect(page.getByRole("heading", { name: "Enter the code" })).toBeVisible();
  await expect(page.getByText(`${number.slice(0, 2)}•• ••• ${number.slice(-3)}`)).toBeVisible();
  await page.getByLabel("The code from the SMS").fill(await smsCode(page, number));
  await page.getByRole("button", { name: "Check the code" }).click();
  await expect(page.getByRole("heading", { name: "Choose your PIN" })).toBeVisible();
  await page.getByLabel("Choose a six-digit PIN").fill(pin);
  await page.getByLabel("The same PIN again").fill(pin);
  await page.getByRole("button", { name: "Set my PIN and sign in" }).click();
  await expect(page.getByText(`Signed in as ${number.slice(0, 2)}•• ••• ${number.slice(-3)}`)).toBeVisible();
  return page;
}

test("a new number is proven by SMS, chooses a PIN, and next time the PIN alone signs in on this device", async ({ browser }) => {
  const number = newNumber();
  // An easy PIN is refused before anything is made.
  const page = await (await browser.newContext()).newPage();
  await page.goto("/sign-in");
  await page.getByLabel("Your phone number").fill(number);
  await page.getByRole("button", { name: "Send me a code" }).click();
  await page.getByLabel("The code from the SMS").fill("000000");
  await page.getByRole("button", { name: "Check the code" }).click();
  await expect(page.getByRole("alert")).toContainText(/That code is not right|ኮድ/);
  await page.getByLabel("The code from the SMS").fill(await smsCode(page, number));
  await page.getByRole("button", { name: "Check the code" }).click();
  await page.getByLabel("Choose a six-digit PIN").fill("123456");
  await page.getByLabel("The same PIN again").fill("123456");
  await page.getByRole("button", { name: "Set my PIN and sign in" }).click();
  await expect(page.getByRole("alert")).toContainText("not easy to guess");
  await page.getByLabel("Choose a six-digit PIN").fill("583920");
  await page.getByLabel("The same PIN again").fill("583920");
  await page.getByRole("button", { name: "Set my PIN and sign in" }).click();
  const label = `${number.slice(0, 2)}•• ••• ${number.slice(-3)}`;
  await expect(page.getByText(`Signed in as ${label}`)).toBeVisible();

  // Signing out ends the session; the device stays trusted, so the PIN alone signs in again.
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.goto("/sign-in");
  await expect(page.getByRole("heading", { name: `Welcome back (${label})` })).toBeVisible();
  await page.getByLabel("Your PIN").fill("111111");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("alert")).toHaveText("That PIN is not right. 4 tries left before it is locked for 15 minutes.");
  await page.getByLabel("Your PIN").fill("583920");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText(`Signed in as ${label}`)).toBeVisible();
});

test("releasing the money asks for the PIN of someone signed in for real", async ({ browser }) => {
  const buyer = await signUp(browser, newNumber());
  const sellerName = name("seller");
  const seller = await personIn(browser, sellerName);

  // The buyer starts the deal with a test-mode seller.
  await buyer.getByRole("link", { name: "Start a deal" }).click();
  await buyer.getByLabel("The other person").fill(sellerName);
  await buyer.getByLabel("Exactly what is sold").fill("Samsung Galaxy A54, 128 GB, black");
  await buyer.getByLabel("Condition").fill("Used, like new");
  await buyer.getByLabel("Price in birr").fill("20,000");
  await buyer.getByLabel("How it is delivered").selectOption({ label: "Sent by courier or post" });
  await buyer.getByRole("button", { name: "Send the terms" }).click();
  await expect(buyer).toHaveURL(/\/deals\/[0-9a-f-]{36}$/);
  const deal = new URL(buyer.url()).pathname;

  await seller.goto(deal);
  await confirmAndAccept(seller);
  // The click returns before the acceptance has landed: wait for it before the buyer looks again.
  await expect(chip(seller)).toHaveText("Agreed, waiting for payment");
  await buyer.reload();
  await buyer.getByRole("button", { name: /^Pay ETB/ }).click();
  await buyer.getByRole("button", { name: "Pay now (test)" }).click();
  await expect(chip(buyer)).toHaveText("Money held", { timeout: 20_000 });
  await seller.reload();
  await seller.getByRole("button", { name: "I have delivered it" }).click();
  await expect(chip(seller)).toHaveText("Buyer is checking");

  await buyer.reload();
  const release = buyer.getByRole("button", { name: "Everything is as agreed: release the money" });
  await buyer.getByLabel("Your PIN, to confirm").fill("000001");
  await release.click();
  await expect(buyer.getByRole("alert")).toContainText("That PIN is not right");
  await expect(chip(buyer)).toHaveText("Buyer is checking");
  await buyer.getByLabel("Your PIN, to confirm").fill("583920");
  await release.click();
  await expect(chip(buyer)).toHaveText(/Money released|Completed/);
  // The test-mode seller is never asked for a PIN.
  await expect(seller.getByLabel("Your PIN, to confirm")).toHaveCount(0);
});

test("a passkey is added after the PIN, and then signs in alone, with no code and no PIN", async ({ browser }) => {
  const number = newNumber();
  const label = `${number.slice(0, 2)}•• ••• ${number.slice(-3)}`;
  const page = await signUp(browser, number);
  // The browser's own virtual authenticator stands in for the phone's fingerprint or face.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });

  await page.getByRole("link", { name: "Your account" }).click();
  await expect(page.getByText("You have no passkey yet.")).toBeVisible();
  await page.getByLabel("Your PIN, to confirm").fill("111111");
  await page.getByRole("button", { name: "Add a passkey" }).click();
  await expect(page.getByRole("alert")).toContainText("That PIN is not right");
  await page.getByLabel("Your PIN, to confirm").fill("583920");
  await page.getByRole("button", { name: "Add a passkey" }).click();
  await expect(page.getByRole("status")).toHaveText("Passkey added. Next time, sign in with it.");
  await expect(page.locator("[data-passkey]")).toHaveCount(1);

  await page.getByRole("button", { name: "Sign out" }).click();
  await page.goto("/sign-in");
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expect(page.getByText(`Signed in as ${label}`)).toBeVisible();
});

test("the account page offers to link Telegram, and says plainly when this service has no bot yet", async ({ browser }) => {
  const page = await signUp(browser, newNumber());
  await page.getByRole("link", { name: "Your account" }).click();
  const card = page.getByRole("region", { name: "Telegram" });
  await expect(card.getByText("Your Telegram is not linked.")).toBeVisible();
  await card.getByRole("button", { name: "Link Telegram" }).click();
  await expect(page.getByRole("alert")).toHaveText("Telegram is not set up on this service yet.");
});
