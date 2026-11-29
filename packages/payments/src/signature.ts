import { createHmac, timingSafeEqual } from "node:crypto";

/** HMAC-SHA256 of the raw bytes, as lowercase hex. */
export function sign(secret: string, rawBody: Uint8Array): string {
  return createHmac("sha256", secret).update(rawBody).digest("hex");
}

/** True only when `given` is the signature of exactly these bytes. Compared in constant time. */
export function signatureMatches(secret: string, rawBody: Uint8Array, given: string | undefined): boolean {
  if (given === undefined || !/^[0-9a-f]{64}$/.test(given)) return false;
  return timingSafeEqual(Buffer.from(sign(secret, rawBody), "hex"), Buffer.from(given, "hex"));
}
