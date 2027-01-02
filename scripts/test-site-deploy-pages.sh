#!/usr/bin/env bash
# The Cloudflare Worker backend of site-deploy.sh: which copy serves the domain and what
# each command then does (the table in docs/site-deploy.md), the fleet.json row, the upload
# guard, the headers a site must send, the token file, the config file, previews and the
# wrangler pin. wrangler, curl, npm and the nginx host's "remote" are stand-ins that share
# one pretend Cloudflare account (routes, versions, deployments): nothing is contacted, and
# the token, account and origin below are made up.
#
#   bash scripts/test-site-deploy-pages.sh            every part, side by side
#   bash scripts/test-site-deploy-pages.sh <part>     one of: nginx live routes config guard headers preview pin
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
DEPLOY="${SCRIPT_DIR}/site-deploy.sh"
PARTS=(nginx live routes config guard headers preview pin)
CHECKS=0

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

if [[ $# -eq 0 ]]; then
  logs="$(mktemp -d "${TMPDIR:-/tmp}/site-deploy-parts.XXXXXX")"
  trap 'rm -rf "${logs}"' EXIT
  pids=() total=0 bad=""
  for part in "${PARTS[@]}"; do
    bash "$0" "${part}" >"${logs}/${part}" 2>&1 &
    pids+=("$!")
  done
  for i in "${!PARTS[@]}"; do
    part="${PARTS[i]}"
    if ! wait "${pids[i]}"; then bad+=" ${part}"; echo "---- ${part}"; cat "${logs}/${part}"; continue; fi
    n="$(sed -n 's/^checks: \([0-9]*\)$/\1/p' "${logs}/${part}")"
    [[ "${n:-0}" -gt 0 ]] || fail "the part ${part} ran no checks"
    grep '^note:' "${logs}/${part}" || true
    total=$((total + n))
  done
  [[ -z "${bad}" ]] || fail "these parts failed:${bad}"
  [[ "${total}" -ge 1100 ]] || fail "only ${total} checks ran"
  echo "site-deploy Worker tests passed (${total} checks)."
  exit 0
fi
part="$1"

pass() { CHECKS=$((CHECKS + 1)); }
assert() { # assert <message> <command...>
  local msg="$1"
  shift
  "$@" || { [[ -z "${out:-}" || ! -f "${out}" ]] || cat "${out}"; fail "${msg}"; }
  pass
}

command -v rsync >/dev/null 2>&1 || fail "rsync is required"
command -v python3 >/dev/null 2>&1 || fail "python3 is required"

tmp="$(mktemp -d "${TMPDIR:-/tmp}/site-deploy-worker-test.XXXXXX")"
tmp="$(cd "${tmp}" && pwd -P)"
trap 'chmod -R u+rwx "${tmp}" 2>/dev/null; rm -rf "${tmp}"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.test GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.test
unset DEPLOY_ALLOW_UNMERGED DEPLOY_REASON PLAUSIBLE_ORIGIN CLOUDFLARE_ACCOUNT_ID CLOUDFLARE_ACCOUNT_ID_EXAMPLE_TEST CLOUDFLARE_API_TOKEN SITE_LIVE_URL SITE_NO_INDEX SITE_EXCLUDES SITE_ROLLBACK_NGINX_ONLY || true

# site-deploy.sh refuses a stale copy of itself, so run a copy that is its repo's merged tip.
source "${SCRIPT_DIR}/lib-fresh-helper.sh"
make_fresh_helper "${tmp}/fresh" "${SCRIPT_DIR}/.." >/dev/null
RUN_DEPLOY="${FRESH_HELPER_DIR}/site-deploy.sh"

# The engine's temp directories land here, so a leftover stage is easy to see.
engine_tmp="${tmp}/engine-tmp"
mkdir -p "${engine_tmp}"
export TMPDIR="${engine_tmp}"
export XDG_CACHE_HOME="${tmp}/cache"

# ---- stand-ins ---------------------------------------------------------------
TOKEN="cf-test-token-0123456789abcdefXYZ"
ORIGIN="https://stats.example.test"
ACCOUNT="0123456789abcdef0123456789abcdef"
ZONE="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
ROUTE="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
real_rsync="$(command -v rsync)"
shim="${tmp}/shim"
mkdir -p "${shim}"
# rsync: records its arguments; SHIM_RSYNC_FAIL=1 fails the upload to nginx only.
cat >"${shim}/rsync" <<SHIM
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "${tmp}/rsync-args"
if [[ "\${SHIM_RSYNC_FAIL:-0}" == 1 && "\$*" == *releases/* ]]; then
  echo "simulated rsync failure" >&2
  exit 23
fi
exec "${real_rsync}" "\$@"
SHIM
# The pretend account. curl and wrangler both act on ${CF}/state.json, so a deploy, a
# rollback or a route changes what the domain answers, as it would for real.
#   FAKE_API_FAIL    a regex on "<METHOD> <path>": those API calls answer 500
#   FAKE_API_FAIL_AFTER  the same, but only once a route was added or removed, or a version
#                    uploaded or rolled back, in this command: what a change can't read back
#   FAKE_API_BODY    answers every routes read with this text instead
#   FAKE_WRANGLER    fail: exits 9 and uploads nothing; late: uploads, then exits 9;
#                    lies: a rollback or delete says it worked and does nothing
#   FAKE_STALE       domain or worker: that address answers an old page; lag: the domain
#                    ignores a new route; stuck: the domain stays on the Worker
cat >"${tmp}/cloudflare.py" <<'PY'
import json, os, re, shutil, sys
home, tool, args = os.environ["CF"], sys.argv[1], sys.argv[2:]
token = os.environ["FAKE_TOKEN"]
path = home + "/state.json"
state = json.load(open(path))
def save():
    json.dump(state, open(path, "w"), indent=1)
def log(line):
    for name in ("/calls", "/this-run"):
        with open(home + name, "a") as out:
            out.write(line + "\n")
def tick():
    state["clock"] += 1
    return "2027-01-01T00:%02d:%02d.000000Z" % divmod(state["clock"], 60)
def active(name):
    worker = state["workers"].get(name)
    return worker and worker["deployments"][-1]["versions"][0]["version_id"]
def index(name):
    return open("%s/index-%s" % (home, active(name)), "rb").read()
def refuse(why):
    sys.stderr.write("stand-in %s: %s: %r\n" % (tool, why, args))
    sys.exit(64)
fault = os.environ.get("FAKE_WRANGLER", "")
if any(token in a for a in args):
    refuse("the token is an argument")

if tool == "wrangler":
    log("WRANGLER " + " ".join("[%s]" % a for a in args))
    log("WRANGLER_ENV token=%s account=%s metrics=%s" % ("ok" if os.environ.get("CLOUDFLARE_API_TOKEN") == token else "WRONG", os.environ.get("CLOUDFLARE_ACCOUNT_ID"), os.environ.get("WRANGLER_SEND_METRICS")))
    log("WRANGLER_CWD " + os.getcwd())
    flags = dict(a[2:].split("=", 1) for a in args if a.startswith("--") and "=" in a)
    if fault == "fail":
        print("debug: authenticating with " + token)
        print("A request to /accounts/0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f/workers failed")
        os.makedirs(os.environ["WRANGLER_LOG_PATH"], exist_ok=True)
        open(os.environ["WRANGLER_LOG_PATH"] + "/test.log", "w").write("log: request failed for /accounts/%s, Authorization: Bearer %s\n" % (os.environ["CLOUDFLARE_ACCOUNT_ID"], token))
        sys.exit(9)
    if args[0] == "deploy":
        if len(args) != 2 or not args[1].startswith("--message="):
            refuse("deploy takes --message alone")
        config = json.load(open("wrangler.json"))
        name = config["name"]
        shutil.rmtree(home + "/snap", ignore_errors=True)
        shutil.copytree("..", home + "/snap")
        if len(flags["message"]) > 100:
            refuse("a message over 100 characters")
        worker = state["workers"].setdefault(name, {"versions": [], "deployments": []})
        at = tick()
        version = "%08d-0000-4000-8000-000000000000" % state["clock"]
        page = "../stage/index.html"
        shutil.copy(page if os.path.exists(page) else "../stage/page.html", "%s/index-%s" % (home, version))
        worker["versions"].insert(0, {"id": version, "metadata": {"created_on": at, "author_email": "someone@example.com"}, "annotations": {"workers/message": flags["message"]}})
        worker["deployments"].append({"id": "d%d" % state["clock"], "created_on": at, "author_email": "someone@example.com", "versions": [{"version_id": version, "percentage": 100}]})
        worker["workers_dev"] = config["workers_dev"]
        if fault == "unroute":
            state["routes"] = []
        save()
        print("Uploaded %s by someone@example.com\n  https://%s.acct-login.workers.dev" % (name, name))
    elif args[0] == "rollback":
        name, version = flags["name"], args[1]
        if len(args) != 5 or args[4] != "--yes" or "message" not in flags:
            refuse("rollback takes <version> --name --message --yes")
        if fault != "lies":
            if version not in [v["id"] for v in state["workers"][name]["versions"]]:
                sys.exit(1)
            state["workers"][name]["deployments"].append({"id": "r", "created_on": tick(), "versions": [{"version_id": version, "percentage": 100}]})
            save()
        print("Author: someone@example.com\nWorker Version %s has been deployed to 100%% of traffic." % version)
    elif args[0] == "delete":
        if len(args) != 2:
            refuse("delete takes --name alone")
        if fault != "lies":
            state["workers"].pop(flags["name"], None)
            save()
    else:
        refuse("no such command")
    sys.exit(9 if fault == "late" else 0)

# curl
url = args[-1]
out = args[args.index("-o") + 1]
def answer(status, body, marked=False):
    if "-D" in args:
        open(args[args.index("-D") + 1], "w").write("HTTP/2 %s\r\n%s\r\n" % (status, "X-Site-Copy: worker\r\n" if marked else ""))
    with open(out, "wb") as f:
        f.write(body if isinstance(body, bytes) else json.dumps(body).encode())
    sys.stdout.write(str(status))
    sys.exit(0)
if not url.startswith("https://api.cloudflare.com/"):
    log("GET " + url)
    stale = os.environ.get("FAKE_STALE", "")
    host = url.split("/")[2]
    if host.endswith(".acct-login.workers.dev"):
        name = host.split(".")[0]
        if stale == "worker" or not state["workers"].get(name, {}).get("workers_dev"):
            answer(404, b"nothing here")
        answer(200, index(name))
    if stale == "domain" and url.endswith(host + "/"):
        answer(200, b"an old page")
    routed = [r for r in state["routes"] if r["pattern"] == host + "/*"]
    path = url.split(host, 1)[1]
    if path != "/":
        answer(state.get("on_nginx", {}).get(path, 404), b"a deeper page")
    if stale == "stuck" and not routed:
        answer(200, open(os.environ["SITE_ON_NGINX"] + "/current/index.html", "rb").read(), True)
    if routed and stale != "lag":
        answer(200, index(routed[0]["script"]), True)
    answer(200, open(os.environ["SITE_ON_NGINX"] + "/current/index.html", "rb").read())

method = args[args.index("-X") + 1]
api = url[len("https://api.cloudflare.com/client/v4"):]
log("API %s %s" % (method, api))
ok = lambda result, **more: answer(200, dict({"success": True, "errors": [], "result": result}, **more))
no = lambda status, code, message: answer(status, {"success": False, "errors": [{"code": code, "message": message}], "result": None})
if sys.stdin.read() != 'header = "Authorization: Bearer %s"\n' % token or args[args.index("-K") + 1] != "-":
    no(401, 10000, "Authentication error")
changed = re.search(r"^(API (POST|DELETE) .*routes|WRANGLER \[(deploy|rollback))", open(home + "/this-run").read(), re.M)
faults = [os.environ.get("FAKE_API_FAIL"), changed and (method == "GET" or "subdomain" in api) and os.environ.get("FAKE_API_FAIL_AFTER")]
if any(f and re.search(f, "%s %s" % (method, api)) for f in faults):
    no(500, 7000, "simulated failure for account %s, token %s" % (state["account"], token))
data = json.loads(args[args.index("--data") + 1]) if "--data" in args else None
scripts = "/accounts/%s/workers/scripts/" % state["account"]
if api.startswith("/zones?name="):
    name = re.match(r"/zones\?name=([^&]+)&per_page=50$", api).group(1)
    ok([z for z in state["zones"] if z["name"] == name])
elif re.fullmatch("/zones/[0-9a-f]{32}/workers/routes", api) and method == "GET":
    if os.environ.get("FAKE_API_BODY"):
        answer(200, os.environ["FAKE_API_BODY"].encode())
    ok(state["routes"])
elif re.fullmatch("/zones/[0-9a-f]{32}/workers/routes", api) and method == "POST":
    if data["script"] not in state["workers"]:
        no(400, 10007, "no such Worker")
    state["routes"].append(dict(data, id=os.environ["FAKE_ROUTE_ID"]))
    save()
    ok(state["routes"][-1])
elif method == "DELETE" and "/workers/routes/" in api:
    state["routes"] = [r for r in state["routes"] if r["id"] != api.rsplit("/", 1)[1]]
    save()
    ok({"id": "x"})
elif api == "/accounts/%s/workers/subdomain" % state["account"]:
    ok({"subdomain": "acct-login"})
elif api.startswith(scripts):
    name, what = api[len(scripts):].split("?")[0].split("/")
    worker = state["workers"].get(name)
    if not worker:
        no(404, 10007, "This Worker does not exist on your account.")
    if what == "deployments":
        ok({"deployments": worker["deployments"][::-1]})
    if what == "versions":
        ok({"items": worker["versions"]})
    if what == "subdomain" and method == "POST":
        worker["workers_dev"] = data["enabled"]
        save()
        ok(data)
no(404, 7003, "no such route in the stand-in: %s %s" % (method, api))
PY
for tool in curl wrangler; do
  printf '#!/usr/bin/env bash\nexec python3 "%s/cloudflare.py" %s "$@"\n' "${tmp}" "${tool}" >"${shim}/${tool}"
done
chmod +x "${shim}/rsync" "${shim}/curl" "${shim}/wrangler"
export CF="${tmp}/cf" FAKE_TOKEN="${TOKEN}" FAKE_ROUTE_ID="${ROUTE}"
mkdir -p "${CF}"
account_reset() { # an account with the zone, and no Worker and no route
  rm -rf "${CF:?}"/*
  printf '{ "account": "%s", "clock": 0, "workers": {}, "routes": [], "zones": [ { "id": "%s", "name": "example.test", "status": "active", "account": { "id": "%s" } } ] }\n' "${ACCOUNT}" "${ZONE}" "${ACCOUNT}" >"${CF}/state.json"
  : >"${CF}/calls"
}
state() { # state <python statement(s) on s>: edit the pretend account
  python3 -c 'import json, sys
p = sys.argv[1]; s = json.load(open(p)); exec(sys.argv[2]); json.dump(s, open(p, "w"))' "${CF}/state.json" "$1"
}
route() { state "s['routes'] = [{'id': '${ROUTE}', 'pattern': '${1:-example.test/*}', 'script': ${2:-'example-test'}}]"; }
account_reset

# ---- fixtures ----------------------------------------------------------------
token_file="${tmp}/cf.token"
env_file="${tmp}/cf.env"
printf '%s\n' "${TOKEN}" >"${token_file}"
chmod 600 "${token_file}"
printf '# config\nCLOUDFLARE_ACCOUNT_ID_EXAMPLE_TEST=%s\nPLAUSIBLE_ORIGIN="%s"\n' "${ACCOUNT}" "${ORIGIN}" >"${env_file}"

remote_root="${tmp}/srv"
site_dir="${remote_root}/example.test"
fleet="${tmp}/fleet.json"
row() { # row [<the "worker" value as JSON>]; no argument writes a row without the key
  printf '{ "projects": [ { "slug": "gorfednet/example.test", "tier": 1%s } ] }\n' "${1:+, \"worker\": $1}" >"${fleet}"
}

git init -q --bare -b main "${tmp}/origin.git"
git init -q -b main "${tmp}/seed"
printf 'tracked\n' >"${tmp}/seed/README"
git -C "${tmp}/seed" add README
git -C "${tmp}/seed" commit -q -m "one: the subject line"
git -C "${tmp}/seed" remote add origin "${tmp}/origin.git"
git -C "${tmp}/seed" push -q origin main
git clone -q "${tmp}/origin.git" "${tmp}/clone"
work="${tmp}/clone"
src="${work}/dist"
head_sha="$(git -C "${work}" rev-parse HEAD)"
mkdir -p "${src}/assets" "${src}/js/vendor"
printf 'SITE=example.test\nSITE_ROOT=%s\n' "${remote_root}" >"${work}/.deploy-env"
page() { printf '<!doctype html><title>%s</title>' "$1" >"${src}/index.html"; }
page one
printf '<!doctype html><title>not found</title>' >"${src}/404.html"
printf 'body{}' >"${src}/assets/app.css"
printf 'console.log(1)' >"${src}/js/app.js"
printf 'secret' >"${src}/.deploy-env"
printf '%s\n' "${head_sha}" >"${src}/.build-sha"
# A "/*" rule with every header a Worker must send. Each test that writes its own rules starts from it.
SAFE="/*
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  X-Frame-Options: DENY
  Strict-Transport-Security: max-age=31536000; includeSubDomains
  Content-Security-Policy: frame-ancestors 'none'
  Permissions-Policy: camera=()"
SAFE_JSON='"x-content-type-options": "nosniff", "referrer-policy": "strict-origin-when-cross-origin", "x-frame-options": "DENY", "strict-transport-security": "max-age=31536000; includeSubDomains", "content-security-policy": "frame-ancestors '"'none'"'", "permissions-policy": "camera=()"'
headers() { printf '%s\n' "$@" >"${src}/_headers"; }
headers "${SAFE}"

export SITE_SSH=local SITE_FLEET_FILE="${fleet}" SITE_LIVE_DELAY=0 SITE_LIVE_RETRIES=1
export SITE_WORKER_LIVE_DELAY=0 SITE_WORKER_LIVE_RETRIES=1 SITE_ON_NGINX="${site_dir}"
export SITE_CURL="${shim}/curl" SITE_WRANGLER="${shim}/wrangler" SITE_PAGES_TOKEN_FILE="${token_file}" SITE_PAGES_ENV_FILE="${env_file}"
export PATH="${shim}:${PATH}"
tick=0
out="${tmp}/out"
reset() {
  : >"${tmp}/rsync-args"
  : >"${CF}/calls"
}
run() { # run <args...>: in the site clone, with a unique release stamp; output in ${out}
  tick=$((tick + 1))
  : >"${CF}/this-run"
  (cd "${work}" && SITE_NOW="$(printf '20260101T00%02d%02dZ' "$((tick / 60))" "$((tick % 60))")" bash "${RUN_DEPLOY}" "$@") >"${out}" 2>&1
}
must_run() { # must_run <what> <args...>
  local what="$1"
  shift
  run "$@" || { cat "${out}"; fail "${what}: expected success"; }
  pass
  nothing_private "${what}"
}
refused() { # refused <what> <pattern> <args...>: exits non-zero and says <pattern>
  local what="$1" pattern="$2"
  shift 2
  if run "$@"; then cat "${out}"; fail "${what}: expected a refusal"; fi
  grep -q -- "${pattern}" "${out}" || { cat "${out}"; fail "${what}: the refusal does not say: ${pattern}"; }
  pass
  nothing_private "${what}"
}
nothing_private() { # no output ever holds the token, the origin, the account id, an email or the workers.dev name
  local word
  for word in "${TOKEN}" "${ORIGIN#https://}" "${ACCOUNT}" someone@example.com; do
    if grep -qF -- "${word}" "${out}"; then cat "${out}"; fail "$1: the output holds ${word}"; fi
  done
  if grep -v '^Preview: ' "${out}" | grep -qF acct-login; then cat "${out}"; fail "$1: the output holds the account's workers.dev name"; fi
  pass
}
calls() { grep -c -- "$1" "${CF}/calls" || true; }
no_cloudflare() { assert "$1: no call to Cloudflare" test "$(calls '^API\|^WRANGLER')" = 0; }
no_change() { # nothing was uploaded, switched or routed
  assert "$1: wrangler uploads and switches nothing" test "$(calls '^WRANGLER \[')" = 0
  assert "$1: no route is added or removed" test "$(calls '^API \(POST\|DELETE\) .*routes')" = 0
}
nothing_on_nginx() { assert "$1: nothing may reach nginx" test ! -e "${site_dir}"; }
no_stage_left() { assert "$1: the temp stage is removed" test -z "$(find "${engine_tmp}" -maxdepth 1 -name 'site-deploy-worker.*')"; }
current_id() { readlink "${site_dir}/current" | sed 's#^releases/##'; }
worker_release() { # the release the pretend Worker serves
  python3 -c 'import json, sys
w = json.load(open(sys.argv[1]))["workers"][sys.argv[2]]
v = w["deployments"][-1]["versions"][0]["version_id"]
print([x for x in w["versions"] if x["id"] == v][0]["annotations"]["workers/message"].split()[1])' "${CF}/state.json" "${1:-example-test}"
}
visitor() { curl -o "${tmp}/visitor" https://example.test/ >/dev/null; cat "${tmp}/visitor"; }
visitor_gets() { assert "$1: a visitor gets \"$2\", not $(visitor)" test "$(visitor)" = "<!doctype html><title>$2</title>"; }

# ---- nginx: no key, and a Worker beside nginx while nginx serves ---------------
part_nginx() {
  # No "worker" key: nginx only, and not one call to Cloudflare, even with no token or config.
  row
  printf '/old / 301\n' >"${src}/_redirects"
  mkdir -p "${src}/work" "${src}/deep"
  printf 'tier page' >"${src}/work/index.html"
  printf 'kept' >"${src}/deep/_headers"
  reset
  SITE_PAGES_TOKEN_FILE=/nonexistent SITE_PAGES_ENV_FILE=/nonexistent must_run "a row without the key" deploy dist
  no_cloudflare "no key"
  rel="${site_dir}/releases/$(current_id)"
  # (A local rsync starts its own `--server` half through PATH, so the shim logs that too.)
  assert "no key: one rsync, to the release, and no staging copy" test "$(grep -vc -- '^--server' "${tmp}/rsync-args")" = 1
  assert "no key: .build-sha still goes to nginx, as before" test -f "${rel}/.build-sha"
  assert "no key: /work still goes to nginx, as before" test -f "${rel}/work/index.html"
  assert "_headers and _redirects never reach nginx" test ! -e "${rel}/_headers" -a ! -e "${rel}/_redirects"
  assert "only the root ones are Cloudflare's" test -f "${rel}/deep/_headers"
  if sed "s#${tmp}##g" "${out}" | grep -qiE 'cloudflare|wrangler|worker'; then cat "${out}"; fail "no key: the output must not mention a Worker"; fi
  pass
  reset
  must_run "no key: list" list
  page two
  must_run "no key: a second deploy" deploy dist
  must_run "no key: rollback" rollback
  must_run "no key: prune" prune
  no_cloudflare "no key: list, rollback and prune"
  for cmd in route-on route-off "worker-preview dist" worker-preview-delete; do
    # shellcheck disable=SC2086
    refused "no key: ${cmd}" 'has no "worker" key' ${cmd}
  done
  no_cloudflare "no key: the Worker commands"

  # The key, no route: nginx first and checked on the domain, then the Worker on its own address.
  rm -rf "${site_dir}"
  row '{ "exclude": ["/big.bin"] }'
  printf 'x' >"${src}/big.bin"
  page one
  reset
  must_run "a first deploy to both" deploy dist
  first="$(current_id)"
  assert "both: the Worker holds the release nginx holds" test "$(worker_release)" = "${first}"
  visitor_gets "both" one
  assert "both: nginx is switched before the Worker is touched" bash -c "[[ \$(grep -n 'current -> releases/' '${out}' | cut -d: -f1) -lt \$(grep -n 'to the Cloudflare Worker example-test' '${out}' | cut -d: -f1) ]]"
  assert "both: the routes are read before anything is uploaded" bash -c "sed -n '2p' '${CF}/calls' | grep -qx 'API GET /zones/${ZONE}/workers/routes'"
  assert "both: nginx is checked on the domain" grep -q 'Live check ok: https://example.test/ serves this release' "${out}"
  assert "both: the Worker is checked on its own address" grep -q "Live check ok: the Worker's own address" "${out}"
  assert "both: that address is the account's workers.dev name" grep -qx 'GET https://example-test.acct-login.workers.dev/' "${CF}/calls"
  index="$(shasum -a 256 <"${src}/index.html" | cut -c1-32)"
  assert "both: wrangler gets exactly this" test "$(grep '^WRANGLER \[' "${CF}/calls")" = "WRANGLER [deploy] [--message=site-deploy ${first} index=${index}]"
  assert "both: wrangler gets the token and this site's account in its environment" grep -qx "WRANGLER_ENV token=ok account=${ACCOUNT} metrics=false" "${CF}/calls"
  assert "both: wrangler runs outside the site and helper clones" bash -c "! grep -qE '^WRANGLER_CWD (${work}|${FRESH_HELPER_DIR%/scripts})' '${CF}/calls'"
  assert "a deploy never adds or removes a route" test "$(calls '^API \(POST\|DELETE\)')" = 0
  no_stage_left "after a deploy"
  snap="${CF}/snap"
  assert "the Worker gets the site" test -f "${snap}/stage/index.html" -a -f "${snap}/stage/404.html" -a -f "${snap}/stage/assets/app.css" -a -f "${snap}/stage/js/app.js"
  assert "the engine's files stay out" test ! -e "${snap}/stage/.deploy-env" -a ! -e "${snap}/stage/.build-sha"
  assert "/work is never uploaded" test ! -e "${snap}/stage/work"
  assert "an excluded path is not uploaded to the Worker" test ! -e "${snap}/stage/big.bin"
  assert "an excluded path is still on nginx" test -f "${site_dir}/current/big.bin"
  assert "_headers: the site's own, then the noindex on workers.dev and the mark on the domain" test "$(cat "${snap}/stage/_headers")" = "$(printf '%s\nhttps://:worker.:account.workers.dev/*\n  X-Robots-Tag: noindex\nhttps://example.test/*\n  X-Site-Copy: worker' "${SAFE}")"
  assert "_redirects goes to the Worker" cmp -s "${src}/_redirects" "${snap}/stage/_redirects"
  assert "the site clone's _headers is left alone" test "$(cat "${src}/_headers")" = "${SAFE}"
  assert "the config: no route in it, a 404 page, a pinned date, a list of script paths, workers.dev on" python3 -c '
import json, sys
c = json.load(open(sys.argv[1]))
first = c["assets"].pop("run_worker_first")
want = {"name": "example-test", "main": "worker.js", "compatibility_date": "2026-11-01", "workers_dev": True, "preview_urls": False,
  "assets": {"directory": "../stage", "binding": "ASSETS", "html_handling": "auto-trailing-slash", "not_found_handling": "404-page"}}
sys.exit(0 if c == want and first == ["/js/pa-*", "/js/script.js", "/api/event", "/404", "/404/", "/404.html", "/500", "/500/", "/500.html"] else "got %r %r" % (c, first))' "${snap}/work/wrangler.json"
  assert "the origin is baked into the staged script" grep -qFx "export const ORIGIN = \"${ORIGIN}\"" "${snap}/work/shared/origin.js"
  assert "the site's headers are baked into the staged script" grep -qFx "export const SITE_HEADERS = {${SAFE_JSON}}" "${snap}/work/shared/site.js"
  assert "the repository's copies stay empty" bash -c "grep -qFx \"export const ORIGIN = ''\" '${FRESH_HELPER_DIR}/pages/shared/origin.js' && grep -qFx 'export const SITE_HEADERS = {}' '${FRESH_HELPER_DIR}/pages/shared/site.js'"

  # rollback acts on nginx, and the Worker keeps what it has.
  page two
  must_run "a second deploy to both" deploy dist
  second="$(current_id)"
  reset
  must_run "nginx serves: rollback" rollback
  assert "nginx serves: rollback switched nginx" test "$(current_id)" = "${first}"
  assert "nginx serves: the Worker is untouched" test "$(worker_release)" = "${second}"
  no_change "nginx serves: rollback"
  visitor_gets "nginx serves: rollback" one
  must_run "nginx serves: list" list
  assert "nginx serves: list marks nginx's release" grep -qx "\* ${first}  (current)" "${out}"

  # A Worker that fails leaves nginx live on the new release, and the deploy fails.
  page three
  reset
  FAKE_WRANGLER=fail refused "the upload failing" 'wrangler exited 9; the Worker may not have been updated. nginx serves the domain and is live with the new release' deploy dist
  visitor_gets "the upload failing" three
  assert "the upload failing: no rollback anywhere" test "$(calls 'rollback')" = 0 -a "$(worker_release)" = "${second}"
  assert "the upload failing: wrangler's words, token masked" grep -q 'authenticating with \[REDACTED\]' "${out}"
  assert "the upload failing: the end of its log, token and account masked" grep -q 'log: request failed for /accounts/\[REDACTED\], Authorization: Bearer \[REDACTED\]' "${out}"
  no_stage_left "after a failed upload"
  page four
  FAKE_STALE=worker refused "the Worker not serving the upload" 'the Worker took the upload but is not serving it' deploy dist
  visitor_gets "the Worker not serving the upload" four

  # nginx failing stops before the Worker.
  reset
  SHIM_RSYNC_FAIL=1 refused "a failed nginx upload" 'nothing was published and current is unchanged' deploy dist
  no_change "a failed nginx upload"
  page five
  reset
  FAKE_STALE=domain refused "a failed nginx live check" 'Rolled current back' deploy dist
  no_change "a failed nginx live check"
  visitor_gets "a failed nginx live check" four

  # Tracing the engine must not print the token or the origin, and the run still gets both.
  page six
  tick=$((tick + 1))
  (cd "${work}" && SITE_NOW=20260101T230000Z bash -x "${RUN_DEPLOY}" deploy dist) >"${out}" 2>&1 || { tail -5 "${out}"; fail "a traced deploy failed"; }
  for word in "${TOKEN}" "${ORIGIN#https://}" CLOUDFLARE_API_TOKEN=; do
    if grep -qF -- "${word}" "${out}"; then fail "bash -x: the trace holds ${word}"; fi
    pass
  done
  assert "bash -x: the run was traced, before and after the origin was in hand" bash -c "grep -q '^+* *worker_prepare\$' '${out}' && grep -q '^+* *pages_run_wrangler deploy' '${out}'"
  assert "the traced run still baked the origin" grep -qFx "export const ORIGIN = \"${ORIGIN}\"" "${CF}/snap/work/shared/origin.js"

  # A dry run uploads nowhere, calls nothing and still runs the guard.
  rm -rf "${site_dir}"
  reset
  must_run "a dry run" deploy --dry-run dist
  no_cloudflare "a dry run"
  nothing_on_nginx "a dry run"
  assert "a dry run says so" grep -q 'nothing was uploaded to Cloudflare' "${out}"
}

# ---- live: the Worker serves the domain -----------------------------------------
part_live() {
  row '{}'
  export SITE_KEEP=50 # the retention case below sets its own
  must_run "a deploy before the switch" deploy dist
  one="$(current_id)"
  route
  page two
  reset
  must_run "the Worker serves: a deploy" deploy dist
  two="$(current_id)"
  assert "the Worker serves: both copies get the release" test "${two}" != "${one}" -a "$(worker_release)" = "${two}"
  assert "the Worker serves: nginx is said not to be checked" grep -q 'NOT CHECKED: the Worker serves the domain' "${out}"
  assert "the Worker serves: nginx's release is marked as a successful deploy" test -f "${site_dir}/verified/${two}"
  assert "the Worker serves: the one check is the domain, after the upload" test "$(grep '^GET\|^WRANGLER \[' "${CF}/calls" | cut -c1-28 | tr '\n' '|')" = 'WRANGLER [deploy] [--message|GET https://example.test/|'
  visitor_gets "the Worker serves: a deploy" two
  assert "the Worker serves: its workers.dev address goes off" grep -q '"workers_dev": false' "${CF}/snap/work/wrangler.json"
  assert "the Worker serves: a deploy never touches the route" test "$(calls '^API \(POST\|DELETE\)')" = 0

  # A failed deploy takes the Worker, not nginx, back to the version from before.
  page three
  reset
  FAKE_STALE=domain refused "the Worker serves: the domain on an old page" 'the deploy failed on the Worker' deploy dist
  assert "a failed check takes the Worker back" test "$(worker_release)" = "${two}"
  assert "a failed check says it" grep -q "Rolled the Worker back to ${two}" "${out}"
  if grep -q 'Rolled current back' "${out}"; then fail "a failed check must not roll nginx back"; fi
  pass
  visitor_gets "after a failed check" two
  # The right page is not enough: nginx holds the same one, so the Worker has to be seen.
  FAKE_STALE=lag refused "the Worker serves: nginx answering the domain" 'VISITORS ARE ON THE FAILED RELEASE' deploy dist
  if grep -q 'Visitors get' "${out}"; then fail "nginx answering: must not say visitors are on the old release"; fi
  pass
  assert "nginx answering: the way back is named" grep -q "SITE_ROLLBACK_NGINX_ONLY=1 site-deploy.sh rollback ${two}" "${out}"
  assert "nginx answering the domain: the release is not marked as good" test ! -e "${site_dir}/verified/$(current_id)"
  # wrangler taking the route away would be seen too, and not taken for a bad release.
  FAKE_WRANGLER=unroute refused "a route lost in the deploy" 'the route went away during the deploy' deploy dist
  route
  must_run "back on two after both" rollback "${two}"
  reset
  FAKE_WRANGLER=fail refused "the Worker serves: the upload failing" "Visitors get ${two}" deploy dist
  assert "the upload failing: no rollback is needed" test "$(calls 'rollback')" = 0
  visitor_gets "the Worker serves: the upload failing" two
  # wrangler can fail after the new version is already serving. The rollback that follows
  # fails its own way here too, and only what Cloudflare then reports counts.
  FAKE_WRANGLER=late refused "the Worker serves: wrangler failing after the upload" "Rolled the Worker back to ${two}" deploy dist
  visitor_gets "wrangler failing after the upload" two

  # rollback acts on the Worker: never to a version the site stepped back from.
  page four
  must_run "a good deploy after three failures" deploy dist
  four="$(current_id)"
  reset
  must_run "the Worker serves: rollback" rollback
  assert "rollback skips the failed versions" test "$(worker_release)" = "${two}"
  assert "rollback takes the mark off what it stepped back from" test ! -e "${site_dir}/verified/${four}" -a -e "${site_dir}/verified/${two}"
  assert "rollback leaves nginx alone, and says so" test "$(current_id)" = "${four}"
  assert "rollback says how to line nginx up" grep -q "SITE_ROLLBACK_NGINX_ONLY=1 site-deploy.sh rollback ${two}" "${out}"
  assert "rollback checks the content on the domain" grep -q 'Live check ok: https://example.test/' "${out}"
  visitor_gets "the Worker serves: rollback" two
  must_run "a second rollback goes further back, not forward to the bad one" rollback
  assert "second rollback" test "$(worker_release)" = "${one}"
  reset
  refused "a rollback with nothing older" "no release older than ${one} that is marked as good" rollback
  no_change "a rollback with nothing older"
  must_run "rollback by release id" rollback "${four}"
  assert "rollback by release id" test "$(worker_release)" = "${four}"
  refused "rollback to what is serving" 'is already current' rollback "${four}"
  reset
  refused "rollback to a release the Worker never had" "holds no version of '20250101T000000Z-abc'" rollback 20250101T000000Z-abc
  no_change "rollback to an unknown release"
  FAKE_WRANGLER=lies refused "a rollback that didn't happen" 'could not be shown to have happened' rollback "${two}"
  visitor_gets "a rollback that didn't happen" four
  FAKE_STALE=domain refused "a rollback the domain doesn't show" 'is NOT serving this release' rollback "${two}"

  # A release that failed on the Worker is never marked, and nginx still holds it.
  page five
  FAKE_STALE=domain refused "a release that fails on the Worker" 'the domain doesn.t show that' deploy dist
  assert "a release that failed on the Worker is not marked as good" test ! -e "${site_dir}/verified/$(current_id)"
  was="$(worker_release)"
  # Cloudflare can't be read after the upload: the rollback is tried all the same, and what
  # can't be shown is said as that, never as "nothing happened".
  FAKE_STALE=domain FAKE_API_FAIL_AFTER='deployments' refused "a failed release and no read-back" "VISITORS MAY BE ON THE FAILED RELEASE" deploy dist
  assert "a failed release and no read-back: the Worker went back" test "$(worker_release)" = "${was}"
  if grep -q 'Nothing was published' "${out}"; then fail "a failed release and no read-back must not say nothing was published"; fi
  pass
  FAKE_API_FAIL_AFTER='deployments' refused "a rollback that can't be read back" 'visitors may be on either release' rollback "${one}"
  assert "a rollback that can't be read back did happen here" test "$(worker_release)" = "${one}"
  must_run "back again" rollback "${two}"
  # The record of good releases is on the nginx host. Without it, no id means no guess.
  mv "${site_dir}" "${site_dir}.away"
  printf '#!/bin/sh\nexit 255\n' >"${tmp}/shim/sh"
  chmod +x "${tmp}/shim/sh"
  reset
  refused "no nginx host and no id" "didn't answer; run 'rollback <id>'" rollback
  no_change "no nginx host and no id"
  refused "a rollback to -" 'is not a release or version id' rollback -
  must_run "no nginx host, by id" rollback "${one}"
  assert "no nginx host, by id: it says the record is behind" grep -q "could not be updated" "${out}"
  rm "${tmp}/shim/sh"
  mv "${site_dir}.away" "${site_dir}"
  must_run "and back" rollback "${two}"

  # A release nginx was rolled back from, before the Worker took over, is no target either.
  account_reset
  rm -rf "${site_dir}"
  page good
  must_run "nginx first: a good release" deploy dist
  one="$(current_id)"
  page bad
  must_run "nginx first: a bad release" deploy dist
  must_run "nginx first: rolled back" rollback
  page next
  must_run "nginx first: the next release" deploy dist
  must_run "nginx first: the switch" route-on
  must_run "nginx first: rollback on the Worker" rollback
  assert "the release nginx stepped back from is passed over" test "$(worker_release)" = "${one}"
  visitor_gets "nginx first: rollback on the Worker" good
  page again
  must_run "nginx first: another release" deploy dist
  two="${one}"
  one="$(current_id)"
  must_run "nginx first: back on good" rollback "${two}"

  # list marks what visitors get, since a caller takes its rollback target from it.
  must_run "the Worker serves: list" list
  assert "list marks the Worker's release, not nginx's" test "$(grep '^\* ' "${out}")" = "* ${two}  (current)"
  assert "list holds the others" grep -qx "  ${one}" "${out}"

  # The nginx-only switch is still there, for before a route-off.
  reset
  SITE_ROLLBACK_NGINX_ONLY=1 must_run "nginx only" rollback "${two}"
  assert "nginx only: nginx moved" test "$(current_id)" = "${two}"
  no_cloudflare "nginx only"
  assert "nginx only: says visitors may see no change" grep -q 'visitors see no change' "${out}"

  # Row 1.174: six failed releases must not push the previous one out of retention.
  SITE_KEEP=5
  page before-six
  must_run 'the release before 6 failures' deploy dist
  before6="$(current_id)"
  for k in 1 2 3 4 5 6; do mkdir "${site_dir}/releases/20260101T23000${k}Z-failed"; done
  # nginx's current is a failed release by now; the one visitors get is what must stay.
  rm "${site_dir}/current"
  ln -s releases/20260101T230006Z-failed "${site_dir}/current"
  page after-six
  must_run 'a deploy after 6 failed releases' deploy dist
  assert "the release visitors had survives the prune" test -d "${site_dir}/releases/${before6}" -a -e "${site_dir}/verified/${before6}"
  must_run "and is where a rollback goes" rollback
  assert "a rollback after 6 failed releases" test "$(worker_release)" = "${before6}"

  # Traffic split between two versions by hand: no single version is live, so nothing moves.
  state "s['workers']['example-test']['deployments'][-1]['versions'] = [{'version_id': 'a', 'percentage': 50}, {'version_id': 'b', 'percentage': 50}]"
  held="$(current_id)"
  reset
  refused "traffic split: deploy" 'split between two versions' deploy dist
  refused "traffic split: rollback" 'split between two versions' rollback
  no_change "traffic split"
  assert "traffic split: nginx is left alone" test "$(current_id)" = "${held}"
  # Cloudflare unreadable: the refusal names the rollback that doesn't ask it.
  FAKE_API_FAIL='routes' refused "rollback with the route unreadable" 'To switch nginx without asking Cloudflare: SITE_ROLLBACK_NGINX_ONLY=1' rollback
  # A registry that can't be read: rollback switches nginx, and never counts as done.
  printf '{ not json' >"${fleet}"
  before="$(current_id)"
  SITE_LIVE_URL=https://example.test/ refused "rollback with an unreadable registry" 'nothing says whether nginx or a Worker serves' rollback
  assert "an unreadable registry: nginx was switched all the same" test "$(current_id)" != "${before}"
}

# ---- routes: reading them, route-on, route-off ------------------------------------
part_routes() {
  row '{}'
  must_run "a deploy" deploy dist
  one="$(current_id)"
  page two
  # A path the Worker doesn't hold, live on nginx, would turn into a 404: refused until it
  # has a deeper route, or the 404 is accepted. /audio redirects, so it is a directory.
  row '{ "exclude": ["/big.bin", "/audio", "/gone.bin"] }'
  state "s['on_nginx'] = {'/work/': 200, '/big.bin': 200, '/audio': 301}"
  reset
  uncovered() { grep '^  example.test/' "${out}" | tr -d ' ' | tr '\n' '|'; }
  refused "route-on and paths that would go 404" 'which would answer 404' route-on
  assert "each route to add is named, and not one for a path that is 404 already" test "$(uncovered)" = 'example.test/work/*|example.test/big.bin|example.test/audio/*|'
  # A route on the directory alone, on a wildcard host or on this very Worker covers nothing.
  state "s['routes'] = [{'id': c * 32, 'pattern': p, 'script': w} for c, p, w in [('1', 'example.test/work/', None), ('2', 'example.test/audio', None), ('3', '*example.test/big.bin', None), ('4', 'example.test/work/*', 'example-test')]]"
  refused "route-on and routes that cover nothing" 'which would answer 404' route-on
  assert "all three are still named" test "$(uncovered)" = 'example.test/work/*|example.test/big.bin|example.test/audio/*|'
  state "s['routes'] = [{'id': c * 32, 'pattern': p, 'script': w} for c, p, w in [('1', 'https://example.test/work/*', None), ('2', 'example.test/audio*', 'an-api')]]"
  refused "route-on and one path left" 'which would answer 404' route-on
  assert "only the uncovered one is named" test "$(uncovered)" = 'example.test/big.bin|'
  assert "no route was added" test "$(calls '^API POST .*routes')" = 0
  SITE_ROUTE_ON_ANYWAY=1 must_run "route-on anyway" route-on
  must_run "route-off after it" route-off
  state "s['routes'] = [{'id': c * 32, 'pattern': p, 'script': None} for c, p in [('1', 'example.test/work/*'), ('2', 'example.test/audio/*'), ('3', 'example.test/big.bin')]]"
  must_run "route-on with every path covered" route-on
  must_run "and off again" route-off
  state "s['on_nginx'] = {}; s['routes'] = []"
  row '{}'
  # A zone-wide route would take the domain the moment the site's own came off, so it stops
  # every command, route-off included.
  route
  state "s['routes'].append(dict(s['routes'][0], id='e' * 32, pattern='*.test/*', script='someone-elses'))"
  reset
  SITE_ROUTE_OFF_ANYWAY=1 refused "route-off beside a zone-wide route" "not this engine's: .*\*.test/\* (another Worker)" route-off
  assert "route-off beside a zone-wide route: nothing is removed" test "$(calls '^API DELETE')" = 0
  state "s['routes'] = []"
  # Every answer but the two known ones stops deploy, rollback, list, route-on and route-off.
  unknown() { # unknown <what> <pattern>, with the fault set by the caller
    local cmd
    for cmd in "deploy dist" rollback "rollback ${one}" list route-on route-off; do
      reset
      # shellcheck disable=SC2086
      refused "$1: ${cmd}" "$2" ${cmd}
      assert "$1: ${cmd}: says nothing was done" grep -q 'Nothing was published, switched or rolled back' "${out}"
      no_change "$1: ${cmd}"
    done
    assert "$1: nginx is left alone" test "$(current_id)" = "${one}"
  }
  FAKE_API_FAIL='GET /zones/.*routes' unknown "the routes unreadable" 'its Worker routes could not be read (HTTP 500: 7000 simulated failure for account \[REDACTED\], token \[REDACTED\])'
  FAKE_API_FAIL='GET /zones\?' unknown "the zone unreadable" 'the zone lookup failed'
  FAKE_API_BODY='<html>a gateway page</html>' unknown "an answer that isn't JSON" 'its Worker routes could not be read'
  FAKE_API_BODY='{"success":true,"result":null}' unknown "an answer with no list" 'in another shape'
  FAKE_API_BODY='{"success":true,"result":[],"result_info":{"total_pages":2}}' unknown "only the first page" 'in another shape'
  route 'example.test/*' "'someone-elses'"
  unknown "another Worker's route" "not this engine's: example.test/\* (another Worker)"
  if grep -q 'someone-elses' "${out}"; then fail "another Worker's name must not be printed"; fi
  pass
  route 'example.test/*' None
  unknown "a route with no Worker" 'example.test/\* (no Worker)'
  for wide in '*example.test/*' '*/*' 'https://example.test/*' 'http://example.test/*' 'example.test/' 'example.test' 'EXAMPLE.test*'; do
    route "${wide}"
    reset
    refused "the route ${wide}" "not this engine's" deploy dist
    no_change "the route ${wide}"
  done
  route
  state "s['routes'].append({'id': 'c' * 32, 'pattern': 'example.test/', 'script': 'other'})"
  reset
  refused "two routes on the home page" "not this engine's" rollback
  no_change "two routes"
  # Routes that don't decide who serves the site.
  state "s['routes'] = [{'id': 'c' * 32, 'pattern': p, 'script': w} for p, w in (('example.test/api/*', None), ('www.example.test/*', 'example-test'), ('*.example.test/*', 'x'), ('example.testing/*', 'x'), ('notexample.test/*', 'x'))]"
  must_run "routes beside the site" list
  assert "routes beside the site: nginx still serves" grep -qx "\* ${one}  (current)" "${out}"
  # The zone: a parent's for a subdomain, and only an active one in this site's account.
  state "s['routes'] = []; s['zones'][0]['account']['id'] = 'f' * 32"
  unknown "the zone in another account" 'is not active in the account'
  state "s['zones'][0]['account']['id'] = '${ACCOUNT}'; s['zones'][0]['status'] = 'pending'"
  reset
  refused "a zone that isn't active" 'is not active in the account' deploy dist
  state "s['zones'] = []"
  refused "no zone at all" 'the token sees no zone' deploy dist
  state "s['zones'] = [{'id': '${ZONE}', 'name': 'example.test', 'status': 'active', 'account': {'id': '${ACCOUNT}'}}]"
  sed 's#gorfednet/example.test#gorfednet/papers.example.test#' "${fleet}" >"${tmp}/below.json"
  reset
  SITE=papers.example.test SITE_FLEET_FILE="${tmp}/below.json" SITE_ON_NGINX="${remote_root}/papers.example.test" CLOUDFLARE_ACCOUNT_ID_PAPERS_EXAMPLE_TEST="${ACCOUNT}" \
    must_run "a site below its zone" deploy dist
  assert "a site below its zone: its own name is asked, then the parent's" test "$(grep '^API GET /zones?' "${CF}/calls" | tr '\n' '|')" = 'API GET /zones?name=papers.example.test&per_page=50|API GET /zones?name=example.test&per_page=50|'
  assert "a site below its zone: its own Worker" grep -qx 'GET https://papers-example-test.acct-login.workers.dev/' "${CF}/calls"

  # route-on: only when the Worker holds what nginx serves, and answers with it.
  account_reset
  refused "route-on with no Worker" 'deploy first' route-on
  assert "route-on with no Worker: no route" test "$(calls '^API POST')" = 0
  must_run "two, on both" deploy dist
  two="$(current_id)"
  must_run "nginx back to one" rollback "${one}"
  reset
  refused "route-on with another release on the Worker" "nginx serves ${one} and the Worker holds ${two}" route-on
  no_change "route-on with another release on the Worker"
  must_run "nginx on two again" rollback "${two}"
  reset
  FAKE_STALE=worker refused "route-on with a Worker that doesn't answer" 'the route was not added' route-on
  no_change "route-on with a Worker that doesn't answer"
  FAKE_API_FAIL='POST .*routes' refused "route-on refused by Cloudflare" 'the route is not there; nginx still serves' route-on
  reset
  FAKE_STALE=domain refused "route-on and a domain that doesn't follow" 'the route was taken off again. nginx serves example.test' route-on
  assert "the route came off" test "$(calls '^API DELETE')" = 1 -a "$(grep -c pattern "${CF}/state.json")" = 0
  # Both copies hold the same release, so only the script's mark tells them apart.
  FAKE_STALE=lag refused "route-on and a route that has no effect" 'is NOT serving this release from worker' route-on
  assert "a route with no effect came off" grep -q '"routes": \[\]' "${CF}/state.json"
  # The route is in and can't be read back.
  reset
  FAKE_API_FAIL_AFTER='routes' refused "route-on and no read-back" 'THE ROUTE MAY BE ON' route-on
  assert "route-on and no read-back: taking it off was tried" test "$(calls "^API DELETE /zones/${ZONE}/workers/routes/${ROUTE}")" = 1
  assert "route-on and no read-back: it did come off" grep -q '"routes": \[\]' "${CF}/state.json"
  if grep -q 'Nothing was published' "${out}"; then fail "route-on and no read-back must not say nothing changed"; fi
  pass
  reset
  must_run "route-on" route-on
  assert "route-on: one route, this site's, fail open" python3 -c '
import json, sys
got = json.load(open(sys.argv[1]))["routes"]
sys.exit(0 if got == [{"pattern": "example.test/*", "script": "example-test", "request_limit_fail_open": True, "id": sys.argv[2]}] else "got %r" % got)' "${CF}/state.json" "${ROUTE}"
  assert "route-on: says which copy serves" grep -q "The Worker example-test serves example.test (release ${two}" "${out}"
  assert "route-on: the workers.dev address goes off" grep -q '"workers_dev": false' "${CF}/state.json"
  if grep -q 'NOTE' "${out}"; then cat "${out}"; fail "route-on: nothing to note"; fi
  pass
  visitor_gets "route-on" two
  reset
  must_run "route-on again" route-on
  no_change "route-on again"
  # A route Cloudflare keeps without the fail-open mark is said, not hidden.
  state "s['routes'] = []"
  sed -i.bak 's/dict(data, id=/dict({k: v for k, v in data.items() if k != "request_limit_fail_open"}, id=/' "${tmp}/cloudflare.py"
  FAKE_API_FAIL_AFTER='POST .*subdomain' must_run "route-on with notes" route-on
  assert "route-on: not fail open is said" grep -q "doesn't report the route as fail open" "${out}"
  assert "route-on: workers.dev still on is said" grep -q 'workers.dev address is still on' "${out}"

  # route-off: back to nginx's current release.
  page three
  must_run "three, on both" deploy dist
  three="$(current_id)"
  must_run "the Worker back on two" rollback "${two}"
  # nginx holds another release: refused until it's lined up, or told to go on.
  reset
  refused "route-off with nginx on another release" "visitors get ${two} and nginx holds ${three}. Before a route-off, line nginx up: SITE_ROLLBACK_NGINX_ONLY=1 site-deploy.sh rollback ${two}" route-off
  FAKE_API_FAIL='deployments' refused "route-off and the Worker's release unread" 'The route is still on. SITE_ROUTE_OFF_ANYWAY=1' route-off
  no_change "route-off refused"
  SITE_ROUTE_OFF_ANYWAY=1 must_run "route-off anyway" route-off
  visitor_gets "route-off anyway" three
  must_run "nginx on two" rollback "${two}"
  page four
  must_run "four, on both" deploy dist
  two="$(current_id)"
  # There and back again, with no deploy between and nothing set by hand.
  must_run "route-on, round 1" route-on
  must_run "route-off, round 1" route-off
  must_run "route-on, round 2" route-on
  reset
  FAKE_API_FAIL='DELETE' refused "route-off refused by Cloudflare" 'THE ROUTE MAY STILL BE ON' route-off
  visitor_gets "route-off refused by Cloudflare" four
  FAKE_STALE=stuck refused "route-off and a domain still on the Worker" "doesn't show nginx's release" route-off
  route
  FAKE_API_FAIL_AFTER='routes' refused "route-off and no read-back" 'THE ROUTE MAY STILL BE ON' route-off
  if grep -q 'Nothing was published' "${out}"; then fail "route-off and no read-back must not say nothing changed"; fi
  pass
  route
  printf '#!/bin/sh\nexit 255\n' >"${tmp}/shim/sh"
  chmod +x "${tmp}/shim/sh"
  SITE_ROUTE_OFF_ANYWAY=1 refused "route-off with the host unreachable" 'the route is off and nginx answers the domain' route-off
  rm "${tmp}/shim/sh"
  route
  must_run "route-off" route-off
  assert "route-off: no route is left" grep -q '"routes": \[\]' "${CF}/state.json"
  assert "route-off: says the release nginx serves" grep -q "nginx serves example.test again (release ${two}" "${out}"
  visitor_gets "route-off" four
  reset
  must_run "route-off again" route-off
  assert "route-off again: says so" grep -q 'No route: nginx already serves' "${out}"
  no_change "route-off again"
  # A stale helper never holds up the way back.
  git clone -q "${tmp}/fresh/helper-origin.git" "${tmp}/other-helper"
  git -C "${tmp}/other-helper" commit -q --allow-empty -m newer
  git -C "${tmp}/other-helper" push -q origin main
  route
  reset
  refused "route-on from a stale helper" 'not the merged tip' route-on
  no_change "route-on from a stale helper"
  must_run "route-off from a stale helper" route-off
  visitor_gets "route-off from a stale helper" four
}

# ---- config: the row, the token file, the config file -----------------------------
part_config() {
  malformed() { # malformed <what> <worker JSON> <pattern>
    row "$2"
    reset
    refused "malformed row ($1)" "$3" deploy dist
    no_cloudflare "malformed row ($1)"
    nothing_on_nginx "malformed row ($1)"
    assert "malformed row ($1): nothing is staged or uploaded" test ! -s "${tmp}/rsync-args"
  }
  malformed "a list" '["x"]' 'it must be an object'
  malformed "null" 'null' 'it must be an object'
  malformed "true" 'true' 'it must be an object'
  malformed "unknown key" '{ "live": "worker" }' 'unknown key live'
  malformed "hidden as a word" '{ "hidden": "false" }' 'hidden must be true or false'
  malformed "hidden as a number" '{ "hidden": 1 }' 'hidden must be true or false'
  malformed "allow not a list" '{ "allow": "/x.json" }' 'allow must be a list'
  malformed "allow without a leading slash" '{ "allow": ["x/spec.json"] }' 'allow glob'
  malformed "allow with .." '{ "allow": ["/../x.json"] }' 'allow glob'
  # An allow entry lifts the guard for what it matches, so none may switch it off.
  malformed "allow /*" '{ "allow": ["/*"] }' 'allow glob "/\*" must end in a full file name'
  malformed "allow /x/*.json" '{ "allow": ["/x/*.json"] }' 'must end in a full file name'
  malformed "allow /x/spec*" '{ "allow": ["/x/spec*"] }' 'must end in a full file name'
  malformed "allow /x/.htaccess" '{ "allow": ["/x/.htaccess"] }' 'never a dotfile'
  malformed "exclude not a list" '{ "exclude": "/x" }' 'exclude must be a list'
  malformed "exclude with a wildcard" '{ "exclude": ["/*"] }' 'exclude path'
  malformed "exclude with no leading slash" '{ "exclude": ["work"] }' 'exclude path'
  malformed "exclude with .." '{ "exclude": ["/../x"] }' 'exclude path'
  row_reads() { # row_reads <worker JSON> <expected lines joined with |> [site]
    printf '{ "projects": [ { "slug": "g/%s", "worker": %s } ] }\n' "${3:-example.test}" "$1" >"${fleet}"
    local got
    got="$( (set -euo pipefail; source "${DEPLOY}"; worker_row "${fleet}" "${3:-example.test}") 2>&1 | tr '\n' '|')"
    assert "row $1 (${3:-example.test}) reads as $2, got ${got}" test "${got}" = "$2"
  }
  row_reads '{}' 'example-test|'
  row_reads '{ "allow": ["/*/spec.json", "/.well-known/security.txt"], "exclude": ["/a/b.mp3"] }' 'example-test|allow /*/spec.json|allow /.well-known/security.txt|exclude /a/b.mp3|'
  row_reads '{ "hidden": true, "allow": ["/a.json"] }' 'example-test|hidden|allow /a.json|'
  row_reads '{ "hidden": false }' 'example-test|'
  row_reads '{}' 'papers-example-test|' papers.example.test
  for site in nodots Upper.test "$(printf 'a%.0s' $(seq 1 51)).test"; do
    printf '{ "projects": [ { "slug": "g/%s", "worker": {} } ] }\n' "${site}" >"${fleet}"
    if (set -euo pipefail; source "${DEPLOY}"; worker_row "${fleet}" "${site}") >"${out}" 2>&1; then fail "the site ${site} must be refused"; fi
    assert "the site ${site} is refused by name" grep -q 'lower-case host name of at most 55' "${out}"
  done
  printf '{ not json' >"${fleet}"
  reset
  refused "an unreadable registry" 'could not be read' deploy dist
  no_cloudflare "an unreadable registry"

  row '{}'
  stopped() { # stopped <what> <pattern>: refused before anything is sent anywhere
    reset
    refused "$1" "$2" deploy dist
    no_change "$1"
    nothing_on_nginx "$1"
  }
  SITE_PAGES_TOKEN_FILE="${tmp}/absent.token" stopped "no token file" 'is missing'
  cp "${token_file}" "${tmp}/loose.token"
  chmod 644 "${tmp}/loose.token"
  SITE_PAGES_TOKEN_FILE="${tmp}/loose.token" stopped "token mode 644" 'has mode 644; it must be 600'
  chmod 400 "${tmp}/loose.token"
  SITE_PAGES_TOKEN_FILE="${tmp}/loose.token" stopped "token mode 400" 'has mode 400; it must be 600'
  ln -s "${token_file}" "${tmp}/link.token"
  SITE_PAGES_TOKEN_FILE="${tmp}/link.token" stopped "a symlink to a good token file" 'is a symlink'
  mkdir "${tmp}/dir.token"
  chmod 600 "${tmp}/dir.token"
  SITE_PAGES_TOKEN_FILE="${tmp}/dir.token" stopped "a token directory" 'is not a regular file'
  printf '\n  \n' >"${tmp}/empty.token"
  chmod 600 "${tmp}/empty.token"
  SITE_PAGES_TOKEN_FILE="${tmp}/empty.token" stopped "a blank token file" 'is empty'
  printf 'another-token\n' >"${tmp}/wrong.token"
  chmod 600 "${tmp}/wrong.token"
  SITE_PAGES_TOKEN_FILE="${tmp}/wrong.token" stopped "a token Cloudflare refuses" 'HTTP 401: 10000 Authentication error'

  config_case() { # config_case <what> <pattern> <config-file content>
    printf '%s\n' "$3" >"${tmp}/case.env"
    SITE_PAGES_ENV_FILE="${tmp}/case.env" stopped "config ($1)" "$2"
  }
  account_line="CLOUDFLARE_ACCOUNT_ID_EXAMPLE_TEST=${ACCOUNT}"
  config_case "no origin" 'PLAUSIBLE_ORIGIN is not set' "${account_line}"
  for origin in http://stats.example.test "${ORIGIN}/js" "${ORIGIN}/" "${ORIGIN}?x=1"; do
    config_case "origin ${origin#http*://*.test}" 'must be a bare https origin' "${account_line}
PLAUSIBLE_ORIGIN=${origin}"
  done
  config_case "no account for this site, only a general one" 'CLOUDFLARE_ACCOUNT_ID_EXAMPLE_TEST is not set' "PLAUSIBLE_ORIGIN=${ORIGIN}
CLOUDFLARE_ACCOUNT_ID=${ACCOUNT}"
  config_case "a bad account id" 'not a 32-character account id' "PLAUSIBLE_ORIGIN=${ORIGIN}
CLOUDFLARE_ACCOUNT_ID_EXAMPLE_TEST=nope"
  SITE_PAGES_ENV_FILE="${tmp}/absent.env" stopped "no config file and no environment" 'is not set'
  # The environment wins over the file, and the file is parsed, never sourced.
  printf '%s\nPLAUSIBLE_ORIGIN=https://file.example.test\ntouch %s/sourced\n$(touch %s/sourced)\n' "${account_line}" "${tmp}" "${tmp}" >"${tmp}/case.env"
  SITE_PAGES_ENV_FILE="${tmp}/case.env" PLAUSIBLE_ORIGIN=https://env.example.test must_run "an origin from the environment" deploy dist
  assert "the environment wins over the config file" grep -qFx 'export const ORIGIN = "https://env.example.test"' "${CF}/snap/work/shared/origin.js"
  assert "the config file is never executed" test ! -e "${tmp}/sourced"

  # What the staged script carries of _headers: the "/*" rule, a name given twice joined as
  # Cloudflare joins it, Cache-Control and detach lines left out.
  printf '# a comment: x\n%s\n  X-A: one\n  Cache-Control: no-transform\n  Content-Security-Policy: default-src '"'self'"'; img-src https://x.example\n  ! X-Gone\n  x-a: two\n/js/*\n  X-B: no\nhttps://www.example.test/*\n  X-C: no' "${SAFE}" >"${src}/_headers"
  printf 'finder' >"${src}/.DS_Store"
  must_run "a deploy with more headers" deploy dist
  assert "Finder's .DS_Store stays out and stops nothing" test ! -e "${CF}/snap/stage/.DS_Store"
  rm "${src}/.DS_Store"
  was="'none'" now="'none', default-src 'self'; img-src https://x.example"
  assert "the baked headers" grep -qFx "export const SITE_HEADERS = {${SAFE_JSON/"${was}"/${now}}, \"x-a\": \"one, two\"}" "${CF}/snap/work/shared/site.js"
  assert "a _headers with no final newline is kept whole" grep -qx '  X-C: no' "${CF}/snap/stage/_headers"
  rm -rf "${site_dir}"
  for line in 'https://example.test/*' 'https://:worker.:account.workers.dev/*'; do
    headers "${SAFE}" "${line}" '  X-A: one'
    stopped "a rule on the engine's path ${line}" "is the engine's own; put the site's headers under"
  done
  headers "${SAFE}" '  X-Name: café'
  stopped "a header value that is not ASCII" 'not plain ASCII'
  for line in 'X Bad: yes' 'X-Empty:' 'X-(a): b'; do
    headers "${SAFE}" "  ${line}"
    stopped "the header line ${line}" 'is not a header'
  done
  headers "${SAFE}" "${SAFE}"
  stopped "two /* rules" 'it has two "/\*" rules'
  headers "${SAFE}"
}

# ---- guard: what may be uploaded ---------------------------------------------------
part_guard() {
  # End to end once: a planted .env stops the deploy before anything is uploaded.
  row '{}'
  printf 'KEY=1' >"${src}/.env"
  reset
  refused "a planted .env" '\.env  (dotfile)' deploy dist
  no_cloudflare "a planted .env"
  nothing_on_nginx "a planted .env"
  assert "the guard's refusal says there is no override" grep -q 'There is no override' "${out}"
  no_stage_left "after a guard refusal"
  reset
  refused "a planted .env in a dry run" '\.env  (dotfile)' deploy --dry-run dist
  rm "${src}/.env"
  # And a site with no 404.html: every unknown URL would get an empty page.
  mv "${src}/404.html" "${tmp}/404.html"
  reset
  refused "a site with no 404.html" 'no 404.html at the root' deploy dist
  assert "the 404 refusal says why" grep -q 'every unknown URL gets an empty page' "${out}"
  no_cloudflare "a site with no 404.html"
  nothing_on_nginx "a site with no 404.html"
  mv "${tmp}/404.html" "${src}/404.html"

  # The rest drive the guard directly on small stages.
  stage="${tmp}/stage"
  new_stage() {
    chmod -R u+rwx "${stage}" 2>/dev/null || true
    rm -rf "${stage}"
    mkdir -p "${stage}"
    printf 'x' >"${stage}/index.html"
    printf 'x' >"${stage}/404.html"
  }
  guard() { (set -euo pipefail; source "${DEPLOY}"; pages_guard "${stage}" "$@") >"${out}" 2>&1; }
  guard_ok() { # guard_ok <what> [allow...]
    local what="$1"
    shift
    guard "$@" || { cat "${out}"; fail "guard: ${what}: expected to pass"; }
    pass
  }
  guard_no() { # guard_no <what> <pattern> [allow...]
    local what="$1" pattern="$2"
    shift 2
    if guard "$@"; then fail "guard: ${what}: expected a refusal"; fi
    grep -q -- "${pattern}" "${out}" || { cat "${out}"; fail "guard: ${what}: the refusal does not say: ${pattern}"; }
    pass
  }
  plant() { # plant <relative path> [content]
    mkdir -p "${stage}/$(dirname "$1")"
    printf '%s' "${2:-x}" >"${stage}/$1"
  }
  new_stage; guard_ok "a plain site"
  for path in notes.md NOTES.MD data.json a/b/deep.SQL debug.log yarn.lock id.key cert.pem web.config php.ini index.html.bak db.backup page.old x.tmp prod.env; do
    new_stage; plant "${path}"; guard_no "${path}" "${path}  (denied extension)"
  done
  for path in .htaccess .well-known/security.txt a/.hidden/page.html .DS_Store; do
    new_stage; plant "${path}"; guard_no "${path}" "${path}  (dotfile)"
  done
  # Near misses that must pass: the denied word is not the extension.
  new_stage; plant foo.json.html; plant md/index.html; plant json; plant env.html; plant a.jsonp; plant blog/log; guard_ok "names that only contain a denied word"
  # allow: * is exactly one segment, and only the listed shape is exempt.
  new_stage; plant x/spec.json; guard_no "spec.json without an allow" 'x/spec.json  (denied extension)'
  new_stage; plant x/spec.json; guard_ok "spec.json with its allow" '/*/spec.json'
  new_stage; plant x/y/spec.json; guard_no "a deeper spec.json" 'x/y/spec.json  (denied extension)' '/*/spec.json'
  new_stage; plant x/y/spec.json; guard_ok "a deeper spec.json with both globs" '/*/spec.json' '/*/*/spec.json'
  new_stage; plant spec.json; guard_no "a root spec.json" 'spec.json  (denied extension)' '/*/spec.json'
  new_stage; plant x/other.json; guard_no "another json beside an allowed one" 'x/other.json  (denied extension)' '/*/spec.json'
  new_stage; plant x/spec.json.bak; guard_no "an allowed name with a suffix" 'spec.json.bak  (denied extension)' '/*/spec.json'
  # A dot directory is reached only by naming it; * never matches a leading dot.
  new_stage; plant .well-known/security.txt; guard_ok "a dot directory named in full" '/.well-known/security.txt'
  new_stage; plant .well-known/other.txt; guard_no "another file in an allowed dot directory" 'other.txt  (dotfile)' '/.well-known/security.txt'
  new_stage; plant .well-known/security.txt; guard_no "a dot directory reached through *" '.well-known/security.txt  (dotfile)' '/*/security.txt'
  new_stage; plant .secret/spec.json; guard_no "a denied extension in a dot directory reached through *" '.secret/spec.json  (dotfile)' '/*/spec.json'
  # Even a glob the row check would have refused cannot lift a dotfile here.
  new_stage; plant .env; guard_no "a dotfile under /*" '.env  (dotfile)' '/*'
  new_stage; plant .env; guard_no "a dotfile under /.*" '.env  (dotfile)' '/.*'
  new_stage; plant .env; guard_no "a dotfile named outright" '.env  (dotfile)' '/.env'
  new_stage; plant x/.htaccess; guard_no "a nested dotfile named outright" 'x/.htaccess  (dotfile)' '/x/.htaccess'
  # A trailing newline in a name must not hide its extension or slip past an anchor.
  new_stage; plant "x/spec.json"$'\n'; guard_no "a name ending in a newline" 'control character in the name' '/*/spec.json'
  new_stage; plant "secret.env"$'\n'; guard_no "a denied extension hidden by a newline" 'control character in the name'
  new_stage; plant node_modules/lib/index.js; guard_no "node_modules at the root" 'node_modules/lib/index.js  (node_modules'
  new_stage; plant assets/node_modules/a.css; guard_no "a nested node_modules" 'assets/node_modules/a.css  (node_modules'
  new_stage; plant node_modules.html; plant my_node_modules/a.js; guard_ok "names that only contain node_modules"
  # Symlinks, a script of the site's own, /work, and paths the analytics proxy owns.
  new_stage; ln -s index.html "${stage}/alias.html"; guard_no "a symlink to a file" 'alias.html  (symlink)'
  new_stage; mkdir "${stage}/real"; plant real/a.html; ln -s real "${stage}/linked"; guard_no "a symlink to a directory" 'linked  (symlink)'
  new_stage; plant _worker.js; guard_no "the site's own _worker.js" '_worker.js  (the engine brings'
  new_stage; plant work/index.html; guard_no "/work" 'work  (/work is never published from here)'
  new_stage; plant working/index.html; plant about/work/index.html; guard_ok "names beside /work"
  for path in js/script.js js/pa-AbC_1-2.js js/pa-nel.css js/pa-x/a.js api/event api/event.html api/event/index.html; do
    new_stage; plant "${path}"; guard_no "${path}" "${path}  (the analytics proxy owns this path)"
  done
  new_stage; plant js/scripts.js; plant js/pa.js; plant api/events.html; plant api/event.htm; guard_ok "names beside the proxy's paths"
  # The free plan's limits.
  new_stage; { for n in $(seq 1 98); do printf '/p%s\n  X-A: b\n' "${n}"; done; printf '# a comment\n\n'; } >"${stage}/_headers"; guard_ok "_headers with 98 rules, and room for the engine's"
  new_stage; for n in $(seq 1 99); do printf '/p%s\n  X-A: b\n' "${n}"; done >"${stage}/_headers"; guard_no "_headers with 99 rules" '99 rules; Cloudflare allows 100 and the engine adds two'
  new_stage; printf '/*\n  X-A: %s\n' "$(printf 'x%.0s' $(seq 1 1993))" >"${stage}/_headers"; guard_ok "a _headers line of 2,000 characters"
  new_stage; printf '/*\n  X-A: %s\n' "$(printf 'x%.0s' $(seq 1 1994))" >"${stage}/_headers"; guard_no "a _headers line of 2,001 characters" 'a line over 2,000 characters'
  new_stage; { for n in $(seq 1 2000); do printf '/s%s /t 301\n' "${n}"; done; for n in $(seq 1 100); do printf '/d%s/* /t/:splat 301\n' "${n}"; done; } >"${stage}/_redirects"; guard_ok "_redirects at both limits"
  new_stage; for n in $(seq 1 2001); do printf '/s%s /t 301\n' "${n}"; done >"${stage}/_redirects"; guard_no "2,001 static redirects" '2001 static and 0 dynamic'
  new_stage; for n in $(seq 1 101); do printf '/d/:id%s /t 301\n' "${n}"; done >"${stage}/_redirects"; guard_no "101 dynamic redirects" '0 static and 101 dynamic'
  new_stage; python3 -c 'import sys; open(sys.argv[1], "wb").truncate(25 * 1024 * 1024)' "${stage}/at-limit.bin"; guard_ok "a file of exactly 25 MiB"
  new_stage; python3 -c 'import sys; open(sys.argv[1], "wb").truncate(25 * 1024 * 1024 + 1)' "${stage}/big.bin"; guard_no "a file one byte over 25 MiB" 'big.bin  (over 25 MiB)'
  new_stage; python3 -c '
import os, sys
for n in range(19998): open(os.path.join(sys.argv[1], "f%d.html" % n), "w").close()' "${stage}"; guard_ok "20,000 files"
  plant one-more.html; guard_no "20,001 files" '20001 files; a Worker holds 20000'
  # No index, no 404 page, an empty upload, a long list, and a scan that cannot finish.
  new_stage; rm "${stage}/index.html"; plant page.html; guard_no "no index.html" 'no index.html at the root'
  new_stage; rm "${stage}/404.html"; guard_no "no 404.html" 'no 404.html at the root'
  new_stage; rm "${stage}/404.html"; plant errors/404.html; plant 404.htm; plant 404/index.html; guard_no "a 404 page that is not the top-level 404.html" 'no 404.html at the root'
  new_stage; rm "${stage}/index.html" "${stage}/404.html"; plant page.html
  (set -euo pipefail; source "${DEPLOY}"; SITE_NO_INDEX=1 pages_guard "${stage}") >"${out}" 2>&1 || { cat "${out}"; fail "guard: SITE_NO_INDEX=1 must allow a site without index.html or 404.html"; }
  pass
  new_stage; rm "${stage}/index.html" "${stage}/404.html"; guard_no "an empty upload" 'the upload is empty'
  new_stage; for n in $(seq 1 25); do plant "n${n}.md"; done; guard_no "25 offending paths" 'and 5 more'
  assert "guard: at most 20 offending paths are listed" test "$(grep -c '(denied extension)' "${out}")" = 20
  if [[ "$(id -u)" != "0" ]]; then
    new_stage; mkdir "${stage}/locked"; plant locked/secret.env; chmod 000 "${stage}/locked"
    guard_no "a directory that cannot be read" 'could not scan all of'
    chmod 700 "${stage}/locked"
  else
    echo "note: the unreadable-directory case is skipped as root (root reads everything)."
  fi
}

# ---- headers: what a site's _headers must send ----------------------------------------
part_headers() {
  row '{}'
  # End to end, in each command that uploads: refused before nginx or Cloudflare hears of it.
  headers "$(grep -v Strict-Transport <<<"${SAFE}")"
  for cmd in "deploy dist" "deploy --dry-run dist" "worker-preview dist"; do
    reset
    # shellcheck disable=SC2086
    refused "${cmd} without HSTS" 'under /\*: Strict-Transport-Security is not served' ${cmd}
    no_cloudflare "${cmd} without HSTS"
    nothing_on_nginx "${cmd} without HSTS"
    no_stage_left "${cmd} without HSTS"
  done
  assert "the refusal says there is no override" grep -q 'There is no override. Nothing was uploaded' "${out}"
  rm "${src}/_headers"
  reset
  refused "a deploy with no _headers" 'no _headers file at its root' deploy dist
  no_cloudflare "a deploy with no _headers"
  nothing_on_nginx "a deploy with no _headers"
  headers "${SAFE}"
  row '{ "exclude": ["/_headers"] }'
  refused "a row that keeps _headers off the Worker" 'no _headers file at its root' deploy dist
  # No node, no check, no upload.
  row '{}'
  mkdir -p "${tmp}/no-node"
  for tool in sh touch xargs cmp bash git rsync python3 curl wrangler dirname cat sed grep tr mktemp mkdir cp rm find date readlink cut head tail sort tee wc ls ln mv chmod id env uname shasum awk stat sleep basename; do
    ! command -v "${tool}" >/dev/null || ln -sf "$(command -v "${tool}")" "${tmp}/no-node/${tool}"
  done
  reset
  PATH="${tmp}/no-node" refused "a machine with no node" 'node is not on PATH' deploy dist
  no_cloudflare "a machine with no node"
  nothing_on_nginx "a machine with no node"
  # A noindex on the domain needs the row to say so, and the row lifts nothing else.
  headers "${SAFE}" '  X-Robots-Tag: noindex'
  refused "a noindex on the live domain" 'takes pages of example.test out of search' deploy dist
  row '{ "hidden": false }'
  refused "a noindex with hidden false" 'takes pages of example.test out of search' deploy dist
  row '{ "hidden": true }'
  must_run "a noindex on a site meant to be hidden" deploy dist
  headers '/*' '  X-Robots-Tag: noindex'
  refused "a hidden site without its headers" 'Content-Security-Policy is not served' deploy dist
  # Without a "worker" key nobody reads the file: nginx adds the headers itself.
  row
  PATH="${tmp}/no-node" must_run "a site with no Worker, a poor _headers and no node" deploy dist
  # What was checked is what is sent: no line end is added or changed on the way.
  row '{}'
  headers "${SAFE}" $'  # a note\342\200\250  X-Frame-Options: ALLOWALL'
  must_run "a comment with a line separator in it" deploy dist
  assert "a comment is never baked into the script" grep -qFx "export const SITE_HEADERS = {${SAFE_JSON}}" "${CF}/snap/work/shared/site.js"
  sed $'s/$/\r/' <<<"${SAFE}" >"${src}/_headers"
  must_run "Windows line ends" deploy dist
  assert "Windows line ends reach the Worker as they are" cmp -s "${src}/_headers" <(head -c "$(wc -c <"${src}/_headers")" "${CF}/snap/stage/_headers")
  assert "Windows line ends stay out of the script" grep -qFx "export const SITE_HEADERS = {${SAFE_JSON}}" "${CF}/snap/work/shared/site.js"
  # The engine's own reading of the file refuses these too, should the check ever let one by.
  bake() { # bake <pattern> <lines...>
    local pattern="$1"
    shift
    mkdir -p "${tmp}/bake/stage" "${tmp}/bake/work/shared"
    printf '%s\n' "$@" >"${tmp}/bake/stage/_headers"
    if (set -euo pipefail; source "${DEPLOY}"; SITE=example.test PAGES_TMP="${tmp}/bake"; worker_headers) >"${out}" 2>&1; then fail "the engine must refuse: ${pattern}"; fi
    assert "the engine itself says: ${pattern}" grep -q -- "${pattern}" "${out}"
  }
  bake 'is not a header' "${SAFE}" '  X-(a): b'
  bake 'two "/\*" rules' "${SAFE}" "${SAFE}"

  # The rest drive the check directly.
  file="${tmp}/_headers"
  check() { node "${SCRIPT_DIR}/pages/check-headers.mjs" "${file}" example.test ${hidden:+"${hidden}"} >"${out}" 2>&1; }
  ok() { # ok <what> <lines...>
    local what="$1"
    shift
    printf '%s\n' "$@" >"${file}"
    check || { cat "${out}"; fail "headers: ${what}: expected to pass"; }
    pass
  }
  no() { # no <what> <pattern> <lines...>
    local what="$1" pattern="$2"
    shift 2
    printf '%s\n' "$@" >"${file}"
    if check; then fail "headers: ${what}: expected a refusal"; fi
    grep -qF -- "${pattern}" "${out}" || { cat "${out}"; fail "headers: ${what}: the refusal does not say: ${pattern}"; }
    pass
  }
  without() { grep -v "^  $1:" <<<"${SAFE}"; }
  hidden=""
  ok "a complete file" "${SAFE}"
  example="$(sed -n '/^\/\*$/,/^```$/p' "${SCRIPT_DIR}/../docs/site-deploy.md" | grep -v '^```')"
  assert "the docs hold an example" grep -q '^  Permissions-Policy:' <<<"${example}"
  ok "the docs' example" "${example}"
  ok "names in any case, comments and Windows line ends" "# a note: é" "$(tr 'A-Z' 'a-z' <<<"${SAFE}" | sed $'s/$/\r/')"
  # Each header: left out, commented out, empty, under a narrower path, on another host, detached.
  for name in X-Content-Type-Options Referrer-Policy Strict-Transport-Security Content-Security-Policy Permissions-Policy; do
    line="$(grep "^  ${name}:" <<<"${SAFE}")"
    no "${name} left out" "under /*: ${name}" "$(without "${name}")"
    no "${name} commented out" "under /*: ${name}" "$(without "${name}")" "  #${line}"
    no "${name} with no value" "under /*: ${name}" "$(without "${name}")" "  ${name}:"
    no "${name} with no colon" "under /*: ${name}" "$(without "${name}")" "${line/:/}"
    no "${name} under a narrower path" "under /*: ${name}" "$(without "${name}")" '/blog/*' "${line}"
    no "${name} under / only" "under /*: ${name}" "$(without "${name}")" '/' "${line}"
    no "${name} on another host" "under /*: ${name}" "$(without "${name}")" 'https://www.example.test/*' "${line}"
    no "${name} under a rule Cloudflare ignores" "Cloudflare ignores the rule \"http://example.test/*\"" "$(without "${name}")" 'http://example.test/*' "${line}"
    no "${name} before any rule" "under /*: ${name}" "${line}" "$(without "${name}")"
    no "${name} detached in a later rule" "under /blog/*: ${name}" "${SAFE}" '/blog/*' "  ! ${name}"
    no "${name} detached lower in the same rule" "both sets and detaches $(tr 'A-Z' 'a-z' <<<"${name}")" "${SAFE}" "  ! ${name}"
    ok "${name} replaced in a later rule" "${SAFE}" '/blog/*' "  ! ${name}" "${line}"
  done
  # The frame guard is either header, and a page needs one that closes it.
  csp="  Content-Security-Policy: default-src 'self'"
  no "no frame guard" 'under /*: neither X-Frame-Options nor CSP frame-ancestors' "$(without 'X-Frame-Options' | grep -v Content-Security)" "${csp}"
  ok "X-Frame-Options alone" "$(without Content-Security-Policy)" "${csp}"
  ok "frame-ancestors alone" "$(without X-Frame-Options)"
  no "frame-ancestors open to all" 'lets any site frame the page' "$(without Content-Security-Policy)" '  Content-Security-Policy: frame-ancestors *'
  no "the only frame guard replaced away" 'under /tool/*: neither X-Frame-Options' "$(without X-Frame-Options)" '/tool/*' '  ! Content-Security-Policy' "${csp}"
  no "X-Frame-Options detached lower in the same rule" 'both sets and detaches x-frame-options' "${SAFE}" '  ! X-Frame-Options'
  # Values that switch a header off.
  no "another value than nosniff" 'X-Content-Type-Options: nosniff is not served' "$(without X-Content-Type-Options)" '  X-Content-Type-Options: sniff'
  no "HSTS for no time" 'max-age 0 is below' "$(without Strict-Transport-Security)" '  Strict-Transport-Security: max-age=0'
  no "a referrer policy that leaks" 'sends the full URL' "$(without Referrer-Policy)" '  Referrer-Policy: unsafe-url'
  no "a leaking policy joined in a later rule" 'under /blog/*: Referrer-Policy: unsafe-url' "${SAFE}" '/blog/*' '  Referrer-Policy: unsafe-url'
  no "a report-only policy" 'Content-Security-Policy is not served' "$(without Content-Security-Policy)" "  Content-Security-Policy-Report-Only: default-src 'self'"
  # Two rules on one page can take the frame guard away between them, each harmless alone.
  both="$(without Content-Security-Policy)"
  fence="  Content-Security-Policy: frame-ancestors 'self'"
  app=('/app/*' '  ! X-Frame-Options' "${fence}")
  plain=('  ! Content-Security-Policy' "${csp}")
  no "each of two rules drops one frame guard" 'where /app/* and /app/docs/* both match: neither X-Frame-Options' "${both}" "${csp}" "${app[@]}" '/app/docs/*' "${plain[@]}"
  no "the same, on one page" 'where /app/* and /app/x both match' "${both}" "${csp}" "${app[@]}" '/app/x' "${plain[@]}"
  no "the same, one of them naming the host" 'both match: neither X-Frame-Options' "${both}" "${csp}" "${app[@]}" 'https://example.test/app/x' "${plain[@]}"
  no "the same, one of them a placeholder" 'both match: neither X-Frame-Options' "${both}" "${csp}" "${app[@]}" '/:page/x' "${plain[@]}"
  no "a second rule opens the frames the first unlocked" 'where /app/* and /app/x/* both match: CSP frame-ancestors lets any site' "${SAFE}" '/app/*' "${plain[@]}" '/app/x/*' '  Content-Security-Policy: frame-ancestors *'
  for path in '/docs/*' '/apple' '/app'; do
    ok "two such rules that never meet: ${path}" "${both}" "${csp}" "${app[@]}" "${path}" "${plain[@]}"
  done
  # A * in the host reaches into the path: https://*/x matches /app/x.
  no "a wildcard host" 'has a * in its host' "${both}" "${csp}" "${app[@]}" 'https://*/x' "${plain[@]}"
  no "a noindex under a wildcard host" 'has a * in its host' "${SAFE}" 'https://*s/kit' '  X-Robots-Tag: noindex'
  # Cloudflare puts what matched into the value.
  no "a noindex spelled by the address" 'the value of x-robots-tag holds :tag' "${SAFE}" '/:tag/*' '  X-Robots-Tag: :tag'
  no "a policy that holds :splat" 'the value of content-security-policy holds :splat' "${SAFE}" '/app/*' '  Content-Security-Policy: img-src https://x.example/:splat'
  ok "a placeholder in another header, and a word like one" "${SAFE}" '/:page/*' '  X-A: :page' '  Content-Security-Policy: img-src https://x.example:8080'
  no "a noindex under two placeholders side by side" 'two placeholders side by side in its host' "${SAFE}" 'https://:a:b/*' '  X-Robots-Tag: noindex'
  no "a placeholder that begins a later one" 'Cloudflare ignores the rule "/:post/:postId"' "${SAFE}" '/:post/:postId' '  X-A: b'
  ok "the longer name first" "${SAFE}" '/:postId/:post' '  X-A: b'
  no "a long rule" "under /$(printf 'x%.0s' $(seq 1 79))...: Permissions-Policy" "${SAFE}" "/$(printf 'x%.0s' $(seq 1 1900))" '  ! Permissions-Policy'
  no "a placeholder named twice" 'Cloudflare ignores the rule "/:a/:a"' "${SAFE}" '/:a/:a' '  X-A: b'
  # Rules apply in file order, the ones before "/*" included.
  no "a value spoiled by a rule before /*" 'under /app/*: Strict-Transport-Security max-age 0' '/app/*' '  Strict-Transport-Security: max-age=0' "${SAFE}"
  ok "a detach before /*, which then sets the header" '/app/*' '  ! Content-Security-Policy' "${SAFE}"
  # A line that does not do what it seems to.
  for line in '!X-Frame-Options' '! X-Frame-Options:' '!  X-Frame-Options' '! X Frame'; do
    no "the detach ${line}" 'does not detach a header' "${SAFE}" '/app/*' "  ${line}"
  done
  for line in 'X-(a): b' 'X Bad: b' 'X-Empty:' ': b' 'no colon'; do
    no "the line ${line} under another rule" 'is not a header' "${SAFE}" '/app/*' "  ${line}"
  done
  no "a header before any rule" 'it stands before any rule' '  X-A: b' "${SAFE}"
  no "a lone CR in a comment" 'a lone CR' "${SAFE}" $'# x\r/blog/*\r  ! Content-Security-Policy'
  # A rule Cloudflare drops, rewrites or replaces.
  no "no /* rule" 'it has no "/*" rule' "/index.html${SAFE#/\*}"
  no "a /* rule on the domain's own name only" 'it has no "/*" rule' "https://example.test${SAFE}"
  no "two wildcards" 'Cloudflare ignores the rule "/*/*"' "/*${SAFE}"
  no "a wildcard with :splat" 'Cloudflare ignores the rule "/:splat/*"' "${SAFE}" '/:splat/*' '  X-A: b'
  no "a rule read as /*" 'Cloudflare reads the rule "/*#x" as "/*"' "${SAFE}" '/*#x' '  X-A: b'
  no "a port" 'Cloudflare ignores the rule "https://example.test:8080/*"' "${SAFE}" 'https://example.test:8080/*' '  X-A: b'
  no "a path given twice" 'it has two "/blog/*" rules' "${SAFE}" '/blog/*' '  X-A: b' '/blog/*' '  X-B: c'
  ok "98 rules, indented" "${SAFE}" "$(for n in $(seq 1 97); do printf '  /p%s\n  X-A: b\n' "${n}"; done)"
  no "99 rules, indented" 'it has 99 rules' "${SAFE}" "$(for n in $(seq 1 98); do printf '  /p%s\n  X-A: b\n' "${n}"; done)"
  no "a line over 2,000 characters" 'a line over 2,000 characters' "${SAFE}" "  X-A: $(printf 'x%.0s' $(seq 1 2000))"
  printf '\357\273\277%s\n' "${SAFE}" >"${file}"
  if check; then fail "headers: a byte order mark: expected a refusal"; fi
  assert "headers: a byte order mark is refused by name" grep -q 'an invisible one: U+FEFF' "${out}"
  printf '%s\n# \377\n' "${SAFE}" >"${file}"
  if check; then fail "headers: a file that is not UTF-8: expected a refusal"; fi
  assert "headers: a file that is not UTF-8 is refused" grep -q 'could not be read' "${out}"
  : >"${file}"
  if check; then fail "headers: an empty file: expected a refusal"; fi
  assert "headers: an empty file is refused" grep -qF 'it has no "/*" rule' "${out}"
  rm "${file}"; mkdir "${file}"
  if check; then fail "headers: a directory: expected a refusal"; fi
  assert "headers: a directory named _headers is refused" grep -q 'could not be read' "${out}"
  rmdir "${file}"
  # Other rules a site may well have.
  ok "cache rules" "${SAFE}" '  Cache-Control: no-cache' '/assets/*' '  ! Cache-Control' '  Cache-Control: public, max-age=31536000, immutable'
  ok "a second policy beside the first" "${SAFE}" '/app/*' "${csp}"
  # noindex: on the domain in any form, and nowhere else.
  hide='out of search'
  for value in noindex NoIndex 'nofollow, noindex' none 'noindex; nofollow' 'nofollow;none' 'googlebot: noindex' 'googlebot: none'; do
    no "X-Robots-Tag: ${value}" "${hide}" "${SAFE}" "  X-Robots-Tag: ${value}"
  done
  for rule in '/blog/*' '/' 'https://example.test/blog/*' 'https://EXAMPLE.test/blog/*' 'https://:site.test/*'; do
    no "a noindex under ${rule}" "${hide}" "${SAFE}" "${rule}" '  X-Robots-Tag: noindex'
  done
  for rule in 'https://:project.pages.dev/*' 'https://preview.example.test/*' 'https://examplestest/*'; do
    ok "a noindex under ${rule}" "${SAFE}" "${rule}" '  X-Robots-Tag: noindex'
  done
  for value in all nofollow 'max-image-preview: none' 'max-image-preview:none, nofollow'; do
    ok "X-Robots-Tag: ${value}" "${SAFE}" "  X-Robots-Tag: ${value}"
  done
  hidden=hidden
  ok "a noindex on a hidden site" "${SAFE}" '  X-Robots-Tag: noindex'
  hidden=yes
  no "a third argument that is not hidden" 'usage: check-headers.mjs' "${SAFE}"
  hidden=""
}

# ---- preview: a second Worker, never the site's ------------------------------------
part_preview() {
  row '{}'
  git -C "${work}" checkout -q -b "Feature/New_Thing"
  printf 'unmerged\n' >>"${work}/README"
  git -C "${work}" commit -q -am "an unmerged change"
  preview_sha="$(git -C "${work}" rev-parse HEAD)"
  printf '%s\n' "${preview_sha}" >"${src}/.build-sha"
  reset
  must_run "a preview of an unmerged tree" worker-preview dist
  assert "preview: wrangler gets exactly this" test "$(grep '^WRANGLER \[' "${CF}/calls")" = "WRANGLER [deploy] [--message=preview ${preview_sha}]"
  assert "preview: it goes to the second Worker" grep -q '"name": "example-test-preview".*"workers_dev": true' "${CF}/snap/work/wrangler.json"
  assert "preview: the site's Worker is not made" python3 -c 'import json, sys; sys.exit(list(json.load(open(sys.argv[1]))["workers"]) != ["example-test-preview"])' "${CF}/state.json"
  assert "preview: its address is checked, then printed" grep -qFx 'Preview: https://example-test-preview.acct-login.workers.dev/' "${out}"
  assert "preview: it is noindex" grep -q 'X-Robots-Tag: noindex' "${CF}/snap/stage/_headers"
  assert "preview: no route is read or set" test "$(calls routes)" = 0
  nothing_on_nginx "preview"
  no_stage_left "after a preview"
  FAKE_STALE=worker refused "a preview that doesn't answer" 'the preview is NOT serving this release' worker-preview dist
  FAKE_WRANGLER=fail refused "a preview that fails" 'no preview was deployed' worker-preview dist
  if grep -q '0f0f0f0f' "${out}"; then fail "an id in wrangler's own output must be masked"; fi
  pass
  git -C "${work}" checkout -q main
  # It still refuses what a deploy refuses about the upload itself.
  printf 'KEY=1' >"${src}/.env"
  git -C "${work}" rev-parse HEAD >"${src}/.build-sha"
  reset
  refused "a preview holding .env" '\.env  (dotfile)' worker-preview dist
  rm "${src}/.env"
  mkdir -p "${src}/.claude"
  printf 'x' >"${src}/.claude/settings.json"
  refused "a preview holding .claude" 'holds paths that must never be on the site' worker-preview dist
  rm -rf "${src}/.claude"
  printf '%s\n' 0000000000000000000000000000000000000000 >"${src}/.build-sha"
  refused "a preview of a stale build" 'was built from 000000000000' worker-preview dist
  git -C "${work}" rev-parse HEAD >"${src}/.build-sha"
  no_cloudflare "the refused previews"
  # Deleting it leaves the site's own Worker alone, and is believed only when it's gone.
  must_run "the site's own deploy" deploy dist
  FAKE_WRANGLER=lies refused "a delete that did nothing" 'is still there' worker-preview-delete
  reset
  must_run "deleting the preview" worker-preview-delete
  assert "delete: names the preview only" grep -qFx 'WRANGLER [delete] [--name=example-test-preview]' "${CF}/calls"
  assert "delete: the site's Worker is still there" python3 -c 'import json, sys; sys.exit(list(json.load(open(sys.argv[1]))["workers"]) != ["example-test"])' "${CF}/state.json"
  must_run "deleting a preview that's gone" worker-preview-delete
  # An old helper has an old guard, so it uploads no preview.
  git clone -q "${tmp}/fresh/helper-origin.git" "${tmp}/preview-helper"
  git -C "${tmp}/preview-helper" commit -q --allow-empty -m newer
  git -C "${tmp}/preview-helper" push -q origin main
  reset
  refused "a preview from a stale helper" 'not the merged tip' worker-preview dist
  no_change "a preview from a stale helper"
}

# ---- pin: which wrangler runs -------------------------------------------------------
part_pin() {
  # Without the test hook the engine installs wrangler once, outside every clone, in
  # the user's cache directory, from the lockfile in scripts/pages. npm is a stand-in
  # that "installs" the wrangler stand-in under the version FAKE_NPM_INSTALLS names.
  cache_dir="${XDG_CACHE_HOME}/gorfednet-site-deploy/wrangler-4.156.1"
  cat >"${shim}/npm" <<SHIM
#!/usr/bin/env bash
printf '%s\n' "\$*" >>"${tmp}/npm-args"
[[ "\$1" == ci && "\$2" == --prefix && "\$4" == --ignore-scripts && \$# -eq 4 ]] || { echo "npm stand-in: unexpected arguments: \$*" >&2; exit 64; }
[[ -f "\$3/package.json" && -f "\$3/package-lock.json" ]] || { echo "npm stand-in: no lockfile in \$3" >&2; exit 65; }
mkdir -p "\$3/node_modules/.bin"
cat >"\$3/node_modules/.bin/wrangler" <<INNER
#!/usr/bin/env bash
if [[ "\\\$1" == --version ]]; then echo "\${FAKE_NPM_INSTALLS:-4.156.1}"; exit 0; fi
exec "${shim}/wrangler" "\\\$@"
INNER
chmod +x "\$3/node_modules/.bin/wrangler"
SHIM
  chmod +x "${shim}/npm"
  row '{}'
  reset
  : >"${tmp}/npm-args"
  SITE_WRANGLER='' must_run "a deploy with no wrangler installed" deploy dist
  assert "pin: a missing wrangler is installed with npm ci, in the cache directory" grep -qFx "ci --prefix ${cache_dir} --ignore-scripts" "${tmp}/npm-args"
  assert "pin: it is installed from the repository's lockfile" cmp -s "${SCRIPT_DIR}/pages/package-lock.json" "${cache_dir}/package-lock.json"
  assert "pin: nothing is installed inside the helper clone" test ! -e "${FRESH_HELPER_DIR}/pages/node_modules"
  assert "pin: the helper clone stays clean (git clean would remove nothing)" test -z "$(git -C "${FRESH_HELPER_DIR}" status --porcelain --ignored)"
  assert "pin: the installed binary did the upload" test "$(calls '^WRANGLER \[deploy\]')" = 1
  reset
  : >"${tmp}/npm-args"
  SITE_WRANGLER='' must_run "a deploy with the pinned wrangler installed" deploy dist
  assert "pin: the right version is not reinstalled" test ! -s "${tmp}/npm-args"
  sed -i.bak 's/4\.156\.1/4.156.2/' "${cache_dir}/node_modules/.bin/wrangler"
  reset
  SITE_WRANGLER='' must_run "a deploy with another wrangler version installed" deploy dist
  assert "pin: another version is replaced with npm ci" test "$(wc -l <"${tmp}/npm-args" | tr -d ' ')" = 1
  printf '{ "stale": true }\n' >"${cache_dir}/package-lock.json"
  reset
  : >"${tmp}/npm-args"
  SITE_WRANGLER='' must_run "a deploy after the lockfile changed" deploy dist
  assert "pin: a changed lockfile means a fresh npm ci" test "$(wc -l <"${tmp}/npm-args" | tr -d ' ')" = 1
  assert "pin: the cache holds the repository's lockfile again" cmp -s "${SCRIPT_DIR}/pages/package-lock.json" "${cache_dir}/package-lock.json"
  reset
  rm -rf "${cache_dir}"
  FAKE_NPM_INSTALLS=4.157.0 SITE_WRANGLER='' refused "npm ci leaving another version" 'is not wrangler 4.156.1 after npm ci' deploy dist
  no_change "npm ci leaving another version"
  # A rollback of the Worker never waits for npm: any wrangler already there will do.
  rm -rf "${site_dir}" "${cache_dir}"
  account_reset
  page one
  SITE_WRANGLER='' must_run "recovery: a release" deploy dist
  one="$(current_id)"
  route
  page two
  SITE_WRANGLER='' must_run "recovery: a second release" deploy dist
  # The pin has moved since: only an older version's directory is there.
  mv "${cache_dir}" "${cache_dir%/*}/wrangler-4.100.0"
  : >"${tmp}/npm-args"
  SITE_WRANGLER='' must_run "recovery: a rollback after the pin moved" rollback
  assert "recovery: nothing was installed" test ! -s "${tmp}/npm-args" -a "$(worker_release)" = "${one}"
  rm -rf "${cache_dir%/*}/wrangler-4.100.0"
  state "s['routes'] = []"
  # No npm at all: a clear refusal before anything is uploaded. PATH here holds the
  # stand-ins (minus npm) and the system directories only.
  rm -rf "${cache_dir}"
  no_npm="${tmp}/shim-no-npm"
  mkdir -p "${no_npm}"
  cp "${shim}/rsync" "${shim}/curl" "${no_npm}/"
  printf '#!/bin/sh\nexec "%s" "$@"\n' "$(command -v node)" >"${no_npm}/node" # often beside npm, and the header check needs it
  chmod +x "${no_npm}/node"
  if PATH="${no_npm}:/usr/bin:/bin" command -v npm >/dev/null 2>&1; then
    echo "note: the no-npm case is skipped: this machine has npm in /usr/bin or /bin."
  else
    rm -rf "${site_dir}"
    reset
    PATH="${no_npm}:/usr/bin:/bin" SITE_WRANGLER='' refused "no npm on PATH" 'npm is not on PATH' deploy dist
    no_change "no npm on PATH"
    nothing_on_nginx "no npm on PATH"
  fi
  assert "pin: package.json pins wrangler exactly" grep -qF '"wrangler": "4.156.1"' "${SCRIPT_DIR}/pages/package.json"
  assert "pin: the lockfile carries wrangler 4.156.1 with an integrity hash" python3 -c '
import json, sys
lock = json.load(open(sys.argv[1]))["packages"]
w = lock["node_modules/wrangler"]
missing = [name for name, p in lock.items() if name and not p.get("link") and not p.get("integrity")]
sys.exit(0 if w["version"] == "4.156.1" and w["integrity"].startswith("sha512-") and not missing else "missing integrity: %r" % missing[:5])' "${SCRIPT_DIR}/pages/package-lock.json"
  assert "pin: the engine never calls npx" bash -c "! grep -nE '^[^#]*\\bnpx\\b' '${DEPLOY}'"
}

[[ " ${PARTS[*]} " == *" ${part} "* ]] || fail "no such part: ${part} (${PARTS[*]})"
"part_${part}"
echo "checks: ${CHECKS}"
