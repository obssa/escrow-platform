-- A provider's callback is kept as the exact bytes that arrived until it is handled, and 30 days after that, then
-- forgotten (security audit, Dec 2026, S6). Nothing reads the bytes once the callback is handled: the deal is moved
-- only by the provider's verify call, and the row keeps its reference, kind and times. The bytes can carry the payer's
-- name, phone number or email, which need not be kept for ever.
--
-- The inbox grows with every callback: wait at most 5 s for it, as 0076 does, rather than hold up callbacks and the
-- worker behind a long lock queue.
SET LOCAL lock_timeout = '5s';

ALTER TABLE app.inbox ALTER COLUMN raw_body DROP NOT NULL;
-- Never before it is handled, and never while it is set aside for a person (set aside is also done, with dead_at): a
-- person may send it round again (review of #200). Not validated: every row so far has its bytes, as the column was
-- NOT NULL, and checking that would read the whole table under the lock. New and changed rows are checked.
ALTER TABLE app.inbox ADD CONSTRAINT inbox_body_kept_until_done
  CHECK (raw_body IS NOT NULL OR (done_at IS NOT NULL AND dead_at IS NULL)) NOT VALID;

-- The worker's search for bodies to forget.
CREATE INDEX inbox_bodies_kept ON app.inbox (done_at) WHERE raw_body IS NOT NULL AND done_at IS NOT NULL AND dead_at IS NULL;
