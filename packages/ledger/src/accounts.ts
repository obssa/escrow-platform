/**
 * The chart of accounts. See docs/03-domain-and-money.md, section 2.1.
 *
 * The same table exists in the database (ledger.account_kinds); a test compares the two.
 */

export type Direction = "debit" | "credit";

export interface AccountKindInfo {
  /** The side on which this kind of account grows. */
  readonly normalSide: Direction;
  /** True when there is one account per provider, holding, payout or refund. */
  readonly perSubject: boolean;
  /** True when the database keeps a running balance that may never go below zero. */
  readonly tracked: boolean;
  /** True when the balance is money owed to customers. */
  readonly customerLiability: boolean;
}

const kind = (normalSide: Direction, perSubject: boolean, tracked: boolean, customerLiability: boolean): AccountKindInfo => ({
  normalSide,
  perSubject,
  tracked,
  customerLiability,
});

export const ACCOUNT_KINDS = {
  /** Asset: money sitting at the payment provider. */
  provider_balance: kind("debit", true, false, false),
  /** Asset: confirmed by the provider but not yet available. */
  provider_pending: kind("debit", true, false, false),
  /** Equity: our own money kept at the provider to cover its charges. */
  operating_buffer: kind("credit", true, false, false),
  /** Liability: held for a deal; belongs to neither side yet. */
  deal_held: kind("credit", true, true, true),
  /** Liability: released to the seller, not yet sent. */
  seller_payable: kind("credit", true, true, true),
  /** Liability: payout submitted, not yet confirmed. */
  payout_in_transit: kind("credit", true, true, true),
  /** Liability: refund submitted, not yet confirmed. */
  refund_in_transit: kind("credit", true, true, true),
  /** Liability: money received that matches no payment at all. */
  unallocated_receipts: kind("credit", false, false, true),
  /** Liability: a payment collected but not used for its deal, owed back to whoever paid it. One per payment. */
  owed_back: kind("credit", true, true, true),
  /** Liability: VAT collected on our fee. */
  vat_payable: kind("credit", false, false, false),
  /** Revenue: our escrow fee. */
  fee_revenue: kind("credit", false, false, false),
  /** Expense: what the provider charges us. */
  provider_charges: kind("debit", false, false, false),
} as const satisfies Record<string, AccountKindInfo>;

export type AccountKind = keyof typeof ACCOUNT_KINDS;

export interface Account {
  readonly kind: AccountKind;
  /** The provider code, holding id, payout id, refund id or payment id. Empty for a shared account. */
  readonly subject: string;
}

export const accounts = {
  providerBalance: (provider: string): Account => ({ kind: "provider_balance", subject: provider }),
  providerPending: (provider: string): Account => ({ kind: "provider_pending", subject: provider }),
  operatingBuffer: (provider: string): Account => ({ kind: "operating_buffer", subject: provider }),
  dealHeld: (holdingId: string): Account => ({ kind: "deal_held", subject: holdingId }),
  sellerPayable: (holdingId: string): Account => ({ kind: "seller_payable", subject: holdingId }),
  payoutInTransit: (payoutId: string): Account => ({ kind: "payout_in_transit", subject: payoutId }),
  refundInTransit: (refundId: string): Account => ({ kind: "refund_in_transit", subject: refundId }),
  unallocatedReceipts: { kind: "unallocated_receipts", subject: "" } as Account,
  owedBack: (paymentId: string): Account => ({ kind: "owed_back", subject: paymentId }),
  vatPayable: { kind: "vat_payable", subject: "" } as Account,
  feeRevenue: { kind: "fee_revenue", subject: "" } as Account,
  providerCharges: { kind: "provider_charges", subject: "" } as Account,
} as const;

/** "deal_held:h_123" or "fee_revenue". For messages and logs. */
export function accountName(account: Account): string {
  return account.subject === "" ? account.kind : `${account.kind}:${account.subject}`;
}
