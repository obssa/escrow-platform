import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import type { Agent as HttpAgent } from "node:http";
import { Agent, request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { isPublicAddress } from "./public-address.js";

/**
 * Sending one webhook (ADR 0007, section 3). The name is looked up again as the connection is made, and the connection
 * is made only to public addresses, so a name that leads somewhere else since it was registered (or now, for a moment)
 * reaches nothing inside. Its own agent, never one an environment proxy would take over (review of #147). Redirects are
 * never followed; at most the first 1,024 characters of the answer are kept, without control characters. One deadline
 * for the whole of it, the lookup and a slow answer included: then it is given up.
 */

export interface WebhookRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly timeoutMs: number;
}

export type WebhookAnswer =
  | { readonly status: number; readonly excerpt: string; readonly retryAfterMs: number | null }
  | { readonly error: "NOT_PUBLIC" | "TIMEOUT" | "CONNECTION" };

export type WebhookSend = (request: WebhookRequest) => Promise<WebhookAnswer>;

const EXCERPT = 1_024;

type Resolve = (hostname: string, options: { all: true }, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => void;

/** A lookup for the connection that refuses a name if any address it leads to is not public. */
export function publicLookup(resolve: Resolve = dnsLookup as unknown as Resolve): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname, { all: true }, (error, addresses) => {
      const reply = callback as unknown as (error: Error | null, address: string | LookupAddress[], family?: number) => void;
      // A name that does not resolve is refused as a private one is: what an attempt records must not tell an internal
      // name that exists from one that does not (review of #201).
      if (error !== null || addresses.length === 0 || !addresses.every((found) => isPublicAddress(found.address))) return reply(new Error("NOT_PUBLIC"), "", 0);
      if ((options as { all?: boolean }).all === true) return reply(null, addresses);
      const first = addresses[0] as LookupAddress;
      return reply(null, first.address, first.family);
    });
  };
}

/** Seconds or an HTTP date, as `retry-after` may say; at most a day. */
export function retryAfterMs(value: string | undefined, now: number): number | null {
  if (value === undefined) return null;
  const seconds = /^\d{1,9}$/.test(value.trim()) ? Number(value.trim()) * 1_000 : Date.parse(value) - now;
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 24 * 3_600_000) : null;
}

/** What may be kept of an answer: printable text, tabs and line breaks; never NUL or other control characters. */
export function cleanExcerpt(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this removes
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").slice(0, EXCERPT);
}

export function httpsTransport(
  options: { readonly request?: typeof httpsRequest; readonly lookup?: LookupFunction; readonly agent?: Agent | HttpAgent } = {},
): WebhookSend {
  const send = options.request ?? httpsRequest;
  const lookup = options.lookup ?? publicLookup();
  // Its own agent, without keep-alive: no environment proxy is ever used, and no connection outlives its webhook.
  const agent = options.agent ?? new Agent({ keepAlive: false });
  return (webhook) =>
    new Promise<WebhookAnswer>((resolve) => {
      let settled = false;
      let deadline: NodeJS.Timeout | undefined;
      const finish = (answer: WebhookAnswer) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        resolve(answer);
      };
      const outgoing = send(
        webhook.url,
        { method: "POST", headers: { ...webhook.headers, "content-length": String(Buffer.byteLength(webhook.body)) }, lookup, agent: agent as Agent },
        (response) => {
          let excerpt = "";
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => {
            if (excerpt.length < EXCERPT) excerpt = (excerpt + chunk).slice(0, EXCERPT);
            if (excerpt.length >= EXCERPT) response.destroy();
          });
          const done = () =>
            finish({
              status: response.statusCode ?? 0,
              excerpt: cleanExcerpt(excerpt),
              retryAfterMs: retryAfterMs(response.headers["retry-after"] as string | undefined, Date.now()),
            });
          response.on("end", done);
          response.on("close", done);
        },
      );
      // The whole of it, however slowly the other side answers: then given up (review of #147).
      deadline = setTimeout(() => {
        finish({ error: "TIMEOUT" });
        outgoing.destroy();
      }, webhook.timeoutMs);
      outgoing.on("error", (error) => finish({ error: error.message === "NOT_PUBLIC" ? "NOT_PUBLIC" : "CONNECTION" }));
      outgoing.end(webhook.body);
    });
}
