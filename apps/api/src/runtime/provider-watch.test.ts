import { guarded, Simulator } from "@escrow/payments";
import { describe, expect, it } from "vitest";
import { Metrics } from "../platform/metrics.js";
import { watchProvider } from "./start.js";

/** The provider's circuit breaker as the service wires it: its opening and closing reach the measurement and the log. */
describe("watching the payment provider", () => {
  it("measures 0 from the start, 1 while the breaker is open, and 0 again once the provider answers", async () => {
    const metrics = new Metrics();
    const said: string[] = [];
    const changed = watchProvider(metrics, { info: (event) => void said.push(event) });
    const gauge = () => metrics.render().match(/^escrow_provider_unavailable (\d)$/m)?.[1];
    expect(gauge()).toBe("0");

    const sim = new Simulator({ secret: "s", now: () => 0 });
    const clock = { now: 0 };
    const provider = guarded(sim, { failures: 2, openMs: 1_000, now: () => clock.now, onChange: changed });
    sim.faults.outages = 2;
    for (let n = 0; n < 2; n += 1) await provider.getBalance();
    expect([gauge(), said]).toEqual(["1", ["provider_unavailable"]]);

    clock.now = 1_000;
    expect((await provider.getBalance()).ok).toBe(true);
    expect([gauge(), said]).toEqual(["0", ["provider_unavailable", "provider_answering"]]);
  });
});
