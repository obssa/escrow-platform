import { argon2, randomBytes, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

/**
 * The PIN: six digits, stored as Argon2id with a salt per account and the server's secret (docs/adr/0005-sign-in.md).
 * Node's built-in Argon2 is used, so no package is added. The parameters are the OWASP minimum for Argon2id.
 */

const hash = promisify(argon2);

export const ARGON2 = { memory: 19_456, passes: 2, parallelism: 1, tagLength: 32 } as const;

export async function hashPin(pin: string, salt: Uint8Array, secret: string): Promise<Buffer> {
  return hash("argon2id", { message: pin, nonce: salt, secret: Buffer.from(secret), ...ARGON2 });
}

export function newSalt(): Buffer {
  return randomBytes(16);
}

/** Whether a PIN matches the stored hash, compared in constant time. */
export async function pinMatches(pin: string, salt: Uint8Array, stored: Uint8Array, secret: string): Promise<boolean> {
  const candidate = await hashPin(pin, salt, secret);
  return candidate.length === stored.length && timingSafeEqual(candidate, stored);
}

/**
 * Why a PIN cannot be chosen, or null. Six digits only; not all one digit, not a run up or down (123456, 987654), not
 * a pair or a triple repeated (121212, 123123). These are the PINs guessed first.
 */
export function pinProblem(pin: string): "NOT_SIX_DIGITS" | "TOO_EASY" | null {
  if (!/^\d{6}$/.test(pin)) return "NOT_SIX_DIGITS";
  const digits = [...pin].map(Number);
  const steps = digits.slice(1).map((digit, index) => digit - (digits[index] ?? 0));
  const run = steps.every((step) => step === 1) || steps.every((step) => step === -1);
  const repeated = (size: number) => pin === pin.slice(0, size).repeat(6 / size);
  return run || repeated(1) || repeated(2) || repeated(3) ? "TOO_EASY" : null;
}
