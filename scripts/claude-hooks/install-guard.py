#!/usr/bin/env python3
"""Nothing new is installed on this Mac before it is checked (plan row 1.790).

Claude Code user-level PreToolUse hook on Bash and Monitor. Live copy: ~/.claude/hooks/install-guard.py, beside
argv-guard.py, whose shell parser it uses, and new-packages/, the checker's 3 files from scripts/gates/.

It finds the commands that bring in a package and hands them to check-session-install.mjs, which lists every version
they would install, dependencies included, and passes when none is known malware and all are at least 7 days old.

  npm install <name>, npx <name>, npm exec, npm init <name>    resolved and checked, then allowed as typed
  npm ci, npm install                                          what the lockfile adds to origin's default branch
  pip install, python -m pip install, pipx, uv, uvx            resolved from wheels and checked
  curl ... | sh, sh -c "$(curl ...)", sh <(curl ...)           refused: save it, read it, then run the file
  brew install, pnpm, yarn, bun                                refused: nothing here can check them

Not an install, so never read further: a program already in node_modules/.bin (`npx playwright`), `--package-lock-only`,
`--dry-run`, and the words `npm install` inside a commit message, a PR body, a heredoc or a search.

`SECURITY_FIX=GHSA-xxxx-xxxx-xxxx npm install ...` lets a fix younger than 7 days through when that advisory names one
of the young packages. Malware is refused all the same. Each use is a line in ~/.claude/new-package-exceptions.jsonl.

A line it can't parse passes, as in argv-guard: a false refusal blocks every session. Once a line is known to install
something, a checker that is missing, slow or broken refuses it: "could not check" is never a pass.

Not covered: an install inside a script file, a Makefile or `npm run`; ssh to another host; Python run on a downloaded
file; cargo, gem and go, which nothing here uses.
"""
from __future__ import annotations

import datetime
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys

HERE = os.path.dirname(os.path.realpath(__file__))
LOG = "~/.claude/new-package-exceptions.jsonl"
MAX_CHOICES = 30  # a loop over more names than this is not followed
CHECK_SECONDS = 50  # under the 60 in install-guard.settings.json: a hook that runs out of time there lets the command run

# Most commands name none of these, so they cost one search and no parser.
_MENTIONS = re.compile(r"\b(npm|npx|pnpm|yarn|bun|bunx|pip[\d.]*|pipx|uv|uvx|brew|curl|wget)\b")

_NPM_INSTALL = {"install", "i", "in", "ins", "inst", "insta", "instal", "isnt", "isnta", "isntal", "isntall", "add", "install-test", "it"}
_NPM_CI = {"ci", "clean-install", "ic", "install-clean", "isntall-clean", "install-ci-test", "cit", "clean-install-test", "sit"}
_NPM_UPDATE = {"update", "up", "upgrade", "udpate"}
_NPM_EXEC = {"exec", "x"}
_NPM_INIT = {"init", "create", "innit"}
_NPM_VALUES = {"--prefix", "-C", "-w", "--workspace", "--registry", "--cache", "--omit", "--include", "--loglevel", "--tag", "--before",
               "--userconfig", "--script-shell", "--install-strategy"}
_PIP_VALUES = {"-r", "--requirement", "-c", "--constraint", "-e", "--editable", "-t", "--target", "-i", "--index-url", "--extra-index-url",
               "-f", "--find-links", "--prefix", "--root", "--python", "--platform", "--python-version", "--log", "--cache-dir", "--timeout",
               "--retries", "--progress-bar", "--report", "--src", "--no-binary", "--only-binary", "--upgrade-strategy", "-d", "--dest"}
_PIP_KEPT = {"-r", "--requirement", "-c", "--constraint", "-e", "--editable"}  # these say what is installed
_SHELLS_AND_RUNTIMES = {"bash", "sh", "zsh", "dash", "ksh", "python", "python3", "node", "perl", "ruby"}

NO_CHECK = "nothing here can check {tool}. npm and pip installs are checked; for anything else, ask the owner, who can run it himself"
PIPED = ("it runs a download nobody has read. Save it to a file (`curl -fsSL <url> -o <file>`), read the file, then run it. "
         "Prefer the npm or PyPI package, which is checked")
LOCK_FIRST = ("`{what}` picks new versions as it installs them. Run `npm install --package-lock-only --ignore-scripts --before={week} <names>`, "
              "which only writes the lockfile, then `npm ci`, which is checked")


class Refuse(Exception):
    """This command can't be allowed, whatever the checker says."""


def _argv_guard():
    spec = importlib.util.spec_from_file_location("argv_guard", os.path.join(HERE, "argv-guard.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _week_ago() -> str:
    return (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=7)).strftime("%Y-%m-%d")


def _options(args: list[str], values: set[str]) -> tuple[dict[str, list[str]], list[str]]:
    """(options with their values, the other words). `--` ends the options."""
    options: dict[str, list[str]] = {}
    words: list[str] = []
    i = 0
    while i < len(args):
        a = args[i]
        if a == "--":
            words += args[i + 1 :]
            break
        if a.startswith("-") and a != "-":
            name, eq, value = a.partition("=")
            if not eq and name in values and i + 1 < len(args):
                i += 1
                value = args[i]
            options.setdefault(name, []).append(value)
        else:
            words.append(a)
        i += 1
    return options, words


def _on(options: dict, *names: str) -> bool:
    return any(n in options and options[n][-1] != "false" for n in names)


def _is_local(spec: str) -> bool:
    return spec.startswith((".", "/", "~", "file:"))


def _installed(spec: str, cwd: str) -> bool:
    """Is this program already in a node_modules above `cwd`, at the version asked for?"""
    m = re.match(r"^((?:@[^/]+/)?[^@/]+)(?:@(.+))?$", spec)
    if not m:
        return False
    name, version = m.groups()
    here = cwd
    while True:
        modules = os.path.join(here, "node_modules")
        try:
            with open(os.path.join(modules, name, "package.json"), encoding="utf-8") as f:
                if version in (None, json.load(f).get("version")):
                    return True
        except (OSError, ValueError):
            pass
        if version is None and os.path.lexists(os.path.join(modules, ".bin", name.rsplit("/", 1)[-1])):
            return True
        if os.path.dirname(here) == here:
            return False
        here = os.path.dirname(here)


def _npm(args: list[str], cwd: str) -> list[dict]:
    options, words = _options(args, _NPM_VALUES | {"-p", "--package", "-c", "--call"})
    sub, rest = (words[0], words[1:]) if words else ("", [])
    for flag in ("--prefix", "-C"):
        if flag in options:
            cwd = os.path.join(cwd, os.path.expanduser(options[flag][-1]))
    if sub in _NPM_EXEC:
        return _npx(args[args.index(sub) + 1 :], cwd)
    if _on(options, "--package-lock-only", "--dry-run", "--help", "-h"):
        return []
    before = options.get("--before", [None])[-1]
    if sub in _NPM_INIT:
        made = [w if w.startswith("@") and "/" not in w else re.sub(r"^(@[^/]+/)?", r"\1create-", w, count=1) for w in rest[:1]]
        return [{"kind": "npm", "specs": [re.sub(r"^(@[^/@]+)(@.*)?$", r"\1/create\2", m) for m in made], "before": before}] if made else []
    if sub in _NPM_UPDATE:
        raise Refuse(LOCK_FIRST.format(what=f"npm {sub}", week=_week_ago()))
    if sub in _NPM_CI:
        return [{"kind": "lockfile", "dir": cwd}]
    if sub not in _NPM_INSTALL:
        return []
    specs = [w for w in rest if not _is_local(w)]
    if specs:
        return [{"kind": "npm", "specs": specs, "before": before}]
    if rest or _on(options, "-g", "--global", "--location"):
        raise Refuse("a local folder or tarball brings dependencies this hook can't list. Add it to a package.json, write the lockfile with `npm install --package-lock-only --ignore-scripts`, then run `npm ci`")
    if not any(os.path.exists(os.path.join(cwd, f)) for f in ("package-lock.json", "npm-shrinkwrap.json")) or _manifest_changed(cwd):
        raise Refuse(LOCK_FIRST.format(what="npm install", week=_week_ago()).replace(" <names>", ""))
    return [{"kind": "lockfile", "dir": cwd}]


def _manifest_changed(cwd: str) -> bool:
    """package.json has edits the lockfile may not carry, so a plain `npm install` would resolve something new."""
    r = subprocess.run(["git", "diff", "--quiet", "HEAD", "--", "package.json"], cwd=cwd, capture_output=True, timeout=10)
    return r.returncode != 0


def _npx(args: list[str], cwd: str) -> list[dict]:
    options: dict[str, list[str]] = {}
    i = 0
    while i < len(args) and args[i].startswith("-") and args[i] != "--":  # after the program's name, options are its own
        name, eq, value = args[i].partition("=")
        if not eq and name in _NPM_VALUES | {"-p", "--package", "-c", "--call"} and i + 1 < len(args):
            i += 1
            value = args[i]
        options.setdefault(name, []).append(value)
        i += 1
    words = args[i + 1 :] if args[i : i + 1] == ["--"] else args[i:]
    if _on(options, "--no", "--no-install", "--help", "-h", "--version", "-v"):
        return []
    specs = options.get("-p", []) + options.get("--package", []) or words[:1]
    specs = [s for s in specs if not _is_local(s) and not _installed(s, cwd)]
    return [{"kind": "npm", "specs": specs, "before": options.get("--before", [None])[-1]}] if specs else []


def _pip(args: list[str], cwd: str) -> list[dict]:
    options, words = _options(args, _PIP_VALUES)
    if not words or words[0] not in ("install", "download", "wheel") or _on(options, "--dry-run", "--help", "-h"):
        return []
    if any(o in options for o in ("-i", "--index-url", "--extra-index-url", "-f", "--find-links")):
        raise Refuse("it installs from somewhere other than PyPI, which this hook can't check")
    kept = [w for o in _PIP_KEPT for v in options.get(o, []) for w in (o, v)]
    return [{"kind": "pip", "args": kept + words[1:], "dir": cwd}] if kept or words[1:] else []


def _python_names(tool: str, args: list[str], cwd: str) -> list[dict]:
    """pipx, uv and uvx."""
    values = _PIP_VALUES | {"--spec", "--from", "--with", "-p", "--with-requirements"}
    if tool == "uv" and args[:1] == ["pip"]:
        return _pip(args[1:], cwd)
    options, words = _options(args, values)
    extra = options.get("--with", [])
    if tool == "uv" and words[:2] == ["tool", "run"]:
        tool, words = "uvx", words[2:]
    if tool == "uvx":
        names = options.get("--from") or words[:1]
    elif tool == "uv":
        if words[:1] in (["sync"], ["lock"]) and not _on(options, "--dry-run"):
            raise Refuse(NO_CHECK.format(tool="a uv lockfile"))
        names = words[1:] if words[:1] == ["add"] else words[2:] if words[:2] == ["tool", "install"] else []
        extra = extra if words[:1] == ["run"] or names else []
    elif words[:1] == ["run"]:
        names = options.get("--spec") or words[1:2]
    elif words[:1] in (["install"], ["inject"]):
        names = options.get("--spec") or words[1:]
    elif words[:1] in (["upgrade"], ["upgrade-all"]):
        raise Refuse("it picks new versions as it installs them. Name the version: `pipx install --force <name>==<version>`")
    else:
        names = []
    names = [n.replace("@", "==", 1) if re.match(r"^[\w.-]+@\d", n) else n.removesuffix("@latest") for n in names + extra]
    return [{"kind": "pip", "args": names, "dir": cwd}] if names else []


def _simple(name: str, args: list[str], cwd: str) -> list[dict]:
    if name == "npm":
        return _npm(args, cwd)
    if name == "npx":
        return _npx(args, cwd)
    if re.fullmatch(r"pip[\d.]*", name):
        return _pip(args, cwd)
    if re.fullmatch(r"python[\d.]*", name) and "-m" in args[:4]:
        module = args[args.index("-m") + 1 :]
        return _pip(module[1:], cwd) if module[:1] == ["pip"] else _python_names("pipx", module[1:], cwd) if module[:1] == ["pipx"] else []
    if name in ("pipx", "uv", "uvx"):
        return _python_names(name, args, cwd)
    if name == "brew":
        words = [a for a in args if not a.startswith("-")]
        if words[:1] and words[0] in ("install", "reinstall", "upgrade", "bundle"):
            raise Refuse(NO_CHECK.format(tool="Homebrew"))
    if name in ("pnpm", "yarn", "bun", "bunx"):
        words = [a for a in args if not a.startswith("-")]
        if name == "bunx" or (name == "yarn" and not args) or words[:1] and words[0] in ("add", "install", "i", "dlx", "x", "update", "up", "create"):
            raise Refuse(NO_CHECK.format(tool=name))
    return []


def _locked(folder: str) -> set[str]:
    """The names and programs the lockfile in this folder provides."""
    try:
        with open(os.path.join(folder, "package-lock.json"), encoding="utf-8") as f:
            packages = json.load(f)["packages"]
    except (OSError, ValueError, KeyError):
        return set()
    names = {path.rpartition("node_modules/")[2] for path in packages if "node_modules/" in path}
    for entry in packages.values():
        names |= set(entry["bin"]) if isinstance(entry.get("bin"), dict) else set()
    return names


class Reader:
    """Walks every command a line runs, through the wrappers argv-guard reads.

    `cwds` is every folder a command may run in: a loop over plain names gives one each. argv-guard's parser doesn't
    say where a subshell ends, so a relative `cd` that leads nowhere is tried from the line's own folder too.
    """

    def __init__(self, guard, start: str):
        self.guard = guard
        self.start = start
        self.requests: list[dict] = []
        self.fix: str | None = None
        self.variables: dict[str, list[str] | None] = {"HOME": [os.path.expanduser("~")]}
        self.worktrees: dict[str, tuple[str, str]] = {}  # made on this line: folder -> (repository, ref)
        self.filled: dict[str, str] = {}  # folders whose node_modules an earlier command on this line fills -> where that lockfile can be read

    def known(self, word: str, cwds: list[str]) -> list[str]:
        """Every value a word can have, from the variables this line sets to plain text; [DYN] when only the shell knows."""
        values = [word]
        for name in dict.fromkeys(re.findall(r"\$([A-Za-z_]\w*)", word)):
            choices = cwds if name == "PWD" else self.variables.get(name)
            if not choices:
                return [self.guard.DYN]
            values = [re.sub(rf"\${name}(?!\w)", lambda _: c, v) for v in values for c in choices]
        return [self.guard.DYN] if len(values) > MAX_CHOICES or any(self.guard.DYN in v for v in values) else values

    def folders(self, word: str, cwds: list[str]) -> list[str]:
        out = []
        for value in self.known(word, cwds):
            for cwd in cwds:
                if self.guard.DYN in value or (self.guard.DYN in cwd and not os.path.isabs(os.path.expanduser(value))):
                    out.append(self.guard.DYN)
                    continue
                path = os.path.normpath(os.path.join(cwd, os.path.expanduser(value)))
                other = os.path.normpath(os.path.join(self.start, os.path.expanduser(value)))
                out.append(other if not os.path.isdir(path) and os.path.isdir(other) and path not in self.worktrees else path)
        return list(dict.fromkeys(out))

    def text(self, text: str, cwds: list[str], depth: int = 0) -> None:
        g = self.guard
        commands: list = []
        g.parse(text, commands, depth)
        downloads = False  # this pipeline began with curl or wget
        fetched = any(g._head(c) in ("curl", "wget") and c.group is not None for c in commands)
        for i, words in enumerate(commands):
            name, args = g._split_head(words)
            piped = getattr(words, "piped", False)
            if piped and downloads and name in _SHELLS_AND_RUNTIMES and not [a for a in args if not a.startswith("-") or a == "-c" or a == "-e"]:
                raise Refuse(PIPED)
            if name in g._SHELLS and piped and downloads and "-s" in args:
                raise Refuse(PIPED)
            downloads = name in ("curl", "wget") or (piped and downloads)
            if fetched and (name == "eval" or name in g._SHELLS) and any(g.DYN in a for a in args):
                raise Refuse(PIPED)
            after = commands[i + 1 : i + 2]
            if (name in g._SHELLS or name in ("source", ".")) and not args and after and g._head(after[0]) in ("curl", "wget") and _PROCESS_SUB.search(text):
                raise Refuse(PIPED)
            cwds = self.words(words, cwds, depth, subshell="(" in text)

    def words(self, words: list[str], cwds: list[str], depth: int, subshell: bool = False) -> list[str]:
        """Reads one command; returns the folders the next one may run in."""
        g = self.guard
        if depth > g.MAX_DEPTH:
            return cwds
        for w in words:
            if w.startswith("SECURITY_FIX="):
                self.fix = w.partition("=")[2]
        name, args = g._split_head(words)
        if not name:
            for m in (re.match(r"^([A-Za-z_]\w*)=(.*)$", w, re.S) for w in words):
                if m:
                    values = self.known(m[2], cwds)
                    self.variables[m[1]] = None if g.DYN in values[0] else values
        elif name == "for" and args[1:2] == ["in"]:
            values = [v for a in args[2:] for v in self.known(a, cwds)]
            self.variables[args[0]] = None if any(g.DYN in v or "*" in v for v in values) or not values else values
        elif name in ("cd", "pushd"):
            to = [a for a in args if not a.startswith("-")]
            return self.folders(to[0] if to else "~", cwds)
        elif name in g._SHELLS:
            script = g._shell_script(args)
            if script:
                self.text(script, cwds, depth + 1)
        elif name == "eval":
            self.text(" ".join(args), cwds, depth + 1)
        elif name in ("hc", "gate-run"):
            if name == "hc" and "--" not in args:
                return cwds
            options, inner = (args[: args.index("--")], args[args.index("--") + 1 :]) if name == "hc" else (args[:1], args[1:])
            given = options[options.index("--cwd") + 1 :][:1] if "--cwd" in options else options if name == "gate-run" else []
            there = self.folders(given[0], cwds) if given else cwds
            if len(inner) == 1:
                self.text(inner[0], there, depth + 1)
            elif inner:
                self.words(inner, there, depth + 1)
        elif name == "xargs":
            inner = [a for a in args if not a.startswith("-")]
            if inner[:1] and inner[0] in ("npm", "npx", "pip", "pip3") and _simple(inner[0], inner[1:] + ["x"], self.start):
                raise Refuse("the names come from another command, so the hook can't read them. Write them on the line")
        elif name == "link-modules":
            self.filled.update({c: c for c in cwds})
        elif name == "git":
            self.worktree(args, cwds)
        else:
            self.install(name, args, cwds, subshell)
        return cwds

    def worktree(self, args: list[str], cwds: list[str]) -> None:
        """`git worktree add <folder> <ref>`: the folder isn't there yet, but what its lockfile will say is known."""
        options, words = _options(args, {"-C", "-c", "-b", "-B", "--reason"})
        if words[:2] == ["worktree", "add"] and len(words) > 2:
            home = self.folders(options["-C"][-1], cwds) if "-C" in options else cwds
            for repo in home:
                for folder in self.folders(words[2], [repo]):
                    self.worktrees[folder] = (repo, words[3] if len(words) > 3 else "HEAD")

    def install(self, name: str, args: list[str], cwds: list[str], subshell: bool) -> None:
        g = self.guard
        spelled = [self.known(a, cwds) for a in args]
        count = max((len(v) for v in spelled), default=1)
        for i in range(count):
            line = [v[i % len(v)] for v in spelled]
            for cwd in cwds:
                for request in _simple(name, line, cwd):
                    if any(g.DYN in w for w in request.get("specs", request.get("args", []))):
                        raise Refuse("a name or version comes from `$(...)` or a variable, so the hook can't read it. Write it on the line")
                    if request["kind"] == "lockfile":
                        self.lockfile(request, subshell)
                    elif name == "npx" and any(set(request["specs"]) <= _locked(at) for d, at in self.filled.items() if cwd == d or cwd.startswith(d + os.sep)):
                        continue  # an `npm ci` before it on this line puts it there
                    elif request not in self.requests:
                        self.requests.append(request)

    def lockfile(self, request: dict, subshell: bool) -> None:
        folder = request["dir"]
        if self.guard.DYN in folder:
            raise Refuse("the folder comes from `$(...)` or a variable, so the hook can't find its lockfile. Write the path on the line")
        self.filled[folder] = folder
        made = next((w for w in self.worktrees if folder == w or folder.startswith(w + os.sep)), None)
        if made and not os.path.isdir(folder):
            repo, ref = self.worktrees[made]
            request = {"kind": "lockfile", "dir": repo, "ref": ref, "path": os.path.relpath(folder, made)}
            self.filled[folder] = os.path.join(repo, request["path"])
        elif not os.path.isdir(folder):
            raise Refuse(f"{folder} isn't there yet, so its lockfile can't be read. Run `npm ci` as a command of its own once it is")
        if subshell and folder != self.start and os.path.exists(os.path.join(self.start, "package-lock.json")):
            self.requests.append({"kind": "lockfile", "dir": self.start})  # a closed subshell may have put us back there
        if request not in self.requests:
            self.requests.append(request)


_PROCESS_SUB = re.compile(r"<\(\s*(?:curl|wget)\b")


def _check(requests: list[dict], fix: str | None) -> dict:
    """What check-session-install.mjs says. Anything but its own answer is "could not check"."""
    beside = (os.path.join(HERE, "new-packages"), os.path.join(HERE, "..", "gates"))
    script = next((p for d in beside if os.path.exists(p := os.path.join(d, "check-session-install.mjs"))), None)
    node = shutil.which("node") or os.path.expanduser("~/.local/bin/node")
    if not script or not os.path.exists(node):
        return {"code": 2, "lines": ["the checker or node is missing, so nothing was checked"]}
    try:
        r = subprocess.run([node, script], input=json.dumps({"requests": requests, "securityFix": fix}), capture_output=True, text=True, timeout=CHECK_SECONDS)
        result = json.loads(r.stdout)
        if result["code"] == 0 and r.returncode != 0:
            raise ValueError
        return result
    except subprocess.TimeoutExpired:
        return {"code": 2, "lines": [f"the check took over {CHECK_SECONDS} seconds. Install fewer packages at once, or try again"]}
    except (ValueError, KeyError, TypeError, OSError):
        return {"code": 2, "lines": ["the checker gave no answer, so nothing was checked"]}


def _log(fix: str, waived: list[str], command: str, cwd: str) -> None:
    at = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    with open(os.path.expanduser(LOG), "a", encoding="utf-8") as f:
        f.write(json.dumps({"at": at, "advisory": fix, "packages": waived, "cwd": cwd, "command": command[:300]}) + "\n")


def verdict(command: str, cwd: str) -> str | None:
    """Why the command is refused, or None."""
    if not _MENTIONS.search(command):
        return None
    reader = Reader(_argv_guard(), cwd)
    try:
        reader.text(command, [cwd])
    except Refuse as why:
        return str(why)
    except Exception:  # not a line this parser reads; argv-guard, the deny list and the classifier still see it
        return None
    if not reader.requests:
        return None
    result = _check(reader.requests, reader.fix)
    if result["code"] == 0:
        if result.get("waived"):
            try:
                _log(reader.fix or "", result["waived"], command, cwd)
            except OSError:
                return "the exception could not be logged, so it can't be used"
        return None
    lines = result["lines"][:8] + ([f"and {len(result['lines']) - 8} more"] if len(result["lines"]) > 8 else [])
    advice = {
        1: "Do not install it, by any route. Tell the owner the name and version",
        3: f"For older versions add `--before={_week_ago()}` (npm), or name one. For a security fix that can't wait, put `SECURITY_FIX=<its GHSA id>` before the command: it is logged",
    }.get(result["code"], "Not checked is not clean. Fix what it names, or try again when the registry answers")
    return "; ".join(lines) + ". " + advice


def main() -> int:
    try:
        payload = json.load(sys.stdin)
        if payload.get("tool_name", "Bash") not in ("Bash", "Monitor"):
            return 0
        command = (payload.get("tool_input") or {}).get("command")
        if not isinstance(command, str):
            return 0
        why = verdict(command, payload.get("cwd") or os.getcwd())
    except Exception as err:  # past the parser, so the line does install something
        why = f"the check itself failed ({type(err).__name__})"
    if why:
        print(json.dumps({"hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": f"install-guard (plan row 1.790) refused this command: {why}. Don't reach the same install another way.",
        }}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
