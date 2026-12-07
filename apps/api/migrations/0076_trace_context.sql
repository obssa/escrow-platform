-- Traces (ADR 0012): the W3C trace context a message or callback was stored in, so the worker's handling of it
-- continues that trace. Only ids the service made and a sampled flag: never anything a person or provider wrote.
-- Old rows have none, and their handling starts a trace of its own.

ALTER TABLE app.outbox ADD COLUMN trace text CHECK (trace ~ '^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$');
ALTER TABLE app.inbox ADD COLUMN trace text CHECK (trace ~ '^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$');
