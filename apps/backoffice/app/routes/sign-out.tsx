import { signOut } from "../lib/session.server.js";

export async function loader({ request }: { request: Request }) {
  return signOut(request);
}
