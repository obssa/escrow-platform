import { createHash } from "node:crypto";
import { err, type Money, money, ok, type Result } from "@escrow/domain";
import type {
  CallbackError,
  CollectionInput,
  CollectionSession,
  CollectionState,
  CollectionStatus,
  Headers,
  PaymentProvider,
  ProviderBalance,
  ProviderError,
  RefundInput,
  ReportLine,
  TransferInput,
  TransferState,
  TransferStatus,
  VerifiedCallback,
} from "./provider.js";
import { signatureMatches } from "./signature.js";

/**
 * Chapa (chapa.co), in its test mode only. See docs/claims-register.md, claims C1-C12, for what each behaviour here rests
 * on and what is still to be confirmed against the real answers.
 *
 * Rules kept here, whatever Chapa answers:
 * - Only a test secret key (`CHASECK_TEST-`) is taken: live mode stays impossible to configure until the review gates
 *   are passed (CLAUDE.md, rule 2).
 * - An answer this adapter cannot read with certainty is "unavailable" (the outcome is unknown, ask again), never a
 *   guessed success or failure. A request is "rejected" (certainly not carried out) only on an answer that says so.
 * - Every verify answer must name our reference and test mode; amounts are read as exact decimals into whole santim.
 */

export interface ChapaOptions {
  /** The test secret key. A live key is refused. */
  readonly secretKey: string;
  /** The "secret hash" set for webhooks in Chapa's dashboard. Without it, every callback is refused (the poll still works). */
  readonly webhookSecret?: string | undefined;
  /** Where the customer is sent back to after paying. */
  readonly returnUrl?: string | undefined;
  /** Where Chapa calls after a payment. Only a hint: we always verify. */
  readonly callbackUrl?: string | undefined;
  /** Chapa's id of a refund (its `ref_id`), from our reference: refunds are verified by Chapa's id, not ours. */
  readonly refundIdOf?: ((reference: string) => Promise<string | null>) | undefined;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}

export const CHAPA_TEST_KEY = /^CHASECK_TEST-[A-Za-z0-9_-]{8,200}$/;

type Answer = { readonly status: number; readonly body: Record<string, unknown> | null };

const UNAVAILABLE = { code: "UNAVAILABLE" } as const;

/** An amount in birr as Chapa writes it (a number or a string, at most two decimals), as whole santim; null if not exactly that. */
export function santimOf(value: unknown): bigint | null {
  const text = typeof value === "number" ? (Number.isFinite(value) ? String(value) : "") : typeof value === "string" ? value.trim() : "";
  const found = /^(\d{1,13})(?:\.(\d{1,2}))?$/.exec(text);
  if (found === null) return null;
  return BigInt(found[1] as string) * 100n + BigInt((found[2] ?? "").padEnd(2, "0"));
}

/** Whole santim as birr with two decimals, as Chapa takes amounts. */
export function birrOf(amount: Money): string {
  const santim = amount.amount;
  return `${santim / 100n}.${(santim % 100n).toString().padStart(2, "0")}`;
}

const etb = (santim: bigint): Money | null => {
  const made = money(santim);
  return made.ok ? made.value : null;
};

const text = (value: unknown): string | null => (typeof value === "string" && value.length > 0 ? value : null);
const messageOf = (body: Record<string, unknown> | null): string => (typeof body?.["message"] === "string" ? (body["message"] as string) : "");
const dataOf = (body: Record<string, unknown> | null): Record<string, unknown> | null => {
  const data = body?.["data"];
  return data !== null && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
};

function collectionState(status: unknown): CollectionState | null {
  switch (typeof status === "string" ? status.toLowerCase() : "") {
    case "success":
      return "succeeded";
    case "pending":
      return "pending";
    case "failed":
    case "cancelled":
    case "failed/cancelled":
    case "reversed":
      return "failed";
    default:
      return null;
  }
}

function transferState(status: unknown): TransferState | null {
  switch (typeof status === "string" ? status.toLowerCase() : "") {
    case "success":
    case "refunded":
      return "succeeded";
    case "pending":
    case "queued":
    case "initiated":
    case "processing":
      return "pending";
    case "failed":
    case "cancelled":
    case "failed/cancelled":
    case "reversed":
      return "failed";
    default:
      return null;
  }
}

export class ChapaProvider implements PaymentProvider {
  readonly code = "chapa";
  readonly #options: ChapaOptions;
  readonly #base: string;
  readonly #fetch: typeof fetch;

  constructor(options: ChapaOptions) {
    if (!CHAPA_TEST_KEY.test(options.secretKey)) throw new Error("Chapa: only a test secret key (CHASECK_TEST-...) is accepted");
    this.#options = options;
    this.#base = (options.baseUrl ?? "https://api.chapa.co/v1").replace(/\/$/, "");
    this.#fetch = options.fetch ?? fetch;
  }

  /** One call. No answer, a cut-off, a server error or a rate limit is "unavailable"; anything else is given back. */
  async #call(method: "GET" | "POST", path: string, body?: Record<string, unknown>): Promise<Result<Answer, ProviderError>> {
    let response: Response;
    try {
      response = await this.#fetch(`${this.#base}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.#options.secretKey}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.#options.timeoutMs ?? 10_000),
        redirect: "error",
      });
    } catch {
      return err(UNAVAILABLE);
    }
    if (response.status >= 500 || response.status === 429 || response.status === 408) return err(UNAVAILABLE);
    let parsed: unknown = null;
    try {
      parsed = await response.json();
    } catch {
      parsed = null;
    }
    const answer = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    return ok({ status: response.status, body: answer });
  }

  async createCollection(input: CollectionInput): Promise<Result<CollectionSession, ProviderError>> {
    const called = await this.#call("POST", "/transaction/initialize", {
      amount: birrOf(input.amount),
      currency: input.amount.currency,
      tx_ref: input.reference,
      ...(this.#options.callbackUrl === undefined ? {} : { callback_url: this.#options.callbackUrl }),
      ...(this.#options.returnUrl === undefined ? {} : { return_url: this.#options.returnUrl }),
      customization: { title: "Escrow", description: input.description.replace(/[^A-Za-z0-9 .\-_]/g, "").slice(0, 50) || "Escrow payment" },
    });
    if (!called.ok) return called;
    const { status, body } = called.value;
    const checkoutUrl = text(dataOf(body)?.["checkout_url"]);
    if (status === 200 && body?.["status"] === "success" && checkoutUrl?.startsWith("https://") === true) {
      return ok({ reference: input.reference, providerReference: input.reference, checkoutUrl, expiresAt: input.expiresAt });
    }
    return err(this.#refusal(status, body));
  }

  async verifyCollection(reference: string): Promise<Result<CollectionStatus, ProviderError>> {
    const called = await this.#call("GET", `/transaction/verify/${encodeURIComponent(reference)}`);
    if (!called.ok) return called;
    const { status, body } = called.value;
    const zero = etb(0n) as Money;
    if (status === 404) {
      // Started but not paid yet is not "unknown".
      if (/not paid yet/i.test(messageOf(body)))
        return ok({ reference, providerReference: reference, state: "pending", requested: zero, paid: zero, charge: zero });
      return err({ code: "NOT_FOUND" });
    }
    const data = dataOf(body);
    if (status !== 200 || body?.["status"] !== "success" || data === null)
      return err(status === 400 || status === 401 ? this.#refusal(status, body) : UNAVAILABLE);
    const state = collectionState(data["status"]);
    if (state === null || data["mode"] !== "test" || data["currency"] !== "ETB") return err(UNAVAILABLE);
    const amount = santimOf(data["amount"]);
    const charge = data["charge"] === null || data["charge"] === undefined ? 0n : santimOf(data["charge"]);
    if (amount === null || charge === null) return err(UNAVAILABLE);
    const requested = etb(amount);
    const kept = etb(charge);
    if (requested === null || kept === null) return err(UNAVAILABLE);
    return ok({
      // Chapa's answer names the reference it is about; confirm.ts compares it with ours.
      reference: text(data["tx_ref"]) ?? "",
      providerReference: text(data["reference"]) ?? reference,
      state,
      requested,
      paid: state === "succeeded" ? requested : zero,
      charge: state === "succeeded" ? kept : zero,
    });
  }

  /**
   * A webhook, checked on the raw bytes with the dashboard's secret hash (`x-chapa-signature`). Nothing is taken from it
   * but which reference to look at.
   */
  parseCallback(rawBody: Uint8Array, headers: Headers): Result<VerifiedCallback, CallbackError> {
    const secret = this.#options.webhookSecret;
    if (secret === undefined || secret.length === 0) return err({ code: "BAD_SIGNATURE" });
    if (!signatureMatches(secret, rawBody, headers["x-chapa-signature"])) return err({ code: "BAD_SIGNATURE" });
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(rawBody).toString("utf8"));
    } catch {
      return err({ code: "MALFORMED" });
    }
    if (parsed === null || typeof parsed !== "object") return err({ code: "MALFORMED" });
    const event = (parsed as Record<string, unknown>)["event"];
    const eventId = createHash("sha256").update(rawBody).digest("hex");
    if (typeof event === "string" && event.startsWith("charge.")) {
      const reference = text((parsed as Record<string, unknown>)["tx_ref"]);
      return reference === null ? err({ code: "MALFORMED" }) : ok({ eventId, kind: "collection", reference });
    }
    if (typeof event === "string" && event.startsWith("payout.")) {
      const reference = text((parsed as Record<string, unknown>)["reference"]);
      return reference === null ? err({ code: "MALFORMED" }) : ok({ eventId, kind: "transfer", reference });
    }
    return err({ code: "MALFORMED" });
  }

  async createTransfer(input: TransferInput): Promise<Result<TransferStatus, ProviderError>> {
    // Chapa names banks and wallets by its own code (GET /banks).
    if (!/^\d{1,6}$/.test(input.destination.institution)) return err({ code: "REJECTED", reason: "BANK_CODE_UNKNOWN" });
    const called = await this.#call("POST", "/transfers", {
      account_name: input.destination.accountName,
      account_number: input.destination.accountNumber,
      amount: birrOf(input.amount),
      currency: input.amount.currency,
      reference: input.reference,
      bank_code: Number(input.destination.institution),
    });
    if (!called.ok) return called;
    const { status, body } = called.value;
    if (status === 200 && body?.["status"] === "success") {
      const providerReference = text(body["data"]) ?? input.reference;
      return ok({ reference: input.reference, providerReference, state: "pending", amount: input.amount, charge: etb(0n) as Money, failureReason: null });
    }
    // Chapa sends transfers only in its hours: not carried out, tried again later.
    if (/transfer hours/i.test(messageOf(body))) return err(UNAVAILABLE);
    return err(this.#refusal(status, body));
  }

  async verifyTransfer(reference: string): Promise<Result<TransferStatus, ProviderError>> {
    const called = await this.#call("GET", `/transfers/verify/${encodeURIComponent(reference)}`);
    if (!called.ok) return called;
    return this.#transferStatus(called.value, reference, "reference");
  }

  async createRefund(input: RefundInput): Promise<Result<TransferStatus, ProviderError>> {
    const called = await this.#call("POST", `/refund/${encodeURIComponent(input.collectionReference)}`, {
      amount: birrOf(input.amount),
      reference: input.reference,
      reason: "Escrow refund",
    });
    if (!called.ok) return called;
    const { status, body } = called.value;
    const refId = text(dataOf(body)?.["ref_id"]) ?? text(body?.["ref_id"]);
    if (status === 200 && body?.["status"] === "success" && refId !== null) {
      return ok({
        reference: input.reference,
        providerReference: refId,
        state: "pending",
        amount: input.amount,
        charge: etb(0n) as Money,
        failureReason: null,
      });
    }
    if (status === 200) return err(UNAVAILABLE);
    return err(this.#refusal(status, body));
  }

  async verifyRefund(reference: string): Promise<Result<TransferStatus, ProviderError>> {
    // Chapa verifies a refund by its own id. Without it (its answer to our request was lost), nothing can be asked.
    const refId = (await this.#options.refundIdOf?.(reference)) ?? null;
    if (refId === null) return err({ code: "NOT_FOUND" });
    const called = await this.#call("GET", `/refund/${encodeURIComponent(refId)}/verify`);
    if (!called.ok) return called;
    const found = this.#transferStatus(called.value, reference, "merchant_reference");
    if (!found.ok) return found;
    // Chapa's answer may not repeat our reference (its example has none): the id we asked by is ours, kept against it.
    return ok({ ...found.value, reference: found.value.reference === "" ? reference : found.value.reference, providerReference: refId });
  }

  #transferStatus(answer: Answer, reference: string, ours: string): Result<TransferStatus, ProviderError> {
    const { status, body } = answer;
    if (status === 404) return err({ code: "NOT_FOUND" });
    const data = dataOf(body);
    if (status !== 200 || body?.["status"] !== "success" || data === null)
      return err(status === 400 || status === 401 ? this.#refusal(status, body) : UNAVAILABLE);
    const state = transferState(data["status"]);
    const amount = santimOf(data["amount"]);
    const charge = data["charge"] === null || data["charge"] === undefined ? 0n : santimOf(data["charge"]);
    if (state === null || amount === null || charge === null || (data["currency"] ?? "ETB") !== "ETB") return err(UNAVAILABLE);
    const sent = etb(amount);
    const kept = etb(charge);
    if (sent === null || kept === null) return err(UNAVAILABLE);
    return ok({
      reference: text(data[ours]) ?? "",
      providerReference: text(data["chapa_reference"]) ?? text(data["ref_id"]) ?? reference,
      state,
      amount: sent,
      charge: kept,
      failureReason: state === "failed" ? (text(data["failure_reason"]) ?? text(data["status"]) ?? null) : null,
    });
  }

  async getBalance(): Promise<Result<ProviderBalance, ProviderError>> {
    const called = await this.#call("GET", "/balances/etb");
    if (!called.ok) return called;
    const { status, body } = called.value;
    if (status !== 200 || body?.["status"] !== "success") return err(UNAVAILABLE);
    const raw = body["data"];
    const rows = Array.isArray(raw) ? raw : raw !== null && typeof raw === "object" ? [raw] : [];
    const row = rows.find(
      (each) => typeof each === "object" && each !== null && String((each as Record<string, unknown>)["currency"]).toUpperCase() === "ETB",
    ) as Record<string, unknown> | undefined;
    const available = santimOf(row?.["available_balance"]);
    const amount = available === null ? null : etb(available);
    return amount === null ? err(UNAVAILABLE) : ok({ available: amount });
  }

  /** Not built: Chapa's transaction list's answer is not yet confirmed (claim C12). Reconciliation is not built either. */
  fetchSettlementReport(_day: string): Promise<Result<ReportLine[], ProviderError>> {
    return Promise.resolve(err(UNAVAILABLE));
  }

  /** A refusal Chapa states: a reused reference, too little balance, or anything else it said no to. */
  #refusal(status: number, body: Record<string, unknown> | null): ProviderError {
    const said = messageOf(body);
    if (status >= 500 || body === null) return UNAVAILABLE;
    if (/used before/i.test(said)) return { code: "REFERENCE_REUSED" };
    if (/insufficient balance/i.test(said)) return { code: "INSUFFICIENT_BALANCE" };
    if (status === 400 || status === 401 || status === 403 || status === 404) return { code: "REJECTED", reason: `CHAPA_${status}` };
    return UNAVAILABLE;
  }
}
