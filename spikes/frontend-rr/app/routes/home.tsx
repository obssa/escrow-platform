import { Link } from "react-router";

export default function Home() {
  return (
    <main className="page">
      <h1>Spike: React Router</h1>
      <Link to="/deals/demo">Open the demo deal</Link>
    </main>
  );
}
