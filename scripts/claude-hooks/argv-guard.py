#!/usr/bin/env python3
"""Refuse the git and gh commands settings.json denies, in every argv spelling (plan row 5.14), and the kill class (row 1.565).

Claude Code user-level PreToolUse hook on Bash and Monitor. Live copy:
~/.claude/hooks/argv-guard.py. Record copy: scripts/claude-hooks/ in
gorfednet/.github.

Why: the deny list in settings.json is shell globs over the command text. A
glob can't express argv. `*` crosses spaces and flags, git accepts any unique
prefix of a long option (`--forc`, `--force-with-l`, `--upl=x`), flags cluster
(`-Af`), quote (`'-f'`) and split from their value (`--output /tmp/x`), and a
wrapper (`hc run ... --`, `gate-run <repo> '<cmd>'`, `bash -c`) hides the
command. The settings audit left those as residual cases. This hook splits the
command into simple commands, strips the quoting, finds `git` and `gh` behind
their global options and wrappers, and reads the arguments.

Refused (the classes settings.json already denies, nothing new):
  git push      force (`-f`, `--force*`, `+ref`), `--delete`/`-d`, `:ref`,
                `--mirror`, `--prune`, `--no-verify`, `--exec`,
                `--receive-pack`, and any `src:main` refspec. A plain
                `git push origin main` passes (release steps use it).
  git reset     `--hard`
  git clean     with force and no dry run
  git checkout, git switch   `-f`, `--force`, `--discard-changes`
  git add       `-f`, `--force`
  git worktree remove        `-f`, `--force`
  git fetch, pull, clone, ls-remote   `--upload-pack`
  git log, diff, show and kin         `--output`
  git -c core.hooksPath=..., --config-env=core.hooksPath=...
  gh pr merge; gh repo delete, rename, edit --visibility; gh run, release
  delete; gh label delete, edit, create --force; gh secret, variable delete
  or remove; gh pr close --delete-branch
  gh api        `--hostname`, method DELETE, a write to `pulls/N/merge` or
                `merges`, a merge mutation on `graphql`, `force` on `git/refs`

Refused (plan row 1.565, the kill spellings the settings globs miss): `pkill` in
any spelling (`env pkill`, `sh -c 'pkill ...'`; BSD pkill reads every
word after the pattern as one more pattern, and on 18 Dec 2026 one SIGTERMed 3
sessions); `kill` given the output of `pgrep` (`kill $(pgrep x)`, the
backtick form, `pgrep x | xargs kill`); `hc run ... -- claude` without
`--outlive-parent` (on hc or on claude; `claude --version` and `claude mcp` pass).
`killall` of claude, node, hc or herdr, or with `-m`, or with `-u` or `-t` and no name,
unless the last signal is `-0` (read as BSD killall reads it; `-s` counts as a signal,
and so does a variable before the first name: `killall -0 ${SIG:--9} claude`).
`pgrep` alone, `killall Dock`, `kill 123` and `grep pkill file` pass.

A long option counts when what was typed is a prefix of the refused name: that
is how git resolves it, and a prefix git finds ambiguous fails in git anyway.

Not refused: a line it can't read. A variable in flag position, an
unbalanced quote, an unknown wrapper or an internal error all pass, and the
settings deny list and the auto-mode classifier still read the command. A
false refusal blocks every session, so the hook never fails closed on those.
One exception (plan row 1.602): a script handed to `bash -c`, `eval`, `ssh`,
`hc run --` or `gate-run` that can't be read (`bash -c "echo it's"`) refuses the
line. The shell runs the rest of such a line, so passing it hid what followed.

It also names the rule when a `Read(...)` deny refuses a shell command (plan row
1.768). Claude Code says only that permission was denied. That part never
decides: it prints `additionalContext` and no `permissionDecision`.
"""
from __future__ import annotations

import functools
import json
import os
import re
import sys

DYN = "\x00"  # stands for text only the shell knows: $(...), `...`, ${...}
PGREP = "\x01"  # follows DYN when the substitution ran pgrep: its output is a list of pids
MAX_DEPTH = 6

_HEREDOC = re.compile(r"<<(-?)[ \t]*(?:'([^'\n]*)'|\"([^\"\n]*)\"|(\\?)([A-Za-z_][\w.-]*))")
_ASSIGN = re.compile(r"^[A-Za-z_]\w*\+?=")
_KEYWORDS = {"if", "then", "else", "elif", "do", "while", "until", "!", "{", "}", "time", "fi", "done"}
_CLOSERS = {"}", "fi", "done"}
_SHELLS = {"bash", "sh", "zsh", "dash", "ksh"}
_PREFIXES = {"env", "command", "exec", "nohup", "sudo", "builtin", "nice", "caffeinate", "noglob", "timeout"}
# options that take the next word as their value, per wrapper (the value is not the command)
_PREFIX_VALUES = {
    "env": {"-u", "-C", "-S", "--unset", "--chdir", "--split-string"},
    "nice": {"-n", "--adjustment"},
    "sudo": {"-u", "-g", "-C", "-h", "-p", "-r", "-t", "-D", "-T", "-U", "--user", "--group", "--host", "--chdir"},
    "timeout": {"-s", "-k", "--signal", "--kill-after"},
    "caffeinate": {"-t", "-w"},
}


def _split_head(words: list[str]) -> tuple[str, list[str]]:
    """(basename, arguments) of the command a simple command runs, behind assignments, keywords and `env`-style wrappers; ("", []) when none."""
    i = 0
    while i < len(words):
        w = words[i]
        name = w.rsplit("/", 1)[-1]
        if name == "command" and words[i + 1 : i + 2] in (["-v"], ["-V"]):
            return "", []  # looks the name up, runs nothing
        if w in _KEYWORDS or _ASSIGN.match(w):
            i += 1
        elif name in _PREFIXES:
            i += 1
            takes = _PREFIX_VALUES.get(name, ())
            while i < len(words) and (words[i].startswith("-") or _ASSIGN.match(words[i])):
                i += 2 if words[i] in takes else 1
            if name == "timeout":
                i += 1  # the duration
        else:
            return name, words[i + 1 :]
    return "", []


def _head(words: list[str]) -> str:
    return _split_head(words)[0]


class Cmd(list):
    """The words of one simple command; `piped` when its stdin is the previous command's output."""

    piped = False
    group = None  # which $(...) or backticks it came out of; None at the top level
    top = False  # typed on the line itself, not inside a substitution or a heredoc
    stdin = ()  # files it reads with `<`
    writes = ()  # files it writes with `>`


class Unparsed(Exception):
    """This text isn't shell the hook can read. The line passes when it's the line itself, and is refused when it's a script inside it."""


_ANSI = {"n": "\n", "t": "\t", "r": "\r", "'": "'", '"': '"', "\\": "\\"}


def _ansi(body: str) -> str:
    """The text of `$'...'`, common escapes decoded."""
    return re.sub(r"\\([ntr'\"\\])", lambda m: _ANSI[m.group(1)], body)


def _close_ansi(text: str, i: int) -> int:
    """Index of the `'` closing the `$'` that ends at text[i-1]."""
    n = len(text)
    while i < n and text[i] != "'":
        i += 2 if text[i] == "\\" else 1
    if i >= n:
        raise Unparsed
    return i


@functools.lru_cache(maxsize=None)
def _arith_end(text: str, i: int) -> int | None:
    """Index just past the `))` closing the `((` that ends at text[i-1]; None when it isn't arithmetic.

    As the shells read it: the inner `(` must close right before the outer one. `$((a | b) 2>&1)` is a
    command substitution that starts with a subshell.
    """
    if text.find("))", i) < 0:
        return None
    depth, n = 1, len(text)
    try:
        while i < n:
            c = text[i]
            if c == "\\":
                i += 2
            elif c == "'":
                i = text.find("'", i + 1) + 1
                if i == 0:
                    return None
            elif c == '"':
                i = _close_dquote(text, i + 1) + 1
            elif c == "`":
                i = _close_tick(text, i + 1) + 1
            elif c == ")":
                depth -= 1
                if depth == 0:
                    return i + 2 if text.startswith("))", i) else None
                i += 1
            else:
                depth += c == "("
                i += 1
    except Unparsed:
        pass
    return None


@functools.lru_cache(maxsize=None)
def _brace_end(text: str, i: int, quoted: bool = False) -> int | None:
    """Index just past the `}` closing the `${` that ends at text[i-1]; None when it never closes. In double quotes a `'` is text."""
    n = len(text)
    try:
        while i < n:
            c = text[i]
            if c == "\\":
                i += 2
            elif c == "}":
                return i + 1
            elif c == "'" and not quoted:
                i = text.find("'", i + 1) + 1
                if i == 0:
                    return None
            elif c == '"':
                i = _close_dquote(text, i + 1) + 1
            elif c == "`":
                i = _close_tick(text, i + 1) + 1
            elif text.startswith("${", i):
                i = _brace_end(text, i + 2, quoted) or i + 2
            elif text.startswith("$(", i):
                i = _close_dollar(text, i)
            else:
                i += 1
    except Unparsed:
        pass
    return None


def _close_dollar(text: str, i: int) -> int:
    """Index just past the `$((...))` or `$(...)` that starts at text[i]."""
    return (_arith_end(text, i + 3) if text.startswith("$((", i) else None) or _close_paren(text, i + 2) + 1


def _skip_heredoc(text: str, m: re.Match) -> int:
    """Index just past the body of the heredoc matched at `m`; raises when it never ends."""
    line_end = text.find("\n", m.end())
    if line_end < 0:
        raise Unparsed
    delim = m.group(2) or m.group(3) or m.group(5) or ""
    tabs = "\t*" if m.group(1) else ""
    end = re.compile(rf"^{tabs}{re.escape(delim)}$", re.M).search(text, line_end + 1)
    if not end:
        raise Unparsed
    return end.end()


def _close_dquote(text: str, i: int) -> int:
    """Index of the `"` closing the one at text[i-1]."""
    n = len(text)
    while i < n:
        c = text[i]
        if c == "\\":
            i += 2
        elif c == '"':
            return i
        elif c == "$" and text.startswith("$(", i):
            i = _close_dollar(text, i)
        elif c == "$" and text.startswith("${", i):
            i = _brace_end(text, i + 2, True) or i + 2
        elif c == "`":
            i = _close_tick(text, i + 1) + 1
        else:
            i += 1
    raise Unparsed


def _close_tick(text: str, i: int) -> int:
    n = len(text)
    while i < n:
        if text[i] == "\\":
            i += 2
        elif text[i] == "`":
            return i
        else:
            i += 1
    raise Unparsed


def _close_paren(text: str, i: int) -> int:
    """Index of the `)` closing the `(` at text[i-1]. Quotes and heredoc bodies are opaque."""
    depth, n = 1, len(text)
    while i < n:
        c = text[i]
        if c == "\\":
            i += 2
        elif text.startswith("$'", i):
            i = _close_ansi(text, i + 2) + 1
        elif text.startswith("${", i):
            i = _brace_end(text, i + 2) or i + 2
        elif c == "#" and text[i - 1] in " \t\n;&|(" and text[i - 2 : i - 1] != "\\" and text.find("\n", i) > 0:
            i = text.find("\n", i)  # a comment: its quotes and parens are text
        elif text.startswith("((", i) and _arith_end(text, i + 2):
            i = _arith_end(text, i + 2)
        elif c == "'":
            j = text.find("'", i + 1)
            if j < 0:
                raise Unparsed
            i = j + 1
        elif c == '"':
            i = _close_dquote(text, i + 1) + 1
        elif c == "`":
            i = _close_tick(text, i + 1) + 1
        elif text.startswith("<<<", i):
            i += 3
        elif c == "<" and text.startswith("<<", i) and _HEREDOC.match(text, i):
            i = _skip_heredoc(text, _HEREDOC.match(text, i))
        elif c == "(":
            depth += 1
            i += 1
        elif c == ")":
            depth -= 1
            if depth == 0:
                return i
            i += 1
        else:
            i += 1
    raise Unparsed


def _heredoc_substitutions(body: str, out: list, depth: int) -> None:
    """An unquoted heredoc body is data, except `$(...)` and backticks, which the shell runs (`\\` and `\\$` escape them)."""
    i, n = 0, len(body)
    while i < n:
        c = body[i]
        if c == "\\":
            i += 2
        elif c == "$" and body.startswith("$((", i) and _arith_end(body, i + 3):
            i = _arith_end(body, i + 3)
        elif c == "$" and body.startswith("$(", i):
            k = _close_paren(body, i + 2)
            parse(body[i + 2 : k], out, depth)
            i = k + 1
        elif c == "`":
            k = _close_tick(body, i + 1)
            parse(body[i + 1 : k], out, depth)
            i = k + 1
        else:
            i += 1


def _span_substitutions(span: str, out: list, depth: int) -> None:
    """The `$(...)` and backticks inside `((...))` or `${...}`, which the shell runs. What can't be read there is skipped: the span's end is known."""
    sub: list = []
    try:
        _heredoc_substitutions(span, sub, depth)
    except Unparsed:
        pass
    group = object()  # its own group, so it doesn't break the pipeline around it
    for c in sub:
        if isinstance(c, Cmd) and c.group is None:
            c.group = group
    out.extend(sub)


def parse(text: str, out: list, depth: int = 0) -> None:
    """Append the words of every simple command in `text` to `out`.

    Words have their quoting removed. Commands inside `$(...)` and backticks are
    appended too. Redirection targets go to `stdin` and `writes`, not the words; heredoc bodies are dropped;
    a heredoc fed to a shell is parsed as code.
    """
    if depth > MAX_DEPTH:
        return
    n = len(text)
    i = 0
    words: list[str] = []
    cur: list[str] | None = None
    skip_word = False  # the next word is a redirection target
    pending: list[tuple[str, bool, bool, bool]] = []  # heredocs opened on this line
    pipe_next = False  # the next command reads this one's output
    redirected: dict[str, list[str]] = {"<": [], ">": []}
    direction = ""  # of the redirection whose target is the next word; "" for a here-string

    def end_word() -> None:
        nonlocal cur, skip_word
        if cur is None:
            return
        if skip_word:
            skip_word = False
            if direction:
                redirected[direction].append("".join(cur))
        else:
            words.append("".join(cur))
        cur = None

    def end_command() -> None:
        nonlocal words, skip_word, pipe_next, redirected
        end_word()
        skip_word = False
        if words:
            cmd = Cmd(words)
            cmd.piped = pipe_next
            cmd.top = depth == 0
            cmd.stdin, cmd.writes = redirected["<"], redirected[">"]
            pipe_next = False
            out.append(cmd)
        words = []
        redirected = {"<": [], ">": []}

    def substitution(inner: str) -> None:
        nonlocal cur
        sub: list = []
        parse(inner, sub, depth + 1)
        group = object()
        for c in sub:
            if isinstance(c, Cmd) and c.group is None:
                c.group = group  # its own substitution; a deeper one keeps its own
        out.extend(sub)
        cur = (cur or []) + [DYN] + ([PGREP] if any(_head(w) == "pgrep" for w in sub) else [])

    while i < n:
        c = text[i]
        if c == "\\":
            if i + 1 < n and text[i + 1] == "\n":
                i += 2
                continue
            cur = (cur or []) + [text[i + 1 : i + 2]]
            i += 2
        elif c == "'":
            j = text.find("'", i + 1)
            if j < 0:
                raise Unparsed
            cur = (cur or []) + [text[i + 1 : j]]
            i = j + 1
        elif c == '"':
            end = _close_dquote(text, i + 1)
            cur = cur or []
            j = i + 1
            while j < end:
                d = text[j]
                if d == "\\" and text[j + 1 : j + 2] in ('"', "\\", "$", "`", "\n"):
                    if text[j + 1] != "\n":
                        cur.append(text[j + 1])
                    j += 2
                elif d == "$" and text.startswith("$((", j) and _arith_end(text, j + 3):
                    j = _arith_end(text, j + 3)
                    cur.append(DYN)
                elif d == "$" and text.startswith("$(", j):
                    k = _close_paren(text, j + 2)
                    substitution(text[j + 2 : k])
                    j = k + 1
                elif d == "`":
                    k = _close_tick(text, j + 1)
                    substitution(text[j + 1 : k])
                    j = k + 1
                else:
                    cur.append(d)
                    j += 1
            i = end + 1
        elif c == "$" and text.startswith("$'", i):
            j = _close_ansi(text, i + 2)
            cur = (cur or []) + [_ansi(text[i + 2 : j])]
            i = j + 1
        elif c == "$" and text.startswith("$((", i) and _arith_end(text, i + 3):
            i = _arith_end(text, i + 3)
            cur = (cur or []) + [DYN]
        elif c == "$" and text.startswith("$(", i):
            k = _close_paren(text, i + 2)
            substitution(text[i + 2 : k])
            i = k + 1
        elif c == "$" and text.startswith("${", i):
            k = _brace_end(text, i + 2) or text.find("}", i) + 1
            if k == 0:
                raise Unparsed
            _span_substitutions(text[i + 2 : k - 1], out, depth + 1)
            cur = (cur or []) + [DYN]
            i = k
        elif c == "`":
            k = _close_tick(text, i + 1)
            substitution(text[i + 1 : k])
            i = k + 1
        elif c in " \t":
            end_word()
            i += 1
        elif c == "\n":
            end_command()
            i += 1
            for delim, strip_tabs, is_code, quoted in pending:
                body: list[str] = []
                closed = False
                while i < n:
                    j = text.find("\n", i)
                    j = n if j < 0 else j
                    line = text[i:j]
                    i = j + 1
                    if (line.lstrip("\t") if strip_tabs else line) == delim:
                        closed = True
                        break
                    body.append(line)
                if not closed:
                    raise Unparsed
                if is_code:
                    parse("\n".join(body), out, depth + 1)
                elif not quoted:
                    _heredoc_substitutions("\n".join(body), out, depth + 1)
            pending = []
        elif c == "#" and cur is None:
            j = text.find("\n", i)
            i = n if j < 0 else j
        elif c == "&" and text.startswith("&>", i):
            end_word()
            i += 1  # the `>` branch below reads the redirection
        elif cur is None and text.startswith("((", i) and _arith_end(text, i + 2):
            end_command()  # `(( x << 2 ))` is arithmetic, not a heredoc
            k = _arith_end(text, i + 2)
            _span_substitutions(text[i + 2 : k - 2], out, depth + 1)
            i = k
        elif c in ";&|()":
            end_command()
            if c == "|" and text[i + 1 : i + 2] != "|" and text[i - 1 : i] != "|":
                pipe_next = True
            i += 1
        elif c in "<>":
            if cur is not None and "".join(cur).isdigit():
                cur = None  # a file descriptor: 2>file
            end_word()
            if text.startswith("<<<", i):
                i += 3
                skip_word = True
                direction = ""
            elif text.startswith("<<", i) and _HEREDOC.match(text, i):
                m = _HEREDOC.match(text, i)
                first = words[0].rsplit("/", 1)[-1] if words else ""
                quoted = m.group(2) is not None or m.group(3) is not None or bool(m.group(4))
                pending.append((m.group(2) or m.group(3) or m.group(5) or "", m.group(1) == "-", first in _SHELLS, quoted))
                i = m.end()
            elif text[i + 1 : i + 2] == "(":
                end_command()
                i += 2  # <(cmd) or >(cmd): past the `(`, so `<((cmd))` isn't read as arithmetic
            else:
                direction = "" if text.startswith("<>", i) else c
                while i < n and text[i] in "<>|":
                    i += 1
                if i < n and text[i] == "&":
                    i += 1
                    m2 = re.compile(r"\d+|-").match(text, i)
                    if m2:
                        i = m2.end()  # 2>&1, >&2, >&-
                        continue
                skip_word = True
        else:
            if cur is None:
                cur = []
            cur.append(c)  # in place: a long bare word must stay linear
            i += 1
    if pending:
        raise Unparsed
    end_command()


# ---- reading arguments -------------------------------------------------------


def _is_prefix(typed: str, name: str) -> bool:
    """True when `typed` (a long option without its =value) is `name` or a prefix of it, as git resolves it."""
    return len(typed) > 2 and name.startswith(typed)


def scan(args: list[str], value_long: tuple[str, ...] = (), value_short: str = "") -> tuple[list[str], list[str], list[str]]:
    """Split arguments into long option names, short option letters and positionals.

    A value that belongs to an option (`-o v`, `--repo v`, `-bname`) is skipped, so it
    is never read as a flag. Everything after `--` is positional.
    """
    longs: list[str] = []
    shorts: list[str] = []
    positional: list[str] = []
    i = 0
    while i < len(args):
        a = args[i]
        if a == "--":
            positional += args[i + 1 :]
            break
        if a.startswith("--"):
            name, eq, _ = a.partition("=")
            longs.append(name)
            if not eq and any(_is_prefix(name, v) for v in value_long):
                i += 1
        elif a.startswith("-") and len(a) > 1:
            for j, ch in enumerate(a[1:]):
                shorts.append(ch)
                if ch in value_short:
                    if j == len(a) - 2:
                        i += 1
                    break
        else:
            positional.append(a)
        i += 1
    return longs, shorts, positional


def _has(longs: list[str], *names: str) -> str | None:
    for typed in longs:
        for name in names:
            if _is_prefix(typed, name):
                return typed if typed == name else f"{typed} (git reads it as {name})"
    return None


_LOG_FAMILY = {"log", "diff", "show", "whatchanged", "diff-tree", "diff-index", "diff-files", "range-diff", "format-patch"}
_LOG_VALUES = ("--grep", "--author", "--committer", "--since", "--until", "--after", "--before", "--max-count", "--skip", "--encoding")
_GIT_GLOBAL_VALUES = {"-C", "--git-dir", "--work-tree", "--namespace", "--super-prefix"}


def _scp_url(ref: str) -> bool:
    """`user@host:path`, the scp-style remote URL. `@:main` and `HEAD@{0}:main` are refspecs: `@` alone means HEAD."""
    return re.match(r"^[^@:/\s{}]+@[^@:/\s{}]+:", ref) is not None


def _push(args: list[str]) -> str | None:
    longs, shorts, positional = scan(args, ("--push-option", "--repo", "--recurse-submodules", "--exec", "--receive-pack"), "o")
    hit = _has(longs, "--force", "--force-with-lease", "--force-if-includes")
    if hit or "f" in shorts:
        return f"`git push {hit or '-f'}` is a force push"
    hit = _has(longs, "--delete")
    if hit or "d" in shorts:
        return f"`git push {hit or '-d'}` deletes a remote ref"
    for name, what in (("--mirror", "overwrites every remote ref"), ("--prune", "deletes remote refs"), ("--no-verify", "skips the pre-push guard")):
        hit = _has(longs, name)
        if hit:
            return f"`git push {hit}` {what}"
    hit = _has(longs, "--exec", "--receive-pack")
    if hit:
        return f"`git push {hit}` runs a program of the caller's choosing"
    for ref in positional:
        if ref.startswith("+"):
            return f"`git push {ref}` is a force push (the leading +)"
        if ref.startswith(":"):
            return f"`git push {ref}` deletes a remote ref (an empty source)"
        if ":" in ref and "://" not in ref and not _scp_url(ref):
            dst = ref.rsplit(":", 1)[1]
            for lead in ("refs/heads/", "heads/"):
                if dst.startswith(lead):
                    dst = dst[len(lead) :]
            if dst == "main":
                return f"`git push {ref.replace(DYN, '...')}` writes another ref onto main"
    return None


def _force_flag(sub: str, args: list[str], value_long: tuple[str, ...], value_short: str, *names: str) -> str | None:
    longs, shorts, _ = scan(args, value_long, value_short)
    hit = _has(longs, *names)
    if hit or "f" in shorts:
        return f"`git {sub} {hit or '-f'}` discards or overrides without asking"
    return None


def judge_git(args: list[str]) -> str | None:
    i = 0
    config: list[str] = []
    while i < len(args):
        a = args[i]
        if a in ("-c", "--config-env"):
            config.append(args[i + 1] if i + 1 < len(args) else "")
            i += 2
        elif a.startswith("--config-env="):
            config.append(a.split("=", 1)[1])
            i += 1
        elif a in _GIT_GLOBAL_VALUES:
            i += 2
        elif a.startswith("-"):
            i += 1
        else:
            break
    for entry in config:
        if entry.split("=", 1)[0].strip().lower() == "core.hookspath":
            return "`git -c core.hooksPath=...` swaps out the git hooks, the pre-push guard included"
    if i >= len(args):
        return None
    sub, rest = args[i], args[i + 1 :]
    if sub == "push":
        return _push(rest)
    if sub == "reset":
        hit = _has(scan(rest)[0], "--hard")
        return f"`git reset {hit}` discards uncommitted work" if hit else None
    if sub == "clean":
        longs, shorts, _ = scan(rest, ("--exclude",), "e")
        forced = _has(longs, "--force") or "f" in shorts
        dry = _has(longs, "--dry-run") or "n" in shorts
        return "`git clean` with force deletes untracked files" if forced and not dry else None
    if sub == "checkout":
        return _force_flag(sub, rest, ("--orphan", "--conflict", "--pathspec-from-file"), "bB", "--force", "--discard-changes")
    if sub == "switch":
        return _force_flag(sub, rest, ("--orphan", "--create", "--force-create", "--conflict"), "cC", "--force", "--discard-changes")
    if sub == "add":
        return _force_flag(sub, rest, ("--chmod", "--pathspec-from-file"), "", "--force")
    if sub == "worktree":
        if rest and rest[0] == "remove":
            return _force_flag("worktree remove", rest[1:], (), "", "--force")
        return None
    if sub in ("fetch", "pull", "clone", "ls-remote"):
        hit = _has(scan(rest)[0], "--upload-pack")
        return f"`git {sub} {hit}` runs a program of the caller's choosing" if hit else None
    if sub in _LOG_FAMILY:
        hit = _has(scan(rest, _LOG_VALUES, "SGnLO")[0], "--output")
        return f"`git {sub} {hit}` writes a file of the caller's choosing" if hit else None
    return None


# gh uses pflag: long options are exact, short ones cluster, and a value may follow as `=v`, the next word, or (short) the rest of the cluster.
_GH_DENIED = {
    ("pr", "merge"): "ship-bot is the only merger",
    ("repo", "delete"): "it deletes a repository",
    ("repo", "rename"): "it renames a repository",
    ("run", "delete"): "it deletes a run's record",
    ("label", "delete"): "labels are what ship-bot reads",
    ("label", "edit"): "labels are what ship-bot reads",
    ("release", "delete"): "it deletes a release",
    ("secret", "delete"): "it deletes a secret",
    ("secret", "remove"): "it deletes a secret",
    ("variable", "delete"): "it deletes a variable",
    ("variable", "remove"): "it deletes a variable",
}
# (path): (long flag, short letter, short letters that take a value, long flags that take a value, why)
_GH_FLAGGED = {
    ("pr", "close"): ("--delete-branch", "d", "cR", ("--comment", "--repo"), "it deletes the branch"),
    ("label", "create"): ("--force", "f", "cdR", ("--color", "--description", "--repo"), "it overwrites an existing label"),
    ("repo", "edit"): ("--visibility", "", "dh", ("--description", "--homepage", "--add-topic", "--remove-topic", "--default-branch"), "it changes who can see a repository"),
}
_API_VALUE_SHORT = "XHfFqtp"
_API_VALUE_LONG = ("--method", "--header", "--raw-field", "--field", "--jq", "--template", "--preview", "--input", "--hostname", "--cache")
# A mutation is a call: its name, then `(`. The same name inside a GraphQL string (a review reply quoting a rule) is text.
_GQL_STRING = re.compile(r'"""[\s\S]*?"""|"(?:\\.|[^"\\])*"')
_MERGE_MUTATION = re.compile(r"\b(?:mergePullRequest|\w*AutoMerge|enqueuePullRequest|mergeBranch)\s*\(")
_MERGE_ENDPOINT = re.compile(r"(?:^|/)pulls/[^/]+/merge/?(?:\?.*)?$|(?:^|/)merges/?(?:\?.*)?$")


def _gh_flags(args: list[str], value_short: str, value_long: tuple[str, ...]) -> tuple[dict[str, list[str]], list[str]]:
    """Flags (long name or short letter -> values, "" for a bare flag) and positionals."""
    flags: dict[str, list[str]] = {}
    positional: list[str] = []
    i = 0
    while i < len(args):
        a = args[i]
        if a == "--":
            positional += args[i + 1 :]
            break
        if a.startswith("--"):
            name, eq, value = a.partition("=")
            if not eq and name in value_long and i + 1 < len(args):
                i += 1
                value = args[i]
            flags.setdefault(name, []).append(value)
        elif a.startswith("-") and len(a) > 1:
            for j, ch in enumerate(a[1:]):
                if ch in value_short:
                    value = a[j + 2 :].lstrip("=")
                    if not value and i + 1 < len(args):
                        i += 1
                        value = args[i]
                    flags.setdefault(ch, []).append(value)
                    break
                flags.setdefault(ch, []).append("")
        else:
            positional.append(a)
        i += 1
    return flags, positional


def _gh_api(args: list[str]) -> str | None:
    flags, positional = _gh_flags(args, _API_VALUE_SHORT, _API_VALUE_LONG)
    if "--hostname" in flags:
        return "`gh api --hostname` sends the token to another host"
    methods = [m.strip().upper() for m in flags.get("X", []) + flags.get("--method", [])]
    if "DELETE" in methods:
        return "`gh api` with method DELETE deletes through the REST API"
    fields = flags.get("f", []) + flags.get("F", []) + flags.get("--raw-field", []) + flags.get("--field", [])
    method = methods[-1] if methods else ("POST" if fields or "--input" in flags else "GET")
    endpoint = positional[0] if positional else ""
    if method != "GET" and _MERGE_ENDPOINT.search(endpoint):
        return "`gh api` on a merge endpoint merges without ship-bot"
    if endpoint.strip("/") == "graphql":
        for field in fields:
            key, _, value = field.partition("=")
            if key == "query" and _MERGE_MUTATION.search(_GQL_STRING.sub('""', value)):
                return "`gh api graphql` with a merge mutation merges without ship-bot"
    if method != "GET" and "git/refs" in endpoint:
        for field in fields:
            key, _, value = field.partition("=")
            if key == "force" and value.strip().lower() not in ("false", "0", ""):
                return "`gh api` on git/refs with force is a force push"
    return None


def judge_gh(args: list[str]) -> str | None:
    path: list[str] = []
    i = 0
    while i < len(args) and len(path) < 2:
        a = args[i]
        if a in ("-R", "--repo"):
            i += 2
            continue
        if not a.startswith("-"):
            path.append(a)
            if a == "api":
                break
        i += 1
    rest = args[i + 1 :] if path and path[-1] == "api" else args[i:]
    if path[:1] == ["api"]:
        return _gh_api(rest)
    key = tuple(path)
    if key in _GH_DENIED:
        return f"`gh {' '.join(key)}`: {_GH_DENIED[key]}"
    if key in _GH_FLAGGED:
        long_flag, short, value_short, value_long, why = _GH_FLAGGED[key]
        flags, _ = _gh_flags(rest, value_short, value_long)
        on = [v for v in flags.get(long_flag, []) + (flags.get(short, []) if short else []) if v.lower() != "false"]
        if on:
            return f"`gh {' '.join(key)} {long_flag}`: {why}"
    return None


_CLAUDE_NO_SESSION = {"--version", "-v", "--help", "-h", "mcp", "update", "doctor", "install", "plugin", "config", "setup-token", "auth"}


def _claude_launches(cmds: list, depth: int) -> list[list[str]]:
    """Arguments of every interactive `claude` the commands start, reading through `sh -c` strings."""
    found: list[list[str]] = []
    if depth > MAX_DEPTH:
        return found
    for c in cmds:
        name, args = _split_head(c)
        if name == "claude":
            if not any(a in _CLAUDE_NO_SESSION for a in args[:1]) and not any(a in ("--version", "-v", "--help", "-h") for a in args):
                found.append(args)
        elif name in _SHELLS:
            script = _shell_script(args)
            if script:
                sub: list = []
                try:
                    parse(script, sub, depth + 1)
                except Unparsed:
                    continue  # this check never voids the rest of the line
                found += _claude_launches(sub, depth + 1)
    return found


def _outlive(args: list[str]) -> bool:
    return any(a == "--outlive-parent" or (a.startswith("--outlive-parent=") and a.split("=", 1)[1].lower() not in ("false", "0", "no")) for a in args)


def _shell_script(args: list[str]) -> str | None:
    """The `-c` script of a shell's arguments, found as `judge` does: option words only, up to the first non-option word."""
    j = 0
    while j < len(args):
        a = args[j]
        if not a:
            break
        if a.startswith("-") and not a.startswith("--") and "c" in a:
            return args[j + 1] if j + 1 < len(args) else ""
        if a[:1] in "-+" and not a.startswith(("--", "++")) and a[-1:] in "oO":
            j += 1  # -o pipefail, -euo pipefail, -O extglob: the next word is the option's value
        elif a[:1] not in "-+":
            break
        j += 1
    return None


def _hc_claude(hc_args: list[str], inner: list[str], depth: int) -> str | None:
    """`hc run ... -- claude` starts a session as a child of the terminal; without `--outlive-parent` (on hc or on claude) it dies with it."""
    if len(inner) == 1 and re.search(r"\s", inner[0]):
        cmds: list = []
        parse(inner[0], cmds, depth + 1)
    else:
        cmds = [inner]
    launches = _claude_launches(cmds, depth + 1)
    if not launches or _outlive(hc_args):
        return None
    if all(_outlive(a) for a in launches):
        return None
    return "KILL:`hc run ... -- claude` without `--outlive-parent` ends the session with the terminal that started it"


def judge(words: list[str], depth: int = 0) -> str | None:
    """Why one simple command is refused, or None."""
    if depth > MAX_DEPTH:
        return None
    i = 0
    while i < len(words) and (words[i] in _KEYWORDS or _ASSIGN.match(words[i])):
        i += 1
    words = words[i:]
    if not words:
        return None
    name, args = words[0].rsplit("/", 1)[-1], words[1:]
    if name == "command" and any(a in ("-v", "-V") for a in args[:1]):
        return None  # looks the name up, runs nothing
    if name == "pkill":
        return "KILL:`pkill` matches processes by pattern and can signal other sessions (BSD pkill reads every word after the pattern as one more pattern)"
    if name == "killall" and _killall_reaches_sessions(args):
        return "KILL:`killall` of this target signals other sessions too"
    if name == "kill" and not _probe(args) and any(PGREP in a for a in args):
        return "KILL:`kill` of a `pgrep` result signals every process the pattern matches, other sessions included"
    if name == "git":
        return judge_git(args)
    if name == "gh":
        return judge_gh(args)
    if name in _PREFIXES:
        j = 0
        takes = _PREFIX_VALUES.get(name, ())
        while j < len(args) and (args[j].startswith("-") or _ASSIGN.match(args[j])):
            j += 2 if args[j] in takes else 1
        if name == "timeout":
            j += 1  # the duration
        return judge(args[j:], depth + 1)
    if name in _SHELLS:
        script = _shell_script(args)
        return _judge_nested(script, depth + 1) if script is not None else None
    if name == "eval":
        return _judge_nested(" ".join(args), depth + 1)
    if name == "ssh":
        for a in args[1:]:
            if re.search(r"\s", a):
                why = _judge_nested(a, depth + 1)
                if why:
                    return why
        return None
    if name == "hc":
        if args[:1] and args[0] in ("run", "exec") and "--" in args:
            inner = args[args.index("--") + 1 :]
            if len(inner) == 1 and re.search(r"\s", inner[0]):
                return _judge_nested(inner[0], depth + 1) or _hc_claude(args, [inner[0]], depth)  # hc run -- 'git push -f ...'
            return judge(inner, depth + 1) or _hc_claude(args, inner, depth)
        return None
    if name == "gate-run":
        inner = args[1:]
        if len(inner) == 1:
            return _judge_nested(inner[0], depth + 1)
        return judge(inner, depth + 1)
    return None


_XARGS_VALUE = {"--max-args", "--max-procs", "--replace", "--delimiter"}
_XARGS_VALUE_SHORT = re.compile(r"-[^-InLPsEdaJRSeil]*[InLPsEdaJRS]$")  # `-n`, `-rn`: the last letter of the cluster takes the next word


def _probe(args: list[str]) -> bool:
    """`kill -0` sends nothing. Only the signal position counts: a later `-0` is the caller's process group."""
    return args[:1] == ["-0"] or args[:2] in (["-s", "0"], ["-n", "0"])


# names whose `killall` takes out other sessions; `killall Dock` and the like stay routine
_SESSION_NAMES = {"claude", "node", "hc", "herdr"}


def _killall_reaches_sessions(args: list[str]) -> bool:
    """BSD killall reads options only up to the first name, and the last signal among them wins: `-0` sends nothing
    only if no later option replaces it. `-s` (BSD show-only, a signal on Linux) counts as a signal."""
    names, broad, regex, probe, j = [], False, False, False, 0
    while j < len(args) and args[j].startswith("-"):
        a = args[j]
        letter = a[1:2]
        if letter in ("u", "t", "c"):  # value attached, or the next word
            value = a[2:]
            if not value:
                j += 1
                value = args[j] if j < len(args) else ""
            if letter == "c":
                names.append(value)
            else:
                broad = True
        elif letter == "m":
            regex = True  # names are regular expressions: unreadable reach
        elif letter not in ("d", "e", "q", "v", "z") and a != "-I":  # -INT is not -I
            probe = a == "-0"
        j += 1
    if j + 1 < len(args) and args[j][:1] in (DYN, "$"):
        probe = False  # `-0 ${SIG:--9} claude`: the variable can hold a later signal
    if probe:
        return False
    if regex:
        return True
    names += args[j:]
    if broad and not names:
        return True  # everything that user or terminal runs
    return any(n.lower() in _SESSION_NAMES for n in names)


def _xargs_kills(args: list[str]) -> bool:
    """xargs runs `kill` with signal-sending arguments: its command word, after its own options, is kill and not the `-0` probe."""
    j = 0
    while j < len(args) and args[j].startswith("-"):
        j += 2 if args[j] in _XARGS_VALUE or _XARGS_VALUE_SHORT.match(args[j]) else 1
    name, rest = _split_head(args[j:])  # `xargs sudo kill`, `xargs env kill`
    if name in _SHELLS:  # `xargs sh -c 'kill {}'`
        commands: list = []
        try:
            parse(_shell_script(rest) or "", commands, 1)
        except Unparsed:
            return False  # this check never voids the rest of the line
        return any(n == "kill" and not _probe(r) for n, r in map(_split_head, commands))
    return name == "kill" and not _probe(rest)


UNREAD = "UNREAD:the script it passes to a shell can't be read (an unbalanced quote, bracket or heredoc), and the rest of the line would run unread"


def _judge_nested(text: str, depth: int) -> str | None:
    """judge_text for a script inside the line. Unreadable is a refusal here: raised, it would let the whole line pass."""
    try:
        return judge_text(text, depth)
    except Unparsed:
        return UNREAD


def judge_text(text: str, depth: int = 0) -> str | None:
    commands: list = []
    parse(text, commands, depth)
    unread = None
    for words in commands:
        why = judge(words, depth)
        if why == UNREAD:
            unread = why  # a later command may have a more useful reason
        elif why:
            return why
    # a pgrep earlier in this pipeline, or a pgrep substitution in one of its words; kept per substitution,
    # so a substitution's own commands neither start nor end the pipeline around it
    seen: dict = {}
    for words in commands:
        if all(w in _CLOSERS for w in words):
            continue  # `done | xargs kill`: the loop or group's output is what is piped
        group = getattr(words, "group", None)
        name, args = _split_head(words)
        before = seen.get(group, False) if getattr(words, "piped", False) else False
        if name == "xargs" and before and _xargs_kills(args):
            return "KILL:`pgrep ... | xargs kill` signals every process the pattern matches, other sessions included"
        seen[group] = before or name == "pgrep" or any(PGREP in w for w in words)
    return unread


def verdict(command: str) -> str | None:
    """Return why the command is refused, or None to let it pass. A line that is itself unreadable passes."""
    try:
        return judge_text(command)
    except (Unparsed, RecursionError, IndexError):
        return None


# ---- naming the Read rule behind a refusal (plan row 1.768) -------------------
#
# Claude Code applies the `Read(...)` denies in settings.json to the files a shell command reads, and refuses the
# whole line without naming the rule. This part never decides: it adds a note beside whatever Claude Code decides.
# Which programs and words count was measured on Claude Code 2.1.358 (README). Unsure is silent.

SETTINGS = "~/.claude/settings.json"
_READS_ALL = {
    "cat", "head", "tail", "wc", "ls", "stat", "sort", "diff", "nl", "cut", "uniq", "file", "cmp", "strings",
    "hexdump", "od", "tac", "column", "paste", "base64",
}
# the first word that isn't an option is a pattern or a script, not a file; the options whose next words are values, and how many
_GREP_VALUES = {"-A": 1, "-B": 1, "-C": 1, "-m": 1, "--max-count": 1, "-e": 1, "--regexp": 1}
_READS_AFTER_PATTERN = {
    **dict.fromkeys(("grep", "egrep", "fgrep"), {**_GREP_VALUES, "--include": 1}),
    "rg": {**_GREP_VALUES, "-g": 1, "--glob": 1, "-t": 1, "--type": 1},
    "sed": {"-e": 1},
    "awk": {"-F": 1, "-v": 1},
    "jq": {"--arg": 2, "--indent": 1},
}
_PATTERN_OPTIONS = {"-e", "--regexp", "-f"}  # given one of these, no word is the pattern
_FIND_PATHS = {"-path", "-ipath", "-wholename", "-newer", "-anewer", "-samefile"}
_READ_WRAPPERS = {"env", "nohup", "nice", "command", "timeout"}
_READ_KEYWORDS = _KEYWORDS - {"{", "}", "fi", "done"}


_VARIABLE = re.compile(r"\$([A-Za-z_]\w*)")
_BRACES = re.compile(r"\{([^{}]*)\}")
_ELEMENT = re.compile(r"[A-Za-z_]\w{0,80}\[[^\]\s;]{0,80}\]\+?=")
_NAME = re.compile(r"[A-Za-z_]\w*")


def _variables_used(text: str) -> tuple[set[str], set[str]] | None:
    r"""The variables a line uses, and the names after a `$` that is text (`'$x'`, `\\$x`). None when it holds syntax that makes Claude Code skip the Read rules for the whole line.

    Read only to stay silent there: `echo $?; tail x.log` runs, `echo "$?"; tail x.log` is refused.
    """
    names: set[str] = set()
    literal: set[str] = set()
    i, n = 0, len(text)
    word = None  # where the current word starts
    bare: list[str] = []  # its unquoted text
    lead, assigns, target = True, False, False  # before the command name; in an assignment; in a redirection's target
    while i <= n:
        c = text[i] if i < n else "\n"
        if c in " \t\n;&|<>":
            if word is not None:
                typed = text[word:i]
                if any("," in b or ".." in b for b in _BRACES.findall("".join(bare))) or (lead and typed in ("{", "case", "select", "function")):
                    return None
                if not target and not assigns and typed not in _READ_KEYWORDS and typed != "export":
                    lead = False
                word, bare, assigns, target = None, [], False, False
            if c in "\n;&|":
                lead = True
            if c in "<>":
                heredoc = None if text.startswith("<<<", i) else _HEREDOC.match(text, i)
                if text.startswith("(", i + 1):
                    return None
                if heredoc:
                    line_end = text.find("\n", heredoc.end())
                    if (heredoc.group(2) or heredoc.group(3)) is None or text[heredoc.end() : line_end].strip():
                        return None
                    i, lead = _skip_heredoc(text, heredoc), True
                    continue
                while text[i + 1 : i + 2] and text[i + 1] in "<>|&":
                    i += 1
                target = True
            i += 1
            continue
        if word is None:
            if c == "#":
                i = text.find("\n", i)
                if i < 0:
                    break
                continue
            word = i
            assigns = lead and _ASSIGN.match(text[i : i + 80]) is not None
            if lead and (_ELEMENT.match(text, i) or text.startswith(("IFS=", "PATH="), i)):
                return None
        if c in "()" or text.startswith("\\\n", i):
            return None
        if c == "\\":
            literal.update(_VARIABLE.findall(text[i + 1 : i + 80])[:1] if text[i + 1 : i + 2] == "$" else ())
            i += 2
        elif c == "'":
            end = text.find("'", i + 1)
            if end < 0:
                return None
            literal.update(_VARIABLE.findall(text[i:end]))
            i = end + 1
        elif c == '"':
            end = _close_dquote(text, i + 1)
            i += 1
            while i < end:
                name = _NAME.match(text, i + 1) if text[i] == "$" else None
                if name:
                    names.add(name.group())
                elif text[i] == "`" or (text[i] == "$" and text[i + 1] in "({0123456789@*#!$-"):
                    return None
                if text[i] == "\\" and text[i + 1] == "$":
                    literal.update(_VARIABLE.findall(text[i + 1 : i + 80])[:1])
                i += 2 if text[i] == "\\" else 1
            i = end + 1
        elif c == "`":
            if not assigns:
                return None
            i = _close_tick(text, i + 1) + 1
        elif c == "$":
            name = _NAME.match(text, i + 1)
            arithmetic = _arith_end(text, i + 3) if text.startswith("$((", i) else None
            if name and not target:
                names.add(name.group())
                i = name.end()
            elif arithmetic:
                i = arithmetic
            elif assigns and text.startswith("$(", i):
                i = _close_dollar(text, i)
            elif assigns and text[i + 1 : i + 2] in ("?", "!"):
                i += 2
            else:
                return None
        else:
            bare.append(c)
            i += 1
    return names, literal


def _path_words(name: str, args: list[str]) -> list[str]:
    """The arguments Claude Code reads as files, for the programs it knows."""
    if name in _READS_ALL:
        return [a for a in args if a[:1] != "-"]
    if name in ("cp", "mv"):
        return [a for a in args if a[:1] != "-"][:-1]  # the last one is written
    if name == "find":
        start = next((k for k, a in enumerate(args) if a[:1] in ("-", "(", "!")), len(args))
        return args[:start] + [args[k + 1] for k in range(start, len(args) - 1) if args[k] in _FIND_PATHS]
    if name in _READS_AFTER_PATTERN:
        takes, files, pattern, i = _READS_AFTER_PATTERN[name], [], False, 0
        while i < len(args):
            a = args[i]
            if a in takes or a == "-f":
                pattern = pattern or a in _PATTERN_OPTIONS
                if a == "-f":
                    files += args[i + 1 : i + 2]  # the patterns or the script are in that file
                i += takes.get(a, 1)
            elif a[:1] == "-" or not a:
                pattern = pattern or a.startswith("--regexp=")
            elif pattern:
                files.append(a)
            else:
                pattern = True
            i += 1
        return files
    return []


def _reads(words: list[str]) -> tuple[list[str], str | None]:
    """(the words one simple command reads as files, the folder `git -C` moves to)."""
    i = 0
    while i < len(words):
        if words[i] in _READ_KEYWORDS or _ASSIGN.match(words[i]):
            i += 1
        elif words[i] in _READ_WRAPPERS:
            takes, wrapper = _PREFIX_VALUES.get(words[i], ()), words[i]
            i += 1
            while i < len(words) and words[i].startswith("-"):
                i += 2 if words[i] in takes else 1
            i += wrapper == "timeout"  # the duration
            if wrapper == "command" and words[i - 1] in ("-v", "-V"):
                return [], None  # looks the name up, runs nothing
        else:
            break
    name, args = (words[i], words[i + 1 :]) if i < len(words) else ("", [])
    if name != "git":
        return _path_words(name, args), None
    folder = None
    while args[:1] and args[0].startswith("-"):
        if args[0] == "-C":
            folder = args[1] if len(args) > 1 else None
        args = args[2 if args[0] in _GIT_GLOBAL_VALUES or args[0] == "-c" else 1 :]
    if args[:1] == ["diff"]:
        return [a for a in args[1:] if a[:1] != "-"], folder  # a branch or a `:!x.log` counts too, by its text
    if args[:1] == ["grep"]:
        return _path_words("grep", args[1:]), folder
    return [], folder


def _rule_regex(pattern: str, home: str) -> re.Pattern | None:
    """A `//absolute` or `~/home` rule as a regex for a path it names or anything under one; None for a form this hook doesn't read."""
    if pattern.startswith("//"):
        pattern = pattern[1:]
    elif pattern.startswith("~/"):
        pattern = home + pattern[1:]
    else:
        return None
    if re.search(r"[\[\]{}\\!]", pattern):
        return None
    out = ""
    for part in re.split(r"(/\*\*(?=/)|/\*\*$|\*|\?)", pattern):
        out += {"/**": "(?:/[^/]+)*", "*": "[^/]*", "?": "[^/]"}.get(part, re.escape(part))
    return re.compile(out + r"(?:/.*)?\Z", re.S | re.I)  # Claude Code ignores case too


def _read_denies(home: str) -> list[tuple[str, re.Pattern]]:
    with open(SETTINGS.replace("~", home, 1), encoding="utf-8") as f:
        deny = json.load(f)["permissions"]["deny"]
    rules = []
    for rule in deny:
        if isinstance(rule, str) and rule.startswith("Read(") and rule.endswith(")"):
            regex = _rule_regex(rule[5:-1], home)
            if regex:
                rules.append((rule, regex))
    return rules


def _expand(word: str, variables: dict) -> str | None:
    """The word with the variables this line set put in; None when some of it is only known to the shell."""
    if word.count("$") > 32:
        return None
    try:
        word = _VARIABLE.sub(lambda m: variables[m.group(1)], word)
    except KeyError:
        return None
    return None if DYN in word or "$" in word or len(word) > 1024 else word  # longer than any path


def _resolve(word: str, cwd: str, home: str) -> str | None:
    """The absolute path a word names, cut at the folder before its first wildcard."""
    if word == "~" or word.startswith("~/"):
        word = home + word[1:]
    glob = re.search(r"[*?\[]", word)
    if glob:
        word = word[: glob.start()].rpartition("/")[0]
        if not word:
            return None
    return os.path.normpath(os.path.join(cwd, word)) if word else None


# give a variable a value this hook doesn't follow
_RESETS = {"for", "read", "unset", "local", "declare", "typeset", "readonly", "printf", "getopts", "mapfile", "readarray", "let"}
_RUNS_TEXT = {"eval", "source", "."}  # can set any variable


def denied_read(command: str, cwd: str, home: str) -> tuple[str, str, bool] | None:
    """(rule, word, whether this line also writes that file) for the first file the line reads that a Read deny fits."""
    commands: list = []
    parse(command, commands)
    scanned = _variables_used(command)
    if scanned is None:
        return None
    used, literal = scanned
    rules = _read_denies(home)
    variables, written, found, moved = {"PWD": cwd, "HOME": home}, set(), None, False
    known, changed, clear = {"PWD", "HOME"}, set(), set()  # Claude Code fills in a variable set to one plain text, before any `cd`
    for words in commands:
        if not words.top:
            continue
        lead = 0
        while lead < len(words) - 1 and words[lead] in _READ_KEYWORDS:
            lead += 1
        typed = words[lead:]
        if typed[0] in _RESETS:
            changed |= {w.partition("=")[0].rstrip("+") for w in typed[1:]}
        if typed[0] in _RUNS_TEXT:
            changed |= set(variables) - {"PWD", "HOME"}
        settings = typed[1:] if typed[0] == "export" else typed
        if all(_ASSIGN.match(w) for w in settings):
            for w in settings:
                key, _, value = w.partition("=")
                value = None if key.endswith("+") else _expand(value, variables)
                key = key.rstrip("+")
                if value is None or moved or variables.get(key, value) != value:
                    changed.add(key)
                known.add(key)
                variables[key] = value or ""
            continue
        if typed[0] in ("cd", "pushd"):
            moved = True
            target = _expand(typed[1], variables) if len(typed) == 2 else None
            target = target and _resolve(target, cwd, home)
            if not target or typed[1] == "-":
                break  # the rest of the line runs in a folder this hook can't name
            cwd = variables["PWD"] = target
            continue
        files, folder = _reads(words)
        base = cwd if folder is None else _resolve(_expand(folder, variables) or "", cwd, home)
        for word, where in [(w, base) for w in files] + [(w, cwd) for w in words.stdin if words[0] not in _CLOSERS]:
            value = _expand(word, variables)
            path = value and where and _resolve(value, where, home)
            for rule, regex in rules if path else ():
                if not found and path not in clear and regex.match(path):
                    found = rule, word if word == value else f"{word} ({value})", path in written
            clear.add(path)
        outputs = list(words.writes) + ([a for a in words[1:] if a[:1] != "-"] if words[0] == "tee" else [])
        written |= {_resolve(v, cwd, home) for v in (_expand(w, variables) for w in outputs) if v}
    return found if used <= known - changed and not literal & known else None


MESSAGE = (
    "argv-guard (plan row 5.14) refused this command: {why}. "
    "settings.json denies this class of command, and the guard reads the parsed "
    "arguments, so an abbreviated, clustered, quoted or wrapped spelling counts too. "
    "Instead: push a branch, open a PR and add the label; ship-bot is the only merger. "
    "To drop local work, say what would be lost and let the owner decide. "
    "If this was text you were writing (a PR body, a doc, a search pattern), keep it "
    "inside quotes as an argument, or write it with the Write tool and pass the file."
)


KILL_MESSAGE = (
    "argv-guard (plan row 5.14) refused this command: {why}. "
    "Instead: read the pid first (`pgrep -fl <name>`), then `kill <pid>` for a process this session started. "
    "Start a long-lived session with `hc run --outlive-parent -- claude`. "
    "If this was text you were writing, keep it inside quotes as an argument."
)


UNREAD_MESSAGE = (
    "argv-guard (plan row 5.14) refused this command: {why}. "
    "Instead: balance the quotes, or write the script to a file with the Write tool and run the file."
)


READ_NOTE = (
    "argv-guard (plan row 1.768): if Claude Code refused this command and named no rule, the likely reason is the settings rule "
    "{rule}, which fits the word `{word}`. A Read deny covers files a shell command reads, and one such word refuses the "
    "whole line, so nothing on it ran. {fix} Leave that file unread, and don't stop to ask the owner about it. "
    "If the word is a pattern or a branch, not a file, respell the line without it."
)
READ_FIX_OUTPUT = "Send that output to a `.txt` file instead, or run the other steps on their own."
READ_FIX = "Run the other steps on their own, without that word."
READ_FIX_LATER = " When a command of yours makes output to read later, send it to a `.txt` file."
_OUTPUT_RULE = re.compile(r"/\*\.log\)\Z")  # the one denied kind that is a command's own output; never `*.env` or `*.pem`


def read_note(command: str, cwd: str) -> str | None:
    home = os.path.expanduser("~")
    found = denied_read(command, cwd or "/", home)
    if not found:
        return None
    rule, word, own = found
    fix = READ_FIX
    if _OUTPUT_RULE.search(rule):  # for any other rule that would be another way to read the file
        fix = READ_FIX_OUTPUT if own else READ_FIX + READ_FIX_LATER
    return READ_NOTE.format(rule=rule, word=word, fix=fix)


def main() -> int:
    try:
        payload = json.load(sys.stdin)
        if payload.get("tool_name", "Bash") not in ("Bash", "Monitor"):
            return 0
        command = (payload.get("tool_input") or {}).get("command") or ""
        why = verdict(command) if isinstance(command, str) else None
    except Exception:  # fail open: a broken guard must not block every session
        return 0
    if why:
        kind, _, rest = why.partition(":")
        message = {"KILL": KILL_MESSAGE, "UNREAD": UNREAD_MESSAGE}.get(kind)
        why = rest if message else why
        print(
            json.dumps(
                {
                    "hookSpecificOutput": {
                        "hookEventName": "PreToolUse",
                        "permissionDecision": "deny",
                        "permissionDecisionReason": (message or MESSAGE).format(why=why),
                    }
                }
            )
        )
        return 0
    if payload.get("tool_name", "Bash") != "Bash":
        return 0  # Monitor wasn't measured
    try:
        note = read_note(command, payload.get("cwd"))
        if note:  # no permissionDecision: Claude Code's own rules decide, as they would without this hook
            print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "additionalContext": note}}))
    except Exception:  # no note is the state before this hook had one
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
