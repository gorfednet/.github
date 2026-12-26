#!/usr/bin/env bash
# require_merged_tip (scripts/site-deploy.sh): a deploy publishes the
# merged tip of the default branch or nothing. Runs against real temporary git
# repositories with a bare "origin"; no network, no NAS.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
HELPER="${SCRIPT_DIR}/site-deploy.sh"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

command -v git >/dev/null 2>&1 || fail "git is required"

tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/nas-deploy-guard-test.XXXXXX")"
tmp_dir="$(cd "${tmp_dir}" && pwd -P)"
trap 'chmod -R u+rwx "${tmp_dir}" 2>/dev/null; rm -rf "${tmp_dir}"' EXIT

export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
# Git's background clean-up can delete a worktree that `worktree add` is still making (plan row 1.749).
export GIT_CONFIG_COUNT=3 GIT_CONFIG_KEY_0=maintenance.auto GIT_CONFIG_VALUE_0=false GIT_CONFIG_KEY_1=gc.auto GIT_CONFIG_VALUE_1=0 \
  GIT_CONFIG_KEY_2=maintenance.worktree-prune.auto GIT_CONFIG_VALUE_2=0
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.test GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.test
unset DEPLOY_ALLOW_UNMERGED DEPLOY_REASON UPLOAD || true
# No pause between remote_git attempts here: the retries are tested, not the wait.
export MERGED_TIP_GIT_PAUSE=0
unset MERGED_TIP_GIT_TRIES MERGED_TIP_GIT_BOUND || true

git_q() { git "$@" >/dev/null 2>&1; }

# A fresh origin with one commit, and a clone of it in ${tmp_dir}/<name>.
new_case() {
  local name="$1"
  local origin="${tmp_dir}/${name}-origin.git" seed="${tmp_dir}/${name}-seed" clone="${tmp_dir}/${name}"
  git_q init --bare -b main "${origin}"
  git_q init -b main "${seed}"
  printf 'one\n' > "${seed}/index.html"
  git_q -C "${seed}" add index.html
  git_q -C "${seed}" commit -m one
  git_q -C "${seed}" remote add origin "${origin}"
  git_q -C "${seed}" push origin main
  git_q clone "${origin}" "${clone}"
  printf '%s\n' "${clone}"
}

# Another commit on origin's main, made from the seed.
advance_origin() {
  local name="$1"
  printf 'two\n' >> "${tmp_dir}/${name}-seed/index.html"
  git_q -C "${tmp_dir}/${name}-seed" commit -am two
  git_q -C "${tmp_dir}/${name}-seed" push origin main
}

# Runs the guard in a fresh shell so its environment starts clean. Set
# UPLOAD=<dir> among the arguments to name the directory being uploaded.
# Output goes to ${tmp_dir}/out; the exit status is the answer.
guard() {
  local dir="$1"
  shift
  ( cd "${dir}" && env "$@" bash -c 'set -euo pipefail; source "$1"; require_merged_tip "$PWD" "${UPLOAD:-}"' _ "${HELPER}" ) \
    > "${tmp_dir}/out" 2>&1
}

expect_pass() {
  local label="$1"
  shift
  guard "$@" || { cat "${tmp_dir}/out" >&2; fail "${label}: must pass"; }
}

expect_refuse() {
  local label="$1" pattern="$2"
  shift 2
  if guard "$@"; then cat "${tmp_dir}/out" >&2; fail "${label}: must refuse"; fi
  grep -q -- "${pattern}" "${tmp_dir}/out" || { cat "${tmp_dir}/out" >&2; fail "${label}: refusal must say '${pattern}'"; }
}

# ---- in sync ----------------------------------------------------------------
c="$(new_case sync)"
expect_pass "in sync" "${c}"

# ---- behind -----------------------------------------------------------------
c="$(new_case behind)"
advance_origin behind
expect_refuse "behind" "is behind" "${c}"
grep -q 'git pull --ff-only' "${tmp_dir}/out" || fail "behind: the refusal must give the fix"
head_short="$(git -C "${c}" rev-parse --short=7 HEAD)"
tip_short="$(git -C "${tmp_dir}/behind-seed" rev-parse --short=7 HEAD)"
grep -q "${head_short}" "${tmp_dir}/out" && grep -q "${tip_short}" "${tmp_dir}/out" ||
  fail "behind: the refusal must name both short SHAs"

# ---- ahead ------------------------------------------------------------------
c="$(new_case ahead)"
printf 'local only\n' > "${c}/local.html"
git_q -C "${c}" add local.html
git_q -C "${c}" commit -m local
expect_refuse "ahead" "is ahead of" "${c}"
grep -q 'merge your pull request first' "${tmp_dir}/out" || fail "ahead: the refusal must give the fix"

# ---- diverged ---------------------------------------------------------------
c="$(new_case diverged)"
printf 'local only\n' > "${c}/local.html"
git_q -C "${c}" add local.html
git_q -C "${c}" commit -m local
advance_origin diverged
expect_refuse "diverged" "has diverged from" "${c}"

# ---- dirty tracked file / untracked file ------------------------------------
c="$(new_case dirty)"
printf 'edited\n' >> "${c}/index.html"
expect_refuse "dirty tracked file" "uncommitted changes" "${c}"
grep -q 'index.html' "${tmp_dir}/out" || fail "dirty: the refusal must name the file"

c="$(new_case untracked)"
printf 'not added\n' > "${c}/scratch.txt"
expect_pass "an untracked file alone" "${c}"

# ---- the directory being uploaded -------------------------------------------
# Agent worktrees sit under <repo>/.claude/worktrees, so a worktree in the repo
# is normal. What matters is whether the UPLOAD carries .claude or .git.
c="$(new_case up-claude)"
mkdir -p "${c}/dist/.claude/worktrees/agent-a"
expect_refuse "a .claude dir in the upload dir" "must never be on the site" "${c}" "UPLOAD=${c}/dist"
grep -q 'dist/.claude' "${tmp_dir}/out" || fail "upload: the refusal must name the path"

c="$(new_case up-nested)"
mkdir -p "${c}/dist/x/.claude/y"
expect_refuse "a nested x/.claude/y in the upload dir" "must never be on the site" "${c}" "UPLOAD=${c}/dist"
grep -q 'dist/x/.claude' "${tmp_dir}/out" || fail "nested: the refusal must name the path"

c="$(new_case up-gitdir)"
mkdir -p "${c}/dist/sub/.git"
expect_refuse "a .git dir in the upload dir" "must never be on the site" "${c}" "UPLOAD=${c}/dist"
c="$(new_case up-gitfile)"
mkdir -p "${c}/dist/sub"
printf 'gitdir: /somewhere\n' > "${c}/dist/sub/.git"
expect_refuse "a .git file (a worktree's link) in the upload dir" "must never be on the site" "${c}" "UPLOAD=${c}/dist"

# An unreadable subdirectory could hide a .claude from find, so a scan error refuses (fail closed).
if [[ "$(id -u)" != "0" ]]; then
  c="$(new_case up-unreadable)"
  mkdir -p "${c}/dist/locked/.claude"
  chmod 000 "${c}/dist/locked"
  expect_refuse "an unreadable directory in the upload dir" "could not scan all of" "${c}" "UPLOAD=${c}/dist"
  chmod 755 "${c}/dist/locked"
fi

c="$(new_case up-outside)"
mkdir -p "${c}/.claude/worktrees/agent-a" "${c}/dist"
printf 'x\n' > "${c}/dist/index.html"
git_q -C "${c}" worktree add -b agent-a "${c}/.claude/worktrees/agent-b"
expect_pass ".claude only in the repo, outside the upload dir" "${c}" "UPLOAD=${c}/dist"

c="$(new_case up-stage)"
mkdir -p "${c}/.claude" "${tmp_dir}/stage-ok" "${tmp_dir}/stage-ok/assets/.claudeish" "${tmp_dir}/stage-ok/.gitignore"
expect_pass "a stage dir outside the repo with .claudeish and .gitignore names" "${c}" "UPLOAD=${tmp_dir}/stage-ok"

# No override reaches the upload check, with a reason or without.
c="$(new_case up-override)"
mkdir -p "${c}/dist/.claude"
expect_refuse "override does not bypass .claude" "There is no override" "${c}" "UPLOAD=${c}/dist" DEPLOY_ALLOW_UNMERGED=1 "DEPLOY_REASON=outage"

# ---- override ---------------------------------------------------------------
c="$(new_case override)"
advance_origin override
expect_refuse "override without a reason" "DEPLOY_REASON" "${c}" DEPLOY_ALLOW_UNMERGED=1
expect_refuse "override with an empty reason" "DEPLOY_REASON" "${c}" DEPLOY_ALLOW_UNMERGED=1 DEPLOY_REASON=
c2="$(new_case override-clean)"
expect_refuse "override without a reason on a clean tree" "DEPLOY_REASON" "${c2}" DEPLOY_ALLOW_UNMERGED=1
expect_pass "override with a reason" "${c}" DEPLOY_ALLOW_UNMERGED=1 "DEPLOY_REASON=hotfix for the outage"
grep -q 'WARNING' "${tmp_dir}/out" || fail "override: must print a loud warning"
grep -q 'hotfix for the outage' "${tmp_dir}/out" || fail "override: the warning must carry the reason"
grep -q "$(git -C "${c}" rev-parse --short=7 HEAD)" "${tmp_dir}/out" || fail "override: the warning must name the SHA"

# ---- fetch failure ----------------------------------------------------------
c="$(new_case nofetch)"
git_q -C "${c}" remote set-url origin "${tmp_dir}/does-not-exist.git"
expect_refuse "origin unreachable" "could not" "${c}"
# ls-remote answers but the fetch fails: the guard must not fall back to a
# stale remote-tracking ref, which still equals HEAD here.
c="$(new_case fetchfail)"
mkdir -p "${tmp_dir}/gitbin"
real_git="$(command -v git)"
printf '#!/bin/bash\nfor a in "$@"; do [[ "$a" == fetch ]] && { echo "simulated fetch failure" >&2; exit 128; }; done\nexec "%s" "$@"\n' "${real_git}" > "${tmp_dir}/gitbin/git"
chmod +x "${tmp_dir}/gitbin/git"
expect_refuse "fetch failure" "could not fetch" "${c}" "PATH=${tmp_dir}/gitbin:${PATH}"
grep -q 'simulated fetch failure' "${tmp_dir}/out" || { cat "${tmp_dir}/out" >&2; fail "fetch failure: the refusal must carry git's own error"; }
grep -q '3 attempt(s), the last exited 128' "${tmp_dir}/out" || { cat "${tmp_dir}/out" >&2; fail "fetch failure: must try 3 times before refusing, and name git's exit code"; }
# One failed fetch, then a good one (2026-12-18, 4thcltr.com PR 391: a single stalled
# fetch blocked ship-bot): the retry passes, because the tip it then reads is real.
c="$(new_case fetchonce)"
mkdir -p "${tmp_dir}/gitbin-once"
printf '#!/bin/bash\nfor a in "$@"; do if [[ "$a" == fetch && ! -e "%s/fetched-once" ]]; then : > "%s/fetched-once"; echo "simulated first fetch failure" >&2; exit 128; fi; done\nexec "%s" "$@"\n' "${tmp_dir}" "${tmp_dir}" "${real_git}" > "${tmp_dir}/gitbin-once/git"
chmod +x "${tmp_dir}/gitbin-once/git"
expect_pass "fetch fails once, then works" "${c}" "PATH=${tmp_dir}/gitbin-once:${PATH}"
[[ -e "${tmp_dir}/fetched-once" ]] || fail "fetch fails once: the fake git never failed, so the case proved nothing"
grep -q 'fetch: attempt 1 of 3 exited 128: simulated first fetch failure' "${tmp_dir}/out" || { cat "${tmp_dir}/out" >&2; fail "fetch fails once: a retry that passes must still log the failed attempt"; }
# The retry still reads the tip it fetched: origin moved on, so it refuses as behind.
c="$(new_case fetchonce-behind)"
advance_origin fetchonce-behind
rm -f "${tmp_dir}/fetched-once"
expect_refuse "fetch fails once, origin moved" "is behind" "${c}" "PATH=${tmp_dir}/gitbin-once:${PATH}"
[[ -e "${tmp_dir}/fetched-once" ]] || fail "fetch fails once, origin moved: the fake git never failed, so the case proved nothing"
# The same for the ls-remote that names the default branch: it makes the same TLS
# handshake that stalled. Once is retried; always is refused with git's error.
c="$(new_case lsonce)"
mkdir -p "${tmp_dir}/gitbin-lsonce" "${tmp_dir}/gitbin-lsfail"
printf '#!/bin/bash\nfor a in "$@"; do if [[ "$a" == ls-remote && ! -e "%s/ls-once" ]]; then : > "%s/ls-once"; echo "simulated first ls-remote failure" >&2; exit 128; fi; done\nexec "%s" "$@"\n' "${tmp_dir}" "${tmp_dir}" "${real_git}" > "${tmp_dir}/gitbin-lsonce/git"
printf '#!/bin/bash\nfor a in "$@"; do [[ "$a" == ls-remote ]] && { echo "simulated ls-remote failure" >&2; exit 128; }; done\nexec "%s" "$@"\n' "${real_git}" > "${tmp_dir}/gitbin-lsfail/git"
chmod +x "${tmp_dir}/gitbin-lsonce/git" "${tmp_dir}/gitbin-lsfail/git"
expect_pass "ls-remote fails once, then works" "${c}" "PATH=${tmp_dir}/gitbin-lsonce:${PATH}"
[[ -e "${tmp_dir}/ls-once" ]] || fail "ls-remote fails once: the fake git never failed, so the case proved nothing"
expect_refuse "ls-remote always fails" "could not read the default branch" "${c}" "PATH=${tmp_dir}/gitbin-lsfail:${PATH}"
grep -q '3 attempt(s), the last exited 128: simulated ls-remote failure' "${tmp_dir}/out" || { cat "${tmp_dir}/out" >&2; fail "ls-remote always fails: must try 3 times and carry git's error"; }
# With nothing set, every call to origin is bounded at 60 seconds (the default the
# 2026-12-18 stall needed): a logging timeout records what each call was given.
c="$(new_case defaultbound)"
mkdir -p "${tmp_dir}/timeoutlog"
printf '#!/bin/bash\necho "$*" >> "%s/timeout.log"\nexec "%s" "$@"\n' "${tmp_dir}" "$(command -v timeout || echo /nonexistent)" > "${tmp_dir}/timeoutlog/timeout"
chmod +x "${tmp_dir}/timeoutlog/timeout"
if command -v timeout >/dev/null 2>&1; then
  expect_pass "default bound" "${c}" "PATH=${tmp_dir}/timeoutlog:${PATH}"
  grep -q -- '^-k 2 60 git -C .* ls-remote ' "${tmp_dir}/timeout.log" || { cat "${tmp_dir}/timeout.log" >&2 || true; fail "default bound: ls-remote must run under a 60 s bound"; }
  grep -q -- '^-k 2 60 git -C .* fetch ' "${tmp_dir}/timeout.log" || { cat "${tmp_dir}/timeout.log" >&2 || true; fail "default bound: fetch must run under a 60 s bound"; }
else
  echo "note: no timeout command here; the default-bound case runs where one exists (CI)" >&2
fi
# A fetch that hangs is cut off at the bound and counts as a failed attempt.
c="$(new_case fetchstall)"
mkdir -p "${tmp_dir}/gitbin-stall"
printf '#!/bin/bash\nfor a in "$@"; do [[ "$a" == fetch ]] && { sleep 30; exit 0; }; done\nexec "%s" "$@"\n' "${real_git}" > "${tmp_dir}/gitbin-stall/git"
chmod +x "${tmp_dir}/gitbin-stall/git"
expect_refuse "fetch stalls" "could not fetch origin/main (2 attempt(s), the last stalled past 1s" "${c}" "PATH=${tmp_dir}/gitbin-stall:${PATH}" MERGED_TIP_GIT_BOUND=1 MERGED_TIP_GIT_TRIES=2
c="$(new_case noorigin)"
git_q -C "${c}" remote remove origin
expect_refuse "no origin at all" "could not" "${c}"

# ---- not a git repository ---------------------------------------------------
mkdir -p "${tmp_dir}/plain"
expect_refuse "not a git work tree" "not inside a git work tree" "${tmp_dir}/plain"

# ---- the guard is on the path a deploy takes -------------------------------
source "${SCRIPT_DIR}/lib-fresh-helper.sh"
make_fresh_helper "${tmp_dir}/fresh" "${SCRIPT_DIR}/.." >/dev/null
RUN_HELPER="${FRESH_HELPER_DIR}/site-deploy.sh"
# `site-deploy.sh deploy` runs it before .deploy-env is read and before any ssh
# or rsync. Fake ssh and rsync log every call, so a refusal that still uploaded
# would show.
c="$(new_case entry)"
advance_origin entry
mkdir -p "${tmp_dir}/bin" "${c}/dist"
printf 'x\n' > "${c}/dist/index.html"
for tool in ssh rsync curl; do
  printf '#!/bin/bash\necho %s "$@" >> "%s/calls.log"\n' "${tool}" "${tmp_dir}" > "${tmp_dir}/bin/${tool}"
  chmod +x "${tmp_dir}/bin/${tool}"
done
: > "${tmp_dir}/calls.log"
if ( cd "${c}" && PATH="${tmp_dir}/bin:${PATH}" bash "${RUN_HELPER}" deploy dist ) >"${tmp_dir}/out" 2>&1; then
  fail "site-deploy.sh deploy must refuse a clone that is behind"
fi
grep -q 'is behind' "${tmp_dir}/out" || { cat "${tmp_dir}/out" >&2; fail "deploy: the refusal must say behind"; }
[[ ! -s "${tmp_dir}/calls.log" ]] || fail "nothing may be uploaded or fetched before the guard: $(cat "${tmp_dir}/calls.log")"

git_q -C "${c}" pull --ff-only
mkdir -p "${c}/dist/.claude"
if ( cd "${c}" && PATH="${tmp_dir}/bin:${PATH}" DEPLOY_ALLOW_UNMERGED=1 DEPLOY_REASON=x bash "${RUN_HELPER}" deploy dist ) >"${tmp_dir}/out" 2>&1; then
  fail "site-deploy.sh deploy must refuse an upload dir holding .claude, override or not"
fi
grep -q 'must never be on the site' "${tmp_dir}/out" || fail "deploy: the refusal must name the upload leak"
[[ ! -s "${tmp_dir}/calls.log" ]] || fail "a leaking upload must not reach ssh or rsync"

# ---- the helper's own clone must be current too ----------------------------
# A stale gorfednet.github clone runs an old site-deploy.sh (2026-10-20: 4 commits behind, no guard).
c="$(new_case self-stale)"
mkdir -p "${c}/dist"
printf 'x\n' > "${c}/dist/index.html"
: > "${tmp_dir}/calls.log"
helper_repo="${FRESH_HELPER_DIR%/scripts}"
seed2="${tmp_dir}/helper-seed2"
git clone -q "${tmp_dir}/fresh/helper-origin.git" "${seed2}"
printf 'newer\n' > "${seed2}/NEWER"
git -C "${seed2}" add NEWER && git -C "${seed2}" -c user.email=t@t -c user.name=t commit -q -m newer && git -C "${seed2}" push -q origin main
if ( cd "${c}" && PATH="${tmp_dir}/bin:${PATH}" bash "${RUN_HELPER}" deploy dist ) >"${tmp_dir}/out" 2>&1; then
  fail "site-deploy.sh deploy must refuse when its own clone is behind origin"
fi
grep -q 'deploy helper itself is not the merged tip' "${tmp_dir}/out" || { cat "${tmp_dir}/out" >&2; fail "self-check: the refusal must name the helper"; }
[[ ! -s "${tmp_dir}/calls.log" ]] || fail "a stale helper must not reach ssh or rsync"
# rollback and list reach the host too, so they refuse a stale helper the same way (row 1.179)
for sub in "rollback some-id" "list" "prune"; do
  : > "${tmp_dir}/calls.log"
  # shellcheck disable=SC2086
  if ( cd "${c}" && PATH="${tmp_dir}/bin:${PATH}" bash "${RUN_HELPER}" ${sub} ) >"${tmp_dir}/out" 2>&1; then
    fail "site-deploy.sh ${sub} must refuse when its own clone is behind origin"
  fi
  grep -q 'deploy helper itself is not the merged tip' "${tmp_dir}/out" || { cat "${tmp_dir}/out" >&2; fail "${sub}: the refusal must name the helper"; }
  [[ ! -s "${tmp_dir}/calls.log" ]] || fail "a stale helper must not reach ssh for ${sub}"
done
# the no-id rollback is the automatic recovery path: with a stale helper it switches
# first, then warns, and exits on the rollback's own result (SITE_SSH=local, a real tree)
rb_root="${tmp_dir}/rb-root"; rb="${rb_root}/example.test"
mkdir -p "${rb}/releases/20260101T000001Z-aaa" "${rb}/releases/20260101T000002Z-bbb" "${rb}/verified"
: > "${rb}/verified/20260101T000001Z-aaa"
ln -s releases/20260101T000002Z-bbb "${rb}/current"
printf 'SITE=example.test\nSITE_SSH=local\nSITE_ROOT=%s\nSITE_LIVE_URL=https://example.test/\nSITE_NO_INDEX=1\nSITE_CURL=%s/gitshim/curl\n' "${rb_root}" "${tmp_dir}" > "${c}/.deploy-env"
# A git shim logs each ls-remote (and whether current still pointed at -bbb), and a curl
# stub logs the live check: the warn check must come after both the switch and the live
# check (row 1.186).
real_git="$(command -v git)"
mkdir -p "${tmp_dir}/gitshim"
cat > "${tmp_dir}/gitshim/git" <<SHIM
#!/bin/bash
for a in "\$@"; do
  if [[ "\$a" == ls-remote && "\$(readlink "${rb}/current")" == releases/20260101T000002Z-bbb ]]; then
    echo "before-switch" >> "${tmp_dir}/order.log"
  fi
  if [[ "\$a" == ls-remote ]]; then echo "ls-remote" >> "${tmp_dir}/order.log"; fi
done
exec "${real_git}" "\$@"
SHIM
chmod +x "${tmp_dir}/gitshim/git"
cat > "${tmp_dir}/gitshim/curl" <<SHIM
#!/bin/bash
echo "live-check" >> "${tmp_dir}/order.log"
printf 200
SHIM
chmod +x "${tmp_dir}/gitshim/curl"
rm -f "${tmp_dir}/order.log"
if ! ( cd "${c}" && PATH="${tmp_dir}/gitshim:${tmp_dir}/bin:${PATH}" bash "${RUN_HELPER}" rollback ) >"${tmp_dir}/out" 2>&1; then
  cat "${tmp_dir}/out" >&2; fail "rollback with no id must exit 0 when only the helper check warns"
fi
! grep -q before-switch "${tmp_dir}/order.log" || fail "the stale-helper check must run after the switch, not before"
[[ "$(grep -v before-switch "${tmp_dir}/order.log" | head -1)" == live-check ]] || { cat "${tmp_dir}/order.log" >&2; fail "the live check must run before the stale-helper check"; }
grep -q '^ls-remote$' "${tmp_dir}/order.log" || fail "the stale-helper check did not run"
[[ "$(readlink "${rb}/current")" == releases/20260101T000001Z-aaa ]] || { cat "${tmp_dir}/out" >&2; fail "rollback with no id must switch despite a stale helper"; }
grep -q 'never blocked by this check' "${tmp_dir}/out" || { cat "${tmp_dir}/out" >&2; fail "rollback with no id must warn about the stale helper"; }
# A stalled GitHub (git sleeps past the bound) must not hang warn mode: it warns and
# returns the rollback's own exit code within the bound (row 1.188).
ln -sfn releases/20260101T000002Z-bbb "${rb}/current"
mkdir -p "${tmp_dir}/stallshim"
cat > "${tmp_dir}/stallshim/git" <<SHIM
#!/bin/bash
for a in "\$@"; do
  if [[ "\$a" == ls-remote || "\$a" == fetch ]]; then echo "\$a" >> "${tmp_dir}/stall-calls.log"; sleep 30; exit 0; fi
done
exec "${real_git}" "\$@"
SHIM
chmod +x "${tmp_dir}/stallshim/git"
cp "${tmp_dir}/gitshim/curl" "${tmp_dir}/stallshim/curl"
stall_start=$SECONDS
rm -f "${tmp_dir}/stall-calls.log"
if ! ( cd "${c}" && SITE_DEPLOY_WARN_GIT_TIMEOUT=2 PATH="${tmp_dir}/stallshim:${tmp_dir}/bin:${PATH}" bash "${RUN_HELPER}" rollback ) >"${tmp_dir}/out" 2>&1; then
  cat "${tmp_dir}/out" >&2; fail "stalled git: rollback with no id must still exit 0"
fi
(( SECONDS - stall_start < 15 )) || fail "stalled git: warn mode must return within the bound, took $((SECONDS - stall_start))s"
[[ "$(wc -l < "${tmp_dir}/stall-calls.log" | tr -d ' ')" == 1 ]] || { cat "${tmp_dir}/stall-calls.log" >&2; fail "stalled git: warn mode must make one attempt, never retry"; }
grep -q 'never blocked by this check' "${tmp_dir}/out" || { cat "${tmp_dir}/out" >&2; fail "stalled git: rollback must warn"; }
[[ "$(readlink "${rb}/current")" == releases/20260101T000001Z-aaa ]] || fail "stalled git: rollback must still switch"
# the shell fallback (no timeout command) is bounded too
mkdir -p "${tmp_dir}/notimeout"
for d in /usr/bin /bin /usr/local/bin /opt/homebrew/bin; do
  [[ -d "${d}" ]] || continue
  for f in "${d}"/*; do
    n="${f##*/}"; [[ "${n}" == timeout || "${n}" == gtimeout || "${n}" == git ]] && continue
    [[ -e "${tmp_dir}/notimeout/${n}" ]] || ln -s "${f}" "${tmp_dir}/notimeout/${n}" 2>/dev/null || true
  done
done
ln -sfn releases/20260101T000002Z-bbb "${rb}/current"
stall_start=$SECONDS
( cd "${c}" && SITE_DEPLOY_WARN_GIT_TIMEOUT=2 PATH="${tmp_dir}/stallshim:${tmp_dir}/notimeout" bash "${RUN_HELPER}" rollback ) >"${tmp_dir}/out" 2>&1 || { cat "${tmp_dir}/out" >&2; fail "fallback: rollback must exit 0"; }
(( SECONDS - stall_start < 15 )) || fail "fallback: warn mode must return within the bound"
# Refuse mode on the fallback: a stall reads as a stall, and git's own exit 128 is not
# relabelled as one. The fake git exits 0 once killed would otherwise pass.
c="$(new_case fallback-refuse)"
expect_refuse "fallback: fetch stalls" "could not fetch origin/main (2 attempt(s), the last stalled past 1s" "${c}" "PATH=${tmp_dir}/gitbin-stall:${tmp_dir}/notimeout" MERGED_TIP_GIT_BOUND=1 MERGED_TIP_GIT_TRIES=2
expect_refuse "fallback: fetch fails" "3 attempt(s), the last exited 128: simulated fetch failure" "${c}" "PATH=${tmp_dir}/gitbin:${tmp_dir}/notimeout"
git -C "${helper_repo}" pull -q --ff-only

echo "site-deploy fresh-tree guard tests passed."
