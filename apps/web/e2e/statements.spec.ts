import { readFile } from "node:fs/promises";
import { expect, type Page, test } from "@playwright/test";
import { name, POINTS, personIn } from "./helpers.js";
import { API_URL } from "./stack.js";

/**
 * Statements (R3 step 7): an owner sees a period's totals from the ledger, downloads its deals and money movements as
 * CSV, and sees every download recorded; a viewer and an outsider see nothing. Against the real API, worker and database.
 */

const TERMS = {
  category: "phone_electronics",
  item: { title: "Itel A70, 64 GB", condition: "New, sealed", included: "Charger" },
  price: { amount: "650000", currency: "ETB" },
  feePayer: "seller",
  delivery: { method: "shipped", hours: 72 },
  inspectionHours: 24,
  acceptancePoints: ["It is the model described"],
  returnRule: "return_for_refund",
};

async function download(page: Page, kind: "deals" | "movements"): Promise<{ readonly file: string; readonly text: string }> {
  const [file] = await Promise.all([page.waitForEvent("download"), page.locator(`[data-download=${kind}]`).click()]);
  return { file: file.suggestedFilename(), text: await readFile(await file.path(), "utf8") };
}

test("an owner sees a period's statement, downloads its files, and every download is recorded", async ({ browser, request }) => {
  const owner = name("statements");
  const page = await personIn(browser, owner);
  await page.goto("/business");
  await page.getByLabel("Its name").fill(`Books ${owner}`);
  await page.getByRole("button", { name: "Make it" }).click();
  await expect(page).toHaveURL(/\/business\/[0-9a-f-]{36}$/);
  const orgId = new URL(page.url()).pathname.split("/")[2] as string;

  // A link, a buyer's deal through it, and the buyer's payment, through the API.
  const json = { "content-type": "application/json" };
  const as = (who: string, key?: string) => ({ ...json, "x-test-user": who, ...(key === undefined ? {} : { "idempotency-key": key }) });
  const link = await request.post(`${API_URL}/v1/orgs/${orgId}/links`, { headers: as(owner, `link-${owner}`), data: { terms: TERMS } });
  expect(link.status(), await link.text()).toBe(201);
  const code = (await link.json()).code as string;
  const shown = await (await request.get(`${API_URL}/v1/links/${code}`)).json();
  const buyer = name("buyer");
  const bought = await request.post(`${API_URL}/v1/links/${code}/deals`, {
    headers: as(buyer, `buy-${buyer}`),
    data: { version: shown.version, confirmed: [...POINTS], buyerPays: shown.quote.buyerPays },
  });
  expect(bought.status(), await bought.text()).toBe(201);
  const dealId = (await bought.json()).id as string;
  const payment = await request.post(`${API_URL}/v1/deals/${dealId}/payments`, { headers: as(buyer) });
  expect(payment.status(), await payment.text()).toBe(200);
  const paid = await request.post(`${API_URL}/v1/test/payments/${(await payment.json()).paymentId}/pay`, { headers: as(buyer) });
  expect(paid.ok(), await paid.text()).toBe(true);

  // This month's statement: the deal, and the money held for it once the payment is confirmed.
  await page.getByRole("link", { name: "Statements", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/business/${orgId}/statements$`));
  await expect(page.locator("[data-count=deals]")).toHaveText("1 deal made");
  await expect(async () => {
    await page.reload();
    await expect(page.locator("[data-total=deal_held] [data-credit]")).toHaveText("ETB 6,500.00", { timeout: 1_000 });
  }).toPass({ timeout: 30_000 });
  await expect(page.locator("[data-total=deal_held] [data-debit]")).toHaveText("ETB 0.00");
  await expect(page.getByText("No downloads yet.")).toBeVisible();

  // The two files, in CSV, amounts in birr; the item's title as written.
  const deals = await download(page, "deals");
  expect(deals.file).toMatch(/^statement-deals-\d{4}-\d{2}-\d{2}-to-\d{4}-\d{2}-\d{2}\.csv$/);
  const lines = deals.text.split("\r\n");
  expect(lines[0]).toBe("﻿Date (Addis Ababa),Deal,State,Item,Price (ETB),Buyer pays (ETB),Your fee and VAT (ETB),You receive (ETB),Payment link");
  expect(lines[1]).toContain(`,${dealId},Money held,"Itel A70, 64 GB",6500.00,6500.00,`);
  const movements = await download(page, "movements");
  expect(movements.text).toContain(`,${dealId},Paid and held,Held for your deals,,6500.00`);

  // Each download is recorded: what, which period, how many rows, who. The list shows it without reloading the page.
  await expect(page.locator("[data-exports] li")).toHaveCount(2);
  await expect(page.locator("[data-exports] li").first()).toHaveAttribute("data-export", "movements");
  await expect(page.locator("[data-exports] li").first().locator("[data-export-by]")).toHaveText(owner);
  await expect(page.locator("[data-exports] li").last()).toContainText("1 row");
  // The same file again from the same page is a download of its own, and recorded as one.
  await download(page, "deals");
  await expect(page.locator("[data-exports] li")).toHaveCount(3);
  await expect(page.locator("[data-exports] li").first()).toHaveAttribute("data-export", "deals");

  // A period that is not one is said so, and this month is shown.
  await page.goto(`/business/${orgId}/statements?from=2026-02-30&to=2026-03-01`);
  await expect(page.getByRole("alert")).toContainText("Choose a period");
  await expect(page.locator("[data-count=deals]")).toHaveText("1 deal made");

  // A viewer has no statements tab, and the page is not there for them; nor for anyone outside.
  const invited = await request.post(`${API_URL}/v1/orgs/${orgId}/invites`, { headers: as(owner, `invite-${owner}`), data: { role: "viewer" } });
  expect(invited.status(), await invited.text()).toBe(201);
  const viewer = name("viewer");
  const joined = await request.post(`${API_URL}/v1/orgs/join`, { headers: as(viewer, `join-${viewer}`), data: { invite: (await invited.json()).invite } });
  expect(joined.status(), await joined.text()).toBe(200);
  const theirs = await personIn(browser, viewer);
  await theirs.goto(`/business/${orgId}`);
  await expect(theirs.getByText("Your role: Viewer")).toBeVisible();
  await expect(theirs.getByRole("link", { name: "Statements", exact: true })).toHaveCount(0);
  expect((await theirs.goto(`/business/${orgId}/statements`))?.status()).toBe(404);
  const outsider = await personIn(browser, name("outsider"));
  expect((await outsider.goto(`/business/${orgId}/statements`))?.status()).toBe(404);
  const sent = await outsider.request.post(`/business/${orgId}/statements/export`, {
    headers: { origin: new URL(page.url()).origin },
    form: { kind: "deals", from: "2026-01-01", to: "2026-01-31", idempotencyKey: "x" },
  });
  expect(sent.status()).toBe(404);
});
