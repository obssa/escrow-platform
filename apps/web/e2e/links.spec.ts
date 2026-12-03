import { expect, test } from "@playwright/test";
import { name, personIn } from "./helpers.js";

/**
 * The payment-link screens (R3 step 6): an owner makes a link from the form, shares its address and QR code, changes
 * its terms to a new version, and switches it off; someone not in the organisation sees none of it. Against the real
 * API, worker and database.
 */

test("an owner makes a payment link, changes it, and switches it off", async ({ browser }) => {
  const owner = name("links");
  const orgName = `Links ${owner}`;
  const page = await personIn(browser, owner);
  await page.goto("/business");
  await page.getByLabel("Its name").fill(orgName);
  await page.getByRole("button", { name: "Make it" }).click();
  await expect(page).toHaveURL(/\/business\/[0-9a-f-]{36}$/);
  const orgId = new URL(page.url()).pathname.split("/")[2] as string;

  await page.getByRole("link", { name: "Payment links", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/business/${orgId}/links$`));
  await expect(page.getByText("No payment links yet.")).toBeVisible();

  // The form: a mistake is said in words, and nothing is made.
  await page.getByRole("link", { name: "Make a payment link" }).click();
  await page.getByLabel("Exactly what is sold").fill("Tecno Spark 20, 256 GB");
  await page.getByLabel("Condition").fill("New, sealed");
  await page.getByLabel("Price in birr").fill("9,500");
  await page.getByLabel("Most deals at once").fill("0");
  await page.getByRole("button", { name: "Make the link" }).click();
  await expect(page.getByRole("alert")).toContainText("Write the most deals at once as a whole number");
  await page.getByLabel("Most deals at once").fill("20");
  await page.getByRole("button", { name: "Make the link" }).click();

  // Its page: taking deals, its address and QR code, what a buyer pays.
  await expect(page).toHaveURL(new RegExp(`/business/${orgId}/links/[0-9a-f-]{36}$`));
  const linkPage = new URL(page.url()).pathname;
  await expect(page.getByRole("heading", { level: 2, name: "Tecno Spark 20, 256 GB" })).toBeVisible();
  await expect(page.locator("[data-link-state]")).toHaveText("Taking deals");
  await expect(page.locator("[data-stat=places]")).toContainText("0 of 20 places taken");
  await expect(page.locator("[data-stat=buyerPays]")).toHaveText(/ETB 9,500\.00$/);
  const address = (await page.locator("[data-link-address]").textContent())?.trim() ?? "";
  expect(address).toMatch(/\/l\/[2-9a-hjkmnp-z]{10}$/);
  await expect(page.locator("[data-qr]")).toBeVisible();
  await expect(page.getByRole("heading", { name: "The terms, version 1" })).toBeVisible();

  // A change the form cannot read is said so, and the fold stays open with what was written.
  await page.getByText("Change the terms").click();
  await page.getByLabel("Price in birr").fill("nine thousand");
  await page.getByRole("button", { name: "Save the new version" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByLabel("Price in birr")).toHaveValue("nine thousand");

  // A new version, for deals made from now on; the same terms again change nothing.
  await page.getByLabel("Price in birr").fill("9,000");
  await page.getByRole("button", { name: "Save the new version" }).click();
  await expect(page.locator("[data-done]")).toHaveText("Saved. New deals from this link use the new version.");
  await expect(page.getByRole("heading", { name: "The terms, version 2" })).toBeVisible();
  await expect(page.locator("[data-stat=buyerPays]")).toHaveText(/ETB 9,000\.00$/);
  await page.getByText("Change the terms").click();
  await page.getByRole("button", { name: "Save the new version" }).click();
  await expect(page.locator("[data-done]")).toHaveText("Nothing changed: these are already the link's terms.");
  await expect(page.getByRole("heading", { name: "The terms, version 2" })).toBeVisible();

  // The buyer's page shows the new price.
  const code = address.split("/l/")[1] as string;
  await page.getByRole("link", { name: "Open it as a buyer sees it" }).click();
  await expect(page).toHaveURL(new RegExp(`/l/${code}$`));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Tecno Spark 20, 256 GB");
  await page.goBack();

  // Switched off, for good: it asks first, then takes no new deals.
  await page.getByText("Switch the link off").click();
  await page.getByLabel("Yes, switch this link off for good.").check();
  await page.getByRole("button", { name: "Switch it off" }).click();
  await expect(page.locator("[data-done]")).toHaveText("Switched off. It takes no new deals.");
  await expect(page.locator("[data-link-state]")).toHaveText("Switched off");
  await expect(page.getByText("Change the terms")).toHaveCount(0);
  await page.getByRole("link", { name: "Back to payment links" }).click();
  await expect(page.locator(`[data-link="${code}"] [data-link-state]`)).toHaveText("Switched off");
  await page.goto(`/l/${code}`);
  await expect(page.locator("[data-unavailable=disabled]")).toBeVisible();

  // Someone not in it learns nothing.
  const outsider = await personIn(browser, name("outsider"));
  for (const path of [`/business/${orgId}/links`, `/business/${orgId}/links/new`, linkPage]) {
    expect((await outsider.goto(path))?.status(), path).toBe(404);
  }
});
