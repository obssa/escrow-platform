import type { Result } from "@escrow/domain";
import type { PaymentProvider, ProviderError } from "@escrow/payments";
import { annotate, inSpan } from "./tracing.js";

/** The provider's calls that go over the network, each traced. Checking a callback's signature is local, and is not. */
const CALLS = [
  "createCollection",
  "verifyCollection",
  "createTransfer",
  "verifyTransfer",
  "createRefund",
  "verifyRefund",
  "getBalance",
  "fetchSettlementReport",
  "resolveAccountName",
] as const;

/**
 * The provider, with each call in a span of its own (ADR 0012): which call, to which provider, and its answer by code
 * only ("ok", "UNAVAILABLE"), never what was sent or what came back. Wrapped outside the circuit breaker, so a call it
 * answers at once ("unavailable") is traced too.
 */
export function tracedProvider(provider: PaymentProvider): PaymentProvider {
  const traced: Record<string, unknown> = {};
  for (const call of CALLS) {
    const original = provider[call] as ((...args: unknown[]) => Promise<Result<unknown, ProviderError>>) | undefined;
    if (original === undefined) continue;
    traced[call] = (...args: unknown[]) =>
      inSpan(`provider ${call}`, "client", { "escrow.provider": provider.code, "escrow.call": call }, async () => {
        const answer = await original.apply(provider, args);
        annotate({ "escrow.outcome": answer.ok ? "ok" : answer.error.code });
        return answer;
      });
  }
  return {
    code: provider.code,
    parseCallback: (rawBody, headers) => provider.parseCallback(rawBody, headers),
    ...traced,
  } as PaymentProvider;
}
