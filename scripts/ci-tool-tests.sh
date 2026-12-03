#!/usr/bin/env bash
# CI's run of a local tool's own test suite (plan row 1.217): ship-bot's and capacity's.
#
#   scripts/ci-tool-tests.sh <suite dir> <floor> <skipped>
#
# <suite dir> holds test/*.test.mjs. <floor> is the fewest passing tests that proves the suite ran
# (a positive number, set about 5% under the count the runner reported). <skipped> is the exact number of tests the suite
# skips on this runner (the macOS-only ones, skipped by name inside the test files). A skip count that
# moves either way is an error: a test skipped for a new reason, or a skip that stopped skipping, is a
# decision a person makes, never a silent change.
#
# Counts come from node:test's own TAP summary (`# pass`, `# fail`, `# skipped`), never a grep of
# `ok` lines. The glob is expanded here because `node --test <directory>` on Node 22 reads it as a file.
# Fails closed: no test file, no summary, a failure, a cancelled or todo test, a low pass count, a moved skip count.
set -uo pipefail

dir="${1:-}"; floor="${2:-}"; want_skipped="${3:-}"
if [[ -z "${dir}" || ! "${floor}" =~ ^[1-9][0-9]*$ || ! "${want_skipped}" =~ ^[0-9]+$ ]]; then
  echo "usage: ci-tool-tests.sh <suite dir> <floor> <skipped>" >&2
  exit 2
fi
shopt -s nullglob
tests=("${dir}"/test/*.test.mjs)
if [[ "${#tests[@]}" -eq 0 ]]; then
  echo "::error::No test files match ${dir}/test/*.test.mjs, so nothing was checked." >&2
  exit 1
fi

status=0
report="$(node --test --test-reporter=tap "${tests[@]}" 2>&1)" || status=$?
summary() { grep -E "^# $1 [0-9]+$" <<<"${report}" | awk '{print $3}' | tail -1; }
passed="$(summary pass)"; failed="$(summary fail)"; skipped="$(summary skipped)"
cancelled="$(summary cancelled)"; todo="$(summary todo)"
echo "${dir}: ${#tests[@]} files, ${passed:-?} passed, ${failed:-?} failed, ${skipped:-?} skipped, ${cancelled:-?} cancelled, ${todo:-?} todo (floor ${floor}, skipped ${want_skipped}, exit ${status})"

problems=()
[[ -n "${passed}" && -n "${failed}" && -n "${skipped}" && -n "${cancelled}" && -n "${todo}" ]] || problems+=("the TAP summary is missing a count, so nothing can be trusted")
[[ "${status}" -eq 0 ]] || problems+=("node --test exited ${status}")
[[ "${failed:-1}" == "0" ]] || problems+=("${failed:-?} tests failed")
[[ "${cancelled:-1}" == "0" ]] || problems+=("${cancelled:-?} tests were cancelled")
[[ "${todo:-1}" == "0" ]] || problems+=("${todo:-?} tests are marked todo")
[[ "${passed:-0}" -ge "${floor}" ]] || problems+=("only ${passed:-0} passed, at least ${floor} expected")
[[ "${skipped:-x}" == "${want_skipped}" ]] || problems+=("${skipped:-?} skipped, exactly ${want_skipped} expected (the macOS-only tests)")

if [[ "${#problems[@]}" -gt 0 ]]; then
  grep -E '^not ok|^    not ok|^# (tests|pass|fail|skipped)' <<<"${report}" >&2 || true
  # The failing tests' own detail (error, expected, actual), so a red run is readable from its log.
  grep -E -A 18 '^ *not ok' <<<"${report}" | head -150 >&2 || true
  for p in "${problems[@]}"; do echo "::error::${dir}: ${p}" >&2; done
  exit 1
fi
echo "${dir}: ${passed} passed."
