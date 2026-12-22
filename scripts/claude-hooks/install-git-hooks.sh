#!/usr/bin/env bash
# Install the public-push guard as a global git pre-push hook (plan row 1.30g).
#   bash install-git-hooks.sh [<.github clone>]
# With no argument the clone is the one this script sits in, whatever folder it is run from (row 1.633).
# Copies the files from origin/main (never a working tree), refreshes the private list from gh,
# then sets the global core.hooksPath. Environment: GIT_HOOKS_DIR (default ~/.claude/git-hooks),
# INSTALL_REV (default origin/main), AUDIT_ROOT (default ~/Developer/gorfednet), NODE_BIN (see
# scripts/lib/resolve-node.sh). Every file goes in through a temp file and a rename, so a failed
# install leaves the hooks that were there.
set -euo pipefail
here=$(CDPATH="" cd -- "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd -P) || here=/
src=${1:-$(git -C "$here" rev-parse --show-toplevel 2>/dev/null || true)}
if [ -z "${1:-}" ] && [ ! -f "$src/scripts/claude-hooks/install-git-hooks.sh" ]; then
  echo "install-git-hooks.sh: this copy is not in a .github checkout. Nothing was installed. Run the one that is:" >&2
  echo "  cd \"${AUDIT_ROOT:-$HOME/Developer/gorfednet}/gorfednet.github\" && bash scripts/claude-hooks/install-git-hooks.sh" >&2
  exit 1
fi
dest=${GIT_HOOKS_DIR:-$HOME/.claude/git-hooks}
rev=${INSTALL_REV:-origin/main}
# Bounded and retried through this repository's git-net (row 1.511) when it has one.
net="$here/../lib/git-net"
[ -x "$net" ] || net=git
[ "$rev" = origin/main ] && "$net" -C "$src" fetch -q origin main
current=$(git config --global --get core.hooksPath || true)
if [ -n "$current" ] && [ "$current" != "$dest" ]; then
  echo "core.hooksPath is already $current. Move its hooks into $dest, or unset it, then run this again." >&2
  exit 1
fi
mkdir -p "$dest"
tmp=$(mktemp -d "$dest/.install.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
# The Node the other installers would pick, not whatever `node` is first on PATH.
git -C "$src" show "$rev:scripts/lib/resolve-node.sh" > "$tmp/resolve-node.sh"
# shellcheck disable=SC1091
source "$tmp/resolve-node.sh"
NODE_BIN="$(resolve_node)" || { echo "install-git-hooks.sh: no usable Node. Nothing was installed." >&2; exit 1; }
# Fetch everything first, then move it in: a failure above leaves the installed hooks alone.
for f in scripts/claude-hooks/public-push-guard.mjs scripts/privacy-guard.mjs; do
  git -C "$src" show "$rev:$f" > "$tmp/$(basename "$f")"
done
# The fleet list: its public sites count as said in every repository the hook guards.
git -C "$src" show "$rev:fleet.json" > "$tmp/fleet.json"
git -C "$src" show "$rev:scripts/claude-hooks/git-hooks/hook" > "$tmp/hook"
chmod +x "$tmp/hook"
# The guard reaches the remote through it (row 1.511).
git -C "$src" show "$rev:scripts/lib/git-net" > "$tmp/git-net"
chmod +x "$tmp/git-net"
printf '%s\n' "$NODE_BIN" > "$tmp/node-path"
# Where --add-address looks for the clones whose commits it compares (row 1.633).
audit_root=${AUDIT_ROOT:-$HOME/Developer/gorfednet}
case "$audit_root" in /*) ;; *) audit_root="$PWD/$audit_root" ;; esac
printf '%s\n' "$audit_root" > "$tmp/audit-root"
# The private address list (row 1.502), made once and never overwritten: the installed guard refuses every push without it.
if [ ! -e "$dest/private-addresses.txt" ]; then
  (umask 077 && echo '# Mail addresses that may appear in no repository, as salted hashes. Never the address that signs commits.' > "$tmp/private-addresses.txt")
  mv -f "$tmp/private-addresses.txt" "$dest/private-addresses.txt"
fi
for f in public-push-guard.mjs privacy-guard.mjs fleet.json hook git-net node-path audit-root; do
  mv -f "$tmp/$f" "$dest/$f"
done
# Every client and receive-side hook name is linked: a global core.hooksPath hides every repository's .git/hooks, so a
# name left out stops running in any clone, including clones outside AUDIT_ROOT and hooks added after the install. The
# dispatcher leaves at once when the repository has no hook of that name. Two names are the exception because they fire
# on nearly every git command (reference-transaction on each ref update, post-index-change on each index write), which
# made git-heavy suites several times slower for nothing: they are linked only when a clone under AUDIT_ROOT has one.
# Never linked: push-to-checkout (it would replace git's own working-tree update), proc-receive (a two-way protocol)
# and fsmonitor-watchman (git expects its output). `git help hooks` lists the names.
root=${AUDIT_ROOT:-$HOME/Developer/gorfednet}
has_hook() {
  for d in "$root"/*/; do
    c=$(git -C "$d" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || continue
    [ -x "$c/hooks/$1" ] && return 0
  done
  return 1
}
for h in applypatch-msg pre-applypatch post-applypatch pre-commit pre-merge-commit prepare-commit-msg commit-msg post-commit pre-rebase post-checkout post-merge pre-push pre-auto-gc post-rewrite post-index-change reference-transaction sendemail-validate p4-changelist p4-prepare-changelist p4-post-changelist p4-pre-submit pre-receive update post-receive post-update; do
  case "$h" in post-index-change | reference-transaction) always=0 ;; *) always=1 ;; esac
  if [ "$always" = 1 ] || has_hook "$h"; then
    ln -sf hook "$dest/$h"
  elif [ -L "$dest/$h" ]; then
    rm -f "$dest/$h" # linked by an earlier install, and nothing needs it now
  fi
done
if ! PUBLIC_PUSH_GUARD_LIST="$dest/private-repos.txt" "$NODE_BIN" "$dest/public-push-guard.mjs" --refresh; then
  echo "gh could not list the private repositories, so the guard has no list. Fix gh, then run this again." >&2
  exit 1
fi
git config --global core.hooksPath "$dest"
echo "Installed in $dest. A clone with its own core.hooksPath (husky and the like) skips it; those are:"
for d in "$root"/*/; do
  p=$(git -C "$d" config --local --get core.hooksPath 2>/dev/null) && echo "$(git -C "$d" rev-parse --path-format=absolute --git-common-dir) $p"
  true # a clone with no hooksPath of its own is not an error
done | sort -u
