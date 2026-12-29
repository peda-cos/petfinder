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
robots_headers="$(mktemp)"
robots_body="$(mktemp)"
sitemap_headers="$(mktemp)"
sitemap_body="$(mktemp)"
trap 'rm -f "$root_headers" "$embed_headers" "$robots_headers" "$robots_body" "$sitemap_headers" "$sitemap_body"' EXIT
code="$(curl -sS --max-time 30 -o /dev/null -D "$root_headers" -w '%{http_code}' "$URL/")"
echo "GET $URL/ -> HTTP $code"
[[ "$code" == "200" ]] || { echo "FAIL: root status $code"; exit 1; }
grep -qi '^content-security-policy:.*default-src' "$root_headers" || { echo "FAIL: root CSP missing"; exit 1; }
grep -qi '^x-content-type-options: *nosniff' "$root_headers" || { echo "FAIL: nosniff missing"; exit 1; }
grep -qi '^referrer-policy: *no-referrer' "$root_headers" || { echo "FAIL: referrer-policy missing"; exit 1; }
grep -qi "style-src 'self'" "$root_headers" || { echo "FAIL: root style-src 'self' missing"; exit 1; }
if grep -qi "unsafe-inline" "$root_headers"; then echo "FAIL: unsafe-inline present in root CSP"; exit 1; fi
grep -qi "frame-ancestors 'self'" "$root_headers" || { echo "FAIL: root frame-ancestors 'self' missing"; exit 1; }
grep -qi '^strict-transport-security: *max-age=' "$root_headers" || { echo "FAIL: HSTS missing on root"; exit 1; }
if grep -qi '^x-robots-tag:.*noindex' "$root_headers"; then echo "FAIL: X-Robots-Tag noindex on canonical root"; exit 1; fi
grep -qiE '^cache-control: *(no-cache|.*max-age=0)' "$root_headers" || { echo "FAIL: Cache-Control revalidation missing on root"; exit 1; }

code="$(curl -sS --max-time 30 -o "$robots_body" -D "$robots_headers" -w '%{http_code}' "$URL/robots.txt")"
echo "GET $URL/robots.txt -> HTTP $code"
[[ "$code" == "200" ]] || { echo "FAIL: robots.txt status $code"; exit 1; }
grep -qi '^content-type: *text/plain' "$robots_headers" || { echo "FAIL: robots.txt content-type not text/plain"; exit 1; }
grep -q 'User-agent:' "$robots_body" || { echo "FAIL: robots.txt missing User-agent"; exit 1; }
grep -q 'Sitemap:' "$robots_body" || { echo "FAIL: robots.txt missing Sitemap directive"; exit 1; }

code="$(curl -sS --max-time 30 -o "$sitemap_body" -D "$sitemap_headers" -w '%{http_code}' "$URL/sitemap.xml")"
echo "GET $URL/sitemap.xml -> HTTP $code"
[[ "$code" == "200" ]] || { echo "FAIL: sitemap.xml status $code"; exit 1; }
grep -qi '^content-type: .*xml' "$sitemap_headers" || { echo "FAIL: sitemap.xml content-type not XML"; exit 1; }
grep -q '<urlset' "$sitemap_body" || { echo "FAIL: sitemap.xml missing urlset"; exit 1; }

code="$(curl -sSL --max-time 30 -o /dev/null -D "$embed_headers" -w '%{http_code}' "$URL/embed.html")"
echo "GET $URL/embed.html (follow redirect) -> HTTP $code"
[[ "$code" == "200" ]] || { echo "FAIL: embed status $code"; exit 1; }
grep -qi "content-security-policy:.*frame-ancestors 'self'" "$embed_headers" || { echo "FAIL: embed frame-ancestors missing"; exit 1; }
if grep -qi "unsafe-inline" "$embed_headers"; then echo "FAIL: unsafe-inline present in embed CSP"; exit 1; fi

for path in /data/metrics.json /core/gbdt.js /js/app.js /css/styles.css /assets/cover.png; do
  hdrs="$(curl -sSI --max-time 30 "$URL$path")"
  c="$(printf '%s\n' "$hdrs" | awk 'NR==1{print $2}' | tr -d '\r')"
  acao="$(printf '%s\n' "$hdrs" | tr -d '\r' | awk -F': *' 'tolower($1)=="access-control-allow-origin"{print $2}')"
  echo "HEAD $path -> HTTP $c ACAO=${acao:-none}"
  case "$path" in
    /data/*|/core/*|/js/*)
      [[ "$c" == "200" && "$acao" == "null" ]] || { echo "FAIL: $path status/CORS"; exit 1; } ;;
    *)
      [[ "$c" == "200" && -z "$acao" ]] || { echo "FAIL: $path status/unexpected CORS"; exit 1; } ;;
  esac
done
echo "Headers OK (strict style-src, frame-ancestors self, HSTS, restricted CORS, robots/sitemap)."

echo "== 2. Chrome smoke test against the published URL =="
BASE_URL="$URL" BROWSER_METRICS_OUT="${BROWSER_METRICS_OUT:-/tmp/published-browser-metrics.json}" \
  node --test app/tests/browser.test.mjs
