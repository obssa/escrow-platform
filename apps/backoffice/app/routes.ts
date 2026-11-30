import { index, type RouteConfig, route } from "@react-router/dev/routes";

export default [
  index("routes/work.tsx"),
  route("deals/:id", "routes/deal.tsx"),
  route("disputes/:id", "routes/dispute.tsx"),
  route("payouts", "routes/payouts.tsx"),
  route("sign-in", "routes/sign-in.tsx"),
  route("sign-out", "routes/sign-out.tsx"),
] satisfies RouteConfig;
