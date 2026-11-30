-- Review of #64 (docs/money-review.md): the application may change only the columns it needs to, and forgets codes.
--
-- 0026 let the application update every column of the account tables. It never needs to change a phone number, a
-- mode, which account a device or session belongs to, or a token's hash, so it no longer can.

REVOKE UPDATE ON app.accounts, app.phone_codes, app.devices, app.sessions FROM escrow_app;

GRANT UPDATE (pin_hash, pin_salt, pin_failures, pin_locked_until, pin_blocked) ON app.accounts TO escrow_app;
GRANT UPDATE (tries, proof_hash, proven_at, used_at) ON app.phone_codes TO escrow_app;
GRANT UPDATE (last_used_at, revoked_at) ON app.devices TO escrow_app;
GRANT UPDATE (last_used_at, proven_at, ended_at, end_reason) ON app.sessions TO escrow_app;

-- Codes, and the phone numbers in them, are forgotten after 30 days (the worker's "forget_codes" step).
GRANT DELETE ON app.phone_codes TO escrow_app;
