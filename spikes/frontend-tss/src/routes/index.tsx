import { createFileRoute, Link } from "@tanstack/react-router";

export const Route = createFileRoute("/")({ component: Home });

function Home() {
  return (
    <main className="page">
      <h1>Spike: TanStack Start</h1>
      <Link to="/deals/$id" params={{ id: "demo" }}>
        Open the demo deal
      </Link>
    </main>
  );
}
