import { randomUUID } from "node:crypto";

/**
 * `pnpm chapa:probe`: asks Chapa's test mode what its answers really look like, to confirm the adapter's reading of
 * them (packages/payments/src/chapa.ts; docs/claims-register.md, claims C1-C12). Its documentation does not show them.
 *
 * Read-only, apart from starting one test checkout (test mode moves no money). Needs CHAPA_TEST_SECRET_KEY in .env.
 * Prints each answer's HTTP status and its shape. Names, emails, phone and account numbers in an answer are masked; the
 * key is never printed.
 */

const key = process.env["CHAPA_TEST_SECRET_KEY"] ?? "";
if (!/^CHASECK_TEST-/.test(key)) {
  console.error("Set CHAPA_TEST_SECRET_KEY (a test key, CHASECK_TEST-...) in the .env file at the repository root.");
  process.exit(1);
}
const BASE = "https://api.chapa.co/v1";
const PERSONAL = /^(first_name|last_name|email|mobile|phone_number|account_name|account_number)$/;

function masked(value: unknown, field = ""): unknown {
  if (Array.isArray(value)) return value.slice(0, 3).map((each) => masked(each, field));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, masked(v, k)]));
  if (PERSONAL.test(field) && value !== null && value !== undefined) return `<${typeof value}>`;
  return value;
}

async function ask(label: string, method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(15_000),
    // Never followed: the key goes to Chapa and nowhere else.
    redirect: "error",
  });
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Shown as it came.
  }
  console.log(`\n== ${label}: ${method} ${path} -> HTTP ${response.status}`);
  console.log(JSON.stringify(masked(parsed), null, 2).slice(0, 3000));
  return parsed;
}

// `pnpm chapa:probe -- verify <reference>`: only that payment's answer, after paying it with a test card.
const [command, given] = process.argv.slice(2).filter((arg) => arg !== "--");
if (command === "verify" && given !== undefined && /^[A-Za-z0-9_-]{1,100}$/.test(given)) {
  await ask("verify the paid checkout", "GET", `/transaction/verify/${given}`);
  await ask("its events", "GET", `/transaction/events/${given}`);
  process.exit(0);
}

const reference = `probe-${randomUUID()}`;
await ask("balances", "GET", "/balances");
await ask("balance in birr", "GET", "/balances/etb");
const banks = (await ask("banks (first three)", "GET", "/banks")) as { data?: unknown[] };
console.log(`   (${Array.isArray(banks.data) ? banks.data.length : "?"} banks in all)`);
await ask("start a test checkout", "POST", "/transaction/initialize", {
  amount: "10.00",
  currency: "ETB",
  tx_ref: reference,
  customization: { title: "Escrow", description: "Probe" },
});
await ask("verify it before paying", "GET", `/transaction/verify/${reference}`);
await ask("verify an unknown reference", "GET", `/transaction/verify/probe-${randomUUID()}`);
await ask("verify an unknown transfer", "GET", `/transfers/verify/probe-${randomUUID()}`);
await ask("start the same checkout again", "POST", "/transaction/initialize", { amount: "10.00", currency: "ETB", tx_ref: reference });
console.log(`\nThe test checkout's reference: ${reference}. Pay it on the checkout page with a test card, then run:`);
console.log(`  pnpm chapa:probe -- verify ${reference}`);
