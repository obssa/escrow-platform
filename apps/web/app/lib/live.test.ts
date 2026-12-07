import { describe, expect, it, vi } from "vitest";
import { keepAction, type LiveOptions, liveUrl, POLL_MS, REOPEN_MS, rereader, type Source, watchDeal } from "./live.js";

/** A stand-in EventSource and clock: each test says what the server and the network do. */
class FakeSource implements Source {
  readyState = 0;
  closed = false;
  onerror: ((event: Event) => void) | null = null;
  readonly listeners = new Map<string, (() => void)[]>();
  constructor(readonly url: string) {}
  addEventListener(type: "ready" | "changed", listener: () => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  emit(type: "ready" | "changed"): void {
    this.readyState = 1;
    for (const listener of this.listeners.get(type) ?? []) listener();
  }
  fail(closed: boolean): void {
    this.readyState = closed ? 2 : 0;
    this.onerror?.(new Event("error"));
  }
  close(): void {
    this.closed = true;
    this.readyState = 2;
  }
}

function setUp(withEventSource = true) {
  const opened: FakeSource[] = [];
  const intervals = new Map<number, { run: () => void; ms: number }>();
  const timeouts = new Map<number, { run: () => void; ms: number }>();
  let serial = 0;
  let refreshed = 0;
  const options: LiveOptions = {
    refresh: () => {
      refreshed += 1;
    },
    open: withEventSource
      ? (url) => {
          const source = new FakeSource(url);
          opened.push(source);
          return source;
        }
      : undefined,
    every: (run, ms) => {
      intervals.set(++serial, { run, ms });
      return serial;
    },
    stopEvery: (handle) => intervals.delete(handle as number),
    after: (run, ms) => {
      timeouts.set(++serial, { run, ms });
      return serial;
    },
    stopAfter: (handle) => timeouts.delete(handle as number),
  };
  return { opened, intervals, timeouts, options, refreshed: () => refreshed };
}

describe("live deal status in the browser (ADR 0010)", () => {
  it("opens the deal's stream, as the organisation it is read for", () => {
    expect(liveUrl("d-1", null)).toBe("/deals/d-1/live");
    expect(liveUrl("d/1", "o-2")).toBe("/deals/d%2F1/live?org=o-2");
  });

  it("checks by itself until the stream is ready, then reads the deal again on each change", () => {
    const { opened, intervals, options, refreshed } = setUp();
    const stop = watchDeal("/deals/d/live", options);
    expect([...intervals.values()].map(({ ms }) => ms)).toEqual([POLL_MS]);
    const source = opened[0] as FakeSource;
    source.emit("ready");
    expect(intervals.size).toBe(0);
    // What changed while the stream was opening is read at once.
    expect(refreshed()).toBe(1);
    source.emit("changed");
    source.emit("changed");
    expect(refreshed()).toBe(3);
    stop();
    expect(source.closed).toBe(true);
  });

  it("while a lost stream comes back, checks by itself; once back, reads the deal for what it missed", () => {
    const { opened, intervals, timeouts, options, refreshed } = setUp();
    watchDeal("/deals/d/live", options);
    const source = opened[0] as FakeSource;
    source.emit("ready");
    source.fail(false);
    expect(intervals.size).toBe(1);
    expect(timeouts.size).toBe(0);
    source.emit("ready");
    expect(intervals.size).toBe(0);
    expect(refreshed()).toBe(2);
    expect(opened).toHaveLength(1);
  });

  it("a stream the server refused is opened again a minute later, checking by itself meanwhile; stopping stops it all", () => {
    const { opened, intervals, timeouts, options } = setUp();
    const stop = watchDeal("/deals/d/live", options);
    (opened[0] as FakeSource).fail(true);
    expect((opened[0] as FakeSource).closed).toBe(true);
    expect([...timeouts.values()].map(({ ms }) => ms)).toEqual([REOPEN_MS]);
    expect(intervals.size).toBe(1);
    // The minute passes.
    const [id, again] = [...timeouts.entries()][0] as [number, { run: () => void }];
    timeouts.delete(id);
    again.run();
    expect(opened).toHaveLength(2);
    (opened[1] as FakeSource).fail(true);
    expect(timeouts.size).toBe(1);
    stop();
    expect([timeouts.size, intervals.size]).toEqual([0, 0]);
  });

  it("without EventSource, only checks by itself", () => {
    const { intervals, options, refreshed } = setUp(false);
    const stop = watchDeal("/deals/d/live", options);
    const [poll] = [...intervals.values()];
    poll?.run();
    expect(refreshed()).toBe(1);
    stop();
    expect(intervals.size).toBe(0);
  });
});

describe("live deal status with the browser's own timers", () => {
  it("checks every 15 seconds while there is no stream, and stops when the page goes", () => {
    vi.useFakeTimers();
    try {
      let refreshed = 0;
      const stop = watchDeal("/deals/d/live", {
        refresh: () => {
          refreshed += 1;
        },
        open: undefined,
      });
      vi.advanceTimersByTime(POLL_MS * 2);
      expect(refreshed).toBe(2);
      stop();
      vi.advanceTimersByTime(POLL_MS * 2);
      expect(refreshed).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens a refused stream again after a minute, and not once the page has gone", () => {
    vi.useFakeTimers();
    try {
      const opened: FakeSource[] = [];
      const stop = watchDeal("/deals/d/live", {
        refresh: () => undefined,
        open: (url) => {
          const source = new FakeSource(url);
          opened.push(source);
          return source;
        },
      });
      (opened[0] as FakeSource).fail(true);
      vi.advanceTimersByTime(REOPEN_MS);
      expect(opened).toHaveLength(2);
      (opened[1] as FakeSource).fail(true);
      stop();
      vi.advanceTimersByTime(REOPEN_MS);
      expect(opened).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("reading the deal again", () => {
  it("one read at a time, none while hidden or offline; what was owed is read once the page is idle, shown and online", () => {
    const page = { busy: false, hidden: false, online: true, reads: 0 };
    const { refresh, settle } = rereader({
      busy: () => page.busy,
      hidden: () => page.hidden,
      online: () => page.online,
      read: () => {
        page.reads += 1;
      },
    });
    refresh();
    expect(page.reads).toBe(1);
    // A change heard while reading is read after it, once.
    page.busy = true;
    refresh();
    refresh();
    settle();
    expect(page.reads).toBe(1);
    page.busy = false;
    settle();
    settle();
    expect(page.reads).toBe(2);
    // Hidden: nothing until it is shown; offline: nothing until it is back.
    page.hidden = true;
    refresh();
    settle();
    expect(page.reads).toBe(2);
    page.hidden = false;
    page.online = false;
    settle();
    expect(page.reads).toBe(2);
    page.online = true;
    settle();
    expect(page.reads).toBe(3);
    // Nothing owed: nothing read.
    settle();
    expect(page.reads).toBe(3);
  });
});

describe("keepAction", () => {
  it("keeps an action's answer while the page reads again, and lets it go when the page goes somewhere", () => {
    const first = keepAction<{ code: string }>(null, "a", undefined);
    expect(first.data).toBeUndefined();
    // A form sent: a new location, with its answer.
    const answered = keepAction(first, "b", { code: "123456" });
    expect(answered.data).toEqual({ code: "123456" });
    // Read again on the same location: React Router has forgotten the answer, the page has not.
    expect(keepAction(answered, "b", undefined)).toBe(answered);
    // Another answer on the same location replaces it.
    expect(keepAction(answered, "b", { code: "654321" }).data).toEqual({ code: "654321" });
    // A link followed: a new location, no answer.
    expect(keepAction(answered, "c", undefined).data).toBeUndefined();
  });
});
