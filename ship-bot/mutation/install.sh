#!/usr/bin/env bash
# Schedule the weekly mutation run on the Mac (plan row 1.784): Saturdays 23:00 local, so the
# 240-minute budget ends before the 03:00 backup. Safe to run again. --uninstall removes the job.
# It runs nightly.mjs from its own clone of main, which each run moves to origin/main for the next.
# LAUNCHCTL and MUTATION_REPO_URL exist so the test can fake launchd and the remote.
set -euo pipefail

LABEL="net.gorfed.ship-bot-mutation"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STATE="${HOME}/.ship-bot/mutation"
SRC="${STATE}/src"
PLIST="${HOME}/Library/LaunchAgents/${LABEL}.plist"
DOMAIN="gui/$(id -u)"

# shellcheck source=../launchd-load.sh
source "${HERE}/../launchd-load.sh"

if [[ "${1:-}" == "--uninstall" ]]; then
  unload
  rm -f "${PLIST}"
  echo "Removed ${LABEL}. ${STATE} was left in place."
  exit 0
fi

NODE_BIN="$(command -v node)"
URL="${MUTATION_REPO_URL:-$(git -C "${HERE}" remote get-url origin)}"
mkdir -p "${STATE}" "${HOME}/Library/LaunchAgents"
[[ -d "${SRC}/.git" ]] || git clone --quiet --depth 1 "${URL}" "${SRC}"
git -C "${SRC}" fetch --quiet --depth 1 origin main
git -C "${SRC}" reset --quiet --hard FETCH_HEAD
test -f "${SRC}/ship-bot/mutation/nightly.mjs"

xml() { sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' <<<"$1"; }

cat >"${PLIST}.tmp" <<PLISTEND
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml "${NODE_BIN}")</string>
    <string>$(xml "${SRC}/ship-bot/mutation/nightly.mjs")</string>
    <string>--notify</string>
  </array>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Weekday</key>
    <integer>6</integer>
    <key>Hour</key>
    <integer>23</integer>
    <key>Minute</key>
    <integer>0</integer>
  </dict>
  <key>Nice</key>
  <integer>10</integer>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$(xml "${PATH}")</string>
    <key>HOME</key>
    <string>$(xml "${HOME}")</string>
  </dict>
  <key>StandardOutPath</key>
  <string>$(xml "${STATE}/run.txt")</string>
  <key>StandardErrorPath</key>
  <string>$(xml "${STATE}/run.txt")</string>
</dict>
</plist>
PLISTEND
mv "${PLIST}.tmp" "${PLIST}"

load_agent
echo "Loaded ${LABEL}: Saturdays 23:00, output in ${STATE}/run.txt."
