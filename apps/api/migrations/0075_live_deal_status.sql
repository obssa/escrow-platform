-- Live deal status (ADR 0010): when a deal changes, the database says which one, and each API process tells the pages
-- it has open for it, which then read the deal again. `pg_notify` is sent when the transaction commits, and never for
-- one rolled back, so a page is never told of a change that did not happen. Notices that are the same within one
-- transaction are sent once. Only the deal's id is sent: nothing about it, and nothing about anyone.
--
-- What a person sees on the deal page changes when: its state; its terms, confirmations and acceptances; its events;
-- a payment, a payout or a refund starts or changes state, or a payout is held or released by staff; a cancellation is
-- asked or answered; a dispute opens, changes, or gets an offer or an appeal. Updates that change none of the columns
-- named here (a poll noting when it last asked the provider, for example) say nothing.

-- Arguments: the column holding the deal's id, or the parent's id; the parent table to read the deal from, or ''; then
-- the columns whose change is worth telling, for an update.
CREATE FUNCTION app.tell_deal_changed() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  found text := to_jsonb(NEW) ->> TG_ARGV[0];
  changed boolean := TG_OP = 'INSERT';
BEGIN
  IF NOT changed THEN
    FOR i IN 2 .. TG_NARGS - 1 LOOP
      IF (to_jsonb(OLD) -> TG_ARGV[i]) IS DISTINCT FROM (to_jsonb(NEW) -> TG_ARGV[i]) THEN
        changed := true;
      END IF;
    END LOOP;
  END IF;
  IF NOT changed THEN
    RETURN NULL;
  END IF;
  IF TG_ARGV[1] <> '' AND found IS NOT NULL THEN
    EXECUTE format('SELECT deal_id::text FROM app.%I WHERE id = $1', TG_ARGV[1]) INTO found USING found::uuid;
  END IF;
  IF found IS NOT NULL THEN
    PERFORM pg_notify('deal_changed', found);
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER live AFTER UPDATE OF state ON app.deals FOR EACH ROW EXECUTE FUNCTION app.tell_deal_changed('id', '', 'state');
CREATE TRIGGER live AFTER INSERT ON app.deal_terms FOR EACH ROW EXECUTE FUNCTION app.tell_deal_changed('deal_id', '');
CREATE TRIGGER live AFTER INSERT ON app.agreement_evidence FOR EACH ROW EXECUTE FUNCTION app.tell_deal_changed('deal_id', '');
CREATE TRIGGER live AFTER INSERT ON app.deal_events FOR EACH ROW EXECUTE FUNCTION app.tell_deal_changed('deal_id', '');
CREATE TRIGGER live AFTER INSERT OR UPDATE OF state ON app.payments FOR EACH ROW EXECUTE FUNCTION app.tell_deal_changed('deal_id', '', 'state');
CREATE TRIGGER live AFTER INSERT OR UPDATE OF state, hold, attention ON app.payouts
  FOR EACH ROW EXECUTE FUNCTION app.tell_deal_changed('deal_id', '', 'state', 'hold', 'attention');
CREATE TRIGGER live AFTER INSERT OR UPDATE OF state, hold ON app.refunds FOR EACH ROW EXECUTE FUNCTION app.tell_deal_changed('deal_id', '', 'state', 'hold');
CREATE TRIGGER live AFTER INSERT OR UPDATE OF state ON app.cancel_requests FOR EACH ROW EXECUTE FUNCTION app.tell_deal_changed('deal_id', '', 'state');
CREATE TRIGGER live AFTER INSERT OR UPDATE OF state ON app.disputes FOR EACH ROW EXECUTE FUNCTION app.tell_deal_changed('deal_id', '', 'state');
CREATE TRIGGER live AFTER INSERT ON app.dispute_events FOR EACH ROW EXECUTE FUNCTION app.tell_deal_changed('dispute_id', 'disputes');
CREATE TRIGGER live AFTER INSERT OR UPDATE OF state ON app.dispute_offers FOR EACH ROW EXECUTE FUNCTION app.tell_deal_changed('dispute_id', 'disputes', 'state');
CREATE TRIGGER live AFTER INSERT ON app.dispute_appeals FOR EACH ROW EXECUTE FUNCTION app.tell_deal_changed('dispute_id', 'disputes');
