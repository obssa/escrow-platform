import { add, err, type Money, ok, type Result, subtract, takeBasisPoints, unwrap, zero } from "@escrow/domain";
import type {
  CallbackError,
  CollectionInput,
  CollectionSession,
  CollectionState,
  CollectionStatus,
  Destination,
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
import { sign, signatureMatches } from "./signature.js";

/**
 * A pretend payment provider that lives in memory. See docs/02-architecture.md, section 7.
 *
 * It behaves like the real ones in the ways that matter: it keeps a balance, takes its charge out of
 * each payment, refuses a payout larger than the balance, does not return its charge on a refund,
 * and tells us what happened through signed callbacks. On top of that it can misbehave on purpose
 * (see `Faults`), so the system can be tested against late, repeated, lost and forged callbacks,
 * outages and failed payouts.
 *
 * Nothing here is random and nothing reads the real clock: the same test always runs the same way.
 *
 * By default it is kinder than a real provider. `behaves: "like_chapa"` makes it as strict as the Chapa adapter is
 * (docs/claims-register.md; security audit, Dec 2026, M0), so the deal flows can be tried against what will really
 * answer:
 * - A reference used before is refused, for a payment (C2) and a payout (C5), even for the same amount: a lost answer
 *   to opening a checkout cannot be had again by asking again.
 * - A refund sent again under its reference is refused (C15, as the provider interface needs), answered with the first
 *   (`faults.resentRefund = "answered_first"`), or made a second time (`"made_again"`), the worst case while C15 is
 *   unconfirmed; never for more than is left of the payment.
 * - A payout or refund it has no answer for is never "not found", only unknown (C7), and one just made may not show
 *   for a while (`faults.visibleAfterMs`). A refund can be looked up only with the id the answer to sending it gave
 *   (C8), so one whose answer was lost stays unknown; one made again whose answer arrived is found instead.
 * - Payouts are made only Monday to Saturday, 08:30-16:30 in Addis Ababa (C6); outside them the request is refused,
 *   as the adapter reports it (unknown, try later). A bank is named by Chapa's numeric code, as the adapter requires.
 * - A checkout does not expire at the provider: the adapter sends no expiry and never reads one (`chapa.ts`).
 * - A refund is told by a callback about its payment (`charge.refunded`), not about the refund (C4).
 */

export const SIGNATURE_HEADER = "x-sim-signature";

export interface Faults {
  /** normal: one callback, at once. late: one callback after `lateByMs`. duplicate: the same callback three times. lost: none. */
  callback: "normal" | "late" | "duplicate" | "lost";
  lateByMs: number;
  /** What happens to payouts and refunds when the provider processes them. */
  transfers: "succeed" | "fail" | "stay_pending";
  /** The next this-many calls get no answer (UNAVAILABLE). */
  outages: number;
  /** True: during an outage the request is still carried out and only the answer is lost. False: nothing happens. */
  outageAfterEffect: boolean;
  /** Like Chapa only: a refund sent again under its reference is refused, answered with the first, or made again (C15). */
  resentRefund: "refused" | "answered_first" | "made_again";
  /** Like Chapa only: how long a payout or refund just made answers "unknown" when asked about (claim C7). */
  visibleAfterMs: number;
}

export interface SimulatedCallback {
  readonly rawBody: Uint8Array;
  readonly headers: Record<string, string>;
  readonly dueAt: number;
}

export interface SimulatorOptions {
  readonly secret: string;
  /** The current instant. Tests pass a clock they control. */
  readonly now: () => number;
  readonly code?: string;
  /** The provider's charge on each customer payment, taken out of the payment. Default 1.5%. */
  readonly collectionChargeBps?: bigint;
  /** The provider's charge on each payout, taken from our balance on top of the amount. Default zero. */
  readonly transferCharge?: Money;
  /** Account number to the name the bank holds for it, for the name check. */
  readonly accountNames?: Readonly<Record<string, string>>;
  /** "kind" (the default) or as strict as the Chapa adapter (see above). */
  readonly behaves?: "kind" | "like_chapa";
}

/** Why the simulated customer could not do something at the provider. */
export type CustomerRefusal = { readonly code: "NOT_FOUND" } | { readonly code: "REJECTED"; readonly reason: string };

interface Collection {
  readonly input: CollectionInput;
  readonly providerReference: string;
  state: CollectionState;
  paid: Money;
  charge: Money;
  refunded: Money;
}

interface Outgoing {
  readonly kind: "transfer" | "refund";
  readonly reference: string;
  readonly providerReference: string;
  readonly amount: Money;
  readonly charge: Money;
  /** For a refund, the payment it gives back. */
  readonly collection: Collection | null;
  state: TransferState;
  failureReason: string | null;
  /** Whether the answer to sending it reached us. Like Chapa, a refund is looked up only with the id that answer gave. */
  answered: boolean;
  readonly madeAt: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const sameMoney = (a: Money, b: Money): boolean => a.amount === b.amount && a.currency === b.currency;

export class Simulator implements PaymentProvider {
  readonly code: string;
  /** Change these at any time to make the simulator misbehave. */
  readonly faults: Faults = {
    callback: "normal",
    lateByMs: 60_000,
    transfers: "succeed",
    outages: 0,
    outageAfterEffect: false,
    resentRefund: "refused",
    visibleAfterMs: 0,
  };
  readonly behaves: "kind" | "like_chapa";

  readonly #secret: string;
  readonly #now: () => number;
  readonly #collectionChargeBps: bigint;
  readonly #transferCharge: Money;
  readonly #accountNames: Readonly<Record<string, string>>;
  readonly #collections = new Map<string, Collection>();
  readonly #outgoing = new Map<string, Outgoing>();
  /** Refunds made again under a reference already used (`resentRefund: "made_again"`). */
  readonly #again: Outgoing[] = [];
  /** False while a call runs whose answer will be lost. */
  #answering = true;
  readonly #report: ReportLine[] = [];
  #callbacks: SimulatedCallback[] = [];
  #balance: Money = zero();
  /** What was taken back from us beyond our balance (a reversal): paid off first by money coming in. */
  #owed: Money = zero();
  #serial = 0;

  constructor(options: SimulatorOptions) {
    this.code = options.code ?? "sim";
    this.#secret = options.secret;
    this.#now = options.now;
    this.#collectionChargeBps = options.collectionChargeBps ?? 150n;
    this.#transferCharge = options.transferCharge ?? zero();
    this.#accountNames = options.accountNames ?? {};
    this.behaves = options.behaves ?? "kind";
  }

  get #strict(): boolean {
    return this.behaves === "like_chapa";
  }

  /* ---- The provider's API ---- */

  createCollection(input: CollectionInput): Promise<Result<CollectionSession, ProviderError>> {
    return this.#call(() => {
      const existing = this.#collections.get(input.reference);
      if (existing !== undefined && (this.#strict || !sameMoney(existing.input.amount, input.amount))) return err({ code: "REFERENCE_REUSED" });
      const collection = existing ?? this.#openCollection(input);
      return ok({
        reference: input.reference,
        providerReference: collection.providerReference,
        checkoutUrl: `https://pay.simulator.invalid/${collection.providerReference}`,
        expiresAt: collection.input.expiresAt,
      });
    });
  }

  verifyCollection(reference: string): Promise<Result<CollectionStatus, ProviderError>> {
    return this.#call(() => {
      const collection = this.#collections.get(reference);
      if (collection === undefined) return err({ code: "NOT_FOUND" });
      this.#expireIfDue(collection);
      return ok({
        reference,
        providerReference: collection.providerReference,
        state: collection.state,
        requested: collection.input.amount,
        paid: collection.paid,
        charge: collection.charge,
      });
    });
  }

  parseCallback(rawBody: Uint8Array, headers: Headers): Result<VerifiedCallback, CallbackError> {
    if (!signatureMatches(this.#secret, rawBody, headers[SIGNATURE_HEADER])) return err({ code: "BAD_SIGNATURE" });
    try {
      const body: unknown = JSON.parse(decoder.decode(rawBody));
      const { event_id: eventId, kind, reference } = body as { event_id?: unknown; kind?: unknown; reference?: unknown };
      if (typeof eventId !== "string" || typeof reference !== "string") return err({ code: "MALFORMED" });
      if (kind !== "collection" && kind !== "transfer" && kind !== "refund") return err({ code: "MALFORMED" });
      return ok({ eventId, kind, reference });
    } catch {
      return err({ code: "MALFORMED" });
    }
  }

  createTransfer(input: TransferInput): Promise<Result<TransferStatus, ProviderError>> {
    return this.#call(() => {
      if (this.#strict) {
        // As the adapter: Chapa's own numeric bank code, and only in its transfer hours (claims C5, C6).
        if (!/^[1-9]\d{0,5}$/.test(input.destination.institution)) return err({ code: "REJECTED", reason: "BANK_CODE_UNKNOWN" });
        if (!inTransferHours(this.#now())) return err({ code: "UNAVAILABLE" });
      }
      return this.#send("transfer", input.reference, input.amount, this.#transferCharge, null);
    });
  }

  verifyTransfer(reference: string): Promise<Result<TransferStatus, ProviderError>> {
    return this.#call(() => this.#shown(this.#outgoing.get(reference), "transfer"));
  }

  createRefund(input: RefundInput): Promise<Result<TransferStatus, ProviderError>> {
    return this.#call(() => {
      const collection = this.#collections.get(input.collectionReference);
      if (collection === undefined) return err(this.#strict ? { code: "REJECTED", reason: "CHAPA_404" } : { code: "NOT_FOUND" });
      // A new refund, or one made again: never for more than is left of the payment.
      if (!this.#outgoing.has(input.reference) || (this.#strict && this.faults.resentRefund === "made_again")) {
        if (collection.state !== "succeeded") return err({ code: "REJECTED", reason: "the payment was not completed" });
        const refundable = unwrap(subtract(collection.paid, collection.refunded));
        if (input.amount.currency !== refundable.currency || input.amount.amount > refundable.amount) {
          return err({ code: "REJECTED", reason: "more than was paid" });
        }
      }
      // The provider's charge on the original payment is not returned, and no new charge is made.
      return this.#send("refund", input.reference, input.amount, zero(input.amount.currency), collection);
    });
  }

  verifyRefund(reference: string): Promise<Result<TransferStatus, ProviderError>> {
    return this.#call(() => {
      if (!this.#strict) return this.#shown(this.#outgoing.get(reference), "refund");
      // Like Chapa: only by the id the answer to sending it gave, the first or one made again. Never given: unknown.
      const first = this.#outgoing.get(reference);
      const answered = [first, ...this.#again.filter((item) => item.reference === reference)].find((item) => item?.answered === true);
      return this.#shown(answered, "refund");
    });
  }

  getBalance(): Promise<Result<ProviderBalance, ProviderError>> {
    return this.#call(() => ok({ available: this.#balance }));
  }

  fetchSettlementReport(day: string): Promise<Result<ReportLine[], ProviderError>> {
    return this.#call(() => ok(this.#report.filter((line) => new Date(line.at).toISOString().slice(0, 10) === day)));
  }

  resolveAccountName(destination: Pick<Destination, "kind" | "institution" | "accountNumber">): Promise<Result<string, ProviderError>> {
    return this.#call(() => {
      const name = this.#accountNames[destination.accountNumber];
      return name === undefined ? err({ code: "NOT_FOUND" }) : ok(name);
    });
  }

  /* ---- What the customer and the provider do, driven by the test ---- */

  /** The customer pays on the provider's page. By default the full amount; a test can make them pay a different one. */
  customerPays(reference: string, amount?: Money): Result<CollectionStatus["state"], CustomerRefusal> {
    const collection = this.#collections.get(reference);
    if (collection === undefined) return err({ code: "NOT_FOUND" });
    this.#expireIfDue(collection);
    if (collection.state !== "pending") return err({ code: "REJECTED", reason: `the payment is ${collection.state}` });

    if (amount !== undefined && amount.currency !== collection.input.amount.currency) return err({ code: "REJECTED", reason: "wrong currency" });
    collection.paid = amount ?? collection.input.amount;
    collection.charge = unwrap(takeBasisPoints(collection.paid, this.#collectionChargeBps));
    collection.state = "succeeded";
    this.#credit(unwrap(subtract(collection.paid, collection.charge)));
    this.#record("collection", reference, collection.providerReference, collection.paid, collection.charge);
    this.#notify("collection", reference);
    return ok(collection.state);
  }

  /** The customer gives up, or their bank declines. */
  customerFails(reference: string): Result<CollectionStatus["state"], CustomerRefusal> {
    const collection = this.#collections.get(reference);
    if (collection === undefined) return err({ code: "NOT_FOUND" });
    if (collection.state !== "pending") return err({ code: "REJECTED", reason: `the payment is ${collection.state}` });
    collection.state = "failed";
    this.#notify("collection", reference);
    return ok(collection.state);
  }

  /** The provider works through its waiting payouts and refunds, as `faults.transfers` says. Returns how many it finished. */
  processOutgoing(): number {
    if (this.faults.transfers === "stay_pending") return 0;
    let finished = 0;
    for (const item of [...this.#outgoing.values(), ...this.#again]) {
      if (item.state !== "pending") continue;
      if (this.faults.transfers === "succeed") {
        item.state = "succeeded";
        this.#record(item.kind, item.reference, item.providerReference, item.amount, item.charge);
      } else {
        item.state = "failed";
        item.failureReason = "the receiving bank refused it";
        // The money comes back to our balance, and for a refund the payment can be refunded again.
        this.#credit(unwrap(add(item.amount, item.charge)));
        this.#giveBack(item, "undo");
      }
      this.#notifyOutgoing(item);
      finished += 1;
    }
    return finished;
  }

  /**
   * A payment that succeeded is reversed (a chargeback, or the customer's bank taking it back): the money leaves our
   * balance and the payment reads as failed, as Chapa's `reversed` does (claims C3, C4).
   */
  reverseCollection(reference: string): Result<CollectionStatus["state"], CustomerRefusal> {
    const collection = this.#collections.get(reference);
    if (collection === undefined) return err({ code: "NOT_FOUND" });
    if (collection.state !== "succeeded") return err({ code: "REJECTED", reason: `the payment is ${collection.state}` });
    collection.state = "failed";
    // All the customer paid and was not refunded leaves; the provider's charge is kept (claim C9). Beyond our balance,
    // we owe it. A settlement report has no line for money going back: the reconciliation (M5) finds it as a break.
    this.#take(unwrap(subtract(collection.paid, collection.refunded)));
    this.#notify("collection", reference);
    return ok(collection.state);
  }

  /**
   * A payout or refund that succeeded comes back (the receiving bank returns it): its amount is in our balance again;
   * the provider's charge for sending it is not (claim C9), unlike a send that failed before it was made.
   */
  bounceOutgoing(reference: string): Result<TransferState, CustomerRefusal> {
    const item = this.#outgoing.get(reference);
    if (item === undefined) return err({ code: "NOT_FOUND" });
    if (item.state !== "succeeded") return err({ code: "REJECTED", reason: `it is ${item.state}` });
    item.state = "failed";
    item.failureReason = "returned by the receiving bank";
    this.#credit(item.amount);
    this.#giveBack(item, "undo");
    this.#notifyOutgoing(item);
    return ok(item.state);
  }

  /** How many refunds were made a second time under a reference already used (`resentRefund: "made_again"`). */
  get refundsMadeAgain(): number {
    return this.#again.length;
  }

  /** We move our own money to the provider. */
  topUp(amount: Money): void {
    this.#credit(amount);
  }

  /** What was taken back from us beyond our balance, still to be paid off. */
  get owed(): Money {
    return this.#owed;
  }

  /** The customer pays on the page a checkout address leads to, as they would with only the address. */
  customerPaysAt(checkoutUrl: string, amount?: Money): Result<CollectionStatus["state"], CustomerRefusal> {
    const found = [...this.#collections.values()].find((c) => checkoutUrl === `https://pay.simulator.invalid/${c.providerReference}`);
    return found === undefined ? err({ code: "NOT_FOUND" }) : this.customerPays(found.input.reference, amount);
  }

  /** Hands over the callbacks that are due by now, oldest first, and forgets them. */
  takeDueCallbacks(): SimulatedCallback[] {
    const now = this.#now();
    const due = this.#callbacks.filter((c) => c.dueAt <= now).sort((a, b) => a.dueAt - b.dueAt);
    this.#callbacks = this.#callbacks.filter((c) => c.dueAt > now);
    return due;
  }

  /** How many callbacks are still waiting for their time. */
  get pendingCallbacks(): number {
    return this.#callbacks.length;
  }

  /** A callback as an attacker would send it: a body of their choosing, signed with a secret they guessed. */
  forgeCallback(kind: VerifiedCallback["kind"], reference: string, guessedSecret = "guess"): SimulatedCallback {
    const rawBody = this.#body(kind, reference);
    return { rawBody, headers: { [SIGNATURE_HEADER]: sign(guessedSecret, rawBody) }, dueAt: this.#now() };
  }

  /* ---- Inside ---- */

  /** Applies the outage fault around a call. */
  #call<T>(work: () => Result<T, ProviderError>): Promise<Result<T, ProviderError>> {
    if (this.faults.outages > 0) {
      this.faults.outages -= 1;
      if (this.faults.outageAfterEffect) {
        this.#answering = false;
        try {
          work();
        } finally {
          this.#answering = true;
        }
      }
      return Promise.resolve(err({ code: "UNAVAILABLE", noAnswer: true }));
    }
    return Promise.resolve(work());
  }

  #next(prefix: string): string {
    this.#serial += 1;
    return `${prefix}_${this.#serial}`;
  }

  #openCollection(input: CollectionInput): Collection {
    const nothing = zero(input.amount.currency);
    const collection: Collection = { input, providerReference: this.#next("simcol"), state: "pending", paid: nothing, charge: nothing, refunded: nothing };
    this.#collections.set(input.reference, collection);
    return collection;
  }

  #expireIfDue(collection: Collection): void {
    // Like Chapa, a checkout never expires at the provider: it can be paid after we stopped waiting for it.
    if (this.#strict) return;
    if (collection.state === "pending" && this.#now() >= collection.input.expiresAt) collection.state = "expired";
  }

  /** Money coming in pays off what we owe first. */
  #credit(amount: Money): void {
    const paysOff = amount.amount < this.#owed.amount ? amount : this.#owed;
    this.#owed = unwrap(subtract(this.#owed, paysOff));
    this.#balance = unwrap(add(this.#balance, unwrap(subtract(amount, paysOff))));
  }

  /** Money taken back: from the balance, and beyond it owed. */
  #take(amount: Money): void {
    const fromBalance = amount.amount < this.#balance.amount ? amount : this.#balance;
    this.#balance = unwrap(subtract(this.#balance, fromBalance));
    this.#owed = unwrap(add(this.#owed, unwrap(subtract(amount, fromBalance))));
  }

  /** Starts a payout or refund, or returns the one already started under this reference. */
  #send(kind: Outgoing["kind"], reference: string, amount: Money, charge: Money, collection: Collection | null): Result<TransferStatus, ProviderError> {
    const existing = this.#outgoing.get(reference);
    if (existing !== undefined) {
      if (existing.kind !== kind || !sameMoney(existing.amount, amount)) return err({ code: "REFERENCE_REUSED" });
      if (!this.#strict || (kind === "refund" && this.faults.resentRefund === "answered_first")) return ok(this.#status(existing));
      if (kind === "transfer" || this.faults.resentRefund === "refused") return err({ code: "REFERENCE_REUSED" });
      // The worst case while claim C15 is unconfirmed: the same refund, made again, under the same reference.
      return this.#start(kind, reference, amount, charge, collection, (item) => this.#again.push(item));
    }
    return this.#start(kind, reference, amount, charge, collection, (item) => this.#outgoing.set(reference, item));
  }

  #start(
    kind: Outgoing["kind"],
    reference: string,
    amount: Money,
    charge: Money,
    collection: Collection | null,
    keep: (item: Outgoing) => void,
  ): Result<TransferStatus, ProviderError> {
    const total = add(amount, charge);
    if (!total.ok) return err({ code: "REJECTED", reason: "the amount is not valid" });
    const left = subtract(this.#balance, total.value);
    if (!left.ok) return err({ code: "INSUFFICIENT_BALANCE" });

    this.#balance = left.value;
    const item: Outgoing = {
      kind,
      reference,
      providerReference: this.#next("simout"),
      amount,
      charge,
      collection,
      state: "pending",
      failureReason: null,
      answered: this.#answering,
      madeAt: this.#now(),
    };
    keep(item);
    this.#giveBack(item, "apply");
    return ok(this.#status(item));
  }

  /** Keeps track of how much of a payment has been refunded, so it cannot be refunded twice over. */
  #giveBack(item: Outgoing, direction: "apply" | "undo"): void {
    const { collection } = item;
    if (collection === null) return;
    collection.refunded = direction === "apply" ? unwrap(add(collection.refunded, item.amount)) : unwrap(subtract(collection.refunded, item.amount));
  }

  /** What the provider shows of a payout or refund when asked. */
  #shown(item: Outgoing | undefined, kind: Outgoing["kind"]): Result<TransferStatus, ProviderError> {
    // Like Chapa, one it has no answer for is unknown, never "not found", and one just made may not show yet (claim C7).
    if (item === undefined || item.kind !== kind) return err({ code: this.#strict ? "UNAVAILABLE" : "NOT_FOUND" });
    if (this.#strict && this.#now() < item.madeAt + this.faults.visibleAfterMs) return err({ code: "UNAVAILABLE" });
    return ok(this.#status(item));
  }

  #status(item: Outgoing): TransferStatus {
    return {
      reference: item.reference,
      providerReference: item.providerReference,
      state: item.state,
      amount: item.amount,
      charge: item.charge,
      failureReason: item.failureReason,
    };
  }

  #record(kind: ReportLine["kind"], reference: string, providerReference: string, amount: Money, charge: Money): void {
    this.#report.push({ kind, reference, providerReference, amount, charge, at: this.#now() });
  }

  #body(kind: VerifiedCallback["kind"], reference: string): Uint8Array {
    return encoder.encode(JSON.stringify({ event_id: this.#next("simevt"), kind, reference }));
  }

  /** Like Chapa, a refund is told as an event of its payment (`charge.refunded`, claim C4). */
  #notifyOutgoing(item: Outgoing): void {
    if (this.#strict && item.kind === "refund" && item.collection !== null) this.#notify("collection", item.collection.input.reference);
    else this.#notify(item.kind, item.reference);
  }

  /** Queues the callback for an event, as `faults.callback` says. */
  #notify(kind: VerifiedCallback["kind"], reference: string): void {
    const fault = this.faults.callback;
    if (fault === "lost") return;
    const rawBody = this.#body(kind, reference);
    const callback: SimulatedCallback = {
      rawBody,
      headers: { [SIGNATURE_HEADER]: sign(this.#secret, rawBody) },
      dueAt: this.#now() + (fault === "late" ? this.faults.lateByMs : 0),
    };
    const copies = fault === "duplicate" ? 3 : 1;
    for (let n = 0; n < copies; n += 1) this.#callbacks.push(callback);
  }
}

/** Chapa's transfer hours (claim C6): Monday to Saturday, 08:30 to 16:30 in Addis Ababa (UTC+3, no summer time). */
export function inTransferHours(at: number): boolean {
  const local = new Date(at + 3 * 3_600_000);
  const minutes = local.getUTCHours() * 60 + local.getUTCMinutes();
  return local.getUTCDay() !== 0 && minutes >= 8 * 60 + 30 && minutes < 16 * 60 + 30;
}
