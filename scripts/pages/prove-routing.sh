#!/usr/bin/env bash
# Shows, on the pinned wrangler's own local runtime, which requests run the Worker's
# script and which are answered from the files (free). Run it by hand when the wrangler
# pin, WORKER_COMPAT_DATE or WORKER_FIRST moves; it isn't a CI gate because it needs
# wrangler installed. It uses the engine's own config and header code, listens on this
# machine only and calls no Cloudflare API.
#
#   bash scripts/pages/prove-routing.sh <path to the wrangler binary>
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PAGES_WRANGLER="${1:?the path to the wrangler binary}"
wrangler="$(cd "$(dirname "${PAGES_WRANGLER}")" && pwd)/$(basename "${PAGES_WRANGLER}")"
# shellcheck source=../site-deploy.sh
source "${here}/../site-deploy.sh"
SITE=example.test
pages_workdir
stage="${PAGES_TMP}/stage" work="${PAGES_TMP}/work" port="${PROVE_PORT:-8797}" failed=0 ran=0
mkdir -p "${stage}/about" "${stage}/js"
printf 'home' >"${stage}/index.html"
printf 'not found page' >"${stage}/404.html"
printf 'about' >"${stage}/about/index.html"
printf 'app' >"${stage}/js/app.js"
printf '/*\n  X-Frame-Options: SAMEORIGIN\n  Cache-Control: no-transform\n/js/*\n  ! Cache-Control\n  Cache-Control: public, max-age=31536000, immutable\n' >"${stage}/_headers"
printf '/about /about/ 301\n/old /about/ 301\n' >"${stage}/_redirects"
worker_headers
worker_config example-test true
# The real script, with a mark on every answer it gives.
sed -i.bak 's/"main": "worker.js"/"main": "proof.js"/' "${work}/wrangler.json"
cat >"${work}/proof.js" <<'JS'
import worker from './worker.js'
export default {
  async fetch(request, env) {
    const answer = await worker.fetch(request, env)
    const headers = new Headers(answer.headers)
    headers.set('x-script-ran', 'yes')
    return new Response(answer.body, { status: answer.status, headers })
  },
}
JS
(
  cd "${work}"
  export WRANGLER_SEND_METRICS=false CI=true CLOUDFLARE_CF_FETCH_ENABLED=false
  export WRANGLER_LOG_PATH="${PAGES_TMP}/logs" XDG_CONFIG_HOME="${PAGES_TMP}/xdg"
  exec "${wrangler}" dev --local --ip 127.0.0.1 --port "${port}"
) >"${PAGES_TMP}/dev.txt" 2>&1 </dev/null &
server=$!
trap 'kill "${server}" 2>/dev/null || true; wait "${server}" 2>/dev/null || true; pages_cleanup' EXIT
for _ in $(seq 1 60); do
  curl -s -o /dev/null "http://127.0.0.1:${port}/" && break
  sleep 0.5
done

# expect <script|files> <status> <path> [curl arguments...]: who answers, and with what.
expect() {
  local who="$1" status="$2" path="$3" got by=files
  shift 3
  got="$(curl -s --path-as-is -D "${PAGES_TMP}/h" -o "${PAGES_TMP}/b" -w '%{http_code}' "$@" "http://127.0.0.1:${port}${path}")" || got=000
  ! grep -qi '^x-script-ran' "${PAGES_TMP}/h" || by=script
  ran=$((ran + 1))
  printf '%-7s %s  %s %s  %s\n' "${by}" "${got}" "${path}" "$*" "$(grep -i '^location' "${PAGES_TMP}/h" | tr -d '\r')"
  [[ "${by}" == "${who}" && "${got}" == "${status}" ]] || { echo "  WRONG: expected ${who} ${status}"; failed=1; }
}
has() { # has <header line, as a pattern>: on the last answer
  ran=$((ran + 1))
  grep -qi -- "$1" "${PAGES_TMP}/h" || { echo "  WRONG: no header $1"; sed 's/^/    /' "${PAGES_TMP}/h"; failed=1; }
}
hasnt() {
  ran=$((ran + 1))
  ! grep -qi -- "$1" "${PAGES_TMP}/h" || { echo "  WRONG: a header $1"; failed=1; }
}
expect files 200 /
has '^x-frame-options: SAMEORIGIN'
expect files 200 /js/app.js
has '^cache-control: public, max-age=31536000, immutable'
# A 404 never runs the script: a crawler, a browser, a HEAD, a POST, deep and odd paths.
expect files 404 /made-up
has '^x-frame-options: SAMEORIGIN'
expect files 404 /made-up -H 'Sec-Fetch-Mode: navigate'
expect files 404 /made-up -A 'Mozilla/5.0 (compatible; Googlebot/2.1)'
expect files 404 /made-up --head
expect files 405 /made-up -X POST
expect files 404 /wp-admin/setup.php?x=1
expect files 404 /js/missing.js
expect files 404 /api/other
expect files 301 '/old?a=1'
has '^location: /about/?a=1'
expect files 301 /about
expect files 307 /index.html
# The engine's own two rules match by host: the mark on the domain, noindex on workers.dev.
expect files 200 / -H 'Host: example.test'
has '^x-site-copy: worker'
hasnt '^x-robots-tag'
expect files 404 /made-up -H 'Host: example.test'
has '^x-site-copy: worker'
expect files 200 / -H 'Host: example-test.some-account.workers.dev'
has '^x-robots-tag: noindex'
hasnt '^x-site-copy'
# The listed paths do run it.
expect script 404 /404
has '^x-frame-options: SAMEORIGIN'
expect script 404 /404.html
expect script 404 /404/
expect script 404 /500.html
expect script 404 /500
expect script 503 /js/script.js
has '^x-frame-options: SAMEORIGIN'
expect script 503 /js/pa-abc.js
expect script 405 /api/event
[[ "${ran}" -ge 35 ]] || { echo "only ${ran} checks ran"; failed=1; }
((failed == 0)) || { tail -20 "${PAGES_TMP}/dev.txt"; exit 1; }
echo "Routing proven: ${ran} checks."
