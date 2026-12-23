#!/usr/bin/env bash
# Run the capacity tests and require that enough ran (a skipped suite exits 0).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# The Node the installer would pick (scripts/lib/resolve-node.sh), not whatever `node` is first on PATH.
# shellcheck source=../scripts/lib/resolve-node.sh
source "${HERE}/../scripts/lib/resolve-node.sh"
NODE_BIN="$(resolve_node)" || { echo "capacity/check.sh: no usable Node." >&2; exit 1; }
MIN_TESTS=148
# One TMPDIR for the whole run, removed on every way out but SIGKILL (plan row 1.668). The real path, and a short
# name: a Unix socket's path stops at 104 characters on macOS.
run_tmp="$(mktemp -d "${TMPDIR:-/tmp}/sc.XXXXXX")"
run_tmp="$(cd "${run_tmp}" && pwd -P)"
# chmod for a folder a test left locked.
clear_run_tmp() {
  rm -rf "${run_tmp}" 2>/dev/null && return 0
  chmod -R u+rwX "${run_tmp}" 2>/dev/null
  rm -rf "${run_tmp}" || echo "capacity/check.sh: could not remove ${run_tmp}" >&2
}
trap clear_run_tmp EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
export TMPDIR="${run_tmp}"
status=0
report="$("${NODE_BIN}" --test --test-reporter=tap "${HERE}"/test/*.test.mjs 2>&1)" || status=$?
passed="$(grep -E '^# pass [0-9]+$' <<<"${report}" | awk '{print $3}' | tail -1)"
failed="$(grep -E '^# fail [0-9]+$' <<<"${report}" | awk '{print $3}' | tail -1)"
if [[ "${status}" -ne 0 || "${failed:-1}" != "0" || "${passed:-0}" -lt "${MIN_TESTS}" ]]; then
  echo "capacity/check.sh: failed (exit ${status}, ${passed:-0} passed, ${failed:-?} failed, ${MIN_TESTS} expected)." >&2
  exit 1
fi
echo "capacity/check.sh: ${passed} tests passed."
