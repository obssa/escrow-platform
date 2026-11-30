-- Fix from the review of #80 (docs/money-review.md, thirty-eighth review): links whose code was hashed before codes were
-- bound to their link (no key recorded) can be opened by no key. They are revoked and recorded, so nobody types a right
-- code that counts as wrong. Do not run versions before and after this side by side.

WITH revoked AS (
  UPDATE app.staff_invites SET revoked_at = now()
   WHERE code_hash IS NOT NULL AND code_key IS NULL AND used_at IS NULL AND revoked_at IS NULL
  RETURNING staff_id, change_id, revoked_at
)
INSERT INTO app.staff_events (mode, staff_id, event, by_staff, change_id, at)
SELECT s.mode, r.staff_id, 'invite_revoked', 'system', r.change_id, r.revoked_at FROM revoked r JOIN app.staff s ON s.id = r.staff_id;
