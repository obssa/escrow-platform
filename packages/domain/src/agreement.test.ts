import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type Agreement, accept, confirmPoint, isAgreed, KEY_POINTS, missingPoints, propose, requestChange, type Side } from "./agreement.js";
import { unwrap } from "./result.js";

const confirmAll = (a: Agreement, side: Side): Agreement => KEY_POINTS.reduce((acc, p) => unwrap(confirmPoint(acc, side, p)), a);

describe("proposing", () => {
  it("records the creator's acceptance of version 1 and nothing for the other side", () => {
    const a = unwrap(propose("buyer", "fp-1"));
    expect(a.version).toBe(1);
    expect(a.buyer).toEqual({ confirmed: [...KEY_POINTS], acceptedVersion: 1 });
    expect(a.seller).toEqual({ confirmed: [], acceptedVersion: null });
    expect(isAgreed(a)).toBe(false);
  });

  it("works the same when the seller creates the deal", () => {
    const a = unwrap(propose("seller", "fp-1"));
    expect(a.seller.acceptedVersion).toBe(1);
    expect(a.buyer.acceptedVersion).toBeNull();
  });

  it("needs a fingerprint", () => {
    expect(propose("buyer", "  ")).toEqual({ ok: false, error: { code: "EMPTY_FINGERPRINT" } });
  });
});

describe("confirming and accepting", () => {
  it("refuses acceptance until every key point is confirmed, and names what is missing", () => {
    let a = unwrap(propose("buyer", "fp-1"));
    expect(accept(a, "seller")).toEqual({ ok: false, error: { code: "POINTS_NOT_CONFIRMED", missing: [...KEY_POINTS] } });

    for (const point of KEY_POINTS.slice(0, 5)) a = unwrap(confirmPoint(a, "seller", point));
    expect(missingPoints(a, "seller")).toEqual(["safety"]);
    expect(accept(a, "seller")).toEqual({ ok: false, error: { code: "POINTS_NOT_CONFIRMED", missing: ["safety"] } });
    expect(isAgreed(a)).toBe(false);

    a = unwrap(confirmPoint(a, "seller", "safety"));
    a = unwrap(accept(a, "seller"));
    expect(isAgreed(a)).toBe(true);
  });

  it("confirming the same point twice changes nothing", () => {
    const once = unwrap(confirmPoint(unwrap(propose("buyer", "fp-1")), "seller", "price"));
    expect(unwrap(confirmPoint(once, "seller", "price"))).toBe(once);
  });

  it("refuses to accept or confirm again once accepted", () => {
    const a = unwrap(accept(confirmAll(unwrap(propose("buyer", "fp-1")), "seller"), "seller"));
    expect(accept(a, "seller")).toEqual({ ok: false, error: { code: "ALREADY_ACCEPTED" } });
    expect(accept(a, "buyer")).toEqual({ ok: false, error: { code: "ALREADY_ACCEPTED" } });
    expect(confirmPoint(a, "seller", "price")).toEqual({ ok: false, error: { code: "ALREADY_ACCEPTED" } });
  });
});

describe("asking for a change", () => {
  it("makes the next version, keeps the requester's acceptance and clears the other side", () => {
    const agreed = unwrap(accept(confirmAll(unwrap(propose("buyer", "fp-1")), "seller"), "seller"));
    const changed = unwrap(requestChange(agreed, "seller", "fp-2"));
    expect(changed.version).toBe(2);
    expect(changed.fingerprint).toBe("fp-2");
    expect(changed.seller).toEqual({ confirmed: [...KEY_POINTS], acceptedVersion: 2 });
    expect(changed.buyer).toEqual({ confirmed: [], acceptedVersion: null });
    expect(isAgreed(changed)).toBe(false);

    const again = unwrap(accept(confirmAll(changed, "buyer"), "buyer"));
    expect(isAgreed(again)).toBe(true);
  });

  it("refuses identical terms and an empty fingerprint", () => {
    const a = unwrap(propose("buyer", "fp-1"));
    expect(requestChange(a, "seller", "fp-1")).toEqual({ ok: false, error: { code: "SAME_TERMS" } });
    expect(requestChange(a, "seller", "")).toEqual({ ok: false, error: { code: "EMPTY_FINGERPRINT" } });
  });
});

describe("whatever the two sides do, in any order", () => {
  const side = fc.constantFrom<Side>("buyer", "seller");
  const action = fc.oneof(
    fc.record({ kind: fc.constant("confirm" as const), side, point: fc.constantFrom(...KEY_POINTS) }),
    fc.record({ kind: fc.constant("accept" as const), side }),
    fc.record({ kind: fc.constant("change" as const), side, fingerprint: fc.constantFrom("fp-1", "fp-2", "fp-3", "") }),
  );

  it("the deal is agreed only when both accepted the current version with every key point confirmed", () => {
    fc.assert(
      fc.property(side, fc.array(action, { maxLength: 60 }), (creator, actions) => {
        let a = unwrap(propose(creator, "fp-1"));
        for (const act of actions) {
          const before = a;
          const result =
            act.kind === "confirm"
              ? confirmPoint(a, act.side, act.point)
              : act.kind === "accept"
                ? accept(a, act.side)
                : requestChange(a, act.side, act.fingerprint);
          if (result.ok) a = result.value;

          // Versions only go up, and only a change request raises them.
          expect(a.version >= before.version).toBe(true);
          if (a.version > before.version) {
            expect(act.kind).toBe("change");
            expect(isAgreed(a)).toBe(false);
            expect(a.fingerprint).not.toBe(before.fingerprint);
          }

          for (const s of ["buyer", "seller"] as const) {
            const record = a[s];
            // Nobody can be recorded as accepting a version that does not exist yet.
            if (record.acceptedVersion !== null) expect(record.acceptedVersion <= a.version).toBe(true);
            // Accepting the current version always means every key point was confirmed.
            if (record.acceptedVersion === a.version) expect(missingPoints(a, s)).toEqual([]);
          }

          expect(isAgreed(a)).toBe(a.buyer.acceptedVersion === a.version && a.seller.acceptedVersion === a.version);
        }
      }),
    );
  });
});
