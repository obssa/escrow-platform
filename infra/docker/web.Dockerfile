# The web app or the back office (docs/02, section 10), chosen with APP. Build from the repository's root:
#   docker build -f infra/docker/web.Dockerfile --build-arg APP=web -t escrow-web .
#   docker build -f infra/docker/web.Dockerfile --build-arg APP=backoffice -t escrow-backoffice .
# Settings come from the environment (API_URL, PUBLIC_URL, SESSION_SECRET and the client secret); none is in the image.

# Node 24.22.3, pinned by digest (published 24 Nov 2026: older than the seven days the dependency rule asks for).
FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS build
ARG APP
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /src
COPY . .
RUN test "$APP" = web || test "$APP" = backoffice
RUN pnpm install --frozen-lockfile --filter "@escrow/${APP}..."
# The build reads its settings once; this value is only for the build and is not kept in the image.
RUN SESSION_SECRET=only-for-the-build-never-used-0123456789 pnpm --filter "@escrow/${APP}" build
# Then only what it needs at run time.
RUN find . -name node_modules -type d -prune -exec rm -rf {} + && pnpm install --frozen-lockfile --prod --filter "@escrow/${APP}..."

FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
ARG APP
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
WORKDIR /app
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/package.json /src/pnpm-workspace.yaml ./
COPY --from=build /src/packages/domain ./packages/domain
COPY --from=build /src/apps/${APP}/package.json ./apps/${APP}/
COPY --from=build /src/apps/${APP}/node_modules ./apps/${APP}/node_modules
COPY --from=build /src/apps/${APP}/build ./apps/${APP}/build
USER node
WORKDIR /app/apps/${APP}
EXPOSE 3000
CMD ["node", "node_modules/@react-router/serve/bin.cjs", "./build/server/index.js"]
