#!/usr/bin/env bash
# Add each configured repository's expectedChecks, from the ship bot's config,
# to the branch rule on its default branch. Dry run unless --write is given.
# This is the only script that writes a branch rule; --help lists the flags,
# and lib/protection.mjs does the work.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec node "${HERE}/lib/protection.mjs" "$@"
