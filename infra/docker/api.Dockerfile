# The API and its worker (one process; docs/02, section 10). Build from the repository's root:
#   docker build -f infra/docker/api.Dockerfile -t escrow-api .
# Settings come from the environment, as in .env.example; nothing secret is in the image. It runs the TypeScript source
# through tsx, as the sandbox does, so what runs is what was tested.
#
# The service migrates at start when MIGRATION_DATABASE_URL is set. To migrate as a separate job instead (the owner's
# login never given to the running service):
#   docker run --rm -e MIGRATION_DATABASE_URL=... escrow-api node --import tsx scripts/migrate.ts

# Node 24.22.3, pinned by digest (published 24 Nov 2026: older than the seven days the dependency rule asks for).
FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS install
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /src
COPY . .
# Only what the API needs at run time, exactly as the lockfile says.
RUN pnpm install --frozen-lockfile --prod --filter "@escrow/api..."
# Tests and their helpers are not shipped: nothing at run time imports them (security audit, Dec 2026, S6).
# (-exec, not -delete: GNU find refuses -delete with -prune.)
RUN find apps/api packages -path '*/node_modules' -prune -o -type f \( -name '*.test.ts' -o -name 'vitest*.ts' -o -name 'test-helpers.ts' \) -exec rm -f {} + \
 && rm -rf apps/api/test packages/*/test

FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
# Listening on every address inside the container; what is reachable is decided by the ports published. Set HOST in the
# environment only to narrow it: .env.example's 127.0.0.1 would make the API unreachable from outside the container.
# Measurements (METRICS_PORT, unset by default) listen on 127.0.0.1 unless METRICS_HOST says otherwise: a deployment
# whose scraper reaches the container from outside sets METRICS_HOST=0.0.0.0 itself, and never publishes that port to
# the load balancer (security audit, S6).
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080
WORKDIR /app
COPY --from=install /src/node_modules ./node_modules
COPY --from=install /src/package.json /src/pnpm-workspace.yaml /src/tsconfig.base.json ./
COPY --from=install /src/packages/domain ./packages/domain
COPY --from=install /src/packages/ledger ./packages/ledger
COPY --from=install /src/packages/payments ./packages/payments
COPY --from=install /src/apps/api ./apps/api
# Never as root; the files belong to root, so the process cannot change its own code.
USER node
WORKDIR /app/apps/api
EXPOSE 8080
CMD ["node", "--import", "tsx", "src/main.ts"]
