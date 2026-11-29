import { err, ok, type Result } from "./result.js";

/**
 * The agreement step. See docs/08-agreement-and-terms.md.
 *
 * Both sides must accept the same version of the terms, and a side can accept only after
 * confirming every key point of that version. Asking for a change makes a new version and
 * cancels every acceptance of the old one. Nothing here knows what the terms say: a version
 * is identified by the fingerprint of its canonical document.
 */

export type Side = "buyer" | "seller";

export const KEY_POINTS = ["price", "item", "deadline", "release", "problem", "safety"] as const;
export type KeyPoint = (typeof KEY_POINTS)[number];

export interface SideRecord {
  /** Key points this side has confirmed for the current version. */
  readonly confirmed: readonly KeyPoint[];
  /** The version this side has accepted, if any. Only ever the current version or an older, void one. */
  readonly acceptedVersion: number | null;
}

export interface Agreement {
  readonly version: number;
  readonly fingerprint: string;
  readonly buyer: SideRecord;
  readonly seller: SideRecord;
}

export type AgreementError =
  | { readonly code: "EMPTY_FINGERPRINT" }
  | { readonly code: "SAME_TERMS" }
  | { readonly code: "ALREADY_ACCEPTED" }
  | { readonly code: "POINTS_NOT_CONFIRMED"; readonly missing: readonly KeyPoint[] };

const blank: SideRecord = { confirmed: [], acceptedVersion: null };

function accepting(version: number): SideRecord {
  return { confirmed: [...KEY_POINTS], acceptedVersion: version };
}

function withSide(agreement: Agreement, side: Side, record: SideRecord): Agreement {
  return side === "buyer" ? { ...agreement, buyer: record } : { ...agreement, seller: record };
}

/**
 * The creator proposes version 1. Writing the terms counts as confirming and accepting them,
 * so the creator's acceptance is recorded at once. The other side starts with nothing confirmed.
 */
export function propose(creator: Side, fingerprint: string): Result<Agreement, AgreementError> {
  if (fingerprint.trim() === "") return err({ code: "EMPTY_FINGERPRINT" });
  return ok(withSide({ version: 1, fingerprint, buyer: blank, seller: blank }, creator, accepting(1)));
}

/** One side confirms one key point of the current version. Confirming twice changes nothing. */
export function confirmPoint(agreement: Agreement, side: Side, point: KeyPoint): Result<Agreement, AgreementError> {
  const record = agreement[side];
  if (record.acceptedVersion === agreement.version) return err({ code: "ALREADY_ACCEPTED" });
  if (record.confirmed.includes(point)) return ok(agreement);
  return ok(withSide(agreement, side, { ...record, confirmed: [...record.confirmed, point] }));
}

/** Key points a side has not yet confirmed for the current version. */
export function missingPoints(agreement: Agreement, side: Side): KeyPoint[] {
  return KEY_POINTS.filter((p) => !agreement[side].confirmed.includes(p));
}

/** One side accepts the current version. Refused until every key point is confirmed. */
export function accept(agreement: Agreement, side: Side): Result<Agreement, AgreementError> {
  const record = agreement[side];
  if (record.acceptedVersion === agreement.version) return err({ code: "ALREADY_ACCEPTED" });
  const missing = missingPoints(agreement, side);
  if (missing.length > 0) return err({ code: "POINTS_NOT_CONFIRMED", missing });
  return ok(withSide(agreement, side, { ...record, acceptedVersion: agreement.version }));
}

/**
 * One side asks for different terms. This makes the next version. The requester's acceptance of the
 * new version is recorded; the other side must confirm every key point again and accept.
 */
export function requestChange(agreement: Agreement, side: Side, fingerprint: string): Result<Agreement, AgreementError> {
  if (fingerprint.trim() === "") return err({ code: "EMPTY_FINGERPRINT" });
  if (fingerprint === agreement.fingerprint) return err({ code: "SAME_TERMS" });
  const version = agreement.version + 1;
  return ok(withSide({ version, fingerprint, buyer: blank, seller: blank }, side, accepting(version)));
}

/** True only when both sides have accepted the current version. Until then no payment may be taken. */
export function isAgreed(agreement: Agreement): boolean {
  return agreement.buyer.acceptedVersion === agreement.version && agreement.seller.acceptedVersion === agreement.version;
}
