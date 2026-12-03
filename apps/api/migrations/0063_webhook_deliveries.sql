-- Webhooks sent (R4 step 4; docs/adr/0007-developer-platform.md, section 3). When a deal of an organisation moves, or
-- its payout or a refund does, a delivery is queued for each of the organisation's endpoints that wants that event, in
-- the same transaction as the move itself, so none can be missed and none is sent for a move that was undone. The
-- worker sends them, signed as Standard Webhooks 1.0.0 says, retries on its schedule, and keeps every attempt.

CREATE TABLE app.webhook_deliveries (
  -- Also the message's id (`webhook-id: msg_<id>`), the same on every attempt, so the receiver can drop repeats.
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  organisation_id uuid NOT NULL REFERENCES app.organisations (id),
  endpoint_id uuid NOT NULL REFERENCES app.webhook_endpoints (id),
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  type text NOT NULL CHECK (length(type) BETWEEN 1 AND 40),
  deal_id uuid NOT NULL REFERENCES app.deals (id),
  -- The body, exactly as it is signed and sent each time: thin, ids and states only (ADR 0007, section 3).
  body text NOT NULL CHECK (length(body) <= 2000),
  made_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'delivered', 'failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_at timestamptz NOT NULL,
  claimed_until timestamptz,
  last_status integer,
  last_error text CHECK (length(last_error) <= 200),
  delivered_at timestamptz
);
CREATE INDEX webhook_deliveries_due ON app.webhook_deliveries (next_at) WHERE state = 'pending';
CREATE INDEX webhook_deliveries_endpoint ON app.webhook_deliveries (endpoint_id, made_at DESC);

CREATE TABLE app.webhook_attempts (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  delivery_id uuid NOT NULL REFERENCES app.webhook_deliveries (id),
  organisation_id uuid NOT NULL REFERENCES app.organisations (id),
  n integer NOT NULL CHECK (n >= 1),
  at timestamptz NOT NULL,
  -- The HTTP status, or none when no answer came (`error` says why).
  status integer,
  duration_ms integer NOT NULL CHECK (duration_ms >= 0),
  error text CHECK (length(error) <= 200),
  -- At most the first 1,024 characters of the answer, for the organisation to see; never more.
  excerpt text CHECK (length(excerpt) <= 1024)
);
CREATE INDEX webhook_attempts_delivery ON app.webhook_attempts (delivery_id, n);
CREATE TRIGGER webhook_attempts_only_added BEFORE UPDATE OR DELETE ON app.webhook_attempts FOR EACH ROW EXECUTE FUNCTION audit.refuse_change();

ALTER TABLE app.webhook_deliveries ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON app.webhook_deliveries
  USING (app.tenant() = '*' OR app.tenant() = organisation_id::text) WITH CHECK (app.tenant() = '*' OR app.tenant() = organisation_id::text);
ALTER TABLE app.webhook_attempts ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON app.webhook_attempts
  USING (app.tenant() = '*' OR app.tenant() = organisation_id::text) WITH CHECK (app.tenant() = '*' OR app.tenant() = organisation_id::text);
GRANT SELECT ON app.webhook_deliveries TO escrow_app;
GRANT UPDATE (state, attempts, next_at, claimed_until, last_status, last_error, delivered_at) ON app.webhook_deliveries TO escrow_app;
GRANT SELECT, INSERT ON app.webhook_attempts TO escrow_app;
-- Endpoints switched off by the address itself (410 Gone).
GRANT UPDATE (disabled_at, disabled_reason) ON app.webhook_endpoints TO escrow_app;

-- Queues a delivery for each endpoint of the deal's organisation that wants this event. As the table's owner: a move
-- made in a person's own transaction (a buyer paying) still tells the organisation.
CREATE FUNCTION app.queue_webhooks(p_deal uuid, p_types text[], p_data jsonb, p_at timestamptz) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  d record;
  t text;
BEGIN
  SELECT organisation_id, mode INTO d FROM app.deals WHERE id = p_deal;
  IF d.organisation_id IS NULL THEN RETURN; END IF;
  FOREACH t IN ARRAY p_types LOOP
    INSERT INTO app.webhook_deliveries (organisation_id, endpoint_id, mode, type, deal_id, body, made_at, next_at)
    SELECT d.organisation_id, e.id, d.mode, t, p_deal,
           jsonb_build_object('type', t, 'timestamp', to_char(p_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'data', p_data)::text,
           p_at, p_at
      FROM app.webhook_endpoints e
     WHERE e.organisation_id = d.organisation_id AND e.mode = d.mode AND e.disabled_at IS NULL AND t = ANY (e.events);
  END LOOP;
END $$;
REVOKE EXECUTE ON FUNCTION app.queue_webhooks(uuid, text[], jsonb, timestamptz) FROM PUBLIC;

CREATE FUNCTION app.webhooks_from_deal() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  types text[] := ARRAY[]::text[];
BEGIN
  IF NEW.to_state = NEW.from_state THEN RETURN NEW; END IF;
  IF NEW.to_state = 'AGREED' THEN types := array_append(types, 'deal.agreed'); END IF;
  IF NEW.to_state = 'ACTIVE' AND NEW.from_state = 'AGREED' THEN types := array_append(types, 'deal.funded'); END IF;
  IF NEW.to_state = 'DELIVERED' OR (NEW.to_state = 'INSPECTING' AND NEW.from_state <> 'DELIVERED') THEN types := array_append(types, 'deal.delivered'); END IF;
  IF NEW.from_state = 'DISPUTED' THEN types := array_append(types, 'deal.dispute_decided'); END IF;
  IF NEW.to_state = 'ACCEPTED' THEN types := array_append(types, 'deal.released'); END IF;
  IF NEW.to_state = 'CANCELLED' THEN types := array_append(types, 'deal.cancelled'); END IF;
  IF NEW.to_state = 'DISPUTED' THEN types := array_append(types, 'deal.disputed'); END IF;
  IF cardinality(types) > 0 THEN
    PERFORM app.queue_webhooks(NEW.deal_id, types, jsonb_build_object('dealId', NEW.deal_id, 'state', NEW.to_state), NEW.at);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER webhooks AFTER INSERT ON app.deal_events FOR EACH ROW EXECUTE FUNCTION app.webhooks_from_deal();

CREATE FUNCTION app.webhooks_from_payout() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  p record;
  t text;
BEGIN
  IF NEW.to_state = NEW.from_state THEN RETURN NEW; END IF;
  t := CASE NEW.to_state WHEN 'SUBMITTED' THEN 'payout.sent' WHEN 'CONFIRMED' THEN 'payout.paid' END;
  IF t IS NULL THEN RETURN NEW; END IF;
  SELECT deal_id, amount, currency INTO p FROM app.payouts WHERE id = NEW.payout_id;
  PERFORM app.queue_webhooks(p.deal_id, ARRAY[t],
    jsonb_build_object('dealId', p.deal_id, 'payoutId', NEW.payout_id, 'state', NEW.to_state, 'amount', jsonb_build_object('amount', p.amount::text, 'currency', p.currency)),
    NEW.at);
  RETURN NEW;
END $$;
CREATE TRIGGER webhooks AFTER INSERT ON app.payout_events FOR EACH ROW EXECUTE FUNCTION app.webhooks_from_payout();

CREATE FUNCTION app.webhooks_from_refund() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  r record;
BEGIN
  IF NEW.to_state <> 'CONFIRMED' OR NEW.from_state = 'CONFIRMED' THEN RETURN NEW; END IF;
  SELECT deal_id, amount, currency INTO r FROM app.refunds WHERE id = NEW.refund_id;
  PERFORM app.queue_webhooks(r.deal_id, ARRAY['refund.paid'],
    jsonb_build_object('dealId', r.deal_id, 'refundId', NEW.refund_id, 'state', NEW.to_state, 'amount', jsonb_build_object('amount', r.amount::text, 'currency', r.currency)),
    NEW.at);
  RETURN NEW;
END $$;
CREATE TRIGGER webhooks AFTER INSERT ON app.refund_events FOR EACH ROW EXECUTE FUNCTION app.webhooks_from_refund();
