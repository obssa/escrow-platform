import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReleaseContext } from "../deals/release-flow.js";
import type { Pool } from "../platform/db.js";
import { type ChapaSandbox, chapaReport, chapaSandbox, createSandbox } from "./sandbox.js";

const KEY = "CHASECK_TEST-abcdefghijklmnop";
const USER = "0f8b2c1e-5d4a-4f3b-9c2d-1a2b3c4d5e6f";

/** A pool that answers the refund-id lookup with the given rows, and is never asked anything else. */
function poolAnswering(rows: readonly Record<string, unknown>[]): { pool: Pool; asked: unknown[][] } {
  const asked: unknown[][] = [];
  const pool = {
    query: (text: string, values: unknown[]) => {
      asked.push([text, ...values]);
      return Promise.resolve({ rows, rowCount: rows.length });
    },
    connect: () => Promise.reject(new Error("not used")),
  } as unknown as Pool;
  return { pool, asked };
}

const chapaWith = (pool: Pool, more: Partial<ChapaSandbox> = {}): ChapaSandbox => ({
  secretKey: KEY,
  webhookSecret: null,
  bankCode: "855",
  account: "0900123456",
  returnUrl: "http://localhost:5173",
  pool,
  ...more,
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the sandbox with Chapa's test mode", () => {
  it("is chosen from the configuration, with buyers sent back to the web app's deals", () => {
    const { pool } = poolAnswering([]);
    expect(chapaSandbox({ chapa: null, passkeyOrigin: "http://localhost:5173" }, pool)).toBeNull();
    const chapa = { secretKey: KEY, webhookSecret: null, bankCode: null, account: "0900123456" };
    expect(chapaSandbox({ chapa, passkeyOrigin: "https://app.example.et" }, pool)).toEqual({ ...chapa, returnUrl: "https://app.example.et", pool });
  });

  it("reports whether callbacks and payouts are on, and never a key", () => {
    const { pool } = poolAnswering([]);
    expect(chapaReport(chapaWith(pool))).toEqual({ provider: "chapa", mode: "test", webhooks: "off", payouts: "on" });
    const both = chapaReport(chapaWith(pool, { webhookSecret: "w".repeat(32), bankCode: null }));
    expect(both).toEqual({ provider: "chapa", mode: "test", webhooks: "on", payouts: "off" });
    expect(JSON.stringify(both)).not.toContain(KEY);
  });

  it("talks to Chapa, not the simulator, and leaves out the routes that pay at the simulator", () => {
    const { pool } = poolAnswering([]);
    const withChapa = createSandbox(() => 0, chapaWith(pool));
    const without = createSandbox(() => 0);
    expect(withChapa.provider.code).toBe("chapa");
    expect(without.provider.code).not.toBe("chapa");
    const paths = (routes: typeof withChapa.routes) => routes.map((route) => route.path);
    expect(paths(without.routes)).toContain("/v1/test/payments/:id/pay");
    expect(paths(withChapa.routes).filter((path) => path.startsWith("/v1/test/payments/"))).toEqual([]);
    // The routes that trust whoever calls are kept apart, for the local sandbox only (S1).
    expect(paths(withChapa.routes)).not.toContain("/v1/test/staff-invites");
    expect(paths(withChapa.insecureRoutes).sort()).toEqual(["/v1/test/sms/:phone", "/v1/test/staff-invites"]);
  });

  it("pays every test payout into the one test account, or nowhere without a bank code", async () => {
    const { pool } = poolAnswering([]);
    const sandbox = createSandbox(() => 0, chapaWith(pool));
    expect(await sandbox.destinations.payoutDestinationOf(USER)).toEqual({
      kind: "wallet",
      institution: "855",
      accountNumber: "0900123456",
      accountName: USER,
    });
    expect(await sandbox.destinations.payoutDestinationOf("not a user")).toBeNull();
    const noBank = createSandbox(() => 0, chapaWith(pool, { bankCode: null }));
    expect(await noBank.destinations.payoutDestinationOf(USER)).toBeNull();
  });

  it("does nothing on the worker's pump: Chapa does its own work", async () => {
    const { pool } = poolAnswering([]);
    const sandbox = createSandbox(() => 0, chapaWith(pool));
    // Any use of the context would throw: the pump must not touch it.
    await expect(sandbox.pump(new Proxy({}, { get: () => expect.fail("the pump used its context") }) as ReleaseContext)).resolves.toBeUndefined();
  });

  it("verifies a refund by Chapa's own id, found by this attempt's reference; none known is unknown, never 'not found'", async () => {
    const unknown = poolAnswering([]);
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    expect(await createSandbox(() => 0, chapaWith(unknown.pool)).provider.verifyRefund("refund-1")).toEqual({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(unknown.asked).toEqual([["SELECT provider_reference FROM app.transfer_attempts WHERE kind = 'refund' AND reference::text = $1", "refund-1"]]);
    // Asked before Chapa answered with an id: nothing to ask Chapa by, and the refund may have been made: unknown.
    const noId = poolAnswering([{ provider_reference: null }]);
    expect(await createSandbox(() => 0, chapaWith(noId.pool)).provider.verifyRefund("refund-1")).toEqual({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(fetched).not.toHaveBeenCalled();
    // With the id, Chapa is asked by it.
    fetched.mockResolvedValue(new Response(JSON.stringify({ message: "not found" }), { status: 404 }));
    const known = poolAnswering([{ provider_reference: "chapa-ref-9" }]);
    // With the id, Chapa is asked by it; its "not found" about an id it gave is unknown (review of #123).
    expect(await createSandbox(() => 0, chapaWith(known.pool)).provider.verifyRefund("refund-1")).toEqual({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(String(fetched.mock.calls[0]?.[0])).toBe("https://api.chapa.co/v1/refund/chapa-ref-9/verify");
  });
});
