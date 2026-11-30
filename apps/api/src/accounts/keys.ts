import { hkdfSync } from "node:crypto";

/**
 * A separate key for each purpose, derived from the one server secret (HKDF-SHA256), so the handover codes and the
 * accounts never share a key, and no second secret has to be configured. Changing the secret changes every key.
 */
export function purposeKey(secret: string, purpose: string): string {
  return Buffer.from(hkdfSync("sha256", secret, "escrow", `escrow ${purpose} v1`, 32)).toString("hex");
}
