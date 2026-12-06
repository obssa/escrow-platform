import { describe, expect, it } from "vitest";
import { DURATION_BUCKETS, Metrics } from "./metrics.js";

describe("measurements in Prometheus's text format", () => {
  it("writes counts, values and timings, each family's lines together", () => {
    const metrics = new Metrics();
    metrics.count("requests_total", "Requests.", { route: "/a", method: "GET" });
    metrics.count("requests_total", "Requests.", { method: "GET", route: "/a" }, 2);
    metrics.count("requests_total", "Requests.", { method: "POST", route: "/a" });
    metrics.set("last_round_seconds", "When.", {}, 12.5);
    metrics.set("last_round_seconds", "When.", {}, 13);
    metrics.observe("duration_seconds", "Time.", { route: "/a" }, 0.2);
    metrics.observe("duration_seconds", "Time.", { route: "/a" }, 20);
    const text = metrics.render();
    expect(text).toContain(
      '# HELP requests_total Requests.\n# TYPE requests_total counter\nrequests_total{method="GET",route="/a"} 3\nrequests_total{method="POST",route="/a"} 1\n',
    );
    expect(text).toContain("# TYPE last_round_seconds gauge\nlast_round_seconds 13\n");
    expect(text).toContain("# TYPE duration_seconds histogram\n");
    // 0.2 s falls in every bucket from 0.25 up; 20 s in none but +Inf.
    expect(text).toContain('duration_seconds_bucket{route="/a",le="0.1"} 0\nduration_seconds_bucket{route="/a",le="0.25"} 1\n');
    expect(text).toContain('duration_seconds_bucket{route="/a",le="10"} 1\nduration_seconds_bucket{route="/a",le="+Inf"} 2\n');
    expect(text).toContain('duration_seconds_sum{route="/a"} 20.2\nduration_seconds_count{route="/a"} 2\n');
    expect(text.split("\n").filter((line) => line.startsWith("duration_seconds_bucket"))).toHaveLength(DURATION_BUCKETS.length + 1);
    expect(text.endsWith("\n")).toBe(true);
  });

  it("adds the values read at the scrape, grouped by name in the order first seen", () => {
    const metrics = new Metrics();
    const text = metrics.render([
      { name: "waiting", help: "Waiting.", labels: { topic: "a" }, value: 1 },
      { name: "paused", help: "Paused.", value: 0 },
      { name: "waiting", help: "Waiting.", labels: { topic: "b" }, value: 2 },
    ]);
    expect(text).toBe(
      '# HELP waiting Waiting.\n# TYPE waiting gauge\nwaiting{topic="a"} 1\nwaiting{topic="b"} 2\n# HELP paused Paused.\n# TYPE paused gauge\npaused 0\n',
    );
    expect(new Metrics().render()).toBe("\n");
  });

  it("escapes what a label or a help text holds, and writes numbers that are not finite as Prometheus does", () => {
    const metrics = new Metrics();
    metrics.set("odd", "Help with \\ and\na new line.", { label: 'a "quoted" \\ value\nnext' }, Number.POSITIVE_INFINITY);
    metrics.set("odd", "", { label: "low" }, Number.NEGATIVE_INFINITY);
    metrics.set("odd", "", { label: "none" }, Number.NaN);
    const text = metrics.render();
    expect(text).toContain("# HELP odd Help with \\\\ and\\na new line.\n");
    expect(text).toContain('odd{label="a \\"quoted\\" \\\\ value\\nnext"} +Inf\n');
    expect(text).toContain('odd{label="low"} -Inf\nodd{label="none"} NaN\n');
  });

  it("refuses a name Prometheus would not take, a family used as two kinds, and a value both recorded and read", () => {
    const metrics = new Metrics();
    expect(() => metrics.count("Bad-Name", "x")).toThrow("not a measurement name: Bad-Name");
    metrics.count("things_total", "x");
    expect(() => metrics.set("things_total", "x", {}, 1)).toThrow("things_total is a counter, not a gauge");
    expect(() => metrics.render([{ name: "things_total", help: "x", value: 1 }])).toThrow("things_total is recorded and read both");
    expect(() => metrics.render([{ name: "9lives", help: "x", value: 1 }])).toThrow("not a measurement name: 9lives");
  });
});
