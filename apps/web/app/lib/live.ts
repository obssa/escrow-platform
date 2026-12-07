/**
 * Live deal status in the browser (ADR 0010): the deal page listens to its stream and reads the deal again when it
 * hears `changed`. While the stream is down (not yet open, lost, refused, or no EventSource at all) the page checks
 * every 15 seconds by itself; a stream the server refused is tried again after a minute.
 */

/** The part of EventSource used here, so it can be stood in for in tests. */
export interface Source {
  readonly readyState: number;
  addEventListener(type: "ready" | "changed", listener: () => void): void;
  onerror: ((event: Event) => void) | null;
  close(): void;
}

export interface LiveOptions {
  /** Reads the deal again. */
  readonly refresh: () => void;
  /** Opens the stream; undefined where the browser has no EventSource. */
  readonly open: ((url: string) => Source) | undefined;
  readonly every?: (run: () => void, ms: number) => unknown;
  readonly stopEvery?: (handle: unknown) => void;
  readonly after?: (run: () => void, ms: number) => unknown;
  readonly stopAfter?: (handle: unknown) => void;
}

export const POLL_MS = 15_000;
export const REOPEN_MS = 60_000;
/** EventSource.CLOSED: the browser will not try again by itself. */
const CLOSED = 2;

/** Where a deal's stream is, as the page opened it: for an organisation too when it acts for one. */
export function liveUrl(dealId: string, organisation: string | null): string {
  const path = `/deals/${encodeURIComponent(dealId)}/live`;
  return organisation === null ? path : `${path}?${new URLSearchParams({ org: organisation }).toString()}`;
}

/** Starts listening; returns a function that stops everything it started. */
export function watchDeal(url: string, options: LiveOptions): () => void {
  const every = options.every ?? ((run, ms) => setInterval(run, ms));
  const stopEvery = options.stopEvery ?? ((handle) => clearInterval(handle as ReturnType<typeof setInterval>));
  const after = options.after ?? ((run, ms) => setTimeout(run, ms));
  const stopAfter = options.stopAfter ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let source: Source | null = null;
  let polling: unknown = null;
  let reopening: unknown = null;
  let stopped = false;

  const poll = (): void => {
    if (polling === null) polling = every(options.refresh, POLL_MS);
  };
  const quiet = (): void => {
    if (polling !== null) stopEvery(polling);
    polling = null;
  };
  const open = (): void => {
    reopening = null;
    if (stopped) return;
    if (options.open === undefined) {
      poll();
      return;
    }
    const opened = options.open(url);
    source = opened;
    opened.addEventListener("ready", () => {
      quiet();
      // What changed between reading the deal and the stream opening, or while it was lost, was not heard: read it now
      // (review of #191).
      options.refresh();
    });
    opened.addEventListener("changed", options.refresh);
    opened.onerror = () => {
      poll();
      // Lost, the browser tries again by itself; refused, it does not, and it is opened again later.
      if (opened.readyState === CLOSED && source === opened) {
        opened.close();
        source = null;
        reopening = after(open, REOPEN_MS);
      }
    };
  };

  // Until the stream says it is ready, the page checks by itself.
  poll();
  open();
  return () => {
    stopped = true;
    source?.close();
    source = null;
    quiet();
    if (reopening !== null) stopAfter(reopening);
    reopening = null;
  };
}

/** What the page says about itself, for `rereader`. */
export interface Page {
  /** Already reading the deal. */
  readonly busy: () => boolean;
  /** Nobody can see it: another tab, or the screen off. */
  readonly hidden: () => boolean;
  readonly online: () => boolean;
  /** Reads the deal again. */
  readonly read: () => void;
}

/**
 * Reads the deal when told to, one read at a time, and none while nobody looks or the device is offline (review of
 * #191): a read that is not made then is owed, and made by `settle` once the page is idle, shown and online again. So
 * a change heard during a read is not lost, a hidden page does not keep its session in use, and an offline one does
 * not show an error in place of the deal.
 */
export function rereader(page: Page): { readonly refresh: () => void; readonly settle: () => void } {
  let owed = false;
  const refresh = (): void => {
    if (page.busy() || page.hidden() || !page.online()) {
      owed = true;
      return;
    }
    owed = false;
    page.read();
  };
  return {
    refresh,
    settle: () => {
      if (owed) refresh();
    },
  };
}

/** An action's answer, and the location it was given at. */
export interface Kept<T> {
  readonly key: string;
  readonly data: T | undefined;
}

/**
 * What the page's last action answered, kept until the page goes somewhere. React Router forgets it each time the
 * page reads its data again, so a change heard on the stream would take away what that answer showed: the payment to
 * make, or the handover code, shown only once (#191). A new location (a link followed or a form sent) takes the new
 * answer, or none.
 */
export function keepAction<T>(kept: Kept<T> | null, key: string, data: T | undefined): Kept<T> {
  return data !== undefined || kept === null || kept.key !== key ? { key, data } : kept;
}
