import { expect, test } from "@playwright/test";
import { name, personIn } from "./helpers.js";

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
