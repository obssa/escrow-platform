-- The handover code for in-person delivery. See docs/03-domain-and-money.md, section 7.
--
-- The buyer asks for a 6-digit code when they meet the seller and gives it only once they have the item and are
-- satisfied; the seller enters it. Only a keyed hash of the code is kept (HMAC-SHA-256 with a server secret held
-- outside the database), so a copy of the database does not give the code away: a plain hash of one million possible
-- codes would be undone in seconds. Asking again replaces the code. Five wrong tries lock it and both people are told.

CREATE TABLE app.handover_codes (
  deal_id uuid PRIMARY KEY REFERENCES app.deals (id),
  code_hash text NOT NULL CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  issued_at timestamptz NOT NULL,
  -- How many codes the buyer has asked for. Each new one replaces the last.
  issued_count integer NOT NULL CHECK (issued_count >= 1),
  -- Wrong tries against the current code, and when it was locked by too many.
  failed_attempts integer NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  locked_at timestamptz,
  used_at timestamptz
);

GRANT SELECT, INSERT, UPDATE ON app.handover_codes TO escrow_app;
