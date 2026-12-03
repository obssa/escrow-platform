import { index, type RouteConfig, route } from "@react-router/dev/routes";

export default [
  index("routes/home.tsx"),
  route("sign-in", "routes/sign-in.tsx"),
  route("sign-in/code", "routes/sign-in.code.tsx"),
  route("sign-in/pin", "routes/sign-in.pin.tsx"),
  route("sign-in/passkey", "routes/sign-in.passkey.tsx"),
  route("account", "routes/account.tsx"),
  route("sign-out", "routes/sign-out.tsx"),
  route("language", "routes/language.tsx"),
  route("deals/new", "routes/deals.new.tsx"),
  route("deals/:id", "routes/deal.tsx"),
  route("l/:code", "routes/link.tsx"),
  route("business", "routes/business.tsx"),
  route("business/join", "routes/business.join.tsx"),
  route("business/:org", "routes/business.org.tsx", [
    index("routes/business.org._index.tsx"),
    route("deals", "routes/business.org.deals.tsx"),
    route("links", "routes/business.org.links.tsx"),
    route("links/new", "routes/business.org.links.new.tsx"),
    route("links/:link", "routes/business.org.links.link.tsx"),
    route("team", "routes/business.org.team.tsx"),
    route("statements", "routes/business.org.statements.tsx"),
    route("statements/export", "routes/business.org.statements.export.tsx"),
  ]),
] satisfies RouteConfig;
