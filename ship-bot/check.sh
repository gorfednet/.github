#!/usr/bin/env bash
# The ship bot's own gate: run its test suite and require that it passed and
# that enough tests actually ran. install.sh refuses to install without it;
# this is the bot's CI, run on the Mac, costing no GitHub Actions minutes.
#
#   ship-bot/check.sh            exit 0 only when every test passed and at least MIN_TESTS ran
#
# Count what ran, not just the exit code: a glob that matches nothing exits 0
# having proven nothing. The glob is expanded here because `node --test
# <directory>` on Node 22 treats the directory as a file.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# The Node the installer would pick (scripts/lib/resolve-node.sh), not whatever `node` is first on PATH.
# shellcheck source=../scripts/lib/resolve-node.sh
source "${HERE}/../scripts/lib/resolve-node.sh"
NODE_BIN="$(resolve_node)" || { echo "check.sh: no usable Node." >&2; exit 1; }
MIN_TESTS=1180

tests=("${HERE}"/test/*.test.mjs)
if [[ ! -f "${tests[0]}" ]]; then
  echo "check.sh: no test files under ${HERE}/test." >&2
  exit 1
fi
# One TMPDIR for the whole run, removed on every way out but SIGKILL (plan row 1.668). The real path, and a short
# name: a Unix socket's path stops at 104 characters on macOS.
run_tmp="$(mktemp -d "${TMPDIR:-/tmp}/sc.XXXXXX")"
run_tmp="$(cd "${run_tmp}" && pwd -P)"
# chmod for a folder a test left locked: folders only, as a file may be a hard link to one outside.
clear_run_tmp() {
  rm -rf "${run_tmp}" 2>/dev/null && return 0
  find "${run_tmp}" -type d -exec chmod u+rwx {} \; 2>/dev/null || true # set -e holds inside a trap too
  rm -rf "${run_tmp}" || echo "check.sh: could not remove ${run_tmp}" >&2
}
trap clear_run_tmp EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
trap 'exit 141' PIPE # a closed reader still runs the EXIT trap
export TMPDIR="${run_tmp}"
# scripts/lib/tempDir.mjs stands aside: this run removes what the tests make.
export TEST_TMP_OWNED=1
status=0
# No git in a fixture runs its background clean-up (plan row 1.749).
report="$("${NODE_BIN}" --import="${HERE}/../scripts/lib/quietGit.mjs" --test --test-reporter=tap "${tests[@]}" 2>&1)" || status=$?
passed="$(grep -E '^# pass [0-9]+$' <<<"${report}" | awk '{print $3}' | tail -1)"
failed="$(grep -E '^# fail [0-9]+$' <<<"${report}" | awk '{print $3}' | tail -1)"
if [[ "${status}" -ne 0 || "${failed:-1}" != "0" || "${passed:-0}" -lt "${MIN_TESTS}" ]]; then
  grep -E '^not ok|^    not ok|^# (tests|pass|fail)' <<<"${report}" >&2 || true
  echo "check.sh: the ship bot's tests did not pass (exit ${status}, ${passed:-0} passed, ${failed:-?} failed, at least ${MIN_TESTS} expected)." >&2
  exit 1
fi
echo "check.sh: ${passed} tests passed."
