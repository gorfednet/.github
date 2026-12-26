#!/usr/bin/env bash
# CI's run of one test suite in this repository (plan rows 1.217, 1.219): the kit's, the org guards',
# ship-bot's and capacity's.
#
#   scripts/ci-tool-tests.sh <suite dir> <floor> <skipped>
#
# <suite dir> holds test/*.test.mjs. <floor> is the fewest passing tests that proves the suite ran
# (a positive number, set from the count the runner reported). <skipped> is the exact number of tests the suite
# skips on this runner (the macOS-only ones, skipped by name inside the test files). A skip count that
# moves either way is an error: a test skipped for a new reason, or a skip that stopped skipping, is a
# decision a person makes, never a silent change.
#
# Each file runs as a program of its own, `node <file>` with the TAP reporter and no `--test` (plan row 1.645).
# `node --test` reads each file's report from a pipe, and on Node 22 a read that ends in the wrong place sends
# its parser into an endless loop (docs/incidents.md, 2026-12-22). Here the process that runs the tests writes
# the report straight to a file. Not `--test --experimental-test-isolation=none`, which has no pipe either: on
# Node 22 it exits 0 when a file throws while loading, after its first test. As many files run at once as there
# are cores. A file still running at its limit is killed with everything it started, and named.
#
# Counts are each file's own TAP summary (`# pass`, `# fail`, `# skipped`), added up, never a grep of `ok`
# lines. Fails closed: no test file, a Node without the reporter flags, a file with no summary or no test, a
# file that exits non-zero or passes its limit, a file that prints over the print limit, a failure, a cancelled or
# todo test, a low pass count, a moved skip count, a hook or a `describe` that fails outside any test.
#
# That last one is in neither the counts nor the exit code (plan row 1.695): an `after` hook that throws, at the top of
# a file or in a `describe`, leaves `# fail 0` and exit 0, and so does a `describe` whose body throws before its first
# test. Its `not ok` line is read from the report by structure:
# never inside an error's detail, a comment or a test's name, and what a test prints is not in the report at all.
#
# Each file also loads scripts/lib/quietGit.mjs, which keeps git's background clean-up away from fixture
# repositories (plan row 1.749).
#
# A top-level `after` that never settles leaves no line either, and Node may never run a top-level hook added late, once
# the tests so far have ended (plan row 1.705). So each file loads 2 files of the kit's run-node-tests.mjs, which write
# what the report can't show to a second file. lib/afterHooksEnded.mjs has a late hook run, says when every hook has
# ended, and on Node 24 has a test that can't end cancelled, as Node 22 does (row 1.691). lib/nodeTestCounts.mjs says
# which processes used node:test. A forked child or a worker that does opens the same TAP file and writes over it, so
# a failure, a skip or a count could be lost: that fails the file, whatever the child's tests did. So does a forked
# child still running when its file ends, which could fail unseen. A test that needs one starts it with `execArgv:
# []`, waits for it and checks its exit code. The kit's runner allows both; no suite here has either. The kit's README
# lists what the 2 files can't see.
#
# Each file gets a TMPDIR of its own inside the run's folder (plan row 1.668). What it leaves there is named in the
# log and removed, and the run's folder goes on every way out but SIGKILL. Said, not failed: what was left is gone
# with it, so it fills no disk. macOS's `mktemp` with no template ignores TMPDIR, so there a `mktemp` first on PATH
# gives it one.
set -uo pipefail

# Seconds one file may take, about 3 times the slowest measured on 22 December 2026: 78 s on the hosted runner,
# 280 s on a busy Mac.
FILE_LIMIT=900
[[ "${GITHUB_ACTIONS:-}" != true ]] || FILE_LIMIT=240
# Bytes one file may print, its report included. A test stuck in a loop that logs would otherwise fill the disk
# before its time limit.
PRINT_LIMIT=$((64 * 1024 * 1024))
# Set inside another node:test run, where it would turn each file's TAP into something else.
unset NODE_TEST_CONTEXT

dir="${1:-}"; floor="${2:-}"; want_skipped="${3:-}"
if [[ -z "${dir}" || ! "${floor}" =~ ^[1-9][0-9]*$ || ! "${want_skipped}" =~ ^[0-9]+$ ]]; then
  echo "usage: ci-tool-tests.sh <suite dir> <floor> <skipped>" >&2
  exit 2
fi
# For this script's own tests. It can shorten the limit, never raise it.
limit="${CI_TOOL_TESTS_FILE_LIMIT:-${FILE_LIMIT}}"
if [[ ! "${limit}" =~ ^[1-9][0-9]{0,4}$ || "${limit}" -gt "${FILE_LIMIT}" ]]; then
  echo "ci-tool-tests.sh: CI_TOOL_TESTS_FILE_LIMIT must be 1 to ${FILE_LIMIT} seconds, got '${limit}'." >&2
  exit 2
fi
# For this script's own tests, as above.
print_limit="${CI_TOOL_TESTS_PRINT_LIMIT:-${PRINT_LIMIT}}"
if [[ ! "${print_limit}" =~ ^[1-9][0-9]{0,8}$ || "${print_limit}" -gt "${PRINT_LIMIT}" ]]; then
  echo "ci-tool-tests.sh: CI_TOOL_TESTS_PRINT_LIMIT must be 1 to ${PRINT_LIMIT} bytes, got '${print_limit}'." >&2
  exit 2
fi
shopt -s nullglob
tests=("${dir}"/test/*.test.mjs)
total="${#tests[@]}"
if [[ "${total}" -eq 0 ]]; then
  echo "::error::No test files match ${dir}/test/*.test.mjs, so nothing was checked." >&2
  exit 1
fi
kit_lib="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)/templates/verification-kit/lib"
# Preloaded into every test file, so no fixture repository runs git's background clean-up (plan row 1.749).
quiet_git="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)/lib/quietGit.mjs"
for file in "${kit_lib}/afterHooksEnded.mjs" "${kit_lib}/nodeTestCounts.mjs" "${quiet_git}"; do
  if [[ ! -f "${file}" ]]; then
    echo "::error::${file} is missing, so ${dir} was not run." >&2
    exit 1
  fi
done
if ! node --test-reporter=tap --test-reporter-destination=/dev/null -e 0 >/dev/null 2>&1; then
  echo "::error::Node $(node --version 2>&1 | head -1) does not take --test-reporter-destination, so ${dir} was not run." >&2
  exit 1
fi
cores="$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null)"
[[ "${cores}" =~ ^[1-9][0-9]*$ ]] || cores=2

# Every process under $1 or in its process group, whichever group it moved to.
tree_of() {
  ps -A -o pid=,ppid=,pgid= | awk -v root="$1" '
    { pid[NR] = $1; parent[NR] = $2; if ($1 == root || $3 == root) hit[$1] = 1 }
    END {
      do { grew = 0; for (i = 1; i <= NR; i++) if (!(pid[i] in hit) && (parent[i] in hit)) { hit[pid[i]] = 1; grew = 1 } } while (grew)
      for (i = 1; i <= NR; i++) if (pid[i] in hit) print pid[i]
    }'
}
# Freeze the tree before killing it, and look again until nothing new shows, so no child started in between is missed.
kill_tree() {
  local tree="" seen="none"
  while [[ "${tree}" != "${seen}" ]]; do
    seen="${tree}"
    # shellcheck disable=SC2086 # one argument a pid
    kill -STOP -- "-$1" ${tree} 2>/dev/null
    tree="$(tree_of "$1")"
  done
  # shellcheck disable=SC2086
  kill -KILL -- "-$1" ${tree} 2>/dev/null
}

# Removes a folder this run made, a folder a test left locked included. Folders only: a file may be a hard link to
# one outside, and a symlink is not followed.
remove_tree() {
  rm -rf "$1" 2>/dev/null && return 0
  find "$1" -type d -exec chmod u+rwx {} \; 2>/dev/null
  rm -rf "$1"
}
# Has file $1 printed over the limit?
loud() {
  local n
  n="$(wc -c "${work}/$1.log" "${work}/$1.tap" 2>/dev/null | awk '$2 != "total" { n += $1 } END { print n + 0 }')"
  [[ "${n}" -gt "${print_limit}" ]]
}
# Keeps the end of what a loud file printed, where the failure is, and gives the disk back now.
cut_loud() {
  local out end
  for out in "${work}/$1.log" "${work}/$1.tap"; do
    [[ -f "${out}" ]] || continue
    end="$(tail -c 65536 "${out}" | tr -d '\0')" # held in memory: a full disk has no room for a second file
    printf '%s\n' "${end}" >"${out}"
  done
  echo "::error::${dir}: ${tests[$1]} printed over ${print_limit} bytes" >&2
}
# Names what file $1 left in its TMPDIR, then removes the folder.
clear_tmp() {
  local left n
  left="$(ls -A "${work}/$1" 2>/dev/null)" || left="(a folder that can't be read)"
  if [[ -n "${left}" ]]; then
    n="$(wc -l <<<"${left}")"
    echo "${tests[$1]}: left $((n)) in its temporary folder, now removed: $(head -5 <<<"${left}" | tr '\r\n' '  ')"
  fi
  remove_tree "${work}/$1" || echo "::warning::${dir}: ${tests[$1]}: its temporary folder is not removed yet"
}

# Short names: a Unix socket's path stops at 104 characters on macOS. The real path (/private/var there): a test that
# compares against what a child prints would otherwise meet both spellings. A bare `mktemp -d` ignores TMPDIR on macOS.
work="$(mktemp -d "${TMPDIR:-/tmp}/ct.XXXXXX")" && work="$(cd "${work}" && pwd -P)" || exit 1
running=() # indexes into tests, of the files running now
pids=(); began=(); took=(); status=()
finish() {
  local i pid
  trap '' PIPE # a reader that has gone must not end this before the files are killed and the folder removed
  for i in ${running[@]+"${running[@]}"}; do
    echo "::error::${dir}: stopped while ${tests[i]} was running ($((SECONDS - began[i])) s)" >&2
  done
  for pid in $(jobs -rp); do kill_tree "${pid}"; done
  remove_tree "${work}" || echo "::warning::${dir}: could not remove ${work}" >&2
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
trap 'exit 141' PIPE

# The helper the test files import (scripts/lib/tempDir.mjs) stands aside: this run removes what they make.
export TEST_TMP_OWNED=1
# The tests run workflow steps' own scripts, which call a bare `mktemp`.
if [[ "$(uname)" == Darwin ]]; then
  mkdir "${work}/bin" || exit 1
  cat >"${work}/bin/mktemp" <<'SHIM'
#!/bin/sh
case "$*" in '' | -d) [ -z "${TMPDIR:-}" ] || exec /usr/bin/mktemp "$@" "${TMPDIR%/}/tmp.XXXXXXXXXX" ;; esac
exec /usr/bin/mktemp "$@"
SHIM
  chmod +x "${work}/bin/mktemp" || exit 1
  PATH="${work}/bin:${PATH}"
fi
# The git preload as a URL, then the 2 kit files as URLs that end in where to write, short of a file's own name. Built by Node: a forked child is told
# by this URL, so it has to be spelled as Node spells it, whatever the paths hold.
{ read -r quiet_url && read -r hooks_ended && read -r failures; } < <(node -e '
  const [, work, quiet, ...files] = process.argv
  const { pathToFileURL } = require("node:url")
  console.log(pathToFileURL(quiet).href)
  for (const file of files) {
    const url = pathToFileURL(file)
    url.searchParams.set("report", `${work}/`)
    console.log(url.href)
  }' "${work}" "${quiet_git}" "${kit_lib}/afterHooksEnded.mjs" "${kit_lib}/nodeTestCounts.mjs")
if [[ -z "${quiet_url:-}" || -z "${hooks_ended:-}" || -z "${failures:-}" ]]; then
  echo "::error::Node gave no URL for the files to preload, so ${dir} was not run." >&2
  exit 1
fi
next=0; looked=0
while [[ "${next}" -lt "${total}" || "${#running[@]}" -gt 0 ]]; do
  while [[ "${next}" -lt "${total}" && "${#running[@]}" -lt "${cores}" ]]; do
    mkdir "${work}/${next}" || exit 1
    set -m # this job leads its own process group, so one signal reaches what it started
    TMPDIR="${work}/${next}" RUN_NODE_TESTS_FILE=true \
      node --import="${quiet_url}" --import="${hooks_ended}${next}.said" --test-reporter=tap --test-reporter-destination="${work}/${next}.tap" \
      --test-reporter="${failures}${next}.said" --test-reporter-destination=stderr "${tests[next]}" \
      >"${work}/${next}.log" 2>&1 </dev/null &
    set +m
    pids[next]=$!; began[next]="${SECONDS}"; running+=("${next}")
    next=$((next + 1))
  done
  sleep 0.1
  alive=" $(jobs -rp | tr '\n' ' ') "
  still=()
  # The sizes are read once a second, not on each turn.
  look=$((SECONDS != looked)); looked="${SECONDS}"
  for i in "${running[@]}"; do
    took[i]=$((SECONDS - began[i]))
    # Ended only when the shell and the system both say so: one empty answer from `jobs` ends no honest file, and
    # a file that was stopped, not ended, stays here until its limit.
    if [[ "${alive}" != *" ${pids[i]} "* ]] && ! kill -0 "${pids[i]}" 2>/dev/null; then
      wait "${pids[i]}" 2>/dev/null
      status[i]=$?
      kill -KILL -- "-${pids[i]}" 2>/dev/null # what it left running in its group
      if loud "${i}"; then status[i]=loud; cut_loud "${i}"; fi # it may have ended between 2 looks
      clear_tmp "${i}"
    elif [[ "${look}" -eq 1 ]] && loud "${i}"; then
      kill_tree "${pids[i]}"
      status[i]=loud
      cut_loud "${i}"
      clear_tmp "${i}"
    elif [[ "${took[i]}" -ge "${limit}" ]]; then
      kill_tree "${pids[i]}"
      status[i]=limit
      # Said now, so a job that ends before the suite does still names it.
      echo "::error::${dir}: ${tests[i]} was still running at its limit of ${limit} s, so it was killed" >&2
      clear_tmp "${i}"
    else
      still+=("${i}")
    fi
  done
  running=(${still[@]+"${still[@]}"})
done

passed=0; failed=0; skipped=0; cancelled=0; todo=0; slowest=0
problems=(); bad=()
for i in "${!tests[@]}"; do
  file="${tests[i]}"; before="${#problems[@]}"
  [[ "${took[i]}" -le "${took[slowest]}" ]] || slowest="${i}"
  # x counts the `not ok` lines. An error's detail sits between `---` and `...` at one indent, and is passed over.
  read -r t p f s c d x < <(awk '
    detail != "" { if ($0 == detail) detail = ""; next }
    /^ *---$/ { detail = $0; sub(/---$/, "...", detail); next }
    /^ *not ok [0-9]+/ { x++ }
    /^# (tests|pass|fail|skipped|cancelled|todo) [0-9]+$/ { n[$2] = $3 }
    function of(k) { return (k in n) ? n[k] : "?" }
    END { print of("tests"), of("pass"), of("fail"), of("skipped"), of("cancelled"), of("todo"), x + 0 }' "${work}/${i}.tap" 2>/dev/null || echo "? ? ? ? ? ? ?")
  # What the kit's 2 files said. The first line is this file's own; any other process is a forked child or a worker.
  # others counts those that used node:test, left the processes that left a forked child running.
  read -r ended others left < <(awk '
    NR == 1 { me = $0; sub(/"loaded".*/, "", me) }
    { mine = me != "" && index($0, me) == 1 }
    mine && /"hooksEnded":/ { ended = /"hooksEnded":true/ }
    !mine && /"tests":true/ { others++ }
    /"left":\[/ { left++ }
    END { print ended + 0, others + 0, left + 0 }' "${work}/${i}.said" 2>/dev/null || echo "0 0 0")
  if [[ "${status[i]}" != limit && "${status[i]}" != loud ]]; then
    [[ "${others}" -eq 0 ]] || problems+=("${file}: ${others} forked children or workers used node:test and wrote over its report: start each with execArgv: [] and check its exit code")
    [[ "${left}" -eq 0 ]] || problems+=("${file}: a forked child was still running when the file ended, so its tests could fail unseen: wait for it")
  fi
  if [[ "${status[i]}" == limit ]]; then
    problems+=("${file} did not finish")
  elif [[ "${status[i]}" == loud ]]; then
    problems+=("${file} printed over ${print_limit} bytes")
  elif [[ "${t}${p}${f}${s}${c}${d}" == *\?* ]]; then
    problems+=("${file}: the TAP summary is missing a count, so it ran no test or quit partway (exit ${status[i]})")
  else
    passed=$((passed + p)); failed=$((failed + f)); skipped=$((skipped + s)); cancelled=$((cancelled + c)); todo=$((todo + d))
    [[ "${t}" -gt 0 ]] || problems+=("${file} ran no test")
    [[ "${status[i]}" -eq 0 ]] || problems+=("${file}: node exited ${status[i]}")
    if [[ "${x}" -gt 0 ]]; then
      # A failed test has its own count and message.
      [[ $((f + c + d)) -gt 0 ]] || problems+=("${file}: a hook or a describe failed outside any test, so no count shows it")
    elif [[ "${ended}" -ne 1 ]]; then
      problems+=("${file}: a top-level after hook never ended, or a before hook added late")
    fi
    [[ "${f}" -eq 0 && "${c}" -eq 0 && "${d}" -eq 0 ]] || bad+=("${i}")
  fi
  if [[ "${#problems[@]}" -gt "${before}" && " ${bad[*]-} " != *" ${i} "* ]]; then bad+=("${i}"); fi
done
echo "${dir}: ${total} files, ${passed} passed, ${failed} failed, ${skipped} skipped, ${cancelled} cancelled, ${todo} todo (floor ${floor}, skipped ${want_skipped}); slowest ${tests[slowest]} ${took[slowest]} s, limit ${limit} s"

[[ "${failed}" -eq 0 ]] || problems+=("${failed} tests failed")
[[ "${cancelled}" -eq 0 ]] || problems+=("${cancelled} tests were cancelled")
[[ "${todo}" -eq 0 ]] || problems+=("${todo} tests are marked todo")
[[ "${passed}" -ge "${floor}" ]] || problems+=("only ${passed} passed, at least ${floor} expected")
[[ "${skipped}" == "${want_skipped}" ]] || problems+=("${skipped} skipped, exactly ${want_skipped} expected (the macOS-only tests)")

if [[ "${#problems[@]}" -gt 0 ]]; then
  # The failing tests' own detail (error, expected, actual), so a red run is readable from its log.
  for i in ${bad[@]+"${bad[@]}"}; do
    echo "--- ${tests[i]}" >&2
    # An error outside any test (while loading, or after the tests ended) is only a comment in the report.
    grep -E '^ *not ok|^ *# (Error|Warning): ' "${work}/${i}.tap" >&2 2>/dev/null
    grep -E -A 18 '^ *not ok' "${work}/${i}.tap" 2>/dev/null | head -150 >&2
    tail -c 65536 "${work}/${i}.log" | tail -n 40 >&2
  done
  for p in "${problems[@]}"; do echo "::error::${dir}: ${p}" >&2; done
  exit 1
fi
echo "${dir}: ${passed} passed."
