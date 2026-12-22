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
# file that exits non-zero or passes its limit, a failure, a cancelled or todo test, a low pass count, a moved
# skip count.
set -uo pipefail

# Seconds one file may take, about 3 times the slowest measured on 22 December 2026: 78 s on the hosted runner,
# 280 s on a busy Mac.
FILE_LIMIT=900
[[ "${GITHUB_ACTIONS:-}" != true ]] || FILE_LIMIT=240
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
shopt -s nullglob
tests=("${dir}"/test/*.test.mjs)
total="${#tests[@]}"
if [[ "${total}" -eq 0 ]]; then
  echo "::error::No test files match ${dir}/test/*.test.mjs, so nothing was checked." >&2
  exit 1
fi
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

work="$(mktemp -d)" || exit 1
running=() # indexes into tests, of the files running now
pids=(); began=(); took=(); status=()
finish() {
  local i pid
  for i in ${running[@]+"${running[@]}"}; do
    echo "::error::${dir}: stopped while ${tests[i]} was running ($((SECONDS - began[i])) s)" >&2
  done
  for pid in $(jobs -rp); do kill_tree "${pid}"; done
  rm -rf "${work}"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

next=0
while [[ "${next}" -lt "${total}" || "${#running[@]}" -gt 0 ]]; do
  while [[ "${next}" -lt "${total}" && "${#running[@]}" -lt "${cores}" ]]; do
    set -m # this job leads its own process group, so one signal reaches what it started
    node --test-reporter=tap --test-reporter-destination="${work}/${next}.tap" "${tests[next]}" \
      >"${work}/${next}.log" 2>&1 </dev/null &
    set +m
    pids[next]=$!; began[next]="${SECONDS}"; running+=("${next}")
    next=$((next + 1))
  done
  sleep 0.1
  alive=" $(jobs -rp | tr '\n' ' ') "
  still=()
  for i in "${running[@]}"; do
    took[i]=$((SECONDS - began[i]))
    # Ended only when the shell and the system both say so: one empty answer from `jobs` ends no honest file, and
    # a file that was stopped, not ended, stays here until its limit.
    if [[ "${alive}" != *" ${pids[i]} "* ]] && ! kill -0 "${pids[i]}" 2>/dev/null; then
      wait "${pids[i]}" 2>/dev/null
      status[i]=$?
      kill -KILL -- "-${pids[i]}" 2>/dev/null # what it left running in its group
    elif [[ "${took[i]}" -ge "${limit}" ]]; then
      kill_tree "${pids[i]}"
      status[i]=limit
      # Said now, so a job that ends before the suite does still names it.
      echo "::error::${dir}: ${tests[i]} was still running at its limit of ${limit} s, so it was killed" >&2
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
  read -r t p f s c d < <(awk '/^# (tests|pass|fail|skipped|cancelled|todo) [0-9]+$/ { n[$2] = $3 }
    function of(k) { return (k in n) ? n[k] : "?" }
    END { print of("tests"), of("pass"), of("fail"), of("skipped"), of("cancelled"), of("todo") }' "${work}/${i}.tap" 2>/dev/null || echo "? ? ? ? ? ?")
  if [[ "${status[i]}" == limit ]]; then
    problems+=("${file} did not finish")
  elif [[ "${t}${p}${f}${s}${c}${d}" == *\?* ]]; then
    problems+=("${file}: the TAP summary is missing a count, so it ran no test or quit partway (exit ${status[i]})")
  else
    passed=$((passed + p)); failed=$((failed + f)); skipped=$((skipped + s)); cancelled=$((cancelled + c)); todo=$((todo + d))
    [[ "${t}" -gt 0 ]] || problems+=("${file} ran no test")
    [[ "${status[i]}" -eq 0 ]] || problems+=("${file}: node exited ${status[i]}")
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
    tail -n 40 "${work}/${i}.log" >&2
  done
  for p in "${problems[@]}"; do echo "::error::${dir}: ${p}" >&2; done
  exit 1
fi
echo "${dir}: ${passed} passed."
