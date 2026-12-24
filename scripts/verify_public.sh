#!/usr/bin/env bash
# Post-deploy verification against a real published URL (never hardcode a URL).
# Usage: scripts/verify_public.sh https://your-project.pages.dev
set -euo pipefail
cd "$(dirname "$0")/.."

URL="${1:?usage: scripts/verify_public.sh https://your-project.pages.dev}"
URL="${URL%/}"

echo "== 1. Healthcheck + headers (curl) =="
root_headers="$(mktemp)"
embed_headers="$(mktemp)"
trap 'rm -f "$root_headers" "$embed_headers"' EXIT
code="$(curl -sS -o /dev/null -D "$root_headers" -w '%{http_code}' "$URL/")"
echo "GET $URL/ -> HTTP $code"
[[ "$code" == "200" ]] || { echo "FAIL: root status $code"; exit 1; }
grep -qi '^content-security-policy:.*default-src' "$root_headers" || { echo "FAIL: root CSP missing"; exit 1; }
grep -qi '^x-content-type-options: *nosniff' "$root_headers" || { echo "FAIL: nosniff missing"; exit 1; }
grep -qi '^referrer-policy: *no-referrer' "$root_headers" || { echo "FAIL: referrer-policy missing"; exit 1; }

code="$(curl -sSL -o /dev/null -D "$embed_headers" -w '%{http_code}' "$URL/embed.html")"
echo "GET $URL/embed.html (follow redirect) -> HTTP $code"
[[ "$code" == "200" ]] || { echo "FAIL: embed status $code"; exit 1; }
grep -qi '^content-security-policy:.*frame-ancestors '\''self'\''' "$embed_headers" || { echo "FAIL: embed frame-ancestors missing"; exit 1; }

for path in /data/metrics.json /core/gbdt.js /js/app.js /css/styles.css /assets/cover.png; do
  c="$(curl -sSI -o /dev/null -w '%{http_code}' "$URL$path")"
  acao="$(curl -sSI "$URL$path" | tr -d '\r' | awk -F': *' 'tolower($1)=="access-control-allow-origin"{print $2}')"
  echo "GET $path -> HTTP $c ACAO=${acao:-missing}"
  [[ "$c" == "200" && "$acao" == "*" ]] || { echo "FAIL: $path status/CORS"; exit 1; }
done
echo "Headers OK (style-src includes 'unsafe-inline'; documented residual risk)."

echo "== 2. Chrome smoke test against the published URL =="
BASE_URL="$URL" BROWSER_METRICS_OUT="${BROWSER_METRICS_OUT:-/tmp/published-browser-metrics.json}" \
  node --test app/tests/browser.test.mjs
