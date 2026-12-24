#!/usr/bin/env bash
# Provision a disposable PostgreSQL database for this provider's tests, run
# them, and clean up. Never touches any production or shared server state
# beyond the throwaway database/schema this script creates and drops.
#
# Resolution order:
#   1. DSH_PG_PROTO_TEST_CONNECTION already exported -> use it as-is (external).
#   2. ~/.nova/db/test-postgresql.env reachable (short timeout) -> CREATE
#      DATABASE dsh_pg_proto_<ts> there, DROP it on exit.
#   3. Otherwise start a one-shot local docker postgres:17-alpine container on
#      127.0.0.1 with a random password, create the throwaway database there,
#      and stop the container on exit.
#
# Credentials are never printed; the connection string is passed to the tests
# through the environment only.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TS="$(date +%Y%m%d_%H%M%S)"
TEMP_DB="dsh_pg_proto_${TS}"

cleanup() {
  local exit_code=$?
  if [[ "${PG_MODE:-}" == "nova" ]]; then
    echo "[provision] dropping ${TEMP_DB} on the test server"
    PGPASSWORD="${NOVA_PG_PASSWORD}" psql -w -h "${NOVA_PG_HOST}" -p "${NOVA_PG_PORT}" \
      -U "${NOVA_PG_USER}" -d postgres -c "DROP DATABASE IF EXISTS ${TEMP_DB}" >/dev/null 2>&1 || true
  elif [[ "${PG_MODE:-}" == "docker" ]]; then
    echo "[provision] dropping ${TEMP_DB} and stopping container ${CONTAINER}"
    docker exec "${CONTAINER}" psql -U "${DOCKER_USER}" -d "${DOCKER_ADMIN_DB}" \
      -c "DROP DATABASE IF EXISTS ${TEMP_DB}" >/dev/null 2>&1 || true
    docker stop "${CONTAINER}" >/dev/null 2>&1 || true
  fi
  exit "${exit_code}"
}
trap cleanup EXIT

# ---------------------------------------------------------------------------
# Mode 1: an externally provided connection (CI, developer-supplied server).
if [[ -n "${DSH_PG_PROTO_TEST_CONNECTION:-}" ]]; then
  echo "[provision] using externally provided DSH_PG_PROTO_TEST_CONNECTION"
  export DSH_PG_PROTO_TEST_CONNECTION
  cd "${REPO_DIR}"
  node --test test/*.test.js
  exit 0
fi

# ---------------------------------------------------------------------------
# Mode 2: the ~/.nova test server, if reachable within 5 seconds.
NOVA_ENV="${HOME}/.nova/db/test-postgresql.env"
if [[ -f "${NOVA_ENV}" ]]; then
  # shellcheck disable=SC1090
  set -a; source "${NOVA_ENV}"; set +a
  export PGPASSWORD="${PG_TEST_PASSWORD}"
  if timeout 8 psql -w --connect-timeout=5 -h "${PG_TEST_HOST}" -p "${PG_TEST_PORT}" \
      -U "${PG_TEST_USER}" -d postgres -c "SELECT 1" >/dev/null 2>&1; then
    echo "[provision] test server ${PG_TEST_HOST}:${PG_TEST_PORT} reachable; creating ${TEMP_DB}"
    psql -w -h "${PG_TEST_HOST}" -p "${PG_TEST_PORT}" -U "${PG_TEST_USER}" -d postgres \
      -c "CREATE DATABASE ${TEMP_DB}" >/dev/null
    PG_MODE="nova"
    NOVA_PG_HOST="${PG_TEST_HOST}"
    NOVA_PG_PORT="${PG_TEST_PORT}"
    NOVA_PG_USER="${PG_TEST_USER}"
    NOVA_PG_PASSWORD="${PG_TEST_PASSWORD}"
    export DSH_PG_PROTO_TEST_CONNECTION="postgres://${PG_TEST_USER}:${PG_TEST_PASSWORD}@${PG_TEST_HOST}:${PG_TEST_PORT}/${TEMP_DB}"
    cd "${REPO_DIR}"
    node --test test/*.test.js
    exit 0
  fi
  echo "[provision] test server unreachable; falling back to a local docker container"
  unset PGPASSWORD
else
  echo "[provision] no ${NOVA_ENV}; using a local docker container"
fi

# ---------------------------------------------------------------------------
# Mode 3: one-shot local docker postgres.
CONTAINER="dsh-pg-proto-${TS}"
DOCKER_USER="pgproto"
DOCKER_ADMIN_DB="pgproto"
DOCKER_PORT="${DSH_PG_PROTO_DOCKER_PORT:-15499}"
PW="$(head -c 24 /dev/urandom | base64 | tr -d '/+=' | head -c 24)"
docker rm -f "${CONTAINER}" >/dev/null 2>&1 || true
docker run -d --name "${CONTAINER}" --rm \
  -e POSTGRES_USER="${DOCKER_USER}" \
  -e "POSTGRES_PASSWORD=${PW}" \
  -e POSTGRES_DB="${DOCKER_ADMIN_DB}" \
  -p "127.0.0.1:${DOCKER_PORT}:5432" \
  postgres:17-alpine >/dev/null
PG_MODE="docker"

# pg_isready also reports ready during initdb's temporary-server phase (the
# classic false-green trap), so wait for a real query on the admin database
# before creating the throwaway one.
for _ in $(seq 1 30); do
  if docker exec "${CONTAINER}" psql -w -U "${DOCKER_USER}" -d "${DOCKER_ADMIN_DB}" \
      -c "SELECT 1" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
docker exec "${CONTAINER}" psql -w -U "${DOCKER_USER}" -d "${DOCKER_ADMIN_DB}" \
  -c "CREATE DATABASE ${TEMP_DB}" >/dev/null
export DSH_PG_PROTO_TEST_CONNECTION="postgres://${DOCKER_USER}:${PW}@127.0.0.1:${DOCKER_PORT}/${TEMP_DB}"
echo "[provision] docker container ${CONTAINER} ready on 127.0.0.1:${DOCKER_PORT}; database ${TEMP_DB}"

cd "${REPO_DIR}"
node --test test/*.test.js
