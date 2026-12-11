#!/bin/bash
# Starts the three production images against a fresh database, as CI does after building them, and checks each answers:
# the API is ready (it ran every migration as the owner), the web app serves its home page and the back office its
# sign-in page. The settings are .env.example's local-only ones; nothing here is for a real deployment.
#   bash infra/docker/smoke.sh   (after building escrow-api:ci, escrow-web:ci and escrow-backoffice:ci)
set -euo pipefail
NET=escrow-smoke
DB="postgres://escrow_owner:local-owner@db:5432/escrow"
cleanup() {
  for c in api web backoffice; do echo "--- $c"; docker logs "smoke-$c" 2>&1 | tail -20 || true; done
  docker rm -f smoke-db smoke-api smoke-web smoke-backoffice >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT
wait_for() {
  for attempt in $(seq 1 60); do curl -fsS -o /dev/null "$1" && return 0; sleep 2; done
  echo "not answering: $1"; return 1
}

docker network create "$NET" >/dev/null
docker run -d --name smoke-db --network "$NET" --network-alias db -e POSTGRES_USER=escrow_owner -e POSTGRES_PASSWORD=local-owner -e POSTGRES_DB=escrow \
  -v "$PWD/infra/local/init.sql:/docker-entrypoint-initdb.d/init.sql:ro" postgres:18.7-alpine >/dev/null
# Over TCP: the image's first server, which runs init.sql, listens only on its socket; the real one comes after.
ready=0
for attempt in $(seq 1 60); do
  if docker exec smoke-db pg_isready -h 127.0.0.1 -U escrow_owner -d escrow >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
[ "$ready" = 1 ] || { echo "the database did not start"; exit 1; }

# As anywhere but one person's own computer: not the local sandbox (S1), and the back office's secret set, which the
# API needs when other computers can reach it.
OFFICE_SECRET=$(node -e 'process.stdout.write(require("node:crypto").randomBytes(24).toString("hex"))')
docker run -d --name smoke-api --network "$NET" -p 127.0.0.1:18080:8080 --env-file .env.example \
  -e HOST=0.0.0.0 -e PORT=8080 -e INSECURE_LOCAL_SANDBOX= -e STAFF_CLIENT_SECRET="$OFFICE_SECRET" \
  -e DATABASE_URL="postgres://escrow_api:local-app@db:5432/escrow" -e MIGRATION_DATABASE_URL="$DB" \
  -e AUDIT_DATABASE_URL="postgres://escrow_check:local-check@db:5432/escrow" escrow-api:ci >/dev/null
wait_for http://127.0.0.1:18080/readyz
# Not the local sandbox (security audit, S1): no test header is believed, and the routes that trust whoever calls are not there.
expect_status() {
  got=$(curl -s -o /dev/null -w '%{http_code}' "${@:2}")
  [ "$got" = "$1" ] || { echo "expected $1, got $got: ${*:2}"; exit 1; }
}
expect_status 401 -H "x-test-user: person_1" http://127.0.0.1:18080/v1/deals/d1
expect_status 404 http://127.0.0.1:18080/v1/test/sms/0911000000
expect_status 404 -X POST -H "content-type: application/json" -d '{"name":"A","role":"administrator"}' http://127.0.0.1:18080/v1/test/staff-invites

docker run -d --name smoke-web --network "$NET" -p 127.0.0.1:13000:3000 --env-file .env.example \
  -e HOST=0.0.0.0 -e PORT=3000 -e INSECURE_LOCAL_SANDBOX= -e API_URL=http://smoke-api:8080 -e PUBLIC_URL=http://localhost:13000 escrow-web:ci >/dev/null
wait_for http://localhost:13000/

docker run -d --name smoke-backoffice --network "$NET" -p 127.0.0.1:13100:3000 --env-file .env.example \
  -e HOST=0.0.0.0 -e PORT=3000 -e INSECURE_LOCAL_SANDBOX= -e STAFF_CLIENT_SECRET="$OFFICE_SECRET" -e API_URL=http://smoke-api:8080 -e PUBLIC_URL=http://localhost:13100 escrow-backoffice:ci >/dev/null
wait_for http://localhost:13100/sign-in

# Not as root, in any of them.
for c in api web backoffice; do test "$(docker exec "smoke-$c" id -u)" != 0; done
echo "All three images start and answer."
