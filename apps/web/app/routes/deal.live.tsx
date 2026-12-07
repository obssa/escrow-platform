import { apiStream } from "../lib/api.server.js";
import { actingFor } from "../lib/business.js";
import { addressOf, currentCaller } from "../lib/session.server.js";

/**
 * A deal's live status (ADR 0010): the API's stream of `changed` events, handed on to the deal page, which then reads
 * the deal again. The browser never talks to the API itself, and the stream says nothing about the deal.
 *
 * Anything but a stream answers 204, which tells the browser not to try again: the page then checks every 15 seconds
 * by itself. Signed out, not a party, or the service busy: the page shows what it is allowed to by its own loader.
 */

const quiet = (): Response => new Response(null, { status: 204, headers: { "cache-control": "no-store" } });

/**
 * The streams this server is passing on. When it is told to stop, they are ended at once: the server would otherwise
 * wait out each one's life before it stops (review of #191). The browser opens it again on a server still running.
 */
const open = new Set<AbortController>();
let ending = false;
export function endLiveStreams(): void {
  ending = true;
  for (const each of open) each.abort();
  open.clear();
}
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.once(signal, () => {
    endLiveStreams();
    // The server's own handler stops it (react-router-serve does). Where nothing else listens, as in development, the
    // signal does what it would have done without this one: it ends the process.
    if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
  });

export async function loader({ request, params }: { request: Request; params: { id?: string } }) {
  const caller = await currentCaller(request);
  if (caller === null || ending) return quiet();
  const organisation = actingFor(new URL(request.url));
  const mine = new AbortController();
  open.add(mine);
  const forget = (): void => void open.delete(mine);
  request.signal.addEventListener("abort", forget, { once: true });
  mine.signal.addEventListener("abort", forget, { once: true });
  const upstream = await apiStream(`/v1/deals/${encodeURIComponent(params.id ?? "")}/live`, {
    user: caller,
    address: addressOf(request),
    // Ended when the browser goes, or when this server stops.
    signal: AbortSignal.any([request.signal, mine.signal]),
    ...(organisation === null ? {} : { organisation }),
  });
  if (upstream === null) {
    forget();
    return quiet();
  }
  return new Response(upstream.body, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      // Never kept, and never compressed along the way: a compressor would hold each event back to fill its buffer.
      "cache-control": "no-store, no-transform",
      "x-content-type-options": "nosniff",
      "x-accel-buffering": "no",
    },
  });
}
