import { describe, expect, it } from "vitest";
import { isPublicAddress, webhookUrlProblem } from "./public-address.js";

/** Where the service may send on an organisation's behalf (ADR 0007, section 3; OWASP API7:2023). */

describe("a public address", () => {
  it("is one on the public internet, in either family", () => {
    for (const address of ["93.184.215.14", "8.8.8.8", "196.188.0.1", "2a00:1450:4001:80b::200e", "2606:4700::6810:84e5"])
      expect(isPublicAddress(address), address).toBe(true);
  });

  it("is never this machine, a private network, a metadata service, or anything reserved", () => {
    for (const address of [
      "127.0.0.1",
      "127.8.9.10",
      "0.0.0.0",
      "10.1.2.3",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "192.0.2.10",
      "198.51.100.7",
      "203.0.113.9",
      "198.18.0.1",
      "224.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "fe80::1",
      "fd00::1",
      "fc12::3",
      "ff02::1",
      "2001:db8::1",
      "64:ff9b::7f00:1",
      "2002:7f00:1::",
      "::ffff:127.0.0.1",
      "::ffff:10.0.0.1",
      "::ffff:169.254.169.254",
      "::127.0.0.1",
      "::7f00:1",
      "::a9fe:a9fe",
      "fec0::1",
      "3fff::1",
      "5f00::1",
      "not an address",
      "",
    ])
      expect(isPublicAddress(address), address).toBe(false);
    // An IPv4 address written inside IPv6 is judged as itself.
    expect(isPublicAddress("::ffff:93.184.215.14")).toBe(true);
  });
});

describe("a webhook's address", () => {
  it("is https, by name, on its usual port, with nothing else in it", () => {
    for (const url of ["https://hooks.example.com/escrow", "https://shop.example.et:443/hooks?source=escrow", "https://a.b"])
      expect(webhookUrlProblem(url), url).toBeNull();
    expect(webhookUrlProblem("http://hooks.example.com/escrow")).toBe("NOT_HTTPS");
    expect(webhookUrlProblem("ftp://hooks.example.com")).toBe("NOT_HTTPS");
    for (const url of [
      "https://93.184.215.14/hook",
      "https://[2606:4700::6810:84e5]/hook",
      "https://localhost/hook",
      "https://intranet/hook",
      "https://printer.local/x",
      "https://db.internal/x",
      "https://example.com./x",
    ])
      expect(webhookUrlProblem(url), url).toBe("NOT_A_NAME");
    for (const url of [
      "https://hooks.example.com:8443/x",
      "https://user:pass@hooks.example.com/x",
      "https://hooks.example.com/x#part",
      "not a url",
      `https://hooks.example.com/${"a".repeat(500)}`,
    ])
      expect(webhookUrlProblem(url), url).toBe("NOT_ALLOWED");
  });
});
