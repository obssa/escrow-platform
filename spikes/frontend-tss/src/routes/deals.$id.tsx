import { createFileRoute, useRouter } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { useState } from "react";
import { DealPage } from "../../../frontend-shared/DealPage.js";
import { acceptTerms, confirmPoint, getDeal, KEY_POINTS } from "../../../frontend-shared/deal.js";

/** Server functions: their bodies run on the server; the browser gets only a call stub. */
const loadDeal = createServerFn({ method: "GET" })
  .validator((id: string) => id)
  .handler(async ({ data }) => ({ deal: await getDeal(data), keyPoints: [...KEY_POINTS] }));

const confirm = createServerFn({ method: "POST" })
  .validator((input: { id: string; point: string }) => input)
  .handler(async ({ data }) => confirmPoint(data.id, data.point));

const accept = createServerFn({ method: "POST" })
  .validator((id: string) => id)
  .handler(async ({ data }) => acceptTerms(data));

export const Route = createFileRoute("/deals/$id")({
  loader: ({ params }) => loadDeal({ data: params.id }),
  head: () => ({ meta: [{ title: "Review the deal" }] }),
  component: DealRoute,
});

function DealRoute() {
  const { deal, keyPoints } = Route.useLoaderData();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await work();
      await router.invalidate();
    } finally {
      setBusy(false);
    }
  };
  return (
    <DealPage
      deal={deal}
      keyPoints={keyPoints}
      busy={busy}
      // A button that calls the server function. Without JavaScript it does nothing.
      confirmControl={(point, label) => (
        <button type="button" onClick={() => run(() => confirm({ data: { id: deal.id, point } }))}>
          {label}
        </button>
      )}
      acceptControl={(ready) => (
        <button className="accept" type="button" disabled={!ready} onClick={() => run(() => accept({ data: deal.id }))}>
          Accept the terms
        </button>
      )}
    />
  );
}
