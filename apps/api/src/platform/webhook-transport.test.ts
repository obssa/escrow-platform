import { Agent, createServer, request, type Server } from "node:http";
import type { request as httpsRequest } from "node:https";
import type { AddressInfo, LookupFunction } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanExcerpt, httpsTransport, publicLookup, retryAfterMs, type WebhookRequest } from "./webhook-transport.js";

/**
 * Sending one webhook (ADR 0007, section 3), against a server on this machine. Plain HTTP stands in for https here,
 * and the names below are led to this machine by a lookup made for the test; the lookup that refuses what is not
 * public is tested on its own, and with the transport.
 */

let server: Server;
let port = 0;
const received: { path: string; headers: Record<string, unknown>; body: string }[] = [];

beforeAll(async () => {
  server = createServer((incoming, answer) => {
    let body = "";
    incoming.on("data", (chunk) => {
      body += String(chunk);
    });
    incoming.on("end", () => {
      const path = incoming.url ?? "";
      received.push({ path, headers: incoming.headers, body });
      if (path === "/ok") answer.writeHead(204).end();
      else if (path === "/long") answer.writeHead(200).end("x".repeat(5_000));
      else if (path === "/busy") answer.writeHead(429, { "retry-after": "30" }).end("slow down");
      else if (path === "/moved") answer.writeHead(302, { location: `http://hooks.example.com:${port}/elsewhere` }).end();
      else if (path === "/nul") answer.writeHead(500).end("bad\u0000\u0007answer\nend");
      else if (path === "/dribble") {
        // Its headers a byte at a time: never idle for long, never done.
        const head = "HTTP/1.1 200 OK\r\nx-slow: ";
        let n = 0;
        const timer = setInterval(() => {
          if (incoming.socket.destroyed) return clearInterval(timer);
          incoming.socket.write(n < head.length ? (head[n] as string) : "a");
          n += 1;
        }, 20);
      } else if (path === "/never") return;
      else answer.writeHead(500).end("broken");
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
});

/** A lookup that leads every name to this machine, for the test only. */
const here: LookupFunction = (_hostname, options, callback) => {
  const reply = callback as unknown as (error: Error | null, address: string | { address: string; family: number }[], family?: number) => void;
  if ((options as { all?: boolean }).all === true) reply(null, [{ address: "127.0.0.1", family: 4 }]);
  else reply(null, "127.0.0.1", 4);
};
const send = httpsTransport({ request: request as unknown as typeof httpsRequest, lookup: here, agent: new Agent() });
const webhook = (path: string, timeoutMs = 5_000): WebhookRequest => ({
  url: `http://hooks.example.com:${port}${path}`,
  headers: { "content-type": "application/json", "webhook-id": "msg_1" },
  body: '{"type":"deal.funded"}',
  timeoutMs,
});

describe("sending one webhook", () => {
  it("sends the body as signed, with its headers, to where the name leads, and says how it was answered", async () => {
    expect(await send(webhook("/ok"))).toEqual({ status: 204, excerpt: "", retryAfterMs: null });
    const last = received.at(-1);
    expect(last?.body).toBe('{"type":"deal.funded"}');
    expect(last?.headers["webhook-id"]).toBe("msg_1");
    expect(last?.headers["content-length"]).toBe("22");
    expect(last?.headers["host"]).toBe(`hooks.example.com:${port}`);
  });

  it("keeps only the first 1,024 characters of an answer, never its control characters, and its wish to be tried later", async () => {
    const long = await send(webhook("/long"));
    expect("status" in long && [long.status, long.excerpt.length]).toEqual([200, 1_024]);
    expect(await send(webhook("/busy"))).toEqual({ status: 429, excerpt: "slow down", retryAfterMs: 30_000 });
    expect(await send(webhook("/nul"))).toEqual({ status: 500, excerpt: "badanswer\nend", retryAfterMs: null });
  });

  it("never follows a redirect", async () => {
    expect(await send(webhook("/moved"))).toMatchObject({ status: 302 });
    expect(received.some((r) => r.path === "/elsewhere")).toBe(false);
  });

  it("gives up at its deadline however the other side answers, slowly or not at all, and says when nothing answers", async () => {
    const started = Date.now();
    expect(await send(webhook("/dribble", 500))).toEqual({ error: "TIMEOUT" });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(await send(webhook("/never", 200))).toEqual({ error: "TIMEOUT" });
    expect(await send({ ...webhook("/ok"), url: "http://127.0.0.1:1/ok" })).toEqual({ error: "CONNECTION" });
  });

  it("connects only where every address of the name is public", async () => {
    const toInside = httpsTransport({
      request: request as unknown as typeof httpsRequest,
      lookup: publicLookup((_host, _options, callback) => callback(null, [{ address: "10.0.0.7", family: 4 }])),
      agent: new Agent(),
    });
    expect(await toInside(webhook("/ok"))).toEqual({ error: "NOT_PUBLIC" });

    const answers: unknown[][] = [];
    const record = (...args: unknown[]) => answers.push(args);
    const resolving = (found: { address: string; family: number }[] | Error) =>
      publicLookup((_host, _options, callback) => (found instanceof Error ? callback(found, []) : callback(null, found)));
    const outside = [{ address: "93.184.215.14", family: 4 }];
    resolving(outside)("hooks.example.com", { all: true }, record as never);
    resolving(outside)("hooks.example.com", {}, record as never);
    resolving([...outside, { address: "127.0.0.1", family: 4 }])("hooks.example.com", {}, record as never);
    resolving([])("hooks.example.com", {}, record as never);
    resolving(new Error("ENOTFOUND"))("hooks.example.com", {}, record as never);
    expect(answers.map((a) => (a[0] instanceof Error ? a[0].message : a.slice(1)))).toEqual([
      [outside],
      ["93.184.215.14", 4],
      "NOT_PUBLIC",
      "NOT_PUBLIC",
      "NOT_PUBLIC",
    ]);
  });
});

describe("what is kept of an answer", () => {
  it("is printable text, tabs and line breaks, at most 1,024 characters", () => {
    expect(cleanExcerpt("a\u0000b\u0001c\td\r\ne\u007f")).toBe("abc\td\r\ne");
    expect(cleanExcerpt("x".repeat(2_000))).toHaveLength(1_024);
  });
});

describe("a receiver's wish to be tried later", () => {
  it("is read in seconds or as a date, and at most a day", () => {
    const now = Date.UTC(2026, 11, 3, 12);
    expect(retryAfterMs("120", now)).toBe(120_000);
    expect(retryAfterMs(new Date(now + 60_000).toUTCString(), now)).toBe(60_000);
    expect(retryAfterMs("999999", now)).toBe(24 * 3_600_000);
    for (const value of [undefined, "", "soon", "0", new Date(now - 60_000).toUTCString()]) expect(retryAfterMs(value, now), String(value)).toBeNull();
  });
});
