/**
 * The service's measurements, in Prometheus's text format (docs/02, section 11): request counts and timings, the
 * worker's health, and what the database says about queues and money on its way. Numbers and fixed names only: a
 * label is never an id, an address or anything a caller typed, so nothing personal can reach the monitoring and no
 * caller can make the number of series grow.
 *
 * Written by hand rather than with a client library: a few dozen lines, and no new dependency in the process that
 * moves money.
 */

export type Labels = Readonly<Record<string, string>>;

/** One value read at the moment of a scrape, such as a queue's length. */
export interface Sample {
  readonly name: string;
  readonly help: string;
  readonly labels?: Labels;
  readonly value: number;
}

/**
 * Where a request's time falls, in seconds. 0.3 and 0.5 are the read and write targets of docs/02, section 9, so the
 * share of requests inside each target is read straight off the buckets.
 */
export const DURATION_BUCKETS: readonly number[] = [0.025, 0.05, 0.1, 0.25, 0.3, 0.5, 1, 2.5, 5, 10];

interface Series {
  readonly labels: Labels;
  /** The value; for a histogram, how many were seen. */
  value: number;
  /** For a histogram: how many fell at or under each bucket's bound (empty for the others). */
  readonly counts: number[];
  /** For a histogram: the sum of what was seen (0 for the others). */
  sum: number;
}

interface Family {
  readonly type: "counter" | "gauge" | "histogram";
  readonly help: string;
  readonly series: Map<string, Series>;
}

const NAME = /^[a-z_][a-z0-9_]*$/;

const escaped = (value: string): string => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");

const labelText = (labels: Labels, extra?: readonly [string, string]): string => {
  const pairs = Object.entries(labels).sort(([a], [b]) => (a < b ? -1 : 1));
  if (extra !== undefined) pairs.push([...extra]);
  return pairs.length === 0 ? "" : `{${pairs.map(([key, value]) => `${key}="${escaped(value)}"`).join(",")}}`;
};

const number = (value: number): string => (Number.isFinite(value) ? String(value) : value > 0 ? "+Inf" : value < 0 ? "-Inf" : "NaN");

export class Metrics {
  readonly #families = new Map<string, Family>();

  #series(name: string, type: Family["type"], help: string, labels: Labels): Series {
    if (!NAME.test(name)) throw new Error(`not a measurement name: ${name}`);
    let family = this.#families.get(name);
    if (family === undefined) {
      family = { type, help, series: new Map() };
      this.#families.set(name, family);
    } else if (family.type !== type) throw new Error(`${name} is a ${family.type}, not a ${type}`);
    const key = labelText(labels);
    let series = family.series.get(key);
    if (series === undefined) {
      series = { labels, value: 0, counts: type === "histogram" ? DURATION_BUCKETS.map(() => 0) : [], sum: 0 };
      family.series.set(key, series);
    }
    return series;
  }

  /** Adds to a count that only grows, such as requests answered. */
  count(name: string, help: string, labels: Labels = {}, by = 1): void {
    this.#series(name, "counter", help, labels).value += by;
  }

  /** Sets a value that goes up and down, such as when the worker last finished a round. */
  set(name: string, help: string, labels: Labels, value: number): void {
    this.#series(name, "gauge", help, labels).value = value;
  }

  /** Records how long something took, in seconds, into the buckets of `DURATION_BUCKETS`. */
  observe(name: string, help: string, labels: Labels, seconds: number): void {
    const series = this.#series(name, "histogram", help, labels);
    series.value += 1;
    series.sum += seconds;
    DURATION_BUCKETS.forEach((bound, index) => {
      if (seconds <= bound) series.counts[index] = (series.counts[index] as number) + 1;
    });
  }

  /** Everything recorded, then the samples read now, in Prometheus's text format (version 0.0.4). */
  render(samples: readonly Sample[] = []): string {
    const lines: string[] = [];
    const head = (name: string, type: string, help: string): void => {
      lines.push(`# HELP ${name} ${help.replace(/\\/g, "\\\\").replace(/\n/g, "\\n")}`, `# TYPE ${name} ${type}`);
    };
    for (const [name, family] of this.#families) {
      head(name, family.type, family.help);
      for (const series of family.series.values()) {
        if (family.type !== "histogram") {
          lines.push(`${name}${labelText(series.labels)} ${number(series.value)}`);
          continue;
        }
        DURATION_BUCKETS.forEach((bound, index) => {
          lines.push(`${name}_bucket${labelText(series.labels, ["le", String(bound)])} ${series.counts[index] as number}`);
        });
        lines.push(`${name}_bucket${labelText(series.labels, ["le", "+Inf"])} ${series.value}`);
        lines.push(`${name}_sum${labelText(series.labels)} ${number(series.sum)}`);
        lines.push(`${name}_count${labelText(series.labels)} ${series.value}`);
      }
    }
    // A family's lines must come together, whatever order the samples came in.
    const read = new Map<string, { readonly help: string; readonly lines: string[] }>();
    for (const sample of samples) {
      if (!NAME.test(sample.name)) throw new Error(`not a measurement name: ${sample.name}`);
      if (this.#families.has(sample.name)) throw new Error(`${sample.name} is recorded and read both`);
      const family = read.get(sample.name) ?? { help: sample.help, lines: [] };
      family.lines.push(`${sample.name}${labelText(sample.labels ?? {})} ${number(sample.value)}`);
      read.set(sample.name, family);
    }
    for (const [name, family] of read) {
      head(name, "gauge", family.help);
      lines.push(...family.lines);
    }
    return `${lines.join("\n")}\n`;
  }
}
