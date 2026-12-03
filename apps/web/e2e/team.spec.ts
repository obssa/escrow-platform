import { expect, test } from "@playwright/test";
import { name, personIn } from "./helpers.js";

/**
 * The team screens (R3 step 6): an owner invites someone by a link, the person joins as themselves, the owner changes
 * their role, an invitation is withdrawn, and the member leaves; the last owner cannot. Against the real API and database.
 */

test("an owner invites a member, changes their role, and the member leaves", async ({ browser }) => {
  const owner = name("team");
  const page = await personIn(browser, owner);
  await page.goto("/business");
  await page.getByLabel("Its name").fill(`Team ${owner}`);
  await page.getByRole("button", { name: "Make it" }).click();
  await expect(page).toHaveURL(/\/business\/[0-9a-f-]{36}$/);
  const orgId = new URL(page.url()).pathname.split("/")[2] as string;

  await page.getByRole("link", { name: "Team", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/business/${orgId}/team$`));
  await expect(page.getByRole("heading", { name: "1 member" })).toBeVisible();
  await expect(page.locator(`[data-member="${owner}"]`)).toContainText("you");
  await expect(page.getByText("No open invitations.")).toBeVisible();

  // An invitation, shown once, as a link.
  await page.getByLabel("Their role").selectOption("admin");
  await page.getByRole("button", { name: "Make the invitation" }).click();
  await expect(page.locator("[data-invite-made] h3")).toHaveText("Invitation made: Admin");
  const address = ((await page.locator("[data-invite-address]").textContent()) ?? "").trim();
  expect(address).toMatch(/\/business\/join#[A-Za-z0-9_-]{20,100}$/);
  await expect(page.locator("[data-invites] li")).toHaveCount(1);

  // Another, withdrawn: its link no longer works.
  await page.getByLabel("Their role").selectOption("viewer");
  await page.getByRole("button", { name: "Make the invitation" }).click();
  // Read only once the new one is shown: until then the page still shows the first.
  await expect(page.locator("[data-invite-made] h3")).toHaveText("Invitation made: Viewer");
  const withdrawn = ((await page.locator("[data-invite-address]").textContent()) ?? "").trim();
  expect(withdrawn).not.toBe(address);
  await expect(page.locator("[data-invites] li")).toHaveCount(2);
  await page.locator("[data-invites] li").filter({ hasText: "Viewer" }).getByRole("button", { name: "Withdraw" }).click();
  await expect(page.locator("[data-done]")).toHaveText("Invitation withdrawn: its link no longer works.");
  await expect(page.locator("[data-invites] li")).toHaveCount(1);

  // The person opens the link and joins as themselves; the withdrawn one is refused.
  const member = name("member");
  const theirs = await personIn(browser, member);
  await theirs.goto(new URL(withdrawn).pathname + new URL(withdrawn).hash);
  // The page takes the invitation from the link, then off the address bar.
  await expect(theirs).toHaveURL(/\/business\/join$/);
  await expect(theirs.getByLabel("Invitation")).toHaveValue(new URL(withdrawn).hash.slice(1));
  await theirs.getByRole("button", { name: "Join" }).click();
  await expect(theirs.getByRole("alert")).toContainText("This invitation does not work");
  // A second link opened on the same page changes only its `#` part: the page takes the new one.
  await theirs.goto(new URL(address).pathname + new URL(address).hash);
  await expect(theirs).toHaveURL(/\/business\/join$/);
  await expect(theirs.getByLabel("Invitation")).toHaveValue(new URL(address).hash.slice(1));
  await theirs.getByRole("button", { name: "Join" }).click();
  await expect(theirs).toHaveURL(new RegExp(`/business/${orgId}$`));
  await expect(theirs.getByText("Your role: Admin")).toBeVisible();

  // The owner sees them, and makes them a viewer.
  await page.goto(`/business/${orgId}/team`);
  await expect(page.getByRole("heading", { name: "2 members" })).toBeVisible();
  const row = page.locator(`[data-member="${member}"]`);
  await expect(row.locator("[data-member-role]")).toHaveText("Admin");
  await row.getByText("Change or remove").click();
  await row.getByLabel("Role").selectOption("viewer");
  await row.getByRole("button", { name: "Change the role" }).click();
  await expect(page.locator("[data-done]")).toHaveText("Role changed.");
  await expect(page.locator(`[data-member="${member}"] [data-member-role]`)).toHaveText("Viewer");

  // A viewer manages nobody and invites nobody, and makes no links; they may leave.
  await theirs.goto(`/business/${orgId}/team`);
  await expect(theirs.getByText("Change or remove")).toHaveCount(0);
  await expect(theirs.getByRole("button", { name: "Make the invitation" })).toHaveCount(0);
  expect((await theirs.goto(`/business/${orgId}/links/new`))?.status()).toBe(404);
  await theirs.goto(`/business/${orgId}/team`);
  await theirs.locator(`[data-member="${member}"]`).getByText("Leave").first().click();
  await theirs.getByRole("button", { name: "Leave this organisation" }).click();
  await expect(theirs).toHaveURL(/\/business\?left=1$/);
  await expect(theirs.locator("[data-left]")).toBeVisible();
  expect((await theirs.goto(`/business/${orgId}`))?.status()).toBe(404);

  // The last owner cannot leave.
  await page.reload();
  await expect(page.getByRole("heading", { name: "1 member" })).toBeVisible();
  await page.locator(`[data-member="${owner}"]`).getByText("Leave").first().click();
  await page.getByRole("button", { name: "Leave this organisation" }).click();
  await expect(page.getByRole("alert")).toContainText("A business always keeps at least one owner.");

  // Someone not in it sees nothing.
  const outsider = await personIn(browser, name("outsider"));
  expect((await outsider.goto(`/business/${orgId}/team`))?.status()).toBe(404);
});

test("someone not signed in opens an invitation, signs in, and the invitation is still there", async ({ browser }) => {
  const owner = name("inviter");
  const page = await personIn(browser, owner);
  await page.goto("/business");
  await page.getByLabel("Its name").fill(`Welcome ${owner}`);
  await page.getByRole("button", { name: "Make it" }).click();
  await expect(page).toHaveURL(/\/business\/[0-9a-f-]{36}$/);
  const orgId = new URL(page.url()).pathname.split("/")[2] as string;
  await page.getByRole("link", { name: "Team", exact: true }).click();
  await page.getByLabel("Their role").selectOption("viewer");
  await page.getByRole("button", { name: "Make the invitation" }).click();
  await expect(page.locator("[data-invite-made] h3")).toHaveText("Invitation made: Viewer");
  const address = new URL(((await page.locator("[data-invite-address]").textContent()) ?? "").trim());

  // Not signed in: the page asks them to, and takes the invitation off the address bar.
  const newcomer = name("newcomer");
  const theirs = await (await browser.newContext()).newPage();
  await theirs.goto(address.pathname + address.hash);
  await expect(theirs.locator("[data-sign-in-first]")).toBeVisible();
  await expect(theirs).toHaveURL(/\/business\/join$/);
  await theirs.getByRole("link", { name: "Sign in to join" }).click();
  await expect(theirs).toHaveURL(/\/sign-in\?back=/);
  expect(new URL(theirs.url()).hash).toBe("");
  await theirs.getByLabel("Your name").fill(newcomer);
  await theirs.getByRole("button", { name: "Sign in", exact: true }).click();

  // Back on the join page, signed in, with the invitation in the form.
  await expect(theirs).toHaveURL(/\/business\/join$/);
  await expect(theirs.getByLabel("Invitation")).toHaveValue(address.hash.slice(1));
  await theirs.getByRole("button", { name: "Join" }).click();
  await expect(theirs).toHaveURL(new RegExp(`/business/${orgId}$`));
  await expect(theirs.getByText("Your role: Viewer")).toBeVisible();
});
