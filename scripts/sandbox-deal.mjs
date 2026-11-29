// Runs one whole deal against a sandbox that is already running, and prints each step.
//
//   pnpm sandbox:db      start the local database
//   pnpm sandbox         start the service (leave it running)
//   pnpm sandbox:demo    run this script in another terminal
//
// Everything here is test mode: a simulated payment provider and made-up people. No real money.

const base = process.env.SANDBOX_URL ?? "http://127.0.0.1:8080";
const run = Date.now().toString(36);
const buyer = `buyer_${run}`;
const seller = `seller_${run}`;
let step = 0;

async function call(method, path, { user, staff, body, idempotent = false } = {}) {
  const headers = {};
  if (user) headers["x-test-user"] = user;
  if (staff) headers["x-test-staff"] = staff;
  if (idempotent) headers["idempotency-key"] = `${run}-${++step}`;
  if (body) headers["content-type"] = "application/json";
  const response = await fetch(`${base}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const json = await response.json();
  if (!response.ok) throw new Error(`${method} ${path} was refused: ${response.status} ${json.code} ${JSON.stringify(json)}`);
  return json;
}

const birr = (money) => `${(Number(money.amount) / 100).toLocaleString("en", { minimumFractionDigits: 2 })} ${money.currency}`;
const say = (text) => console.log(`\n${text}`);

async function waitFor(dealId, user, state) {
  for (let tries = 0; tries < 200; tries += 1) {
    const deal = await call("GET", `/v1/deals/${dealId}`, { user });
    if (deal.state === state) return deal;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`the deal did not reach ${state}`);
}

const terms = {
  category: "phone_electronics",
  item: { title: "Samsung Galaxy A54, 128 GB, black", condition: "Used, like new", included: "Charger and box" },
  price: { amount: "5800000", currency: "ETB" },
  feePayer: "seller",
  delivery: { method: "in_person_code", deadline: Date.now() + 3 * 24 * 60 * 60 * 1000 },
  inspectionHours: 24,
  acceptancePoints: ["Storage is 128 GB", "Screen has no cracks", "Battery health is above 85%"],
  returnRule: "return_for_refund",
};

say(`1. ${buyer} proposes a deal to ${seller}.`);
let deal = await call("POST", "/v1/deals", { user: buyer, idempotent: true, body: { side: "buyer", counterpartyId: seller, terms } });
const { quote } = deal.terms;
console.log(`   Deal ${deal.id} is ${deal.state}.`);
console.log(`   Price ${birr(quote.price)}, fee ${birr(quote.fee)}, VAT ${birr(quote.vat)}.`);
console.log(`   The buyer pays ${birr(quote.buyerPays)}. The seller receives ${birr(quote.sellerReceives)}.`);

say("2. The seller tries to accept at once and is refused, because no key point is confirmed yet.");
try {
  await call("POST", `/v1/deals/${deal.id}/accept`, { user: seller, idempotent: true, body: { version: deal.terms.version } });
} catch (error) {
  console.log(`   ${error.message.slice(0, 120)}...`);
}

say("3. The seller confirms the six key points one by one, then accepts.");
for (const point of ["price", "item", "deadline", "release", "problem", "safety"]) {
  await call("POST", `/v1/deals/${deal.id}/key-points/${point}/confirm`, { user: seller, idempotent: true, body: { version: deal.terms.version } });
  console.log(`   Confirmed: ${point}`);
}
deal = await call("POST", `/v1/deals/${deal.id}/accept`, { user: seller, idempotent: true, body: { version: deal.terms.version } });
console.log(`   Deal is ${deal.state}. Holding ${deal.holding.state} for ${birr(deal.holding.amount)}.`);

say("4. The buyer asks to pay and is sent to the provider.");
const payment = await call("POST", `/v1/deals/${deal.id}/payments`, { user: buyer });
console.log(`   Payment ${payment.paymentId} is ${payment.state}. Pay at ${payment.checkoutUrl}`);

say("5. The buyer pays at the (simulated) provider. The provider tells the service, which checks with the provider before believing it.");
await call("POST", `/v1/test/payments/${payment.paymentId}/pay`, { user: buyer });
deal = await waitFor(deal.id, buyer, "ACTIVE");
console.log(`   Deal is ${deal.state}. Holding is ${deal.holding.state}: the money is held.`);

say("6. The seller hands over the phone and marks the deal delivered.");
deal = await call("POST", `/v1/deals/${deal.id}/deliver`, { user: seller, idempotent: true });
console.log(`   Deal is ${deal.state}. The buyer can check it until ${new Date(deal.inspectionEndsAt).toLocaleString()}.`);

say("7. The buyer is satisfied and accepts. The money is released and a payout to the seller is created.");
deal = await call("POST", `/v1/deals/${deal.id}/accept-delivery`, { user: buyer, idempotent: true });
console.log(`   Deal is ${deal.state}.`);
console.log("   This payout is over the placeholder delay threshold (50,000.00 ETB), so it waits 24 hours before it is sent.");
console.log("   That delay is deliberate: it is the time in which a mistake can still be stopped.");

say("Done. The agreement record a case handler would see:");
const record = await call("GET", `/v1/staff/deals/${deal.id}/agreement`, { staff: "staff_demo:support" });
for (const item of record.evidence) console.log(`   v${item.version} ${item.side.padEnd(6)} ${item.action}${item.point ? `: ${item.point}` : ""}`);
console.log(`   State changes: ${record.events.map((event) => event.to).join(" → ")}`);
