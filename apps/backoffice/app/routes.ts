import { index, type RouteConfig, route } from "@react-router/dev/routes";

export default [
  index("routes/work.tsx"),
  route("deals/:id", "routes/deal.tsx"),
  route("disputes/:id", "routes/dispute.tsx"),
  route("switches", "routes/switches.tsx"),
  route("payouts", "routes/payouts.tsx"),
  route("team", "routes/team.tsx"),
  route("org-keys", "routes/org-keys.tsx"),
  route("person-sessions", "routes/person-sessions.tsx"),
  route("sign-in", "routes/sign-in.tsx"),
  route("sign-in/passkey", "routes/sign-in.passkey.tsx"),
  route("enrol", "routes/enrol.tsx"),
  route("sign-out", "routes/sign-out.tsx"),
  route("confirm", "routes/confirm.tsx"),
] satisfies RouteConfig;
