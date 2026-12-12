#!/usr/bin/env bash
# Desktop e2e: real partslabd + the real desktop binary under Xvfb.
# Usage: desktop/e2e/run.sh <partslabd> <partslab-desktop built with --features selftest,tauri/custom-protocol>
set -euo pipefail
SERVER_BIN=$(realpath "$1"); APP_BIN=$(realpath "$2")
HERE=$(cd "$(dirname "$0")" && pwd)
DATA=$(mktemp -d); HOME_DIR=$(mktemp -d)
PORT=$((19000 + RANDOM % 500)); BASE="http://127.0.0.1:$PORT"
"$SERVER_BIN" --data-dir "$DATA" serve --listen "127.0.0.1:$PORT" --web-dir /nonexistent & SRV=$!
trap 'kill $SRV 2>/dev/null || true' EXIT
for _ in $(seq 1 50); do curl -fsS "$BASE/healthz" >/dev/null 2>&1 && break; sleep 0.1; done
OUT=$("$SERVER_BIN" --data-dir "$DATA" pair --url "$BASE")
CODE=$(sed -n 's/^Code: \([^ ]*\).*/\1/p' <<<"$OUT")
run() { # fresh HOME = fresh app data dir, kept across both phases
  HOME="$HOME_DIR" XDG_DATA_HOME="$HOME_DIR/.local/share" XDG_CONFIG_HOME="$HOME_DIR/.config" \
  WEBKIT_DISABLE_COMPOSITING_MODE=1 PARTSLAB_SELFTEST_JS="$HERE/selftest.js" \
  SELFTEST_PHASE="$1" SELFTEST_LINK="$BASE/#/pair?code=$CODE" SELFTEST_CODE="$CODE" \
  timeout 180 xvfb-run -a "$APP_BIN"
}
echo "== phase 1: pair, create, sync"; run pair | tee /tmp/desktop-e2e-1.log; grep -q 'SELFTEST PASS' /tmp/desktop-e2e-1.log
TOKEN=$("$SERVER_BIN" --data-dir "$DATA" token create --name e2e | sed -n 's/^  \([0-9a-f]\{64\}\)$/\1/p')
curl -fsS -H "Authorization: Bearer $TOKEN" "$BASE/api/v1/items?q=selftest" | grep -q '"total":1' \
  && echo "• server received the desktop's item (cross-origin sync works)"
echo "== phase 2: restart, data still there"; run reopen | tee /tmp/desktop-e2e-2.log; grep -q 'SELFTEST PASS' /tmp/desktop-e2e-2.log
echo "✓ desktop e2e passed"
