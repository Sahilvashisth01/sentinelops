#!/usr/bin/env bash
# Local end-to-end stack for the Playwright suite, on the machine's own PostgreSQL and Redis:
#   Node API (:18080), Node worker (:18081), demo API (:18090), SMTP sink (:18025, HTTP :18026), Vite UI (:5173).
# Usage: infra/dev/e2e-stack.sh start|stop|restart-api|restart-worker|restart-demo|pause-all|redis-stop|redis-start|pg-stop|pg-start|status
# pause-all deactivates every monitor left by earlier runs (the demo API's up/down mode is shared by all of them).
# Env: E2E_DATABASE_URL (default postgresql://sentinelops:sentinelops@localhost:5432/sentinelops_e2e), E2E_REDIS_DB (default 6)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
RUN=/tmp/sentinelops-e2e
mkdir -p "$RUN"
export DATABASE_URL="${E2E_DATABASE_URL:-postgresql://sentinelops:sentinelops@localhost:5432/sentinelops_e2e}"
export REDIS_HOST=localhost REDIS_PORT=6379 REDIS_DB="${E2E_REDIS_DB:-6}"
export SSRF_ALLOWED_HOSTS=localhost,127.0.0.1 SSRF_ALLOWED_PORTS=80,443,18090
export SMTP_HOST=localhost SMTP_PORT=18025 MAIL_FROM=alerts@sentinelops.local
export CORS_ALLOWED_ORIGINS=http://localhost:5173 PUBLIC_BASE_URL=http://localhost:5173
export RATE_LIMIT_AUTH=200 LOG_LEVEL=info SCHEDULER_TICK_MS=500 NOTIFICATION_POLL_INTERVAL_MS=500

start_proc() { # name cmd...
  local name=$1; shift
  stop_proc "$name"
  nohup "$@" >> "$RUN/$name.log" 2>&1 &
  echo $! > "$RUN/$name.pid"
}
stop_proc() {
  local f="$RUN/$1.pid"
  [ -f "$f" ] || return 0
  local pid; pid=$(cat "$f")
  if kill -0 "$pid" 2>/dev/null; then kill -TERM "$pid"; for _ in $(seq 1 100); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done; kill -9 "$pid" 2>/dev/null || true; fi
  rm -f "$f"
}
wait_http() { for _ in $(seq 1 150); do curl -sf "$1" >/dev/null && return 0; sleep 0.2; done; echo "timeout waiting for $1" >&2; return 1; }
api() { (cd "$ROOT/sentinelops-backend" && SENTINELOPS_ROLE=api SERVER_PORT=18080 start_proc api node dist/main.js); wait_http localhost:18080/actuator/health; }
worker() { (cd "$ROOT/sentinelops-backend" && SENTINELOPS_ROLE=worker SERVER_PORT=18081 start_proc worker node dist/main.js); wait_http localhost:18081/actuator/health; }

case "${1:-}" in
  start)
    psql "${DATABASE_URL%/*}/postgres" -tAc "SELECT 1 FROM pg_database WHERE datname='${DATABASE_URL##*/}'" | grep -q 1 || psql "${DATABASE_URL%/*}/postgres" -c "CREATE DATABASE ${DATABASE_URL##*/}"
    (cd "$ROOT/sentinelops-backend" && npm run --silent build && node dist/db/migrate.js)
    start_proc demo env PORT=18090 node "$ROOT/infra/demo-api/server.js"
    start_proc smtp env SMTP_PORT=18025 HTTP_PORT=18026 node "$ROOT/infra/dev/smtp-sink.mjs"
    api; worker
    (cd "$ROOT/sentinelops-frontend" && VITE_BACKEND_URL=http://localhost:18080 start_proc vite npx vite --port 5173 --strictPort)
    wait_http localhost:5173/ ; wait_http localhost:18090/health; wait_http localhost:18026/messages
    echo "stack up";;
  stop) for p in vite worker api smtp demo; do stop_proc $p; done; echo "stack down";;
  restart-api) stop_proc api; sleep "${DOWN_SECONDS:-2}"; api;;
  restart-worker) stop_proc worker; sleep "${DOWN_SECONDS:-2}"; worker;;
  restart-demo) start_proc demo env PORT=18090 node "$ROOT/infra/demo-api/server.js"; wait_http localhost:18090/health;;
  pause-all) psql "$DATABASE_URL" -qc "UPDATE monitors SET active = false, status = 'PAUSED' WHERE active";;
  redis-stop) service redis-server stop >/dev/null;;
  pg-stop) service postgresql stop >/dev/null;;
  pg-start) service postgresql start >/dev/null; for _ in $(seq 1 50); do pg_isready -q && break; sleep 0.2; done;;
  redis-start) service redis-server start >/dev/null; for _ in $(seq 1 50); do redis-cli ping >/dev/null 2>&1 && break; sleep 0.2; done;;
  status) for p in demo smtp api worker vite; do f="$RUN/$p.pid"; if [ -f "$f" ] && kill -0 "$(cat "$f")" 2>/dev/null; then echo "$p up"; else echo "$p down"; fi; done;;
  *) echo "usage: $0 start|stop|restart-api|restart-worker|restart-demo|pause-all|redis-stop|redis-start|pg-stop|pg-start|status" >&2; exit 2;;
esac
