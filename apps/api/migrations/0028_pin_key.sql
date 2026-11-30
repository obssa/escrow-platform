-- Review of #65 and #66 (docs/money-review.md): which accounts key made each PIN, so a rotation can be seen through.
--
-- The PIN's Argon2 secret is the accounts' own key. When it is rotated, a PIN made with the old key is made again with
-- the new one the next time its owner signs in. Recording a short fingerprint of the key (never the key) shows how
-- many PINs still depend on the old one, so it is not dropped while they do. Null: made before this column.

ALTER TABLE app.accounts ADD COLUMN pin_key text CHECK (pin_key ~ '^[0-9a-f]{16}$');

GRANT UPDATE (pin_key) ON app.accounts TO escrow_app;
