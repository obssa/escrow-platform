import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The alert rules (infra/monitoring/alerts.yml) against the code and the runbooks: every measurement a rule reads is one
 * the service writes, so a renamed measurement cannot silence an alert, and every rule has its section in
 * docs/runbooks.md, so whoever is woken knows what to do.
 */

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");

const rules = read("../../../../infra/monitoring/alerts.yml");
const runbooks = read("../../../../docs/runbooks.md");
const code = ["../platform/metrics.ts", "../http/server.ts", "./start.ts", "./metrics-server.ts", "./observed.ts"].map(read).join("\n");

/** The anchor GitHub gives a heading: lower case, spaces to dashes, other punctuation dropped. */
const anchor = (heading: string): string =>
  heading
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9 -]/g, "")
    .replace(/ /g, "-");

describe("the alert rules", () => {
  const alerts = [...rules.matchAll(/- alert: (\w+)\n\s+expr: (.+)\n[\s\S]*?runbook_url: docs\/runbooks\.md#([a-z0-9-]+)/g)].map(([, name, expr, section]) => ({
    name: name as string,
    expr: expr as string,
    section: section as string,
  }));

  it("are all read", () => {
    expect(alerts.length).toBe([...rules.matchAll(/- alert: /g)].length);
    expect(alerts.length).toBeGreaterThan(15);
  });

  it("read only measurements the service writes", () => {
    const written = new Set([...code.matchAll(/"(escrow_[a-z0-9_]+)"/g)].map(([, name]) => name));
    for (const { name, expr } of alerts)
      for (const [used] of expr.matchAll(/escrow_[a-z0-9_]+/g)) {
        // A histogram is written as one name and read by its parts.
        const base = used.replace(/_(bucket|sum|count)$/, "");
        expect(written.has(used) || written.has(base), `${name} reads ${used}`).toBe(true);
      }
  });

  it("each have their section in the runbooks", () => {
    const sections = new Set([...runbooks.matchAll(/^## (.+)$/gm)].map(([, heading]) => anchor(heading as string)));
    for (const { name, section } of alerts) expect(sections.has(section), `${name} points at #${section}`).toBe(true);
    expect(anchor("Books check failed")).toBe("books-check-failed");
  });
});
