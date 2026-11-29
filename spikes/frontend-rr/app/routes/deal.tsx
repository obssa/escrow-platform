import { useFetcher, useLoaderData } from "react-router";
import { DealPage } from "../../../frontend-shared/DealPage.js";
import { acceptTerms, confirmPoint, getDeal, KEY_POINTS } from "../../../frontend-shared/deal.js";

/** Runs on the server. Never sent to the browser. */
export async function loader({ params }: { params: { id?: string } }) {
  return { deal: await getDeal(params.id ?? "demo"), keyPoints: [...KEY_POINTS] };
}

/** Runs on the server for every form submitted on this page. */
export async function action({ params, request }: { params: { id?: string }; request: Request }) {
  const form = await request.formData();
  const id = params.id ?? "demo";
  if (form.get("intent") === "accept") return { deal: await acceptTerms(id) };
  return { deal: await confirmPoint(id, String(form.get("point") ?? "")) };
}

export function meta() {
  return [{ title: "Review the deal" }];
}

export default function DealRoute() {
  const { deal, keyPoints } = useLoaderData<typeof loader>();
  const fetcher = useFetcher();
  return (
    <DealPage
      deal={deal}
      keyPoints={keyPoints}
      busy={fetcher.state !== "idle"}
      // A real form: without JavaScript the browser posts it and the server answers with the new page.
      confirmControl={(point, label) => (
        <fetcher.Form method="post">
          <input type="hidden" name="point" value={point} />
          <button type="submit" name="intent" value="confirm">
            {label}
          </button>
        </fetcher.Form>
      )}
      acceptControl={(ready) => (
        <fetcher.Form method="post">
          <button className="accept" type="submit" name="intent" value="accept" disabled={!ready}>
            Accept the terms
          </button>
        </fetcher.Form>
      )}
    />
  );
}
