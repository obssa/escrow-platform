import { redirect } from "react-router";
import { api } from "../lib/api.server.js";
import { membershipOf } from "../lib/business.server.js";
import { status } from "../lib/format.js";
import { langOf } from "../lib/lang.server.js";
import { messagesFor } from "../lib/messages.js";
import { requireSameOrigin, requireUser, throwIfSignedOut } from "../lib/session.server.js";
import { dealsCsv, type Export, exportFileName, exportKindOf, movementsCsv, periodOf } from "../lib/statement.js";

/**
 * A statement's file (ADR 0006, section 4). The API gives the rows and records the download; this turns them into CSV
 * in the reader's language and hands it over as an attachment. Nothing is kept here. A refusal goes back to the page.
 */

export async function action({ request, params }: { request: Request; params: { org?: string } }) {
  requireSameOrigin(request);
  const caller = await requireUser(request);
  const lang = langOf(request);
  const org = await membershipOf(request, caller, params.org ?? "");
  const form = await request.formData();
  const kind = exportKindOf(form.get("kind"));
  const period = periodOf(String(form.get("from") ?? ""), String(form.get("to") ?? ""));
  const back = (code: string) => redirect(`/business/${org.id}/statements?${new URLSearchParams({ ...(period ?? {}), problem: code }).toString()}`);
  if (kind === null || period === null) return back("INVALID_REQUEST");

  const made = await api<Export>("POST", `/v1/orgs/${org.id}/exports`, {
    user: caller,
    idempotencyKey: String(form.get("idempotencyKey") ?? ""),
    body: { kind, ...period },
  });
  if (!made.ok) {
    await throwIfSignedOut(request, made.problem);
    return back(made.problem.code);
  }

  const t = messagesFor(lang).business.statements.csv;
  const file =
    made.value.kind === "deals"
      ? dealsCsv(made.value.rows, { headings: t.dealHeadings, state: (state) => status(state, lang).label })
      : movementsCsv(made.value.rows, { headings: t.movementHeadings, event: (event) => t.events[event] ?? event, account: (account) => t.accounts[account] });
  return new Response(file, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${exportFileName(kind, period.from, period.to)}"`,
      // A statement is the organisation's own: never kept by a cache along the way.
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

/** Only sent to: opening the address shows the statements page. */
export function loader({ params }: { params: { org?: string } }) {
  return redirect(`/business/${encodeURIComponent(params.org ?? "")}/statements`);
}
