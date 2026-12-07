import { afterEach, describe, expect, it } from "vitest";
import {
  annotate,
  type FinishedSpan,
  failSpan,
  inSpan,
  otlpBody,
  otlpExporter,
  parseTraceparent,
  startTracing,
  stopTracing,
  traceId,
  traceparent,
} from "./tracing.js";

/** Traces (ADR 0012), with no collector: spans are kept in a list. */

const kept: FinishedSpan[] = [];
const sink = { add: (span: FinishedSpan) => void kept.push(span) };
afterEach(() => {
  stopTracing();
  kept.length = 0;
});

describe("trace context", () => {
  it("reads a W3C traceparent, and refuses anything else", () => {
    const id = "4bf92f3577b34da6a3ce929d0e0e4736";
    expect(parseTraceparent(`00-${id}-00f067aa0ba902b7-01`)).toEqual({ traceId: id, spanId: "00f067aa0ba902b7", sampled: true });
    expect(parseTraceparent(`00-${id}-00f067aa0ba902b7-00`)?.sampled).toBe(false);
    for (const wrong of [
      null,
      undefined,
      "",
      `01-${id}-00f067aa0ba902b7-01`,
      `00-${"0".repeat(32)}-00f067aa0ba902b7-01`,
      `00-${id}-${"0".repeat(16)}-01`,
      `00-${id.toUpperCase()}-00f067aa0ba902b7-01`,
      `00-${id}-00f067aa0ba902b7-01-extra`,
    ])
      expect(parseTraceparent(wrong)).toBeNull();
  });

  it("records nothing and changes nothing while off", async () => {
    expect(await inSpan("work", "internal", {}, async () => traceparent())).toBeNull();
    expect(traceId()).toBeNull();
    annotate({ "escrow.outcome": "nothing" });
    expect(kept).toEqual([]);
  });

  it("nests spans in one trace, carries it on as a traceparent, and records a failure by its kind only", async () => {
    startTracing(sink, 1);
    let carried: string | null = null;
    await inSpan("POST /v1/deals/:id/accept", "server", { "http.route": "/v1/deals/:id/accept" }, async () => {
      annotate({ "escrow.deal_id": "0193e000-0000-7000-8000-000000000001" });
      await inSpan("provider createTransfer", "client", { "escrow.call": "createTransfer" }, async () => {
        carried = traceparent();
      });
      await expect(
        inSpan("fails", "internal", {}, () => Promise.reject(Object.assign(new Error("the buyer's account 1000123 is closed"), { code: "ACCOUNT_CLOSED" }))),
      ).rejects.toThrow("is closed");
      await expect(inSpan("throws", "internal", {}, () => Promise.reject(new TypeError("no")))).rejects.toThrow(TypeError);
      await expect(inSpan("odd", "internal", {}, () => Promise.reject("a string"))).rejects.toBe("a string");
      await expect(inSpan("long code", "internal", {}, () => Promise.reject({ code: `x${"y".repeat(80)}` }))).rejects.toBeDefined();
    });
    const [child, failing, thrown, odd, long, root] = kept as [FinishedSpan, FinishedSpan, FinishedSpan, FinishedSpan, FinishedSpan, FinishedSpan];
    expect(root).toMatchObject({ parentSpanId: null, kind: "server", failed: false });
    expect(root.attributes).toEqual({ "http.route": "/v1/deals/:id/accept", "escrow.deal_id": "0193e000-0000-7000-8000-000000000001" });
    expect(kept.every((span) => span.traceId === root.traceId)).toBe(true);
    expect([child.parentSpanId, failing.parentSpanId]).toEqual([root.spanId, root.spanId]);
    expect(carried).toBe(`00-${root.traceId}-${child.spanId}-01`);
    expect([failing.failed, failing.attributes["error.type"]]).toEqual([true, "ACCOUNT_CLOSED"]);
    expect([thrown.attributes["error.type"], odd.attributes["error.type"], long.attributes["error.type"]]).toEqual(["TypeError", "string", "object"]);
    expect(JSON.stringify(kept)).not.toContain("1000123");
    expect(BigInt(root.end)).toBeGreaterThanOrEqual(BigInt(child.end));
    expect(BigInt(root.start)).toBeGreaterThan(BigInt(Date.now() - 60_000) * 1_000_000n);
  });

  it("records a failure handled inside a span, never a name that is not a plain word, and loses only the span when its sink throws", async () => {
    startTracing(sink, 1);
    const weird = Object.assign(new Error("x"), { name: "Error: the buyer's account 1000123" });
    await expect(inSpan("weird", "internal", {}, () => Promise.reject(weird))).rejects.toBe(weird);
    // Handled inside: the span is failed, the work's answer stands; the first failure's kind is the one kept.
    const answer = await inSpan("handled", "consumer", {}, async () => {
      failSpan(Object.assign(new Error("no"), { code: "UNAVAILABLE" }));
      failSpan(new RangeError("later"));
      return "failed";
    });
    failSpan(new Error("outside any span: nothing happens"));
    expect(answer).toBe("failed");
    expect(kept.map((span) => [span.name, span.failed, span.attributes["error.type"]])).toEqual([
      ["weird", true, "Error"],
      ["handled", true, "UNAVAILABLE"],
    ]);
    // A sink that throws never changes what the work did.
    startTracing(
      {
        add: () => {
          throw new Error("full");
        },
      },
      1,
    );
    expect(await inSpan("money step", "consumer", {}, async () => "done")).toBe("done");
  });

  it("continues a stored trace as its child, keeps or drops a trace as a whole, and starts a new one from a bad parent", async () => {
    startTracing(sink, 0.5, () => 0.9);
    // Not drawn: the whole trace is dropped, but its context still travels, marked so.
    const dropped = await inSpan("API", "server", {}, async () => {
      expect(traceId()).toBeNull();
      return inSpan("inner", "internal", {}, async () => traceparent());
    });
    expect([kept.length, parseTraceparent(dropped)?.sampled]).toEqual([0, false]);
    await inSpan("worker", "consumer", {}, async () => undefined, dropped);
    expect(kept).toEqual([]);

    // A stored trace that was kept is continued, whatever this process would draw.
    const stored = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    await inSpan(
      "outbox payout.send",
      "consumer",
      { "messaging.destination.name": "payout.send" },
      async () => {
        expect(traceId()).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
      },
      stored,
    );
    expect(kept[0]).toMatchObject({ traceId: "4bf92f3577b34da6a3ce929d0e0e4736", parentSpanId: "00f067aa0ba902b7" });

    // None stored, or not one: a trace of its own, drawn as any other.
    startTracing(sink, 0.5, () => 0.1);
    await inSpan("old row", "consumer", {}, async () => undefined, null);
    await inSpan("bad row", "consumer", {}, async () => undefined, "garbage");
    expect(kept.slice(1).map((span) => span.parentSpanId)).toEqual([null, null]);
  });
});

describe("sending spans", () => {
  const span = (n: number): FinishedSpan => ({
    traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    spanId: n.toString(16).padStart(16, "0"),
    parentSpanId: n === 1 ? null : "0000000000000001",
    name: `span ${n}`,
    kind: n === 1 ? "server" : "client",
    start: "1765100000000000000",
    end: "1765100000500000000",
    attributes: { "http.route": "/v1/deals", "http.response.status_code": 201.7 },
    failed: n === 3,
  });

  it("writes OTLP's JSON: ids in hex, times and whole numbers as text, kinds and statuses as numbers", () => {
    expect(otlpBody("escrow-api", [span(1), span(3)])).toEqual({
      resourceSpans: [
        {
          resource: { attributes: [{ key: "service.name", value: { stringValue: "escrow-api" } }] },
          scopeSpans: [
            {
              scope: { name: "escrow" },
              spans: [
                {
                  traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
                  spanId: "0000000000000001",
                  name: "span 1",
                  kind: 2,
                  startTimeUnixNano: "1765100000000000000",
                  endTimeUnixNano: "1765100000500000000",
                  attributes: [
                    { key: "http.route", value: { stringValue: "/v1/deals" } },
                    { key: "http.response.status_code", value: { intValue: "201" } },
                  ],
                  status: { code: 0 },
                },
                expect.objectContaining({ spanId: "0000000000000003", parentSpanId: "0000000000000001", kind: 3, status: { code: 2 } }),
              ],
            },
          ],
        },
      ],
    });
  });

  it("sends in batches, in order, drops what does not fit or is not taken, and says so once until it works again", async () => {
    const posts: { url: string; spans: number }[] = [];
    let answer = 200;
    const dropped: [number, string][] = [];
    const logged: string[] = [];
    const exporter = otlpExporter({
      endpoint: "http://collector:4318/",
      service: "escrow-api",
      batch: 2,
      most: 3,
      everyMs: 60_000,
      send: async (url, init) => {
        posts.push({ url: String(url), spans: (JSON.parse(String(init?.body)).resourceSpans[0].scopeSpans[0].spans as unknown[]).length });
        if (answer === 0) throw new Error("connect ECONNREFUSED");
        return new Response(null, { status: answer });
      },
      dropped: (count, why) => void dropped.push([count, why]),
      log: {
        info: (event) => void logged.push(event),
        error: (where, error) => void logged.push(`${where}: ${(error as { code?: string }).code ?? String(error)}`),
      },
    });
    // A full batch goes at once; the rest waits for the next send.
    exporter.add(span(1));
    exporter.add(span(2));
    exporter.add(span(3));
    await exporter.flush();
    expect(posts).toEqual([
      { url: "http://collector:4318/v1/traces", spans: 2 },
      { url: "http://collector:4318/v1/traces", spans: 1 },
    ]);

    // The collector refuses, then cannot be reached: both batches dropped and counted, said once.
    answer = 503;
    exporter.add(span(4));
    await exporter.flush();
    answer = 0;
    exporter.add(span(5));
    await exporter.flush();
    expect(dropped).toEqual([
      [1, "failed"],
      [1, "failed"],
    ]);
    expect(logged).toEqual(["traces: HTTP_503"]);

    // Back: said once. More than may wait: dropped and counted, never held.
    answer = 200;
    exporter.add(span(6));
    await exporter.flush();
    expect(logged).toEqual(["traces: HTTP_503", "traces_sent_again"]);
    const slow = otlpExporter({
      endpoint: "http://collector:4318",
      service: "escrow-api",
      batch: 10,
      most: 2,
      everyMs: 60_000,
      send: async () => new Response(null),
      dropped: (count, why) => void dropped.push([count, why]),
    });
    for (const n of [1, 2, 3, 4]) slow.add(span(n));
    expect(dropped.slice(2)).toEqual([
      [1, "full"],
      [1, "full"],
    ]);
    await slow.close();
    await exporter.close();
  });

  it("holds no more than it may while the collector hangs, and stops in time however long it hangs", async () => {
    const dropped: [number, string][] = [];
    const sent: number[] = [];
    let started = 0;
    const hanging = otlpExporter({
      endpoint: "http://collector:4318",
      service: "escrow-api",
      batch: 2,
      most: 3,
      everyMs: 60_000,
      closeMs: 50,
      // Answers only when told to stop: a collector that takes the connection and never replies.
      send: (_url, init) => {
        started += 1;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
      },
      dropped: (count, why) => void dropped.push([count, why]),
    });
    // Two go out and hang; the one being sent still counts, so only one more may wait, then each is dropped.
    for (const n of [1, 2, 3, 4, 5]) hanging.add(span(n));
    expect([started, dropped]).toEqual([
      1,
      [
        [1, "full"],
        [1, "full"],
      ],
    ]);
    const stopped = Date.now();
    await hanging.close();
    expect(Date.now() - stopped).toBeLessThan(2_000);
    // What was sending and what waited: abandoned and counted.
    expect(dropped.slice(2)).toEqual([
      [2, "failed"],
      [1, "failed"],
    ]);
    hanging.add(span(6));
    expect(dropped.at(-1)).toEqual([1, "full"]);

    // A collector that answers with a body: read away, and what waits at the close is sent.
    const answering = otlpExporter({
      endpoint: "http://collector:4318",
      service: "escrow-api",
      everyMs: 60_000,
      send: async (_url, init) => {
        sent.push((JSON.parse(String(init?.body)).resourceSpans[0].scopeSpans[0].spans as unknown[]).length);
        return new Response('{"partialSuccess":{}}');
      },
      log: {
        info: () => {
          throw new Error("a log that throws");
        },
        error: () => {
          throw new Error("a log that throws");
        },
      },
    });
    answering.add(span(1));
    answering.add(span(2));
    await answering.close();
    expect(sent).toEqual([2]);
  });

  it("sends by itself every few seconds", async () => {
    let posted = 0;
    const exporter = otlpExporter({
      endpoint: "http://collector:4318",
      service: "escrow-api",
      everyMs: 10,
      send: async () => {
        posted += 1;
        return new Response(null);
      },
    });
    exporter.add(span(1));
    const deadline = Date.now() + 2_000;
    while (posted === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(posted).toBe(1);
    await exporter.close();
  });
});
