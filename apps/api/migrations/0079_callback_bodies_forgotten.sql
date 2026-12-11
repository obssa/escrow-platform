-- A provider's callback is kept as the exact bytes that arrived until it is handled, and 30 days after that, then
-- forgotten (security audit, Dec 2026, S6). Nothing reads the bytes once the callback is handled: the deal is moved
-- only by the provider's verify call, and the row keeps its reference, kind and times. The bytes can carry the payer's
-- name, phone number or email, which need not be kept for ever.
ALTER TABLE app.inbox ALTER COLUMN raw_body DROP NOT NULL;
-- Never before it is handled: a callback still waiting, or set aside for a person, keeps its bytes.
ALTER TABLE app.inbox ADD CONSTRAINT inbox_body_kept_until_done CHECK (raw_body IS NOT NULL OR done_at IS NOT NULL);

-- The worker's search for bodies to forget.
CREATE INDEX inbox_bodies_kept ON app.inbox (done_at) WHERE raw_body IS NOT NULL AND done_at IS NOT NULL;
