import type { Queryable } from "@escrow/ledger";

/**
 * The API key a request came with, at the start of the transaction that acts on it (ADR 0007, section 1; review of
 * #141). Checked again here, under FOR SHARE, so a key revoked a moment ago does nothing more, and a revoking waits for
 * an action already under way. Then named for the transaction (`app.api_key`, as `app.tenant` names the organisation),
 * so every record the action writes of who acted names the key beside its maker. False when it is no longer valid.
 * The transaction must already act for the key's organisation, whose rows alone it can see.
 */
export async function actingKey(tx: Queryable, apiKey: { readonly id: string } | undefined): Promise<boolean> {
  if (apiKey === undefined) return true;
  const found = await tx.query("SELECT 1 FROM app.api_keys WHERE id = $1 AND revoked_at IS NULL FOR SHARE", [apiKey.id]);
  if (found.rows.length === 0) return false;
  await tx.query("SELECT set_config('app.api_key', $1, true)", [apiKey.id]);
  return true;
}
