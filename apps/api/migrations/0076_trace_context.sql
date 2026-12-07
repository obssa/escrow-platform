-- Traces (ADR 0012): the W3C trace context a message or callback was stored in, so the worker's handling of it
-- continues that trace. Only ids the service made and a sampled flag: never anything a person or provider wrote.
-- Old rows have none, and their handling starts a trace of its own.
--
-- A nullable column with no default and no check: adding it changes only the catalogue, so it neither rewrites nor
-- scans the queues. The worker reads the value through parseTraceparent, which treats anything that is not a
-- traceparent as none, so a bad value can never fail a message. The inbox first, then the outbox, the order the worker
-- takes them in; and a short lock timeout, so a busy queue fails the migration rather than stopping its writers.

SET LOCAL lock_timeout = '5s';
ALTER TABLE app.inbox ADD COLUMN trace text;
ALTER TABLE app.outbox ADD COLUMN trace text;
