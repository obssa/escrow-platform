-- An organisation's webhook endpoints (R4 step 4; docs/adr/0007-developer-platform.md, section 3). Each is an https
-- address the organisation registers, with the events it wants and its own signing secret. The secret is needed again
-- to sign every message, so it is kept sealed (AES-256-GCM, with a key the service holds outside the database), never
-- in the clear; while it is rotated, the one before it signs too, for a day.

CREATE TABLE app.webhook_endpoints (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  organisation_id uuid NOT NULL REFERENCES app.organisations (id),
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  url text NOT NULL CHECK (url ~ '^https://' AND length(url) <= 500),
  events text[] NOT NULL CHECK (
    cardinality(events) BETWEEN 1 AND 10
    AND events <@ ARRAY[
      'deal.agreed', 'deal.funded', 'deal.delivered', 'deal.released', 'deal.cancelled', 'deal.disputed',
      'deal.dispute_decided', 'payout.sent', 'payout.paid', 'refund.paid'
    ]::text[]
  ),
  secret_sealed text NOT NULL CHECK (length(secret_sealed) BETWEEN 1 AND 500),
  previous_sealed text CHECK (length(previous_sealed) BETWEEN 1 AND 500),
  previous_until timestamptz,
  made_by text NOT NULL CHECK (length(made_by) BETWEEN 1 AND 100),
  made_at timestamptz NOT NULL,
  api_key_id uuid DEFAULT app.acting_key() REFERENCES app.api_keys (id),
  secret_rotated_at timestamptz,
  disabled_by text CHECK (length(disabled_by) BETWEEN 1 AND 100),
  disabled_at timestamptz,
  -- Switched off by a member, or because the address answered 410 Gone (step 4b).
  disabled_reason text CHECK (disabled_reason IN ('by_member', 'gone')),
  CHECK ((previous_sealed IS NULL) = (previous_until IS NULL)),
  CHECK ((disabled_at IS NULL) = (disabled_reason IS NULL))
);
CREATE INDEX webhook_endpoints_organisation ON app.webhook_endpoints (organisation_id, made_at DESC);

-- Once switched off, an endpoint stays off: a new one is registered instead.
CREATE FUNCTION app.webhook_endpoints_keep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.disabled_at IS NOT NULL AND NEW.disabled_at IS DISTINCT FROM OLD.disabled_at THEN
    RAISE EXCEPTION 'a switched-off webhook endpoint stays off' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER webhook_endpoints_keep BEFORE UPDATE ON app.webhook_endpoints FOR EACH ROW EXECUTE FUNCTION app.webhook_endpoints_keep();

ALTER TABLE app.webhook_endpoints ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON app.webhook_endpoints
  USING (app.tenant() = '*' OR app.tenant() = organisation_id::text) WITH CHECK (app.tenant() = '*' OR app.tenant() = organisation_id::text);
GRANT SELECT, INSERT ON app.webhook_endpoints TO escrow_app;
GRANT UPDATE (secret_sealed, previous_sealed, previous_until, secret_rotated_at, disabled_by, disabled_at, disabled_reason) ON app.webhook_endpoints TO escrow_app;

-- The organisation's record says when an endpoint was registered, its secret rotated, or switched off.
ALTER TABLE app.organisation_events DROP CONSTRAINT organisation_events_event_check;
ALTER TABLE app.organisation_events ADD CONSTRAINT organisation_events_event_check
  CHECK (event IN ('created', 'invited', 'invite_revoked', 'joined', 'role_changed', 'removed', 'key_made', 'key_revoked',
                   'webhook_added', 'webhook_secret_rotated', 'webhook_disabled'));
ALTER TABLE app.organisation_events ADD COLUMN webhook_id uuid REFERENCES app.webhook_endpoints (id);
