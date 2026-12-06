import type { Money, Result } from "@escrow/domain";

/**
 * The one interface every payment provider is used through. See docs/02-architecture.md, section 7.
 *
 * The real adapter (for the provider the owner signs with) and the simulator both implement it,
 * so the rest of the system never knows which one it is talking to.
 *
 * Every request carries our own reference. Sending the same reference again must never move
 * money twice: the provider returns the first result instead.
 */

export type ProviderError =
  /**
   * The outcome is unknown: the request may or may not have been carried out. Ask again with the same reference.
   * `noAnswer` when the provider itself did not answer (no connection, cut off, a server error, too many requests): only
   * that tells it may be down (guarded.ts). Without it, the provider answered, or was not asked, but not usably.
   */
  | { readonly code: "UNAVAILABLE"; readonly noAnswer?: true }
  | { readonly code: "NOT_FOUND" }
  | { readonly code: "INSUFFICIENT_BALANCE" }
  /** The reference was already used for a different request. */
  | { readonly code: "REFERENCE_REUSED" }
  | { readonly code: "REJECTED"; readonly reason: string };

export type CollectionState = "pending" | "succeeded" | "failed" | "expired";
export type TransferState = "pending" | "succeeded" | "failed";

export interface CollectionInput {
  readonly reference: string;
  readonly amount: Money;
  readonly description: string;
  /** After this instant the customer can no longer pay. */
  readonly expiresAt: number;
  /**
   * Where in our web app the customer comes back to after paying at the provider's own checkout, as a path (for example
   * `/deals/<id>`). A provider without a hosted checkout ignores it.
   */
  readonly returnPath?: string;
}

export interface CollectionSession {
  readonly reference: string;
  readonly providerReference: string;
  /** Where the customer pays. */
  readonly checkoutUrl: string;
  readonly expiresAt: number;
}

export interface CollectionStatus {
  readonly reference: string;
  readonly providerReference: string;
  readonly state: CollectionState;
  readonly requested: Money;
  /** What the customer actually paid. Zero until the state is "succeeded". */
  readonly paid: Money;
  /** What the provider kept for itself out of the payment. */
  readonly charge: Money;
}

export interface Destination {
  readonly kind: "bank" | "wallet";
  readonly institution: string;
  readonly accountNumber: string;
  readonly accountName: string;
}

export interface TransferInput {
  readonly reference: string;
  readonly amount: Money;
  readonly destination: Destination;
}

export interface RefundInput {
  readonly reference: string;
  /** Our reference of the payment being refunded. */
  readonly collectionReference: string;
  readonly amount: Money;
}

/** The status of money going out: a payout to a seller or a refund to a buyer. */
export interface TransferStatus {
  readonly reference: string;
  readonly providerReference: string;
  readonly state: TransferState;
  readonly amount: Money;
  /** What the provider charged us on top of the amount. */
  readonly charge: Money;
  readonly failureReason: string | null;
}

export interface ProviderBalance {
  readonly available: Money;
}

export interface ReportLine {
  readonly kind: "collection" | "transfer" | "refund";
  readonly reference: string;
  readonly providerReference: string;
  readonly amount: Money;
  readonly charge: Money;
  readonly at: number;
}

export type CallbackError = { readonly code: "BAD_SIGNATURE" } | { readonly code: "MALFORMED" };

/**
 * A callback whose signature was checked. It deliberately carries no amount and no state:
 * a callback only says "look at this reference". What happened is always read from the provider
 * with a verify call, never taken from the callback.
 */
export interface VerifiedCallback {
  /** The provider's id for this notification. The same id can arrive more than once. */
  readonly eventId: string;
  readonly kind: "collection" | "transfer" | "refund";
  readonly reference: string;
}

export type Headers = Readonly<Record<string, string | undefined>>;

export interface PaymentProvider {
  /** A short code such as "sim". Used as the subject of the provider's ledger accounts. */
  readonly code: string;

  createCollection(input: CollectionInput): Promise<Result<CollectionSession, ProviderError>>;
  verifyCollection(reference: string): Promise<Result<CollectionStatus, ProviderError>>;

  /** Checks the signature against the raw bytes exactly as they arrived, never a re-serialised copy. */
  parseCallback(rawBody: Uint8Array, headers: Headers): Result<VerifiedCallback, CallbackError>;

  createTransfer(input: TransferInput): Promise<Result<TransferStatus, ProviderError>>;
  verifyTransfer(reference: string): Promise<Result<TransferStatus, ProviderError>>;

  createRefund(input: RefundInput): Promise<Result<TransferStatus, ProviderError>>;
  verifyRefund(reference: string): Promise<Result<TransferStatus, ProviderError>>;

  getBalance(): Promise<Result<ProviderBalance, ProviderError>>;
  /** Every completed movement on one UTC day, given as "YYYY-MM-DD". For reconciliation. */
  fetchSettlementReport(day: string): Promise<Result<ReportLine[], ProviderError>>;

  /** The name the bank or wallet holds for an account, where the provider offers this. */
  resolveAccountName?(destination: Pick<Destination, "kind" | "institution" | "accountNumber">): Promise<Result<string, ProviderError>>;
}
