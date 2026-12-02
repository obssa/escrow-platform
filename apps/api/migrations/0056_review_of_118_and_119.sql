-- Fixes from the fifty-eighth independent review (of #118 and #119).

-- A link's places are taken by its deals that are still going: one cancelled or expired before it was paid gives its
-- place back (ADR 0006, section 3: places are not held by deals nobody pays). They are counted under the link's row lock
-- when a deal is made (deals/link-deal-flow.ts), so `deals_made` is only how many were ever made, and may pass the limit.
ALTER TABLE app.payment_links DROP CONSTRAINT payment_links_within_limit;
CREATE INDEX deals_payment_link_going ON app.deals (payment_link_id, buyer_id) WHERE payment_link_id IS NOT NULL AND state NOT IN ('CANCELLED', 'EXPIRED');

-- What the organisation accepted it would receive from each deal, under the rules when the version was made. A deal is
-- not made from a version for less: someone in the organisation confirms the link again first. Versions made before
-- this have none, so they wait for that too.
ALTER TABLE app.payment_link_versions ADD COLUMN seller_receives bigint CHECK (seller_receives >= 0);

-- A version belongs to its link's own organisation, kept by the database and not only by the code: a foreign key is
-- checked without row-level security, so without this a version could name another organisation's link.
ALTER TABLE app.payment_links ADD CONSTRAINT payment_links_of_organisation UNIQUE (id, organisation_id);
ALTER TABLE app.payment_link_versions ADD CONSTRAINT payment_link_versions_link_organisation
  FOREIGN KEY (link_id, organisation_id) REFERENCES app.payment_links (id, organisation_id);

-- The seller's acceptance of a deal made from a link is the link version's: when it was made, by whom, of which terms.
ALTER TABLE app.agreement_evidence DROP CONSTRAINT agreement_evidence_action_check;
ALTER TABLE app.agreement_evidence ADD CONSTRAINT agreement_evidence_action_check
  CHECK (action IN ('proposed', 'confirmed_point', 'accepted', 'accepted_link'));

-- What a buyer is shown: sold out counts the deals still going; and what the organisation accepted to receive, so the
-- page can say the link is paused when today's rules would give it less.
DROP FUNCTION app.payment_link_public(text, text);
CREATE FUNCTION app.payment_link_public(p_code text, p_mode text)
RETURNS TABLE (organisation_name text, version integer, terms jsonb, fingerprint text, ends_at timestamptz, disabled boolean, sold_out boolean,
               seller_receives bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT o.name, l.version, v.terms, v.fingerprint, l.ends_at, l.disabled_at IS NOT NULL,
         l.max_deals IS NOT NULL AND (SELECT count(*) FROM app.deals d
                                       WHERE d.payment_link_id = l.id AND d.state NOT IN ('CANCELLED', 'EXPIRED')) >= l.max_deals,
         v.seller_receives
    FROM app.payment_links l
    JOIN app.organisations o ON o.id = l.organisation_id
    JOIN app.payment_link_versions v ON v.link_id = l.id AND v.version = l.version
   WHERE l.code = p_code AND l.mode = p_mode
$$;
REVOKE EXECUTE ON FUNCTION app.payment_link_public(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.payment_link_public(text, text) TO escrow_app;

-- 0055 marked the current attempt of a requeued payout or refund as held by the provider when only an earlier attempt
-- was: `provider_reference` is kept from attempt one. Those marks are taken back; the next settle learns them again, and
-- until then the books count that money as not yet with the provider, which errs towards pausing payouts.
UPDATE app.transfer_attempts t SET provider_has_it_at = NULL
  FROM app.payouts o
 WHERE t.kind = 'payout' AND o.retry_reference IS NOT NULL AND t.reference = o.retry_reference AND o.state = 'SUBMITTED'
   AND t.provider_has_it_at = o.updated_at;
UPDATE app.transfer_attempts t SET provider_has_it_at = NULL
  FROM app.refunds r
 WHERE t.kind = 'refund' AND r.retry_reference IS NOT NULL AND t.reference = r.retry_reference AND r.state = 'SUBMITTED'
   AND t.provider_has_it_at = r.updated_at;
