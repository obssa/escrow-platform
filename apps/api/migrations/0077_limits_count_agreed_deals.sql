-- Limits count only deals both sides agreed to (security audit, Dec 2026, S2).
--
-- Before, a proposal counted from the moment it was sent, for both parties and the platform, though the other side had
-- agreed to nothing: ten unpaid proposals filled the platform's daily cap and stopped every other deal until midnight,
-- and naming someone as the other side used up their own limits. Now a deal counts once it is agreed (AGREED or any
-- later state but CANCELLED and EXPIRED), and acceptance checks the limits again, under the same locks, before it
-- agrees. `terms_set_at` is set again at that moment, so an agreed deal counts on the day it was agreed; before that it
-- is the day the proposal's terms were written, and counts for nothing.
--
-- Replacing the function keeps its owner, its SECURITY DEFINER and its grants.

CREATE OR REPLACE FUNCTION app.held_since(p_mode text, p_since timestamptz, p_party text, p_except uuid) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce(sum((t.quote -> 'buyerPays' ->> 'amount')::bigint), 0)::bigint
    FROM app.deals d JOIN app.deal_terms t ON t.deal_id = d.id AND t.version = d.terms_version
   WHERE d.mode = p_mode AND d.terms_set_at >= p_since AND d.state NOT IN ('DRAFT', 'PROPOSED', 'CANCELLED', 'EXPIRED')
     AND (p_party IS NULL OR d.buyer_id = p_party OR d.seller_id = p_party)
     AND (p_except IS NULL OR d.id <> p_except)
$$;
