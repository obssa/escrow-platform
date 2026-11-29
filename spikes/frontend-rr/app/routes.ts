import { index, type RouteConfig, route } from "@react-router/dev/routes";

export default [index("routes/home.tsx"), route("deals/:id", "routes/deal.tsx")] satisfies RouteConfig;
