#!/usr/bin/env bash
# Manual smoke test for a running 404Browser instance.
#
# Usage:
#   API_KEY="your-api-key" BASE_URL="http://127.0.0.1:3000" ./scripts/smoke-test.sh
# Optional:
#   TARGET_URL="https://example.com" (default)
set -euo pipefail

BASE_URL="${BASE_URL:-http://127.0.0.1:3000}"
BASE_URL="${BASE_URL%/}"
TARGET_URL="${TARGET_URL:-https://example.com}"

if [[ -z "${API_KEY:-}" ]]; then
  echo "API_KEY is required." >&2
  exit 1
fi
if ! command -v curl >/dev/null 2>&1 || ! command -v node >/dev/null 2>&1; then
  echo "curl and node are required." >&2
  exit 1
fi
case "$TARGET_URL" in
  *'"'* | *\\*)
    echo "TARGET_URL contains unsupported characters." >&2
    exit 1
    ;;
esac

AUTH_HEADER="Authorization: Bearer ${API_KEY}"

json_get() {
  printf '%s' "$1" | node -e '
    let input = "";
    process.stdin.on("data", (chunk) => { input += chunk; });
    process.stdin.on("end", () => {
      let value = JSON.parse(input);
      for (const key of process.argv[1].split(".")) value = value?.[key];
      if (value === undefined) {
        console.error("Missing JSON field: " + process.argv[1]);
        process.exit(1);
      }
      if (value === null) {
        console.log("null");
      } else {
        console.log(typeof value === "object" ? JSON.stringify(value) : String(value));
      }
    });
  ' "$2"
}

api() {
  curl -sS --max-time 60 -H "$AUTH_HEADER" "$@"
}

SESSION_ID=""
CLOSED=1
cleanup() {
  if [[ -n "$SESSION_ID" && "$CLOSED" == "0" ]]; then
    api -X DELETE "$BASE_URL/v1/sessions/$SESSION_ID" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

echo "== Health (no auth) =="
HEALTH=$(curl -sS --max-time 10 "$BASE_URL/health")
echo "$HEALTH"
if [[ "$(json_get "$HEALTH" status)" != "ok" ]]; then
  echo "Health check did not return status ok." >&2
  exit 1
fi

echo "== Metrics (authenticated) =="
METRICS=$(api "$BASE_URL/v1/metrics")
echo "$METRICS"
if [[ "$(json_get "$METRICS" success)" != "true" ]]; then
  echo "Metrics request failed. Check API_KEY and BASE_URL." >&2
  exit 1
fi

echo "== Create session =="
CREATE=$(api -X POST -H 'Content-Type: application/json' \
  -d '{"viewport":{"width":1280,"height":800},"locale":"en-US"}' \
  "$BASE_URL/v1/sessions")
echo "$CREATE"
SESSION_ID=$(json_get "$CREATE" session.id)
CLOSED=0
echo "Session id: $SESSION_ID"

echo "== Navigate: $TARGET_URL =="
NAVIGATE=$(api -X POST -H 'Content-Type: application/json' \
  -d "{\"url\":\"${TARGET_URL}\",\"waitUntil\":\"domcontentloaded\"}" \
  "$BASE_URL/v1/sessions/$SESSION_ID/navigate")
echo "$NAVIGATE"
echo "Title: $(json_get "$NAVIGATE" title)"

echo "== Page inspection =="
PAGE=$(api "$BASE_URL/v1/sessions/$SESSION_ID/page")
echo "URL: $(json_get "$PAGE" data.url)"
echo "Ready state: $(json_get "$PAGE" data.readyState)"
echo "Description: $(json_get "$PAGE" data.metadata.description)"

echo "== Content =="
CONTENT=$(api "$BASE_URL/v1/sessions/$SESSION_ID/content")
echo "Title: $(json_get "$CONTENT" data.title)"
echo "Characters: $(json_get "$CONTENT" data.characters) (truncated: $(json_get "$CONTENT" data.truncated))"

echo "== Screenshot =="
SHOT=$(api -X POST -H 'Content-Type: application/json' -d '{"fullPage":false}' \
  "$BASE_URL/v1/sessions/$SESSION_ID/screenshot")
echo "$SHOT"
SHOT_URL=$(json_get "$SHOT" data.screenshot.url)
SHOT_HTTP=$(curl -sS --max-time 30 -o /dev/null -w '%{http_code}' -H "$AUTH_HEADER" "$BASE_URL$SHOT_URL")
echo "Screenshot fetch HTTP status: $SHOT_HTTP"
if [[ "$SHOT_HTTP" != "200" ]]; then
  echo "Screenshot download failed." >&2
  exit 1
fi

echo "== Agent tools =="
TOOLS=$(api "$BASE_URL/v1/agent/tools")
TOOL_COUNT=$(printf '%s' "$TOOLS" | node -e '
  let input = "";
  process.stdin.on("data", (chunk) => { input += chunk; });
  process.stdin.on("end", () => console.log(JSON.parse(input).data.tools.length));
')
echo "Tools available: $TOOL_COUNT"

echo "== Agent execute: browser_navigate =="
AGENT_NAV=$(api -X POST -H 'Content-Type: application/json' \
  -d "{\"sessionId\":\"${SESSION_ID}\",\"tool\":\"browser_navigate\",\"arguments\":{\"url\":\"${TARGET_URL}\"}}" \
  "$BASE_URL/v1/agent/execute")
echo "$AGENT_NAV"

echo "== Agent execute: browser_close =="
AGENT_CLOSE=$(api -X POST -H 'Content-Type: application/json' \
  -d "{\"sessionId\":\"${SESSION_ID}\",\"tool\":\"browser_close\",\"arguments\":{}}" \
  "$BASE_URL/v1/agent/execute")
echo "$AGENT_CLOSE"
if [[ "$(json_get "$AGENT_CLOSE" success)" == "true" ]]; then
  CLOSED=1
fi

echo "Smoke test passed."
