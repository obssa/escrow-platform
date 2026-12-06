import { randomUUID } from "node:crypto";
import { type Browser, expect, type Page, test } from "@playwright/test";
import pg from "pg";
import { chip, confirmAndAccept, name, paidDeal, personIn, proposeAsSeller } from "./helpers.js";
import { API_URL, BACKOFFICE_URL, OFFICE_SECRET, WEB_URL } from "./stack.js";

/** The back office in a real browser: staff sign in by role, work through the queue, and use the case tools (R2 step 8). */

async function staffIn(browser: Browser, staffId: string, role: string): Promise<Page> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`${BACKOFFICE_URL}/`);
  await expect(page).toHaveURL(/\/sign-in/);
  await page.getByLabel("Your name").fill(staffId);
  await page.getByLabel("Your role").selectOption({ value: role });
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Work queue" })).toBeVisible();
  return page;
}

/**
 * Wide tables scroll inside their card; the page itself is never wider than the screen, even on a phone. Measured
 * against the screen's own width: a phone widens its layout to fit an overflowing page, so innerWidth would grow too.
 */
async function fitsScreen(page: Page): Promise<void> {
  const screen = page.viewportSize()?.width ?? 0;
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(screen);
}

/** A full-page screenshot when SHOTS=1, for checking the screens by eye. */
async function shot(page: Page, file: string): Promise<void> {
  if (process.env["SHOTS"] === "1") await page.screenshot({ path: `test-results/shots/${test.info().project.name}/${file}.png`, fullPage: true });
}

/** The work item of this topic about this deal, once the worker has put it in the queue. */
async function waitForItem(page: Page, topic: string, dealId: string) {
  const item = page.locator(`[data-topic='${topic}']`).filter({ hasText: dealId });
  await expect(async () => {
    await page.reload();
    await expect(item).toHaveCount(1, { timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  return item;
}

test("staff sign in by name and role; a bad name is refused", async ({ browser }) => {
  const page = await (await browser.newContext()).newPage();
  await page.goto(`${BACKOFFICE_URL}/sign-in`);
  await page.getByLabel("Your name").fill("not a name!");
  await page.getByLabel("Your role").selectOption({ value: "finance" });
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Enter a name");
  const finance = await staffIn(browser, name("finance"), "finance");
  await expect(finance.getByText("Finance ·")).toBeVisible();
});

test("money that could not be used reaches finance's queue, and is marked handled with a note", async ({ browser, request }) => {
  // A deal is agreed, and the buyer pays the wrong amount: the money is owed back, and finance is told.
  const buyerName = name("buyer");
  const seller = await personIn(browser, name("seller"));
  const deal = await proposeAsSeller(seller, buyerName, "20,000", "Sent by courier or post");
  const buyer = await personIn(browser, buyerName);
  await buyer.goto(deal);
  await confirmAndAccept(buyer);
  // Wait until the acceptance has landed before paying through the API.
  await expect(chip(buyer)).toHaveText("Agreed, waiting for payment");
  const dealId = deal.split("/").pop() ?? "";
  const payment = await (await request.post(`${API_URL}/v1/deals/${dealId}/payments`, { headers: { "x-test-user": buyerName } })).json();
  const paid = await request.post(`${API_URL}/v1/test/payments/${payment.paymentId}/pay-amount`, {
    headers: { "x-test-user": buyerName, "content-type": "application/json" },
    data: { amount: { amount: "100", currency: "ETB" } },
  });
  expect(paid.status()).toBe(200);

  const finance = await staffIn(browser, name("finance"), "finance");
  const item = await waitForItem(finance, "payment.unmatched", dealId);
  await expect(item.getByRole("heading", { name: "Money that could not be used" })).toBeVisible();

  // Support does not handle money: the item is not in its queue. Read from the API, with the whole queue in view, so
  // an item beyond the first page cannot make this pass.
  // Straight to the API, staff routes answer only the back office's secret.
  const outside = await request.get(`${API_URL}/v1/staff/work`, { headers: { "x-test-staff": `${name("support")}:support` } });
  expect([outside.status(), (await outside.json()).code]).toEqual([403, "BACK_OFFICE_ONLY"]);
  const supportQueue = await (
    await request.get(`${API_URL}/v1/staff/work`, { headers: { "x-test-staff": `${name("support")}:support`, "x-escrow-office": OFFICE_SECRET } })
  ).json();
  expect(supportQueue.open).toBe(supportQueue.items.length);
  expect(supportQueue.items.filter((item: { topic: string }) => item.topic === "payment.unmatched")).toEqual([]);

  await item.getByLabel("What you did").fill("Checked: the return is on its way.");
  await item.getByRole("button", { name: "Mark handled" }).click();
  await expect(finance.getByRole("status")).toHaveText("Marked handled.");
  await expect(finance.locator("[data-topic='payment.unmatched']").filter({ hasText: dealId })).toHaveCount(0);
});

test("a form sent from another site is refused, and signing out takes a form", async ({ browser, request }) => {
  // Cross-site request forgery: the browser names the page a form came from, and only the app's own pages are accepted.
  for (const [url, field] of [
    [`${BACKOFFICE_URL}/sign-in`, "staffId"],
    [`${WEB_URL}/sign-in`, "name"],
  ] as const) {
    const form = { [field]: "someone", role: "finance" };
    // From another site: React Router refuses it before any action runs (400); our own check would too.
    const forged = await request.post(url, { headers: { origin: "http://evil.example" }, form, maxRedirects: 0 });
    expect([400, 403]).toContain(forged.status());
    // With no Origin at all, which the framework lets through: refused by ours.
    const unnamed = await request.post(url, { form, maxRedirects: 0 });
    expect(unnamed.status()).toBe(403);
    for (const refused of [forged, unnamed]) expect(refused.headers()["set-cookie"]).toBeUndefined();
  }
  const staff = await staffIn(browser, name("finance"), "finance");
  // A link to the sign-out address does not sign anyone out.
  await staff.goto(`${BACKOFFICE_URL}/sign-out`);
  await expect(staff.getByRole("heading", { name: "Work queue" })).toBeVisible();
  await staff.getByRole("button", { name: "Sign out" }).click();
  await expect(staff).toHaveURL(/\/sign-in/);
});

test("a large payout waits for finance, who approves it from the deal page; other roles see what docs/04 allows", async ({ browser }) => {
  // Over the approval threshold (100,000.00), the seller's payout waits for a person.
  const buyerName = name("buyer");
  const seller = await personIn(browser, name("seller"));
  const deal = await proposeAsSeller(seller, buyerName, "150,000", "Sent by courier or post");
  const dealId = deal.split("/").pop() ?? "";
  const buyer = await personIn(browser, buyerName);
  await buyer.goto(deal);
  await confirmAndAccept(buyer);
  await buyer.getByRole("button", { name: /^Pay ETB/ }).click();
  await buyer.getByRole("button", { name: "Pay now (test)" }).click();
  await expect(chip(buyer)).toHaveText("Money held", { timeout: 20_000 });
  await seller.reload();
  await seller.getByRole("button", { name: "I have delivered it" }).click();
  await expect(chip(seller)).toHaveText("Buyer is checking");
  await buyer.reload();
  await buyer.getByRole("button", { name: "Everything is as agreed: release the money" }).click();
  await expect(chip(buyer)).toHaveText(/Money released|Completed/);

  const finance = await staffIn(browser, name("finance"), "finance");
  const item = await waitForItem(finance, "payout.approval_needed", dealId);
  await item.getByRole("link", { name: "Open the deal" }).click();
  // Opened from the queue, the item is the reason given.
  await expect(finance).toHaveURL(new RegExp(`/deals/${dealId}[?]reason=work_queue$`));
  const payouts = finance.getByRole("region", { name: "Payouts" });
  await expect(payouts.locator(".chip")).toHaveText("AWAITING_APPROVAL");
  // Finance has ledger rights: the entries are there.
  await expect(finance.getByRole("region", { name: "Ledger" }).getByText("release_decided")).toBeVisible();
  await fitsScreen(finance);
  await payouts.getByRole("button", { name: "Approve this payout" }).click();
  await expect(finance.getByRole("status")).toHaveText("Approved. It is sent once any waiting time has passed.");
  await expect(payouts.locator(".chip")).toHaveText("APPROVED");
  await expect(payouts.getByRole("button", { name: "Approve this payout" })).toHaveCount(0);
  await shot(finance, "bo-deal");
  // Approving closed the queue item.
  await finance.goto(`${BACKOFFICE_URL}/`);
  await expect(finance.locator("[data-topic='payout.approval_needed']").filter({ hasText: dealId })).toHaveCount(0);

  // Support sees payouts but has no tools and no ledger; a dispute handler sees neither.
  const support = await staffIn(browser, name("support"), "support");
  // Opened any other way, the deal asks why first and shows nothing until it is told (docs/04, section 9).
  await support.goto(`${BACKOFFICE_URL}${deal}`);
  await expect(support.getByRole("region", { name: "Why are you opening it?" })).toBeVisible();
  await expect(support.getByRole("region", { name: "Payouts" })).toHaveCount(0);
  await expect(support.getByRole("alert")).toHaveCount(0);
  // A reason not on the list is asked again, saying so.
  await support.goto(`${BACKOFFICE_URL}${deal}?reason=curious`);
  await expect(support.getByRole("alert")).toHaveText("Choose one reason from the list.");
  await expect(support.getByRole("region", { name: "Payouts" })).toHaveCount(0);
  await fitsScreen(support);
  await shot(support, "bo-ask-why");
  await support.getByRole("radio", { name: "The customer contacted us about it" }).check();
  await support.getByRole("button", { name: "Open it" }).click();
  await expect(support).toHaveURL(new RegExp(`/deals/${dealId}[?]reason=customer_contact$`));
  await expect(support.getByRole("region", { name: "Payouts" }).locator(".chip")).toHaveText("APPROVED");
  await expect(support.getByRole("region", { name: "Ledger" })).toContainText("Not shown for your role.");
  await expect(support.getByRole("button", { name: /Approve|Send it again|Lift|Book/ })).toHaveCount(0);
  const handler = await staffIn(browser, name("handler"), "dispute_handler");
  await handler.goto(`${BACKOFFICE_URL}${deal}?reason=dispute`);
  await expect(handler.getByRole("region", { name: "Payouts and refunds" })).toContainText("Not shown for your role.");
  // A deal that does not exist is not found.
  await handler.goto(`${BACKOFFICE_URL}/deals/${randomUUID()}?reason=incident`);
  await expect(handler.getByRole("heading", { name: "Not found" })).toBeVisible();
});

test("a dispute nobody settled is decided from its case, agreed terms first; support reads it without the words", async ({ browser, request }) => {
  const { deal, buyerName } = await paidDeal(browser, "Sent by courier or post");
  const dealId = deal.split("/").pop() ?? "";
  const opened = await request.post(`${API_URL}/v1/deals/${dealId}/disputes`, {
    headers: { "x-test-user": buyerName, "idempotency-key": `dispute-${dealId}`, "content-type": "application/json" },
    data: { reason: "NOT_AS_DESCRIBED", point: 0, statement: "It is a different model." },
  });
  expect(opened.status()).toBe(200);
  // The time to agree (72 hours) runs out now, as the API's own tests move their clock: the worker sends it to review.
  const db = new pg.Client({ connectionString: process.env["E2E_DATABASE_URL"] });
  await db.connect();
  try {
    await db.query("UPDATE app.disputes SET negotiation_ends_at = now() - interval '1 minute' WHERE deal_id = $1", [dealId]);
  } finally {
    await db.end();
  }

  const handler = await staffIn(browser, name("handler"), "dispute_handler");
  const item = await waitForItem(handler, "dispute.review_needed", dealId);
  await item.getByRole("link", { name: "Open the case" }).click();
  await expect(handler.getByRole("heading", { name: "Dispute case" })).toBeVisible();
  await expect(handler.locator(".page-head .chip")).toHaveText("IN_REVIEW");
  // The agreed terms come first, with the point the dispute is about marked: stored as 0, shown as "Point 1".
  await expect(handler.locator("main section").first()).toHaveAttribute("aria-label", "What was agreed");
  await expect(handler.locator(".points li.disputed")).toHaveAttribute("data-point", "0");
  await expect(handler.locator(".points li.disputed")).toContainText("Point 1:");
  await expect(handler.getByRole("region", { name: "What was raised" }).locator(".statement")).toHaveText("It is a different model.");

  // Support reads the case, but not what the buyer wrote, and cannot decide.
  const support = await staffIn(browser, name("support"), "support");
  await support.goto(handler.url());
  await expect(support.getByRole("region", { name: "What was raised" }).locator(".statement")).toHaveText("(hidden for your role)");
  await expect(support.getByRole("region", { name: "Decide" })).toHaveCount(0);

  await fitsScreen(handler);
  await shot(handler, "bo-case");
  const decide = handler.getByRole("region", { name: "Decide" });
  await decide.getByLabel("Refund the buyer").check();
  await expect(decide.getByLabel("What decides it")).toHaveValue("point:0");
  await decide.getByLabel("Why").selectOption({ label: "It is not as agreed" });
  await decide.getByLabel("Note: what in the evidence decided it").fill("The seller showed no proof of sending.");
  await decide.getByRole("button", { name: "Decide the dispute" }).click();
  await expect(handler.getByRole("status")).toHaveText("Decided. The money moves once the appeal time has passed with no appeal.");
  await expect(handler.locator(".page-head .chip")).toHaveText("DECIDED");
  await expect(handler.getByRole("region", { name: "The decision" })).toContainText("Refund the buyer");
  await expect(handler.getByRole("region", { name: "Decide" })).toHaveCount(0);
  await expect(handler.getByRole("region", { name: "The decision" })).toContainText("Point 1");
  // Support sees the decision, but not the case handler's note.
  await support.reload();
  await expect(support.getByRole("region", { name: "The decision" }).locator(".statement")).toHaveText("(hidden for your role)");
  await handler.goto(`${BACKOFFICE_URL}/`);
  await expect(handler.locator("[data-topic='dispute.review_needed']").filter({ hasText: dealId })).toHaveCount(0);
});

test("finance pauses every payout, and new payments, and allows them again; support sees the switches but cannot touch them", async ({ browser, request }) => {
  const finance = await staffIn(browser, name("finance"), "finance");
  try {
    await finance.getByRole("link", { name: "Switches" }).click();
    const switchNote = finance.getByRole("region", { name: "Payouts" }).locator("[data-paused]");
    await expect(switchNote).toHaveAttribute("data-paused", "false");
    await finance.getByRole("button", { name: "Pause all payouts" }).click();
    await expect(finance.getByRole("status")).toHaveText("Payouts are paused. Nothing more is sent until they are allowed again.");
    await expect(switchNote).toHaveAttribute("data-paused", "true");

    const support = await staffIn(browser, name("support"), "support");
    await support.getByRole("link", { name: "Switches" }).click();
    await expect(support.getByRole("region", { name: "Payouts" }).locator("[data-paused]")).toHaveAttribute("data-paused", "true");
    await expect(support.getByRole("button", { name: /Pause|Allow/ })).toHaveCount(0);
    // A dispute handler does not see the switches at all.
    const handler = await staffIn(browser, name("handler"), "dispute_handler");
    await expect(handler.getByRole("link", { name: "Switches" })).toHaveCount(0);

    await finance.getByRole("button", { name: "Allow payouts again" }).click();
    await expect(finance.getByRole("status")).toHaveText("Payouts are allowed again.");
    await expect(switchNote).toHaveAttribute("data-paused", "false");

    // New payments have their own switch beside it.
    const fundingNote = finance.getByRole("region", { name: "New payments" }).locator("[data-paused]");
    await expect(fundingNote).toHaveAttribute("data-paused", "false");
    await finance.getByRole("button", { name: "Pause new payments" }).click();
    await expect(finance.getByRole("status")).toHaveText("New payments are paused. Buyers are told to try again later.");
    await expect(fundingNote).toHaveAttribute("data-paused", "true");
    await expect(switchNote).toHaveAttribute("data-paused", "false");
    await finance.getByRole("button", { name: "Allow new payments again" }).click();
    await expect(fundingNote).toHaveAttribute("data-paused", "false");
  } finally {
    // Never leave the shared stack paused for the tests after this one.
    for (const which of ["payouts-paused", "funding-paused"]) {
      const allowed = await request.put(`${API_URL}/v1/staff/switches/${which}`, {
        headers: {
          "x-test-staff": "e2e_cleanup:finance",
          "x-escrow-office": OFFICE_SECRET,
          "idempotency-key": randomUUID(),
          "content-type": "application/json",
        },
        data: { paused: false },
      });
      expect(allowed.status()).toBe(200);
    }
  }
});

test("a staff member makes their passkey on a one-time invitation, then signs in with it alone", async ({ browser, request }) => {
  // The sandbox's stand-in for the command run on the server.
  const invited = await request.post(`${API_URL}/v1/test/staff-invites`, { data: { name: "Hana Tesfaye", role: "finance" } });
  expect(invited.status()).toBe(201);
  const { invite } = (await invited.json()) as { invite: string };
  const context = await browser.newContext();
  const page = await context.newPage();
  // The browser's own virtual authenticator stands in for the fingerprint or face.
  const cdp = await context.newCDPSession(page);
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

  // No request the browser makes ever carries the invitation in its address, so no access log can hold it.
  const urls: string[] = [];
  page.on("request", (sent) => urls.push(sent.url()));
  await page.goto(`${BACKOFFICE_URL}/enrol#invite=${invite}`);
  await expect(page.getByRole("heading", { name: "Hana Tesfaye · Finance" })).toBeVisible();
  // It is dropped from the address bar once read.
  expect(page.url()).toBe(`${BACKOFFICE_URL}/enrol`);
  await page.getByRole("button", { name: "Make my passkey" }).click();
  await expect(page.getByRole("heading", { name: "Work queue" })).toBeVisible();
  await expect(page.getByText("Hana Tesfaye · Finance")).toBeVisible();
  // Finance sees the switches (pausing payouts and new payments), as its role allows.
  await expect(page.getByRole("link", { name: "Switches" })).toBeVisible();

  // The invitation works once.
  await page.goto(`${BACKOFFICE_URL}/enrol#invite=${invite}`);
  await expect(page.getByRole("alert")).toContainText("That invitation was used");
  expect(urls.length).toBeGreaterThan(3);
  expect(urls.filter((url) => url.includes(invite))).toEqual([]);
  // A link cut short says so.
  await page.goto(`${BACKOFFICE_URL}/enrol`);
  await expect(page.getByRole("alert")).toContainText("This link is not complete");

  await page.goto(`${BACKOFFICE_URL}/`);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/sign-in/);
  await page.getByRole("button", { name: "Sign in with your passkey" }).click();
  await expect(page.getByRole("heading", { name: "Work queue" })).toBeVisible();
  await expect(page.getByText("Hana Tesfaye · Finance")).toBeVisible();

  // Pausing payouts is never delayed; allowing them again asks for the passkey once more, then works for five minutes.
  await page.getByRole("link", { name: "Switches" }).click();
  try {
    await page.getByRole("button", { name: "Pause all payouts" }).click();
    await expect(page.getByRole("button", { name: "Allow payouts again" })).toBeVisible();
    await page.getByRole("button", { name: "Allow payouts again" }).click();
    await expect(page.getByRole("heading", { name: "Confirm it is you" })).toBeVisible();
    await page.getByRole("button", { name: "Confirm with your passkey" }).click();
    await expect(page).toHaveURL(/\/switches$/);
    await page.getByRole("button", { name: "Allow payouts again" }).click();
    await expect(page.getByRole("button", { name: "Pause all payouts" })).toBeVisible();
  } finally {
    // Whatever happened, payouts run again for the other tests.
    await request.put(`${API_URL}/v1/staff/switches/payouts-paused`, {
      headers: { "x-test-staff": "e2e_cleanup:finance", "idempotency-key": `cleanup-${Date.now()}`, "x-escrow-office": OFFICE_SECRET },
      data: { paused: false },
    });
  }
});

test("an administrator invites someone, a second person approves, and they are disabled at once", async ({ browser }) => {
  const who = `Dawit ${randomUUID().slice(0, 6)}`;
  const admin = await staffIn(browser, `admin_${randomUUID().slice(0, 8)}`, "administrator");
  await admin.getByRole("link", { name: "Staff" }).click();
  await admin.getByLabel("Their name").fill(who);
  await admin.getByLabel("Their role").selectOption({ value: "support" });
  // The answer carrying the link is never kept by a cache (review of #75).
  const answered = admin.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname.startsWith("/team"));
  await admin.getByRole("button", { name: "Put forward" }).click();
  expect((await answered).headers()["cache-control"]).toContain("no-store");
  const link = await admin.getByLabel("Give it to them yourself, in person or by a private message").inputValue();
  expect(link).toMatch(new RegExp(`^${BACKOFFICE_URL}/enrol#invite=[A-Za-z0-9_-]{43}$`));
  // Whoever put it forward cannot approve it: only withdraw it.
  const mine = admin.locator("tr", { hasText: `Invite ${who}` });
  await expect(mine.getByRole("button", { name: "Withdraw" })).toBeVisible();
  await expect(mine.getByRole("button", { name: "Approve" })).toHaveCount(0);
  await fitsScreen(admin);
  await shot(admin, "staff-admin");

  // The person cannot use the link yet.
  const person = await deviceWithPasskeys(browser);
  await person.goto(link);
  await expect(person.getByRole("alert")).toContainText("waiting for a second person");

  // Compliance approves it, from the work queue to the staff page.
  const compliance = await staffIn(browser, `comp_${randomUUID().slice(0, 8)}`, "compliance");
  await compliance.getByRole("link", { name: "Staff" }).click();
  await compliance
    .locator("tr", { hasText: `Invite ${who}` })
    .getByRole("button", { name: "Approve" })
    .click();
  await expect(compliance.getByRole("status")).toContainText("Approved");
  // Whoever approves gets the confirmation code, which the link needs: no one person hands over access (review of #77).
  const code = (await compliance.locator("[data-code]").textContent())?.trim() ?? "";
  expect(code).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
  await expect(admin.locator("[data-code]")).toHaveCount(0);
  // Compliance approves, but does not manage staff.
  await expect(compliance.getByRole("heading", { name: "Invite someone" })).toHaveCount(0);

  await person.goto(link);
  await person.getByLabel("Confirmation code").fill("AAAAA-AAAAA");
  await person.getByRole("button", { name: "Continue" }).click();
  await expect(person.getByRole("alert")).toContainText("That code is not right");
  await person.getByLabel("Confirmation code").fill(code.toLowerCase());
  await person.getByRole("button", { name: "Continue" }).click();
  await expect(person.getByRole("heading", { name: `${who} · Support` })).toBeVisible();
  await person.getByRole("button", { name: "Make my passkey" }).click();
  await expect(person.getByRole("heading", { name: "Work queue" })).toBeVisible();

  // They lose their device: the administrator puts forward a new passkey, compliance approves, and the new one replaces it.
  await admin.reload();
  const row = admin.locator("tr", { hasText: who });
  await expect(row.getByRole("cell", { name: "Made" })).toBeVisible();
  await row.getByText("New passkey", { exact: true }).click();
  await row.getByRole("button", { name: `Put forward a new passkey for ${who}` }).click();
  const newLink = await admin.getByLabel("Give it to them yourself, in person or by a private message").inputValue();
  await compliance.reload();
  await compliance
    .locator("tr", { hasText: `New passkey for ${who}` })
    .getByRole("button", { name: "Approve" })
    .click();
  await expect(compliance.getByRole("status")).toContainText("Approved");
  const newCode = (await compliance.locator("[data-code]").textContent())?.trim() ?? "";
  const replacement = await deviceWithPasskeys(browser);
  await replacement.goto(newLink);
  await replacement.getByLabel("Confirmation code").fill(newCode);
  await replacement.getByRole("button", { name: "Continue" }).click();
  await replacement.getByRole("button", { name: "Make my passkey" }).click();
  await expect(replacement.getByRole("heading", { name: "Work queue" })).toBeVisible();
  // The old device's session ended with its passkey.
  await person.reload();
  await expect(person).toHaveURL(/\/sign-in/);

  // The administrator disables them: the next page they open asks them to sign in.
  await admin.reload();
  await row.getByText("Disable", { exact: true }).click();
  await row.getByRole("button", { name: `Disable ${who}` }).click();
  await expect(admin.getByRole("status")).toContainText("Disabled");
  await replacement.reload();
  await expect(replacement).toHaveURL(/\/sign-in/);
});

/** A new browser with the browser's own virtual authenticator standing in for a fingerprint or face. */
async function deviceWithPasskeys(browser: Browser): Promise<Page> {
  const context = await browser.newContext();
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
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
  return page;
}
