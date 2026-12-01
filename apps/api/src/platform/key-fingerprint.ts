import { argon2Sync } from "node:crypto";

const fingerprints = new Map<string, string>();

/** What a key is for: each has its own salt. */
export type KeyPurpose = "accounts" | "payout";
const SALTS: Readonly<Record<KeyPurpose, string>> = { accounts: "escrow accounts key fingerprint", payout: "escrow payout fingerprint key" };

/**
 * A short fingerprint of a key, stored beside what the key made (a PIN, a staff link, a payout's destination
 * fingerprint) to say which key made it. Never the key itself, and made with Argon2id (64 MiB, 3 passes) so a copy of
 * the database is no quick way to test guesses of the key. Worked out once per key, purpose and process. Each purpose
 * has its own salt, so one value used for two purposes would not show as the same fingerprint (review of #97); the
 * accounts' salt keeps its first wording, so fingerprints already stored still match.
 */
export function keyFingerprint(key: string, purpose: KeyPurpose = "accounts"): string {
  const cached = `${purpose}:${key}`;
  let fingerprint = fingerprints.get(cached);
  if (fingerprint === undefined) {
    fingerprint = argon2Sync("argon2id", {
      message: key,
      nonce: Buffer.from(SALTS[purpose]),
      memory: 65_536,
      passes: 3,
      parallelism: 1,
      tagLength: 8,
    }).toString("hex");
    fingerprints.set(cached, fingerprint);
  }
  return fingerprint;
}
