import { useRouteLoaderData } from "react-router";
import { isLang, type Lang } from "./i18n.js";
import { type Messages, messagesFor } from "./messages.js";

/** The language the root loader chose for this request, on the server and in the browser alike. */
export function useLang(): Lang {
  const data = useRouteLoaderData("root") as { readonly lang?: unknown } | undefined;
  return isLang(data?.lang) ? data.lang : "en";
}

export function useMessages(): Messages {
  return messagesFor(useLang());
}

/** For a route's meta function, which cannot use hooks: the words in the language the root loader chose. */
export function metaMessages(matches: readonly { readonly id: string; readonly loaderData?: unknown }[]): Messages {
  const root = matches.find((match) => match.id === "root")?.loaderData as { readonly lang?: unknown } | undefined;
  return messagesFor(isLang(root?.lang) ? root.lang : "en");
}
