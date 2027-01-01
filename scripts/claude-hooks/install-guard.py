#!/usr/bin/env python3
"""Nothing new is installed on this Mac before it is checked (plan row 1.790).

Claude Code user-level PreToolUse hook on Bash and Monitor. Live copy: ~/.claude/hooks/install-guard.py, with
new-packages/ beside it: a copy of argv-guard.py, whose shell parser it uses, and the checker's 3 files from scripts/gates/.

It finds the commands that bring in a package and hands them to check-session-install.mjs, which lists every version
they would install, dependencies included, and passes when none is known malware and all are at least 7 days old.

  npm install <name>, npx <name>, npm exec, npm init <name>    resolved and checked, then allowed as typed
  npm ci, npm install, npm uninstall                           what the lockfile adds to origin's default branch, in our
                                                               own repositories; in any other, everything it holds
  pip install --only-binary=:all: <name>                       resolved from wheels, for the Python it installs into
  curl ... | sh, sh -c "$(curl ...)", sh <(curl ...)           refused: save it, read it, then run the file
  npm update, npm audit fix, npm dedupe                        refused: write the lockfile first, then npm ci
  brew, pnpm, yarn, bun, uv, pipx, poetry, conda               installs refused: nothing here can check them

Not an install, so never read further: a program already in node_modules/.bin (`npx playwright`), `--package-lock-only`,
`--dry-run`, and the words `npm install` inside a commit message, a PR body, a heredoc or a search.

What it can't place is refused: an install behind a command it doesn't know, a local folder given to npx, an unknown npm
command, and an option it doesn't know on an install.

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
import fnmatch
import functools
import glob
import importlib.util
import itertools
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.realpath(__file__))
LOG = "~/.claude/new-package-exceptions.jsonl"
MAX_CHOICES = 30  # a loop over more names than this is not followed
STARTED = time.monotonic()
CHECK_SECONDS = 50  # for the whole hook, under the 60 in install-guard.settings.json: a hook that runs out of time there lets the command run

# Most commands name none of these, so they cost one search and no parser.
_MENTIONS = re.compile(r"\b(npm|npx|pnpm|pnpx|corepack|yarn|bun|bunx|pip[\d.]*|pipx|uv|uvx|poetry|pipenv|conda|mamba|micromamba|pdm|easy_install|brew|curl|wget|setup\.py)\b"
                       r"|\s-\w*m\s*[\"']?(pip|pipx|pipenv|build|uv|poetry|conda|pdm|easy_install)\b|--upgrade-deps\b")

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
# npm 10 doesn't know these, so there `--min-release-age 7 x` installs a package called 7.
_NPM_11 = {"--" + name for name in """allow-directory allow-file allow-git allow-remote allow-scripts expires min-release-age min-release-age-exclude name node-gyp orgs
    packages password scopes token-description""".split()}
_NPM_VALUES |= {"-C", "-c", "-L", "-m", "-w"}
_NPM_OTHER = {"c", "s"}  # npm config and npm search: whole commands, not the start of `ci` or `sit`
# npm's other commands. None installs a package: `version` and `init` do in a workspace, `explore` runs a command, and _npm reads those.
_NPM_QUIET = set("""access adduser add-user bugs issues cache completion config c deprecate undeprecate diff dist-tag dist-tags docs home doctor edit explain why explore
    find-dupes fund get help hlep help-search hook ll la login logout ls list org ogr outdated owner author pack ping pkg prefix profile publish query rebuild rb repo
    restart root run-script run rum urn sbom search find s se set set-script shrinkwrap star stars start stop team test tst t token trust unpublish unstar version verison
    view info show v whoami audit""".split())
_NPM_FLAGS = set("""all allow-same-version audit bin-links commit-hooks description dev diff-ignore-all-space diff-name-only diff-no-prefix diff-text dry-run engine-strict
    expect-results force foreground-scripts format-package-lock fund git-tag-version global global-style if-present ignore-scripts include-staged include-workspace-root
    install-links json legacy-bundling legacy-peer-deps link long offline omit-lockfile-registry-resolved optional package-lock package-lock-only parseable prefer-dedupe
    prefer-offline prefer-online production progress provenance read-only rebuild-bundle save save-bundle save-dev save-exact save-optional save-peer save-prod shrinkwrap
    sign-git-commit sign-git-tag strict-peer-deps strict-ssl strict-allow-scripts timing unicode update-notifier usage version versions workspaces workspaces-update yes
    help quiet silent verbose local porcelain readonly desc no install no-install ignore-existing always-spawn shell-auto-fallback npm node-arg""".split())
_NPM_PICKS = ("--package", "--call", "--registry", "--userconfig", "--globalconfig", "--prefix", "--before", "--tag", "--yes")  # what changes what `npm exec` fetches
_NPM_ALL = _NPM_VALUES | {"--" + f for f in _NPM_FLAGS}
# Settings that don't change which release npm or pip picks, or where from. Any other one set on the line refuses an install after it.
_NPM_HARMLESS = set("""loglevel fund audit audit-level progress update-notifier cache color yes prefer-offline prefer-online offline fetch-retries fetch-timeout
    fetch-retry-factor fetch-retry-mintimeout fetch-retry-maxtimeout maxsockets ignore-scripts foreground-scripts unicode logs-dir logs-max timing save save-exact
    save-prefix json prefix omit include production engine-strict user-agent script-shell node-options init-author-name init-author-email init-license""".split())
_PIP_HARMLESS = {"REQUIRE_VIRTUALENV", "NO_INPUT", "DISABLE_PIP_VERSION_CHECK", "CACHE_DIR", "NO_CACHE_DIR", "ONLY_BINARY", "ROOT_USER_ACTION", "BREAK_SYSTEM_PACKAGES",
                 "PROGRESS_BAR", "QUIET", "VERBOSE", "NO_COLOR", "TIMEOUT", "DEFAULT_TIMEOUT", "RETRIES", "NO_WARN_SCRIPT_LOCATION"}
_NPM_SHORT = {"-d", "-dd", "-ddd", "-ws"}  # not several one-letter options in one word
_NPM_LETTERS = set("acdfghlmnpqsvwyBCDEHLOPS?")  # its one-letter options
_NPM_KEPT = {"--legacy-peer-deps", "--strict-peer-deps", "--force", "-f"}  # these change what npm picks
APART = "two words"  # in npm's options: the new ones given their value as the next word
_NPM_REGISTRY = "https://registry.npmjs.org"

_PIP_VALUES = {"-r", "--requirement", "-c", "--constraint", "-e", "--editable", "-t", "--target", "-i", "--index-url", "--extra-index-url",
               "-f", "--find-links", "--prefix", "--root", "--python", "--platform", "--python-version", "--implementation", "--abi", "--log",
               "--cache-dir", "--timeout", "--retries", "--progress-bar", "--report", "--src", "--no-binary", "--only-binary",
               "--upgrade-strategy", "-d", "--dest", "-w", "--wheel-dir", "-C", "--config-settings", "--config-setting", "--proxy", "--cert",
               "--trusted-host", "--exists-action", "--client-cert", "--use-feature", "--use-deprecated", "--root-user-action",
               "--keyring-provider", "--global-option", "--uploaded-prior-to", "--group", "--build-constraint", "--requirements-from-script",
               "--all-releases", "--only-final", "--resume-retries"}
_PIP_FLAGS = {"--" + name for name in """no-deps dry-run user upgrade force-reinstall ignore-installed ignore-requires-python no-build-isolation check-build-dependencies
    break-system-packages compile no-compile no-warn-script-location no-warn-conflicts require-hashes no-clean pre prefer-binary no-index help debug isolated
    require-virtualenv verbose version quiet no-input no-cache-dir disable-pip-version-check no-color no-python-version-warning use-pep517 no-use-pep517""".split()} | {"-I", "-U", "-V", "-h", "-q", "-v"}
_PIP_KEPT = {"--pre", "--no-deps", "--platform", "--python-version", "--implementation", "--abi", "--uploaded-prior-to"}  # these change what pip picks
_PIP_ELSEWHERE = {"-i", "--index-url", "--pypi-url", "--extra-index-url", "-f", "--find-links", "--no-index", "--group", "--requirements-from-script", "--all-releases", "--only-final"}

# Package managers nothing here can check, and the words that make each install something.
_ANY = {"add", "install", "i", "ci", "dlx", "x", "create", "update", "up", "upgrade", "a", "dedupe", "import"}
_RUNS = {"dlx", "x", "create", "run"}  # what follows the package's name is for the program it brings
_UNCHECKED = {
    "pnpm": _ANY | {"fetch", "install-test", "it"}, "yarn": _ANY | {"focus"}, "bun": _ANY, "poetry": _ANY | {"sync", "lock"}, "pipenv": _ANY | {"sync", "lock"}, "conda": _ANY, "mamba": _ANY, "micromamba": _ANY, "pdm": _ANY | {"sync", "lock"},
    "uv": {"add", "install", "sync", "lock", "run", "upgrade", "build"}, "pipx": {"install", "inject", "run", "upgrade", "upgrade-all", "reinstall", "reinstall-all", "install-all"},
    "brew": {"install", "reinstall", "upgrade", "bundle"},
}
_YARN_VALUES = {"--cwd", "--cache-folder", "--modules-folder", "--registry", "--mode", "--network-timeout", "--network-concurrency", "--mutex"}
_RUNS_AT_ONCE = {"bunx", "pnpx", "uvx", "easy_install"}  # these take a package's name as their first word
_PASS_THROUGH = {"workspace", "workspaces", "foreach", "global", "pip", "tool", "python", "self", "env"}  # the verb comes after these

# Wrappers argv-guard doesn't read: the options that take the next word, and how many plain words stand before the command.
_WRAPPERS = {
    "lockf": ({"-t"}, 1), "flock": ({"-w", "-E", "-c", "--timeout", "--wait", "--conflict-exit-code", "--command"}, 1), "script": ({"-t", "-T", "-c", "--command"}, 1),
    "taskpolicy": ({"-c", "-d", "-g", "-t", "-l", "-S", "-m", "-j", "-p"}, 0), "time": ({"-o", "-f"}, 0), "gtime": ({"-o", "-f"}, 0), "stdbuf": ({"-i", "-o", "-e"}, 0),
    "arch": ({"-arch", "-d", "-e"}, 0), "gtimeout": ({"-s", "-k", "--signal", "--kill-after"}, 1), "setsid": (set(), 0),
}
_HC_VALUES = {"--name", "--cwd", "--on", "--label", "--parent", "--timeout"}
_BEHIND_DASHES = {"doppler": {"run"}, "mise": {"exec", "x"}, "op": {"run"}}  # `doppler run [options] -- command`
_ONE_WORD = {"doppler": ("--command",), "mise": ("--command", "-c"), "op": ()}  # the options that hold a script; doppler's -c is a config

_SHELLS = {"bash", "sh", "zsh", "dash", "ksh", "fish"}
_RUNTIME = re.compile(r"python[\d.]*|node|perl|ruby|php|osascript|deno")
_INTERPRETER = r"(?:bash|sh|zsh|dash|ksh|fish|eval|source|\.|python[\d.]*|node|perl|ruby|php|osascript|deno)"
_LOOKED_UP = r"(?:(?:\$\(|`)\s*(?:which|command\s+-[vV]|type\s+-[pP]|whence(?:\s+-p)?)\s+(?:-a\s+)?[\"']?|\$\{\w+:?-)(?:[^\s\"'`)}]*/)?(npm|npx|pnpm|yarn|bun|uv|brew|pip[\d.]*)\b"
_FOUND_TOOL, _FOUND_IN = re.compile(r"(?<!=)(?<!=[\"'])" + _LOOKED_UP), r"\bNAME=[\"']?" + _LOOKED_UP  # `$(which npm) ci`; `NPM=$(which npm)`, by the variable's name
_FETCHED_SCRIPT = re.compile(rf"(?:^|[\s;|&(/]){_INTERPRETER}(?:\s+-\S+)*\s+(?:<<<\s*)?[\"']?(?:\$\(|`|<\()\s*(?:curl|wget)\b")
_FETCHED_VALUE = re.compile(r"(?:^|[\s;|&(])([A-Za-z_]\w*)=[\"']?(?:\$\(|`)\s*(?:curl|wget)\b[^|]*?(?:\)|`)")
_HEREDOC_SCRIPT = re.compile(r"\|\s*(?:python[\d.]*|node|perl|ruby)\s+(?:-\s*)?<<")  # the heredoc is the script and the pipe is lost

_MANIFESTS = {"package.json", "package-lock.json", "npm-shrinkwrap.json"}
_DECIDES = _MANIFESTS | {".npmrc"}
_READERS = {"cat", "ls", "grep", "egrep", "rg", "jq", "head", "tail", "test", "[", "[[", "wc", "diff", "cmp", "echo", "printf", "shasum", "md5", "stat",
            "file", "less", "cut", "sort", "uniq", "find", "gh", "npm", "npx", "git", "open", "code", "prettier", "eslint", "for", "awk", "sed", "perl"}
_MANIFEST_NAME = re.compile(r"package(?:-lock)?\.json")
_WRITES = re.compile(r"writeFile|(?<!stdout)(?<!stderr)\.write\(|json\.dump\(|write_text")
_WRITES_MANIFEST = re.compile(r"writeFile\w*\([^,)]{0,300}package(?:-lock)?\.json|open\([^)]{0,300}package(?:-lock)?\.json[\"']\s*,\s*[\"'][wax]")
# Commands that write nothing, or whose writes note_writes records. Any other may have put a lockfile in a new folder.
_CALM = {"curl", "wget", "bsdtar", "patch", "tr", "awk", "comm", "cp", "mv", "rsync", "ditto", "scp", "tee", "rm", "ln", "tar", "unzip", "degit", "sed", "touch", "chmod", "gh", "cd",
         "cat", "ls", "grep", "egrep", "rg", "jq", "head", "tail", "test", "[", "[[", "wc", "diff", "cmp", "echo", "printf", "shasum", "md5", "stat", "file",
         "less", "cut", "sort", "uniq", "date", "pwd", "true", "false", ":", "set", "unset", "sleep", "which", "type", "export", "local", "declare",
         "readonly", "typeset", "for", "mkdir", "trap", "exit", "return", "read", "pip", "deactivate", "eval", "xargs", "dirname", "basename"}
_CALM_GIT = {"init", "status", "log", "rev-parse", "diff", "show", "branch", "config", "add", "commit", "push", "fetch", "ls-files", "remote", "rev-list", "merge-base", "ls-remote",
             "clone", "worktree", "pull", "am", "apply", "stash", "checkout", "switch", "merge", "rebase", "reset", "restore", "cherry-pick", "revert"}  # what these write, git() records
_CALM_NPM = {"view", "v", "info", "config", "c", "get", "ls", "list", "outdated", "root", "prefix", "ping", "whoami", "search", "s", "help", ""}
# Commands whose words are data, or run on another machine: `grep npm install f`. Behind any other one, `npm install` is refused.
_TAKES_WORDS = (_CALM | _READERS | {"which", "type", "whereis", "man", "case", "select", "alias", "pgrep", "print", "tldr", "whence", "limactl", "colima", "ag", "fd", "fgrep", "logger", "say", "ssh", "docker", "podman",
                                    "kubectl", "apt", "apt-get", "hc"}) - {"eval", "xargs", "find"}
_CHECKERS = {"vitest", "playwright", "playwright-core", "jest", "mocha", "tsc", "vue-tsc", "svelte-check", "eslint", "oxlint", "biome", "prettier", "stylelint",
             "markdownlint", "cspell", "knip", "actionlint", "@action-validator/cli", "vite", "serve", "http-server", "wait-on"}  # `npx` tools that leave package.json alone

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
LOCAL = ("a local folder or tarball brings dependencies this hook can't list. Unpack a tarball first. Add the folder to a package.json as `file:<folder>`, "
         "write the lockfile with `npm install --package-lock-only --ignore-scripts`, then run `npm ci` as a command of its own")
CLONED = ("npm would fetch `{spec}` from a git address or a URL, which no registry or advisory covers. Install the release by its name on the npm registry")
NOT_THERE = "{folder} isn't there yet, so its lockfile can't be read. Run the install as a command of its own once it is"
UNREAD = "{what} comes from `$(...)` or a variable, so the hook can't read it. Write it on the line"
BEHIND = "`{what}` runs `{tool}` in a way this hook can't follow. Run the install as a command of its own, not behind `{what}`"
SPELL = "`{option}` isn't {tool} option this hook knows. If it is short for one, write it out in full"
SETUP = ("`setup.py {verb}` fetches what the project needs, unchecked. First `pip install --only-binary=:all: 'pip>=21.3' setuptools wheel <its dependencies>`, "
         "then `pip install --no-deps --no-build-isolation -e <folder>`")
PARSER = ("{path} is missing, so no command that names an installer or a download tool can be read. Copy scripts/claude-hooks/argv-guard.py from the .github repository there, "
          "at the commit install-guard.py came from")
DRIFT = ("{path} isn't the parser install-guard.py was written for, so no command that names an installer or a download tool can be read. "
         "Copy install-guard.py and the 4 files of new-packages/ again, all from one commit")
ELSEWHERE = "it installs from somewhere other than {where}, which this hook can't check"


class Refuse(Exception):
    """This command can't be allowed, whatever the checker says."""


class Unknown(Refuse):
    """A word that is no npm command. After another program's name it is only a word: `report.mjs npm axios`."""


_USED = ("DYN", "MAX_DEPTH", "Unparsed", "_HEREDOC", "_SHELLS", "_split_head", "_shell_script", "_close_paren", "_close_tick", "_close_ansi", "_close_dquote",
         "_close_dollar", "_brace_end", "_arith_end", "parse")


def _argv_guard():
    """The shell parser. Installed, it is this hook's own copy: the argv-guard.py beside it is another hook's, and moves without this one."""
    path = os.path.join(HERE, "new-packages", "argv-guard.py")
    if not os.path.exists(path):
        if not os.path.exists(os.path.join(HERE, "..", "gates", "check-session-install.mjs")):
            raise Refuse(PARSER.format(path=path))
        path = os.path.join(HERE, "argv-guard.py")  # in the repository
    try:
        spec = importlib.util.spec_from_file_location("argv_guard", path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        for name in _USED:
            getattr(module, name)
    except Exception as err:
        raise Refuse(DRIFT.format(path=path)) from err
    return module


def _behind_options(args: list[str], values: set[str], plain: int) -> tuple[list[str], list[str]]:
    """(the command a wrapper runs, the scripts its `-c` holds)."""
    scripts, i, options = [], 0, True
    while i < len(args):
        a = args[i]
        if options and a == "--":
            options = False
        elif options and len(a) > 1 and a.startswith("-"):
            name, eq, value = a.partition("=")
            if name not in values and re.fullmatch(r"-[A-Za-z]+", a):  # `-kt 600`, `-oL`
                at = next((n for n, c in enumerate(a[1:], 1) if f"-{c}" in values), None)
                name, eq, value = (f"-{a[at]}", a[at + 1 :], a[at + 1 :]) if at else (a, "", "")
            if name in values and not eq:
                i += 1
                value = args[i] if i < len(args) else ""
            if name in ("-c", "--command") and name in values and "--command" in values:
                scripts.append(value)
        elif plain:
            plain -= 1
        else:
            break
        i += 1
    return args[i:], scripts


def _unwrap(g, words: list[str]) -> tuple[str, list[str], list[str]]:
    """(name, arguments) of the command, behind argv-guard's wrappers and _WRAPPERS, and the scripts a wrapper is given as one word."""
    name, args = g._split_head(words)
    before = words[: len(words) - len(args) - bool(name)]
    scripts: list[str] = []
    for i, w in enumerate(before):
        if re.match(r"-S|--split-string(=|$)", w) and "env" in (b.rsplit("/", 1)[-1] for b in before[:i]):
            value = w.partition("=")[2] if w.startswith("--") and "=" in w else w[2:] if w.startswith("-S") and len(w) > 2 else "".join(before[i + 1 : i + 2])
            return "", [], [" ".join([value, *([name] if name else []), *args])]
    while True:
        if len(name) > 1 and name.startswith("-"):  # `time -p`: argv-guard takes `time` for a keyword
            name, args = "time", [name, *args]
        if name in _WRAPPERS:
            inner, more = _behind_options(args, *_WRAPPERS[name])
        elif name in _BEHIND_DASHES and args[:1] and args[0] in _BEHIND_DASHES[name]:
            at = args.index("--") if "--" in args else len(args)
            inner, more = args[at + 1 :], [v for v in [_value(args[:at], *_ONE_WORD[name])] if v]
            if at == len(args) and not more:
                return name, args, scripts
        else:
            return name, args, scripts
        scripts += more
        name, args = g._split_head(inner)


SUBSHELL, VALUE, END, SCRIPT, OUT = "\x02(", "\x02$", "\x02)", "\x02<", "\x02>"  # words _marked puts in a line
_NO_LIST, _REDIRECT = re.compile(r"\(\s*\)"), re.compile(r"\s*(\d*|&)>")  # matched in place: a copy of the rest for every `(` is slow on a long line
_QUOTED = re.compile(r"'[^']*'|\"(?:\\.|[^\"\\])*\"", re.S)


def _fed_shell(g, typed: list[str]) -> str | None:
    """What a heredoc's script starts with when this command, as typed, is a shell: a `cd` for `hc run --cwd` and `gate-run`. None when it is no shell."""
    name, args, _ = _unwrap(g, typed)
    folder = None
    if name == "gate-run" and args:
        folder, (name, args, _) = args[0], _unwrap(g, args[1:])
    elif name == "hc" and args[:1] == ["run"]:
        inner = _behind_options(args[1:], _HC_VALUES, 0)[0]
        folder, name = _value(args[: len(args) - len(inner)], "--cwd"), _unwrap(g, inner)[0]
    if name not in g._SHELLS:
        return None
    if folder and (folder.count('"') % 2 or folder.count("'") % 2):
        folder = '"$A_FOLDER_WITH_A_SPACE"'  # cut in two by the split: not known
    return f"cd {folder}\n" if folder else ""


def _marked(g, text: str) -> str:
    """The line with a word at each end of every `( )`, `$( )` and `<( )`, and one on each command that has a heredoc.

    argv-guard's parser flattens those. A `cd` inside them ends with them, and a script in a heredoc isn't read from a pipe.
    """
    out: list[str] = []
    heredocs: list[tuple[str, bool, str | None, bool]] = []  # its last line, `<<-`, what a shell that reads it does first (None: no shell does), with `$( )` left for this shell to run
    i, n, first = 0, len(text), 0  # first: where this command starts

    def inside(start: int, kind: str) -> int:
        end = g._close_paren(text, start)
        body = text[start:end]
        bare = _QUOTED.sub("''", body)
        if len(re.findall(r"\bcase\s+\S+\s+in\b", bare)) > len(re.findall(r"\besac\b", bare)):
            raise g.Unparsed  # the `)` of a pattern was taken for the end
        out.append(f"'{kind}';" + _marked(g, body) + f"\n'{END}'\n)")
        if kind == SUBSHELL and _REDIRECT.match(text, end + 1):
            out.append(f" '{OUT}' ")  # `( ... ) > file`: something for the redirect to stand on
        return end + 1

    def ticks(start: int) -> int:
        """Backticks, written as `$( )`."""
        end = g._close_tick(text, start + 1)
        out.append(f"$('{VALUE}';" + _marked(g, re.sub(r"\\([`$\\])", r"\1", text[start + 1 : end])) + f"\n'{END}'\n)")
        return end + 1

    while i < n:
        c = text[i]
        if c == "\\":
            step = i + 2
        elif c == "'":
            step = text.find("'", i + 1) + 1
            if not step:
                raise g.Unparsed
        elif text.startswith("$'", i):
            step = g._close_ansi(text, i + 2) + 1
        elif c == '"':
            end = g._close_dquote(text, i + 1)
            while i < end:
                if text[i] == "\\":
                    out.append(text[i : i + 2])
                    i += 2
                elif text.startswith("$(", i) and not (text.startswith("$((", i) and g._arith_end(text, i + 3)):
                    out.append("$(")
                    i = inside(i + 2, VALUE)
                elif text[i] == "`":
                    i = ticks(i)
                elif text.startswith(("$(", "${"), i):
                    step = g._close_dollar(text, i) if text[i + 1] == "(" else g._brace_end(text, i + 2, True) or i + 2
                    out.append(text[i:step])
                    i = step
                else:
                    out.append(text[i])
                    i += 1
            step = end + 1
        elif c == "`":
            i = ticks(i)
            continue
        elif text.startswith("${", i):
            step = g._brace_end(text, i + 2) or i + 2
        elif text.startswith("$((", i) and g._arith_end(text, i + 3):
            step = g._arith_end(text, i + 3)
        elif text.startswith("$(", i) or text.startswith("<(", i) or text.startswith(">(", i):
            out.append(text[i : i + 2])
            i = inside(i + 2, VALUE)
            continue
        elif text.startswith("((", i) and g._arith_end(text, i + 2):
            step = g._arith_end(text, i + 2)
        elif c == "(" and text[i - 1 : i] != "=" and not _NO_LIST.match(text, i):  # not a list, not a function's `()`
            out.append("(")
            i = first = inside(i + 1, SUBSHELL)
            continue
        elif c == "#" and (i == 0 or text[i - 1] in " \t\n;&|("):
            step = text.find("\n", i)
            step = n if step < 0 else step
        elif text.startswith("<<<", i):
            step = i + 3
        elif text.startswith("<<", i) and (m := g._HEREDOC.match(text, i)):
            runs = _fed_shell(g, text[first:i].split())
            heredocs.append((m[2] or m[3] or m[5] or "", m[1] == "-", runs, m[2] is None and m[3] is None and not m[4]))
            out.append(f" '{SCRIPT}' ")
            step = m.end()
        elif c == "\n" and heredocs:
            out.append("\n")
            i += 1
            scripts = ""
            for delim, tabs, runs, live in heredocs:
                body = re.compile(rf"^{chr(9) + '*' if tabs else ''}{re.escape(delim)}$", re.M).search(text, i)
                if not body:
                    raise g.Unparsed
                script = text[i : body.start()]
                if runs is not None:  # after its last line, since argv-guard drops what it doesn't see a shell for
                    scripts += f"\n'{SUBSHELL}';\n{runs}{_marked(g, script)}\n'{END}'\n"
                    script = ""
                elif live and re.search(r"\$\(|`", script):
                    script = _marked_data(g, script)
                out.append(script + text[body.start() : body.end()] + "\n")
                i = first = body.end() + 1
            heredocs = []
            out.append(scripts)
            continue
        else:
            step = i + 1
            first = step if c in ";&|\n" else first
        out.append(text[i:step])
        i = step
    return "".join(out)


def _marked_data(g, text: str) -> str:
    """The same for the text of a heredoc, where only `$( )` and backticks mean anything."""
    out, i = [], 0
    while i < len(text):
        if text[i] == "\\":
            step = i + 2
        elif text.startswith("$((", i) and g._arith_end(text, i + 3):
            step = g._arith_end(text, i + 3)
        elif text[i] == "`" or text.startswith("$(", i):
            step = g._close_tick(text, i + 1) + 1 if text[i] == "`" else g._close_paren(text, i + 2) + 1
            out.append(_marked(g, text[i:step]))
            i = step
            continue
        else:
            step = i + 1
        out.append(text[i:step])
        i = step
    return "".join(out)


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
    """(options with their values, the other words). `--` ends the options. `attached`: `-rfile` is `-r file`, and `-qrfile` is `-q -r file`."""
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
            if attached and not a.startswith("--") and len(a) > 2:  # letters, up to the first that takes a value: the rest is that
                at = next((n for n, c in enumerate(a) if n and "-" + c in values), len(a) - 1)
                for c in a[1:at]:
                    options.setdefault("-" + c, []).append("")
                name, value = "-" + a[at], a[at + 1 :].removeprefix("=")
                eq = a[at + 1 :]  # a bare `=` is a value too
            if not eq and name in values and i + 1 < len(args):
                i += 1
                value = args[i]
            options.setdefault(name, []).append(value)
        else:
            words.append(a)
        i += 1
    return options, words


def _npm_options(args: list[str], first: bool = False, more: frozenset = frozenset()) -> tuple[dict[str, list[str]], list[str]]:
    """The same, as npm reads them. `first`: everything after the first word is left unread, as npx and `npm <command>` need."""
    values = _NPM_VALUES | more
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
        names = [name]
        if len(name) > 2 and name[1] != "-" and name not in _NPM_SHORT:  # npm drops the dashes: one-letter options and no long one's name, or a long one
            letters = set(name[1:]) <= _NPM_LETTERS and "-" + name not in _NPM_ALL
            names = ["-" + c for c in name[1:]] if letters else ["-" + name]
            name = names[-1]
        if not eq and i < len(args):
            if names[-1] in values and not (args[i].startswith("-") and len(args[i]) > 1) or args[i] in ("true", "false"):
                value = args[i]
                i += 1
                if name in _NPM_11:
                    options.setdefault(APART, []).append(name)
        for n in names:
            options.setdefault(n, []).append(value)
    return options, words


def _on(options: dict, *names: str) -> bool:
    return any(n in options and options[n][-1] != "false" for n in names)


def _is_local(spec: str) -> bool:
    return spec.startswith((".", "/", "~", "file:"))


def _need_registry(spec: str) -> None:
    """Refuses what npm takes from a file, a git address or a URL: `user/repo`, `x@git+https://...`, `./x.tgz`."""
    if re.search(r"\w\s+@?[a-z]", spec):
        raise Refuse(f"`{spec[:120]}` holds more than one name. Write the names out on the command")
    asked = re.sub(r"^(@[^/@:]+/)?[^/@:]+@", "", spec, count=1)
    if asked != spec and asked.startswith("npm:"):  # another name for a release
        return _need_registry(asked[4:])
    if _is_local(asked) or re.search(r"\.(tgz|tar|tar\.gz)$", asked, re.I) and ":" not in asked:
        raise Refuse(LOCAL)
    if ":" in asked or "/" in asked and not (asked == spec and re.fullmatch(r"@[^/@:]+/[^/@:]+", spec)):
        raise Refuse(CLONED.format(spec=spec[:120]))
    return None


def _need_spelled(options: dict, known: set[str], tool: str) -> None:
    """Refuses an option that isn't known: npm and pip take any start of a long one, so `--regist` is a registry."""
    for o in options:
        if o.startswith("-") and ":" not in o and not {o, "--" + o[2:].removeprefix("no-")} & known:
            raise Refuse(SPELL.format(option=o[:60], tool=tool))


def _need_npm(options: dict) -> None:
    for o in options.get(APART, []):
        raise Refuse(f"npm 10 doesn't know `{o}` and would install the word after it as a package. Write it as `{o}=<value>`")
    _need_spelled(options, _NPM_ALL | _NPM_SHORT | {"-" + c for c in _NPM_LETTERS}, "an npm")
    registry = next((options[o][-1] for o in ("--registry", "--reg") if o in options), _NPM_REGISTRY)
    if registry.rstrip("/") != _NPM_REGISTRY or any(o.endswith(":registry") or o in ("--userconfig", "--globalconfig") for o in options):
        raise Refuse(ELSEWHERE.format(where="the npm registry"))


def _npm_verb(word: str) -> str:
    """The command npm runs for this word: it takes any start of a name that fits only one (`npm upd`), and `cleanInstall`."""
    word = re.sub(r"[A-Z]", lambda m: "-" + m[0].lower(), word)
    known = (_NPM_INSTALL, _NPM_CI, _NPM_REMOVE, _NPM_UPDATE, _NPM_EXEC, _NPM_INIT, {"audit"})
    if not word or word in _NPM_OTHER or any(word in names for names in known):
        return word
    return next((name for names in known for name in sorted(names) if name.startswith(word)), word)


def _satisfies(version: str, asked: str) -> bool:
    """Does an installed version fit `1.2.3`, `1`, `1.2`, `1.x`, `^1.2` or `~1.2`? Anything else is no: npm would look it up."""
    m = re.fullmatch(r"([\^~]?)v?(\d+)(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?", asked)
    if version == asked:
        return True
    if not m or not re.fullmatch(r"\d+\.\d+\.\d+", version):
        return False
    have, low = [int(p) for p in version.split(".")], [int(p) for p in m.groups()[1:] if p and p.isdigit()]
    if m[1] == "^":
        fixed = next((i + 1 for i, p in enumerate(low) if p), len(low))
    else:
        fixed = min(2, len(low)) if m[1] == "~" else len(low)
    return have[:fixed] == low[:fixed] and have[: len(low)] >= low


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
    committed = subprocess.run(["git", "-c", "core.fsmonitor=false", "show", "HEAD:./package.json"], cwd=root, capture_output=True,
                               timeout=min(5, _seconds_left()), env={**os.environ, "GIT_OPTIONAL_LOCKS": "0"})
    if committed.returncode == 0 and json.loads(committed.stdout).get("overrides") != manifest.get("overrides"):
        return "its overrides changed"
    return None


def _installed(spec: str, cwd: str) -> bool:
    """Would npx run what is already here? It looks for a bare name's program in every folder above `cwd`, and for a version only in this project."""
    m = re.match(r"^((?:@[^/]+/)?[^@/]+)(?:@(.+))?$", spec)
    if not m:
        return False
    name, version = m.groups()
    there = _read_json(os.path.join(_project(cwd), "node_modules", name, "package.json"))
    if there and (version is None or _satisfies(str(there.get("version")), version)):
        return True
    # `@other/eslint` is another package's eslint.
    return version is None and "/" not in name and any(os.path.lexists(os.path.join(d, "node_modules", ".bin", name)) for d in _above(cwd))


_SAVES = {"-P": "dependencies", "--save-prod": "dependencies", "-D": "devDependencies", "--save-dev": "devDependencies", "-O": "optionalDependencies",
          "--save-optional": "optionalDependencies", "--save-peer": "peerDependencies"}


def _ranged(specs: list[str], options: dict, root: str, folder: str) -> list[list[str]]:
    """The names as npm asks for them: a bare one takes the range package.json has. One list for each workspace it goes to, where they differ."""
    members = _members(root, _read_json(os.path.join(root, "package.json")))
    asked = [os.path.normpath(w) for o in ("-w", "--workspace") for w in options.get(o, [])]
    at = [d for d in sorted(members) if _on(options, "-ws", "--workspaces") or any(
        w == (_read_json(os.path.join(d, "package.json")) or {}).get("name") or (os.path.relpath(d, root) + os.sep).startswith(w + os.sep) for w in asked)]
    at = at or [next((d for d in _above(folder) if d in members), root)]
    save = next((kind for flag, kind in _SAVES.items() if _on(options, flag)), None)
    out: list[list[str]] = []
    for d in at:
        manifest = _read_json(os.path.join(d, "package.json")) or {}
        ranges = {k: v for w in reversed(_WANTS) if save in (None, w) for k, v in (manifest.get(w) or {}).items()}
        line = [f"{s}@{ranges[s]}" if ranges.get(s) else s for s in specs]  # a spec with a version is no name in there
        if line not in out:
            out.append(line)
    return out


def _lock_off(root: str) -> bool:
    """Does the project's .npmrc, or else the user's, tell npm to leave the lockfile aside?"""
    off = False
    for path in (os.path.expanduser("~/.npmrc"), os.path.join(root, ".npmrc")):
        try:
            with open(path, encoding="utf-8", errors="replace") as f:
                for value in re.findall(r"^\s*[\"']?(?:package-lock|shrinkwrap)[\"']?\s*=[ \t]*[\"']?([^\s\"';#]*)", f.read(), re.M):
                    off = value != "true"
        except OSError:
            pass
    return off


def _behind(what: str, args: list[str], cwd: str) -> None:
    """Refuses an install in the words given to a command this hook doesn't know, which may run them."""
    unknown = 0
    for i, a in enumerate(args[:-1]):
        if a.rsplit("/", 1)[-1] in _SHELLS:  # `retry 3 bash -c 'npm ci'`
            script = next((v for o, v in zip(args[i + 1 :], args[i + 2 :]) if re.match(r"-\w*c$", o)), "")
            try:
                _behind(what, re.findall(r"[^\s;&|()'\"]+", script), cwd)
            except Refuse as why:
                raise Refuse(BEHIND.format(what=what[:60], tool=a.rsplit("/", 1)[-1])) from why
        tool = re.sub(r"^(np[mx])-cli\.js$", r"\1", a.rsplit("/", 1)[-1])
        if tool in _TOOLS or re.fullmatch(r"(pip|python)[\d.]*", tool):
            try:
                found = any(r["kind"] not in ("changes", "settings", "here") for r in _simple(tool, args[i + 1 :], cwd))
            except Unknown:
                unknown += 1
                if unknown < MAX_CHOICES:
                    continue
                found = True  # too many to read
            except Refuse:
                found = True
            if found:
                raise Refuse(BEHIND.format(what=what[:60], tool=tool))
            return  # the words after it are its own


_TOOLS = {"npm", "npx", "corepack"} | _RUNS_AT_ONCE | set(_UNCHECKED)
_MODULES = {"pip", "venv", "build"} | _TOOLS  # _run_python reads what follows these


def _npm_from(options: dict, cwd: str) -> tuple[str, bool]:
    """(folder, was it named with --prefix)."""
    for flag in ("--prefix", "-C"):
        if flag in options:
            return os.path.normpath(os.path.join(cwd, os.path.expanduser(options[flag][-1]))), True
    return cwd, False


def _npm_request(specs: list[str], options: dict, project: str | None = None) -> dict:
    """`project`: the folder whose .npmrc npm reads, None for a global install."""
    for spec in specs:
        _need_registry(spec)
    _need_npm(options)
    if project:
        try:
            with open(os.path.join(project, ".npmrc"), encoding="utf-8", errors="replace") as f:
                if re.search(rf"^\s*(\S+:)?registry\s*=\s*(?!{re.escape(_NPM_REGISTRY)}/?\s*$)", f.read(), re.M):
                    raise Refuse(ELSEWHERE.format(where="the npm registry (its .npmrc says so)"))
        except (OSError, ValueError):
            pass  # there is none
    flags = [o for o in _NPM_KEPT if _on(options, o)] + ([f"--tag={options['--tag'][-1]}"] if "--tag" in options else [])
    before = next((options[o][-1] for o in ("--before", "--enjoy-by") if o in options), None)
    return {"kind": "npm", "specs": specs, "before": before, "flags": flags, "project": project, "overrides": False}


def _harmless(key: str, value: str) -> bool:
    """Does this npm setting leave alone what an install picks, and where from? npm skips an empty one in the environment."""
    return key in _NPM_HARMLESS or not value or key == "registry" and value.rstrip("/") == _NPM_REGISTRY


def _npm(args: list[str], cwd: str) -> list[dict]:
    options, words = _npm_options(args, first=True)
    sub, rest = (_npm_verb(words[0]), words[1:]) if words else ("", [])
    if sub in _NPM_EXEC:
        return _npx(rest, cwd, options)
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
    spaces = _on(options, "-w", "--workspace", "-ws", "--workspaces")
    if sub in _NPM_INIT and not (spaces and not rest):
        if spaces:
            raise Refuse("`npm init -w` with a name runs that package, then installs what it wrote. Run `npm create <name>` in the workspace's folder, "
                         "add the folder to package.json, then write the lockfile with `npm install --package-lock-only --ignore-scripts`")
        for w in rest[:1]:
            _need_registry(re.sub(r"^@[^/@]+(@[^/]*)?$", "x", w))  # `npm init @scope` is a name; `npm init user/repo` is a git address
        made = [w if w.startswith("@") and "/" not in w else re.sub(r"^(@[^/]+/)?", r"\1create-", w, count=1) for w in rest[:1]]
        return [_npm_request([re.sub(r"^(@[^/@]+)(@.*)?$", r"\1/create\2", m) for m in made], options, _project(_npm_from(options, cwd)[0]))] if made else []
    if sub == "explore":
        _behind("npm explore", rest[1:], cwd)
    if sub == "set" or rest[:1] == ["set"] and (sub == "c" or len(sub) > 2 and "config".startswith(sub)):
        given = rest if sub == "set" else rest[1:]
        pairs = [w.partition("=")[::2] for w in given] if "=" in "".join(given[:1]) else [(given[0], "".join(given[1:2]))] if given else []
        return [{"kind": "settings", "what": "npm config set"} for k, v in pairs if not _harmless(k, v)][:1]
    if sub not in _NPM_CI | _NPM_INSTALL | _NPM_REMOVE and not (spaces and (sub in _NPM_INIT or sub in ("version", "verison"))):  # in a workspace those two install its tree
        if sub == "pack" or sub == "cache" and rest[:1] == ["add"]:
            for w in rest[sub == "cache" :]:
                if not _is_local(w) and not re.search(r"[\x00$]|^(?!git)[^#]*\.(tgz|tar\.gz)$", w):  # a tarball is only saved
                    _need_registry(w)  # npm installs what a git address needs, to build it
        if re.search(r"[\x00$]", sub):
            raise Refuse(UNREAD.format(what="the npm command"))
        if sub and not any(q.startswith(sub) for q in _NPM_QUIET):
            raise Unknown(f"`npm {sub[:60]}` isn't an npm command this hook knows. For a script of the project, run `npm run {sub[:60]}`")
        return []
    _need_npm(options)
    if lock_only:
        return [{"kind": "changes", "what": f"npm {sub} --package-lock-only"}]
    everywhere = _on(options, "-g", "--global") or options.get("--location", [""])[-1] == "global" or options.get("-L", [""])[-1] == "global"
    folder, named = _npm_from(options, cwd)
    unlocked = any(options.get(o, [""])[-1] == "false" for o in ("--package-lock", "--shrinkwrap")) or "--no-package-lock" in options or "--no-shrinkwrap" in options
    here = {"kind": "lockfile", "dir": folder, "exact": named, "how": "ci" if sub in _NPM_CI else "install", "unlocked": unlocked}
    if sub in _NPM_CI:
        return [here]
    if sub in _NPM_REMOVE:
        return [] if everywhere else [here | {"how": "remove"}]
    if sub in _NPM_INIT or sub not in _NPM_INSTALL:  # `npm version patch`: its words name no package
        return [here]
    if any(_is_local(w) for w in rest) or (everywhere and not rest and sub not in ("link", "ln")):
        raise Refuse(LOCAL)
    root = folder if named else _project(folder)
    lists = [] if not rest else [rest] if everywhere or sub in ("link", "ln") else _ranged(rest, options, root, folder)
    specs = [_npm_request(names, options, None if everywhere else root) | {"overrides": not everywhere} for names in lists]
    return specs if everywhere else specs + [here | {"named": bool(rest)}]


def _npx(args: list[str], cwd: str, before: dict | None = None) -> list[dict]:
    """`before`: the options of `npm <options> exec`, None for npx."""
    # npx dropped its -n, and still eats the word after it. In `npm exec` it means no.
    end = args.index("--") if before is not None and "--" in args else len(args)
    options, words = _npm_options(args[:end], first=True, more=frozenset({"-p"} if before is not None else {"-p", "-n", "--npm", "--node-arg"}))
    if before is not None:
        later, rest = _npm_options(words[1:])  # `npm exec tool --package=x`: npm's own, up to a `--`. Those it doesn't know do nothing.
        words = words[:1] + rest + args[end + 1 :]
        for name, values in later.items():
            if name in _NPM_ALL or name in ("-c", "-y", "-n") or name.startswith("--") and any(o.startswith(name) for o in _NPM_PICKS):
                options.setdefault(name, []).extend(values)
        for name, values in before.items():
            options[name] = values + options.get(name, [])
    no = _on(options, "--no", "--no-yes", "-n" if before is not None else "--no-install") or options.get("--yes", [""])[-1] == "false"
    if no and not _on(options, "-y", "--yes") or _on(options, "--help", "-h", "--version", "-v"):
        return []
    cwd = _npm_from(options, cwd)[0]
    _need_npm(options)
    named, scripts = options.get("-p", []) + options.get("--package", []), options.get("-c", []) + options.get("--call", [])
    asked = named or ([] if scripts else words[:1])
    if any(_is_local(s) for s in asked):
        raise Refuse(LOCAL)
    specs, root = [s for s in asked if not _installed(s, cwd)], _project(cwd)
    here = [s for s in asked if s not in specs]
    bare = _lock_name(root) is not None and not os.path.isdir(os.path.join(root, "node_modules"))
    out = [_npm_request(specs, options, root) | {"bare": bare}] if specs else []
    out += [{"kind": "here", "specs": here, "options": options, "root": root}] if here else []
    out += [{"kind": "script", "text": s} for s in scripts]
    inner = re.sub(r"(?<=.)@.*$", "", words[0]) if words else ""
    if inner in _TOOLS:  # npx npm@11 install <name>
        return out + _simple(inner, words[1:], cwd)
    if words:
        _behind(f"npx {words[0]}", words[1:], cwd)
    return out


def _pip(args: list[str], cwd: str) -> list[dict]:
    options, words = _options(args, _PIP_VALUES, attached=True)
    if words[:1] == ["config"] and words[1:2] in (["set"], ["edit"]):
        return [{"kind": "settings", "what": "pip config"}]
    if words and re.search(r"[\x00$]", words[0]):
        raise Refuse(UNREAD.format(what="the pip command"))
    if not words or words[0] not in ("install", "download", "wheel", "lock") or _on(options, "--help", "-h"):
        return []
    names, editable = words[1:], options.get("-e", []) + options.get("--editable", [])
    files = [(o, v) for o, short in (("-r", "-r"), ("--requirement", "-r"), ("-c", "-c"), ("--constraint", "-c")) for v in options.get(o, []) for o in [short]]
    _need_spelled(options, _PIP_VALUES | _PIP_FLAGS | _PIP_ELSEWHERE, "a pip")  # first: one it can't read may name the files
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
    skip = False
    for i, a in enumerate(args):
        if a in _UNCHECKED[name]:
            if name == "brew" and a == "bundle" and args[i + 1 : i + 2] and args[i + 1] in ("check", "dump", "list", "cleanup"):
                return
            after = args[i + 1 :]
            if a in _RUNS:
                after = after[: next((n for n, w in enumerate(after) if not w.startswith("-")), len(after))]
            if {"--help", "--version", "--dry-run"} & {*args[:i], *after}:  # not -v: with a verb it is brew's and uv's --verbose
                return
            raise Refuse(NO_CHECK.format(tool=name))
        after_option = i > 0 and args[i - 1].startswith("-") and "=" not in args[i - 1]
        if a.startswith("-") or after_option or skip or a in _PASS_THROUGH:
            skip = a == "workspace"
            continue
        return  # a script or a command that installs nothing: `pnpm run`, `yarn playwright install`
    words = [a for i, a in enumerate(args) if not a.startswith("-") and a not in ("true", "false") and (i == 0 or args[i - 1] not in _YARN_VALUES)]
    if name == "yarn" and not words and not {"--help", "-h", "--version", "-v"} & set(args):  # on its own it installs
        raise Refuse(NO_CHECK.format(tool=name))


def _python(args: list[str]) -> tuple[str | None, list[str]]:
    """(the module `-m` names, its arguments), or (None, the script and its arguments). Python's options come first and may be one word: `-Im pip`, `-mpip`."""
    i = 0
    while i < len(args):
        a = args[i]
        if not a.startswith("-") or a == "-":
            return None, args[i:]
        takes = None if a.startswith("--") else next((n for n, c in enumerate(a) if c in "mcWX"), None)
        if takes:
            value = a[takes + 1 :]
            if not value:
                i += 1
                value = args[i] if i < len(args) else ""
            if a[takes] in "mc":
                return (value, args[i + 1 :]) if a[takes] == "m" else (None, [])
        i += 2 if a == "--check-hash-based-pycs" else 1
    return None, []


def _run_python(args: list[str], cwd: str) -> list[dict]:
    module, rest = _python(args)
    if module is None:
        script = os.path.basename(rest[0]) if rest else ""
        verb = next((a for a in rest[1:] if a in ("develop", "install", "easy_install")), None)
        if script == "setup.py" and verb:
            raise Refuse(SETUP.format(verb=verb))
        return _pip(rest[1:], cwd) if re.fullmatch(r"pip[\d.]*", script) else []
    tool = module.partition(".")[0]  # `-m pip._internal` is pip too
    if tool == "pip":
        return _pip(rest, cwd)
    if tool == "venv" and "--upgrade-deps" in rest:
        raise Refuse("`--upgrade-deps` brings the newest pip into the new venv, unchecked. Make the venv without it, then `pip install --only-binary=:all: pip==<version>`")
    if tool == "build" and rest != ["--version"] and not {"-n", "--no-isolation", "-h", "--help"} & set(rest) or tool in _RUNS_AT_ONCE:
        raise Refuse(NO_CHECK.format(tool=tool) + (". With the build tools installed that way, `python -m build --no-isolation` brings nothing" if tool == "build" else ""))
    if tool in _UNCHECKED:
        _refuse_unchecked(tool, rest)
    return []


def _simple(name: str, args: list[str], cwd: str) -> list[dict]:
    if name == "npm":
        return _npm(args, cwd)
    if name == "npx":
        return _npx(args, cwd)
    if re.fullmatch(r"pip[\d.]*", name):
        return _pip(args, cwd)
    if re.fullmatch(r"python[\d.]*", name):
        return _run_python(args, cwd)
    if name == "corepack" and args:
        if args[0] in ("use", "up", "prepare", "install", "hydrate"):
            raise Refuse(NO_CHECK.format(tool=name))
        return _simple(re.sub(r"(?<=.)@.*$", "", args[0]), args[1:], cwd)
    if name in _RUNS_AT_ONCE and [a for a in args if not a.startswith("-")]:
        raise Refuse(NO_CHECK.format(tool=name))
    if name in _UNCHECKED:
        _refuse_unchecked(name, args)
        at = next((i for i, a in enumerate(args) if a in ("run", "exec")), None)
        if at is not None:
            _behind(f"{name} {args[at]}", args[at + 1 :], cwd)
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
    if name == "deno":
        return "-" in args
    if name in _SHELLS:
        args = [a for i, a in enumerate(args) if not i or not re.match(r"^[-+]\w*[oO]$|^--(rcfile|init-file)$", args[i - 1])]  # `-o pipefail`
        return "-s" in args or not any(re.match(r"^-\w*c", a) or not a.startswith("-") and a != "/dev/stdin" for a in args)
    for a in args:
        if a in ("-", "/dev/stdin"):
            return True
        if not a.startswith("-") or re.match(r"^-\w*[cemp]|^--(eval|print|test|check)", a):
            return False
    return True


class Reader:
    """Walks every command a line runs, through the wrappers argv-guard reads.

    `cwds` is every folder a command may run in: a loop over plain names gives one each. A `cd` inside `( )` or `$( )`
    ends with it. Where _marked can't tell (a `case` in one), a `cd` that leads nowhere is tried from the line's own folder too.
    """

    def __init__(self, guard, start: str):
        self.guard = guard
        self.start = start
        self.requests: list[dict] = []
        self.fix: str | None = None
        self.variables: dict[str, list[str] | None] = {"HOME": [os.path.expanduser("~")], "TMPDIR": [os.environ.get("TMPDIR", "/tmp").rstrip("/")]}
        self.fetched: set[str] = set()  # variables that hold a download
        self.elsewhere: str | None = None  # a setting this line changes before an install: what it says
        self.bare = False  # npx fetches a program in a project with a lockfile and no node_modules
        self.trees: dict[str, tuple[str, str]] = {}  # folders this line gives another commit's files: folder -> (repository, ref)
        self.filled: dict[str, str] = {}  # folders whose node_modules an earlier command on this line fills -> where that lockfile can be read
        self.fresh: dict[str, bool] = {}  # folders this line makes -> are they still empty?
        self.gone: set[str] = set()  # what this line removes
        self.removed: set[str] = set()  # the packages it uninstalls
        self.written: dict[str, str] = {}  # names of files this line writes -> the command that does
        self.changes: list[tuple[str | None, str, str]] = []  # what on this line may have changed what an install reads: (folder, or None for anywhere; the command; tree, manifest or tool)
        self.busy = False  # something before this may have made a folder that isn't there yet
        self.marked = True  # the line's subshells are known
        self.venvs: dict[str, str] = {}  # made on this line: folder -> the python that makes it
        self.active: str | None = None  # the venv this line activates
        self.path: list[str] = []  # folders this line puts before PATH
        self.inited: set[str] = set()  # new folders with a package.json of their own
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
                out.append(other if not self.marked and not os.path.isdir(path) and os.path.isdir(other) and not self.within(path, self.trees) and not self.within(path, self.fresh) else path)
        there = [f for f in out if not self.marked and os.path.isdir(f)]
        out = list(dict.fromkeys(there or out))
        return out if len(out) <= MAX_CHOICES else [self.guard.DYN]

    @staticmethod
    def within(folder: str, those) -> str | None:
        return next((t for t in those if folder == t or folder.startswith(t + os.sep)), None)

    def text(self, text: str, cwds: list[str], depth: int = 0) -> list[str]:
        """Reads a line; returns the folders it ends in."""
        g = self.guard
        commands: list = []
        outside, self.marked = self.marked, True
        try:
            g.parse(_marked(g, text), commands, depth)
        except g.Unparsed:
            commands, self.marked = [], False
            g.parse(text, commands, depth)
        downloads = got = False  # this pipeline, and anything in this subshell, began with curl or wget
        fetches = any(_unwrap(g, c)[0] in ("curl", "wget") for c in commands)
        if fetches:
            self.fetched |= set(_FETCHED_VALUE.findall(text))
        fed = False  # this subshell's own input is a download
        frames: list[tuple] = []  # the subshells and substitutions we are in
        others: dict[int, list[str]] = {}  # where the commands of a backtick or a heredoc stand
        group = None
        for words in commands:
            if words[0] in (SUBSHELL, VALUE):
                frames.append((words[0], cwds, group, downloads, got, fed, dict(self.variables), self.active, self.before, list(self.stack)))
                group = words.group
                fed = words[0] == SUBSHELL and (downloads if words.piped else fed)
                downloads = got = False
                continue
            if words[0] == END and frames:
                kind, cwds, group, before, had, fed, self.variables, self.active, self.before, self.stack = frames.pop()
                downloads = downloads or got if kind == SUBSHELL else before
                got = had or got and kind == SUBSHELL
                continue
            scripted = SCRIPT in words if self.marked else bool(_HEREDOC_SCRIPT.search(text))
            words[:] = [w for w in words if w != SCRIPT]
            name, args, _ = _unwrap(g, words)
            if words[0] == OUT:
                self.wrote("a redirect", list(words.writes), cwds)
                continue
            fetched = downloads if words.piped else fed
            runs = name in _SHELLS or bool(_RUNTIME.fullmatch(name))
            if runs and fetched and _runs_stdin(name, args) and not scripted:
                raise Refuse(PIPED)
            downloads = name in ("curl", "wget") or fetched
            got = got or downloads
            if fetches and (runs or name in ("eval", "source", ".")) and _FETCHED_SCRIPT.search(text) and (not args or any(g.DYN in a or a.startswith("-") for a in args)):
                raise Refuse(PIPED)
            if (name == "eval" or runs and any(re.match(r"^-\w*[ce]", a) for a in args)) and any(a[1:] in self.fetched for a in args if a.startswith("$")):
                raise Refuse(PIPED)
            subshell = not self.marked and "(" in text
            if not self.marked:  # a `cd` may have ended with its subshell: every folder named so far stays in play
                cwds = list(dict.fromkeys([*cwds, *self.words(words, cwds, depth, subshell=subshell, text=text)]))[-MAX_CHOICES:]
            elif words.group is group:
                cwds = self.words(words, cwds, depth, text=text)
            else:
                others[id(words.group)] = self.words(words, others.get(id(words.group), cwds), depth, text=text)
        self.marked = outside
        return cwds

    def nested(self, script: str, cwds: list[str], depth: int) -> list[str]:
        """A script inside a command. One that can't be parsed leaves the rest of the line to be read."""
        marked = self.marked
        try:
            return self.text(script, cwds, depth + 1)
        except self.guard.Unparsed:
            self.marked = marked
            return cwds

    def set_variable(self, word: str, cwds: list[str]) -> None:
        m = re.match(r"^([A-Za-z_]\w*)=(.*)$", word, re.S)
        if m:
            values = self.known(m[2], cwds)
            self.variables[m[1]] = None if self.guard.DYN in values[0] else values
            self.set_elsewhere(m[1], m[2])
            if m[1] == "PATH":
                self.path = [f for part in m[2].split("$PATH")[0].split(":") if part for f in self.folders(part, cwds)] + (self.path if "$PATH" in m[2] else [])

    def set_elsewhere(self, name: str, value: str) -> None:
        npm = re.match(r"(?i)npm_config_(.+)$", name)
        if npm and not _harmless(npm[1].lower().replace("_", "-"), value) or name.startswith("PIP_") and value and name[4:] not in _PIP_HARMLESS:
            self.elsewhere = f"{name} is set"

    def words(self, words: list[str], cwds: list[str], depth: int, subshell: bool = False, text: str = "") -> list[str]:
        """Reads one command; returns the folders the next one may run in."""
        g = self.guard
        if depth > g.MAX_DEPTH:
            return cwds
        name, args, scripts = _unwrap(g, words)
        for i, w in enumerate(words[: len(words) - len(args)]):  # `env -C folder npm ci`
            wrappers = {b.rsplit("/", 1)[-1] for b in words[:i]}
            if "env" in wrappers and w == "-C" or "sudo" in wrappers and w == "-D" or wrappers & {"env", "sudo"} and re.match(r"--chdir(=|$)", w):
                folder, rest = ([w.partition("=")[2]], words[i + 1 :]) if "=" in w else (words[i + 1 : i + 2], words[i + 2 :])
                self.words(words[:i] + rest, self.folders(folder[0], cwds) if folder else cwds, depth + 1, text=text)
                return cwds
        for made in re.findall(rf"{re.escape(FRESH)}-\d+", " ".join(words)):
            self.fresh.setdefault(made, True)
        for w in words[: len(words) - len(args)]:
            if w.startswith("SECURITY_FIX="):
                self.fix = w.partition("=")[2]
            self.set_elsewhere(*w.partition("=")[::2])
            if w.startswith("PATH=") and name:
                self.set_variable(w, cwds)
        for script in scripts:
            self.nested(script, cwds, depth)
        if _RUNTIME.fullmatch(name) and args and g.DYN in self.known(args[0], cwds)[0]:  # `node $(which npm) install x`
            self.unread(args[0], args[1:], cwds, text)
        if "$" in name or g.DYN in name:  # `NPM=npm; $NPM install x`
            values = self.known(name, cwds)
            if g.DYN in values[0]:
                if any(r["kind"] == "pip" for r in self.asked("python3", args, cwds)):
                    raise Refuse(UNREAD.format(what="the Python it installs into"))
                self.unread(name, args, cwds, text)
            else:
                for value in values:
                    self.words([*value.split(), *args], cwds, depth + 1, text=text)
                return cwds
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
        elif name in _SHELLS:
            script = g._shell_script(args)
            if script:
                self.nested(script, cwds, depth)
            _behind(name, self.plain(args, cwds), cwds[0])  # what it is given: `sh -c '"$@"' _ npm install x`, `bash run.sh npm ci`
        elif name == "eval":
            return self.nested(" ".join(args), cwds, depth)
        elif name in ("source", "."):
            if args and args[0].endswith("/bin/activate"):
                self.active = next(iter(self.folders(args[0], cwds)))
                self.active = g.DYN if g.DYN in self.active else self.active[: -len("/bin/activate")]
        elif name == "deactivate":
            self.active = None
        elif name in ("hc", "gate-run"):
            if name == "hc" and args[:1] != ["run"]:
                return cwds
            inner = _behind_options(args[1:], _HC_VALUES, 0)[0] if name == "hc" else args[1:]  # a template's name is an unknown command, and its task one word
            options = args[: len(args) - len(inner)]
            if any(re.match(r"--on(=|$)", o) for o in options):
                return cwds  # on another machine
            given = options[options.index("--cwd") + 1 :][:1] if "--cwd" in options else options if name == "gate-run" else [o[6:] for o in options if o.startswith("--cwd=")]
            there = self.folders(given[0], cwds) if given else cwds
            if len(inner) == 1:
                self.nested(inner[0], there, depth)
            elif inner:
                self.words(inner, there, depth + 1, text=text)
        elif name == "xargs":
            options, _ = _options(args, _XARGS_VALUES, attached=True)
            inner = self.xargs(args)
            put = options.get("-I", options.get("-J", [None]))[-1]
            if inner:
                self.words([w.replace(put, g.DYN) for w in inner] if put else inner + [g.DYN], cwds, depth + 1, text=text)
        elif name == "find":
            for i, a in enumerate(args):
                if a in ("-exec", "-execdir", "-ok", "-okdir"):
                    inner = list(itertools.takewhile(lambda w: w not in (";", "+"), args[i + 1 :]))
                    self.words([w.replace("{}", g.DYN) for w in inner], [g.DYN] if a.endswith("dir") else cwds, depth + 1, text=text)
        elif name == "function":  # `function f { npm install x; }`
            return self.words(args[1:], cwds, depth + 1, text=text) if args[1:] else cwds
        elif name == "link-modules":
            self.filled.update({c: c for c in cwds})
        elif name == "mkdir":
            for folder in (f for a in args if not a.startswith("-") for b in _braces(a) for f in self.folders(b, cwds)):
                if self.guard.DYN not in folder and (not os.path.exists(folder) or self.within(folder, self.gone)) and not self.changed(folder, "tree"):
                    self.fresh.setdefault(folder, True)
        elif name == "git":
            if "foreach" in args or "bisect" in args:
                _behind(name, self.plain(args, cwds), cwds[0])
            self.git(args, cwds)
        elif name == "gh" and args[:2] == ["pr", "checkout"]:
            self.changes += [(self.top(c), "gh pr checkout", "tree") for c in cwds]
        elif name == "gh" and args[:2] == ["repo", "clone"] and len(args) > 2:
            self.fill("gh repo clone", args[3] if len(args) > 3 and not args[3].startswith("-") else args[2].rsplit("/", 1)[-1], cwds)
        else:
            self.install(words, name, args, cwds, subshell, depth)
            module, given = _python(args) if re.fullmatch(r"python[\d.]*", name) else (None, args)
            if name not in _TAKES_WORDS | _TOOLS and not re.fullmatch(r"pip[\d.]*", name) and (module or "").partition(".")[0] not in _MODULES:
                _behind(name, self.plain(given, cwds), cwds[0])
        self.note_writes(words, name, args, text, cwds)
        return cwds

    def unread(self, word: str, args: list[str], cwds: list[str], text: str) -> None:
        """The program comes from `$(which npm)` or `${NPM:-npm}`: refuses these words when the one it was looked up as would install."""
        variable = re.match(r"\$(\w+)$", word)
        for tool in sorted(set(re.findall(_FOUND_IN.replace("NAME", variable[1], 1), text) if variable else _FOUND_TOOL.findall(text))):
            if any(r["kind"] not in ("changes", "settings", "here") for r in self.asked(tool, args, cwds)):
                raise Refuse(UNREAD.format(what="the program it runs"))

    def plain(self, args: list[str], cwds: list[str]) -> list[str]:
        """These words with each variable that has one value written out."""
        known = [self.known(a, cwds) for a in args]
        return [v[0] if len(v) == 1 and self.guard.DYN not in v[0] else a for a, v in zip(args, known)]

    def asked(self, name: str, args: list[str], cwds: list[str]) -> list[dict]:
        """What these words ask for as this program. A refusal counts as a request."""
        try:
            return _simple(name, args, cwds[0])
        except Unknown:
            return []
        except Refuse:
            return [{"kind": "pip"}]

    @staticmethod
    def xargs(args: list[str]) -> list[str]:
        i = 0
        while i < len(args) and args[i].startswith("-"):
            i += 2 if args[i] in _XARGS_VALUES else 1
        return args[i:]

    def listed(self, word: str, cwds: list[str]) -> list[str]:
        """The values a word gives a loop, with `packages/*` read from the disk."""
        out = []
        for value in (b for v in self.known(word, cwds) for b in _braces(v)):
            if "*" not in value:
                out.append(value)
            elif len(cwds) == 1 and self.guard.DYN not in cwds[0]:
                out += [os.path.relpath(p, cwds[0]) if not os.path.isabs(value) else p for p in sorted(glob.glob(os.path.join(cwds[0], value)))]
            else:
                out.append(self.guard.DYN)
        return out

    def fill(self, what: str, dest: str, cwds: list[str]) -> None:
        """A command puts files this hook can't list in a folder."""
        for folder in self.folders(dest, cwds):
            self.changes.append((None if self.guard.DYN in folder else folder, what, "tree"))
            self.gone -= {folder, os.path.join(folder, "node_modules")}  # it may be in there

    def spelled(self, word: str, cwds: list[str]) -> list[str]:
        """Every value a word can have, with DYN only for the part the shell alone knows: `n/$f.md` keeps its folder and its ending."""
        values = self.known(word, cwds)
        if values == [self.guard.DYN]:
            values = [re.sub(r"\$\w+", self.guard.DYN, word)]
        return [b for v in values for b in _braces(v)]

    def wrote(self, what: str, files: list[str], cwds: list[str], removes: bool = False) -> None:
        """A command writes, moves or removes these files: does one decide what an install brings?"""
        DYN = self.guard.DYN
        for f in (v for f in files for v in self.spelled(f, cwds)):
            name = os.path.basename(f)
            self.written.setdefault(name, what)
            if not _may_be_manifest(f) or DYN in name and removes:
                continue
            if DYN in name and (DYN in os.path.dirname(f) or f == DYN):  # it could be any file anywhere: only a new folder is in doubt
                self.doubt()
                continue
            for folder in self.folders(os.path.dirname(f) or ".", cwds):
                if name in _DECIDES or DYN in name or self.holds(folder, name, not removes):
                    self.changes.append((None if DYN in folder else folder, what, "manifest"))

    def holds(self, folder: str, pattern: str, unknown: bool = True) -> bool:
        """Does `dist/*` take in a package.json? `unknown`: the answer for a folder that can't be read yet."""
        if self.guard.DYN in folder or not os.path.isdir(folder) or self.within(folder, self.fresh) or self.changed(folder, "tree"):
            return unknown
        return any(os.path.exists(os.path.join(folder, m)) and _matches(m, pattern) for m in _DECIDES)

    def doubt(self) -> None:
        """Something with an effect that isn't known: a new folder may not be empty any more."""
        self.busy = True
        self.fresh = dict.fromkeys(self.fresh, False)
        self.gone = {f for f in self.gone if os.path.basename(f) != "node_modules"}  # a script may have put it back

    def copied(self, name: str, args: list[str], sources: list[str], dest: str, cwds: list[str]) -> None:
        """cp, mv, rsync, ditto, scp and ln: what lands in `dest`."""
        into = len(sources) > 1 or dest.endswith("/") or os.path.basename(dest) in (".", "..") or any(os.path.isdir(f) or f in self.fresh for f in self.folders(dest, cwds))
        whole = name in ("mv", "rsync", "ditto") or any(re.match(r"-\w*[Rra]|--(recursive|archive)$", a) for a in args)
        for source in sources:
            last = os.path.basename(source.rpartition(":")[2] if name == "scp" else source)
            if not into and self.guard.DYN not in os.path.basename(dest):
                self.wrote(name, [dest], cwds)
            elif last in _DECIDES or self.guard.DYN in last or name == "scp":
                self.wrote(name, [os.path.join(dest, last)], cwds)
            elif _is_manifest(last) and any(self.holds(f, last) for f in self.folders(os.path.dirname(source) or ".", cwds)):
                self.fill(name, dest, cwds)
            if whole:
                contents = name == "ditto" or last in ("", ".") or self.guard.DYN in last
                self.fill(name, dest if contents or not into else os.path.join(dest, last), cwds)
        if name == "mv":
            self.wrote(name, sources, cwds, removes=True)
            self.take(sources, cwds)
        for folder in self.folders(dest, cwds):  # a link or a copy puts it back
            self.gone -= {folder, *(os.path.join(folder, os.path.basename(s)) for s in sources)}

    def note_writes(self, words: list[str], name: str, args: list[str], text: str, cwds: list[str]) -> None:
        """Remembers what an install later on this line would find changed."""
        self.wrote(name or "a redirect", list(getattr(words, "writes", ())), cwds)
        files = [a.partition("=")[2] if re.match(r"--[\w-]+=", a) else a for a in args if not a.startswith("-") or re.match(r"--[\w-]+=", a)]
        if name == "ln" and len(files) == 1:
            files.append(".")
        if name in ("cp", "mv", "rsync", "ditto", "scp", "ln") and len(files) > 1:
            if not (name in ("rsync", "scp") and re.match(r"[^/]+:", files[-1])):  # to another host
                for dest in self.spelled(files[-1], cwds):
                    self.copied(name, args, [v for f in files[:-1] for v in self.spelled(f, cwds)], dest, cwds)
        elif name == "tee":
            self.wrote(name, files, cwds)
        elif name in ("sed", "perl"):
            if any(re.match(r"-\w*i", a) for a in args):
                self.wrote(name, _edited(name, args), cwds, removes=True)
        elif name == "rm":
            self.wrote(name, files, cwds, removes=True)
            self.take(files, cwds)
        elif name in ("curl", "wget"):
            save, remote = (r"-\w*o$|--output$", r"-\w*O|--remote-name") if name == "curl" else (r"-\w*O$|--output-document$", r"")
            named = [args[i + 1] for i, a in enumerate(args[:-1]) if re.match(save, a)]
            named += [a.partition("=")[2] for a in args if re.match(r"--output(-document)?=", a)]
            if not named and any(re.match(remote, a) for a in args):
                named = [os.path.basename(re.sub(r"[?#].*", "", f)) for f in files if "/" in f]
            self.wrote(name, named, cwds)
        elif name == "patch" and "--dry-run" not in args:
            self.fill(name, _value(args, "-d", "--directory") or ".", cwds)
        elif name in ("tar", "bsdtar") and any(re.match(r"-[A-Za-z]*x|--(extract|get)$", a) for a in args) or name in ("tar", "bsdtar") and re.match(r"[A-Za-z]*x", args[0] if args else ""):
            self.fill(name, _value(args, "-C", "--directory") or ".", cwds)
        elif name == "unzip" and not any(re.match(r"-\w*[lptvzZ]", a) for a in args):
            self.fill(name, _value(args, "-d") or ".", cwds)
        elif name == "gh" and args[1:2] == ["download"]:
            self.fill(f"gh {args[0]} download", _value(args, "-D", "--dir") or ".", cwds)
        elif name == "degit" and files:
            self.fill(name, files[1] if len(files) > 1 else ".", cwds)
        elif name in ("ncu", "npm-check-updates") and any(re.match(r"-\w*u|--upgrade$", a) for a in args):
            self.changes.append((None, name, "manifest"))
        elif name not in _READERS and name not in ("tar", "bsdtar", "zip"):
            self.wrote(name, [v for f in files for v in self.spelled(f, cwds) if _is_manifest(v) and os.path.basename(v).startswith(("package", "npm-", ".npmrc"))], cwds)
        if _RUNTIME.fullmatch(name) and _writes_manifest(text):
            self.changes.append((None, name, "manifest"))
        if not self.calm(name, args):
            self.doubt()

    def calm(self, name: str, args: list[str]) -> bool:
        """Is what this does to a new folder known? An install of a name is: that name is checked."""
        verb = next((a for a in args if not a.startswith("-")), "")
        if name == "git":
            return verb in _CALM_GIT
        if name == "npx":
            _, words = _npm_options(args, first=True, more=frozenset({"-p"}))
            return bool(words) and re.sub(r"(?<=.)@.*$", "", words[0]) in _CHECKERS
        if name in ("source", "."):
            return bool(args) and args[0].endswith("/bin/activate")
        if name == "npm":
            options, words = _npm_options(args)
            verb = _npm_verb(words[0]) if words else ""
            return verb in _CALM_NPM | _NPM_INSTALL | _NPM_CI | _NPM_REMOVE or verb in _NPM_INIT and len(words) == 1
        if re.fullmatch(r"python[\d.]*", name):
            return _python(args)[0] in ("venv", "pip")
        return not name or name in _CALM or name in _SHELLS and bool(self.guard._shell_script(args)) or bool(re.fullmatch(r"pip[\d.]*", name)) or args in (["--version"], ["-v"])

    def git(self, args: list[str], cwds: list[str]) -> None:
        """What git puts in a folder: `worktree add`, or a branch, merge or reset that names its commit, can be read before it runs."""
        home, i = cwds, 0
        while i < len(args) and args[i].startswith("-"):  # `-C` is a folder before the verb and a branch after `switch`
            if args[i] == "-C" and i + 1 < len(args):
                home = self.folders(args[i + 1], home)
            i += 2 if args[i] in ("-C", "-c", "--git-dir", "--work-tree") else 1
        verb = args[i] if i < len(args) else ""
        options, rest = _options(args[i + 1 :], {"-b", "-B", "-c", "-C", "--reason", "--orphan", "-m", "-X", "-s", "--strategy"})
        if verb == "clone":
            _, rest = _options(args[i + 1 :], _CLONE_VALUES)
            if rest:
                self.fill("git clone", rest[1] if len(rest) > 1 else re.sub(r"(/?\.git)?/*$", "", rest[0]).rsplit("/", 1)[-1].rsplit(":", 1)[-1] or ".", home)
        elif verb == "worktree" and rest[:1] == ["add"] and len(rest) > 1:
            for repo in home:
                for folder in self.folders(rest[1], [repo]):
                    self.trees[folder] = (repo, rest[2] if len(rest) > 2 else "HEAD")
        elif verb in ("pull", "am", "apply", "stash", "submodule") and rest[:1] not in (["list"], ["show"], ["push"], ["save"]):
            self.changes += [(self.top(r), f"git {verb}", "tree") for r in home]
        elif verb in ("checkout", "switch", "merge", "rebase", "reset", "restore", "cherry-pick", "revert"):
            moves = verb in ("merge", "rebase", "cherry-pick", "revert")  # these take commits and never a file
            if "--" in args or {"--abort", "--continue", "--skip", "--quit"} & set(options) or verb == "restore" or moves and not rest:
                for repo in home:
                    self.restored(verb, rest, repo)
                return
            for repo in home:
                refs = ["@{-1}" if r == "-" else r for r in rest if moves or verb == "switch" or self.guard.DYN not in repo and not os.path.exists(os.path.join(repo, r))]
                if len(refs) < len(rest):
                    self.restored(verb, rest, repo)
                if refs and (self.guard.DYN in repo or not _top(repo) or self.within(repo, self.fresh)):  # `git init` on this line: nothing here can be read yet
                    self.changes.append((None if self.guard.DYN in repo else repo, f"git {verb}", "tree"))
                elif refs:
                    self.trees[_top(repo)] = (repo, refs[0])

    def restored(self, verb: str, paths: list[str], repo: str) -> None:
        """Files git puts back from another commit, by name; with no name, all of them."""
        if not paths or any(p in (".", ":/") for p in paths):
            self.changes.append((self.top(repo), f"git {verb}", "tree"))
        self.wrote(f"git {verb}", [p for p in paths if self.guard.DYN not in p], [repo])
        for p in paths:
            if self.guard.DYN not in repo + p and os.path.isdir(os.path.join(repo, p)):
                self.changes.append((os.path.normpath(os.path.join(repo, p)), f"git {verb}", "tree"))

    def install(self, words: list[str], name: str, args: list[str], cwds: list[str], subshell: bool, depth: int) -> None:
        g = self.guard
        if re.fullmatch(r"python[\d.]*", name) and _python(args)[0] == "venv":
            _simple(name, args, cwds[0])
            made = [a for a in _python(args)[1] if not a.startswith("-")]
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
                        self.changes.append((None, request["what"], "manifest"))
                        continue
                    if request["kind"] == "settings":
                        self.elsewhere = f"`{request['what']}` is before it on this line"
                        continue
                    if request["kind"] == "script":
                        self.nested(request["text"], [cwd], depth)
                        continue
                    if request["kind"] == "here":  # unless this line takes it away first
                        names = [s for s in request["specs"] if s in self.removed or self.emptied(request["root"], s)]
                        if not names:
                            continue
                        request = _npm_request(names, request["options"], request["root"])
                    if self.elsewhere:
                        raise Refuse(ELSEWHERE.format(where=f"the public registry, or by other settings ({self.elsewhere})"))
                    if request["kind"] == "lockfile":
                        self.lockfile(request, subshell)
                        continue
                    self.bare |= request.pop("bare", False)
                    if any(g.DYN in w or "$" in w for w in request.get("specs", request.get("args", []))):
                        raise Refuse(UNREAD.format(what="a name, version or file"))
                    settings = self.written.get(".npmrc" if request["kind"] == "npm" else "pip.conf")
                    if settings:
                        raise Refuse(AFTER.format(what=settings))
                    if request["kind"] == "pip":
                        files = [os.path.join(cwd, f) for f in request.pop("files")]
                        moved = next((what for f in files for what in [self.changed(f, "tree")] if what), None)
                        if moved or any(os.path.basename(f) in self.written for f in files):
                            raise Refuse(AFTER.format(what=moved or "what writes its requirements file"))
                        request["python"] = self.python([request["python"]] if request["python"] else words, name, cwd)
                    elif name == "npx" and any(set(request["specs"]) <= _locked(at) for d, at in self.filled.items() if self.within(cwd, [d])):
                        continue  # an `npm ci` before it on this line puts it there
                    self.add(request)
                self.ran(name, line, cwd)

    def emptied(self, root: str, name: str) -> bool:
        """Has this line removed the project's node_modules, with nothing since to fill it and this program in no folder above?"""
        if os.path.join(root, "node_modules") not in self.gone or self.within(root, self.filled):
            return False
        return "/" in name or not any(os.path.lexists(os.path.join(d, "node_modules", ".bin", name)) for d in _above(os.path.dirname(root)))

    def take(self, files: list[str], cwds: list[str]) -> None:
        """What `rm` and `mv` take away. `node_modules/*` is all of it."""
        for folder in (f for a in files for f in self.folders(a.removesuffix("/*"), cwds)):
            if self.guard.DYN not in folder:
                self.gone.add(folder)
                if os.path.basename(folder) == "node_modules":
                    self.filled.pop(os.path.dirname(folder), None)

    def ran(self, name: str, args: list[str], cwd: str) -> None:
        """A program npx or `npm create` runs may write a package.json. Linters and test runners don't."""
        what = "npx"
        if name == "npm":
            options, words = _npm_options(args)
            verb, args = (_npm_verb(words[0]), words[1:]) if words else ("", [])
            if not _on(options, "-g", "--global", "--dry-run"):
                names = {re.sub(r"(?<=.)@.*$", "", a) for a in args}
                self.removed = self.removed | names if verb in _NPM_REMOVE else self.removed - names if verb in _NPM_INSTALL else self.removed
            if verb in _NPM_INIT and not args:
                self.inited.add(cwd)
            if verb not in _NPM_EXEC and not (verb in _NPM_INIT and args):
                return
            what = "npm exec" if verb in _NPM_EXEC else "npm create"
        elif name != "npx":
            return
        _, words = _npm_options(args, first=True, more=frozenset({"-p"}))
        tool = re.sub(r"(?<=.)@.*$", "", words[0]) if words else ""
        if tool and tool not in _CHECKERS | {"npm", "npx"}:
            where = None if self.guard.DYN in cwd else _top(cwd) or cwd
            makes = what == "npm create" or re.search(r"(^|/)create(-|$)|^(degit|giget|tiged)$", tool)
            self.changes.append((where, f"{what} {tool}", "manifest" if makes else "tool"))

    def top(self, folder: str) -> str | None:
        return None if self.guard.DYN in folder else _top(folder)

    def changed(self, path: str, *kinds: str) -> str | None:
        """The command on this line that may have changed what is installed at this path."""
        # A manifest counts anywhere in the project, whose workspaces have their own. One above it is another project's.
        root = path if self.within(path, self.fresh) else _project(path)
        alone = not os.path.exists(os.path.join(root, "package.json"))

        def reaches(where: str, kind: str) -> bool:
            if kind == "manifest" and (self.within(where, [root]) or not alone):
                return self.within(where, [root]) is not None
            return self.within(path, [where]) is not None

        return next((what for where, what, kind in self.changes if kind in kinds and (where is None or reaches(where, kind))), None)

    def python(self, words: list[str], name: str, cwd: str) -> str:
        """The interpreter a pip command installs into, since each Python gets its own versions."""
        typed = next((w for w in words if w.rsplit("/", 1)[-1] == name), words[0])
        path = self.known(typed, [cwd])[0]
        if self.guard.DYN in path or ("/" in path and self.guard.DYN in cwd and not os.path.isabs(os.path.expanduser(path))):
            raise Refuse(UNREAD.format(what="the Python it installs into"))
        if "/" in path:
            path = os.path.normpath(os.path.join(cwd, os.path.expanduser(path)))
        elif self.active and self.guard.DYN in self.active:
            raise Refuse(UNREAD.format(what="the venv it activates"))
        elif self.active:
            path = os.path.join(self.active, "bin", path)
        else:
            first = next((d for d in self.path if self.guard.DYN in d or d in {os.path.join(v, "bin") for v in self.venvs} or os.path.exists(os.path.join(d, path))), None)
            if first and self.guard.DYN in first:
                raise Refuse(UNREAD.format(what="a folder it puts on PATH"))
            path = os.path.join(first, path) if first else shutil.which(path) or path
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
        made, new = self.within(folder, self.trees), self.within(folder, self.fresh)
        still = self.fresh[new] if new else named and request["exact"] and not os.path.exists(folder) and not self.busy  # npm makes the folder --prefix names
        if not made and still and not self.changed(folder, "tree", "manifest"):
            root = folder if request["exact"] or any(self.within(folder, [d]) for d in self.inited) else _project(folder)
            if root == folder:
                return  # an empty folder: a name to install is checked by itself, and `npm ci` finds nothing to do
            folder, new = root, None  # npm walks up from an empty folder to the project it is in
            made = self.within(folder, self.trees)
        if not made and (new or not os.path.isdir(folder)):
            raise Refuse(NOT_THERE.format(folder=re.sub(rf"^{re.escape(FRESH)}-\d+", "the new temporary folder", folder)))
        what = self.changed(folder, "tree", "manifest", *(["tool"] if how != "ci" else []))
        if what:
            raise Refuse(AFTER.format(what=what))
        if made:
            repo, ref = self.trees[made]
            base = _top(repo) or repo
            on_disk = os.path.normpath(os.path.join(base, os.path.relpath(folder, made)))
            root = on_disk if request["exact"] or not os.path.isdir(on_disk) else _project(on_disk)  # a folder only that commit has
            if how != "ci":
                raise Refuse(AFTER.format(what="the git command"))
            self.add({"kind": "lockfile", "dir": repo, "ref": ref, "path": os.path.relpath(root, base)})
            self.filled[os.path.normpath(os.path.join(made, os.path.relpath(root, base)))] = root
            if not os.path.isdir(folder):
                return
        root = folder if request["exact"] else _project(folder)
        self.filled[root] = root
        if how != "ci":  # an uninstall too brings what package.json asks for and the lockfile doesn't hold
            off = "--no-package-lock" if request.get("unlocked") else "its .npmrc" if _lock_off(root) else None
            why = f"{off} sets the lockfile aside" if off and _lock_name(root) else _out_of_step(root)
            if why:
                raise Refuse(_lock_first("npm install" if how == "install" else "npm uninstall", why, " <names>" if named else ""))
        if subshell and root != self.start and _lock_name(self.start):
            self.add({"kind": "lockfile", "dir": self.start})  # a closed subshell may have put us back there
        if _lock_name(root):  # without one `npm ci` stops, and there is nothing to install
            self.add({"kind": "lockfile", "dir": root})

    def add(self, request: dict) -> None:
        if request not in self.requests:
            self.requests.append(request)


def _matches(name: str, pattern: str) -> bool:
    try:
        return fnmatch.fnmatchcase(name, pattern)
    except re.error:
        return False


def _is_manifest(path: str) -> bool:
    """Is this a package.json, a lockfile or an .npmrc, or a pattern that takes one in?"""
    name = os.path.basename(path)
    return name in _DECIDES or not re.search(r"[\s()|;]", name) and any(_matches(m, name) for m in _DECIDES)


def _may_be_manifest(path: str) -> bool:
    """The same for a name with a part only the shell knows: `$f` may be, `$f.md` can't."""
    return _is_manifest(re.sub(r"\x00\x01?|\$\w+", "*", path))


@functools.lru_cache(maxsize=8)
def _writes_manifest(text: str) -> bool:
    """Does a script on this line write a package.json or its lockfile? Each search is bounded, for a long one."""
    named = _MANIFEST_NAME.search(text)
    return bool(named and (_WRITES.search(text, named.end()) or _WRITES_MANIFEST.search(text)))


def _edited(name: str, args: list[str]) -> list[str]:
    """The files `sed -i` and `perl -i` change, without the script."""
    files, script, skip = [], name == "perl", False
    for a in args:
        if skip or a.startswith("-") or not a:
            script = script or skip
            skip = not skip and bool(re.match(r"-\w*[ef]$|--(expression|file)$", a))
        elif not script:
            script = True
        else:
            files.append(a)
    return files


def _braces(word: str) -> list[str]:
    """`packages/{a,b}` as the shell writes it out, or the word itself when that is more than MAX_CHOICES."""
    if re.search(r"[\s\"':]", word):  # it was quoted: JSON, a script
        return [word]
    out, group = [word], re.compile(r"(?<!\$)\{([^{}]*,[^{}]*)\}")
    while len(out) <= MAX_CHOICES:
        found = [(w, group.search(w)) for w in out]
        if not any(m for _, m in found):
            return out
        out = [w[: m.start()] + part + w[m.end() :] if m else w for w, m in found for part in (m[1].split(",") if m else [""])]
    return [word]


def _value(args: list[str], *names: str) -> str | None:
    """What an option is given, as `-C dir` or `--directory=dir`."""
    for i, a in enumerate(args):
        if a in names:
            return args[i + 1] if i + 1 < len(args) else None
        if a.partition("=")[0] in names:
            return a.partition("=")[2]
    return None


_CLONE_VALUES = {"-b", "--branch", "--depth", "-o", "--origin", "-c", "--config", "--reference", "--filter", "-j", "--jobs", "-u", "--upload-pack", "--template", "--separate-git-dir", "--shallow-since", "--shallow-exclude"}
_XARGS_VALUES = {"-n", "-P", "-I", "-L", "-s", "-E", "-d", "-a", "-J", "-R", "-S"}
FRESH = "/.new-temporary-folder"  # with a number, stands for one `$(mktemp -d)`


def _plain(text: str, start: str) -> str:
    """The line with what can be read ahead written out: `${X}`, `$(pwd)`, `$(mktemp -d)`, the repository's top."""
    text = re.sub(r"\$\{([A-Za-z_]\w*)\}(?!\w)", r"$\1", text)
    text = text.replace("$(pwd)", "$PWD")
    count = itertools.count(1)
    text = re.sub(r"\$\(mktemp -d[^()$`]*\)", lambda _: f"{FRESH}-{next(count)}", text)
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
    space = tempfile.mkdtemp(prefix="check-install-")  # everything the checker writes: gone with it, killed or not
    p = subprocess.Popen([node, script], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, start_new_session=True,
                         env={**os.environ, "TMPDIR": space})
    try:
        # The checker gives up first, and ends npm and pip with it. The kill is for a checker that hangs; what it had started ends by itself.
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
    finally:
        shutil.rmtree(space, ignore_errors=True)


def _log(fix: str, waived: list[str], command: str, cwd: str) -> None:
    at = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    with open(os.path.expanduser(LOG), "a", encoding="utf-8") as f:
        f.write(json.dumps({"at": at, "advisory": fix, "packages": waived, "cwd": cwd, "command": command[:300]}) + "\n")


def verdict(command: str, cwd: str) -> str | None:
    """Why the command is refused, or None."""
    if not _MENTIONS.search(command):
        return None
    try:
        guard = _argv_guard()
    except Refuse as why:
        return str(why)
    reader = Reader(guard, cwd)
    try:
        reader.text(_plain(command, cwd), [cwd])
    except Refuse as why:
        return str(why)
    except guard.Unparsed:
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
    if reader.bare and result["code"] == 3:
        advice = "Run `npm ci` first: this project has no node_modules, so npx fetches a new release and not the one its lockfile names. " + advice
    return "; ".join(lines) + ". " + advice


def _too_slow(*_):
    raise Refuse("reading the line took too long, so nothing was checked. Install one thing at a time")


def main() -> int:
    signal.signal(signal.SIGALRM, _too_slow)  # whatever is slow, an answer comes before the settings entry's own limit, which lets the command run
    signal.alarm(CHECK_SECONDS + 3)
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
