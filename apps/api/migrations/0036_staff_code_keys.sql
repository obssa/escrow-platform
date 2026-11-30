-- Fixes from the review of #79 (docs/money-review.md, thirty-seventh review).
--
-- 1. Which accounts key made a link's confirmation code, as a short fingerprint (like a PIN's): a link whose key is no
--    longer configured is refused as no longer valid, never counted as wrong codes, and the service says at start-up
--    how many links still need the previous key.
-- 2. The links migration 0035 revoked are recorded, as every revocation is.

ALTER TABLE app.staff_invites ADD COLUMN code_key text CHECK (code_key ~ '^[0-9a-f]{16}$');

INSERT INTO app.staff_events (mode, staff_id, event, by_staff, change_id, at)
SELECT s.mode, i.staff_id, 'invite_revoked', 'system', i.change_id, i.revoked_at
  FROM app.staff_invites i JOIN app.staff s ON s.id = i.staff_id
 WHERE i.code_hash IS NOT NULL AND i.revoked_at IS NOT NULL AND i.used_at IS NULL
   AND NOT EXISTS (
     SELECT 1 FROM app.staff_events e WHERE e.event = 'invite_revoked' AND e.staff_id = i.staff_id AND e.change_id IS NOT DISTINCT FROM i.change_id
   );
