#!/usr/bin/env python3
"""Remind the agent to open a GitHub PR after git commit/push so review and PR CI can run.

Claude Code user-level PostToolUse hook on Bash (ported 2026-10-15 from the
Cursor afterShellExecution hook in ~/.cursor/hooks). Fail-open. Does not create
the PR. See ~/.claude/rules/shipping.md.

Plan row 1.471 (part 5): it reads the command's own words. A heredoc body, a
quoted string and a comment are never read as a git call, but a `$( ... )`
inside double quotes is read as the commands it runs, with its own heredocs
dropped. A git call counts only in command position: after any `NAME=value`
words and wrappers such as `sudo` or `env`, or right after a `--` word. A
`git -C <dir>` commit or push reads the branch of <dir> (each -C in turn, as
git does), and a `cd <dir>` earlier in the command moves the folder the later
calls start from. Not covered: see scripts/claude-hooks/README.md.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys

DEFAULT_BRANCHES = {"main", "master"}
VERSION_TAG = re.compile(r"^v\d+(?:\.\d+){2,}$", re.IGNORECASE)
ASSIGNMENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
# An unquoted heredoc delimiter; a quoted one may be any word. `1 << 4` is not a heredoc.
HEREDOC_DELIM = re.compile(r"^[A-Za-z_][\w.-]*$")
# Command separators outside quotes, besides parentheses. Backticks start a command too.
SEPARATORS = set(";&|\n`")
# Shell words that can stand before a command in the same simple command.
KEYWORDS = {"if", "then", "else", "elif", "do", "while", "until", "!", "{"}
# Words that run the command after them (with their own -options).
WRAPPERS = {"sudo", "env", "command", "time", "nohup", "exec", "nice", "xargs"}
# Sentinels in the segment list: a subshell or command substitution opens and closes.
ENTER, LEAVE = "(", ")"
# At most this many folders are resolved per command (each a `git rev-parse`).
MAX_TARGETS = 6
# git global options that take the next word as their value.
GIT_OPTS_WITH_VALUE = {"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix"}
HEREDOC_DELIM_END = set(" \t\r;&|()<>\n")
NO_PR_FOUND = re.compile(r"no pull requests? found", re.IGNORECASE)
# At most this many repositories are read per command: each costs 2 git calls and 1 gh call.
MAX_ROOTS = 3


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


def _arith_end(command: str, i: int) -> int:
    """The index after the `))` that closes the `((` starting at i."""
    depth, j, n = 0, i, len(command)
    while j < n:
        if command[j] == "(":
            depth += 1
        elif command[j] == ")":
            depth -= 1
            if depth == 0:
                return j + 1
        j += 1
    return n


def _scan(command: str, i: int, nested: bool, segments: list) -> int:
    """Append the simple commands from i on to `segments`, each a list of words,
    with ENTER and LEAVE around each subshell or command substitution.

    Quotes join a word and never split one, so a quoted body is one word, except
    a `$( ... )` inside double quotes, which is scanned as commands. Heredoc
    bodies, arithmetic and comments are dropped. In nested mode it stops after
    the `)` that closes the substitution and returns that index. An unclosed
    quote runs to the end. This is a reminder's reading of shell, not a parser.
    """
    words: list[str] = []
    word: list[str] = []
    in_word = False
    pending: list[tuple[str, bool]] = []
    depth = 0
    n = len(command)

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
                elif command.startswith("$((", j):
                    k = _arith_end(command, j + 1)
                    buf.append(command[j:k])
                    j = k
                elif command.startswith("$(", j):
                    segments.append(ENTER)
                    j = _scan(command, j + 2, True, segments)
                    segments.append(LEAVE)
                    buf.append("_")
                else:
                    buf.append(command[j])
                    j += 1
            word.append("".join(buf))
            in_word = True
            i = j + 1
            continue
        if command.startswith("$((", i) or (command.startswith("((", i) and not in_word):
            k = _arith_end(command, i + (1 if c == "$" else 0))
            word.append(command[i:k])
            in_word = True
            i = k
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
            raw = command[j:k]
            delim = re.sub(r"[\"'\\]", "", raw)
            quoted = delim != raw
            if delim and (quoted or HEREDOC_DELIM.match(delim)):
                pending.append((delim, strip_tabs))
                i = k
            else:
                i += 2
            continue
        if c == "(" or (c == "$" and command[i + 1:i + 2] == "("):
            end_segment()
            segments.append(ENTER)
            depth += 1
            i += 2 if c == "$" else 1
            continue
        if c == ")":
            end_segment()
            i += 1
            if nested and depth == 0:
                return i
            if depth > 0:
                depth -= 1
                segments.append(LEAVE)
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
    return n


def _segments(command: str) -> list:
    segments: list = []
    _scan(command, 0, False, segments)
    return segments


def _is_git(word: str) -> bool:
    return word == "git" or word.endswith("/git")


def _git_index(words: list[str]) -> int | None:
    """Where git stands in command position in one simple command, if it does."""
    j, moved = 0, True
    while moved and j < len(words):
        moved = False
        while j < len(words) and (words[j] in KEYWORDS or ASSIGNMENT.match(words[j])):
            j, moved = j + 1, True
        if j < len(words) and (words[j] in WRAPPERS or words[j] == "timeout"):
            duration = words[j] == "timeout"
            j, moved = j + 1, True
            while j < len(words) and (words[j].startswith("-") or ASSIGNMENT.match(words[j])):
                j += 1
            if duration and j < len(words):
                j += 1
    if j < len(words) and _is_git(words[j]):
        return j
    for k in range(len(words) - 1):
        if words[k] == "--" and _is_git(words[k + 1]):
            return k + 1
    return None


def _events(command: str) -> list[tuple]:
    """In order: ("cd", dir) for each `cd <dir>`, ("git", -C values, subcommand, words after it)
    for each `git ... commit` or `git ... push` in the command's own words, and (ENTER,) and (LEAVE,)
    around each subshell or command substitution."""
    events: list[tuple] = []
    for words in _segments(command):
        if words in (ENTER, LEAVE):
            events.append((words,))
            continue
        if words[0] == "cd" and len(words) >= 2 and words[1] != "-":
            events.append(("cd", words[1]))
            continue
        idx = _git_index(words)
        if idx is None:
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
            events.append(("git", dirs, words[j].lower(), words[j + 1:]))
    return events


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
        d = os.path.expandvars(os.path.expanduser(d))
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


def _cwd(payload: dict) -> str | None:
    for key in ("cwd", "working_directory", "workingDirectory"):
        value = payload.get(key)
        if isinstance(value, str) and value:
            return value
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


def _message_for(root: str, where: str) -> str | None:
    """`where` is "" for the session's own folder, else " in `<root>`"."""
    branch = _branch(root)
    if not branch:
        return None

    if branch.lower() in DEFAULT_BRANCHES:
        return (
            "Always-PR: HEAD is {branch}{where}. Feature work belongs on a branch with "
            "`gh pr create` (draft is fine). If this is a "
            "release step on main after the feature PR merged (e.g. /bc-ship), ignore."
        ).format(branch=branch, where=where)

    has_pr = _has_open_pr(root)
    if has_pr:
        return None
    if has_pr is None:
        return (
            f"Always-PR: committed/pushed on `{branch}`{where} but could not check for "
            "an open GitHub PR. If none exists, run `gh pr create`."
        )

    return (
        f"Always-PR: `{branch}`{where} has no open GitHub PR. Run `gh pr create` (draft "
        "is fine) so the Claude reviewer and PR CI can run. Do not push this to "
        "main. Never comment `bugbot run`: Cursor is retired (2026-10-16)."
    )


def _after_cd(base: str | None, start: str | None, d: str) -> str | None:
    """The folder after `cd d`. The payload's folder may already be the one after the command, so a
    relative cd is followed only when it goes down, isn't already the tail of the session's
    folder, and names a folder that exists."""
    d = os.path.expandvars(os.path.expanduser(d))
    if os.path.isabs(d):
        return d if os.path.isdir(d) else base
    rel = os.path.normpath(d)
    if rel == "." or rel.split(os.sep)[0] == ".." or not base:
        return base
    if start and base == start and os.path.normpath(start).endswith(os.sep + rel):
        return base
    moved = os.path.join(base, rel)
    return moved if os.path.isdir(moved) else base


def _reminders(payload: dict) -> str | None:
    tool_input = payload.get("tool_input") or {}
    command = tool_input.get("command") or "" if isinstance(tool_input, dict) else ""
    if not isinstance(command, str) or not command:
        return None

    events = _events(command)
    if not any(e[0] == "git" and not _is_tag_push(e[2], e[3]) for e in events):
        return None

    start = _cwd(payload)
    base = start
    stack: list[str | None] = []
    messages: list[str] = []
    roots: dict[str, str | None] = {}
    seen: set[str] = set()
    for event in events:
        if event[0] == ENTER:
            stack.append(base)
            continue
        if event[0] == LEAVE:
            if stack:
                base = stack.pop()
            continue
        if event[0] == "cd":
            base = _after_cd(base, start, event[1])
            continue
        _, dirs, sub, rest = event
        if _is_tag_push(sub, rest):
            continue
        target = _target(base, dirs)
        if not target or not os.path.isdir(target):
            continue
        if target not in roots:
            if len(roots) >= MAX_TARGETS:
                break
            roots[target] = _git_root(target)
        root = roots[target]
        if not root or root in seen:
            continue
        if len(seen) >= MAX_ROOTS:
            break
        seen.add(root)
        where = "" if target == start else f" in `{root}`"
        message = _message_for(root, where)
        if message:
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
