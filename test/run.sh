#!/usr/bin/env bash
# Starts a throwaway Inngest dev server (no account), runs every case, stops it.
set -u
export INNGEST_PORT=${INNGEST_PORT:-8399} APP_PORT=${APP_PORT:-3457} DO_NOT_TRACK=1
export INNGEST_URL=http://localhost:$INNGEST_PORT INNGEST_DEV=http://localhost:$INNGEST_PORT
npx inngest-cli dev --no-discovery --port "$INNGEST_PORT" --connect-gateway-port $((INNGEST_PORT+1)) --connect-gateway-grpc-port $((INNGEST_PORT+2)) --connect-executor-grpc-port $((INNGEST_PORT+3)) -u "http://localhost:$APP_PORT/api/inngest" > "${TMPDIR:-/tmp}/inngest-dev-$INNGEST_PORT.log" 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null' EXIT
for _ in $(seq 40); do curl -sf "$INNGEST_URL/health" >/dev/null && break; sleep 0.5; done
npx tsx "${1:-test/scenarios.ts}"
