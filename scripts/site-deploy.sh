#!/usr/bin/env bash
# Release-based static site deploy: to dapyllil's local disk, and for a
# site that has one, to a Cloudflare Worker holding the same files.
#
#   site-deploy.sh deploy [--dry-run] <local-dir>
#   site-deploy.sh rollback [<release-id>]
#   site-deploy.sh list
#   site-deploy.sh prune
#   site-deploy.sh route-on | route-off
#   site-deploy.sh worker-preview <local-dir>
#   site-deploy.sh worker-preview-delete
#
# Layout on the host (owned by the local user `sitedeploy`):
#
#   $SITE_ROOT/$SITE/releases/<UTC-stamp>-<gitsha>/   immutable, one per deploy
#   $SITE_ROOT/$SITE/current -> releases/<id>          relative symlink
#   $SITE_ROOT/$SITE/verified/<id>                     empty marker: this release finished a
#                                                      deploy whose live check passed
#
# nginx serves $SITE_ROOT/$SITE/current read-only. Switching the symlink is a
# rename on local disk, so no nginx restart is needed. This replaces the
# in-place CIFS writes of nas-ssh-deploy.sh, which stays only until every site
# has moved.
#
# Configuration: `.deploy-env` in the current directory (sourced), or the
# environment. Keys:
#   SITE            required. The folder name, a single path segment (4thcltr.com).
#   SITE_HOST       default sitedeploy@dapyllil
#   SITE_ROOT       default /srv/sites
#   SITE_KEEP       newest releases kept after a deploy, default 5, minimum 2. The
#                   release current before the deploy is kept too, so up to
#                   SITE_KEEP+1 stay on disk.
#   SITE_LIVE_URL   URL whose index.html must equal the deployed one. Default
#                   https://$SITE/ when $SITE is a fleet.json slug; otherwise
#                   the live check is skipped, loudly.
#   SITE_EXCLUDES   extra rsync excludes, whitespace separated
#   SITE_NO_INDEX   set to 1 for a site with no index.html at its root. The
#                   release is then published without that check and the live
#                   check only asserts reachability.
#   MERGED_TIP_GIT_TRIES, MERGED_TIP_GIT_BOUND, MERGED_TIP_GIT_PAUSE
#                   how the merged-tip check talks to origin: attempts per git
#                   call (default 3), seconds each attempt may take (60), and
#                   seconds between attempts (5). See remote_git.
# Test hooks (not for deploys): SITE_SSH=local runs the remote commands with
# sh on this machine and rsyncs to a local path; SITE_CURL, SITE_NOW,
# SITE_FLEET_FILE, SITE_LIVE_RETRIES, SITE_LIVE_DELAY.
#
# Cloudflare Worker backend (row 3.69). A "worker" key in a site's fleet.json row sends
# every deploy to dapyllil (nginx) and then to a Cloudflare Worker that holds the same
# release as static files:
#   "worker": { "allow": ["/*/spec.json"], "exclude": ["/big.mp3"] }     (or just {})
# No key means dapyllil only, exactly as before, and no call to Cloudflare. The Worker's
# name is the site's with dashes for dots (example.com: example-com).
#
# Which copy a visitor gets is decided by one Worker route, <site>/*, laid over the
# site's DNS record. It is READ FROM CLOUDFLARE by every command that depends on it and
# is never kept in a file:
#   no route        nginx serves. A deploy checks nginx on the domain, then the Worker on
#                   its own workers.dev address. rollback switches nginx.
#   route present   the Worker serves. A deploy checks the Worker on the domain, and takes
#                   it back to the version before when that fails. rollback and list act
#                   on the Worker; nginx still gets each release, unchecked.
#   anything else   (no answer, another Worker, a wider route): nothing is published,
#                   switched or rolled back, and the command says so.
# route-on and route-off are the only commands that add or remove the route. DNS is never
# touched, so route-off puts visitors back on nginx's current release.
#
#   - The upload is staged without the engine's files, /work and the row's "exclude" paths,
#     then passes the upload guard (pages_guard: what nginx denies and a Worker cannot, plus
#     the free plan's limits). "allow" exempts paths from it; * is one path segment.
#   - _headers and _redirects at the root are read by Cloudflare and never sent to nginx.
#     _headers must send the security headers nginx adds, on every path, and no noindex on
#     the live domain unless the row says "hidden": true (worker_header_guard).
#     The engine adds two _headers rules: noindex on workers.dev addresses, and a mark on
#     the domain (x-site-copy: worker) that shows which copy answered.
#   - scripts/pages/worker.js runs only for the paths in WORKER_FIRST (analytics, and the
#     error pages by name). Everything else, a 404 included, is a free static request:
#     scripts/pages/prove-routing.sh shows it on the pinned wrangler.
#   - Each version carries its release id and the hash of its index.html in its message,
#     so `rollback <release-id>` finds it and the check after a rollback compares content.
#   - worker-preview uploads to a second Worker, <name>-preview, on workers.dev only, and
#     prints its address; worker-preview-delete removes it. Neither touches the site.
#   - wrangler is pinned to 4.156.1 by scripts/pages/package-lock.json and installed
#     with `npm ci --ignore-scripts` into ${XDG_CACHE_HOME:-~/.cache}/gorfednet-site-deploy/,
#     outside every clone, when missing or another version. Never npx. npm must be
#     on PATH for that one install.
#   - Checks of what Cloudflare serves try 10 times, 6 seconds apart
#     (SITE_WORKER_LIVE_RETRIES, SITE_WORKER_LIVE_DELAY): a change takes time to spread.
#   - One record says which releases are good, for both copies: nginx's verified/ markers.
#   - SITE_ROLLBACK_NGINX_ONLY=1 makes rollback switch nginx whatever serves the domain,
#     with no live check: for lining nginx up before a route-off, which refuses while the
#     two copies differ. SITE_ROUTE_OFF_ANYWAY=1 skips that refusal.
#   - Run route-off before taking the "worker" key away: without the key the route is
#     never read, and every command acts on nginx.
# Two files on the deploying machine, neither in any repository. They and the helpers
# named pages_* keep the name of the Pages backend this replaced:
#   ~/.ship-bot/cloudflare-pages.token   the API token, alone. A regular file of mode
#       600; a symlink, another mode or an empty file is refused. ONLY THIS ENGINE
#       READS IT: to check that it isn't empty, to mask it in output, and into the
#       environment of wrangler and the standard input of curl. Never an argument,
#       never printed. No session or person needs to
#       open it; ship-bot reads it only to mask it in logs and comments.
#   ~/.ship-bot/cloudflare-pages.env     KEY=value lines, parsed, never sourced:
#       PLAUSIBLE_ORIGIN (a bare https origin, baked into the staged script and never
#       printed) and one CLOUDFLARE_ACCOUNT_ID_<SITE> a site, the name in capitals with
#       _ for every other character (CLOUDFLARE_ACCOUNT_ID_EXAMPLE_COM). There is no
#       shared default: a wrong account is refused, not guessed. The environment wins
#       over the file.
# Test hooks (not for deploys): SITE_WRANGLER (a stand-in for the wrangler binary),
# SITE_PAGES_TOKEN_FILE, SITE_PAGES_ENV_FILE.
#
# Before anything else a deploy checks the git state of the directory it runs in
# (the site repository): HEAD must be exactly origin's default branch and no
# tracked file may be modified; and the directory it is given to upload must hold
# no `.claude` path or `.git` at any depth. Otherwise it refuses. Emergency
# override of the first two: DEPLOY_ALLOW_UNMERGED=1 with DEPLOY_REASON="why"
# (required), which prints a warning naming the SHA. The upload check has no
# override. The live
# check below compares the live site with the LOCAL build, so without this a
# stale clone passes it (2026-10-20).
#
# Then the upload itself must have been built from HEAD: a .build-sha in it that is
# not HEAD is refused, and so is a missing one for a site fleet.json marks
# "buildStamp": true. No override (require_fresh_build).
#
# A deploy uploads to releases/<id>.partial (hard-linking unchanged files from
# the current release), refuses an empty release or one with no index.html,
# renames it into place, switches `current`, fetches the live site and compares
# index.html byte for byte, then prunes old releases. On a mismatch it switches
# `current` back to the previous release and exits non-zero, with no prune.
#
# Atomic switch: `ln -s releases/<id> current.new` then a rename over `current`.
# GNU `mv -T` does that on Linux; BSD mv (macOS, where the tests run) has no -T,
# so the snippet falls back to python3 os.rename, which is the same rename(2).
# With neither it refuses rather than force-relinking, which is not atomic.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

die() {
  echo "site-deploy: $*${WORKER_HINT:+ ${WORKER_HINT}}" >&2
  exit 1
}

usage() {
  sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2
  exit 2
}

# The upload must hold no `.claude` path and no `.git` file or directory at any
# depth. No override. require_merged_tip runs it first; worker-preview runs it alone.
# Usage: require_clean_upload <upload-dir>
require_clean_upload() {
  local upload="$1" label="[site-deploy]"
  local leaks find_err
  # Fail closed: a find that cannot read part of the upload could miss a .claude or .git there.
  find_err="$(mktemp)"
  if ! leaks="$(find "${upload}" \( -name .claude -o -name .git \) -print 2>"${find_err}")"; then
    {
      printf '%s Refusing to publish: could not scan all of %s for .claude or .git:\n' "${label}" "${upload}"
      sed 's/^/    /' "${find_err}" | head -10
    } >&2
    rm -f "${find_err}"
    return 1
  fi
  rm -f "${find_err}"
  leaks="$(printf '%s\n' "${leaks}" | sed '/^$/d' | sort | head -20)"
  if [[ -n "${leaks}" ]]; then
    {
      printf '%s Refusing to publish: %s holds paths that must never be on the site:\n' "${label}" "${upload}"
      printf '%s\n' "${leaks}" | sed 's/^/    /'
      printf '%s Keep .claude and .git out of the upload (add .claude to .deployignore or the build'"'"'s excludes). There is no override for this.\n' "${label}"
    } >&2
    return 1
  fi
  return 0
}

# Run a command, killing it after MERGED_TIP_GIT_BOUND seconds when that is set
# (remote_git always sets it: 60 by default, 20 in warn mode). Exit 124 on a
# stall, and only on a stall. Uses `timeout` where it exists (the pool hosts and this
# Mac have it), else a background watchdog. Row 1.188: a stalled GitHub must not hold
# the rollback's exit code.
bounded_git() {
  local secs="${MERGED_TIP_GIT_BOUND:-}"
  if [[ -z "${secs}" ]]; then "$@"; return; fi
  if command -v timeout >/dev/null 2>&1; then timeout -k 2 "${secs}" "$@"; return; fi
  # The watchdog marks the flag before it kills anything, so a stall is told apart
  # from git's own failure (exit 128) and from a parent that exits 0 once its child
  # is killed: either way the flag, not the exit code, says it stalled.
  local pid wd rc flag="${TMPDIR:-/tmp}/site-deploy-wd.$$.${RANDOM}${RANDOM}"
  rm -f "${flag}"
  "$@" &
  pid=$!
  ( sleep "${secs}"; : > "${flag}"; pkill -P "${pid}" 2>/dev/null; kill "${pid}" 2>/dev/null ) >/dev/null 2>&1 &
  wd=$!
  rc=0
  wait "${pid}" || rc=$?
  kill "${wd}" 2>/dev/null; wait "${wd}" 2>/dev/null || true
  if [[ -e "${flag}" ]]; then
    rm -f "${flag}"
    rc=124
  fi
  return "${rc}"
}

# Run a git command that talks to origin: each attempt bounded by MERGED_TIP_GIT_BOUND
# seconds (60 when unset), up to MERGED_TIP_GIT_TRIES attempts (3) with
# MERGED_TIP_GIT_PAUSE seconds (5) between them; a value that is not a whole number
# above 0 (pause: 0 or more) takes the default. stdout is printed only from the attempt
# that succeeded. Each failed attempt prints one line to stderr, so a retry that then
# passes still leaves a trace. On a final failure it writes why to the file named by $1
# (attempt count, exit code or stall, git's last stderr lines) and returns non-zero; the
# caller still refuses. A permanent failure (no origin, no access) is retried too: it
# costs the pauses and changes nothing else. Incident 2026-12-18: one fetch's TLS
# handshake to github.com got no answer for libcurl's 300-second connect limit, git's
# error went to /dev/null, and ship-bot's deploy of 4thcltr.com PR 391 stopped on
# "could not fetch origin/main" with nothing to say why.
remote_git() {
  local why_file="$1"
  shift
  local tries="${MERGED_TIP_GIT_TRIES:-}" pause="${MERGED_TIP_GIT_PAUSE:-}" secs="${MERGED_TIP_GIT_BOUND:-}"
  [[ "${tries}" =~ ^[1-9][0-9]*$ ]] || tries=3
  [[ "${secs}" =~ ^[1-9][0-9]*$ ]] || secs=60
  [[ "${pause}" =~ ^[0-9]+$ ]] || pause=5
  local n=0 rc=0 out="" err last=""
  err="$(mktemp "${TMPDIR:-/tmp}/site-deploy-git.XXXXXX")" || {
    printf 'could not make a temporary file in %s to hold git'"'"'s error' "${TMPDIR:-/tmp}" > "${why_file}"
    return 1
  }
  while (( n < tries )); do
    n=$((n + 1))
    rc=0
    out="$(MERGED_TIP_GIT_BOUND="${secs}" GIT_TERMINAL_PROMPT=0 bounded_git "$@" 2>"${err}")" || rc=$?
    if [[ "${rc}" -eq 0 ]]; then
      rm -f "${err}"
      if [[ -n "${out}" ]]; then printf '%s\n' "${out}"; fi
      return 0
    fi
    last="$(tail -1 "${err}" 2>/dev/null)"
    if [[ "${rc}" -eq 124 ]]; then
      printf '[site-deploy] git %s: attempt %s of %s stalled past %ss%s\n' "${4:-}" "${n}" "${tries}" "${secs}" "${last:+: ${last}}" >&2
    else
      printf '[site-deploy] git %s: attempt %s of %s exited %s%s\n' "${4:-}" "${n}" "${tries}" "${rc}" "${last:+: ${last}}" >&2
    fi
    if (( n < tries )); then sleep "${pause}"; fi
  done
  {
    if [[ "${rc}" -eq 124 ]]; then
      printf '%s attempt(s), the last stalled past %ss' "${n}" "${secs}"
    else
      printf '%s attempt(s), the last exited %s' "${n}" "${rc}"
    fi
    if [[ -s "${err}" ]]; then
      printf ': %s' "$(tail -3 "${err}" | tr '\n' ' ' | sed 's/[[:space:]]*$//')"
    fi
  } > "${why_file}"
  rm -f "${err}"
  return 1
}

# Refuse to publish anything but the merged tip of the repository's default
# branch. Incident 2026-10-20: blackpixelrecords.com's clone sat on an old main
# commit after its Plausible PR had merged upstream. `make deploy` from it would
# have published the old site without the tracker, and the live check would have
# said "serves this release", because that check compares the live site with the
# LOCAL build and never with origin. The same day a builder worktree inside
# another clone was published, because deploys rsync the working tree.
#
# Refuses when
#   - the remote's default branch cannot be fetched (fails closed, never skips);
#   - HEAD is not exactly that commit: behind, ahead or diverged;
#   - a tracked file has uncommitted changes;
#   - the directory being uploaded contains a `.claude` path or a `.git` file or
#     directory at any depth (agent worktrees live under <repo>/.claude/worktrees,
#     and a build or stage that copies the repo root carries them to the NAS).
#     NO override reaches this one.
# Untracked files are the publish-set checks' job (.deployignore), not this.
#
# Emergency override of the first three: DEPLOY_ALLOW_UNMERGED=1 with
# DEPLOY_REASON="why". It still runs the checks, prints each problem with the
# SHA and the reason, and goes on. Without a reason it refuses, even when the
# tree is fine.
#
# Usage: require_merged_tip [repo-dir] [upload-dir]   (repo-dir defaults to the current directory)
#   cmd_deploy calls it first, before .deploy-env is read and before anything is
#   staged or uploaded. Every site runs site-deploy.sh from its repo root, so the
#   current directory is the site repository, not this one. <local-dir> may be a
#   stage copy outside any repository; only the repo's own state is judged.
require_merged_tip() {
  local dir="${1:-${PWD}}"
  local upload="${2:-}"
  local label="[site-deploy]"
  local override=0
  if [[ "${DEPLOY_ALLOW_UNMERGED:-0}" == "1" ]]; then
    override=1
    if [[ -z "${DEPLOY_REASON:-}" ]]; then
      echo "${label} DEPLOY_ALLOW_UNMERGED=1 needs DEPLOY_REASON=\"why this cannot wait for a merge\". Refusing." >&2
      return 1
    fi
  fi

  # The upload-directory check comes first and is never overridable.
  if [[ -n "${upload}" ]]; then
    require_clean_upload "${upload}" || return 1
  fi

  local problems=() top="" head="" branch="" tip="" fix=""
  top="$(git -C "${dir}" rev-parse --show-toplevel 2>/dev/null)" || top=""
  if [[ -z "${top}" ]]; then
    problems+=("${dir} is not inside a git work tree, so nothing says what it would publish.")
  else
    top="$(cd "${top}" && pwd -P)"
    head="$(git -C "${top}" rev-parse HEAD 2>/dev/null)" || head=""
    # The remote names its own default branch; do not assume it is main.
    local symref="" ls="" why_file why=""
    why_file="$(mktemp "${TMPDIR:-/tmp}/site-deploy-why.XXXXXX")" || why_file="/dev/null"
    if ls="$(remote_git "${why_file}" git -C "${top}" ls-remote --symref origin HEAD)"; then
      symref="$(printf '%s\n' "${ls}" | sed -n 's|^ref: refs/heads/\(.*\)[[:space:]]HEAD$|\1|p' | head -1)"
    else
      why=" ($(cat "${why_file}" 2>/dev/null || true))"
      [[ "${why}" == " ()" ]] && why=" (no detail kept: no temporary file)"
    fi
    branch="${symref}"
    if [[ -z "${branch}" ]]; then
      problems+=("could not read the default branch of origin (is the network up and origin set?)${why}. A deploy cannot tell whether this is the latest code.")
    elif ! remote_git "${why_file}" git -C "${top}" fetch --quiet origin \
      "+refs/heads/${branch}:refs/remotes/origin/${branch}"; then
      why="$(cat "${why_file}" 2>/dev/null || true)"
      problems+=("could not fetch origin/${branch} (${why:-no detail kept: no temporary file}). A deploy cannot tell whether this is the latest code.")
    else
      tip="$(git -C "${top}" rev-parse "refs/remotes/origin/${branch}")"
      if [[ "${head}" != "${tip}" ]]; then
        local base state
        base="$(git -C "${top}" merge-base "${head}" "${tip}" 2>/dev/null)" || base=""
        if [[ "${base}" == "${head}" ]]; then
          state="is behind"
          fix="git pull --ff-only"
        elif [[ "${base}" == "${tip}" ]]; then
          state="is ahead of"
          fix="merge your pull request first, then git pull --ff-only"
        else
          state="has diverged from"
          fix="merge your pull request first, then bring this clone to origin/${branch}"
        fi
        problems+=("HEAD ${head:0:7} ${state} origin/${branch} ${tip:0:7}. Fix: ${fix}.")
      fi
    fi

    [[ "${why_file}" == /dev/null ]] || rm -f "${why_file}"

    local dirty
    dirty="$(git -C "${top}" status --porcelain --untracked-files=no 2>/dev/null)" || dirty="?"
    if [[ -n "${dirty}" ]]; then
      problems+=("tracked files have uncommitted changes (commit them in a merged PR, or discard them):
$(printf '%s\n' "${dirty}" | head -10 | sed 's/^/    /')")
    fi
  fi

  if [[ "${#problems[@]}" -eq 0 ]]; then
    return 0
  fi

  local p
  if [[ "${override}" == "1" ]]; then
    {
      printf '%s\n' "========================================================================"
      printf '%s WARNING: DEPLOYING AN UNMERGED TREE (DEPLOY_ALLOW_UNMERGED=1)\n' "${label}"
      printf '%s publishing commit %s from %s\n' "${label}" "${head:0:7}" "${top:-${dir}}"
      printf '%s reason given: %s\n' "${label}" "${DEPLOY_REASON}"
      for p in "${problems[@]}"; do printf '  - %s\n' "${p}"; done
      printf '%s\n' "========================================================================"
    } >&2
    return 0
  fi
  {
    printf '%s Refusing to publish: this is not the latest merged code.\n' "${label}"
    for p in "${problems[@]}"; do printf '  - %s\n' "${p}"; done
    printf '%s For an emergency only: DEPLOY_ALLOW_UNMERGED=1 DEPLOY_REASON="why" (it prints a warning and is on the record).\n' "${label}"
  } >&2
  return 1
}

# Refuse to publish a build that was not made from the commit being deployed.
# Incident 2026-10-20: gorfmusic.com's ./deploy.sh was run on its own, without the
# build. require_merged_tip passed (the clone was origin/main and clean) but dist/
# was the morning's build, and the new /privacy page went live as a 404. That guard
# proves the source is the merged tip; this proves the upload was built from it.
#
# A built site's build writes its upload directory's .build-sha as its last step:
# `git rev-parse HEAD`, with `-dirty` appended when tracked files were modified at
# build time. (A dotfile: nginx denies every dotfile, and it is neither .claude nor
# .git, which require_merged_tip refuses.)
#
# Refuses when
#   - the upload holds a .build-sha that is not exactly HEAD (an old build, or one
#     made from a modified tree);
#   - the upload holds no .build-sha and fleet.json marks the site "buildStamp": true;
#   - fleet.json cannot be read, or SITE's entry cannot be parsed, while there is no
#     stamp (nothing then says whether the site is built).
# A site whose fleet.json entry lacks buildStamp (the static sites with no build
# step, and built sites until their build writes the stamp) may upload without one.
# There is no override: a stale build is never what a deploy wants. Rebuild.
#
# Usage: require_fresh_build <repo-dir> <upload-dir> <site> [fleet-file]
require_fresh_build() {
  local dir="$1" upload="$2" site="$3" fleet="${4:-${SCRIPT_DIR}/../fleet.json}"
  local label="[site-deploy]" head stamp_file want
  head="$(git -C "${dir}" rev-parse HEAD 2>/dev/null)" || {
    echo "${label} Refusing to publish: cannot read HEAD of ${dir}." >&2
    return 1
  }
  stamp_file="${upload%/}/.build-sha"
  if [[ -f "${stamp_file}" ]]; then
    local built
    built="$(tr -d '[:space:]' <"${stamp_file}")"
    if [[ "${built}" == "${head}" ]]; then
      return 0
    fi
    {
      if [[ "${built}" == "${head}-dirty" ]]; then
        printf '%s Refusing to publish: %s was built from this commit with uncommitted changes (%s).
' "${label}" "${upload}" "${built:0:7}-dirty"
      else
        printf '%s Refusing to publish: %s was built from %s, and HEAD is %s.
' "${label}" "${upload}" "${built:0:12}" "${head:0:7}"
      fi
      printf '%s Rebuild, then deploy: run the site'"'"'s deploy target (make deploy or npm run deploy), which builds first. There is no override.
' "${label}"
    } >&2
    return 1
  fi
  # No stamp: allowed only for a site the registry does not mark as built.
  if [[ ! -f "${fleet}" ]]; then
    printf '%s Refusing to publish: %s has no .build-sha, and %s is missing, so nothing says whether %s is built.
' "${label}" "${upload}" "${fleet}" "${site}" >&2
    return 1
  fi
  if ! want="$(python3 - "${fleet}" "${site}" <<'PY'
import json, sys
fleet, site = sys.argv[1], sys.argv[2]
projects = json.load(open(fleet)).get("projects")
if not isinstance(projects, list):
    sys.exit(1)
match = [p for p in projects if isinstance(p, dict) and str(p.get("slug", "")).split("/")[-1] == site]
print("yes" if match and match[0].get("buildStamp") is True else "no")
PY
  )"; then
    printf '%s Refusing to publish: %s has no .build-sha, and %s could not be read, so nothing says whether %s is built.
' "${label}" "${upload}" "${fleet}" "${site}" >&2
    return 1
  fi
  if [[ "${want}" == "yes" ]]; then
    {
      printf '%s Refusing to publish: %s has no .build-sha, and fleet.json marks %s as built ("buildStamp": true).
' "${label}" "${upload}" "${site}"
      printf '%s Its build must write the stamp as its last step; run the site'"'"'s deploy target (make deploy or npm run deploy), which builds first. There is no override.
' "${label}"
    } >&2
    return 1
  fi
  return 0
}

load_config() {
  # The environment wins over .deploy-env, so `SITE_KEEP=3 site-deploy.sh ...`
  # works for one-off runs.
  if [[ -f ./.deploy-env ]]; then
    local key saved=()
    for key in SITE SITE_HOST SITE_ROOT SITE_KEEP SITE_LIVE_URL SITE_EXCLUDES SITE_NO_INDEX; do
      if [[ -n "${!key+x}" ]]; then saved+=("${key}=$(printf '%q' "${!key}")"); fi
    done
    set -a
    # shellcheck source=/dev/null
    source ./.deploy-env
    set +a
    if ((${#saved[@]})); then eval "${saved[*]}"; fi
  fi
  SITE="${SITE:-}"
  SITE_HOST="${SITE_HOST:-sitedeploy@dapyllil}"
  SITE_ROOT="${SITE_ROOT:-/srv/sites}"
  SITE_KEEP="${SITE_KEEP:-5}"
  SITE_LIVE_URL="${SITE_LIVE_URL:-}"
  SITE_EXCLUDES="${SITE_EXCLUDES:-}"
  SITE_NO_INDEX="${SITE_NO_INDEX:-0}"
  SITE_SSH="${SITE_SSH:-ssh}"
  SITE_CURL="${SITE_CURL:-curl}"
  SITE_LIVE_RETRIES="${SITE_LIVE_RETRIES:-3}"
  SITE_LIVE_DELAY="${SITE_LIVE_DELAY:-3}"

  [[ -n "${SITE}" ]] || die "SITE is required (set it in .deploy-env)"
  # One safe path segment: starts alphanumeric (so never `-`, `.` or `..`),
  # no slash, no `..` anywhere.
  [[ "${SITE}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ && "${SITE}" != *..* ]] ||
    die "SITE '${SITE}' is not a safe single path segment"
  [[ "${SITE_ROOT}" =~ ^/[A-Za-z0-9._/-]*$ && "${SITE_ROOT}" != *..* ]] ||
    die "SITE_ROOT '${SITE_ROOT}' must be an absolute path of letters, digits and ._/-"
  SITE_ROOT="${SITE_ROOT%/}"
  [[ "${SITE_KEEP}" =~ ^[0-9]+$ && "${SITE_KEEP}" -ge 2 ]] ||
    die "SITE_KEEP must be an integer of at least 2 (the new release and the one to roll back to)"
  [[ "${SITE_HOST}" =~ ^[A-Za-z0-9._@-]+$ && "${SITE_HOST}" != -* ]] ||
    die "SITE_HOST '${SITE_HOST}' is not a plain [user@]host"
  SITE_DIR="${SITE_ROOT}/${SITE}"
}

ssh_opts() {
  printf '%s\n' \
    -o ConnectTimeout=15 \
    -o ServerAliveInterval=30 \
    -o ServerAliveCountMax=3 \
    -o BatchMode=yes \
    -o StrictHostKeyChecking=accept-new
}

# Run a POSIX sh script on the host, read from stdin so no quoting is shared
# with a login shell. stdout is the script's stdout.
remote() {
  local script="$1"
  if [[ "${SITE_SSH}" == "local" ]]; then
    printf '%s\n' "${script}" | sh -s
  else
    local opts=()
    local opt
    while IFS= read -r opt; do opts+=("${opt}"); done < <(ssh_opts)
    printf '%s\n' "${script}" | ssh "${opts[@]}" "${SITE_HOST}" sh -s
  fi
}

# Tailscale SSH may stop a login for a browser approval; reuse the helper that
# shows the link and waits, so the upload does not hang silently.
approve_ssh() {
  [[ "${SITE_SSH}" == "local" ]] && return 0
  # shellcheck source=nas-ssh-deploy.sh
  source "${SCRIPT_DIR}/nas-ssh-deploy.sh"
  local opts=()
  local opt
  while IFS= read -r opt; do opts+=("${opt}"); done < <(ssh_opts)
  nas_ssh_approve "[site-deploy]" "${SITE_HOST}" "${opts[@]}"
}

rsync_target() {
  if [[ "${SITE_SSH}" == "local" ]]; then
    printf '%s' "$1"
  else
    printf '%s:%s' "${SITE_HOST}" "$1"
  fi
}

# ---- remote snippets -------------------------------------------------------

remote_preflight() {
  local create="$1"
  remote "set -eu
d='${SITE_DIR}'
if [ ! -d \"\$d/releases\" ]; then
  if [ '${create}' = 1 ]; then mkdir -p \"\$d/releases\"; else echo 'releases/ does not exist yet (dry run, not created)' >&2; fi
fi
if [ -e \"\$d/current\" ] || [ -L \"\$d/current\" ]; then
  if [ ! -L \"\$d/current\" ]; then echo \"\$d/current exists and is not a symlink; refusing\" >&2; exit 3; fi
fi
if [ -L \"\$d/current\" ]; then readlink \"\$d/current\"; fi"
}

remote_check_release() {
  local id="$1"
  remote "set -eu
p='${SITE_DIR}/releases/${id}.partial'
if [ -z \"\$(ls -A \"\$p\")\" ]; then echo 'release is empty; refusing to publish' >&2; exit 4; fi
if [ '${SITE_NO_INDEX}' != 1 ]; then
  if [ ! -f \"\$p/index.html\" ] || [ -L \"\$p/index.html\" ]; then echo 'release has no index.html at its root; refusing to publish (SITE_NO_INDEX=1 for a site without one)' >&2; exit 5; fi
fi"
}

remote_drop_partial() {
  remote "set -eu
rm -rf -- '${SITE_DIR}/releases/$1.partial'"
}

# World-readable, owner-writable: files 0644, directories 0755, set on the host so
# the result does not depend on the uploading rsync. Hard links shared with the
# live release get the same modes they already had.
remote_fix_modes() {
  local id="$1"
  remote "set -eu
p='${SITE_DIR}/releases/${id}.partial'
find \"\$p\" -type d -exec chmod 0755 {} +
find \"\$p\" -type f -exec chmod 0644 {} +"
}

remote_promote() {
  local id="$1"
  remote "set -eu
d='${SITE_DIR}'
if [ -e \"\$d/releases/${id}\" ]; then echo 'release ${id} already exists; refusing to overwrite an immutable release' >&2; exit 6; fi
mv \"\$d/releases/${id}.partial\" \"\$d/releases/${id}\""
}

remote_switch() {
  local id="$1"
  remote "set -eu
d='${SITE_DIR}'
t='releases/${id}'
if [ ! -d \"\$d/\$t\" ]; then echo \"no such release: ${id}\" >&2; exit 6; fi
rm -f \"\$d/current.new\"
ln -s \"\$t\" \"\$d/current.new\"
if mv --version 2>/dev/null | grep -q GNU; then
  mv -T \"\$d/current.new\" \"\$d/current\"
elif command -v python3 >/dev/null 2>&1; then
  python3 -c 'import os,sys; os.rename(sys.argv[1], sys.argv[2])' \"\$d/current.new\" \"\$d/current\"
else
  rm -f \"\$d/current.new\"
  echo 'neither GNU mv -T nor python3 is available; refusing a non-atomic switch' >&2
  exit 7
fi"
}

# remote_prune [<release-id>]: the optional id is kept whatever SITE_KEEP says. A
# deploy passes the release that was current before it, the one a failed verify step
# (the live check here, or the calling repository's own after this script exits)
# rolls back to. Failed deploys are kept for inspection and count toward SITE_KEEP,
# so after enough of them the previous good release would otherwise be pruned by the
# next deploy that passes its live check (row 1.174).
remote_prune() {
  local keep="${1:-}"
  remote "set -eu
cd '${SITE_DIR}/releases'
cur=''
if [ -L ../current ]; then cur=\$(readlink ../current); fi
cur=\${cur#releases/}
keep='${keep}'
n=0
for r in \$(ls -1 | sed '/\\.partial\$/d' | sort -r); do
  case \"\$r\" in
    [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z-*) ;;
    *) continue ;;
  esac
  [ -d \"\$r\" ] || continue
  n=\$((n + 1))
  if [ \"\$n\" -le '${SITE_KEEP}' ]; then continue; fi
  if [ \"\$r\" = \"\$cur\" ]; then continue; fi
  if [ -n \"\$keep\" ] && [ \"\$r\" = \"\$keep\" ]; then continue; fi
  echo \"pruned release \$r\"
  rm -rf -- \"\$r\" \"../verified/\$r\"
done
find . -maxdepth 1 -type d -name '*.partial' -mmin +60 -print -exec rm -rf {} +"
}

# remote_mark_ok <release-id>: record that this release finished a deploy whose live
# check passed (or that had none to run). The marker lives outside the release, in
# <site>/verified/<id>, because a release directory is served and immutable. A
# rollback with no id steps back only to a marked release (row 1.177): failed
# deploys are kept for inspection and sit between current and the last good one.
remote_mark_ok() {
  local id="$1"
  remote "set -eu
mkdir -p '${SITE_DIR}/verified'
: > '${SITE_DIR}/verified/${id}'"
}

# remote_backfill_marker <release-id>: a site deployed before markers existed has no
# verified/ directory. The release that is current when the first marking deploy runs
# was live and serving, so it is marked once, or a rollback with no id right after
# that deploy would find nothing to step back to. Never touches a site that already
# has markers.
remote_backfill_marker() {
  local id="$1"
  [[ -n "${id}" ]] || return 0
  remote "set -eu
d='${SITE_DIR}'
if [ ! -d \"\$d/verified\" ] && [ -d \"\$d/releases/${id}\" ]; then
  mkdir -p \"\$d/verified\"
  : > \"\$d/verified/${id}\"
fi"
}

# remote_land <release-id>: one ssh call that switches current to the release, marks
# it and unmarks every marked release newer than it (row 1.179). After any rollback to
# T the releases above T are ones the site has moved away from, so none may stay a
# target: a no-id rollback after a later deploy must land on what was live before that
# deploy, never on a newer marker left by a by-id step back. One script, so a dropped
# connection cannot leave current switched with the markers stale. The ids are compared
# in the C locale, the order the release ids sort in.
remote_land() {
  local id="$1"
  remote "set -eu
export LC_ALL=C
d='${SITE_DIR}'
t='releases/${id}'
if [ ! -d \"\$d/\$t\" ]; then echo \"no such release: ${id}\" >&2; exit 6; fi
rm -f \"\$d/current.new\"
ln -s \"\$t\" \"\$d/current.new\"
if mv --version 2>/dev/null | grep -q GNU; then
  mv -T \"\$d/current.new\" \"\$d/current\"
elif command -v python3 >/dev/null 2>&1; then
  python3 -c 'import os,sys; os.rename(sys.argv[1], sys.argv[2])' \"\$d/current.new\" \"\$d/current\"
else
  rm -f \"\$d/current.new\"
  echo 'neither GNU mv -T nor python3 is available; refusing a non-atomic switch' >&2
  exit 7
fi
mkdir -p \"\$d/verified\"
: > \"\$d/verified/${id}\"
for m in \$(ls -1 \"\$d/verified\"); do
  if [ \"\$m\" != '${id}' ] && [ \"\$(printf '%s\\n%s\\n' '${id}' \"\$m\" | sort | tail -n 1)\" = \"\$m\" ]; then
    rm -f \"\$d/verified/\$m\"
  fi
done"
}

# remote_mark_landed <release-id>: the marker half of remote_land, for a rollback of the
# Worker: mark the release and unmark every one newer than it, with no switch of current.
remote_mark_landed() {
  local id="$1"
  remote "set -eu
export LC_ALL=C
d='${SITE_DIR}'
mkdir -p \"\$d/verified\"
: > \"\$d/verified/${id}\"
for m in \$(ls -1 \"\$d/verified\"); do
  if [ \"\$m\" != '${id}' ] && [ \"\$(printf '%s\\n%s\\n' '${id}' \"\$m\" | sort | tail -n 1)\" = \"\$m\" ]; then
    rm -f \"\$d/verified/\$m\"
  fi
done"
}

# Names of marked releases, one per line.
remote_verified() {
  remote "set -eu
if [ -d '${SITE_DIR}/verified' ]; then ls -1 '${SITE_DIR}/verified'; fi"
}

# Names of releases, newest first, one per line (partials excluded).
remote_releases() {
  remote "set -eu
cd '${SITE_DIR}/releases'
ls -1 | sed '/\\.partial\$/d' | sort -r"
}

remote_current() {
  remote "set -eu
if [ -L '${SITE_DIR}/current' ]; then readlink '${SITE_DIR}/current'; fi"
}

# ---- live check ------------------------------------------------------------

live_url() {
  if [[ -n "${SITE_LIVE_URL}" ]]; then
    printf '%s' "${SITE_LIVE_URL}"
    return 0
  fi
  local fleet="${SITE_FLEET_FILE:-${SCRIPT_DIR}/../fleet.json}"
  [[ -f "${fleet}" ]] || return 0
  grep -q "\"slug\": \"[^\"/]*/${SITE}\"" "${fleet}" || return 0
  printf 'https://%s/' "${SITE}"
}

# Compare the served index.html with a local copy, byte for byte.
# Args: url, local file ("" when the site has no index to compare).
verify_live() {
  local url="$1" artefact="$2" attempt status body want got
  body="$(mktemp)"
  for ((attempt = 1; attempt <= SITE_LIVE_RETRIES; attempt++)); do
    status="$("${SITE_CURL}" -s -o "${body}" -w '%{http_code}' --max-time 20 "${url}" || echo 000)"
    if [[ "${status}" =~ ^(200|30[128])$ ]]; then
      if [[ -z "${artefact}" ]]; then
        rm -f "${body}"
        echo "Live check: ${url} is reachable (${status}). CONTENT NOT VERIFIED (no index.html to compare)."
        return 0
      fi
      want="$(shasum -a 256 <"${artefact}" | cut -d' ' -f1)"
      got="$(shasum -a 256 <"${body}" | cut -d' ' -f1)"
      if [[ "${want}" == "${got}" ]]; then
        echo "Live check ok: ${url} serves this release (${status}, $(wc -c <"${artefact}" | tr -d ' ') bytes, sha ${want:0:12})."
        rm -f "${body}"
        return 0
      fi
    fi
    if ((attempt < SITE_LIVE_RETRIES)); then sleep "${SITE_LIVE_DELAY}"; fi
  done
  {
    echo "Live check FAILED: ${url} is NOT serving this release (last status ${status})."
    if [[ -n "${artefact}" ]]; then
      echo "  expected  $(wc -c <"${artefact}" | tr -d ' ') bytes  sha $(shasum -a 256 <"${artefact}" | cut -c1-12)"
      echo "  served    $(wc -c <"${body}" | tr -d ' ') bytes  sha $(shasum -a 256 <"${body}" | cut -c1-12)"
    fi
  } >&2
  rm -f "${body}"
  return 1
}

# Live check of whatever `current` now points at, using the host's copy of its
# index.html. Skipped loudly when there is no URL.
check_current_live() {
  local url artefact=""
  url="$(live_url)"
  if [[ -z "${url}" ]]; then
    echo "Live check skipped: no SITE_LIVE_URL and ${SITE} is not a fleet.json slug."
    return 0
  fi
  if [[ "${SITE_NO_INDEX}" != 1 ]]; then
    artefact="$(mktemp)"
    remote "set -eu
cat '${SITE_DIR}/current/index.html'" >"${artefact}"
  fi
  local code=0
  verify_live "${url}" "${artefact}" || code=$?
  [[ -z "${artefact}" ]] || rm -f "${artefact}"
  return "${code}"
}

# ---- Cloudflare Worker backend ---------------------------------------------

# When this moves, compare scripts/pages/check-headers.mjs with its parseHeaders.ts again.
PAGES_WRANGLER_VERSION="4.156.1"
# Move the pin or this date only with a fresh run of scripts/pages/prove-routing.sh.
WORKER_COMPAT_DATE="2026-11-01"
# The only paths that run the script, and so the only requests that count against the
# account's daily limit. It must stay a list: with one, Cloudflare answers every other
# path from the files, 404 page included, whoever asks. Without one, a request for a
# missing file that no browser navigation made (a crawler's) runs the script.
WORKER_FIRST='["/js/pa-*", "/js/script.js", "/api/event", "/404", "/404/", "/404.html", "/500", "/500/", "/500.html"]'
PAGES_TMP=""
PAGES_WRANGLER=""
WORKER_NAME=""
WORKER_ALLOW=()
WORKER_EXCLUDE=()
WORKER_HIDDEN=""
WORKER_ACCOUNT=""
WORKER_ZONE=""
WORKER_ROUTE=""
WORKER_LIVE=""
WORKER_ADDRESS=""
WORKER_ACTIVE=""
WORKER_WHY=""
WORKER_HINT=""
RELEASE_ID=""
CF_STATUS=""

pages_cleanup() {
  [[ -z "${PAGES_TMP}" ]] || rm -rf "${PAGES_TMP}"
}

# SITE's "worker" key in fleet.json. Prints nothing when the row has none (or the
# registry file is absent, as for a site outside the fleet): dapyllil only, as before.
# Otherwise line 1 is the Worker's name, then "hidden" when the site is meant to stay out
# of search, then one "allow <glob>" or "exclude <path>" a line.
# A registry that cannot be parsed, or a malformed key, is a refusal, never a default.
# scripts/check-fleet.mjs holds a pull request to the same rules.
# Usage: worker_row <fleet-file> <site>
worker_row() {
  local fleet="$1" site="$2"
  [[ -f "${fleet}" ]] || return 0
  python3 - "${fleet}" "${site}" <<'PY'
import json, re, sys
fleet, site = sys.argv[1], sys.argv[2]
def bad(why):
    sys.stderr.write('[site-deploy] Refusing: the "worker" key of %s in fleet.json is malformed: %s.\n' % (site, why))
    sys.exit(1)
try:
    projects = json.load(open(fleet)).get("projects")
    if not isinstance(projects, list):
        raise ValueError("no projects list")
except Exception as err:
    sys.stderr.write("[site-deploy] Refusing: %s could not be read (%s), so nothing says where %s is published.\n" % (fleet, err, site))
    sys.exit(1)
match = [p for p in projects if isinstance(p, dict) and str(p.get("slug", "")).split("/")[-1] == site]
if not match or "worker" not in match[0]:
    sys.exit(0)
row = match[0]["worker"]
if not isinstance(row, dict):
    bad("it must be an object")
unknown = sorted(set(row) - {"allow", "exclude", "hidden"})
if unknown:
    bad("unknown key %s" % ", ".join(unknown))
# A workers.dev name is at most 63 characters, and the preview adds "-preview".
if not re.fullmatch(r"[a-z0-9-]+(\.[a-z0-9-]+)+", site) or len(site) > 55:
    bad("the site must be a lower-case host name of at most 55 characters")
allow, exclude = row.get("allow", []), row.get("exclude", [])
if not isinstance(allow, list):
    bad("allow must be a list of globs")
if not isinstance(exclude, list):
    bad("exclude must be a list of paths")
for glob in allow:
    if not isinstance(glob, str) or not re.fullmatch(r"(/[A-Za-z0-9._*-]+)+", glob) or ".." in glob.split("/"):
        bad("allow glob %s must be /segment/segment of letters, digits and ._-*" % json.dumps(glob))
    last = glob.rsplit("/", 1)[1]
    if "*" in last or last.startswith("."):
        bad("allow glob %s must end in a full file name: no * in it, and never a dotfile" % json.dumps(glob))
for path in exclude:
    if not isinstance(path, str) or not re.fullmatch(r"(/[A-Za-z0-9._-]+)+", path) or ".." in path.split("/"):
        bad("exclude path %s must be /segment/segment of letters, digits and ._-" % json.dumps(path))
if not isinstance(row.get("hidden", False), bool):
    bad("hidden must be true or false")
print(site.replace(".", "-"))
if row.get("hidden"):
    print("hidden")
for glob in allow:
    print("allow " + glob)
for path in exclude:
    print("exclude " + path)
PY
}

worker_load_row() {
  local out line
  WORKER_NAME=""
  WORKER_ALLOW=()
  WORKER_EXCLUDE=()
  WORKER_HIDDEN=""
  out="$(worker_row "${SITE_FLEET_FILE:-${SCRIPT_DIR}/../fleet.json}" "${SITE}")" || return 1
  [[ -n "${out}" ]] || return 0
  while IFS= read -r line; do
    case "${line}" in
      "allow "*) WORKER_ALLOW+=("${line#allow }") ;;
      hidden) WORKER_HIDDEN=hidden ;;
      "exclude "*) WORKER_EXCLUDE+=("${line#exclude }") ;;
      *) WORKER_NAME="${line}" ;;
    esac
  done <<<"${out}"
}

worker_need_row() {
  worker_load_row || exit 1
  [[ -n "${WORKER_NAME}" ]] || die "${SITE} has no \"worker\" key in fleet.json, so it has no Worker"
}

# One value from the non-secret Cloudflare config. The environment wins over the file,
# as in load_config. The file is parsed, never sourced. Always called in a command
# substitution, with tracing off: reading any one key walks past the origin's line.
pages_config() {
  { set +x; } 2>/dev/null
  local key="$1" file="${SITE_PAGES_ENV_FILE:-${HOME}/.ship-bot/cloudflare-pages.env}" line value=""
  if [[ -n "${!key:-}" ]]; then
    printf '%s' "${!key}"
    return 0
  fi
  [[ -f "${file}" ]] || return 0
  while IFS= read -r line || [[ -n "${line}" ]]; do
    line="${line%$'\r'}"
    line="${line#export }"
    [[ "${line}" == "${key}="* ]] || continue
    value="${line#*=}"
  done <"${file}"
  if ((${#value} >= 2)) && [[ "${value}" == \"*\" || "${value}" == \'*\' ]]; then value="${value:1:${#value}-2}"; fi
  printf '%s' "${value}"
}

pages_token_file() {
  printf '%s' "${SITE_PAGES_TOKEN_FILE:-${HOME}/.ship-bot/cloudflare-pages.token}"
}

# The token file must be a plain file of mode 600 that holds something. Its content
# is never read into this shell: see pages_run_wrangler.
pages_check_token() {
  local file mode
  file="$(pages_token_file)"
  [[ ! -L "${file}" ]] || die "the Cloudflare token file ${file} is a symlink; refusing"
  [[ -e "${file}" ]] || die "the Cloudflare token file ${file} is missing; a Worker deploy needs it (mode 600, the API token alone)"
  [[ -f "${file}" ]] || die "the Cloudflare token file ${file} is not a regular file; refusing"
  mode="$(stat -c '%a' "${file}" 2>/dev/null)" || mode="$(stat -f '%Lp' "${file}" 2>/dev/null)" ||
    die "cannot read the mode of the Cloudflare token file ${file}; refusing"
  [[ "${mode}" == 600 ]] || die "the Cloudflare token file ${file} has mode ${mode}; it must be 600 (chmod 600 it)"
  [[ "$(tr -d '[:space:]' <"${file}" | wc -c | tr -d ' ')" -gt 0 ]] || die "the Cloudflare token file ${file} is empty; refusing"
}

# The analytics origin the staged script proxies to. Required for an upload,
# and never printed: this repository is public and the host is not. Runs in a
# command substitution, with tracing off so `bash -x` does not print it either.
pages_origin() {
  { set +x; } 2>/dev/null
  local origin
  origin="$(pages_config PLAUSIBLE_ORIGIN)"
  [[ -n "${origin}" ]] || die "PLAUSIBLE_ORIGIN is not set (in ${SITE_PAGES_ENV_FILE:-~/.ship-bot/cloudflare-pages.env} or the environment); a Worker deploy needs it for the analytics proxy"
  [[ "${origin}" =~ ^https://[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]] ||
    die "PLAUSIBLE_ORIGIN must be a bare https origin (https://host, with no port, path or query); refusing"
  printf '%s' "${origin}"
}

pages_wrangler_is_pinned() {
  local version
  version="$(WRANGLER_SEND_METRICS=false "$1" --version 2>/dev/null)" || return 1
  grep -Fxq "${PAGES_WRANGLER_VERSION}" <<<"${version}"
}

# The pinned wrangler, installed from scripts/pages (package.json and its lockfile)
# with `npm ci --ignore-scripts`. Never npx. It lives in the user's cache directory,
# outside every clone: ship-bot syncs this repository with `git clean -ffdx`, which
# would remove a node_modules here on every pass. Reinstalled when the binary is
# missing, is another version, or the lockfile it was installed from has changed.
pages_wrangler() {
  if [[ -n "${SITE_WRANGLER:-}" ]]; then
    PAGES_WRANGLER="${SITE_WRANGLER}"
    return 0
  fi
  local src="${SCRIPT_DIR}/pages"
  local cache="${XDG_CACHE_HOME:-${HOME}/.cache}/gorfednet-site-deploy/wrangler-${PAGES_WRANGLER_VERSION}"
  local bin="${cache}/node_modules/.bin/wrangler"
  # A rollback takes any version an earlier deploy left, and installs only when there is none.
  if [[ "${1:-}" == recovery ]]; then
    local old
    for old in "${cache%/*}"/wrangler-*/node_modules/.bin/wrangler "${bin}"; do
      if [[ -x "${old}" ]] && WRANGLER_SEND_METRICS=false "${old}" --version >/dev/null 2>&1; then PAGES_WRANGLER="${old}"; fi
    done
    [[ -z "${PAGES_WRANGLER}" ]] || return 0
  fi
  if [[ ! -x "${bin}" ]] || ! cmp -s "${src}/package-lock.json" "${cache}/package-lock.json" ||
    ! cmp -s "${src}/package.json" "${cache}/package.json" || ! pages_wrangler_is_pinned "${bin}"; then
    command -v npm >/dev/null 2>&1 ||
      die "npm is not on PATH. It is needed once, to install the pinned wrangler ${PAGES_WRANGLER_VERSION} into ${cache}. Nothing was uploaded."
    mkdir -p "${cache}" || die "could not create ${cache}; nothing was uploaded"
    cp "${src}/package.json" "${src}/package-lock.json" "${cache}/" || die "could not copy the wrangler lockfile into ${cache}; nothing was uploaded"
    echo "Installing wrangler ${PAGES_WRANGLER_VERSION} from its lockfile into ${cache} (npm ci --ignore-scripts)."
    npm ci --prefix "${cache}" --ignore-scripts >&2 || die "npm ci failed in ${cache}; nothing was uploaded"
    pages_wrangler_is_pinned "${bin}" || die "${bin} is not wrangler ${PAGES_WRANGLER_VERSION} after npm ci; refusing"
  fi
  PAGES_WRANGLER="${bin}"
}

# A temp directory holding the stage and the work directory wrangler runs in, with a copy
# of the Worker's script. Its own package.json keeps wrangler's .wrangler cache inside the
# temp directory.
pages_workdir() {
  [[ -z "${PAGES_TMP}" ]] || return 0
  local base="${TMPDIR:-/tmp}"
  PAGES_TMP="$(mktemp -d "${base%/}/site-deploy-worker.XXXXXX")"
  trap pages_cleanup EXIT
  mkdir -p "${PAGES_TMP}/work" "${PAGES_TMP}/stage"
  cp -R "${SCRIPT_DIR}/pages/worker.js" "${SCRIPT_DIR}/pages/shared" "${PAGES_TMP}/work/" ||
    die "could not copy the Worker's script from ${SCRIPT_DIR}/pages"
  printf '{ "private": true, "type": "module" }\n' >"${PAGES_TMP}/work/package.json"
}

# Refuse a stage a Worker must not serve. nginx denies these on dapyllil and a Worker
# cannot, so they must never be uploaded:
#   - any path segment starting with a dot;
#   - the extensions env log sql md json lock key pem config ini bak backup old tmp;
# unless the path matches one of the row's "allow" globs. There * is one path
# segment and never matches a leading dot, and a glob ends in a full file name, so
# no entry can lift a dotfile or a whole directory: a dot directory is reached only
# by naming it (/.well-known/security.txt).
# Also refused: a symlink (its target would be uploaded), a name holding a control
# character (a trailing newline would hide an extension), any node_modules segment, a
# _worker.js, anything at /work, a file at a path the analytics proxy owns, a missing
# index.html or 404.html (unless SITE_NO_INDEX=1), and anything over the free plan's
# limits: 20,000 files, 25 MiB a file, 100 _headers rules of which the engine adds two
# (counted as its unindented lines) and 2,000 characters a line there, 2,000 static and
# 100 dynamic _redirects (counted as its lines; dynamic when the source holds * or a
# :placeholder). Fails closed when the scan errors. No override.
# Usage: pages_guard <stage-dir> [allow-glob...]
pages_guard() {
  local stage="$1" code=0
  shift
  python3 - "${stage}" "${SITE_NO_INDEX:-0}" "$@" <<'PY' || code=$?
import os, re, sys
stage, no_index, allow = sys.argv[1], sys.argv[2] == "1", sys.argv[3:]
DENIED = set("env log sql md json lock key pem config ini bak backup old tmp".split())
MAX_FILES, MAX_BYTES = 20000, 25 * 1024 * 1024
OWNED = re.compile(r"^(js/(pa-.*|script\.js)|api/event(\.html|/.*)?)$")
# * is one segment and never a leading dot; \Z, because $ also matches before a final newline.
def segment(s):
    return ("(?![.])" if s.startswith("*") else "") + re.escape(s).replace("\\*", "[^/]*")
allowed = [re.compile("^" + "/".join(segment(s) for s in g.split("/")) + r"\Z") for g in allow]
problems, files = [], []

def lines_of(name):
    path = os.path.join(stage, name)
    if not os.path.isfile(path):
        return []
    with open(path, encoding="utf-8", errors="replace") as handle:
        return [l.rstrip("\n") for l in handle if l.strip() and not l.lstrip().startswith("#")]

def scan_error(err):
    raise err

try:
    if os.path.lexists(os.path.join(stage, "_worker.js")):
        problems.append(("the engine brings the Worker's script; the site must not ship its own", "_worker.js"))
    if os.path.lexists(os.path.join(stage, "work")):
        problems.append(("/work is never published from here", "work"))
    for root, dirs, names in os.walk(stage, onerror=scan_error):
        for name in sorted(dirs) + sorted(names):
            full = os.path.join(root, name)
            rel = os.path.relpath(full, stage).replace(os.sep, "/")
            if os.path.islink(full):
                problems.append(("symlink", rel))
            elif name in dirs:
                continue
            elif not os.path.isfile(full):
                problems.append(("not a regular file", rel))
            else:
                files.append(rel)
    for rel in files:
        ok = any(a.match("/" + rel) for a in allowed)
        base = rel.rsplit("/", 1)[-1]
        if any(ord(c) < 32 or ord(c) == 127 for c in rel):
            problems.append(("control character in the name", repr(rel)))
        elif OWNED.match(rel):
            problems.append(("the analytics proxy owns this path", rel))
        elif "node_modules" in rel.split("/"):
            problems.append(("node_modules is never part of a site", rel))
        elif base.startswith(".") or (any(seg.startswith(".") for seg in rel.split("/")) and not ok):
            problems.append(("dotfile", rel))
        elif "." in base and base.rsplit(".", 1)[1].lower() in DENIED and not ok:
            problems.append(("denied extension", rel))
        if os.path.getsize(os.path.join(stage, rel)) > MAX_BYTES:
            problems.append(("over 25 MiB", rel))
    if not files:
        problems.append(("the upload is empty", "."))
    elif not no_index and "index.html" not in files:
        problems.append(("no index.html at the root (SITE_NO_INDEX=1 for a site without one)", "."))
    elif not no_index and "404.html" not in files:
        problems.append(("no 404.html at the root: without one every unknown URL gets an empty page (SITE_NO_INDEX=1 for a site that means that)", "."))
    if len(files) > MAX_FILES:
        problems.append(("%d files; a Worker holds %d" % (len(files), MAX_FILES), "."))
    header_rules = [l for l in lines_of("_headers") if not l[0].isspace()]
    if len(header_rules) > 98:
        problems.append(("%d rules; Cloudflare allows 100 and the engine adds two" % len(header_rules), "_headers"))
    if any(len(l) > 2000 for l in lines_of("_headers")):
        problems.append(("a line over 2,000 characters", "_headers"))
    redirects = [l.split()[0] for l in lines_of("_redirects")]
    dynamic = [s for s in redirects if "*" in s or "/:" in s]
    if len(dynamic) > 100 or len(redirects) - len(dynamic) > 2000:
        problems.append(("%d static and %d dynamic redirects; Cloudflare allows 2,000 and 100" % (len(redirects) - len(dynamic), len(dynamic)), "_redirects"))
except Exception as err:
    sys.stderr.write("[site-deploy] Refusing to upload to the Worker: could not scan all of %s: %s\n" % (stage, err))
    sys.exit(2)
if problems:
    sys.stderr.write("[site-deploy] Refusing to upload to the Worker: %d path(s) it must not serve or cannot take:\n" % len(problems))
    for why, rel in sorted(problems, key=lambda p: p[1])[:20]:
        sys.stderr.write("    %s  (%s)\n" % (rel, why))
    if len(problems) > 20:
        sys.stderr.write("    ... and %d more\n" % (len(problems) - 20))
    sys.exit(1)
PY
  if ((code != 0)); then
    echo "[site-deploy] nginx denies dotfiles and these extensions on dapyllil; a Worker serves whatever is uploaded. Keep them out of the build, or list a path under \"worker\".\"allow\" in the site's fleet.json row. There is no override." >&2
    return 1
  fi
}

# Copy the upload into the stage, without the engine's own files (.deploy-env,
# .build-sha), the .DS_Store files Finder leaves, /work, the row's "exclude" paths and SITE_EXCLUDES, and run the guard on
# it. Nothing is uploaded here.
# /work is left out for every site: nginx never serves it from this tree, and a Worker
# would publish it.
worker_stage() {
  local src="$1" ex
  command -v rsync >/dev/null 2>&1 || die "rsync is required"
  pages_workdir
  local args=(-rl --exclude=/work --exclude=.deploy-env --exclude=.build-sha --exclude=.DS_Store)
  for ex in ${WORKER_EXCLUDE[@]+"${WORKER_EXCLUDE[@]}"}; do args+=("--exclude=${ex}"); done
  set -f
  # shellcheck disable=SC2086
  for ex in ${SITE_EXCLUDES}; do args+=("--exclude=${ex}"); done
  set +f
  rsync "${args[@]}" "${src%/}/" "${PAGES_TMP}/stage/" || die "could not stage ${src} for the Worker; nothing was uploaded"
  pages_guard "${PAGES_TMP}/stage" ${WORKER_ALLOW[@]+"${WORKER_ALLOW[@]}"} || exit 1
  # The stage is final, its _headers is still the site's own, and nothing has been
  # uploaded anywhere.
  worker_header_guard
  worker_headers
}

# nginx adds the security headers itself; a Worker sends only what _headers says. So
# refuse a stage whose "/*" rule lacks one of the six, or where another rule takes one
# away, and a noindex on the live domain unless the row says "hidden": true. The rules are
# in scripts/pages/check-headers.mjs. Fails closed, a missing node included. No override.
worker_header_guard() {
  command -v node >/dev/null 2>&1 || die "node is not on PATH. It checks the site's _headers; nothing was uploaded."
  node "${SCRIPT_DIR}/pages/check-headers.mjs" "${PAGES_TMP}/stage/_headers" "${SITE}" "${WORKER_HIDDEN}" && return 0
  echo "[site-deploy] The \"/*\" rule in _headers must send X-Content-Type-Options: nosniff, Referrer-Policy, X-Frame-Options (or a CSP frame-ancestors), Strict-Transport-Security, Content-Security-Policy and Permissions-Policy. docs/site-deploy.md has a complete one. A site meant to stay out of search says \"hidden\": true under \"worker\" in its fleet.json row. There is no override. Nothing was uploaded." >&2
  exit 1
}

# Bake the site's "/*" headers into the staged script, which Cloudflare's _headers never
# reaches, then add the engine's two rules to the staged _headers: noindex on workers.dev,
# and the mark worker_verify reads on the domain. Cache-Control stays out
# of the script: the analytics answers set their own.
worker_headers() {
  python3 - "${PAGES_TMP}/stage/_headers" "${PAGES_TMP}/work/shared/site.js" "${SITE}" <<'PY' || die "the site's _headers can't be used; nothing was uploaded"
import json, os, re, sys
path, module, site = sys.argv[1:]
# newline="": line ends are kept as they are, so what was checked is what is sent.
text = open(path, encoding="utf-8", newline="").read()
rule, seen, headers = None, 0, {}
ours = {"https://:worker.:account.workers.dev/*": "X-Robots-Tag: noindex", "https://%s/*" % site: "X-Site-Copy: worker"}
def bad(why):
    sys.stderr.write("[site-deploy] Refusing the site's _headers: %s.\n" % why)
    sys.exit(1)
for line in map(str.strip, text.split("\n")):
    if line.startswith(("/", "https://")):
        rule = line
        # Cloudflare keeps one rule for a path, the last: the engine's would replace the site's.
        if rule in ours:
            bad("the rule %s is the engine's own; put the site's headers under /*" % rule)
        seen += rule == "/*"
        if seen > 1:
            bad('it has two "/*" rules; keep one, so the script and the files send the same headers')
    elif rule == "/*" and ":" in line and not line.startswith(("#", "!")):
        name, value = (part.strip() for part in line.split(":", 1))
        # Cloudflare skips such a line; the script would fail on it.
        if not re.fullmatch(r"[A-Za-z0-9!#$%&'*+.^_`|~-]+", name) or not re.fullmatch(r"[\t\x20-\x7e]+", value):
            bad("%r is not a header" % line[:80])
        # A name given twice in a rule is sent joined, as Cloudflare does.
        name = name.lower()
        if name != "cache-control":
            headers[name] = headers[name] + ", " + value if name in headers else value
with open(module, "w") as out:
    out.write("export const SITE_HEADERS = %s\n" % json.dumps(headers))
with open(path, "w", encoding="utf-8", newline="") as out:
    out.write(text + ("\n" if text and not text.endswith("\n") else ""))
    for path, header in ours.items():
        out.write("%s\n  %s\n" % (path, header))
PY
}

# What an upload needs besides the stage: the origin, baked into the staged copy of the
# script and never the repository's, and wrangler. It runs before anything is uploaded
# anywhere.
worker_prepare() {
  local origin traced=0
  # The origin is never printed, not even by `bash -x`: tracing is off while it is in hand.
  [[ $- != *x* ]] || traced=1
  { set +x; } 2>/dev/null
  origin="$(pages_origin)" || exit 1
  printf 'export const ORIGIN = "%s"\n' "${origin}" >"${PAGES_TMP}/work/shared/origin.js"
  origin=""
  ((traced == 0)) || set -x
  pages_wrangler
}

# stdin to stdout with what must not reach a log replaced: the token, should anything
# ever echo it, and two things wrangler prints, an email address (the author of a
# deployment) and the account's workers.dev name.
pages_mask() {
  python3 -c '
import re, sys
token = "".join(open(sys.argv[1]).read().split())
for line in sys.stdin:
    line = line.replace(token, "[REDACTED]") if token else line
    line = re.sub(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}", "[REDACTED]", line)
    line = re.sub(r"(?<![0-9a-fA-F])[0-9a-fA-F]{32}(?![0-9a-fA-F])", "[REDACTED]", line)
    sys.stdout.write(re.sub(r"[a-z0-9-]+\.workers\.dev", "[ACCOUNT].workers.dev", line))
    sys.stdout.flush()
' "$(pages_token_file)"
}

# Run wrangler in the work directory. Only this function and cf_api touch the token: it is
# read inside a subshell with tracing off, straight into the environment of the
# wrangler process. Never an argument, never a shell variable of the engine, never
# printed; the mask covers wrangler itself echoing it. wrangler's logs, config and
# metrics stay in the temp directory.
pages_run_wrangler() {
  local token_file
  token_file="$(pages_token_file)"
  (
    { set +x; } 2>/dev/null
    cd "${PAGES_TMP}/work" || exit 1
    export WRANGLER_SEND_METRICS=false CI=true
    export WRANGLER_LOG_PATH="${PAGES_TMP}/logs" XDG_CONFIG_HOME="${PAGES_TMP}/xdg"
    export CLOUDFLARE_ACCOUNT_ID="${WORKER_ACCOUNT}"
    CLOUDFLARE_API_TOKEN="$(tr -d '[:space:]' <"${token_file}")" exec "${PAGES_WRANGLER}" "$@"
  ) 2>&1 | pages_mask | tee "${PAGES_TMP}/wrangler.out"
}

# After a failed wrangler run: the end of what it printed and of the log files it
# wrote, through the mask, before the temp directory that holds them is removed.
pages_wrangler_failed() {
  local log
  {
    echo "[site-deploy] wrangler's last output:"
    tail -n 40 "${PAGES_TMP}/wrangler.out" 2>/dev/null | sed 's/^/    /' || true
    while IFS= read -r log; do
      echo "[site-deploy] the end of wrangler's log ${log##*/}:"
      tail -n 40 "${log}" 2>/dev/null | pages_mask | pages_mask_ids | sed 's/^/    /' || true
    done < <(find "${PAGES_TMP}/logs" -type f 2>/dev/null | sort)
  } >&2
}

# wrangler's debug logs and Cloudflare's errors can carry the account id. Cloudflare account and zone ids are 32
# hex characters, so mask every such run in a failure dump.
pages_mask_ids() {
  sed -E 's/[0-9a-fA-F]{32}/[REDACTED]/g'
}

# The account that holds SITE's zone and its Worker, from the config file. Runs in a
# command substitution.
worker_account() {
  local key account
  key="CLOUDFLARE_ACCOUNT_ID_$(printf '%s' "${SITE}" | tr '[:lower:]' '[:upper:]' | tr -c 'A-Z0-9' '_')"
  account="$(pages_config "${key}")"
  [[ -n "${account}" ]] || die "${key} is not set (in ${SITE_PAGES_ENV_FILE:-~/.ship-bot/cloudflare-pages.env} or the environment); nothing says which Cloudflare account holds ${SITE}"
  [[ "${account}" =~ ^[a-f0-9]{32}$ ]] || die "${key} is not a 32-character account id; refusing"
  printf '%s' "${account}"
}

# One Cloudflare API call: cf_api <method> <path> [json-body]. The answer is left in
# api.json in the temp directory and its HTTP status in CF_STATUS. Succeeds only on a 2xx
# that says "success": true. The token goes to curl on standard input, read with tracing
# off: never an argument, never a variable of the engine. Only a read is retried.
cf_api() {
  local method="$1" path="$2" body="${3:-}" token_file args
  token_file="$(pages_token_file)"
  args=(-sS -K - -X "${method}" --max-time 30 -o "${PAGES_TMP}/api.json" -w '%{http_code}')
  [[ "${method}" != GET ]] || args+=(--retry 2)
  [[ -z "${body}" ]] || args+=(-H 'Content-Type: application/json' --data "${body}")
  : >"${PAGES_TMP}/api.json"
  CF_STATUS="$(
    { set +x; } 2>/dev/null
    printf 'header = "Authorization: Bearer %s"\n' "$(tr -d '[:space:]' <"${token_file}")" |
      "${SITE_CURL}" "${args[@]}" "https://api.cloudflare.com/client/v4${path}" 2>"${PAGES_TMP}/api.err"
  )" || CF_STATUS=000
  [[ "${CF_STATUS}" == 2?? ]] && cf_read 'sys.exit(0 if doc.get("success") is True else 1)' 2>/dev/null
}

# Run a line or more of Python over the last answer: `doc` is the parsed body.
cf_read() {
  local code="$1"
  shift
  python3 -c "import json, re, sys
doc = json.load(open(sys.argv[1]))
${code}" "${PAGES_TMP}/api.json" "$@"
}

# Why the last call failed, in Cloudflare's words, without the token or an account id.
cf_why() {
  local said
  said="$(cf_read 'print("; ".join("%s %s" % (e.get("code"), e.get("message")) for e in doc.get("errors") or []))' 2>/dev/null)" || said=""
  [[ -n "${said}" ]] || said="$(head -c 300 "${PAGES_TMP}/api.err" 2>/dev/null | tr '\n' ' ')"
  printf 'HTTP %s%s' "${CF_STATUS}" "${said:+: ${said}}" | pages_mask | pages_mask_ids
}

worker_unknown() {
  die "cannot tell which copy serves ${SITE}: $1. Nothing was published, switched or rolled back."
}

# Read which copy serves SITE's domain, from the routes of its zone: sets WORKER_LIVE to
# nginx or worker, and WORKER_ROUTE to the route's id. Exactly two things are an answer:
# no route that matches the home page (nginx), or one, <site>/*, naming this site's
# Worker. Everything else returns 1 with the reason in WORKER_WHY. A route on a deeper path
# (an API left on nginx) doesn't decide who serves the site and is ignored.
worker_try_live() {
  local host="${SITE}" found
  WORKER_ZONE="" WORKER_ROUTE="" WORKER_LIVE=""
  while [[ "${host}" == *.* ]]; do
    cf_api GET "/zones?name=${host}&per_page=50" || { WORKER_WHY="the zone lookup failed ($(cf_why))"; return 1; }
    found="$(cf_read '
rows = [z for z in doc["result"] if z["name"] == sys.argv[2]]
ours = [z["id"] for z in rows if z["account"]["id"] == sys.argv[3] and z["status"] == "active"]
print("none" if not rows else ours[0] if len(ours) == 1 and re.fullmatch("[0-9a-f]{32}", ours[0]) else "other")' "${host}" "${WORKER_ACCOUNT}" 2>/dev/null)" || { WORKER_WHY="the zone lookup gave an answer that could not be read"; return 1; }
    [[ "${found}" != other ]] || { WORKER_WHY="the zone ${host} is not active in the account the config file names for this site"; return 1; }
    if [[ "${found}" != none ]]; then
      WORKER_ZONE="${found}"
      break
    fi
    host="${host#*.}"
  done
  [[ -n "${WORKER_ZONE}" ]] || { WORKER_WHY="the token sees no zone for it"; return 1; }
  : >"${PAGES_TMP}/routes.json"
  cf_api GET "/zones/${WORKER_ZONE}/workers/routes" || { WORKER_WHY="its Worker routes could not be read ($(cf_why))"; return 1; }
  found="$(cf_read '
host, name = sys.argv[2], sys.argv[3]
if ((doc.get("result_info") or {}).get("total_pages") or 1) > 1:
    raise ValueError("more than one page")
hits = []
for route in doc["result"]:
    pattern = re.sub("^https?://", "", route["pattern"].lower())
    if "/" not in pattern:
        pattern += "/"
    if re.fullmatch(".*".join(map(re.escape, pattern.split("*"))), host + "/"):
        hits.append(route)
if not hits:
    print("nginx")
elif len(hits) == 1 and hits[0]["pattern"] == host + "/*" and hits[0].get("script") == name and re.fullmatch("[0-9a-f]{32}", hits[0]["id"]):
    print("worker " + hits[0]["id"])
else:
    print("other " + ", ".join("%s (%s)" % (r["pattern"], "no Worker" if not r.get("script") else "this site\x27s Worker" if r["script"] == name else "another Worker") for r in hits))' "${SITE}" "${WORKER_NAME}" 2>/dev/null)" || { WORKER_WHY="its Worker routes could not be read (an answer in another shape)"; return 1; }
  cp "${PAGES_TMP}/api.json" "${PAGES_TMP}/routes.json"
  case "${found}" in
    nginx) WORKER_LIVE=nginx ;;
    "worker "*) WORKER_LIVE=worker WORKER_ROUTE="${found#worker }" ;;
    *) WORKER_WHY="the routes on its home page are not this engine's: ${found#other }"; return 1 ;;
  esac
}

# The first read of a command, before it has changed anything: no answer stops it.
worker_read_live() {
  worker_try_live || worker_unknown "${WORKER_WHY}"
}

# After a change to the route: is <worker|nginx> what Cloudflare now reports? Three tries.
worker_confirm_live() {
  local n
  for n in 1 2 3; do
    if worker_try_live && [[ "${WORKER_LIVE}" == "$1" ]]; then return 0; fi
    if ((n < 3)); then sleep "${SITE_WORKER_LIVE_DELAY:-6}"; fi
  done
  return 1
}

# What every command that talks to Cloudflare needs: the token, the account, and for all
# but a preview the answer to "which copy is live".
worker_open() {
  pages_check_token
  pages_workdir
  WORKER_ACCOUNT="$(worker_account)" || exit 1
  [[ "${1:-}" == preview ]] || worker_read_live
}

# The Worker's versions, newest first, one "<version> <release|-> <index hash|->" a line in
# the file `versions`, and the version serving in WORKER_ACTIVE. Both are empty when the
# Worker does not exist yet. Returns 1, with the reason in WORKER_WHY, when they can't be
# read or no single version is serving.
worker_try_versions() {
  local base="/accounts/${WORKER_ACCOUNT}/workers/scripts/${WORKER_NAME}"
  WORKER_ACTIVE=""
  : >"${PAGES_TMP}/versions"
  if ! cf_api GET "${base}/deployments?per_page=100"; then
    if [[ "${CF_STATUS}" == 404 ]] && cf_read 'sys.exit(0 if {10007, 10090} & {e["code"] for e in doc["errors"]} else 1)' 2>/dev/null; then return 0; fi
    WORKER_WHY="the deployments of the Worker ${WORKER_NAME} could not be read ($(cf_why))"
    return 1
  fi
  WORKER_ACTIVE="$(cf_read '
latest = max(doc["result"]["deployments"], key=lambda d: d["created_on"])
print([v["version_id"] for v in latest["versions"] if v["percentage"] == 100][0])' 2>/dev/null)" ||
    { WORKER_WHY="the Worker ${WORKER_NAME} has no single version serving (split between two versions?)"; return 1; }
  cf_api GET "${base}/versions?per_page=100" || { WORKER_WHY="the versions of the Worker ${WORKER_NAME} could not be read ($(cf_why))"; return 1; }
  cf_read '
for v in sorted(doc["result"]["items"], key=lambda v: v["metadata"]["created_on"], reverse=True):
    note = re.fullmatch("site-deploy ([A-Za-z0-9._-]+) index=([0-9a-f]{32}|none)", (v.get("annotations") or {}).get("workers/message") or "")
    print(v["id"], *(note.groups() if note else "--"))' >"${PAGES_TMP}/versions" 2>/dev/null ||
    { WORKER_WHY="the versions of the Worker ${WORKER_NAME} could not be read (an answer in another shape)"; return 1; }
}

worker_read_versions() {
  worker_try_versions || die "${WORKER_WHY}. Nothing was published, switched or rolled back."
}

# The release the serving version holds, or "-" when this engine didn't upload it.
worker_release() {
  awk -v active="${WORKER_ACTIVE}" '$1 == active { print $2; found = 1; exit } END { if (!found) print "-" }' "${PAGES_TMP}/versions"
}

# The workers.dev address of a Worker. Never printed by a deploy: the account's part of
# the name can be the owner's login.
worker_address() {
  local sub
  cf_api GET "/accounts/${WORKER_ACCOUNT}/workers/subdomain" || die "the account's workers.dev name could not be read ($(cf_why))"
  sub="$(cf_read 'print(doc["result"]["subdomain"])' 2>/dev/null)" || sub=""
  [[ "${sub}" =~ ^[a-z0-9-]+$ ]] || die "the account has no workers.dev name, so a Worker has no address of its own to check"
  printf 'https://%s.%s.workers.dev/' "$1" "${sub}"
}

# The first half of the hash of an index.html, or "none" for a site without one.
index_hash() {
  if [[ "${SITE_NO_INDEX}" == 1 ]]; then printf none; else shasum -a 256 <"$1" | cut -c1-32; fi
}

# Does <url> serve the index.html whose hash starts with <want>? "none" asks only whether
# it answers. With a fourth argument, worker or nginx, that copy must also be the one that
# answered: both can hold the same release, so the page alone can't tell. The engine's
# _headers rule marks what the Worker serves on the domain (x-site-copy), and nginx
# never sends it.
# Usage: worker_verify <what to call it> <url> <want> [worker|nginx]
worker_verify() {
  local what="$1" url="$2" want="$3" copy="${4:-}" tries="${SITE_WORKER_LIVE_RETRIES:-10}" n status="" got="" who=""
  for ((n = 1; n <= tries; n++)); do
    status="$("${SITE_CURL}" -s -D "${PAGES_TMP}/head" -o "${PAGES_TMP}/served" -w '%{http_code}' --max-time 20 "${url}")" || status=000
    got="$(shasum -a 256 <"${PAGES_TMP}/served" 2>/dev/null | cut -c1-32)" || got=""
    who=nginx
    [[ "${status}" != 000 ]] || who="nothing"
    if grep -qi '^x-site-copy: worker' "${PAGES_TMP}/head" 2>/dev/null; then who=worker; fi
    if [[ -n "${copy}" && "${who}" != "${copy}" ]]; then
      :
    elif [[ "${want}" == none && "${status}" =~ ^(200|30[128])$ ]]; then
      echo "Live check: ${what} is reachable${copy:+ and answered by ${copy}} (${status}). CONTENT NOT VERIFIED (no index.html to compare)."
      return 0
    elif [[ "${status}" == 200 && "${got}" == "${want}" ]]; then
      echo "Live check ok: ${what} serves this release${copy:+ from ${copy}} (sha ${want:0:12})."
      return 0
    fi
    if ((n < tries)); then sleep "${SITE_WORKER_LIVE_DELAY:-6}"; fi
  done
  echo "Live check FAILED: ${what} is NOT serving this release${copy:+ from ${copy}} (last status ${status}, answered by ${who}, sha ${got:0:12}, expected ${want:0:12})." >&2
  return 1
}

# The wrangler config for one upload. No route in it, ever: a deploy must not be able to
# put back a route that route-off removed.
# Usage: worker_config <worker-name> <workers.dev on: true|false>
worker_config() {
  printf '{ "name": "%s", "main": "worker.js", "compatibility_date": "%s", "workers_dev": %s, "preview_urls": false,\n  "assets": { "directory": "../stage", "binding": "ASSETS", "html_handling": "auto-trailing-slash", "not_found_handling": "404-page", "run_worker_first": %s } }\n' \
    "$1" "${WORKER_COMPAT_DATE}" "$2" "${WORKER_FIRST}" >"${PAGES_TMP}/work/wrangler.json"
}

# Make <version> serve, and read back that it does. Returns 1 when that can't be shown,
# which is not the same as "nothing happened": the caller has to say so.
worker_switch() {
  local status=0 n
  pages_run_wrangler rollback "$1" "--name=${WORKER_NAME}" "--message=site-deploy rollback to $2" --yes >/dev/null || status=$?
  ((status == 0)) || pages_wrangler_failed
  for n in 1 2 3; do
    WORKER_WHY="the Worker still serves another version"
    if worker_try_versions && [[ "${WORKER_ACTIVE}" == "$1" ]]; then return 0; fi
    if ((n < 3)); then sleep "${SITE_WORKER_LIVE_DELAY:-6}"; fi
  done
  echo "[site-deploy] wrangler exited ${status}, and ${WORKER_WHY}." >&2
  return 1
}

# How to put nginx on the release visitors get from the Worker, before a route-off.
worker_line_up() {
  if [[ "$1" == - ]]; then
    printf "This engine didn't upload the version visitors get, so nginx has no release to match it. Deploy before a route-off."
  else
    printf 'Before a route-off, line nginx up: SITE_ROLLBACK_NGINX_ONLY=1 site-deploy.sh rollback %s' "$1"
  fi
}

# Does the domain show <version> of the Worker? One this engine didn't upload carries no
# mark and no hash, so only that the domain answers is asked, and that is said.
worker_verify_version() {
  local release sha
  read -r release sha < <(awk -v v="$1" '$1 == v { print $2, $3 }' "${PAGES_TMP}/versions") || true
  if [[ "${release:--}" == - ]]; then
    echo "NOTE: this engine didn't upload that version, so which copy answers can't be shown." >&2
    worker_verify "https://${SITE}/" "https://${SITE}/" none
  else
    worker_verify "https://${SITE}/" "https://${SITE}/" "${sha}" worker
  fi
}

# A deploy that failed while the Worker serves the domain: put back the version from
# before it, then stop. An unreadable answer about what is serving is no reason to leave
# the failed release up, so the rollback is then tried all the same.
worker_undo() {
  local prev="$1" release="$2"
  echo "[site-deploy] $3" >&2
  if ! worker_try_versions || [[ "${WORKER_ACTIVE}" != "${prev}" ]]; then
    worker_switch "${prev}" "${release}" ||
      die "VISITORS MAY BE ON THE FAILED RELEASE: the Worker could not be shown to be back on ${release}. Run: site-deploy.sh rollback ${prev}"
    echo "Rolled the Worker back to ${release}." >&2
  fi
  worker_verify_version "${prev}" ||
    die "the deploy failed on the Worker. Cloudflare reports it back on ${release}, but the domain doesn't show that. If nginx is what answers, VISITORS ARE ON THE FAILED RELEASE ${RELEASE_ID}; take it back with: SITE_ROLLBACK_NGINX_ONLY=1 site-deploy.sh rollback ${release}"
  die "the deploy failed on the Worker. Visitors get ${release}, the release from before. nginx holds the failed one. $(worker_line_up "${release}")"
}

# Upload the stage to the site's Worker and check it where it can be seen: on the domain
# when the Worker serves it, otherwise on the Worker's own address.
publish_worker() {
  local want status=0 prev release
  prev="${WORKER_ACTIVE}"
  release="$(worker_release)"
  want="$(index_hash "${PAGES_TMP}/stage/index.html")"
  # workers.dev is on only while it is the one place to see the Worker.
  if [[ "${WORKER_LIVE}" == worker ]]; then worker_config "${WORKER_NAME}" false; else worker_config "${WORKER_NAME}" true; fi
  echo "Deploying ${RELEASE_ID} to the Cloudflare Worker ${WORKER_NAME}"
  pages_run_wrangler deploy "--message=site-deploy ${RELEASE_ID} index=${want}" || status=$?
  ((status == 0)) || pages_wrangler_failed
  if [[ "${WORKER_LIVE}" == worker ]]; then
    ((status == 0)) || worker_undo "${prev}" "${release}" "wrangler exited ${status}."
    if ! worker_verify "https://${SITE}/" "https://${SITE}/" "${want}" worker; then
      if worker_try_live && [[ "${WORKER_LIVE}" == nginx ]]; then
        die "the route went away during the deploy, so nginx serves ${SITE}, with the new release. Deploy again to have it checked."
      fi
      worker_undo "${prev}" "${release}" "The domain did not serve the new release from the Worker."
    fi
    # Only now is it a good release: the marker is what a rollback of either copy goes by.
    remote_mark_ok "${RELEASE_ID}" ||
      echo "NOTE: the release is live but could not be marked as good, so a rollback with no id will pass it over." >&2
    return 0
  fi
  ((status == 0)) || die "wrangler exited ${status}; the Worker may not have been updated. nginx serves the domain and is live with the new release."
  worker_verify "the Worker's own address" "${WORKER_ADDRESS}" "${want}" ||
    die "the Worker took the upload but is not serving it. nginx serves the domain and is live with the new release; nothing was rolled back."
}

# ---- commands --------------------------------------------------------------

# The helper's own clone must be the merged tip of its repository, for every command
# that reaches the host (row 1.179): a stale clone runs an old copy of this script, with
# old checks or none (2026-10-20: the clone was 4 commits behind and its site-deploy.sh
# had no require_merged_tip at all).
# With "warn" a failure is printed and the command goes on: the no-id rollback is the
# automatic recovery from a failed live check, and a network blip or a merge to this
# repository since the deploy must never leave the bad release serving.
require_helper_tip() {
  local mode="${1:-refuse}"
  local bound=""
  local tries=""
  # warn mode keeps one bounded attempt: the no-id rollback must not wait on retries.
  [[ "${mode}" == warn ]] && bound="${SITE_DEPLOY_WARN_GIT_TIMEOUT:-20}" && tries=1
  if ! MERGED_TIP_GIT_BOUND="${bound:-${MERGED_TIP_GIT_BOUND:-}}" MERGED_TIP_GIT_TRIES="${tries:-${MERGED_TIP_GIT_TRIES:-}}" require_merged_tip "${SCRIPT_DIR}" "" 2>"${TMPDIR:-/tmp}/site-deploy-self.$$"; then
    {
      echo "[site-deploy] The deploy helper itself is not the merged tip of its repository (${SCRIPT_DIR%/scripts}):"
      sed 's/^/  /' "${TMPDIR:-/tmp}/site-deploy-self.$$"
      echo "[site-deploy] Fix: git -C '${SCRIPT_DIR%/scripts}' pull --ff-only, then run it again."
    } >&2
    rm -f "${TMPDIR:-/tmp}/site-deploy-self.$$"
    if [[ "${mode}" == warn ]]; then
      echo "[site-deploy] Going on: a rollback with no id is the recovery path and is never blocked by this check." >&2
      return 0
    fi
    exit 1
  fi
  if [[ -s "${TMPDIR:-/tmp}/site-deploy-self.$$" ]]; then cat "${TMPDIR:-/tmp}/site-deploy-self.$$" >&2; fi
  rm -f "${TMPDIR:-/tmp}/site-deploy-self.$$"
}

cmd_deploy() {
  local dry=0 src=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --dry-run) dry=1 ;;
      -*) die "unknown option $1" ;;
      *) [[ -z "${src}" ]] || die "one local directory only"; src="$1" ;;
    esac
    shift
  done
  [[ -n "${src}" ]] || usage
  [[ -d "${src}" ]] || die "local directory '${src}' does not exist"
  # First, before .deploy-env is read (it cannot switch the override on) and
  # before anything is staged or uploaded. It judges the caller's repository,
  # which is the current directory; see require_merged_tip.
  require_merged_tip "${PWD}" "${src}" || exit 1
  require_helper_tip
  load_config
  # After load_config: it needs SITE to find the site's fleet.json entry. Still before any upload.
  require_fresh_build "${PWD}" "${src}" "${SITE}" "${SITE_FLEET_FILE:-${SCRIPT_DIR}/../fleet.json}" || exit 1
  # A site with a Worker gets the release there too, after nginx. Everything that needs,
  # the answer to "which copy is live" included, is checked before anything is uploaded
  # anywhere, so a refusal there never leaves nginx alone on the new release.
  worker_load_row || exit 1
  if [[ -n "${WORKER_NAME}" ]]; then
    worker_stage "${src}"
    if ((dry == 0)); then
      worker_open
      worker_prepare
      worker_read_versions
      if [[ "${WORKER_LIVE}" == nginx ]]; then
        WORKER_ADDRESS="$(worker_address "${WORKER_NAME}")" || exit 1
      elif [[ -z "${WORKER_ACTIVE}" ]]; then
        worker_unknown "the route names a Worker that has no deployment"
      fi
    fi
  fi
  local serving=1
  [[ "${WORKER_LIVE}" != worker ]] || serving=0
  publish_dapyllil "${dry}" "${src}" "${serving}"
  [[ -n "${WORKER_NAME}" ]] || return 0
  if ((dry)); then
    echo "Dry run: the Worker's stage passed the upload guard; nothing was uploaded to Cloudflare, and its routes were not read."
    return 0
  fi
  publish_worker
}

# The dapyllil backend: upload a release, switch `current`, check the live site,
# roll back on a mismatch. Exits non-zero on any failure, so nothing runs after it.
# <serving> is 0 when the Worker serves the domain: the domain then shows the Worker's
# release, so there is nothing to compare nginx with, and nothing
# to roll back on. The release is switched and that is said, loudly. It is marked as good
# only by publish_worker, once the Worker has shown it.
publish_dapyllil() {
  local dry="$1" src="$2" serving="${3:-1}"
  command -v rsync >/dev/null 2>&1 || die "rsync is required"
  local sha stamp id
  if sha="$(git rev-parse --short HEAD 2>/dev/null)" && [[ -n "${sha}" ]]; then :; else sha="nogit"; fi
  stamp="${SITE_NOW:-$(date -u +%Y%m%dT%H%M%SZ)}"
  id="${stamp}-${sha}"
  RELEASE_ID="${id}"

  echo "Deploying ${src} to $(rsync_target "${SITE_DIR}/releases/${id}")"
  approve_ssh
  local prev_target
  prev_target="$(remote_preflight "$((dry == 1 ? 0 : 1))")"
  local prev="${prev_target#releases/}"

  # No --chmod: the openrsync macOS ships rejects it, and deploys run from the Mac.
  # Modes are set on dapyllil instead (remote_fix_modes), whatever rsync uploaded.
  # --checksum and no -t: builds and staging copies give every file a fresh mtime,
  # and --link-dest reuses a file only when its attributes match, mtime included
  # whenever times are preserved, so with -t every release was a full copy (seen on
  # rowanmcarthur.com, 2026-10-20, with GNU rsync 3.2.7). Comparing by content and
  # not preserving times links every unchanged file; it keeps the mtime it had when
  # first published (stable ETag), and only new or changed files get a new one.
  # _headers and _redirects are Cloudflare's configuration, for the Worker only.
  local args=(-rl --checksum --delete --exclude=.deploy-env --exclude=/_headers --exclude=/_redirects)
  local ex
  set -f
  # shellcheck disable=SC2086
  for ex in ${SITE_EXCLUDES}; do args+=("--exclude=${ex}"); done
  set +f
  # --link-dest is relative to the destination (releases/<id>.partial), so
  # ../../current is $SITE/current: unchanged files become hard links into the
  # live release instead of new copies. Skipped on a first deploy, when there
  # is no current to link against.
  [[ -z "${prev_target}" ]] || args+=(--link-dest=../../current/)
  local dest="${SITE_DIR}/releases/${id}.partial/"
  local rsh="ssh -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=accept-new"
  if ((dry)); then
    rsync "${args[@]}" -n -v -e "${rsh}" "${src%/}/" "$(rsync_target "${dest}")"
    echo "Dry run: nothing was uploaded or switched."
    return 0
  fi

  local status=0
  rsync "${args[@]}" -e "${rsh}" "${src%/}/" "$(rsync_target "${dest}")" || status=$?
  if ((status != 0)); then
    remote_drop_partial "${id}"
    die "rsync exited ${status}; nothing was published and current is unchanged"
  fi

  remote_fix_modes "${id}"

  local check=0
  remote_check_release "${id}" || check=$?
  if ((check != 0)); then
    remote_drop_partial "${id}"
    die "release refused (exit ${check}); nothing was published and current is unchanged"
  fi

  remote_backfill_marker "${prev}"
  remote_promote "${id}"
  remote_switch "${id}"
  echo "current -> releases/${id}"
  if ((serving == 0)); then
    echo "dapyllil NOT CHECKED: the Worker serves the domain, so no request can show what nginx serves. No live check, no rollback."
    # What a rollback goes back to is the release visitors have, not nginx's last one.
    remote_prune "$(worker_release)"
    return 0
  fi

  # Prune only once the release is known good, and keep ${prev} whatever SITE_KEEP says. Pruning before the live check could
  # delete the release a failed check must roll back to: after a rollback to an old
  # id, that id is outside the newest SITE_KEEP and was pruned, leaving the bad
  # release live (Claude review finding on .github#66).
  local url artefact=""
  url="$(live_url)"
  if [[ -z "${url}" ]]; then
    echo "Live check skipped: no SITE_LIVE_URL and ${SITE} is not a fleet.json slug."
    remote_mark_ok "${id}"
    remote_prune "${prev}"
    return 0
  fi
  [[ "${SITE_NO_INDEX}" == 1 ]] || artefact="${src%/}/index.html"
  if verify_live "${url}" "${artefact}"; then
    remote_mark_ok "${id}"
    remote_prune "${prev}"
    return 0
  fi
  if [[ -n "${prev}" ]]; then
    remote_switch "${prev}"
    echo "Rolled current back to releases/${prev}. The failed release releases/${id} is kept for inspection." >&2
  else
    echo "No previous release to roll back to; current stays on releases/${id}." >&2
  fi
  exit 1
}

# A preview of a local directory on a second Worker, <name>-preview, which has a
# workers.dev address (noindex) and never a route. It may run on an unmerged tree (a
# release pull request's head), so it skips require_merged_tip, but the upload must still
# hold no .claude or .git and must be built from HEAD.
cmd_worker_preview() {
  local src="${1:-}" status=0 url
  [[ -n "${src}" && $# -eq 1 ]] || usage
  [[ -d "${src}" ]] || die "local directory '${src}' does not exist"
  require_clean_upload "${src}" || exit 1
  require_helper_tip
  load_config
  require_fresh_build "${PWD}" "${src}" "${SITE}" "${SITE_FLEET_FILE:-${SCRIPT_DIR}/../fleet.json}" || exit 1
  worker_need_row
  worker_stage "${src}"
  worker_open preview
  worker_prepare
  url="$(worker_address "${WORKER_NAME}-preview")" || exit 1
  worker_config "${WORKER_NAME}-preview" true
  pages_run_wrangler deploy "--message=preview $(git rev-parse HEAD)" || status=$?
  if ((status != 0)); then
    pages_wrangler_failed
    die "wrangler exited ${status}; no preview was deployed"
  fi
  worker_verify "the preview" "${url}" "$(index_hash "${PAGES_TMP}/stage/index.html")" || exit 1
  echo "Preview: ${url}"
  echo "When it has been read: site-deploy.sh worker-preview-delete"
}

cmd_worker_preview_delete() {
  local status=0
  load_config
  worker_need_row
  worker_open preview
  pages_wrangler
  # Without --force: wrangler then refuses a Worker that others depend on.
  WORKER_NAME="${WORKER_NAME}-preview"
  pages_run_wrangler delete "--name=${WORKER_NAME}" || status=$?
  ((status == 0)) || pages_wrangler_failed
  # Its exit code is not proof: it exits 0 when it declines to delete.
  worker_read_versions
  [[ -z "${WORKER_ACTIVE}" ]] || die "the preview Worker ${WORKER_NAME} is still there (wrangler exited ${status})"
  echo "The preview Worker ${WORKER_NAME} is gone."
}

# The hash of the index.html nginx's current release holds.
nginx_index_hash() {
  if [[ "${SITE_NO_INDEX}" != 1 ]]; then
    remote "set -eu
cat '${SITE_DIR}/current/index.html'" >"${PAGES_TMP}/nginx-index" || return 1
  fi
  index_hash "${PAGES_TMP}/nginx-index"
}

# The routes still to add before the switch, one a line: a path the Worker doesn't hold
# (/work and the row's "exclude") that answers on the domain now would turn into a 404. Any
# deeper route on the site's own host covers it, unless it names this Worker. A path that
# redirects is a directory: what counts is what lies below it, and so for /work.
worker_uncovered() {
  local path probe status below
  for path in /work ${WORKER_EXCLUDE[@]+"${WORKER_EXCLUDE[@]}"}; do
    path="${path%/}"
    probe="${path}"
    if [[ "${path}" == /work ]]; then probe=/work/; fi
    status="$("${SITE_CURL}" -s --head -o /dev/null -w '%{http_code}' --max-time 20 "https://${SITE}${probe}")" || status=000
    [[ "${status}" != 404 ]] || continue
    below=""
    if [[ "${path}" == /work || "${status}" =~ ^30 ]]; then below="/*"; fi
    python3 - "${PAGES_TMP}/routes.json" "${SITE}" "${path}${below/\*/made-up}" "${WORKER_NAME}" <<'PY' || printf '  %s%s%s\n' "${SITE}" "${path}" "${below}"
import json, re, sys
site, path, worker = sys.argv[2:]
for route in json.load(open(sys.argv[1]))["result"]:
    pattern = re.sub("^https?://", "", route["pattern"])
    if pattern.startswith(site + "/") and route.get("script") != worker and re.fullmatch(".*".join(map(re.escape, pattern.split("*"))), site + path):
        sys.exit(0)
sys.exit(1)
PY
  done
}

# Take the route away and read back that it is gone: <zone id> <route id>.
worker_route_remove() {
  cf_api DELETE "/zones/$1/workers/routes/$2" ||
    echo "[site-deploy] Cloudflare did not take the removal ($(cf_why))." >&2
  worker_confirm_live nginx
}

# Lay the route over the domain: the Worker serves from here on. Refused unless the
# Worker holds the very release nginx serves and answers with it on its own address. The
# route comes off again if it can't be read back, or the domain then isn't answered by the
# Worker with that release. Also refused while a path the Worker doesn't hold would turn
# into a 404 (worker_uncovered); SITE_ROUTE_ON_ANYWAY=1 accepts that.
cmd_route_on() {
  local cur want url zone added="" by bare
  require_helper_tip
  load_config
  worker_need_row
  worker_open
  if [[ "${WORKER_LIVE}" == worker ]]; then
    echo "The route is already on: the Worker ${WORKER_NAME} serves ${SITE}."
    return 0
  fi
  zone="${WORKER_ZONE}"
  approve_ssh
  cur="$(remote_current)"
  cur="${cur#releases/}"
  worker_read_versions
  [[ -n "${cur}" && "$(worker_release)" == "${cur}" ]] ||
    die "nginx serves ${cur:-nothing} and the Worker holds $(worker_release); deploy first, so both hold the same release. The route was not added."
  want="$(nginx_index_hash)" || die "nginx's index.html could not be read; the route was not added"
  url="$(worker_address "${WORKER_NAME}")" || exit 1
  bare="$(worker_uncovered)"
  if [[ -n "${bare}" && "${SITE_ROUTE_ON_ANYWAY:-0}" != 1 ]]; then
    printf '[site-deploy] The Worker does not hold these paths, which would answer 404. Routes to add, each with no Worker, to leave them on nginx:\n%s\n' "${bare}" >&2
    die "the route was not added. Add those first, or accept the 404s with SITE_ROUTE_ON_ANYWAY=1"
  fi
  # An earlier route-on turned the address off.
  by="/accounts/${WORKER_ACCOUNT}/workers/scripts/${WORKER_NAME}/subdomain"
  cf_api POST "${by}" '{"enabled":true,"previews_enabled":false}' || die "the Worker's own address could not be turned on ($(cf_why)); the route was not added"
  worker_verify "the Worker's own address" "${url}" "${want}" || die "the route was not added"
  SECONDS=0
  # Fail open: past the daily limit a request skips the script instead of getting an error.
  if cf_api POST "/zones/${zone}/workers/routes" "{\"pattern\":\"${SITE}/*\",\"script\":\"${WORKER_NAME}\",\"request_limit_fail_open\":true}"; then
    added="$(cf_read 'print(doc["result"]["id"])' 2>/dev/null)" || added=""
  else
    echo "[site-deploy] Cloudflare did not take the route ($(cf_why))." >&2
  fi
  if ! worker_confirm_live worker; then
    if [[ "${added}" =~ ^[0-9a-f]{32}$ ]]; then
      echo "[site-deploy] The route was added but can't be read back: ${WORKER_WHY:-the list lacks it}. Taking it off." >&2
      worker_route_remove "${zone}" "${added}" && die "the route was taken off again. nginx serves ${SITE}."
    elif [[ "${WORKER_LIVE}" == nginx ]]; then
      die "the route is not there; nginx still serves ${SITE}"
    fi
    die "THE ROUTE MAY BE ON: it could not be read back (${WORKER_WHY}). Run route-off, or remove ${SITE}/* in the dashboard: the zone, Workers Routes"
  fi
  cf_read 'sys.exit(0 if [r for r in doc["result"] if r["id"] == sys.argv[2] and r.get("request_limit_fail_open") is True] else 1)' "${WORKER_ROUTE}" 2>/dev/null ||
    echo "NOTE: Cloudflare doesn't report the route as fail open. Set it in the dashboard: the zone, Workers Routes, ${SITE}/*." >&2
  if ! worker_verify "https://${SITE}/" "https://${SITE}/" "${want}" worker; then
    worker_route_remove "${zone}" "${WORKER_ROUTE}" || die "THE ROUTE MAY STILL BE ON, and the domain did not serve the release through it. Run route-off, or remove ${SITE}/* in the dashboard: the zone, Workers Routes"
    die "the domain did not serve the release through the Worker, so the route was taken off again. nginx serves ${SITE}."
  fi
  echo "The Worker ${WORKER_NAME} serves ${SITE} (release ${cur}, seen ${SECONDS}s after the route was added)."
  cf_api POST "${by}" '{"enabled":false,"previews_enabled":false}' ||
    echo "NOTE: the Worker's workers.dev address is still on ($(cf_why)). The next deploy turns it off." >&2
}

# Take the route off: nginx's current release serves again. DNS is untouched, and a stale
# helper never holds it up. nginx may hold another release than visitors get (a failed
# deploy, or a rollback of the Worker), so that is read first and refused;
# SITE_ROUTE_OFF_ANYWAY=1 skips it.
cmd_route_off() {
  local cur="" want
  load_config
  worker_need_row
  worker_open
  if [[ "${WORKER_LIVE}" == nginx ]]; then
    echo "No route: nginx already serves ${SITE}."
    return 0
  fi
  if [[ "${SITE_ROUTE_OFF_ANYWAY:-0}" != 1 ]]; then
    local anyway="The route is still on. SITE_ROUTE_OFF_ANYWAY=1 site-deploy.sh route-off takes it off all the same."
    approve_ssh || die "the nginx host didn't answer. ${anyway}"
    cur="$(remote_current)" || die "the nginx host didn't answer. ${anyway}"
    cur="${cur#releases/}"
    worker_try_versions || die "${WORKER_WHY}, so nothing says whether nginx holds the same release. ${anyway}"
    [[ "${cur}" == "$(worker_release)" ]] ||
      die "visitors get $(worker_release) and nginx holds ${cur:-nothing}. $(worker_line_up "$(worker_release)") ${anyway}"
  fi
  SECONDS=0
  worker_route_remove "${WORKER_ZONE}" "${WORKER_ROUTE}" ||
    die "THE ROUTE MAY STILL BE ON: ${WORKER_WHY:-Cloudflare still reports it}. Run route-off again, or remove ${SITE}/* in the dashboard: the zone, Workers Routes"
  echo "The route is off."
  if ! cur="$(remote_current)" || ! want="$(nginx_index_hash)"; then
    worker_verify "https://${SITE}/" "https://${SITE}/" none nginx ||
      die "the route is off, but the domain isn't answered by nginx yet, and the host could not be read"
    die "the route is off and nginx answers the domain. Its release could not be read from the host, so the page was not compared"
  fi
  worker_verify "https://${SITE}/" "https://${SITE}/" "${want}" nginx || die "the route is off, but the domain doesn't show nginx's release ${cur#releases/} yet"
  echo "nginx serves ${SITE} again (release ${cur#releases/}, seen ${SECONDS}s after the removal)."
  require_helper_tip warn
}

# The live copy's releases when that copy is the Worker, in cmd_list's format.
worker_list() {
  local version release sha
  worker_read_versions
  while read -r version release sha; do
    [[ "${release}" != - ]] || release="${version}"
    if [[ "${version}" == "${WORKER_ACTIVE}" ]]; then printf '* %s  (current)\n' "${release}"; else printf '  %s\n' "${release}"; fi
  done <"${PAGES_TMP}/versions"
}

# Take the Worker back: to a release id or version id, or with none to the newest older
# release marked as good. The markers are nginx's (verified/<id>): one record for both
# copies, so a release either of them stepped back from is never picked. wrangler's own
# default is the deployment before, which can be the bad one. nginx is not switched.
worker_rollback() {
  local want="${1:-}" line="" was now marked version release sha
  worker_read_versions
  was="${WORKER_ACTIVE}"
  now="$(worker_release)"
  [[ -n "${was}" ]] || die "the Worker ${WORKER_NAME} has no deployment to roll back from"
  if [[ -n "${want}" ]]; then
    [[ "${want}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || die "'${want}' is not a release or version id"
    line="$(awk -v want="${want}" '$1 == want || $2 == want { print; exit }' "${PAGES_TMP}/versions")"
    [[ -n "${line}" ]] || die "the Worker serves ${SITE} and holds no version of '${want}'; run 'list' for what it holds. Nothing was rolled back."
  else
    [[ "${now}" != - ]] || die "this engine didn't upload the version the Worker serves, so nothing says what came before it; run 'rollback <id>' with an id from 'list'"
    approve_ssh && marked="$(remote_verified)" ||
      die "the nginx host, which holds the record of good releases, didn't answer; run 'rollback <id>' with an id from 'list', which doesn't need it. Nothing was rolled back."
    while read -r version release sha; do
      if [[ "${release}" != - && "${release}" < "${now}" ]] && grep -qxF -- "${release}" <<<"${marked}"; then
        line="${version} ${release} ${sha}"
        break
      fi
    done < <(LC_ALL=C sort -k2,2r "${PAGES_TMP}/versions")
    [[ -n "${line}" ]] || die "the Worker holds no release older than ${now} that is marked as good; run 'rollback <id>' with an id from 'list'. Nothing was rolled back."
  fi
  read -r version release sha <<<"${line}"
  [[ "${version}" != "${was}" ]] || die "${want} is already current"
  pages_wrangler recovery
  worker_switch "${version}" "${release}" || die "the rollback could not be shown to have happened, so visitors may be on either release. Run 'list' to see which"
  echo "Worker -> ${release} (version ${version}, was ${now}). nginx was not switched. $(worker_line_up "${release}")"
  if [[ "${release}" != - ]]; then
    (approve_ssh && remote_mark_landed "${release}") ||
      echo "NOTE: the record of good releases on the nginx host could not be updated. Until it is, don't run a rollback with no id." >&2
  fi
  worker_verify_version "${version}"
}

cmd_list() {
  require_helper_tip
  load_config
  # What visitors get is what the list marks: a caller takes its rollback target from here.
  worker_load_row || exit 1
  if [[ -n "${WORKER_NAME}" ]]; then
    worker_open
    if [[ "${WORKER_LIVE}" == worker ]]; then
      echo "The Worker serves ${SITE}; these are its releases." >&2
      worker_list
      return 0
    fi
  fi
  approve_ssh
  local cur name
  cur="$(remote_current)"
  cur="${cur#releases/}"
  remote_releases | while IFS= read -r name; do
    [[ -n "${name}" ]] || continue
    if [[ "${name}" == "${cur}" ]]; then printf '* %s  (current)\n' "${name}"; else printf '  %s\n' "${name}"; fi
  done
}

cmd_prune() {
  require_helper_tip
  load_config
  approve_ssh
  remote_prune
}

cmd_rollback() {
  local want="${1:-}"
  # A rollback by id is an operator move and refuses a stale helper. The no-id rollback is
  # the automatic recovery, so its check runs only after the switch (below): the check
  # fetches from origin with no timeout, and nothing may delay taking the bad release off.
  if [[ -n "${want}" ]]; then require_helper_tip; fi
  load_config
  # A registry that can't be read must not stop a rollback, and can't say that nginx is the
  # live copy either: nginx is switched, and the command still fails (exit 3).
  local unread=0
  worker_load_row || unread=1
  if [[ -n "${WORKER_NAME}" && "${SITE_ROLLBACK_NGINX_ONLY:-0}" != 1 ]]; then
    WORKER_HINT="To switch nginx without asking Cloudflare: SITE_ROLLBACK_NGINX_ONLY=1 site-deploy.sh rollback${want:+ ${want}}"
    worker_open
    WORKER_HINT=""
    if [[ "${WORKER_LIVE}" == worker ]]; then
      worker_rollback "${want}"
      if [[ -z "${want}" ]]; then require_helper_tip warn; fi
      return 0
    fi
  fi
  approve_ssh
  local cur name target=""
  cur="$(remote_current)"
  cur="${cur#releases/}"
  [[ -n "${cur}" ]] || die "no current release to roll back from"
  if [[ -n "${want}" ]]; then
    [[ "${want}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ && "${want}" != *..* && "${want}" != *.partial ]] ||
      die "'${want}' is not a release id"
    target="${want}"
  else
    # Only a release that finished a successful deploy counts. A failed deploy is
    # kept on disk and sits between current and the last good release (row 1.177).
    local marked
    marked="$(remote_verified)"
    while IFS= read -r name; do
      if [[ "${name}" < "${cur}" ]] && grep -qxF -- "${name}" <<<"${marked}"; then target="${name}"; break; fi
    done < <(remote_releases)
    [[ -n "${target}" ]] || die "no release older than ${cur} is marked as a successful deploy, so there is nothing safe to step back to; run 'rollback <id>' with an id from 'list'"
  fi
  [[ "${target}" != "${cur}" ]] || die "${target} is already current"
  # One remote script switches, marks the target (it is live and serving now) and
  # unmarks every release newer than it, so the caller's failed-live-check path and an
  # operator's step back by id leave the same state: the newest marker is current.
  remote_land "${target}"
  echo "current -> releases/${target} (was ${cur})"
  # The no-id rollback's stale-helper check fetches from origin with no timeout, so it
  # runs last: after the switch and the live check, with their exit code kept (row 1.186).
  # A subshell with its own set -e keeps the old fail-fast behaviour while the exit
  # code is read without ending this shell.
  local rc=0
  set +e
  ( set -e; rollback_verify )
  rc=$?
  set -e
  if ((unread)); then
    echo "[site-deploy] nginx was switched, but fleet.json could not be read, so nothing says whether nginx or a Worker serves ${SITE}. Not counted as done (exit 3)." >&2
    rc=3
  fi
  if [[ -z "${want}" ]]; then require_helper_tip warn; fi
  return "${rc}"
}

# The part of a rollback after the switch: the live check, unless the caller asked for the
# nginx switch alone on a site whose domain may be the Worker's.
rollback_verify() {
  if [[ -n "${WORKER_NAME}" && "${SITE_ROLLBACK_NGINX_ONLY:-0}" == 1 ]]; then
    echo "nginx NOT CHECKED: SITE_ROLLBACK_NGINX_ONLY=1 switched nginx whatever serves the domain. If the Worker serves it, visitors see no change." >&2
    return 0
  fi
  check_current_live
}

main() {
  local cmd="${1:-}"
  [[ -n "${cmd}" ]] || usage
  shift
  case "${cmd}" in
    deploy) cmd_deploy "$@" ;;
    rollback) cmd_rollback "$@" ;;
    list) cmd_list ;;
    prune) cmd_prune ;;
    route-on) cmd_route_on ;;
    route-off) cmd_route_off ;;
    worker-preview) cmd_worker_preview "$@" ;;
    worker-preview-delete) cmd_worker_preview_delete ;;
    *) usage ;;
  esac
}

# Sourceable for tests; run as a command it behaves as before.
if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then main "$@"; fi
