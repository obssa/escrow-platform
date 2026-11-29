-- Fixes from the independent review of #22 (29 Nov 2026). See docs/money-review.md.
--
-- 1. Each time a worker takes a queued row it gets a new lease token. Finishing, retrying or setting the row
--    aside needs that token, so a worker whose lease ran out can no longer mark done (or set aside, with an
--    alert) a row that another worker has since taken.
ALTER TABLE app.outbox ADD COLUMN lease uuid;
ALTER TABLE app.inbox ADD COLUMN lease uuid;

-- 2. A payout or refund is sent by one worker at a time. The sender writes its own token and how long its
--    claim lasts before it calls the provider. Only the holder of the claim may book the transfer as failed,
--    so a slow worker cannot undo a send that another worker has made since. A claim that runs out (the worker
--    died) lets the next worker send again under the same reference.
ALTER TABLE app.payouts ADD COLUMN sender uuid, ADD COLUMN sender_until timestamptz;
ALTER TABLE app.refunds ADD COLUMN sender uuid, ADD COLUMN sender_until timestamptz;
