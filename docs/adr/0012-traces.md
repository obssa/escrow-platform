# ADR 0012: Traces (R6)

Date: 7 Dec 2026 · Status: accepted

docs/02, section 11, plans OpenTelemetry traces: "A trace follows a deal from the API call through the worker to the
provider and back." The measurements (#173) and the logs exist; traces did not. This records how they are made.

## 1. Written by hand, in OpenTelemetry's formats

| Option                                        | For                                              | Against                                                                                                                                                       |
| --------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OpenTelemetry's Node SDK and instrumentations | Traces every library call without code           | Dozens of packages; the instrumentations and the OTLP exporters are versioned 0.x, which CLAUDE.md does not allow on a money path; they patch `pg` and `http` |
| Written by hand (chosen)                      | No new dependency; only what is chosen is traced | Each place traced is code; libraries' own internals are not traced                                                                                            |

The measurements were written by hand for the same reason. The formats are OpenTelemetry's, so any collector reads
them: the context is W3C trace context (`traceparent`), and spans are sent in OTLP over HTTP as JSON to
`{OTEL_EXPORTER_OTLP_ENDPOINT}/v1/traces` **[Verify]** (OTLP specification 1.12.0, "OTLP/HTTP" and "JSON Protobuf
Encoding": ids as hex, 64-bit numbers as decimal text, kinds and statuses as numbers, success is `200 OK`; W3C Trace
Context, section 3.2; read 7 Dec 2026). `platform/tracing.ts`.

## 2. What is traced

- **Each API request** (not the live streams, which last minutes, nor `/healthz` and `/readyz`, which are asked every
  few seconds): a server span named by the method and the route's pattern (`POST /v1/deals/:id/accept`), never the
  address called; its status, and a refusal's code. A refusal is an answer, not a failure, unless its status says the
  service failed (5xx, such as `PROVIDER_UNAVAILABLE`).
- **Each provider call** (`platform/traced-provider.ts`): a client span per call (`provider createTransfer`), with the
  provider's code and the answer's code (`ok`, `UNAVAILABLE`). Outside the circuit breaker, so a call it answers at once
  is traced too.
- **Each message the worker handles**: a consumer span (`outbox payout.send`, `inbox collection`), with its outcome.
  A failure is recorded inside the span, so its log line and the `worker.set_aside` alert it may raise carry the trace.
  The outbox and the inbox keep the `traceparent` they were stored in (migration 0076): the worker's span is a child of
  the API call that published the message, or of the provider's callback that brought it. So a payout is one trace from
  the buyer accepting to the transfer sent, and the provider's callback starts the trace of its settlement.

Not yet: the Telegram bot's sends, webhook deliveries, the database's own statements, the web apps. Each can be added
where it is called.

## 3. What a span may say

Only names from a fixed list (`AttributeName`): the method, the route's pattern, the status, the topic, the queue, the
provider and call, an outcome code, a deal's id (a random id the service made), and a failure's kind: its code, or its
class's name, never its message. Nothing a person typed, no amount, no account, no phone number. A test checks that a
failure's message never reaches a span.

A `traceparent` sent to the API is not read: anyone could send one, and choose which requests are traced. Every
request starts its own trace.

## 4. Sampling and sending

- A trace is kept or dropped whole, decided at its first span: `OTEL_TRACES_SAMPLER_ARG` of them (0 to 1, default 0.1).
  Its context travels either way, marked, so a worker never keeps half of a dropped trace.
- Finished spans wait in memory and are sent in batches of 512 every 5 seconds, one request at a time, each with 5
  seconds to answer. At most 4,096 spans wait or are being sent; one more is dropped. A span that does not fit, or a
  batch the collector does not take, is dropped and counted (`escrow_trace_spans_dropped_total`), never sent again: a
  collector that is slow or down costs no more memory and holds no request up. The answer's body is read away so its
  connection is used again. The log says `traces` once when sending starts failing and `traces_sent_again` once it
  works.
- At a stop, what is left is sent after the database connections are closed, for at most 3 seconds; then the rest is
  dropped and counted.
- Recording a span never changes what the work did: a span sink that throws loses the span, nothing else.
- Each log line written inside a kept trace carries its `trace_id`, so Grafana can go from a log line to its trace.
- Unset `OTEL_EXPORTER_OTLP_ENDPOINT`: nothing is traced, and the code runs as before.

## 5. The stored context

The `trace` columns (migration 0076) are nullable with no default and no check, so adding them changes only the
catalogue: no scan and no rewrite of the queues, under a 5-second lock timeout. Nothing checks the value as it is
written, because only the service writes it, from ids it made; the worker reads it through `parseTraceparent`, which
treats anything that is not a `traceparent` as none, so a bad value can never fail a message.

## 6. Not done

- No collector runs in the sandbox or CI: the tests check the format against the specification, and that a payout's
  trace runs from the API call through the worker to the provider. Tempo and its Grafana data source come with the
  servers.
- `OTEL_TRACES_SAMPLER` is not read: the sampler is always "a share of new traces, kept whole" (as
  `parentbased_traceidratio`), and `OTEL_TRACES_SAMPLER_ARG` is its share. Set but empty is unset (0.1).
- An API request's unexpected failure is logged by the server's error handler after its span has ended, so that log
  line carries no `trace_id`; the span is marked failed with the error's kind. The worker's failures do carry it.
