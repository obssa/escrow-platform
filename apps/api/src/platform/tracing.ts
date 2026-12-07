import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";

/**
 * Traces (ADR 0012): a deal followed from the API call through the worker to the provider and back (docs/02, section
 * 11). Written by hand, in OpenTelemetry's formats, with no new dependency: the context is W3C trace context
 * (`traceparent`), and finished spans are sent in OTLP over HTTP as JSON to a collector (Tempo, or an OpenTelemetry
 * collector in front of it).
 *
 * A span says what ran, for how long and whether it failed, by names from a fixed list (`AttributeName`): never a
 * value a person typed, never personal data. A failure is its kind only.
 *
 * Off unless configured: every function here then runs its work as it is and records nothing.
 */

export type SpanKind = "internal" | "server" | "client" | "consumer";

/** The only attributes a span may carry. Each value is a fixed word, a number, or an id the service made. */
export type AttributeName =
  | "http.request.method"
  | "http.route"
  | "http.response.status_code"
  | "messaging.destination.name"
  | "escrow.queue"
  | "escrow.provider"
  | "escrow.call"
  | "escrow.outcome"
  | "escrow.deal_id"
  | "error.type";
export type Attributes = Partial<Record<AttributeName, string | number>>;

export interface FinishedSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | null;
  readonly name: string;
  readonly kind: SpanKind;
  /** Nanoseconds since 1970, as text: they do not fit in a JavaScript number. */
  readonly start: string;
  readonly end: string;
  readonly attributes: Attributes;
  readonly failed: boolean;
}

/** Where finished spans go. */
export interface SpanSink {
  add(span: FinishedSpan): void;
}

interface Active {
  readonly traceId: string;
  readonly spanId: string;
  readonly sampled: boolean;
  readonly attributes: Attributes;
}

const store = new AsyncLocalStorage<Active>();
let sink: SpanSink | null = null;
let ratio = 0;
let random = Math.random;

/** Starts recording: each new trace is kept with probability `sampleRatio`, and its spans go to `to`. */
export function startTracing(to: SpanSink, sampleRatio: number, draw: () => number = Math.random): void {
  sink = to;
  ratio = sampleRatio;
  random = draw;
}

/** Stops recording. Work already running finishes without being recorded. */
export function stopTracing(): void {
  sink = null;
}

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ZERO_TRACE = "0".repeat(32);
const ZERO_SPAN = "0".repeat(16);

/** A W3C `traceparent`'s trace, parent span and whether it is sampled; null when it is not one. */
export function parseTraceparent(value: string | null | undefined): { traceId: string; spanId: string; sampled: boolean } | null {
  const found = TRACEPARENT.exec(value ?? "");
  if (found === null || found[1] === ZERO_TRACE || found[2] === ZERO_SPAN) return null;
  return { traceId: found[1] as string, spanId: found[2] as string, sampled: (Number.parseInt(found[3] as string, 16) & 1) === 1 };
}

/** The current span as a `traceparent`, to carry to work done later (the outbox); null outside any span. */
export function traceparent(): string | null {
  const active = store.getStore();
  return active === undefined ? null : `00-${active.traceId}-${active.spanId}-${active.sampled ? "01" : "00"}`;
}

/** The current trace's id when it is recorded, for the log line written inside it. */
export function traceId(): string | null {
  const active = store.getStore();
  return active?.sampled === true ? active.traceId : null;
}

/** Adds attributes to the current span, once they are known (a deal's id, an outcome). */
export function annotate(attributes: Attributes): void {
  const active = store.getStore();
  if (active !== undefined) Object.assign(active.attributes, attributes);
}

// Nanoseconds since 1970 from a clock that never goes back, anchored once to the wall clock.
const anchor = BigInt(Date.now()) * 1_000_000n - process.hrtime.bigint();
const nanos = (): string => (anchor + process.hrtime.bigint()).toString();

/**
 * Runs `work` in a span named `name`: a child of the current span, or of `parent` (a stored `traceparent`), or the first
 * of a new trace. The span ends when `work` settles, failed if it throws, and the throw goes on as it was.
 */
export async function inSpan<T>(name: string, kind: SpanKind, attributes: Attributes, work: () => Promise<T>, parent?: string | null): Promise<T> {
  const to = sink;
  if (to === null) return work();
  const outer = parent === undefined ? store.getStore() : (parseTraceparent(parent) ?? undefined);
  const active: Active = {
    traceId: outer?.traceId ?? randomBytes(16).toString("hex"),
    spanId: randomBytes(8).toString("hex"),
    // A trace is kept or not as a whole: decided at its first span.
    sampled: outer === undefined ? random() < ratio : outer.sampled,
    attributes: { ...attributes },
  };
  const start = nanos();
  let failed = false;
  try {
    return await store.run(active, work);
  } catch (error) {
    failed = true;
    active.attributes["error.type"] = errorType(error);
    throw error;
  } finally {
    if (active.sampled)
      to.add({
        traceId: active.traceId,
        spanId: active.spanId,
        parentSpanId: outer?.spanId ?? null,
        name,
        kind,
        start,
        end: nanos(),
        attributes: active.attributes,
        failed,
      });
  }
}

/** A failure by its kind only: its code when it has one, else its class's name. Never its message. */
function errorType(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(code)) return code;
  return error instanceof Error ? error.name : typeof error;
}

/* ---- Sending spans: OTLP over HTTP, as JSON ---- */

export interface ExportOptions {
  /** The collector's address, without `/v1/traces`. */
  readonly endpoint: string;
  readonly service: string;
  /** What the service does with its own measurements: how many spans were dropped, and why. */
  readonly dropped?: (count: number, why: "full" | "failed") => void;
  /** The first failure to send after a success, and the first success after failures. Never every one. */
  readonly log?: { info(event: string): void; error(where: string, error: unknown): void };
  readonly send?: typeof fetch;
  readonly everyMs?: number;
  readonly batch?: number;
  readonly most?: number;
  readonly timeoutMs?: number;
}

const KINDS: Readonly<Record<SpanKind, number>> = { internal: 1, server: 2, client: 3, consumer: 5 };

const value = (each: string | number): object => (typeof each === "number" ? { intValue: String(Math.trunc(each)) } : { stringValue: each });

/** One request's body: the spans, in OTLP's JSON form, ids as hex. */
export function otlpBody(service: string, spans: readonly FinishedSpan[]): object {
  return {
    resourceSpans: [
      {
        resource: { attributes: [{ key: "service.name", value: { stringValue: service } }] },
        scopeSpans: [
          {
            scope: { name: "escrow" },
            spans: spans.map((span) => ({
              traceId: span.traceId,
              spanId: span.spanId,
              ...(span.parentSpanId === null ? {} : { parentSpanId: span.parentSpanId }),
              name: span.name,
              kind: KINDS[span.kind],
              startTimeUnixNano: span.start,
              endTimeUnixNano: span.end,
              attributes: Object.entries(span.attributes).map(([key, each]) => ({ key, value: value(each as string | number) })),
              status: { code: span.failed ? 2 : 1 },
            })),
          },
        ],
      },
    ],
  };
}

export interface Exporter extends SpanSink {
  /** Sends what is waiting. */
  flush(): Promise<void>;
  /** Sends what is waiting, then stops. */
  close(): Promise<void>;
}

/**
 * Keeps finished spans and sends them in batches: every few seconds, or as soon as a batch is full. Never holds a request
 * up: at most `most` spans wait, and one more is dropped and counted; a batch the collector does not take is dropped
 * and counted, not sent again, so a collector that is down costs no memory.
 */
export function otlpExporter(options: ExportOptions): Exporter {
  const send = options.send ?? fetch;
  const batch = options.batch ?? 512;
  const most = options.most ?? 4_096;
  const url = `${options.endpoint.replace(/\/+$/, "")}/v1/traces`;
  const waiting: FinishedSpan[] = [];
  let sending: Promise<void> = Promise.resolve();
  let failing = false;

  const post = async (spans: readonly FinishedSpan[]): Promise<void> => {
    try {
      const answer = await send(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(otlpBody(options.service, spans)),
        signal: AbortSignal.timeout(options.timeoutMs ?? 5_000),
      });
      if (!answer.ok) throw Object.assign(new Error("the collector refused the spans"), { code: `HTTP_${answer.status}` });
      if (failing) options.log?.info("traces_sent_again");
      failing = false;
    } catch (error) {
      options.dropped?.(spans.length, "failed");
      if (!failing) options.log?.error("traces", error);
      failing = true;
    }
  };
  // One request at a time, in order.
  const flush = (): Promise<void> => {
    while (waiting.length > 0) {
      const spans = waiting.splice(0, batch);
      sending = sending.then(() => post(spans));
    }
    return sending;
  };
  const timer = setInterval(() => void flush(), options.everyMs ?? 5_000);
  timer.unref();

  return {
    add(span) {
      if (waiting.length >= most) {
        options.dropped?.(1, "full");
        return;
      }
      waiting.push(span);
      if (waiting.length >= batch) void flush();
    },
    flush,
    async close() {
      clearInterval(timer);
      await flush();
    },
  };
}
