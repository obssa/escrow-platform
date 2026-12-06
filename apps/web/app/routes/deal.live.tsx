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

export async function loader({ request, params }: { request: Request; params: { id?: string } }) {
  const caller = await currentCaller(request);
  if (caller === null) return quiet();
  const organisation = actingFor(new URL(request.url));
  const upstream = await apiStream(`/v1/deals/${encodeURIComponent(params.id ?? "")}/live`, {
    user: caller,
    address: addressOf(request),
    signal: request.signal,
    ...(organisation === null ? {} : { organisation }),
  });
  if (upstream === null) return quiet();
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
