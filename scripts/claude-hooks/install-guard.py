#!/usr/bin/env python3
"""Nothing new is installed on this Mac before it is checked (plan row 1.790).

Claude Code user-level PreToolUse hook on Bash and Monitor. Live copy: ~/.claude/hooks/install-guard.py, beside
argv-guard.py, whose shell parser it uses, and new-packages/, the checker's 3 files from scripts/gates/.

It finds the commands that bring in a package and hands them to check-session-install.mjs, which lists every version
they would install, dependencies included, and passes when none is known malware and all are at least 7 days old.

  npm install <name>, npx <name>, npm exec, npm init <name>    resolved and checked, then allowed as typed
  npm ci, npm install, npm uninstall                           what the lockfile adds to origin's default branch
  pip install --only-binary=:all: <name>                       resolved from wheels, for the Python it installs into
  curl ... | sh, sh -c "$(curl ...)", sh <(curl ...)           refused: save it, read it, then run the file
  npm update, npm audit fix, npm dedupe                        refused: write the lockfile first, then npm ci
  brew, pnpm, yarn, bun, uv, pipx, poetry, conda               installs refused: nothing here can check them

Not an install, so never read further: a program already in node_modules/.bin (`npx playwright`), `--package-lock-only`,
`--dry-run`, and the words `npm install` inside a commit message, a PR body, a heredoc or a search.

The check reads the disk before the line runs. So an install that follows something on its own line that may change
what it installs (`git pull && npm ci`) is refused, and passes as a command of its own.

`SECURITY_FIX=GHSA-xxxx-xxxx-xxxx npm install ...` lets a fix younger than 7 days through when that advisory names it.
Malware is refused all the same. Each use is a line in ~/.claude/new-package-exceptions.jsonl.

A line it can't parse passes, as in argv-guard: a false refusal blocks every session. Once a line is known to install
something, a checker that is missing, slow or broken refuses it: "could not check" is never a pass.

Not covered: see the README, "install-guard.py".
"""
from __future__ import annotations

import datetime
import glob
import importlib.util
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.realpath(__file__))
LOG = "~/.claude/new-package-exceptions.jsonl"
MAX_CHOICES = 30  # a loop over more names than this is not followed
STARTED = time.monotonic()
CHECK_SECONDS = 50  # for the whole hook, under the 60 in install-guard.settings.json: a hook that runs out of time there lets the command run

# Most commands name none of these, so they cost one search and no parser.
_MENTIONS = re.compile(r"\b(npm|npx|pnpm|pnpx|corepack|yarn|bun|bunx|pip[\d.]*|pipx|uv|uvx|poetry|pipenv|conda|brew|curl|wget)\b")

_NPM_INSTALL = {"install", "i", "in", "ins", "inst", "insta", "instal", "isnt", "isnta", "isntal", "isntall", "add", "install-test", "it", "link", "ln"}
_NPM_CI = {"ci", "clean-install", "ic", "install-clean", "isntall-clean", "install-ci-test", "cit", "clean-install-test", "sit"}
_NPM_REMOVE = {"uninstall", "unlink", "remove", "rm", "r", "un", "prune"}  # these put the rest of the lockfile's tree on disk
_NPM_UPDATE = {"update", "up", "upgrade", "udpate", "dedupe", "ddp"}
_NPM_EXEC = {"exec", "x"}
_NPM_INIT = {"init", "create", "innit"}
# Every npm 10 and 11 option that takes the next word, from npm's own definitions. Any other option takes none.
_NPM_VALUES = {"--" + name for name in """_auth access allow-directory allow-file allow-git allow-remote allow-scripts also audit-level auth-type
    before browser ca cache cache-max cache-min cafile call cert cidr color cpu depth diff diff-dst-prefix diff-src-prefix diff-unified editor
    enjoy-by expect-result-count expires fetch-retries fetch-retry-factor fetch-retry-maxtimeout fetch-retry-mintimeout fetch-timeout git globalconfig
    heading https-proxy include init-author-email init-author-name init-author-url init-license init-module init-type init-version
    install-strategy key libc local-address location lockfile-version loglevel logs-dir logs-max maxsockets message min-release-age
    min-release-age-exclude name node-gyp node-options noproxy omit only orgs os otp pack-destination package packages password prefix preid
    provenance-file proxy reg registry replace-registry-host save-prefix sbom-format sbom-type scope scopes script-shell searchexclude searchlimit
    searchopts searchstaleness shell tag tag-version-prefix token-description umask user-agent userconfig viewer which workspace""".split()}
_NPM_VALUES |= {"-C", "-c", "-L", "-m", "-w"}
_NPM_SHORT = {"-d", "-dd", "-ddd", "-ws"}  # not several one-letter options in one word
_NPM_KEPT = {"--legacy-peer-deps", "--strict-peer-deps", "--force", "-f"}  # these change what npm picks
_NPM_REGISTRY = "https://registry.npmjs.org"

_PIP_VALUES = {"-r", "--requirement", "-c", "--constraint", "-e", "--editable", "-t", "--target", "-i", "--index-url", "--extra-index-url",
               "-f", "--find-links", "--prefix", "--root", "--python", "--platform", "--python-version", "--implementation", "--abi", "--log",
               "--cache-dir", "--timeout", "--retries", "--progress-bar", "--report", "--src", "--no-binary", "--only-binary",
               "--upgrade-strategy", "-d", "--dest", "-w", "--wheel-dir", "-C", "--config-settings", "--config-setting", "--proxy", "--cert",
               "--trusted-host", "--exists-action", "--client-cert", "--use-feature", "--use-deprecated", "--root-user-action",
               "--keyring-provider", "--global-option", "--uploaded-prior-to", "--group"}
_PIP_KEPT = {"--pre", "--no-deps", "--platform", "--python-version", "--implementation", "--abi", "--uploaded-prior-to"}  # these change what pip picks
_PIP_ELSEWHERE = {"-i", "--index-url", "--pypi-url", "--extra-index-url", "-f", "--find-links", "--no-index", "--group"}

# Package managers nothing here can check, and the words that make each install something.
_ANY = {"add", "install", "i", "ci", "dlx", "x", "create", "update", "up", "upgrade", "a", "dedupe", "import"}
_UNCHECKED = {
    "pnpm": _ANY, "yarn": _ANY, "bun": _ANY, "poetry": _ANY | {"sync"}, "pipenv": _ANY | {"sync", "lock"}, "conda": _ANY,
    "uv": {"add", "install", "sync", "lock", "run", "upgrade"}, "pipx": {"install", "inject", "run", "upgrade", "upgrade-all", "reinstall", "reinstall-all", "install-all"},
    "brew": {"install", "reinstall", "upgrade", "bundle"},
}
_PASS_THROUGH = {"workspace", "workspaces", "foreach", "global", "pip", "tool", "python", "self"}  # the verb comes after these

_SHELLS = {"bash", "sh", "zsh", "dash", "ksh"}
_RUNTIME = re.compile(r"python[\d.]*|node|perl|ruby")
_INTERPRETER = r"(?:bash|sh|zsh|dash|ksh|eval|source|\.|python[\d.]*|node|perl|ruby)"
_FETCHED_SCRIPT = re.compile(rf"(?:^|[\s;|&(/]){_INTERPRETER}(?:\s+-\S+)*\s+(?:<<<\s*)?[\"']?(?:\$\(|`|<\()\s*(?:curl|wget)\b")
_FETCHED_VALUE = re.compile(r"(?:^|[\s;|&(])([A-Za-z_]\w*)=[\"']?(?:\$\(|`)\s*(?:curl|wget)\b[^|]*?(?:\)|`)")
_HEREDOC_SCRIPT = re.compile(r"\|\s*(?:python[\d.]*|node|perl|ruby)\s+(?:-\s*)?<<")  # the heredoc is the script and the pipe is lost

_MANIFESTS = {"package.json", "package-lock.json", "npm-shrinkwrap.json"}
_READERS = {"cat", "ls", "grep", "egrep", "rg", "jq", "head", "tail", "test", "[", "[[", "wc", "diff", "cmp", "echo", "printf", "shasum", "md5", "stat",
            "file", "less", "cut", "sort", "uniq", "find", "gh", "npm", "npx", "git", "open", "code", "prettier", "eslint", "for", "awk", "sed", "perl"}
_WRITES_FILE = re.compile(r"package(?:-lock)?\.json[\s\S]*(?:writeFile|\.write\(|json\.dump|write_text)")
# Settings that send npm or pip somewhere else than the public registry the check asks.
_ELSEWHERE = re.compile(r"(?i)(npm_config_(registry|userconfig|globalconfig|tag|@.*registry)|pip_(index_url|extra_index_url|find_links|no_index|config_file|pre|no_binary))$")

NO_CHECK = ("nothing here can check what {tool} installs. npm installs are checked, and so is `pip install --only-binary=:all:` in a venv; "
            "for anything else, ask the owner, who can run it himself")
PIPED = ("it runs a download nobody has read. Save it to a file (`curl -fsSL <url> -o <file>`), read the file, then run it. "
         "Prefer the npm or PyPI package, which is checked")
LOCK_FIRST = ("`{what}` picks new versions as it installs them{why}. Run `npm install --package-lock-only --ignore-scripts --before={week}{names}`, "
              "which only writes the lockfile, then `npm ci` as a command of its own, which is checked")
AFTER = "`{what}` before it on this line may change what it installs, and the check reads the files as they are now. Run the install as a command of its own"
WHEELS = ("without `--only-binary=:all:` pip may pick a release that has no wheel and run its setup.py, which nobody has read. "
          "Add `--only-binary=:all:` to the command")
DIRECT = ("pip runs the setup.py of a folder, an archive or a git address just to see what it needs. Install the PyPI release by name; "
          "for your own project, first `pip install --only-binary=:all: 'pip>=21.3' setuptools wheel <its dependencies>` "
          "(or `-r <requirements file>`), then `pip install --no-deps --no-build-isolation -e <folder>`")
UNREAD = "{what} comes from `$(...)` or a variable, so the hook can't read it. Write it on the line"
ELSEWHERE = "it installs from somewhere other than {where}, which this hook can't check"


class Refuse(Exception):
    """This command can't be allowed, whatever the checker says."""


def _argv_guard():
    spec = importlib.util.spec_from_file_location("argv_guard", os.path.join(HERE, "argv-guard.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _week_ago() -> str:
    return (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=7)).strftime("%Y-%m-%d")


def _lock_first(what: str, why: str = "", names: str = "") -> str:
    return LOCK_FIRST.format(what=what, why=why and f" ({why})", names=names, week=_week_ago())


def _seconds_left() -> float:
    left = CHECK_SECONDS - (time.monotonic() - STARTED)
    if left <= 0:
        raise Refuse("reading the line took too long, so nothing was checked. Install one thing at a time")
    return left


def _options(args: list[str], values: set[str], attached: bool = False) -> tuple[dict[str, list[str]], list[str]]:
    """(options with their values, the other words). `--` ends the options. `attached`: `-rfile` is `-r file`."""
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
            if attached and not a.startswith("--") and len(a) > 2 and a[:2] in values:
                name, eq, value = a[:2], "=", a[2:].removeprefix("=")
            if not eq and name in values and i + 1 < len(args):
                i += 1
                value = args[i]
            options.setdefault(name, []).append(value)
        else:
            words.append(a)
        i += 1
    return options, words


def _npm_options(args: list[str], first: bool = False, npx: bool = False) -> tuple[dict[str, list[str]], list[str]]:
    """The same, as npm reads them. `first`: everything after the first word is left unread, as npx and `npm <command>` need."""
    values = _NPM_VALUES | ({"-p"} if npx else set())
    options: dict[str, list[str]] = {}
    words: list[str] = []
    i = 0
    while i < len(args):
        a = args[i]
        i += 1
        if a == "--":
            return options, words + args[i:]
        if not a.startswith("-") or a == "-":
            words.append(a)
            if first:
                return options, words + args[i:]
            continue
        name, eq, value = a.partition("=")
        names = ["-" + c for c in name[1:]] if re.fullmatch(r"-[A-Za-z]{2,}", name) and name not in _NPM_SHORT else [name]
        if not eq and i < len(args):
            if names[-1] in values and not (args[i].startswith("-") and len(args[i]) > 1) or args[i] in ("true", "false"):
                value = args[i]
                i += 1
        for n in names:
            options.setdefault(n, []).append(value)
    return options, words


def _on(options: dict, *names: str) -> bool:
    return any(n in options and options[n][-1] != "false" for n in names)


def _is_local(spec: str) -> bool:
    return spec.startswith((".", "/", "~", "file:"))


def _read_json(path: str) -> dict | None:
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def _above(folder: str):
    while True:
        yield folder
        if os.path.dirname(folder) == folder:
            return
        folder = os.path.dirname(folder)


def _top(folder: str) -> str | None:
    """The repository or worktree this folder is in."""
    return next((d for d in _above(folder) if os.path.lexists(os.path.join(d, ".git"))), None)


def _globs(manifest: dict | None) -> list[str]:
    spaces = (manifest or {}).get("workspaces") or []
    return [g for g in (spaces.get("packages") or [] if isinstance(spaces, dict) else spaces) if isinstance(g, str)]


def _members(root: str, manifest: dict | None) -> set[str]:
    """The workspace folders of a project."""
    found: set[str] = set()
    for pattern in _globs(manifest):
        out = pattern.startswith("!")
        hits = {os.path.normpath(p) for p in glob.glob(os.path.join(root, pattern.lstrip("!")), recursive=True) if os.path.exists(os.path.join(p, "package.json"))}
        found = found - hits if out else found | hits
    return {f for f in found if "/node_modules/" not in f}


def _project(folder: str) -> str:
    """The folder npm works in when it's run here: the nearest with a package.json or node_modules, or the workspace root over it."""
    near = next((d for d in _above(folder) if any(os.path.exists(os.path.join(d, f)) for f in ("package.json", "node_modules"))), None)
    if near is None:
        return folder
    for d in _above(os.path.dirname(near)):
        manifest = _read_json(os.path.join(d, "package.json"))
        if manifest and near in _members(d, manifest):
            return d
    return near


def _lock_name(folder: str) -> str | None:
    return next((f for f in ("npm-shrinkwrap.json", "package-lock.json") if os.path.exists(os.path.join(folder, f))), None)


_WANTS = ("dependencies", "devDependencies", "optionalDependencies", "peerDependencies")


def _out_of_step(root: str) -> str | None:
    """Why a plain `npm install` here would pick a version the lockfile doesn't hold, or None."""
    manifest = _read_json(os.path.join(root, "package.json"))
    lock = _lock_name(root)
    if manifest is None:
        return "its package.json can't be read" if os.path.exists(os.path.join(root, "package.json")) else None
    members = _members(root, manifest)
    if not lock:
        wants = any(m.get(w) for m in [manifest, *(_read_json(os.path.join(d, "package.json")) or {} for d in members)] for w in _WANTS)
        return "there is no lockfile" if wants else None
    packages = (_read_json(os.path.join(root, lock)) or {}).get("packages")
    if not isinstance(packages, dict):
        return "the lockfile lists no packages"
    for d in [root, *sorted(members)]:
        at = "" if d == root else os.path.relpath(d, root)
        held, asked = packages.get(at), _read_json(os.path.join(d, "package.json")) or {}
        if held is None:
            return f"{at or 'the project'} is not in the lockfile"
        for w in _WANTS:
            optional = asked.get("optionalDependencies") or {}
            want = {k: v for k, v in (asked.get(w) or {}).items() if w == "optionalDependencies" or k not in optional}
            have = {k: v for k, v in (held.get(w) or {}).items() if w == "optionalDependencies" or k not in optional}
            if want != have:
                return f"{os.path.join(at, 'package.json')} asks for something the lockfile doesn't hold"
    committed = subprocess.run(["git", "show", "HEAD:./package.json"], cwd=root, capture_output=True, timeout=min(5, _seconds_left()))
    if committed.returncode == 0 and json.loads(committed.stdout).get("overrides") != manifest.get("overrides"):
        return "its overrides changed"
    return None


def _installed(spec: str, cwd: str) -> bool:
    """Is this program already in a node_modules above `cwd`, at the version asked for?"""
    m = re.match(r"^((?:@[^/]+/)?[^@/]+)(?:@(.+))?$", spec)
    if not m:
        return False
    name, version = m.groups()
    for here in _above(cwd):
        modules = os.path.join(here, "node_modules")
        there = _read_json(os.path.join(modules, name, "package.json"))
        if there and version in (None, there.get("version")):
            return True
        if version is None and os.path.lexists(os.path.join(modules, ".bin", name.rsplit("/", 1)[-1])):
            return True
    return False


def _npm_from(options: dict, cwd: str) -> tuple[str, bool]:
    """(folder, was it named with --prefix)."""
    for flag in ("--prefix", "-C"):
        if flag in options:
            return os.path.normpath(os.path.join(cwd, os.path.expanduser(options[flag][-1]))), True
    return cwd, False


def _npm_request(specs: list[str], options: dict) -> dict:
    registry = next((options[o][-1] for o in ("--registry", "--reg") if o in options), _NPM_REGISTRY)
    if registry.rstrip("/") != _NPM_REGISTRY or any(o.endswith(":registry") or o in ("--userconfig", "--globalconfig") for o in options):
        raise Refuse(ELSEWHERE.format(where="the npm registry"))
    flags = [o for o in _NPM_KEPT if _on(options, o)] + ([f"--tag={options['--tag'][-1]}"] if "--tag" in options else [])
    before = next((options[o][-1] for o in ("--before", "--enjoy-by") if o in options), None)
    return {"kind": "npm", "specs": specs, "before": before, "flags": flags}


def _npm(args: list[str], cwd: str) -> list[dict]:
    options, words = _npm_options(args, first=True)
    sub, rest = (words[0], words[1:]) if words else ("", [])
    if sub in _NPM_EXEC:
        return _npx(rest, _npm_from(options, cwd)[0])
    more, rest = _npm_options(rest)
    for name, values in more.items():
        options.setdefault(name, []).extend(values)
    if _on(options, "--dry-run", "--help", "--usage", "-h", "-H", "-?"):
        return []
    lock_only = _on(options, "--package-lock-only")
    if sub == "audit" and rest[:1] == ["fix"]:
        sub, rest = "audit fix", rest[1:]
    if sub in _NPM_UPDATE or sub == "audit fix":
        if lock_only:
            return [{"kind": "changes", "what": f"npm {sub}"}]
        raise Refuse(f"`npm {sub}` picks new versions as it installs them. Run `npm {sub} --package-lock-only --ignore-scripts`, which only writes the lockfile, "
                     "then `npm ci` as a command of its own, which is checked")
    if sub == "pkg" and rest[:1] in (["set"], ["delete"], ["fix"]):
        return [{"kind": "changes", "what": f"npm pkg {rest[0]}"}]
    if sub in _NPM_INIT:
        made = [w if w.startswith("@") and "/" not in w else re.sub(r"^(@[^/]+/)?", r"\1create-", w, count=1) for w in rest[:1]]
        return [_npm_request([re.sub(r"^(@[^/@]+)(@.*)?$", r"\1/create\2", m) for m in made], options)] if made else []
    if sub not in _NPM_CI | _NPM_INSTALL | _NPM_REMOVE:
        return []
    if lock_only:
        return [{"kind": "changes", "what": f"npm {sub} --package-lock-only"}]
    everywhere = _on(options, "-g", "--global") or options.get("--location", [""])[-1] == "global" or options.get("-L", [""])[-1] == "global"
    folder, named = _npm_from(options, cwd)
    here = {"kind": "lockfile", "dir": folder, "exact": named, "how": "ci" if sub in _NPM_CI else "install"}
    if sub in _NPM_CI:
        return [here]
    if sub in _NPM_REMOVE:
        return [] if everywhere else [here | {"how": "remove"}]
    if any(_is_local(w) for w in rest) or (everywhere and not rest and sub not in ("link", "ln")):
        raise Refuse("a local folder or tarball brings dependencies this hook can't list. Add it to a package.json, write the lockfile with "
                     "`npm install --package-lock-only --ignore-scripts`, then run `npm ci` as a command of its own")
    unlocked = any(options.get(o, [""])[-1] == "false" for o in ("--package-lock", "--shrinkwrap")) or "--no-package-lock" in options or "--no-shrinkwrap" in options
    specs = [_npm_request(rest, options)] if rest else []
    return specs if everywhere else specs + [here | {"named": bool(rest), "unlocked": unlocked}]


def _npx(args: list[str], cwd: str) -> list[dict]:
    options, words = _npm_options(args, first=True, npx=True)
    if _on(options, "--no", "--no-install", "--no-yes", "-n", "--help", "-h", "--version", "-v"):
        return []
    cwd = _npm_from(options, cwd)[0]
    named = options.get("-p", []) + options.get("--package", [])
    specs = [s for s in named or words[:1] if not _is_local(s) and not _installed(s, cwd)]
    out = [_npm_request(specs, options)] if specs else []
    inner = re.sub(r"(?<=.)@.*$", "", words[0]) if words else ""
    return out + (_simple(inner, words[1:], cwd) if inner in ("npm", "npx", "pnpm", "yarn", "bun") else [])  # npx npm@11 install <name>


def _pip(args: list[str], cwd: str) -> list[dict]:
    options, words = _options(args, _PIP_VALUES, attached=True)
    if not words or words[0] not in ("install", "download", "wheel") or _on(options, "--help", "-h"):
        return []
    names, editable = words[1:], options.get("-e", []) + options.get("--editable", [])
    files = [(o, v) for o, short in (("-r", "-r"), ("--requirement", "-r"), ("-c", "-c"), ("--constraint", "-c")) for v in options.get(o, []) for o in [short]]
    if not (names or editable or files):
        return []
    if any(o in _PIP_ELSEWHERE for o in options):
        raise Refuse(ELSEWHERE.format(where="PyPI"))
    direct = editable + [n for n in names if _is_local(n) or "/" in n or re.search(r"@\s|\s@|\.(whl|zip|tar\.\w+|tgz)$", n)]
    if direct:
        ours = len(direct) == len(names + editable) and not files and not any("://" in d or re.search(r"\.(whl|zip|tar\.\w+|tgz)$", d) for d in direct)
        if ours and "--no-deps" in options and "--no-build-isolation" in options:
            return []  # nothing is fetched: it builds this folder with what is already installed
        raise Refuse(DIRECT)
    if options.get("--only-binary", [""])[-1] != ":all:" or "--no-binary" in options:
        raise Refuse(WHEELS)
    kept = [w for o in options if o in _PIP_KEPT for v in options[o] for w in ([o, v] if v else [o])]
    kept += [w for o, f in files for w in (o, os.path.normpath(os.path.join(cwd, os.path.expanduser(f))))]
    return [{"kind": "pip", "args": kept + names, "python": options.get("--python", [None])[-1], "files": [f for _, f in files]}]


def _refuse_unchecked(name: str, args: list[str]) -> None:
    """pnpm, yarn, bun, uv, pipx, poetry, pipenv, conda and brew: refused when they install, let through when they don't."""
    flags = {a for a in args if a.startswith("-")}
    if flags & {"--help", "-h", "--version", "-v", "-V", "--dry-run"}:
        return
    skip = False
    for i, a in enumerate(args):
        if a in _UNCHECKED[name]:
            if name == "brew" and a == "bundle" and args[i + 1 : i + 2] and args[i + 1] in ("check", "dump", "list", "cleanup"):
                return
            raise Refuse(NO_CHECK.format(tool=name))
        after_option = i > 0 and args[i - 1].startswith("-") and "=" not in args[i - 1]
        if a.startswith("-") or after_option or skip or a in _PASS_THROUGH:
            skip = a == "workspace"
            continue
        return  # a script or a command that installs nothing: `pnpm run`, `yarn playwright install`
    if name == "yarn":  # on its own it installs
        raise Refuse(NO_CHECK.format(tool=name))


def _simple(name: str, args: list[str], cwd: str) -> list[dict]:
    if name == "npm":
        return _npm(args, cwd)
    if name == "npx":
        return _npx(args, cwd)
    if re.fullmatch(r"pip[\d.]*", name):
        return _pip(args, cwd)
    if re.fullmatch(r"python[\d.]*", name) and "-m" in args[:4]:
        module = args[args.index("-m") + 1 :]
        if module[:1] == ["pip"]:
            return _pip(module[1:], cwd)
        if module[:1] == ["pipx"]:
            _refuse_unchecked("pipx", module[1:])
    if name == "corepack" and args:
        return _simple(re.sub(r"(?<=.)@.*$", "", args[0]), args[1:], cwd)
    if name in ("bunx", "pnpx", "uvx") and [a for a in args if not a.startswith("-")]:
        raise Refuse(NO_CHECK.format(tool=name))
    if name in _UNCHECKED:
        _refuse_unchecked(name, args)
    return []


def _locked(folder: str) -> set[str]:
    """The names and programs the lockfile in this folder provides."""
    packages = (_read_json(os.path.join(folder, _lock_name(folder) or "package-lock.json")) or {}).get("packages") or {}
    names = {path.rpartition("node_modules/")[2] for path in packages if "node_modules/" in path}
    for entry in packages.values():
        names |= set(entry["bin"]) if isinstance(entry.get("bin"), dict) else set()
    return names


def _runs_stdin(name: str, args: list[str]) -> bool:
    """Does this shell or interpreter take its script from the pipe?"""
    if name in _SHELLS:
        return "-s" in args or not any(re.match(r"^-\w*c", a) or not a.startswith("-") and a != "/dev/stdin" for a in args)
    for a in args:
        if a in ("-", "/dev/stdin"):
            return True
        if not a.startswith("-") or re.match(r"^-\w*[cemp]|^--(eval|print|test|check)", a):
            return False
    return True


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
        self.variables: dict[str, list[str] | None] = {"HOME": [os.path.expanduser("~")], "TMPDIR": [os.environ.get("TMPDIR", "/tmp").rstrip("/")]}
        self.fetched: set[str] = set()  # variables that hold a download
        self.elsewhere: str | None = None  # a registry set in the environment on this line
        self.trees: dict[str, tuple[str, str]] = {}  # folders this line gives another commit's files: folder -> (repository, ref)
        self.filled: dict[str, str] = {}  # folders whose node_modules an earlier command on this line fills -> where that lockfile can be read
        self.fresh: set[str] = {FRESH}  # folders this line makes, with nothing in them
        self.written: set[str] = set()  # names of files this line writes
        self.changes: list[tuple[str | None, str]] = []  # what on this line may have changed a lockfile or manifest: (repository, or None for anywhere; the command)
        self.unpacks = False  # this line fills a folder that isn't there yet
        self.venvs: dict[str, str] = {}  # made on this line: folder -> the python that makes it
        self.active: str | None = None  # the venv this line activates
        self.before: list[str] = [start]  # where `cd -` goes
        self.stack: list[list[str]] = []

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
                out.append(other if not os.path.isdir(path) and os.path.isdir(other) and not self.within(path, self.trees) and not self.within(path, self.fresh) else path)
        return list(dict.fromkeys(out))

    @staticmethod
    def within(folder: str, those) -> str | None:
        return next((t for t in those if folder == t or folder.startswith(t + os.sep)), None)

    def text(self, text: str, cwds: list[str], depth: int = 0) -> None:
        g = self.guard
        commands: list = []
        g.parse(text, commands, depth)
        downloads = False  # this pipeline began with curl or wget
        fetches = any(g._head(c) in ("curl", "wget") for c in commands)
        if fetches:
            self.fetched |= set(_FETCHED_VALUE.findall(text))
        for words in commands:
            name, args = g._split_head(words)
            piped = getattr(words, "piped", False)
            runs = name in _SHELLS or bool(_RUNTIME.fullmatch(name))
            if runs and piped and downloads and _runs_stdin(name, args) and not _HEREDOC_SCRIPT.search(text):
                raise Refuse(PIPED)
            downloads = name in ("curl", "wget") or (piped and downloads)
            if fetches and (runs or name in ("eval", "source", ".")) and _FETCHED_SCRIPT.search(text) and (not args or any(g.DYN in a or a.startswith("-") for a in args)):
                raise Refuse(PIPED)
            if (name == "eval" or runs and any(re.match(r"^-\w*[ce]", a) for a in args)) and any(a[1:] in self.fetched for a in args if a.startswith("$")):
                raise Refuse(PIPED)
            cwds = self.words(words, cwds, depth, subshell="(" in text, text=text)

    def set_variable(self, word: str, cwds: list[str]) -> None:
        m = re.match(r"^([A-Za-z_]\w*)=(.*)$", word, re.S)
        if m:
            values = self.known(m[2], cwds)
            self.variables[m[1]] = None if self.guard.DYN in values[0] else values
            self.set_elsewhere(m[1], m[2])

    def set_elsewhere(self, name: str, value: str) -> None:
        if _ELSEWHERE.match(name) and value.rstrip("/") != _NPM_REGISTRY:
            self.elsewhere = name

    def words(self, words: list[str], cwds: list[str], depth: int, subshell: bool = False, text: str = "") -> list[str]:
        """Reads one command; returns the folders the next one may run in."""
        g = self.guard
        if depth > g.MAX_DEPTH:
            return cwds
        name, args = g._split_head(words)
        for w in words[: len(words) - len(args)]:
            if w.startswith("SECURITY_FIX="):
                self.fix = w.partition("=")[2]
            self.set_elsewhere(*w.partition("=")[::2])
        if not name:
            for w in words:
                self.set_variable(w, cwds)
        elif name in ("export", "local", "declare", "readonly", "typeset"):
            for w in args:
                self.set_variable(w, cwds)
        elif name == "for" and args[1:2] == ["in"]:
            values = [v for a in args[2:] for v in self.listed(a, cwds)]
            self.variables[args[0]] = None if any(g.DYN in v for v in values) or not 0 < len(values) <= MAX_CHOICES else values
        elif name in ("cd", "pushd", "popd"):
            to = [a for a in args if a == "-" or not a.startswith("-")]
            if name == "pushd":
                self.stack.append(cwds)
            there = self.stack.pop() if name == "popd" and self.stack else self.before if name == "popd" or to[:1] == ["-"] else self.folders(to[0] if to else "~", cwds)
            self.before = cwds
            return there
        elif name in g._SHELLS:
            script = g._shell_script(args)
            if script:
                self.text(script, cwds, depth + 1)
        elif name == "eval":
            self.text(" ".join(args), cwds, depth + 1)
        elif name in ("source", "."):
            if args and args[0].endswith("/bin/activate"):
                self.active = self.folders(args[0], cwds)[0][: -len("/bin/activate")]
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
            options, _ = _options(args, _XARGS_VALUES, attached=True)
            inner = self.xargs(args)
            put = options.get("-I", options.get("-J", [None]))[-1]
            if inner:
                self.words([g.DYN if put and put in w else w for w in inner] if put else inner + [g.DYN], cwds, depth + 1)
        elif name == "link-modules":
            self.filled.update({c: c for c in cwds})
        elif name == "mkdir":
            self.fresh |= {f for a in args if not a.startswith("-") for f in self.folders(a, cwds) if not os.path.exists(f)}
        elif name == "git":
            self.git(args, cwds)
        elif name == "gh" and args[:2] == ["pr", "checkout"]:
            self.changes += [(self.top(c), "gh pr checkout") for c in cwds]
        else:
            self.install(words, name, args, cwds, subshell)
        self.note_writes(words, name, args, text)
        return cwds

    @staticmethod
    def xargs(args: list[str]) -> list[str]:
        i = 0
        while i < len(args) and args[i].startswith("-"):
            i += 2 if args[i] in _XARGS_VALUES else 1
        return args[i:]

    def listed(self, word: str, cwds: list[str]) -> list[str]:
        """The values a word gives a loop, with `packages/*` read from the disk."""
        out = []
        for value in self.known(word, cwds):
            if "*" not in value:
                out.append(value)
            elif len(cwds) == 1 and self.guard.DYN not in cwds[0]:
                out += [os.path.relpath(p, cwds[0]) if not os.path.isabs(value) else p for p in sorted(glob.glob(os.path.join(cwds[0], value)))]
            else:
                out.append(self.guard.DYN)
        return out

    def note_writes(self, words: list[str], name: str, args: list[str], text: str) -> None:
        """Remembers what an install later on this line would find changed."""
        self.written |= {os.path.basename(f) for f in getattr(words, "writes", ())}
        files = [a for a in args if not a.startswith("-")]
        if name == "cp" and files and not (files[-1].endswith("/") or files[-1] == "." or os.path.isdir(os.path.join(self.start, files[-1]))):
            files = files[-1:]  # what it copies from stays as it is
        if name in ("cp", "mv", "tee", "rm") or name in ("sed", "perl") and any(re.match(r"-\w*i", a) for a in args):
            self.written |= {os.path.basename(f) for f in files}
        elif name not in _READERS and {os.path.basename(f) for f in files} & _MANIFESTS:
            self.changes.append((None, name))
        if self.written & _MANIFESTS or (_RUNTIME.fullmatch(name) and _WRITES_FILE.search(text)):
            self.changes.append((None, name or "a redirect"))
        self.unpacks = self.unpacks or name in ("tar", "unzip", "rsync", "ditto", "degit") or name == "cp" and any(re.match(r"-\w*[Rra]", a) for a in args)

    def git(self, args: list[str], cwds: list[str]) -> None:
        """What git puts in a folder: `worktree add`, or a branch, merge or reset that names its commit, can be read before it runs."""
        home, i = cwds, 0
        while i < len(args) and args[i].startswith("-"):  # `-C` is a folder before the verb and a branch after `switch`
            if args[i] == "-C" and i + 1 < len(args):
                home = self.folders(args[i + 1], home)
            i += 2 if args[i] in ("-C", "-c", "--git-dir", "--work-tree") else 1
        verb = args[i] if i < len(args) else ""
        options, rest = _options(args[i + 1 :], {"-b", "-B", "-c", "-C", "--reason", "--orphan", "-m", "-X", "-s", "--strategy"})
        self.unpacks = self.unpacks or verb in ("clone", "init", "archive")
        if verb == "worktree" and rest[:1] == ["add"] and len(rest) > 1:
            for repo in home:
                for folder in self.folders(rest[1], [repo]):
                    self.trees[folder] = (repo, rest[2] if len(rest) > 2 else "HEAD")
        elif verb in ("pull", "am", "apply", "stash", "submodule") and rest[:1] not in (["list"], ["show"], ["push"], ["save"]):
            self.changes += [(self.top(r), f"git {verb}") for r in home]
        elif verb in ("checkout", "switch", "merge", "rebase", "reset", "restore", "cherry-pick", "revert"):
            if "--" in args or "--abort" in options or "--continue" in options or verb == "restore":
                if not rest or any(os.path.basename(p) in _MANIFESTS or p in (".", ":/") for p in rest):
                    self.changes += [(self.top(r), f"git {verb}") for r in home]
                return
            for repo in home:
                refs = [r for r in rest if self.guard.DYN not in repo and not os.path.exists(os.path.join(repo, r))]
                if len(refs) < len(rest) and any(os.path.basename(r) in _MANIFESTS or r in (".", ":/") for r in rest):
                    self.changes.append((self.top(repo), f"git {verb}"))
                if refs and _top(repo):
                    self.trees[_top(repo)] = (repo, refs[0])

    def install(self, words: list[str], name: str, args: list[str], cwds: list[str], subshell: bool) -> None:
        g = self.guard
        if re.fullmatch(r"python[\d.]*", name) and args[:2] == ["-m", "venv"]:
            made = [a for a in args[2:] if not a.startswith("-")]
            for folder in self.folders(made[0], cwds) if made else []:
                self.venvs[folder] = self.python(words, name, cwds[0])
            return
        spelled = [self.known(a, cwds) for a in args]
        count = max((len(v) for v in spelled), default=1)
        for i in range(count):
            line = [v[i % len(v)] for v in spelled]
            for cwd in cwds:
                for request in _simple(name, line, cwd):
                    if request["kind"] == "changes":
                        self.changes.append((None, request["what"]))
                        continue
                    if self.elsewhere:
                        raise Refuse(ELSEWHERE.format(where=f"the public registry ({self.elsewhere} is set)"))
                    if request["kind"] == "lockfile":
                        self.lockfile(request, subshell)
                        continue
                    if any(g.DYN in w for w in request.get("specs", request.get("args", []))):
                        raise Refuse(UNREAD.format(what="a name, version or file"))
                    if request["kind"] == "pip":
                        files = [os.path.join(cwd, f) for f in request.pop("files")]
                        moved = next((what for f in files for what in [self.changed(f)] if what and what.startswith(("git", "gh"))), None)
                        if moved or any(os.path.basename(f) in self.written for f in files):
                            raise Refuse(AFTER.format(what=moved or "what writes its requirements file"))
                        request["python"] = self.python([request["python"]] if request["python"] else words, name, cwd)
                    elif name == "npx" and any(set(request["specs"]) <= _locked(at) for d, at in self.filled.items() if self.within(cwd, [d])):
                        continue  # an `npm ci` before it on this line puts it there
                    if request not in self.requests:
                        self.requests.append(request)

    def top(self, folder: str) -> str | None:
        return None if self.guard.DYN in folder else _top(folder)

    def changed(self, path: str) -> str | None:
        """The command on this line that may have changed what is installed at this path."""
        return next((what for where, what in self.changes if where is None or self.within(path, [where])), None)

    def python(self, words: list[str], name: str, cwd: str) -> str:
        """The interpreter a pip command installs into, since each Python gets its own versions."""
        typed = next((w for w in words if w.rsplit("/", 1)[-1] == name), words[0])
        path = self.known(typed, [cwd])[0]
        if self.guard.DYN in path or ("/" in path and self.guard.DYN in cwd and not os.path.isabs(os.path.expanduser(path))):
            raise Refuse(UNREAD.format(what="the Python it installs into"))
        if "/" in path:
            path = os.path.normpath(os.path.join(cwd, os.path.expanduser(path)))
        elif self.active and not self.guard.DYN in self.active:
            path = os.path.join(self.active, "bin", path)
        else:
            path = shutil.which(path) or path
        home = os.path.dirname(os.path.dirname(path))
        if home in self.venvs:
            return self.venvs[home]
        if not os.path.exists(path):
            raise Refuse(f"{path} isn't there yet, so the hook can't tell which Python it is for. Run the install as a command of its own once it is")
        if os.path.isdir(path):  # pip --python <venv>
            path = os.path.join(path, "bin", "python3")
        if os.path.basename(path).startswith("pip"):
            with open(path, "rb") as f:
                m = re.match(rb"#!\s*(\S*python[\d.]*)\s", f.read(500))
            beside = [os.path.join(os.path.dirname(path), p) for p in ("python3", "python")]
            path = m[1].decode() if m else next((p for p in beside if os.path.exists(p)), path)
        return path

    def lockfile(self, request: dict, subshell: bool) -> None:
        folder, how, named = request["dir"], request["how"], request.get("named")
        if self.guard.DYN in folder:
            raise Refuse(UNREAD.format(what="the folder") + ", since its lockfile decides what is installed")
        if self.changed(folder):
            raise Refuse(AFTER.format(what=self.changed(folder)))
        new = self.within(folder, self.fresh) or named and request["exact"] and not os.path.exists(folder)  # npm makes the folder --prefix names
        if new and not self.unpacks and not self.within(folder, self.trees):
            return  # an empty folder: a name to install is checked by itself, and `npm ci` finds nothing to do
        made = self.within(folder, self.trees)
        if made:
            repo, ref = self.trees[made]
            base = _top(repo) or repo
            on_disk = os.path.normpath(os.path.join(base, os.path.relpath(folder, made)))
            root = on_disk if request["exact"] else _project(on_disk)
            if how == "install":
                raise Refuse(AFTER.format(what="the git command"))
            self.add({"kind": "lockfile", "dir": repo, "ref": ref, "path": os.path.relpath(root, base)})
            self.filled[os.path.normpath(os.path.join(made, os.path.relpath(root, base)))] = root
            if not os.path.isdir(folder):
                return
        elif not os.path.isdir(folder):
            raise Refuse(f"{folder} isn't there yet, so its lockfile can't be read. Run the install as a command of its own once it is")
        root = folder if request["exact"] else _project(folder)
        self.filled[root] = root
        if how == "install":
            why = "--no-package-lock sets the lockfile aside" if request["unlocked"] and _lock_name(root) else _out_of_step(root)
            if why:
                raise Refuse(_lock_first("npm install", why, " <names>" if named else ""))
            npmrc = os.path.join(root, ".npmrc")
            if named and os.path.exists(npmrc):
                with open(npmrc, encoding="utf-8", errors="replace") as f:
                    if re.search(rf"^\s*(\S+:)?registry\s*=\s*(?!{re.escape(_NPM_REGISTRY)}/?\s*$)", f.read(), re.M):
                        raise Refuse(ELSEWHERE.format(where="the npm registry (its .npmrc says so)"))
        if subshell and root != self.start and _lock_name(self.start):
            self.add({"kind": "lockfile", "dir": self.start})  # a closed subshell may have put us back there
        if _lock_name(root):  # without one `npm ci` stops, and there is nothing to install
            self.add({"kind": "lockfile", "dir": root})

    def add(self, request: dict) -> None:
        if request not in self.requests:
            self.requests.append(request)


_XARGS_VALUES = {"-n", "-P", "-I", "-L", "-s", "-E", "-d", "-a", "-J", "-R", "-S"}
FRESH = "/.new-temporary-folder"  # stands for `$(mktemp -d)`


def _plain(text: str, start: str) -> str:
    """The line with what can be read ahead written out: `${X}`, `$(pwd)`, `$(mktemp -d)`, the repository's top."""
    text = re.sub(r"\$\{([A-Za-z_]\w*)\}(?!\w)", r"$\1", text)
    text = text.replace("$(pwd)", "$PWD")
    text = re.sub(r"\$\(mktemp -d[^()$`]*\)", FRESH, text)
    top = _top(start)
    call = "$(git rev-parse --show-toplevel)"
    if top and call in text and not re.search(r"\b(cd|pushd)\s+[\"']?[^\s\"'$]", text[: text.rindex(call)]):
        text = text.replace(call, top)
    return text


def _check(requests: list[dict], fix: str | None) -> dict:
    """What check-session-install.mjs says. Anything but its own answer is "could not check"."""
    beside = (os.path.join(HERE, "new-packages"), os.path.join(HERE, "..", "gates"))
    script = next((p for d in beside if os.path.exists(p := os.path.join(d, "check-session-install.mjs"))), None)
    node = shutil.which("node") or os.path.expanduser("~/.local/bin/node")
    if not script or not os.path.exists(node):
        return {"code": 2, "lines": ["the checker or node is missing, so nothing was checked"]}
    left = _seconds_left()
    p = subprocess.Popen([node, script], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, start_new_session=True)
    try:
        # The checker gives up first and clears its folders; the kill is for one that hangs, npm and pip included.
        out, _ = p.communicate(json.dumps({"requests": requests, "securityFix": fix, "seconds": max(1, left - 3)}), timeout=left)
        result = json.loads(out)
        if result["code"] == 0 and p.returncode != 0 or not isinstance(result["lines"], list):
            raise ValueError
        return result
    except subprocess.TimeoutExpired:
        os.killpg(p.pid, signal.SIGKILL)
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
    guard = _argv_guard()
    reader = Reader(guard, cwd)
    try:
        reader.text(_plain(command, cwd), [cwd])
    except Refuse as why:
        return str(why)
    except (guard.Unparsed, RecursionError):
        pass  # not a line this parser reads to its end; what it did find is still checked. Any other error is a refusal, in main
    if not reader.requests:
        return None
    try:
        result = _check(reader.requests, reader.fix)
    except Refuse as why:
        return str(why)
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
    except Exception as err:  # the line names an installer or a download tool, and what it does isn't known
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
