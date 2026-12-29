#!/usr/bin/env bash
# Runs the API load test at each concurrency level, sampling API, PostgreSQL and Redis CPU/RSS while it runs.
# Usage: tools/bench/run-api-load.sh [script=api-load.js] [levels="10 50 100 250"] [duration=60s]
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
SCRIPT=${1:-api-load.js}; LEVELS=${2:-"10 50 100 250"}; DURATION=${3:-60s}
K6=${K6:-k6}; OUT=/tmp/sentinelops-bench; PREFIX=${SCRIPT%-load.js}
export K6_NO_USAGE_REPORT=true
API_PID=$(cat $OUT/api1.pid); API2=""; [ -f $OUT/api2.pid ] && API2="api2=$(cat $OUT/api2.pid)"
for v in $LEVELS; do
  REDIS_PID=$(pgrep -o redis-server)
  node "$DIR/sample.mjs" "$OUT/res-$PREFIX-$v.json" api=$API_PID $API2 postgres=comm:postgres redis=$REDIS_PID k6=comm:k6 &
  SAMPLER=$!
  "$K6" run -q -e VUS=$v -e DURATION=$DURATION -e OUT="$OUT/$PREFIX-$v.json" ${BASES:+-e BASES=$BASES} "$DIR/$SCRIPT" >/dev/null 2>"$OUT/k6-$PREFIX-$v.err" || true
  kill -TERM $SAMPLER; wait $SAMPLER || true
  echo "## $PREFIX, $v VUs, $DURATION"; node "$DIR/summarize.mjs" "$OUT/$PREFIX-$v.json" "$OUT/res-$PREFIX-$v.json"; echo
  sleep 5
done
