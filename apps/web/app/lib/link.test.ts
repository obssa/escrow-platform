import jsQR from "jsqr";
import { describe, expect, it } from "vitest";
import { providerCheckout } from "./deal.js";
import { LINK_CODE, linkAddress, linkPlainWords, type PublicLink } from "./link.js";
import { MESSAGES } from "./messages.js";
import { QR_MARGIN, qrDrawing, qrModules } from "./qr.js";

const ETB = (amount: string) => ({ amount, currency: "ETB" });

const link: PublicLink = {
  code: "abcdefghjk",
  seller: { name: "Abebe Electronics PLC" },
  version: 1,
  fingerprint: "f".repeat(64),
  terms: {
    category: "phone_electronics",
    item: { title: "Samsung Galaxy A54", condition: "New", included: "" },
    price: ETB("2000000"),
    feePayer: "buyer",
    delivery: { method: "shipped", hours: 72 },
    inspectionHours: 48,
    acceptancePoints: ["It switches on"],
    returnRule: "return_for_refund",
  },
  quote: { price: ETB("2000000"), fee: ETB("30000"), vat: ETB("4500"), buyerPays: ETB("2034500"), sellerReceives: ETB("2000000") },
  endsAt: null,
  unavailable: null,
};

/** Reads a QR code back, as a phone's camera would, from its modules drawn as pixels with the quiet zone. */
function decode(text: string): string | null {
  const modules = qrModules(text);
  const scale = 4;
  const side = (modules.length + 2 * QR_MARGIN) * scale;
  const pixels = new Uint8ClampedArray(side * side * 4).fill(255);
  modules.forEach((row, y) => {
    row.forEach((dark, x) => {
      if (!dark) return;
      for (let dy = 0; dy < scale; dy++)
        for (let dx = 0; dx < scale; dx++) {
          const at = (((y + QR_MARGIN) * scale + dy) * side + (x + QR_MARGIN) * scale + dx) * 4;
          pixels.fill(0, at, at + 3);
        }
    });
  });
  return jsQR(pixels, side, side)?.data ?? null;
}

describe("a payment link's page", () => {
  it("says the deal in plain words, in each language", () => {
    expect(linkPlainWords(link)).toBe(
      "You buy Samsung Galaxy A54 from Abebe Electronics PLC for ETB 20,345.00. The money is held until it is delivered, within 3 days of buying, and you have had 48 hours to check it. Then Abebe Electronics PLC is paid.",
    );
    expect(linkPlainWords(link, "am")).toContain("Abebe Electronics PLC");
    expect(linkPlainWords(link, "am")).toContain("3 ቀን");
    const within = MESSAGES.en.link.within;
    expect([within(1), within(5), within(24), within(48)]).toEqual(["1 hour", "5 hours", "1 day", "2 days"]);
    expect(MESSAGES.am.link.within(30)).toBe("30 ሰዓት");
  });

  it("asks only for codes a link can have, and shares its own address", () => {
    expect(["abcdefghjk", "23456789mn"].every((code) => LINK_CODE.test(code))).toBe(true);
    for (const code of ["abcdefghjl", "ABCDEFGHJK", "abcdefghj", "abcdefghjk1", "../../x"]) expect(LINK_CODE.test(code)).toBe(false);
    expect(linkAddress("https://app.example.et", "abcdefghjk")).toBe("https://app.example.et/l/abcdefghjk");
  });
});

describe("its QR code", () => {
  it("reads back as the link's address", () => {
    for (const address of ["https://app.example.et/l/abcdefghjk", "http://localhost:5173/l/23456789mn"]) expect(decode(address)).toBe(address);
  });

  it("is one path of whole modules inside a quiet zone of four", () => {
    const drawn = qrDrawing("https://app.example.et/l/abcdefghjk");
    expect(drawn.margin).toBe(4);
    expect(drawn.size).toBeGreaterThanOrEqual(21);
    expect(drawn.path).toMatch(/^(M\d+ \d+h1v1h-1z)+$/);
    // The finder pattern's top-left corner sits just inside the quiet zone.
    expect(drawn.path.startsWith("M4 4h1v1h-1z")).toBe(true);
  });
});

describe("paying at the provider", () => {
  it("sends the buyer to a real provider's checkout over https, never the simulator's or anything else", () => {
    expect(providerCheckout("https://checkout.chapa.co/checkout/payment/abc")).toBe("https://checkout.chapa.co/checkout/payment/abc");
    for (const address of [
      null,
      "https://pay.simulator.invalid/ref-1",
      "http://checkout.chapa.co/x",
      "javascript:alert(1)",
      "not a url",
      // Any other host, however close, is refused (review of #124).
      "https://evil.example/x",
      "https://checkout.chapa.co.evil.example/x",
      "https://user@checkout.chapa.co/x",
      "https://checkout.chapa.co:8443/x",
    ])
      expect(providerCheckout(address)).toBeNull();
  });
});
