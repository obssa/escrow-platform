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
      expect(paths.length).toBeGreaterThanOrEqual(50);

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

test("agreement: the seller must confirm every point before accepting", async ({ page }) => {
  await page.goto("/#/app/new");
  for (let i = 0; i < 3; i++) await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.locator(".plainwords")).toContainText("Hana pays the money into escrow first");
  await page.getByRole("button", { name: "Send for acceptance" }).click();
  await expect(page).toHaveURL(/#\/app\/share$/);

  await page.getByRole("link", { name: "Prototype: open the seller's review" }).click();
  const accept = page.locator('[data-act="accept-terms"]');
  await expect(accept).toBeDisabled();

  const confirm = page.getByRole("button", { name: "I understand" });
  await expect(confirm).toHaveCount(6);
  for (let i = 0; i < 5; i++) await confirm.first().click();
  await expect(accept, "still locked with one point unconfirmed").toBeDisabled();
  await confirm.first().click();
  await expect(accept).toBeEnabled();
  await accept.click();

  await expect(page).toHaveURL(/#\/app\/agreement$/);
  await expect(page.locator(".cert")).toContainText("Accepted by both");
  await expect(page.locator(".cert")).toContainText("6 / 6");
});

test("agreement: a change makes version 2 and both sides must accept it", async ({ page }) => {
  await page.goto("/#/app/change");
  await page.getByRole("button", { name: "Send change request" }).click();
  await expect(page.locator("td.old")).toHaveText("48 hours");
  await expect(page.locator("td.new")).toHaveText("72 hours");
  await expect(page.locator("#main")).toContainText("Version 1 is no longer valid");
  await page.getByRole("button", { name: "Prototype: buyer accepts version 2" }).click();
  await expect(page).toHaveURL(/#\/app\/agreement$/);
  await expect(page.locator(".cert")).toContainText("version 2");
  await expect(page.locator(".cert")).toContainText("72 hours");
});

test("money journey: pay, hand over, released", async ({ page }) => {
  await page.goto("/#/app/deal");
  await page.getByRole("button", { name: "AGREED", exact: true }).click();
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

test("checklist: a failed point opens a dispute tied to that point", async ({ page }) => {
  await page.goto("/#/app/checklist");
  await page.locator('[data-arg="0:pass"]').click();
  await page.locator('[data-arg="1:fail"]').click();
  await expect(page.locator("#main")).toContainText("Do not give your handover code");
  await page.getByRole("button", { name: "Report a problem with this point" }).click();
  await expect(page).toHaveURL(/#\/app\/dispute-new$/);
  await expect(page.locator("select").first()).toHaveValue(/^2\. /);

  await page.getByRole("button", { name: "Submit and freeze the money" }).click();
  await expect(page).toHaveURL(/#\/app\/dispute$/);
  await expect(page.locator("#main")).toContainText("About agreed point 2");
  await page.goto("/#/app/deal");
  await expect(page.locator(".moneybox .chip")).toHaveText("Disputed, money frozen");
});

test("admin roles: what a role may open and do", async ({ page }) => {
  await page.goto("/#/admin/case");
  await expect(page.getByRole("button", { name: "Record decision" })).toBeVisible();
  await expect(page.locator("#main")).toContainText("Who accepted what, and when");

  await page.locator("#roleSelect").selectOption("support");
  await expect(page.getByRole("button", { name: "Record decision" })).toHaveCount(0);
  await expect(page.locator("#main")).toContainText("can view this page but cannot act on it");

  await page.goto("/#/admin/staff");
  await expect(page.locator("#main h1")).toHaveText("No access");

  await page.locator("#roleSelect").selectOption("finance");
  await page.goto("/#/admin/payouts");
  await page.getByRole("button", { name: "Pause all payouts" }).click();
  await page.locator("#sheet").getByRole("button", { name: "Pause payouts" }).click();
  await expect(page.locator("#main")).toContainText("Paused");

  await page.locator("#roleSelect").selectOption("admin");
});
