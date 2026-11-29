import { expect, test } from "@playwright/test";

const shots = process.env.PW_SHOTS === "1";

async function screenPaths(page) {
  await page.goto("/");
  return page.evaluate(() => Object.keys(window.P.screens));
}

for (const lang of ["en", "am"]) {
  for (const theme of ["light", "dark"]) {
    test(`every screen renders: ${lang}, ${theme}`, async ({ page }, testInfo) => {
      const errors = [];
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(m.text());
      });

      const paths = await screenPaths(page);
      expect(paths.length).toBeGreaterThanOrEqual(30);

      await page.evaluate(
        ([l, t]) => {
          localStorage.setItem("proto_lang", JSON.stringify(l));
          localStorage.setItem("proto_theme", JSON.stringify(t));
        },
        [lang, theme],
      );
      await page.reload();

      for (const path of ["/", ...paths]) {
        await page.goto(`/#${path}`);
        await expect(page.locator("#main"), `${path} has content`).not.toBeEmpty();
        await expect(page.locator("#main h1"), `${path} has exactly one main heading`).toHaveCount(1);
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        expect.soft(overflow, `${path} does not scroll sideways`).toBeLessThanOrEqual(1);
        if (shots) {
          const name = path === "/" ? "index" : path.slice(1).replaceAll("/", "_");
          await page.screenshot({ path: `.screens/${testInfo.project.name}-${lang}-${theme}/${name}.png`, fullPage: true });
        }
      }
      expect(errors).toEqual([]);
    });
  }
}

test("walk-through: create, pay, hand over, released", async ({ page }) => {
  await page.goto("/#/app/new");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Create deal" }).click();
  await expect(page).toHaveURL(/#\/app\/share$/);

  await page.getByRole("link", { name: "Open the deal" }).click();
  await expect(page.locator(".moneybox .chip")).toHaveText("Waiting for acceptance");
  await page.getByRole("button", { name: "Prototype: seller accepts" }).click();
  await expect(page.locator(".moneybox .chip")).toHaveText("Awaiting payment");

  await page
    .locator(".moneybox")
    .getByRole("link", { name: /^Pay ETB/ })
    .click();
  await page.getByRole("button", { name: /^Pay ETB/ }).click();
  await expect(page.locator(".moneybox .chip")).toHaveText("Money held");

  await page.getByRole("button", { name: "Seller", exact: true }).click();
  await page.getByRole("link", { name: "Enter handover code" }).click();
  await page.getByRole("button", { name: "Confirm handover" }).click();
  await expect(page.locator(".moneybox .chip")).toHaveText("Released");
});

test("dispute freezes the money", async ({ page }) => {
  await page.goto("/#/app/dispute-new");
  await page.getByRole("button", { name: "Submit and freeze the money" }).click();
  await expect(page).toHaveURL(/#\/app\/dispute$/);
  await page.goto("/#/app/deal");
  await expect(page.locator(".moneybox .chip")).toHaveText("Disputed, money frozen");
});
