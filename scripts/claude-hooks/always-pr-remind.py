#!/usr/bin/env python3
"""Remind the agent to open a GitHub PR after git commit/push so review and PR CI can run.

Claude Code user-level PostToolUse hook on Bash (ported 2026-10-15 from the
Cursor afterShellExecution hook in ~/.cursor/hooks). Fail-open. Does not create
the PR. See ~/.claude/rules/shipping.md.

Plan row 1.471 (part 5): it reads the command's own words, never text inside a
heredoc body, a quoted string or a comment, so a script that only writes a
commit message stays quiet. A `git -C <dir>` commit or push reads the branch of
<dir> (relative to the session's folder, each -C in turn as git does), not the
session's folder.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys

DEFAULT_BRANCHES = {"main", "master"}
VERSION_TAG = re.compile(r"^v\d+(?:\.\d+){2,}$", re.IGNORECASE)
# Command separators outside quotes. `$(` and backticks start a command too.
SEPARATORS = set(";&|()\n`")
# git global options that take the next word as their value.
GIT_OPTS_WITH_VALUE = {"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix"}
HEREDOC_DELIM_END = set(" \t\r;&|()<>\n")
NO_PR_FOUND = re.compile(r"no pull requests? found", re.IGNORECASE)
CD_PREFIX = re.compile(r"^\s*cd\s+([^\s;&]+)\s*&&")


def _skip_heredoc_bodies(command: str, i: int, pending: list[tuple[str, bool]]) -> int:
    """From the start of a line, skip each pending heredoc body through its delimiter line."""
    n = len(command)
    for delim, strip_tabs in pending:
        while i < n:
            end = command.find("\n", i)
            end = n if end < 0 else end
            line = command[i:end]
            i = end + 1
            if (line.lstrip("\t") if strip_tabs else line) == delim:
                break
    return min(i, n)


def _segments(command: str) -> list[list[str]]:
    """Split a shell command into simple commands, each a list of words.

    Quotes join a word and never split one, so a quoted body is one word that is
    never `git`. Heredoc bodies and comments are dropped. An unclosed quote runs
    to the end. This is a reminder's reading of shell, not a parser.
    """
    segments: list[list[str]] = []
    words: list[str] = []
    word: list[str] = []
    in_word = False
    pending: list[tuple[str, bool]] = []
    i, n = 0, len(command)

    def end_word() -> None:
        nonlocal word, in_word
        if in_word:
            words.append("".join(word))
        word, in_word = [], False

    def end_segment() -> None:
        nonlocal words
        end_word()
        if words:
            segments.append(words)
        words = []

    while i < n:
        c = command[i]
        if c == "\\":
            if command[i + 1:i + 2] == "\n":
                i += 2
                continue
            word.append(command[i + 1:i + 2])
            in_word = True
            i += 2
            continue
        if c == "'" or (c == "$" and command[i + 1:i + 2] == "'"):
            start = i + (2 if c == "$" else 1)
            j = start
            while j < n and command[j] != "'":
                j += 2 if (c == "$" and command[j] == "\\") else 1
            word.append(command[start:j])
            in_word = True
            i = j + 1
            continue
        if c == '"':
            j = i + 1
            buf: list[str] = []
            while j < n and command[j] != '"':
                if command[j] == "\\" and j + 1 < n:
                    buf.append(command[j + 1])
                    j += 2
                    continue
                buf.append(command[j])
                j += 1
            word.append("".join(buf))
            in_word = True
            i = j + 1
            continue
        if c == "#" and not in_word:
            while i < n and command[i] != "\n":
                i += 1
            continue
        if command.startswith("<<<", i):
            end_word()
            i += 3
            continue
        if command.startswith("<<", i):
            end_word()
            j = i + 2
            strip_tabs = command[j:j + 1] == "-"
            if strip_tabs:
                j += 1
            while j < n and command[j] in " \t":
                j += 1
            k = j
            while k < n and command[k] not in HEREDOC_DELIM_END:
                k += 1
            delim = re.sub(r"[\"'\\]", "", command[j:k])
            if delim:
                pending.append((delim, strip_tabs))
            i = k
            continue
        if c == "$" and command[i + 1:i + 2] == "(":
            end_segment()
            i += 2
            continue
        if c in SEPARATORS:
            end_segment()
            i += 1
            if c == "\n" and pending:
                i = _skip_heredoc_bodies(command, i, pending)
                pending = []
            continue
        if c in " \t\r":
            end_word()
            i += 1
            continue
        word.append(c)
        in_word = True
        i += 1
    end_segment()
    return segments


def _git_calls(command: str) -> list[tuple[list[str], str, list[str]]]:
    """Each `git ... commit` or `git ... push` in the command's own words.

    Returns (the -C values in order, the subcommand, the words after it).
    """
    calls = []
    for words in _segments(command):
        for idx, w in enumerate(words):
            if w != "git" and not w.endswith("/git"):
                continue
            dirs: list[str] = []
            j = idx + 1
            while j < len(words) and words[j].startswith("-"):
                opt = words[j]
                if opt in GIT_OPTS_WITH_VALUE:
                    if opt == "-C" and j + 1 < len(words):
                        dirs.append(words[j + 1])
                    j += 2
                else:
                    j += 1
            if j < len(words) and words[j].lower() in ("commit", "push"):
                calls.append((dirs, words[j].lower(), words[j + 1:]))
            break
    return calls


def _is_tag_push(sub: str, rest: list[str]) -> bool:
    if sub != "push":
        return False
    return any(w == "--tags" or "refs/tags/" in w or VERSION_TAG.match(w) for w in rest)


def _target(base: str | None, dirs: list[str]) -> str | None:
    """The folder git runs in: each -C taken in turn against the one before, as git does."""
    path = base
    for d in dirs:
        if not d:
            continue
        d = os.path.expanduser(d)
        if os.path.isabs(d):
            path = d
        elif path:
            path = os.path.join(path, d)
        else:
            return None
    return path


def _ok(message: str | None = None) -> int:
    if message:
        print(json.dumps({"hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": message}}))
    return 0


def _run(args: list[str], cwd: str, timeout: float = 4.0) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        args,
        cwd=cwd,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )


def _cwd(payload: dict, command: str) -> str | None:
    for key in ("cwd", "working_directory", "workingDirectory"):
        value = payload.get(key)
        if isinstance(value, str) and value:
            return value
    match = CD_PREFIX.match(command)
    if match:
        return os.path.expanduser(match.group(1).strip("\"'"))
    return None


def _git_root(cwd: str) -> str | None:
    try:
        proc = _run(["git", "rev-parse", "--show-toplevel"], cwd)
    except (OSError, subprocess.TimeoutExpired):
        return None
    root = proc.stdout.strip()
    return root if proc.returncode == 0 and root else None


def _branch(cwd: str) -> str | None:
    try:
        proc = _run(["git", "rev-parse", "--abbrev-ref", "HEAD"], cwd)
    except (OSError, subprocess.TimeoutExpired):
        return None
    name = proc.stdout.strip()
    if proc.returncode != 0 or not name or name == "HEAD":
        return None
    return name


def _has_open_pr(cwd: str) -> bool | None:
    """True if this HEAD already has a PR. None if we cannot tell."""
    try:
        proc = _run(
            ["gh", "pr", "view", "--json", "url,state"],
            cwd,
            timeout=5.0,
        )
    except FileNotFoundError:
        return None
    except (OSError, subprocess.TimeoutExpired):
        return None
    if proc.returncode != 0:
        # Only gh's own "no pull requests found for branch" means no PR. Any other
        # failure (auth, network, rate limit) is "cannot tell", never a false "no PR".
        if NO_PR_FOUND.search(proc.stderr or ""):
            return False
        return None
    try:
        data = json.loads(proc.stdout)
    except json.JSONDecodeError:
        return None
    state = str(data.get("state") or "").upper()
    return bool(data.get("url")) and state in {"OPEN", "DRAFT", ""}


def _message_for(root: str) -> str | None:
    branch = _branch(root)
    if not branch:
        return None

    if branch.lower() in DEFAULT_BRANCHES:
        return (
            "Always-PR: HEAD is {branch}. Feature work belongs on a branch with "
            "`gh pr create` (draft is fine). If this is a "
            "release step on main after the feature PR merged (e.g. /ship), ignore."
        ).format(branch=branch)

    has_pr = _has_open_pr(root)
    if has_pr:
        return None
    if has_pr is None:
        return (
            f"Always-PR: committed/pushed on `{branch}` but could not check for "
            "an open GitHub PR. If none exists, run `gh pr create`."
        )

    return (
        f"Always-PR: `{branch}` has no open GitHub PR. Run `gh pr create` (draft "
        "is fine) so the Claude reviewer and PR CI can run. Do not push this to "
        "main. Never comment `bugbot run`: Cursor is retired (2026-10-16)."
    )


def _reminders(payload: dict) -> str | None:
    tool_input = payload.get("tool_input") or {}
    command = tool_input.get("command") or "" if isinstance(tool_input, dict) else ""
    if not isinstance(command, str) or not command:
        return None

    calls = [c for c in _git_calls(command) if not _is_tag_push(c[1], c[2])]
    if not calls:
        return None

    base = _cwd(payload, command)
    messages: list[str] = []
    seen: set[str] = set()
    for dirs, _sub, _rest in calls:
        target = _target(base, dirs)
        if not target or not os.path.isdir(target):
            continue
        root = _git_root(target)
        if not root or root in seen:
            continue
        seen.add(root)
        message = _message_for(root)
        if message and message not in messages:
            messages.append(message)
    return "\n".join(messages) or None


def main() -> int:
    try:
        payload = json.load(sys.stdin)
        if not isinstance(payload, dict):
            return _ok()
        return _ok(_reminders(payload))
    except Exception:
        return _ok()


if __name__ == "__main__":
    raise SystemExit(main())
