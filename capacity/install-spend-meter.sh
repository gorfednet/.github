#!/usr/bin/env bash
# Install (or remove) the hosted Actions spend meter as a LaunchAgent: every 4 hours (plan row 1.863).
#   capacity/install-spend-meter.sh              install or update
#   capacity/install-spend-meter.sh --uninstall  turn it off and remove it; the private files stay
# install.sh's pattern. The copy keeps the repository's folders, so its imports are the same in both places.
set -euo pipefail
LABEL="net.gorfed.actions-spend"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "${HERE}/.." && pwd)"
HOME_DIR="${HOME}/.desk"
APP_DIR="${HOME_DIR}/actions-spend-app"
DATA_DIR="${HOME_DIR}/actions-spend"
PLIST="${HOME}/Library/LaunchAgents/${LABEL}.plist"
DOMAIN="gui/$(id -u)"
[[ "$(uname -s)" == "Darwin" ]] || { echo "install-spend-meter.sh: macOS only." >&2; exit 1; }
if [[ "${1:-}" == "--uninstall" ]]; then
  launchctl bootout "${DOMAIN}/${LABEL}" 2>/dev/null || true
  rm -f "${PLIST}"
  echo "Removed ${LABEL}. The cap, memo and last reading in ${DATA_DIR} are kept."; exit 0
fi
[[ $# -eq 0 ]] || { echo "usage: install-spend-meter.sh [--uninstall]" >&2; exit 2; }
# Install only from the .github clone's gates-main worktree, detached at origin/main (install.sh says why).
# SPEND_METER_INSTALL_ANY_CHECKOUT=1 skips the check.
require_gates_main() {
  local top
  top=$(git -C "$1" rev-parse --show-toplevel 2>/dev/null || true)
  case "$top" in
    */.claude/worktrees/gates-main) ;;
    *) echo "install-spend-meter.sh: install from <.github clone>/.claude/worktrees/gates-main (detached at origin/main, advanced by ship-bot), not ${top:-$1}" >&2; exit 1 ;;
  esac
  if git -C "$1" symbolic-ref -q HEAD >/dev/null || [ "$(git -C "$1" rev-parse HEAD)" != "$(git -C "$1" rev-parse --verify -q refs/remotes/origin/main)" ]; then
    echo "install-spend-meter.sh: $top must be detached at origin/main; run git -C $top fetch origin && git -C $top checkout --detach origin/main" >&2; exit 1
  fi
  if [ -n "$(git -C "$1" status --porcelain --untracked-files=no)" ]; then
    echo "install-spend-meter.sh: $top has changed tracked files; it must match origin/main exactly" >&2; exit 1
  fi
}
[[ "${SPEND_METER_INSTALL_ANY_CHECKOUT:-0}" == "1" ]] || require_gates_main "${HERE}"
# shellcheck source=../scripts/lib/resolve-node.sh
source "${HERE}/../scripts/lib/resolve-node.sh"
NODE_BIN="$(resolve_node)" || { echo "install-spend-meter.sh: no usable Node. Nothing was installed." >&2; exit 1; }
# The billing read needs gh, which launchd's bare PATH lacks.
# shellcheck source=launchd-path.sh
source "${HERE}/launchd-path.sh"
LAUNCHD_PATH="$(capacity_launchd_path)" || exit 1
# Its tests must pass on the Node it will run on, and enough must run (a skipped suite exits 0).
MIN_TESTS=65
status=0
report="$("${NODE_BIN}" --test --test-reporter=tap "${ROOT}/test/actionsSpend.test.mjs" 2>&1)" || status=$?
passed="$(grep -E '^# pass [0-9]+$' <<<"${report}" | awk '{print $3}' | tail -1)"
failed="$(grep -E '^# fail [0-9]+$' <<<"${report}" | awk '{print $3}' | tail -1)"
if [[ "${status}" -ne 0 || "${failed:-1}" != "0" || "${passed:-0}" -lt "${MIN_TESTS}" ]]; then
  echo "install-spend-meter.sh: tests failed (exit ${status}, ${passed:-0} passed, ${failed:-?} failed, ${MIN_TESTS} expected). Nothing was installed." >&2; exit 1
fi
mkdir -p "${HOME_DIR}/logs" "${HOME}/Library/LaunchAgents"
# The cap, the memo and the reading are the owner's only.
mkdir -p "${DATA_DIR}"
chmod 700 "${DATA_DIR}"
for f in scripts/actions-spend-meter.mjs scripts/lib/actionsSpend.mjs scripts/lib/isMain.mjs capacity/capacity.mjs capacity/pool.mjs ship-bot/lib/heartbeat.mjs; do
  mkdir -p "${APP_DIR}/$(dirname "${f}")"
  cp "${ROOT}/${f}" "${APP_DIR}/${f}"
done
# The Node the tests passed on, beside the app; the installed-tools row flags a different one (plan row 1.22a).
"${NODE_BIN}" --version >"${APP_DIR}.node-version"
xml() { sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' <<<"$1"; }
# Clock times, not an interval: launchd runs a missed time when the Mac wakes, and drops a missed interval.
times=""
for h in 0 4 8 12 16 20; do times+="<dict><key>Hour</key><integer>${h}</integer><key>Minute</key><integer>25</integer></dict>"; done
cat >"${PLIST}.tmp" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>$(xml "${NODE_BIN}")</string><string>$(xml "${APP_DIR}/scripts/actions-spend-meter.mjs")</string></array>
  <key>StartCalendarInterval</key>
  <array>${times}</array>
  <key>RunAtLoad</key><true/>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>$(xml "${LAUNCHD_PATH}")</string><key>HOME</key><string>$(xml "${HOME}")</string></dict>
  <key>StandardOutPath</key><string>$(xml "${HOME_DIR}/logs/actions-spend.log")</string>
  <key>StandardErrorPath</key><string>$(xml "${HOME_DIR}/logs/actions-spend.log")</string>
</dict>
</plist>
EOF
plutil -lint "${PLIST}.tmp" >/dev/null
mv "${PLIST}.tmp" "${PLIST}"
# Unload only now: a failed test or a bad plist above leaves the running agent alone.
launchctl bootout "${DOMAIN}/${LABEL}" 2>/dev/null || true
launchctl bootstrap "${DOMAIN}" "${PLIST}"
echo "Loaded ${LABEL}: every 4 hours, last reading in ${DATA_DIR}/reading.json."
[[ -f "${DATA_DIR}/cap.json" ]] || echo "No ${DATA_DIR}/cap.json yet: the meter reads unknown until it holds the cap."
