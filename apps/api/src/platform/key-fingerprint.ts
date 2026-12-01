import { argon2Sync } from "node:crypto";

const fingerprints = new Map<string, string>();

/**
 * A short fingerprint of a key, stored beside what the key made (a PIN, a staff link, a payout's destination
 * fingerprint) to say which key made it. Never the key itself, and made with Argon2id (64 MiB, 3 passes) so a copy of
 * the database is no quick way to test guesses of the key. Worked out once per key and process. The salt keeps its
 * first wording, so fingerprints already stored still match.
 */
export function keyFingerprint(key: string): string {
  let fingerprint = fingerprints.get(key);
  if (fingerprint === undefined) {
    fingerprint = argon2Sync("argon2id", {
      message: key,
      nonce: Buffer.from("escrow accounts key fingerprint"),
      memory: 65_536,
      passes: 3,
      parallelism: 1,
      tagLength: 8,
    }).toString("hex");
    fingerprints.set(key, fingerprint);
  }
  return fingerprint;
}
