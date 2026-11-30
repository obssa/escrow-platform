import { index, type RouteConfig, route } from "@react-router/dev/routes";

export default [
  index("routes/home.tsx"),
  route("sign-in", "routes/sign-in.tsx"),
  route("sign-out", "routes/sign-out.tsx"),
  route("language", "routes/language.tsx"),
  route("deals/new", "routes/deals.new.tsx"),
  route("deals/:id", "routes/deal.tsx"),
] satisfies RouteConfig;
