import { data } from "react-router";
import { api, type Problem } from "./api.server.js";
import type { Membership } from "./business.js";
import { ORG_ID } from "./business.js";
import { fieldOfPath, limitMessage, problemMessage, termsCheckMessage } from "./format.js";
import type { Lang } from "./i18n.js";
import type { OrgLink } from "./link-form.js";
import { messagesFor } from "./messages.js";
import { type Caller, throwIfSignedOut } from "./session.server.js";

/** The business screens' server side: who the reader is in the organisation, its links, and the PIN step-up. */

/** The organisation, as the reader belongs to it; "not found" for anyone else, as the API answers them. */
export async function membershipOf(request: Request, caller: Caller, orgId: string): Promise<Membership> {
  if (!ORG_ID.test(orgId)) throw data("Not found", { status: 404 });
  const found = await api<{ readonly organisations: readonly Membership[] }>("GET", "/v1/orgs", { user: caller });
  if (!found.ok) await throwIfSignedOut(request, found.problem);
  const org = found.ok ? found.value.organisations.find((each) => each.id === orgId) : undefined;
  if (org === undefined) throw data("Not found", { status: 404 });
  return org;
}

/** The organisation's links, newest first, a page at a time: `after` is the previous page's `next`. */
export async function linksOf(
  request: Request,
  caller: Caller,
  orgId: string,
  lang: Lang,
  after: string | null = null,
): Promise<{ readonly links: readonly OrgLink[]; readonly next: string | null }> {
  const query = after === null ? "" : `?${new URLSearchParams({ after }).toString()}`;
  const found = await api<{ readonly links: readonly OrgLink[]; readonly next: string | null }>("GET", `/v1/orgs/${orgId}/links${query}`, { user: caller });
  if (found.ok) return found.value;
  await throwIfSignedOut(request, found.problem);
  if (found.problem.status === 404 || found.problem.status === 403) throw data("Not found", { status: 404 });
  throw data(problemMessage(found.problem.code, lang), { status: found.problem.status });
}

/** One of the organisation's links; a page "not found" when it is not there. */
export async function linkOf(request: Request, caller: Caller, orgId: string, linkId: string, lang: Lang): Promise<OrgLink> {
  const found = await api<OrgLink>("GET", `/v1/orgs/${orgId}/links/${encodeURIComponent(linkId)}`, { user: caller });
  if (found.ok) return found.value;
  await throwIfSignedOut(request, found.problem);
  if (found.problem.status === 404 || found.problem.status === 403) throw data("Not found", { status: 404 });
  throw data(problemMessage(found.problem.code, lang), { status: found.problem.status });
}

/**
 * The PIN given again before a change the API asks a step-up for (docs/04). For a real session the form carries it and
 * it is given to the API first; the test-mode name has no PIN. The reason it was refused, or null.
 */
export async function stepUp(request: Request, caller: Caller, form: FormData, lang: Lang): Promise<string | null> {
  if (caller.kind !== "account") return null;
  const stepped = await api("POST", "/v1/auth/step-up", { user: caller, body: { pin: String(form.get("pin") ?? "") } });
  if (stepped.ok) return null;
  await throwIfSignedOut(request, stepped.problem);
  return stepped.problem.code === "PIN_WRONG" ? messagesFor(lang).signIn.pinWrong(stepped.problem.triesLeft ?? 0) : problemMessage(stepped.problem.code, lang);
}

/**
 * What is wrong with written terms, in the reader's language (docs/05, section 6): the problem, then each mistake in the
 * terms from its code and each field the API could not read by the form's own label. English the API wrote itself is
 * shown only to English readers, and only for a code this app does not know yet.
 */
export function termsProblemLines(p: Problem, lang: Lang): string[] {
  const t = messagesFor(lang).newDeal;
  const labels = t as unknown as Readonly<Record<string, unknown>>;
  const checks = (p.checks ?? []).map((check, index) => termsCheckMessage(check, lang) ?? (lang === "en" ? (p.problems?.[index] ?? null) : null));
  const fields = [...new Set((p.issues ?? []).map((issue) => fieldOfPath(issue.path)))].map((field) => {
    const label = field === null ? null : labels[field];
    return typeof label === "string" ? t.checkField(label) : t.checkForm;
  });
  return [
    problemMessage(p.code, lang),
    ...checks.filter((line): line is string => line !== null),
    ...(p.checks === undefined && lang === "en" ? (p.problems ?? []) : []),
    ...new Set(fields),
    ...(p.reasons ?? []).map((reason) => limitMessage(reason, lang)),
  ];
}
