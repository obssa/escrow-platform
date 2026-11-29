import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type Actor, defineMachine, eventsFrom, isTerminal, type Machine, problems, reachable, transition } from "./machine.js";
import {
  dealMachine,
  dealMayActivate,
  disputeMachine,
  disputeMayOpen,
  holdingAfterDisputeOpened,
  holdingMachine,
  paymentMachine,
  payoutMachine,
  releaseAllowed,
} from "./machines.js";
import { unwrap } from "./result.js";

const ACTORS: readonly Actor[] = ["buyer", "seller", "system", "operator"];
const all: readonly Machine<string, string>[] = [dealMachine, holdingMachine, paymentMachine, payoutMachine, disputeMachine];

const eventsOf = (m: Machine<string, string>) => [...new Set(m.transitions.map((t) => t.event))];

describe.each(all.map((m) => [m.name, m] as const))("%s machine", (_name, m) => {
  it("has a sound table", () => {
    expect(problems(m)).toEqual([]);
  });

  it("allows every listed move for its actors and refuses everyone else", () => {
    for (const t of m.transitions) {
      for (const actor of ACTORS) {
        const result = transition(m, t.from, t.event, actor);
        if (t.actors.includes(actor)) expect(result).toEqual({ ok: true, value: t.to });
        else expect(result).toEqual({ ok: false, error: { code: "WRONG_ACTOR", machine: m.name, state: t.from, event: t.event, actor } });
      }
    }
  });

  it("refuses every move that is not in the table", () => {
    for (const state of m.states) {
      for (const event of eventsOf(m)) {
        const listed = m.transitions.some((t) => t.from === state && t.event === event);
        if (listed) continue;
        for (const actor of ACTORS) {
          expect(transition(m, state, event, actor)).toEqual({ ok: false, error: { code: "NOT_ALLOWED", machine: m.name, state, event } });
        }
      }
    }
  });

  it("never leaves a terminal state", () => {
    for (const state of m.terminal) {
      expect(isTerminal(m, state)).toBe(true);
      expect(eventsFrom(m, state)).toEqual([]);
    }
  });

  it("can always still reach an end from any state", () => {
    for (const state of m.states) {
      const fromHere = reachable({ ...m, initial: state });
      expect(
        m.terminal.some((t) => fromHere.has(t)),
        `${state} is a trap`,
      ).toBe(true);
    }
  });

  it("stays inside the table under any sequence of events and actors, and stops for good at an end", () => {
    const events = eventsOf(m);
    const step = fc.tuple(fc.constantFrom(...events), fc.constantFrom(...ACTORS));
    fc.assert(
      fc.property(fc.array(step, { maxLength: 80 }), (steps) => {
        let state = m.initial;
        let ended = false;
        for (const [event, actor] of steps) {
          const result = transition(m, state, event, actor);
          if (ended) expect(result.ok).toBe(false);
          if (result.ok) {
            const move = m.transitions.find((t) => t.from === state && t.event === event);
            expect(move?.to).toBe(result.value);
            expect(move?.actors).toContain(actor);
            state = result.value;
          }
          expect(m.states).toContain(state);
          ended = isTerminal(m, state);
        }
      }),
    );
  });
});

describe("the table checker catches design mistakes", () => {
  const broken: Machine<string, string> = {
    name: "broken",
    states: ["A", "B", "C", "END", "ISLAND"],
    initial: "START",
    terminal: ["END", "GHOST"],
    transitions: [
      { from: "A", event: "go", to: "B", actors: ["system"] },
      { from: "A", event: "go", to: "C", actors: ["system"] },
      { from: "B", event: "jump", to: "NOWHERE", actors: [] },
      { from: "MISSING", event: "x", to: "A", actors: ["system"] },
      { from: "END", event: "again", to: "A", actors: ["system"] },
    ],
  };

  it("reports each kind of mistake", () => {
    const found = problems(broken);
    expect(found).toContain("initial state START is not listed");
    expect(found).toContain("terminal state GHOST is not listed");
    expect(found).toContain("unknown state NOWHERE");
    expect(found).toContain("unknown state MISSING");
    expect(found).toContain("B on jump has no actor");
    expect(found).toContain("terminal state END has a way out on again");
    expect(found).toContain("A on go is defined twice");
    expect(found).toContain("state ISLAND can never be reached");
    expect(found).toContain("state C is a dead end but is not marked terminal");
  });

  it("reachable returns nothing when the start is removed", () => {
    expect(reachable(dealMachine, ["DRAFT"]).size).toBe(0);
  });

  it("defineMachine keeps the rows in order", () => {
    const m = defineMachine({ name: "tiny", states: ["ON", "OFF"], initial: "OFF", terminal: ["ON"], rows: [["OFF", "switch", "ON", ["system"]]] });
    expect(m.transitions).toEqual([{ from: "OFF", event: "switch", to: "ON", actors: ["system"] }]);
    expect(problems(m)).toEqual([]);
  });
});

describe("deal rules", () => {
  it("walks the normal path from draft to completed", () => {
    const m: Machine<string, string> = dealMachine;
    let s = m.initial;
    const go = (event: string, actor: Actor) => {
      s = unwrap(transition(m, s, event, actor));
    };
    go("send", "buyer");
    go("both_accepted", "system");
    go("funded", "system");
    go("deliver", "seller");
    go("start_inspection", "system");
    go("accept", "buyer");
    go("all_released", "system");
    expect(s).toBe("COMPLETED");
  });

  it("cannot be active, accepted or completed without first being agreed", () => {
    const withoutAgreement = reachable(dealMachine, ["AGREED"]);
    for (const state of ["ACTIVE", "DELIVERED", "INSPECTING", "DISPUTED", "ACCEPTED", "COMPLETED"] as const) {
      expect(withoutAgreement.has(state), state).toBe(false);
    }
  });

  it("cannot be completed without being active", () => {
    expect(reachable(dealMachine, ["ACTIVE"]).has("COMPLETED")).toBe(false);
  });

  it("only the system can record that both sides accepted or that money arrived", () => {
    for (const actor of ["buyer", "seller", "operator"] as const) {
      expect(transition(dealMachine, "PROPOSED", "both_accepted", actor).ok).toBe(false);
      expect(transition(dealMachine, "AGREED", "funded", actor).ok).toBe(false);
    }
  });

  it("only the buyer accepts the delivery, and the seller cannot", () => {
    expect(transition(dealMachine, "INSPECTING", "accept", "buyer").ok).toBe(true);
    expect(transition(dealMachine, "INSPECTING", "accept", "seller").ok).toBe(false);
    // Either side may open a dispute while checking; when is for decideOpenDispute (the buyer, until the time is over).
    expect(transition(dealMachine, "INSPECTING", "open_dispute", "seller").ok).toBe(true);
  });

  it("a party can never decide its own dispute", () => {
    for (const event of ["decide_for_seller", "decide_for_buyer", "split_settled"] as const) {
      expect(transition(dealMachine, "DISPUTED", event, "buyer").ok).toBe(false);
      expect(transition(dealMachine, "DISPUTED", event, "seller").ok).toBe(false);
    }
  });

  it("changing terms after agreement sends the deal back to be accepted again", () => {
    expect(unwrap(transition(dealMachine, "AGREED", "change_terms", "seller"))).toBe("PROPOSED");
    expect(transition(dealMachine, "ACTIVE", "change_terms", "seller").ok).toBe(false);
  });
});

describe("holding rules: the money", () => {
  it("buyers and sellers can never move a holding directly", () => {
    for (const state of holdingMachine.states) {
      expect(eventsFrom(holdingMachine, state, "buyer"), state).toEqual([]);
      expect(eventsFrom(holdingMachine, state, "seller"), state).toEqual([]);
    }
  });

  it("cannot be released, frozen or split without first being fully funded", () => {
    const withoutFunding = reachable(holdingMachine, ["FUNDED"]);
    for (const state of ["FROZEN", "RELEASE_PENDING", "RELEASED", "SPLIT_PENDING", "SETTLED"] as const) {
      expect(withoutFunding.has(state), state).toBe(false);
    }
  });

  it("is released only after a confirmed payout, and refunded only after a confirmed refund", () => {
    expect(reachable(holdingMachine, ["RELEASE_PENDING"]).has("RELEASED")).toBe(false);
    expect(reachable(holdingMachine, ["REFUND_PENDING"]).has("REFUNDED")).toBe(false);
  });

  it("can be split only out of a frozen state", () => {
    expect(reachable(holdingMachine, ["FROZEN"]).has("SETTLED")).toBe(false);
    expect(transition(holdingMachine, "FUNDED", "decide_split", "operator").ok).toBe(false);
  });

  it("part payments keep it part-funded until the full amount arrives, and expiry refunds what was paid", () => {
    let s = unwrap(transition(holdingMachine, "UNFUNDED", "part_payment", "system"));
    s = unwrap(transition(holdingMachine, s, "part_payment", "system"));
    expect(s).toBe("PART_FUNDED");
    expect(unwrap(transition(holdingMachine, s, "funding_elapsed", "system"))).toBe("REFUND_PENDING");
    expect(unwrap(transition(holdingMachine, s, "full_payment", "system"))).toBe("FUNDED");
  });
});

describe("payment, payout and dispute rules", () => {
  it("only the system moves a payment attempt", () => {
    for (const state of paymentMachine.states) {
      for (const actor of ["buyer", "seller", "operator"] as const) expect(eventsFrom(paymentMachine, state, actor)).toEqual([]);
    }
  });

  it("a payout is confirmed only after being submitted, and only an operator approves one", () => {
    expect(reachable(payoutMachine, ["SUBMITTED"]).has("CONFIRMED")).toBe(false);
    expect(eventsFrom(payoutMachine, "AWAITING_APPROVAL", "system")).toEqual(["park"]);
    expect(eventsFrom(payoutMachine, "AWAITING_APPROVAL", "operator")).toEqual(["approve", "reject"]);
  });

  it("a payout that cannot be sent is parked for a person, and only an operator brings it back", () => {
    expect(eventsFrom(payoutMachine, "QUEUED", "system")).toEqual(["submit", "require_approval", "park"]);
    expect(eventsFrom(payoutMachine, "APPROVED", "system")).toEqual(["submit", "park"]);
    expect(eventsFrom(payoutMachine, "NEEDS_ATTENTION", "system")).toEqual([]);
    expect(eventsFrom(payoutMachine, "NEEDS_ATTENTION", "operator")).toEqual(["requeue"]);
  });

  it("a failed payout can be retried or handed to a person, never silently dropped", () => {
    expect(eventsFrom(payoutMachine, "FAILED")).toEqual(["retry", "give_up"]);
    expect(isTerminal(payoutMachine, "FAILED")).toBe(false);
    expect(isTerminal(payoutMachine, "NEEDS_ATTENTION")).toBe(false);
  });

  it("only an operator decides a dispute in review, and the parties get time to negotiate first", () => {
    expect(eventsFrom(disputeMachine, "IN_REVIEW", "operator")).toEqual(["decide", "refer_external"]);
    for (const actor of ["buyer", "seller", "system"] as const) expect(eventsFrom(disputeMachine, "IN_REVIEW", actor)).toEqual([]);
    expect(reachable(disputeMachine, ["NEGOTIATING"]).has("DECIDED")).toBe(false);
  });
});

describe("rules that connect the machines", () => {
  it("a deal activates only when every needed holding is fully funded", () => {
    expect(dealMayActivate([])).toBe(false);
    expect(dealMayActivate(["FUNDED"])).toBe(true);
    expect(dealMayActivate(["FUNDED", "FUNDED"])).toBe(true);
    expect(dealMayActivate(["FUNDED", "PART_FUNDED"])).toBe(false);
    expect(dealMayActivate(["FROZEN"])).toBe(false);
  });

  it("release needs an accepted deal and held, unfrozen money", () => {
    expect(releaseAllowed("ACCEPTED", "FUNDED")).toBe(true);
    expect(releaseAllowed("ACCEPTED", "FROZEN")).toBe(false);
    expect(releaseAllowed("INSPECTING", "FUNDED")).toBe(false);
    expect(releaseAllowed("ACCEPTED", "RELEASED")).toBe(false);
  });

  it("opening a dispute freezes held money and touches nothing else", () => {
    expect(holdingAfterDisputeOpened("FUNDED")).toBe("FROZEN");
    for (const state of holdingMachine.states) {
      if (state !== "FUNDED") expect(holdingAfterDisputeOpened(state)).toBe(state);
    }
  });

  it("a dispute can open only while there is something to dispute", () => {
    for (const state of ["ACTIVE", "DELIVERED", "INSPECTING", "RETURNING"] as const) expect(disputeMayOpen(state)).toBe(true);
    for (const state of ["DRAFT", "PROPOSED", "AGREED", "ACCEPTED", "COMPLETED", "CANCELLED", "EXPIRED", "DISPUTED"] as const) {
      expect(disputeMayOpen(state)).toBe(false);
    }
  });
});
