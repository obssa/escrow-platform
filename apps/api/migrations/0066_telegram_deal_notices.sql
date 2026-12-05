-- Telling people of their deals in Telegram (R5 step 3; docs/adr/0008-telegram.md). When a deal moves, or its payout or
-- a refund is paid, a notice is queued in the outbox for each side whose Telegram is linked, in the same transaction as
-- the move, so none is missed and none is sent for a move that was undone. Not to the person who made the move. The
-- notice carries only who, what kind and which deal: the worker writes the words, and finds the chat when it sends, so
-- a person who unlinks in between is not written to.

CREATE FUNCTION app.queue_telegram(p_deal uuid, p_kind text, p_to text[], p_except text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  d record;
BEGIN
  SELECT buyer_id, seller_id, mode INTO d FROM app.deals WHERE id = p_deal;
  IF d.mode IS NULL THEN RETURN; END IF;
  INSERT INTO app.outbox (mode, topic, payload)
  SELECT d.mode, 'telegram.send', jsonb_build_object('personId', l.person_id, 'kind', p_kind, 'dealId', p_deal)
    FROM app.telegram_links l
   WHERE l.mode = d.mode AND l.unlinked_at IS NULL
     AND l.person_id <> p_except
     AND ((l.person_id = d.buyer_id AND 'buyer' = ANY (p_to)) OR (l.person_id = d.seller_id AND 'seller' = ANY (p_to)));
END $$;
REVOKE EXECUTE ON FUNCTION app.queue_telegram(uuid, text, text[], text) FROM PUBLIC;

CREATE FUNCTION app.telegram_from_deal() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  kind text;
BEGIN
  -- One notice for each move, the most telling kind first.
  kind := CASE
    -- A change of terms is told of by its new version (below), agreed or not.
    WHEN NEW.event = 'change_terms' THEN NULL
    WHEN NEW.to_state = NEW.from_state THEN NULL
    WHEN NEW.to_state = 'PROPOSED' THEN 'proposed'
    WHEN NEW.from_state = 'DISPUTED' THEN 'decided'
    WHEN NEW.to_state = 'AGREED' THEN 'agreed'
    WHEN NEW.to_state = 'ACTIVE' AND NEW.from_state = 'AGREED' THEN 'funded'
    WHEN NEW.to_state = 'DELIVERED' OR (NEW.to_state = 'INSPECTING' AND NEW.from_state <> 'DELIVERED') THEN 'delivered'
    WHEN NEW.to_state = 'DISPUTED' THEN 'disputed'
    WHEN NEW.to_state = 'ACCEPTED' THEN 'released'
    WHEN NEW.to_state = 'CANCELLED' THEN 'cancelled'
    WHEN NEW.to_state = 'EXPIRED' THEN 'expired'
  END;
  IF kind IS NOT NULL THEN
    PERFORM app.queue_telegram(NEW.deal_id, kind, ARRAY['buyer', 'seller'], NEW.actor_id);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER telegram AFTER INSERT ON app.deal_events FOR EACH ROW EXECUTE FUNCTION app.telegram_from_deal();

-- The money arriving: the seller is told of their payout, the buyer of their refund.
CREATE FUNCTION app.telegram_from_payout() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.to_state <> 'CONFIRMED' OR NEW.from_state = 'CONFIRMED' THEN RETURN NEW; END IF;
  PERFORM app.queue_telegram((SELECT deal_id FROM app.payouts WHERE id = NEW.payout_id), 'payout_paid', ARRAY['seller'], '');
  RETURN NEW;
END $$;
CREATE TRIGGER telegram AFTER INSERT ON app.payout_events FOR EACH ROW EXECUTE FUNCTION app.telegram_from_payout();

CREATE FUNCTION app.telegram_from_refund() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.to_state <> 'CONFIRMED' OR NEW.from_state = 'CONFIRMED' THEN RETURN NEW; END IF;
  PERFORM app.queue_telegram((SELECT deal_id FROM app.refunds WHERE id = NEW.refund_id), 'refund_paid', ARRAY['buyer'], '');
  RETURN NEW;
END $$;
CREATE TRIGGER telegram AFTER INSERT ON app.refund_events FOR EACH ROW EXECUTE FUNCTION app.telegram_from_refund();

-- New terms (a version after the first): the other side is told, whether the deal was agreed or only proposed. A
-- proposed deal records no move of its own for this.
CREATE FUNCTION app.telegram_from_terms() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.version = 1 THEN RETURN NEW; END IF;
  PERFORM app.queue_telegram(NEW.deal_id, 'changed', ARRAY[CASE NEW.proposed_by WHEN 'buyer' THEN 'seller' ELSE 'buyer' END], '');
  RETURN NEW;
END $$;
CREATE TRIGGER telegram AFTER INSERT ON app.deal_terms FOR EACH ROW EXECUTE FUNCTION app.telegram_from_terms();
