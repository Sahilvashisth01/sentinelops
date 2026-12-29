#!/usr/bin/env bash
# Benchmark stack on the machine's own PostgreSQL and Redis, production mode (NODE_ENV=production):
#   API node 1 (:19080), API node 2 (:19082, only with "start2"), worker (:19081), fast target (:19090), webhook sink (:19091).
# Usage: tools/bench/bench-stack.sh start|start2|stop-api2|start-api1|stop|stop-worker|start-worker|status
# Rate limits are raised (not disabled: the limiter still runs on every request) so the load test measures capacity.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
RUN=/tmp/sentinelops-bench
mkdir -p "$RUN"
export NODE_ENV=production
export DATABASE_URL="${BENCH_DATABASE_URL:-postgresql://sentinelops:sentinelops@localhost:5432/sentinelops_bench}"
export REDIS_HOST=localhost REDIS_PORT=6379 REDIS_DB="${BENCH_REDIS_DB:-7}"
export JWT_SECRET=bench-jwt-secret-0123456789abcdef0123456789abcdef ENCRYPTION_KEY="$(printf 'b%.0s' $(seq 1 32) | base64)" OPS_PASSWORD=bench-ops-password
export EXPOSE_DEV_TOKENS=false SWAGGER_ENABLED=false
export SSRF_ALLOWED_HOSTS=localhost,127.0.0.1 SSRF_ALLOWED_PORTS=80,443,19090,19091
export CORS_ALLOWED_ORIGINS=http://localhost:5173 PUBLIC_BASE_URL=http://localhost:5173
export RATE_LIMIT_AUTH=1000000 RATE_LIMIT_API=1000000 RATE_LIMIT_WS_CONNECT=1000000 WS_MAX_SESSIONS_PER_USER=100000
export UV_THREADPOOL_SIZE=8
# Every bench monitor targets the same local host; the per-host cap (default 4) would otherwise be the limit.
export MAX_CONCURRENT_PER_HOST=${BENCH_PER_HOST:-32}
export LOG_LEVEL="${BENCH_LOG_LEVEL:-info}"

start_proc() { local name=$1; shift; stop_proc "$name"; nohup "$@" >> "$RUN/$name.log" 2>&1 & echo $! > "$RUN/$name.pid"; }
stop_proc() {
  local f="$RUN/$1.pid"; [ -f "$f" ] || return 0
  local pid; pid=$(cat "$f")
  if kill -0 "$pid" 2>/dev/null; then kill -TERM "$pid"; for _ in $(seq 1 150); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done; kill -9 "$pid" 2>/dev/null || true; fi
  rm -f "$f"
}
wait_http() { for _ in $(seq 1 150); do curl -sf "$1" >/dev/null && return 0; sleep 0.2; done; echo "timeout waiting for $1" >&2; return 1; }
api() { (cd "$ROOT/sentinelops-backend" && SENTINELOPS_ROLE=api SERVER_PORT=$2 start_proc "$1" node dist/main.js); wait_http "localhost:$2/actuator/health"; }
worker() { (cd "$ROOT/sentinelops-backend" && SENTINELOPS_ROLE=worker SERVER_PORT=19081 start_proc worker node dist/main.js); wait_http localhost:19081/actuator/health; }

case "${1:-}" in
  start)
    psql "${DATABASE_URL%/*}/postgres" -tAc "SELECT 1 FROM pg_database WHERE datname='${DATABASE_URL##*/}'" | grep -q 1 || psql "${DATABASE_URL%/*}/postgres" -qc "CREATE DATABASE ${DATABASE_URL##*/}"
    (cd "$ROOT/sentinelops-backend" && npm run --silent build && node dist/db/migrate.js >/dev/null)
    start_proc target env PORT=19090 node "$ROOT/tools/bench/target.mjs"
    start_proc sink env PORT=19091 node "$ROOT/tools/bench/target.mjs"
    api api1 19080
    [ "${NO_WORKER:-}" = 1 ] || worker
    wait_http localhost:19090/health; echo "bench stack up";;
  start2) api api2 19082; echo "api2 up";;
  stop-api2) stop_proc api2;;
  start-api1) api api1 19080;;
  start-worker) worker;;
  stop-worker) stop_proc worker;;
  stop) for p in api2 worker api1 sink target; do stop_proc $p; done; echo "bench stack down";;
  status) for p in target sink api1 api2 worker; do f="$RUN/$p.pid"; if [ -f "$f" ] && kill -0 "$(cat "$f")" 2>/dev/null; then echo "$p up $(cat "$f")"; else echo "$p down"; fi; done;;
  *) echo "usage: $0 start|start2|stop-api2|start-api1|stop|stop-worker|start-worker|status" >&2; exit 2;;
esac
