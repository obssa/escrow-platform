import { expect, test } from "@playwright/test";
import { chip, name, paidDeal, personIn } from "./helpers.js";

/** A date on an Amharic page: the Ethiopian day, month in Amharic and year, then the international date in figures. */
const ETHIOPIAN_FIRST = /^\d{1,2} [ሀ-፿]+ \d{4} \(\d{2}\/\d{2}\/\d{4}, \d{2}:\d{2} በግሪጎሪያን አቆጣጠር\)$/;

/** Amharic and English (docs/05, section 6): the person chooses, the choice stays, and the browser's own language comes first. */

test("the language switch works without JavaScript, and the choice stays", async ({ browser }) => {
  const page = await (await browser.newContext({ javaScriptEnabled: false, locale: "en-GB" })).newPage();
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Pay safely. The money waits in the middle.");

  await page.getByRole("button", { name: "አማርኛ" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "am");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("በጥንቃቄ ይክፈሉ። ገንዘቡ መሃል ላይ ይጠብቃል።");
  await expect(page).toHaveTitle("Escrow፦ በጥንቃቄ ይክፈሉ");
  // It stays on the next page, and back to English is one tap.
  await page.goto("/sign-in");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("ይግቡ");
  await page.getByRole("button", { name: "English" }).click();
  await expect(page).toHaveURL(/\/sign-in$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sign in");
});

test("a browser that asks for Amharic gets it first", async ({ browser }) => {
  const page = await (await browser.newContext({ locale: "am-ET" })).newPage();
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("lang", "am");
  await expect(page.getByRole("link", { name: "ለመጀመር ይግቡ" })).toBeVisible();
});

test("a deal is started in Amharic, with suggested points and refusals in Amharic", async ({ browser }) => {
  const page = await personIn(browser, name("seller"));
  await page.getByRole("button", { name: "አማርኛ" }).click();
  await page.getByRole("link", { name: "ስምምነት ይጀምሩ" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("ስምምነት ይጀምሩ");
  await expect(page.getByLabel("እነዚህ ሁሉ እውነት ሲሆኑ ገዢው ዕቃውን ይቀበላል")).toHaveValue(/ስክሪኑ ስንጥቅ የለውም/);
  if (process.env["SHOTS"] === "1") await page.screenshot({ path: `test-results/shots/${test.info().project.name}/am-new-deal.png`, fullPage: true });
  await page.getByLabel("እየሸጥኩ ነው").check();
  await page.getByLabel("ሌላኛው ሰው").fill(name("buyer"));
  await page.getByLabel("በትክክል የሚሸጠው").fill("Samsung Galaxy A54");
  await page.getByLabel("ሁኔታ").fill("እንደ አዲስ");
  await page.getByLabel("ዋጋ በብር").fill("ብዙ");
  await page.getByRole("button", { name: "ውሉን ላክ" }).click();
  await expect(page.getByRole("alert")).toContainText("ዋጋውን በብር ይጻፉ");
});

test("a whole deal runs in Amharic: statuses, dates with the Ethiopian month first, and every action", async ({ browser }) => {
  const { buyer, seller } = await paidDeal(browser, "Sent by courier or post");
  for (const page of [buyer, seller]) await page.getByRole("button", { name: "አማርኛ" }).click();
  await expect(chip(seller)).toHaveText("ገንዘቡ ተይዟል");
  await expect(seller.getByRole("heading", { name: "ውሎቹ፣ ቅጂ 1" })).toBeVisible();
  // The delivery date: the Ethiopian date first, the international one beside it.
  const deliveredBy = seller.locator(".kv div").filter({ hasText: "የሚደርስበት ቀን" }).locator("dd");
  await expect(deliveredBy).toHaveText(ETHIOPIAN_FIRST);
  // A signed-in deal page is never kept by a shared cache either.
  const response = await seller.reload();
  expect(response?.headers()["cache-control"]).toBe("private, no-store");
  if (process.env["SHOTS"] === "1") await seller.screenshot({ path: `test-results/shots/${test.info().project.name}/am-deal.png`, fullPage: true });
  await seller.getByRole("button", { name: "አድርሼዋለሁ" }).click();
  await expect(chip(seller)).toHaveText("ገዢው እየፈተሸ ነው");
  await buyer.reload();
  await expect(buyer.getByText("ችግር ያሳውቁ")).toBeVisible();
  await buyer.getByRole("button", { name: "ሁሉም እንደተስማማነው ነው፦ ገንዘቡን ልቀቅ" }).click();
  await expect(chip(buyer)).toHaveText(/ገንዘቡ ተለቋል|ተጠናቋል/);
});

test("pages say they depend on the language and are never kept in a shared cache", async ({ request }) => {
  const page = await request.get("/", { headers: { "accept-language": "am" } });
  expect(page.headers()["vary"]).toMatch(/Accept-Language/);
  expect(page.headers()["vary"]).toMatch(/Cookie/);
  expect(page.headers()["cache-control"]).toBe("private, no-store");
  // An address that does not exist answers with the same headers.
  const missing = await request.get("/no-such-page");
  expect([missing.status(), missing.headers()["cache-control"]]).toEqual([404, "private, no-store"]);
});
