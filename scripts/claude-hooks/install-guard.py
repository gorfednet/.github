#!/usr/bin/env python3
"""Nothing new is installed on this Mac before it is checked (plan row 1.790).

Claude Code user-level PreToolUse hook on Bash and Monitor. Live copy: ~/.claude/hooks/install-guard.py, with new-packages/ beside it: a copy of argv-guard.py, whose
shell parser it uses, 4 files from scripts/gates/, and passed.jsonl, the checker's record of what passed. It finds the commands that bring in a package or a file and hands them to check-session-install.mjs, which lists every
version they would install, dependencies included, and passes when none is known malware and all are at least 7 days old.

  npm install <name>, npx <name>, npm exec, init, pack <name>  resolved and checked, then allowed as typed
  npm ci, npm install, npm uninstall                           what the lockfile adds to origin's default branch, in our own repositories; in any other, everything it holds
  pip install --only-binary=:all: <name>                       resolved from wheels, for the Python it installs into
  curl ... | sh, sh -c "$(curl ...)", sh <(curl ...)           refused
  git clone, gh release download, curl -o app.zip              GitHub or the publisher is asked first; from elsewhere, refused (plan row 1.795)
  npm update, npm audit fix, npm dedupe                        refused: write the lockfile first, then npm ci
  brew, pnpm, yarn, bun, uv, pipx, poetry, conda               installs refused: nothing here can check them

Not an install: a program already in node_modules/.bin, `--package-lock-only`, `--dry-run`, and `npm install` inside a commit message, a PR body, a heredoc or a search.
Every word of an install, and every option of a download, has to be on a list. Any other is refused, and so is an install behind a command it doesn't know.
The check reads the disk before the line runs, so an install after something that may change what it installs (`git pull && npm ci`) is refused.
`SECURITY_FIX=GHSA-xxxx-xxxx-xxxx npm install ...` lets a fix younger than 7 days through when that advisory names it, malware never. Each use is a line in LOG.
A line it can't parse passes, as in argv-guard: a false refusal blocks every session. Once a line is known to install something, "could not check" is never a pass. README: what isn't covered.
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
WEEK_AGO = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=7)).strftime("%Y-%m-%d")
TOMORROW = (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(days=1)).strftime("%Y-%m-%d")  # npm reads a date as its first minute in UTC, so today's leaves today out
CHECK_SECONDS = 50  # for the whole hook, under the 60 in install-guard.settings.json: a hook that runs out of time there lets the command run

# Most commands name none of these, so they cost one search and no parser.
_MENTIONS = re.compile(r"\b(npm|npx|pnpm|pnpx|corepack|yarn|bun|bunx|pip[\d.]*|pipx|uv|uvx|poetry|pipenv|conda|mamba|micromamba|pdm|easy_install|brew|curl|wget|setup\.py)\b"
                       r"|\s-\w*m\s*[\"']?(pip|pipx|pipenv|build|uv|poetry|conda|pdm|easy_install)\b|--upgrade-deps\b"
                       r"|\bclone\b|\bgh\s+-|\bgh\W+(release|run|repo|api|gist|ext\w*|skill)\b|\bgem\s+(install|i|update|fetch)\b|\bclaude\W+plugins?\b|checked-download|(?i:\bpassed\.jsonl)")

# npm's commands that install, each with the other names npm's own table gives it. Cut short (`upd`) npm takes them too; the hook refuses those.
_NPM_COMMANDS = {alias: line.split()[0] for line in """install i in ins inst insta instal isnt isnta isntal isntall add install-test it; ci clean-install ic install-clean isntall-clean install-ci-test cit clean-install-test sit;
    uninstall unlink remove rm r un; prune; update up upgrade udpate; dedupe ddp; link ln; exec x; init create innit; version verison; pack""".split(";") for alias in line.split()}
# npm's other commands: these install nothing. _npm reads what `explore`, `config`, `pkg` and `cache` are told to do.
_NPM_QUIET = set("""access adduser add-user audit bugs issues cache completion config c deprecate undeprecate diff dist-tag dist-tags docs home doctor edit explain why explore find-dupes fund get help hlep help-search hook ll la login logout ls list org ogr outdated
    owner author ping pkg prefix profile publish query rebuild rb repo restart root run-script run rum urn sbom search find s se set shrinkwrap star stars start stop team test tst t token trust unpublish unstar view info show v whoami""".split())


def _spellings(text: str) -> dict[str, str]:
    """`-D:--save-dev` is another spelling of --save-dev, and `-s:--loglevel=silent` of that value. A word without `:` stands for itself."""
    return {word: name or word for word, _, name in (w.partition(":") for w in text.split())}


# The options an install may have, spelled as here: those our own 61,622 saved commands use, with `--before` and `--help`. Any other is refused.
_NPM_FLAGS = _spellings("""--no-audit --no-fund --silent:--loglevel=silent -s:--loglevel=silent -q:--loglevel=warn --ignore-scripts --ignore-scripts=false --prefer-offline --package-lock-only --package-lock-only=false --no-package-lock:--package-lock=false --dry-run
    --help -h:--help --save --no-save:--save=false --save-exact --save-exact=false --save-dev -D:--save-dev --legacy-peer-deps --workspaces=false""")
_NPM_VALUES = _spellings("--prefix --loglevel --include --omit --os --cpu --libc --before --save-prefix")
_LOCK_REMOTE = _spellings("--allow-remote=all")  # only with --package-lock-only, where npm 12.2.3 needs it for a package with bundled parts (npm/cli 9800)
_NPM_MORE = {  # for one command only
    **dict.fromkeys(("install", "uninstall", "update", "dedupe", "audit fix"), _LOCK_REMOTE),
    "ci": _spellings("--workspaces --include-workspace-root"), "version": _spellings("--no-git-tag-version"), "pack": _spellings("--json"),
    "init": _spellings("--yes -y:--yes"), "exec": _spellings("--yes -y:--yes --no-install")}  # only npx knows --no-install: `npm exec` installs all the same
# Read only to find the command behind them (`npm -w web run build`). On an install they are refused, like any option that isn't above.
_BEFORE_FLAGS, _BEFORE_VALUES = _spellings("--workspaces -ws --if-present --json --no-color --force -g --global --yes -y --no-install --no-git-tag-version"), _spellings("-w --workspace")
# npx skips the word after an option it doesn't know, `--no-audit` among them, so its list is its own.
_NPX_FLAGS, _NPX_VALUES = _spellings("--yes -y:--yes --no-install:--yes=false"), _spellings("--prefix --before")
_PIP_INSTALLS = {"install", "download", "wheel", "lock"}
_PIP_FLAGS = _spellings("""-q:--quiet --quiet --no-deps --dry-run --ignore-installed --disable-pip-version-check --no-cache-dir --upgrade --user --no-build-isolation --help -h:--help""")
_PIP_VALUES = _spellings("--only-binary --target -d --report --python -r -e")
_MAY_REPEAT = {"-r", "-c", "--omit", "--include", "--pattern", "--name"}  # these add up
_VERSION = r"[~^<>=v]*[\w*][\w.*+-]*"  # one version, range or tag
_NPM_NAME = re.compile(rf"(@[\w~-][\w.~-]*/)?[\w~][\w.~-]*(@{_VERSION}|@npm:(@[\w~-][\w.~-]*/)?[\w~][\w.~-]*(@{_VERSION})?)?")
_BOUND = r"(===?|~=|!=|[<>]=?)[\w.*+!-]+"
_PIP_NAME = re.compile(rf"[A-Za-z0-9][\w.-]*(\[[\w.,-]+\])?({_BOUND}(,{_BOUND})*)?")
_ARCHIVE = re.compile(r"\.(tgz|tar|tar\.\w+|whl|zip|tbz2?|txz|tlz)$", re.I)
_INSTEAD = {tool: {word: text for words, text in hints for word in words.split()} for tool, hints in {  # what to write for the ones a session is likeliest to try
    "npm": [("-g --global", "Run it with `npx <name>@<version>`, or install it in a folder with `--prefix <folder>`"), ("-w --workspace --workspaces -ws", "`cd` into the workspace's folder and run it there"),
            ("-p --package -c --call", "Write `npx <name>@<version> <arguments>`"), ("--tag", "Write `<name>@<tag>`"), ("--min-release-age", "Write `--before=<date>`"), ("-E", "Write `--save-exact`"), ("--registry", "This hook can check the npm registry only"), ("--no", "Write `npx --no-install <tool>`"),
            ("--allow-remote", "Write it as `--allow-remote=all`, after `npm install`, `uninstall`, `update`, `dedupe` or `audit fix`, and only with `--package-lock-only`, which installs nothing")],
    "npx": [("-p --package -c --call", "Write `npx <name>@<version> <arguments>`"), ("--no", "Write `--no-install`"), ("--registry", "This hook can check the npm registry only"), ("--min-release-age", "Write `--before=<date>`, before the tool's name")],
    "pip": [("-i --index-url --extra-index-url -f --find-links", "This hook can check PyPI only"), ("-U", "Write `--upgrade`"), ("-t", "Write `--target <folder>`"), ("--requirement", "Write `-r <file>`"), ("--pre", "Name the version: `<name>==<version>`"), ("-c --constraint", "Write the bounds on the names: `'<name>==<version>'`")],
    "curl": [("--output-dir", "Write the folder in `-o <folder>/<file>`"), ("-J --remote-header-name --remote-name-all -Z --parallel", "Name each file with `-o <file>`"),
             ("-K --config", "Write the options on the line"), ("--next -:", "Write 2 commands"), ("--oauth2-bearer", "Write `-H \"Authorization: Bearer $TOKEN\"`")],
    "gh": [("-A --archive", "Write `gh api repos/<owner>/<name>/tarball/<tag> > <file>.tgz`")], "claude plugin": [],
    "git clone": [("--recurse-submodules --recursive", "Clone it, then clone each submodule you need by its own address"), ("-c --config", "Set it in the clone afterwards")],
}.items()}
# Settings that don't change which release npm or pip picks, or where from. Any other one set on the line refuses an install after it.
_NPM_HARMLESS = set("""loglevel fund audit audit-level progress update-notifier cache color yes prefer-offline prefer-online offline fetch-retries fetch-timeout fetch-retry-factor fetch-retry-mintimeout fetch-retry-maxtimeout maxsockets ignore-scripts foreground-scripts
    unicode logs-dir logs-max timing save save-exact save-prefix json prefix omit include production engine-strict user-agent script-shell node-options init-author-name init-author-email init-license""".split())
_PIP_HARMLESS = {"REQUIRE_VIRTUALENV", "NO_INPUT", "DISABLE_PIP_VERSION_CHECK", "CACHE_DIR", "NO_CACHE_DIR", "ONLY_BINARY", "ROOT_USER_ACTION", "BREAK_SYSTEM_PACKAGES", "PROGRESS_BAR", "QUIET", "VERBOSE", "NO_COLOR", "TIMEOUT", "DEFAULT_TIMEOUT", "RETRIES", "NO_WARN_SCRIPT_LOCATION"}
_NPM_REGISTRY = "https://registry.npmjs.org"

# Package managers nothing here can check, and the words that make each install something.
_ANY = {"add", "install", "i", "ci", "dlx", "x", "create", "update", "up", "upgrade", "a", "dedupe", "import"}
_RUNS = {"dlx", "x", "create", "run"}  # what follows the package's name is for the program it brings
_UNCHECKED = {
    "pnpm": _ANY | {"fetch", "install-test", "it"}, "yarn": _ANY | {"focus"}, "bun": _ANY, "poetry": _ANY | {"sync", "lock"}, "pipenv": _ANY | {"sync", "lock"}, "conda": _ANY, "mamba": _ANY, "micromamba": _ANY, "pdm": _ANY | {"sync", "lock"},
    "uv": {"add", "install", "sync", "lock", "run", "upgrade", "build"}, "pipx": {"install", "inject", "run", "upgrade", "upgrade-all", "reinstall", "reinstall-all", "install-all"}, "brew": {"install", "reinstall", "upgrade", "bundle"},
    "gem": {"install", "i", "update", "fetch"}}
_YARN_VALUES = {"--cwd", "--cache-folder", "--modules-folder", "--registry", "--mode", "--network-timeout", "--network-concurrency", "--mutex"}
_RUNS_AT_ONCE = {"bunx", "pnpx", "uvx", "easy_install"}  # these take a package's name as their first word
_PASS_THROUGH = {"workspace", "workspaces", "foreach", "global", "pip", "tool", "python", "self", "env"}  # the verb comes after these

# Wrappers argv-guard doesn't read: the options that take the next word, and how many plain words stand before the command.
_WRAPPERS = {
    "lockf": ({"-t"}, 1), "flock": ({"-w", "-E", "-c", "--timeout", "--wait", "--conflict-exit-code", "--command"}, 1), "script": ({"-t", "-T", "-c", "--command"}, 1), "taskpolicy": ({"-c", "-d", "-g", "-t", "-l", "-S", "-m", "-j", "-p"}, 0),
    "time": ({"-o", "-f"}, 0), "gtime": ({"-o", "-f"}, 0), "stdbuf": ({"-i", "-o", "-e"}, 0), "arch": ({"-arch", "-d", "-e"}, 0), "gtimeout": ({"-s", "-k", "--signal", "--kill-after"}, 1), "setsid": (set(), 0)}
_HC_VALUES = {"--name", "--cwd", "--on", "--label", "--parent", "--timeout"}
_BEHIND_DASHES = {"doppler": {"run"}, "mise": {"exec", "x"}, "op": {"run"}}  # `doppler run [options] -- command`
_ONE_WORD = {"doppler": ("--command",), "mise": ("--command", "-c"), "op": ()}  # the options that hold a script; doppler's -c is a config

_SHELLS = {"bash", "sh", "zsh", "dash", "ksh", "fish"}
_RUNTIME = re.compile(r"python[\d.]*|node|perl|ruby|php|osascript|deno")
_TAKES = {  # its options, by its manual: a file it runs as well, one that takes the next word, its program, nothing to run, and its input whatever else is there
    "sh": (r"--(rcfile|init-file)", r"[-+]\w*[oO]", r"-\w*c.*", r"-\w*n\w*", r"-\w*s.*"),
    "python": ("(?!)", r"-[bBdEIOPqRsSuvx]*[WX]|--check-hash-based-pycs", r"-[bBdEIOPqRsSuvx]*c.*", r"-[bBdEIOPqRsSuvx]*(m.*|[Vh])|--(version|help)", r"-[bBdEIOPqRsSuvx]*(i.*|m ?(code|pdb|asyncio))"),
    "node": (r"-r|--(require|import|(experimental-)?loader)", r"-C|--(conditions|env-file(-if-exists)?|input-type|title|(cpu|heap)-prof-\w+|test-[a-z-]+|watch-path|disable-warning|redirect-warnings|icu-data-dir|openssl-config|trace-event-\S+|stack-trace-limit)", r"-(e|pe?)|--(eval|print)(=.*)?", r"-[chv]|--(check|test|version|help|run=.*)", r"-i|--interactive|(-p|--print)(?= -|$)"),
    "perl": ("(?!)", r"-[acfglnpsStTuUwWX\d]*I", r"-[acfglnpsStTuUwWX\d]*[eE].*", r"-[vhV].*", "(?!)"),
    "ruby": ("(?!)", r"-[alnpsSvwd\d]*[rICEX]|--(\w+-)?encoding", r"-[alnpsSvwd\d]*e.*", r"-[alnpsSvwd\d]*c\w*|-h|--(version|help)", "(?!)"),
    "php": ("(?!)", r"-[neqCH]*[dcztS]|--(define|php-ini)", r"-[neqCH]*[rRBE].*|--(run|process-(begin|code|end))(=.*)?", r"-[livmh]|--(ini|version|help|info|modules|syntax-check)", r"-a|--interactive"),
    "osascript": ("(?!)", "-[ls]", "-e.*", "(?!)", "-i"), "deno": ("(?!)", r"-c|--(config|import-map|cert|lock|env-file)", "eval", "-V|--version|-h|--help", "repl")}
_LOOKED_UP = r"(?:(?:\$\(|`)\s*(?:which|command\s+-[vV]|type\s+-[pP]|whence(?:\s+-p)?)\s+(?:-a\s+)?[\"']?|\$\{\w+:?-)(?:[^\s\"'`)}]*/)?(npm|npx|pnpm|yarn|bun|uv|brew|pip[\d.]*)\b"
_FOUND_TOOL, _FOUND_IN = re.compile(r"(?<!=)(?<!=[\"'])" + _LOOKED_UP), r"\bNAME=[\"']?" + _LOOKED_UP  # `$(which npm) ci`; `NPM=$(which npm)`, by the variable's name
_HEREDOC_SCRIPT = re.compile(r"\|\s*(?:python[\d.]*|node|perl|ruby)\s+(?:-\s*)?<<")  # the heredoc is the script and the pipe is lost

_MANIFESTS = {"package.json", "package-lock.json", "npm-shrinkwrap.json"}
_DECIDES = _MANIFESTS | {".npmrc"}
_PRINTS = set("cat grep egrep rg jq head tail test [ [[ wc diff cmp echo printf shasum md5 stat file less cut sort uniq awk sed".split())  # these write nothing but their output
_READERS = _PRINTS | {"ls", "find", "gh", "npm", "npx", "git", "open", "code", "prettier", "eslint", "for", "perl"}
_MANIFEST_NAME = re.compile(r"package(?:-lock)?\.json")
_WRITES = re.compile(r"writeFile|(?<!stdout)(?<!stderr)\.write\(|json\.dump\(|write_text")
_WRITES_MANIFEST = re.compile(r"writeFile\w*\([^,)]{0,300}package(?:-lock)?\.json|open\([^)]{0,300}package(?:-lock)?\.json[\"']\s*,\s*[\"'][wax]")
# Commands that write nothing, or whose writes note_writes records. Any other may have put a lockfile in a new folder.
_CALM = _PRINTS | set("""ls curl wget bsdtar patch tr comm cp mv rsync ditto scp tee rm ln tar unzip degit touch chmod gh cd date pwd true false : set unset sleep which type export local declare readonly typeset for mkdir trap exit return read pip deactivate eval xargs
    dirname basename""".split())
_CALM_GIT = {"init", "status", "log", "rev-parse", "diff", "show", "branch", "config", "add", "commit", "push", "fetch", "ls-files", "remote", "rev-list", "merge-base", "ls-remote",
             "clone", "worktree", "pull", "am", "apply", "stash", "checkout", "switch", "merge", "rebase", "reset", "restore", "cherry-pick", "revert"}  # what these write, git() records
_CALM_NPM = {"install", "ci", "uninstall", "prune", "link", "view", "v", "info", "config", "c", "get", "ls", "list", "outdated", "root", "prefix", "ping", "whoami", "search", "s", "help", ""}
# Commands whose words are data, or run on another machine: `grep npm install f`. Behind any other one, `npm install` is refused.
_TAKES_WORDS = (_CALM | _READERS | {"which", "type", "whereis", "man", "case", "select", "alias", "pgrep", "print", "tldr", "whence", "limactl", "colima", "ag", "fd", "fgrep", "logger", "say", "ssh", "docker", "podman",
                                    "kubectl", "apt", "apt-get", "hc"}) - {"eval", "xargs", "find"}
_CHECKERS = {"vitest", "playwright", "playwright-core", "jest", "mocha", "tsc", "vue-tsc", "svelte-check", "eslint", "oxlint", "biome", "prettier", "stylelint",
             "markdownlint", "cspell", "knip", "actionlint", "@action-validator/cli", "vite", "serve", "http-server", "wait-on"}  # `npx` tools that leave package.json alone

# Downloads (plan row 1.795). A file passes unasked only under one of these endings: things that are read. Never one an interpreter runs (js, py, sh).
_READ = re.compile(r"\.(html?|json|jsonl|ndjson|geojson|txt|xml|rss|csv|tsv|pdf|svg|jpe?g|png|gif|webp|avif|ico|tiff?|css|md|ttf|otf|woff2?|pbf?|gpkg|docx|xlsx|safetensors|body|out|tmp|dat|log|sha256|asc|sig|ya?ml|toml|ics|srt|mp[34]|map|diff|patch)$", re.I)
# Nor in a place a session, npm or a build tool loads from, nor when the address says it is an archive or an installer.
_LOADED = re.compile(r"(^|/)(\.claude/(settings[^/]*|((skills|commands|agents|rules|hooks|output-styles|plugins)|projects/.*/memory)/.*)|\.claude\.json|\.cursor/mcp\.json|\.vscode/(tasks|mcp)\.json|\.claude-plugin/.*|claude_desktop_config\.json|\.mcp\.json|(CLAUDE|CLAUDE\.local|AGENTS)\.md"
                     r"|package\.json|\.github/((workflows|actions)/.*|[^/]*\.ya?ml)|\.[^/]*\.(ya?ml|toml)|((docker-)?compose[^/]*|action|lefthook[^/]*|taskfile[^/]*|mkdocs|config|pnpm-workspace)\.ya?ml|(pyproject|cargo|mise|bunfig|wrangler|netlify|config)\.toml)$", re.I)
_PACKED = re.compile(r"\.(tgz|tar|tar\.\w+|t[bx]z2?|zip|7z|rar|whl|gem|crx|xpi|vsix|jar|apk|ipa|dmg|iso|m?pkg|exe|msi|deb|rpm|AppImage)(/download)?$|/(tar|zip)ball(/|$)", re.I)
_GITHUB = re.compile(r"(?:https://(?:[^@/?#]+@)?(?:www\.)?github\.com/|ssh://(?:git@)?github\.com(?::22)?/|(?:git@)?github\.com:|https://(?:raw\.githubusercontent|codeload\.github)\.com/|https://api\.github\.com/repos/)"
                     r"((?:[\w-]+|\{owner\})/[^/?#]+?)(?:\.git)?(/.*)?$", re.I)
# Servers a project publishes its own releases on: asked how old the file is. To add one, show the command that needs it. Then this Mac's own servers and files, and our sites.
_PUBLISHER = re.compile(r"https://(nginx\.org|ftp\.gnu\.org|nodejs\.org|www\.python\.org|ftp\.postgresql\.org|releases\.ubuntu\.com)/", re.I)
_OURS = re.compile(r"(-k )?(https?://)?(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:[^/@?#]*)?([/?#]|$)|file://" r"|https://([\w-]+\.)*(gorfed\.net|4thcltr\.com|bindercurve\.com|playmoonman\.com|promptboi\.com|denseware\.com|ssatcy\.com)([/?#]|$)", re.I)
# The options our 95,346 saved commands use, with the long names of the short ones and a few that only make a fetch stricter. Any other is refused.
_CURL_FLAGS = set("""-s -S -L -f -O -I -G -i -v -k -g -4 -6 -# -V -h -N --silent --show-error --location --fail --remote-name --head --get --include --verbose --insecure --globoff --ipv4 --ipv6 --progress-bar --version --help --no-buffer --compressed --http1.1 --http2
    --tlsv1.2 --tlsv1.3 --http3 -n --netrc --retry-connrefused --retry-all-errors --fail-with-body --create-dirs --no-progress-meter""".split())
_CURL_VALUES = set("""-o -w -A -m -H -d -D -X -C -u -r -e -b -c -F -T --output --write-out --user-agent --max-time --header --data --dump-header --request --continue-at --user --range --referer --cookie --cookie-jar --form --upload-file --connect-timeout --interface
    --data-urlencode --data-binary --data-raw --json --form-string --doh-url --resolve --retry --retry-delay --retry-max-time --max-redirs --max-filesize --proto --url --cacert --limit-rate -x --proxy --connect-to --unix-socket""".split())
_ANY_SERVER, _ELSEWHERE = {"-k", "--insecure", "--unix-socket", "--cacert"}, {"-x", "--proxy", "--connect-to"}  # any server may answer, so nobody can be asked; with the second, not even `localhost` is this Mac
_CLONE_FLAGS = _spellings("-q --quiet --shared --no-checkout --bare --mirror --local --no-local --no-hardlinks --sparse --single-branch --no-single-branch --no-tags -n -l -s -v --verbose --progress")
_CLONE_VALUES = _spellings("--depth --branch -b --filter --origin -o --reference")
_CLONE_SETTINGS = re.compile(r"(http\.(lowSpeed(Limit|Time)|postBuffer|version)|protocol\.version|init\.defaultBranch|advice\.\w+|color\.\w+|fetch\.parallel|gc\.auto|user\.(name|email))=|credential\.helper=$", re.I)
_GH_VALUES = _spellings("-R:--repo --repo -p:--pattern --pattern -D:--dir --dir -n:--name --name -O:--output --output")
_GH_VERBS = {"download", "clone", "install", "upgrade", "view", "fork"}
_GH_FILES = re.compile(r"(^|/)(tarball|zipball|contents|assets|blobs|readme)([/?]|$)|/zip$")  # what `gh api` can be asked for that is a file
# Programs that only read what a pipe gives them. A download goes into nothing else.
_SUMS = set("wc md5 md5sum cksum shasum sha1sum sha256sum sha512sum sha1 sha256 sha512 b2sum".split())  # a sum or a count holds nothing of the download
_FILTERS = (_PRINTS - {"stat"}) | _SUMS | set("""fgrep mapfile readarray gzcat bzcat xzcat zstdcat bunzip2 tac textutil pandoc xz zstd yq paste tr shuf tee comm column fold nl rev strings xxd od hexdump base64 iconv xmllint plutil pbcopy openssl gunzip gzip zcat ssh-keygen tar bsdtar unzip curl xargs read""".split())
_DEAF = set(""": true false cd pwd set unset export local declare typeset readonly sleep wait exit return break continue trap for case select mkdir touch ls rm du stat date echo printf which type basename dirname""".split())
_LOOKS = (_FILTERS - {"gunzip", "gzip", "bunzip2", "xz", "zstd", "xargs", "curl"}) | _DEAF | {"codesign", "spctl", "pkgutil", "find", "xattr"}  # what may touch a held file
_DEAF |= {"cp", "mv", "ln", "chmod", "open", "kill", "let", "sips"}  # these never read their input, whatever a pipe or the loop around them brings
_OWN_OUTPUT = {"base64", "sort", "shuf", "iconv", "less", "pandoc", "zstd", "xmllint", "plutil", "openssl", "textutil"}  # these have an option that names a file to write
_HELD = "checked-download/held/"  # where checked-download.mjs keeps what hasn't passed
_RECORD = "/new-packages/passed.jsonl"  # where the checker writes down what passed, so that it isn't asked about again
_READS_RECORD = set("""cat less cut nl column basename dirname grep egrep rg jq head tail tac wc ls du find stat file shasum sha256sum md5 diff cmp awk test [ [[ echo printf for export local declare readonly typeset git gh rm
    hc gate-run xargs ssh""".split())  # without it everything is asked about again, so `rm` may; what hc, gate-run and xargs run is read by itself
_INTO_RECORD = re.compile(r"(writeFile|appendFile|createWriteStream)\w*\(({j}|[^,()]*){0}|\bopen\(({j}|([\w.]+\()?[^,()]*){0}[\"']\)?\s*,\s*(mode=)?[\"'](r\+|[wax])|{0}[\"']\)+\.(write|open\([\"'][wax]|(sym|hard)link_to\()"
                          r"|(\b(copy\w*|cp(Sync)?|move|rename\w*|(sym)?link(Sync)?)|(?<![\w.])(os\.)?replace)\(\s*[^;\n]{0,300}?,\s*{p}[\"'`][^\"',\n]{0,300}{0}|\b(replace|copy\w*|move|rename|(sym)?link)\(\s*(?=dst=){p}[\"'][^\"',\n]{0,300}{0}"
                          r"|\.(replace|rename|link_to)\(\s*{p}[\"'`][^\"',\n]{0,300}{0}[\"'`][\s,)]*\)(?!\s*,\s*[\w\"'(])|(?<![=-])>\s*[\"']?[\w~/.$-]*{0}"
                          .replace("{p}", r"((?!src=)\w+=)?\({0,3}((os\.path\.|path\.|pathlib\.)?(expanduser|Path|str)\()*({j}|(\w[\w.]{0,60}(\([^()\n]{0,60}\)|\[[^\]\n]{0,60}\])?\s*[/+]\s*)?([\"'][^\"'\n]{0,99}[\"']\s*[/+]\s*){0,9})[rfbu]{0,2}")  # what may stand before the path of a target
                          .replace("{j}", r"[\w.]*(join|resolve)\(([^()]|\([^()]*\))*").replace("{0}", r"new-packages/passed\.jsonl(?![\w.])"), re.I)
# In a program's text. `.replace('a', '<record>')` with 2 words is a string's; a path's takes one, and os.replace is named by its module or imported bare.
_SINKS = {"-", "/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty"}

NO_CHECK = ("nothing here can check what {tool} installs. npm installs are checked, and so is `pip install --only-binary=:all:` in a venv; for anything else, ask the owner, who can run it himself")
PIPED = ("it runs a download nobody has read. To read it, `curl -fsSL <url>` by itself. To run it, save it to a file first: a GitHub release is checked as you type it, "
         "and new-packages/checked-download.mjs, beside this hook, holds any other file back until it passes. Prefer the npm or PyPI package, which is checked")
LOCK_FIRST = ("`{what}` picks new versions as it installs them{why}. Run `npm install --package-lock-only --ignore-scripts --allow-remote=all --before={week}{names}`, which only writes the lockfile, then `npm ci` as a command of its own, which is checked")
AFTER = "`{what}` before it on this line may change what it installs, and the check reads the files as they are now. Run the install as a command of its own"
WHEELS = ("without `--only-binary=:all:` pip may pick a release that has no wheel and run its setup.py, which nobody has read. Add `--only-binary=:all:` to the command")
DIRECT = ("pip runs the setup.py of a folder, an archive or a git address just to see what it needs. Install the PyPI release by name; "
          "for your own project, first `pip install --only-binary=:all: 'pip>=21.3' setuptools wheel <its dependencies>` "
          "(or `-r <requirements file>`), then `pip install --no-deps --no-build-isolation -e <folder>`")
LOCAL = ("a local folder or tarball brings dependencies this hook can't list. Unpack a tarball first. Add the folder to a package.json as `file:<folder>`, write the lockfile with `npm install --package-lock-only --ignore-scripts --allow-remote=all`, then run `npm ci` as a command of its own")
CLONED = ("npm would fetch `{spec}` from a git address or a URL, which no registry or advisory covers. Install the release by its name on the npm registry")
NOT_THERE = "{folder} isn't there yet, so its lockfile can't be read. Run the install as a command of its own once it is"
UNREAD = "{what} comes from `$(...)` or a variable, so the hook can't read it. Write it on the line"
BEHIND = "`{what}` runs `{tool}` in a way this hook can't follow. Run the install as a command of its own, not behind `{what}`"
SETUP = ("`setup.py {verb}` fetches what the project needs, unchecked. First `pip install --only-binary=:all: 'pip>=21.3' setuptools wheel <its dependencies>`, then `pip install --no-deps --no-build-isolation -e <folder>`")
NOBODY = ("{what}, and nobody can be asked about {url} before it lands. {read}To open or run it, fetch it with `node {tool} <url> <file>`, which takes https and holds it back until it passes. A GitHub release, or a package from npm or PyPI, is checked as you type it")
DARK = "{what}, and its address comes from `$(...)` or a variable, so the hook can't read it. {read}To open or run it, write the address on the line"
TO_READ = "To read it, end its name in `.txt`, or in what it is (`.html`, `.json`). "
POURED = "`{name}` isn't one of the programs this hook knows only read what a pipe gives them. Save the download under a name that ends in `.txt`, then give `{name}` the file. If it reads no input, add `</dev/null` to it"
NOT_DATA = "`{file}` is named as a file that is only read, so this line can't run, unpack or rename it. Fetch what is to be run with `node {tool} <url> <file>`"
WGET = "this hook reads wget only as `wget -qO- <address>` and `wget --spider <address>`, which save nothing. Write `curl -fsSL -o <file> <address>`"
CLONES = "{url} isn't on GitHub, so nobody can be asked about it before it lands. Ask the owner, who can clone it himself"
ADDED = "`{what}` adds code that runs with this session's own access, and nothing here can check it. Ask the owner, who can add it himself"
STILL_HELD = "{path} hasn't passed its check. Read it where it is; don't run, unpack or move it. checked-download.mjs says what would let it pass"
RECORDED = "only the checker writes the record of what passed (`{path}`). Read it with `cat`, `grep` or `jq`; to have everything checked again, `rm` it"
PARSER = ("{path} is missing, so no command that names an installer or a download tool can be read. Copy scripts/claude-hooks/argv-guard.py from the .github repository there, at the commit install-guard.py came from")
DRIFT = ("{path} isn't the parser install-guard.py was written for, so no command that names an installer or a download tool can be read. Copy install-guard.py and the 5 files of new-packages/ again, all from one commit")
ODD = "`{word}` isn't one of the {tool} options this hook reads. {instead}"
TWICE = "`{name}` is on it twice. Write it once, or as two commands"
NO_NAME = ("`{word}` isn't a package name this hook reads. Write each package as a word of its own: {form}")
ELSEWHERE = "it installs from somewhere other than {where}, which this hook can't check"


def _beside(file: str) -> str:
    """One of the checker's files: in new-packages/ where the hook is installed, and in scripts/gates/ in the repository."""
    return next((p for d in ("new-packages", "../gates") if os.path.exists(p := os.path.normpath(os.path.join(HERE, d, file)))), os.path.join(HERE, "new-packages", file))


class Refuse(Exception):
    """This command can't be allowed, whatever the checker says."""


class Unknown(Refuse):
    """A word that is no npm command. After another program's name it is only a word: `report.mjs npm axios`."""


_USED = ("DYN", "MAX_DEPTH", "Unparsed", "_HEREDOC", "_SHELLS", "_split_head", "_shell_script", "_CLOSERS", "_close_paren", "_close_tick", "_close_ansi", "_close_dquote", "_close_dollar", "_brace_end", "_arith_end", "parse", "_KEYWORDS")


def _argv_guard():
    """The shell parser. Installed, it is this hook's own copy: the argv-guard.py beside it is another hook's, and moves without this one."""
    path = os.path.join(HERE, "new-packages", "argv-guard.py")
    if not os.path.exists(path) and os.path.exists(os.path.join(HERE, "..", "gates", "check-session-install.mjs")):
        path = os.path.join(HERE, "argv-guard.py")  # in the repository
    try:
        spec = importlib.util.spec_from_file_location("argv_guard", path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        for name in _USED:
            getattr(module, name)
    except Exception as err:
        raise Refuse((DRIFT if os.path.exists(path) else PARSER).format(path=path)) from err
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


SUBSHELL, VALUE, END, SCRIPT, OUT, DEFINES, ERRORS = "\x02(", "\x02$", "\x02)", "\x02<", "\x02>", "\x02=", "\x02!"  # words _marked puts in a line; the last stands before the name of a `2>` file
_OPENS, _ENDS, _ERRORS = {"{", "if", "while", "until", "for", "case", "select"}, re.compile(r"[;|\n]|&&"), re.compile(r"2>[>|]?[ \t]*(?![&\s<>|(])")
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
    i, n, first, glued = 0, len(text), 0, -1  # first: where this command starts; glued: where a pattern's `( )` ended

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
        elif text.startswith(("$(", "<(", ">("), i):
            out.append(">(" if c == ">" else "$(")  # `bash <(curl x)` is then read as `bash "$(curl x)"`: what is inside comes first
            i = inside(i + 2, VALUE)
            continue
        elif text.startswith("((", i) and g._arith_end(text, i + 2):
            step = g._arith_end(text, i + 2)
        elif c == "(" and (i == glued or re.search(r"[*+?@^.$\]]\w*\Z", text[max(0, i - 40) : i])) and not _NO_LIST.match(text, i) and not re.search(r"[$<>]\(|`", text[i : g._close_paren(text, i + 1)]):
            out.append("'()'")  # `[[ $x =~ ^(a|b) ]]`, `*(N)`: nothing in it runs. `then(npm ci)` and `x)(npm ci)` are commands
            i = step = glued = g._close_paren(text, i + 1) + 1
        elif c == "(" and text[i - 1 : i] != "=" and not _NO_LIST.match(text, i):  # not a list, not a function's `()`
            out.append("(")
            i = first = inside(i + 1, SUBSHELL)
            continue
        elif c == "(" and text[i - 1 : i] != "=":  # `f() {`
            out.append(f" '{DEFINES}' (")
            i = step = i + 1
        elif c == "#" and (i == 0 or text[i - 1] in " \t\n;&|("):
            step = text.find("\n", i)
            step = n if step < 0 else step
        elif text.startswith("<<<", i):
            step = i + 3
        elif c == "2" and (i == 0 or text[i - 1] in " \t\n;&|()") and (m := _ERRORS.match(text, i)) and not re.search(r">&2|/dev/stderr", _ENDS.split(text[max(0, i - 300) : i])[-1] + _ENDS.split(text[i : i + 300])[0]):
            out.append(f"{m[0]}'{ERRORS}'")
            i = step = m.end()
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


def _seconds_left() -> float:
    left = CHECK_SECONDS - (time.monotonic() - STARTED)
    if left <= 0:
        raise Refuse("reading the line took too long, so nothing was checked. Install one thing at a time")
    return left


def _options(args: list[str], values: set[str], attached: bool = False) -> tuple[dict[str, list[str]], list[str]]:
    """(options with their values, the other words). `--` ends the options. `attached`: `-I{}` is `-I {}`, and `-0I{}` is `-0 -I {}`, as xargs reads them."""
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
                name, value = "-" + a[at], a[at + 1 :]
                eq = value
            if not eq and name in values and i + 1 < len(args):
                i += 1
                value = args[i]
            options.setdefault(name, []).append(value)
        else:
            words.append(a)
        i += 1
    return options, words


def _read(args: list[str], flags: dict[str, str], values: dict[str, str], tool: str, first: bool = False) -> tuple[dict[str, list[str]], list[str]]:
    """(options with their values, the other words), when every option is one of these, spelled so, and given once. A word it can't place is refused, never
    let by: npm, npx and pip each read those in their own way. `first`: everything after the first word is the tool's, as npx has it."""
    options: dict[str, list[str]] = {}
    i = 0
    words: list[str] = []
    while i < len(args):
        a = args[i]
        i += 1
        if a == "--":
            return options, words + args[i:]
        if not a.startswith("-"):
            if not first and a in ("true", "false", "null") and i > 1 and args[i - 2] in flags:  # npm takes it for that option's value
                raise Refuse(ODD.format(word=f"{args[i - 2]} {a}", tool=tool, instead="Leave the value out"))
            words.append(a)
            if first:
                return options, words + args[i:]
            continue
        name, eq, value = a.partition("=")
        if a in flags:
            name, _, value = flags[a].partition("=")
        elif name in values and (not eq or name.startswith("--")):
            name = values[name]
            if not eq:
                value = args[i] if i < len(args) else ""
                i += 1
            if not value or value.startswith("-") and (name, value) not in (("--report", "-"), ("--output", "-")):
                raise Refuse(ODD.format(word=a, tool=tool, instead="It needs a value after it"))
        else:
            known = " ".join(sorted({*flags, *values}))
            raise Refuse(ODD.format(word=a[:60], tool=tool, instead=_INSTEAD[tool].get(name) or f"Leave it out, or use one of these, one to a word: {known}"))
        if name in options and name not in _MAY_REPEAT:
            raise Refuse(TWICE.format(name=name))
        options.setdefault(name, []).append(value)
    return options, words


def _command(args: list[str], flags: dict[str, str], values: dict[str, str], installs, tool: str) -> tuple[str, list[str], list[str]]:
    """(the command, the options before it, the words after it). An option here that isn't known may hide the command, so it is refused."""
    if args in (["--version"], ["-v"], ["-V"]):
        return "", [], []
    i = 0
    while i < len(args) and args[i].startswith("-"):
        if args[i] not in flags and args[i].partition("=")[0] not in values:
            # After another program's name `npm` is only a word, unless an install follows.
            raise (Refuse if any(a in installs for a in args[i:]) else Unknown)(ODD.format(word=args[i][:60], tool=tool, instead="Leave it out, or write it after the command"))
        i += 2 if args[i] in values else 1
    return "".join(args[i : i + 1]), args[:i], args[i + 1 :]


def _on(options: dict, name: str) -> bool:
    return name in options and options[name][-1] != "false"


def _source(url: str) -> dict | None:
    """What GitHub, or its publisher, can be asked about a download. None: it is this Mac's own, or from a repository or a site of ours. {}: nobody can be asked."""
    path, found = re.sub(r"[?#].*", "", url), _GITHUB.match(url)
    if _OURS.match(url) or _PUBLISHER.match(url):
        return None if _OURS.match(url) else {"kind": "publisher", "url": url}
    if not found or re.search(r"(^|/)\.{1,2}(/|$)|%2e|\\", found[1] + (found[2] or ""), re.I):  # curl follows `..` out of our own address
        return {}
    repo, rest = found[1], path[found.end(1) :]
    if repo.lower().startswith("gorfednet/"):  # but by commit or pull request it may be a fork's, `/files/` is anyone's upload, and `%`, `{` or `[` can spell either
        return {} if re.match(r"(\.git)?(/+(raw|blob|tree|archive|tarball|zipball|tar\.gz|zip|legacy\.[\w.]+|git/blobs))?/+([0-9a-f]{7,40}(\.zip|\.tar\.gz)?|refs/pull|pull|files|compare|commit|suites)([/?#]|$)|.*([?&]ref=([0-9a-f]{7,40}([&#]|$)|(refs/)?pull/)|[%{}\[\]])", url[found.end(1) :], re.I) else None
    if not re.fullmatch(r"[\w-]+/[\w.-]+|\{owner\}/\{repo\}", repo) or rest.startswith("/releases/assets") or re.search(r"[{}\[\]]", rest):  # curl reads {a,b} as 2 addresses
        return {}
    release = re.search(r"/releases/(?:latest/download|download/(.+))/[^/]*$", rest)
    return {"kind": "release", "repo": repo, "tag": release[1]} if release else {"kind": "repository", "repo": repo}


def _unpacks(name: str, args: list[str]) -> bool:
    if name in ("tar", "bsdtar"):
        return any(re.match(r"-[A-Za-z]*x(?!\w*O)|--(extract|get)$", a) for a in args[1:] + [a for a in args[:1] if a.startswith("-")] + ["-" + a for a in args[:1]]) and "--to-stdout" not in args and "-O" not in args
    if name == "unzip":
        return not any(re.match(r"-\w*[lptvzZ]", a) for a in args)
    return name in ("installer", "cpio", "xar", "patch") or name == "git" and not {"apply", "am"}.isdisjoint(args) or name in ("hdiutil", "7z", "7zz", "unrar") and args[:1] in (["attach"], ["mount"], ["x"], ["e"]) or name == "ditto" and any(re.match(r"-\w*x", a) for a in args)


def _program(name: str, args: list[str]) -> tuple[list[str], list[str]]:
    """(the files a shell or an interpreter takes its program from, `-` for its input; the scripts on the line). Neither for a module, or a file that is only checked (`bash -n`)."""
    args = ["-" if a in ("/dev/stdin", "/dev/fd/0") else a for a in args]
    if name in ("eval", "source", "."):
        return ([], args) if name == "eval" else (args[:1], [])
    if name in ("awk", "gawk", "mawk", "sed", "gsed"):  # only with `-f` is its program in a file, and `-f -` is its input
        seen = _options(args, {"-f", "--file", "-F", "-v", "-e", "-E" if name[-3:] == "awk" else "-l"}, attached=True)[0]
        return [f for o in ("-f", "--file") for f in seen.get(o, []) if f], []
    files, rest, (loads, skips, script, quiet, live) = [], list(args), _TAKES["sh" if name in _SHELLS else name.rstrip("0123456789.")]
    while rest:
        a = rest.pop(0)
        if a == "-" or re.match(rf"({live})(\s|$)", " ".join([a, *rest[:1]])):
            break
        elif re.fullmatch(f"{script}|{quiet}", a):
            while name in _SHELLS and rest and rest[0].startswith(("-", "+")):  # `bash -c -e 'x'`
                rest = rest[2 if re.fullmatch(skips, rest[0]) else 1 :]
            return (files, [a, *rest[:1]]) if re.fullmatch(script, a) else ([], [])
        elif re.fullmatch(f"{loads}|{skips}", a):
            files += rest[:1] if re.fullmatch(loads, a) else []
            rest = rest[1:]
        elif not a.startswith(("-", "+")) and (name, a) != ("deno", "run"):
            return [*files, a], []
    return [*files, "-"], []


def _once(*lists: list[str]) -> list[str]:
    """These addresses, each once: a line of 25 greps would double them 25 times."""
    return list(dict.fromkeys(itertools.chain(*lists)))


def _shown(url: str) -> str:
    """An address without the login or the query, either of which may hold a token."""
    return re.sub(r"[?#].*", "", re.sub(r"//[^/@?#]*@", "//", url))[:120]


def _is_local(spec: str) -> bool:
    return spec == "~" or spec.startswith((".", "/", "~/", "file:"))


def _need_registry(spec: str) -> None:
    """Refuses what npm takes from a file, a git address or a URL: `user/repo`, `x@git+https://...`, `./x.tgz`."""
    asked = re.sub(r"^(@[^/@:]+/)?[^/@:]+@", "", spec, count=1)
    if asked != spec and asked.startswith("npm:"):  # another name for a release
        return _need_registry(asked[4:])
    if _is_local(asked) or re.search(r"\.(tgz|tar|tar\.gz)$", asked, re.I) and ":" not in asked:
        raise Refuse(LOCAL)
    if ":" in asked or "/" in asked and not (asked == spec and re.fullmatch(r"@[^/@:]+/[^/@:]+", spec)):
        raise Refuse(CLONED.format(spec=_shown(spec)))


def _need_name(word: str) -> None:
    """Refuses a word of an npm install that isn't a name on the registry, with or without one version, range or tag."""
    if re.search(r"[\x00$]", word):
        raise Refuse(UNREAD.format(what="a name, version or file"))
    if not _NPM_NAME.fullmatch(word):
        _need_registry(word)
        raise Refuse(NO_NAME.format(word=word[:120], form="`<name>`, or `<name>@<version>` with one version or range"))


def _npm_read(args: list[str]) -> tuple[str, dict[str, list[str]], list[str]]:
    """(npm's command, its options, its words). The words of a command that installs nothing come as typed, and unread."""
    typed, before, rest = _command(args, _NPM_FLAGS | _BEFORE_FLAGS, _NPM_VALUES | _BEFORE_VALUES, _NPM_COMMANDS, "npm")
    if re.search(r"[\x00$]", typed):
        raise Refuse(UNREAD.format(what="the npm command"))
    command = "audit fix" if typed == "audit" and "fix" in rest else _NPM_COMMANDS.get(typed)
    if not command:
        if typed and typed not in _NPM_QUIET:
            raise Unknown(f"`npm {typed[:60]}` isn't an npm command this hook knows. Write the command out in full. For a script of the project, run `npm run {typed[:60]}`")
        return typed, {}, rest
    try:
        options, words = _read(before + rest, _NPM_FLAGS | _NPM_MORE.get(command, {}), _NPM_VALUES | (_spellings("--pack-destination") if command == "pack" else {}), "npm")
    except Refuse as why:
        if command in ("exec", "init"):  # npm reads options up to a `--`, wherever they stand
            raise Refuse(f"{why}. What is meant for the tool goes after `--`: `npm {command} {'<name> -- <arguments>' if command == 'init' else '-- <tool> <arguments>'}`") from why
        raise
    return command, options, words


def _satisfies(version: str, asked: str) -> bool:
    """Does an installed version fit `1.2.3`, `1`, `1.2`, `1.x`, `^1.2` or `~1.2`? Anything else is no: npm would look it up."""
    m = re.fullmatch(r"([\^~]?)v?(\d+)(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?", asked)
    if version == asked or not m or not re.fullmatch(r"\d+\.\d+\.\d+", version):
        return version == asked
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
    yield folder
    if os.path.dirname(folder) != folder:
        yield from _above(os.path.dirname(folder))


def _top(folder: str) -> str | None:
    """The repository or worktree this folder is in."""
    return next((d for d in _above(folder) if os.path.lexists(os.path.join(d, ".git"))), None)


def _members(root: str, manifest: dict | None) -> set[str]:
    """The workspace folders of a project."""
    found: set[str] = set()
    spaces = (manifest or {}).get("workspaces") or []
    for pattern in (p for p in (spaces.get("packages") or [] if isinstance(spaces, dict) else spaces) if isinstance(p, str)):
        hits = {os.path.normpath(p) for p in glob.glob(os.path.join(root, pattern.lstrip("!")), recursive=True) if os.path.exists(os.path.join(p, "package.json"))}
        found = found - hits if pattern.startswith("!") else found | hits
    return {f for f in found if "/node_modules/" not in f}


def _near(folder: str) -> str | None:
    return next((d for d in _above(folder) if any(os.path.exists(os.path.join(d, f)) for f in ("package.json", "node_modules"))), None)


def _project(folder: str) -> str:
    """The folder npm works in when it's run here: the nearest with a package.json or node_modules, or the workspace root over it."""
    near = _near(folder)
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
    committed = subprocess.run(["git", "-c", "core.fsmonitor=false", "show", "HEAD:./package.json"], cwd=root, capture_output=True, timeout=min(5, _seconds_left()), env={**os.environ, "GIT_OPTIONAL_LOCKS": "0"})
    return "its overrides changed" if committed.returncode == 0 and json.loads(committed.stdout).get("overrides") != manifest.get("overrides") else None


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


def _ranged(specs: list[str], dev: bool, root: str, folder: str) -> list[str]:
    """The names as npm asks for them: a bare one takes the range that the package.json of this workspace, or of the project, has."""
    members = _members(root, _read_json(os.path.join(root, "package.json")))
    manifest = _read_json(os.path.join(next((d for d in _above(folder) if d in members), root), "package.json")) or {}
    ranges = {k: v for w in reversed(_WANTS) if not dev or w == "devDependencies" for k, v in (manifest.get(w) or {}).items()}
    return [f"{s}@{ranges[s]}" if ranges.get(s) else s for s in specs]  # a spec with a version is no name in there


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


def _npm_from(options: dict, cwd: str) -> str:
    """The folder npm works in: this one, or the one --prefix names."""
    return os.path.normpath(os.path.join(cwd, os.path.expanduser(options["--prefix"][-1]))) if "--prefix" in options else cwd


def _npm_request(specs: list[str], options: dict, project: str) -> dict:
    """`project`: the folder whose .npmrc npm reads."""
    for spec in specs:
        _need_registry(spec)  # a range from package.json may be an address
    try:
        with open(os.path.join(project, ".npmrc"), encoding="utf-8", errors="replace") as f:
            if re.search(rf"^\s*(\S+:)?registry\s*=\s*(?!{re.escape(_NPM_REGISTRY)}/?\s*$)", f.read(), re.M):
                raise Refuse(ELSEWHERE.format(where="the npm registry (its .npmrc says so)"))
    except (OSError, ValueError):
        pass  # there is none
    flags = ["--legacy-peer-deps"] if _on(options, "--legacy-peer-deps") else []
    return {"kind": "npm", "specs": specs, "before": options.get("--before", [None])[-1], "flags": flags, "project": project, "overrides": False}


def _harmless(key: str, value: str) -> bool:
    """Does this npm setting leave alone what an install picks, and where from? npm skips an empty one in the environment."""
    return key in _NPM_HARMLESS or not value or key == "registry" and value.rstrip("/") == _NPM_REGISTRY


def _npm(args: list[str], cwd: str) -> list[dict]:
    command, options, words = _npm_read(args)
    if "--allow-remote" in options and not _on(options, "--package-lock-only"):
        raise Refuse(ODD.format(word="--allow-remote=all", tool="npm", instead=_INSTEAD["npm"]["--allow-remote"]))
    if command == "exec":
        return _run_tool("npm exec", options, words, cwd)
    if command == "explore":
        _behind("npm explore", words[1:], cwd)
    if command == "pkg" and (does := next((w for w in words if w in ("set", "delete", "fix")), None)):
        return [{"kind": "changes", "what": f"npm pkg {does}"}]
    if command == "set" or command in ("config", "c") and "set" in words:
        given = [w for w in words if not w.startswith("-")][command != "set" :]
        pairs = [w.partition("=")[::2] for w in given] if "=" in "".join(given[:1]) else [(given[0], "".join(given[1:2]))] if given else []
        return [{"kind": "settings", "what": "npm config set"} for k, v in pairs if not _harmless(k, v)][:1]
    if command == "pack" or command == "cache" and "add" in words:
        names = [w for w in words[command == "cache" :] if not _is_local(w) and not ("/" not in w and _ARCHIVE.search(w))]
        for w in names:  # npm installs what a git address needs, to build it, on a dry run too
            _need_name(w)
        if names and not _on(options, "--dry-run"):
            return [_npm_request(names, options, _project(cwd)) | {"flags": ["--force"]}]  # packed, not installed: another system's build is fine
    if command not in _NPM_COMMANDS.values() and command != "audit fix" or command == "pack" or _on(options, "--dry-run") or _on(options, "--help"):
        return []
    if _on(options, "--package-lock-only"):
        return [{"kind": "changes", "what": f"npm {command} --package-lock-only"}]
    if command in ("update", "dedupe", "audit fix"):
        raise Refuse(f"`npm {command}` picks new versions as it installs them. Run `npm {command} --package-lock-only --ignore-scripts --allow-remote=all`, then `npm ci` as a command of its own, which is checked")
    if command == "link":
        raise Refuse(LOCAL)
    folder, named = _npm_from(options, cwd), "--prefix" in options
    if options.get("--workspaces") == ["false"] and not named and os.path.isdir(folder):  # in a workspace's folder npm then reads that folder's own lockfile
        folder, named = _near(folder) or folder, True
    here = {"kind": "lockfile", "dir": folder, "exact": named, "how": {"ci": "ci", "uninstall": "remove", "prune": "remove"}.get(command, "install"), "unlocked": options.get("--package-lock") == ["false"]}
    if command == "version" or command == "init" and not words:
        return [here] if (words or command == "init") and not named and os.path.isdir(folder) and _near(folder) not in (None, _project(folder)) else []  # in a workspace's folder these install its tree
    if command == "init":  # `npm init app` runs create-app, `npm init @scope` runs @scope/create
        name = words[0]
        _need_name(re.sub(r"^@[\w-]+(?=@|$)", "x", name))
        made = re.sub(r"^(@[^/@]+)(@.*)?$", r"\1/create\2", name) if name.startswith("@") and "/" not in name else re.sub(r"^(@[^/]+/)?", r"\1create-", name, count=1)
        return [_npm_request([made], options, _project(folder))]
    for w in words:
        _need_name(w)
    if command != "install":
        return [here]
    root = folder if named else _project(folder)
    specs = [_npm_request(_ranged(words, _on(options, "--save-dev"), root, folder), options, root) | {"overrides": True}] if words else []
    return specs + [here | {"named": bool(words)}]


def _npx_read(args: list[str]) -> tuple[dict[str, list[str]], list[str]]:
    """(npx's options, the tool and what is for it)."""
    return ({}, []) if args in (["--version"], ["-v"], ["--help"], ["-h"]) else _read(args, _NPX_FLAGS, _NPX_VALUES, "npx", first=True)


def _run_tool(by: str, options: dict, words: list[str], cwd: str) -> list[dict]:
    """What `npx <tool>` and `npm exec <tool>` bring, and what the tool itself is told to install."""
    if not words or _on(options, "--help"):
        return []
    tool, cwd = words[0], _npm_from(options, cwd)
    _need_name(tool)
    root = _project(cwd)
    if options.get("--yes") == ["false"]:
        out = []  # npx --no-install runs what is here, or stops
    elif _installed(tool, cwd):
        out = [{"kind": "here", "specs": [tool], "options": options, "root": root}]
    else:
        bare = _lock_name(root) is not None and not os.path.isdir(os.path.join(root, "node_modules"))
        out = [_npm_request([tool], options, root) | {"bare": bare}]
    inner = re.sub(r"(?<=.)@.*$", "", tool)
    if inner in _TOOLS:  # npx npm@11 install <name>: read as npm
        return out + _simple(inner, words[1:], cwd)
    _behind(f"{by} {tool}", words[1:], cwd)
    return out


def _pip(args: list[str], cwd: str) -> list[dict]:
    command, before, rest = _command(args, _PIP_FLAGS, _PIP_VALUES, _PIP_INSTALLS, "pip")
    if command == "config" and {"set", "edit"} & set(args):
        return [{"kind": "settings", "what": "pip config"}]
    if re.search(r"[\x00$]", command):
        raise Refuse(UNREAD.format(what="the pip command"))
    if command not in _PIP_INSTALLS:
        return []
    options, names = _read(before + rest, _PIP_FLAGS, _PIP_VALUES, "pip")
    if _on(options, "--help"):
        return []
    files, ours = options.get("-r", []), options.get("-e")
    if ours:
        if names or files or ":" in ours[0] or _ARCHIVE.search(ours[0]) or not ("--no-deps" in options and "--no-build-isolation" in options):
            raise Refuse(DIRECT)
        return []  # nothing is fetched: it builds this folder with what is already installed
    for n in names:
        if re.search(r"[\x00$]", n):
            raise Refuse(UNREAD.format(what="a name, version or file"))
        if _is_local(n) or re.search(r"[/@]", n) or _ARCHIVE.search(n):
            raise Refuse(DIRECT)
        if not _PIP_NAME.fullmatch(n):
            raise Refuse(NO_NAME.format(word=n[:120], form="`<name>`, or `'<name>==<version>'` with no space in it"))
    if not (names or files):
        return []
    if options.get("--only-binary") != [":all:"]:
        raise Refuse(WHEELS)
    kept = (["--no-deps"] if "--no-deps" in options else []) + [w for f in files for w in ("-r", os.path.normpath(os.path.join(cwd, os.path.expanduser(f))))]
    return [{"kind": "pip", "args": kept + names, "python": options.get("--python", [None])[-1], "files": files}]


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
    if name in ("npm", "npx"):
        return _npm(args, cwd) if name == "npm" else _run_tool("npx", *_npx_read(args), cwd)
    if re.fullmatch(r"(pip|python)[\d.]*", name):
        return (_pip if name.startswith("pip") else _run_python)(args, cwd)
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


class Reader:
    """Walks every command a line runs, through the wrappers argv-guard reads. `cwds` is every folder a command may run in: a loop over plain names gives one each.
    A `cd` inside `( )` or `$( )` ends with it. Where _marked can't tell (a `case` in one), a `cd` that leads nowhere is tried from the line's own folder too."""

    def __init__(self, guard, start: str):
        self.guard, self.start = guard, start
        self.requests: list[dict] = []
        self.fix: str | None = None
        self.variables: dict[str, list[str] | None] = {"HOME": [os.path.expanduser("~")], "TMPDIR": [os.environ.get("TMPDIR", "/tmp").rstrip("/")]}
        # Where a download came from goes with it, as a list of addresses (plan row 1.795): the input of the command about to be read, its `$( )`, and its output.
        self.fed, self.given, self.pours, self.count, self.again = [], [], [], itertools.count(), False
        self.fetched: dict[str, list[str]] = {}  # what a variable holds
        self.functions: dict[str, tuple[list, list[str], int, list[str]]] = {}  # the line's functions: their commands, the downloads they print, a number that says which came later, and the folders
        self.landed: list[str] = []  # files this line saved to be read, from an address nobody was asked about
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
        self.before, self.stack = [start], []  # where `cd -` and `popd` go
        self.near, self.proxied = "checked-download" in start, False  # the line may touch a held file
        self.recorded = False  # the line names the record of what passed

    def known(self, word: str, cwds: list[str]) -> list[str]:
        """Every value a word can have, from the variables this line sets to plain text; [DYN] when only the shell knows."""
        values = self.filled_in(word, cwds)
        return [self.guard.DYN] if any(self.guard.DYN in v for v in values) else values

    def filled_in(self, word: str, cwds: list[str]) -> list[str]:
        """The same, with DYN only for the part that isn't known."""
        values = [word]
        for name in dict.fromkeys(re.findall(r"\$([A-Za-z_]\w*)", word)):
            choices = (cwds if name == "PWD" else self.variables.get(name)) or [self.guard.DYN]
            values = [re.sub(rf"\${name}(?!\w)", lambda _: c, v) for v in values for c in choices]
            if len(values) > MAX_CHOICES:
                return [re.sub(r"\$\w+", self.guard.DYN, word)]
        return values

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
        self.near, self.proxied = self.near or "checked-download" in text, self.proxied or bool(re.search(r"(https?|all)_proxy=[\"']?[\w$\[]", text, re.I))
        self.recorded = self.recorded or "passed.jsonl" in text.lower()
        try:
            g.parse(_marked(g, text), commands, depth)
        except g.Unparsed:
            commands, self.marked = [], False
            g.parse(text, commands, depth)
        cwds = self.run(commands, cwds, depth, text)
        self.marked = outside
        return cwds

    def run(self, commands: list, cwds: list[str], depth: int, text: str) -> list[str]:
        """Reads these commands in turn. A `( )`, `$( )`, `{ }`, `if`, `case` or loop is a frame: each command in it gets its input, and its output is all of theirs."""
        fed, self.fed = self.fed, []
        feeds, got, given = [], [], []  # the last command's output, all that this frame lets out, and the same of each `$( )` in the command being read
        frames, others = [], {}  # others: where the commands of a backtick or a heredoc stand
        group, defines, leads, closes = None, None, self.guard._KEYWORDS | _OPENS, self.guard._CLOSERS | {"esac"}
        for at, words in enumerate(commands):
            if words[1:] == [DEFINES]:
                defines = (words[0], at + 1)  # its body comes next
                continue
            shell, ends = words[0] in (SUBSHELL, VALUE), words[0] == END or words[0] in closes
            if feeds and (ends or not words.piped and words[0] not in (VALUE, OUT)):  # nothing takes the last output in a pipe, so the frame lets it out
                got, feeds = _once(got, feeds), []
            for kind in words[:1] if shell else [w for w in itertools.takewhile(leads.__contains__, words) if w in _OPENS]:
                frames.append((kind, defines, fed, got, feeds, given, cwds, group, dict(self.variables), self.active, self.before, list(self.stack)))
                fed, got, defines = [] if kind == VALUE or defines else feeds if words.piped else fed, [], defines if kind == VALUE else None
                if shell:
                    feeds, given, group = [], [], words.group
            if shell:
                continue
            if ends or words[0] == OUT:
                while words[0] == END and frames and frames[-1][0] in _OPENS:
                    frames.pop()
                if frames and ends and (words[0] == END) != (frames[-1][0] in _OPENS):
                    kind, made, fed, outer, *was = frames.pop()
                    if made:
                        self.functions[made[0]] = (commands[made[1] : at + 1], got, next(self.count), was[2])
                    if words[0] == END:
                        feeds, given, cwds, group, self.variables, self.active, self.before, self.stack = was
                    given = _once(given, got) if kind == VALUE and words.group is not group else given  # one in a heredoc is its text, and no word of the next command
                    feeds, got = feeds if kind == VALUE else [] if made else got, outer
                if words[0] != END:  # `( ... ) > file`, `done > file`
                    given = []
                    if self.recorded:
                        self.keep_record(words, "", [], cwds)
                    self.wrote("a redirect", list(words.writes), cwds)
                    self.saves(list(words.writes), feeds, cwds)
                continue
            words.scripted = scripted = getattr(words, "scripted", False) or (SCRIPT in words if self.marked else bool(_HEREDOC_SCRIPT.search(text)))  # kept: a function is read again
            words[:] = [w for w in words if w != SCRIPT]
            loose = [] if any(self.guard.DYN in w for w in words) else given  # `bash <<< "$(curl x)"`, `done < <(curl x)`
            self.fed = [] if scripted else given if self.guard.DYN in "".join(words.stdin) else [] if words.stdin else _once(feeds if words.piped else fed, loose)
            self.given, self.pours, given = given if self.marked else _once(got, feeds), [], []
            if not self.marked:  # a `cd` may have ended with its subshell: every folder named so far stays in play
                cwds = list(dict.fromkeys([*cwds, *self.words(words, cwds, depth, subshell="(" in text, text=text)]))[-MAX_CHOICES:]
            elif words.group is group:
                cwds = self.words(words, cwds, depth, text=text)
            else:
                others[id(words.group)] = self.words(words, others.get(id(words.group), cwds), depth, text=text)
            feeds = self.pours
        self.pours = _once(got, feeds)
        return cwds

    def keep_record(self, words: list[str], name: str, args: list[str], cwds: list[str], text: str = "") -> None:
        """A pass written by hand would let a package in unchecked."""
        paths = lambda w: [v := re.sub(r"^(-[^=/]*|\w+)=", "", w), *self.folders(v, cwds)]
        elsewhere = getattr(words, "scripted", False) or getattr(words, "piped", False) or "<<<" in text or any("$" in a or self.guard.DYN in a for a in args)
        program = " ".join([*args, text * bool(elsewhere)])  # the whole line only where the program may be in a heredoc, a pipe or a variable: another command on it may quote one
        args = [a for a in args if not re.search(r"\s", a)]  # a message, or a script that is read by itself
        reads = name in _READS_RECORD or name == "sed" and not any(re.match(r"-\w*i|--in-place", a) for a in args) or name == "sort" and not any(re.match(r"-\w*o|--output", a) for a in args)
        last = [a for a in args if not a.startswith("-")][-1:]
        given = [] if reads else [p for a in (last if name in ("cp", "mv", "ditto", "rsync", "scp") else args) for p in paths(a)]
        given += [os.path.join(p, os.path.basename(a)) for a in args for p in given if p.lower().endswith("/new-packages")]  # `mv passed.jsonl new-packages/`
        found = next((p for p in [*(p for w in getattr(words, "writes", ()) for p in paths(w)), *given] if ("/" + p).lower().endswith(_RECORD)), None)
        if found or (_RUNTIME.fullmatch(name) or name == "awk") and _INTO_RECORD.search(program):
            raise Refuse(RECORDED.format(path=found or "~/.claude/hooks" + _RECORD))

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
            self.fetched[m[1]] = self.origin(m[2])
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
        name = "bash" if name in ("$SHELL", "$BASH") and name[1:] not in self.variables else name
        if name == "gh":  # its options may stand before the verb
            first: list[str] = []
            for at in (0, 1):
                while args[at:] and args[at].startswith("-"):
                    n = at + (1 if re.search(r"^-\w.|=|^--?(help|h|version)$", args[at]) or _GH_VERBS & set(args[at + 1 : at + 2]) and not _GH_VERBS & set(args[at + 2 :]) else 2)  # gh takes the next word for its value
                    first, args = first + args[at:n], args[:at] + args[n:]
            args = args[:2] + first + args[2:]
        for i, w in ((i, w) for i, w in enumerate(words[: len(words) - len(args)]) if re.match(r"-[CD]$|--chdir(=|$)", w)):  # `env -C folder npm ci`
            wrappers = {b.rsplit("/", 1)[-1] for b in words[:i]}
            if "env" in wrappers and w == "-C" or "sudo" in wrappers and w == "-D" or wrappers & {"env", "sudo"} and w.startswith("--"):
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
        if self.recorded:
            self.keep_record(words, name, args, cwds, text)
        self.uses(words, name, args, cwds, depth, text)
        if name == "gh":
            self.gh(words, args, cwds)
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
        if not name or name in ("export", "local", "declare", "readonly", "typeset"):
            for w in args if name else words:
                self.set_variable(w, cwds)
        elif name == "for" and args[1:2] == ["in"]:
            values = [v for a in args[2:] for v in self.listed(a, cwds)]
            self.variables[args[0]] = None if any(g.DYN in v for v in values) or not 0 < len(values) <= MAX_CHOICES else values
            self.fetched[args[0]] = [u for a in args[2:] for u in self.origin(a)]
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
                fetched = dict(self.fetched)  # its variables end with it
                self.nested(script, cwds, depth)
                self.fetched = fetched
            _behind(name, self.plain(args, cwds), cwds[0])  # what it is given: `sh -c '"$@"' _ npm install x`, `bash run.sh npm ci`
        elif name == "eval":
            return self.nested(" ".join(args), cwds, depth)
        elif name == "deactivate" or name in ("source", ".") and args and args[0].endswith("/bin/activate"):
            self.active = None if name == "deactivate" else self.folders(args[0][: -len("bin/activate")], cwds)[0]
        elif name in ("hc", "gate-run"):
            if name == "hc" and args[:1] != ["run"]:
                return cwds
            inner = _behind_options(args[1:], _HC_VALUES, 0)[0] if name == "hc" else args[1:]  # a template's name is an unknown command, and its task one word
            options = args[: len(args) - len(inner)]
            if any(re.match(r"--on(=|$)", o) for o in options):
                return cwds  # on another machine
            given = options[0] if name == "gate-run" and options else _value(options, "--cwd")
            there = self.folders(given, cwds) if given else cwds
            if len(inner) == 1:
                self.nested(inner[0], there, depth)
            elif inner:
                self.words(inner, there, depth + 1, text=text)
        elif name == "xargs":
            options, _ = _options(args, _XARGS_VALUES, attached=True)
            inner = _behind_options(args, _XARGS_VALUES, 0)[0]
            put = options.get("-I", options.get("-J", [None]))[-1]
            self.given, self.fed = self.given + self.fed, []
            if inner:
                self.words([w.replace(put, g.DYN) for w in inner] if put else inner + [g.DYN], cwds, depth + 1, text=text)
        elif name == "find":
            for i, a in enumerate(args):
                if a in ("-exec", "-execdir", "-ok", "-okdir"):
                    inner = list(itertools.takewhile(lambda w: w not in (";", "+"), args[i + 1 :]))
                    self.words([w.replace("{}", g.DYN) for w in inner], [g.DYN] if a.endswith("dir") else cwds, depth + 1, text=text)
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
        elif name in ("curl", "wget"):
            self.fetch(words, name, args, cwds)
        elif name == "claude" and args[:1] in (["plugin"], ["plugins"]):
            added = _read(args[2:], {}, _spellings("-s --scope"), "claude plugin")[1] if args[1:2] in (["install"], ["i"], ["update"]) else []
            if not all(a.endswith("@claude-plugins-official") for a in added) or args[1:3] == ["marketplace", "add"]:
                raise Refuse(ADDED.format(what=f"claude {' '.join(args[:3])}"))
        elif name == "gh" and args[:2] == ["pr", "checkout"]:
            self.changes += [(self.top(c), "gh pr checkout", "tree") for c in cwds]
        else:
            self.install(words, name, args, cwds, subshell)
            module, given = _python(args) if re.fullmatch(r"python[\d.]*", name) else (None, args)
            if name not in _TAKES_WORDS | _TOOLS and not re.fullmatch(r"pip[\d.]*", name) and (module or "").partition(".")[0] not in _MODULES:
                _behind(name, self.plain(given, cwds), cwds[0])
        self.note_writes(words, name, args, text, cwds)
        return cwds

    def bring(self, urls: list[str], what: str, cwds: list[str], refuse: str = NOBODY, read: str = "") -> None:
        """Something that can be opened or run comes from here: has GitHub or its publisher asked about it, or refuses it."""
        for url in urls:
            source = _source(url)
            if _HELD in url:
                raise Refuse(STILL_HELD.format(path=url))
            if source is not None and re.search(r"[\x00$]", "".join(map(str, source.values())) or url):
                raise Refuse(DARK.format(what=what, read=read))
            if source == {}:
                raise Refuse(refuse.format(what=what, url=f"`{_shown(url)}`", read=read, tool=_beside("checked-download.mjs")))
            here = source is not None and source.get("repo") == "{owner}/{repo}"  # the folder's own repository
            if here and any(self.guard.DYN in c for c in cwds):
                raise Refuse(UNREAD.format(what="the folder it runs in") + ", or write the repository's name")
            for request in [{**source, "repo": None, "dir": c} for c in cwds] if here else [source] if source else []:
                self.add(request)

    def reads(self, file: str, cwds: list[str]) -> bool:
        """Is a file of this name only read?"""
        return bool(_READ.search(file)) and not self.loaded(file, cwds)

    def loaded(self, file: str, cwds: list[str]) -> bool:
        return any(_LOADED.search(p) for p in [file, *self.folders(file, cwds)])

    def origin(self, word: str) -> list[str]:
        """Where the download in this word comes from: `$(curl x)`, or a variable that holds one."""
        return (self.given if self.guard.DYN in word else []) + [u for name in re.findall(r"\$(\w+)", word) for u in self.fetched.get(name, [])]

    def saves(self, files: list[str], urls: list[str], cwds: list[str], whole: bool = False) -> None:
        """A download from these addresses is written to these files. Only a name that says it is read passes unasked. `whole`: as it comes, not through a filter."""
        for f in (v for f in files if urls and not f.startswith(ERRORS) for v in self.spelled(f, cwds) if v not in _SINKS):
            shown = f"`{f}`"
            if not self.reads(f, cwds):
                self.bring(urls, f"{shown} isn't named as a file that is only read", cwds, read=TO_READ)
            elif whole and any(_PACKED.search(re.sub(r"[?#].*", "", u)) for u in urls):
                self.bring(urls, f"{shown} is an archive or an installer by its address", cwds)
            else:
                self.landed = _once(self.landed, [u for u in urls if _source(u) is not None])

    def fetch(self, words: list[str], name: str, args: list[str], cwds: list[str]) -> None:
        """curl and wget: where from, and what is written."""
        if name == "wget":
            files, urls, seen, paired = ["-"], [a for a in args if not a.startswith("-")], {a: [] for a in args if a.startswith("-")}, False
            if not {"-qO-", "-O-", "--spider", "--version", "--help"} & set(seen) or set(seen) - {"-qO-", "-O-", "--spider", "--version", "--help", "-q", "-S", "-nv"}:
                raise Refuse(WGET)
        else:
            args = [w for a in args for v in [self.known(a, cwds)[0]] for w in ((v.split() if a[0] == "$" else [v]) if re.match(r"-?\$\w+$", a) and v.startswith("-") else [a])]  # `D="--doh-url x"; curl $D -$i`
            seen, urls = _options(args, _CURL_VALUES, attached=True)  # letter by letter, as curl does: `-Lox.zip` is `-L -o x.zip`
            odd = next((o for o in seen if o not in _CURL_FLAGS | _CURL_VALUES), "-w %output{" if "%output{" in "".join(args) else None)
            if odd:
                raise Refuse(ODD.format(word=odd, tool="curl", instead=_INSTEAD["curl"].get(odd, f"Leave it out, or use one of these: {' '.join(sorted(_CURL_FLAGS | _CURL_VALUES))}")))
            named = [[f if o in _CURL_VALUES else None for f in seen[o]] for o in ("-o", "--output", "-O", "--remote-name") if o in seen]
            files, urls = [f for each in named for f in each], urls + seen.get("--url", [])
            paired = len(named) == 1 and len(files) == len(urls) and ("--url" not in seen or len(urls) == 1)  # the first file is for the first address, and so on
        unproved, moved = _ANY_SERVER & set(seen), self.proxied or {"--resolve", "--doh-url"} & set(seen)  # `https` proves who answers, unless told not to
        each = [["-x " * bool(_ELSEWHERE & set(seen) or moved and (unproved or not v.startswith("https://"))) + "-k " * bool(unproved) + v for s in self.spelled(a, cwds) for s in [re.sub(r"\{([^{},]*)\}", r"\1", s)] for v in (s.lower().startswith("file:") and _once(self.fed, self.origin(s), self.landed) or [s])] for a in urls]  # a file here holds what the line fetched
        every, whole = _once(*each), not {"-I", "--head", "-T", "--upload-file"} & set(seen) and not {"PUT", "DELETE", "HEAD"} & {*seen.get("-X", []), *seen.get("--request", [])}
        self.pours = every if len(files) < len(urls) or _SINKS & set(files) - {"/dev/null"} else []
        for n, f in enumerate(files):
            source = each[n] if paired else every
            names = [re.sub(r"[?#].*", "", u).rsplit("/", 1)[-1] for u in source] if f is None else [f]
            self.wrote(name, names, cwds)
            self.saves(names, source, cwds, whole)
        self.saves(list(getattr(words, "writes", ())), self.pours, cwds, whole)

    def uses(self, words: list[str], name: str, args: list[str], cwds: list[str], depth: int, text: str) -> None:
        """A download may reach a command as its input, in `$( )` or a variable, or as a file. It may be read, and the output is then a download too, but not run, unpacked or renamed."""
        DYN, writes = self.guard.DYN, list(getattr(words, "writes", ()))
        name = name or "sh" * bool(re.match(r"(\S*/)?(sudo|doas) (.* )?(-[A-Za-z]*[si]|--shell|--login)( |$)", " ".join(words)))  # `| sudo -s`
        fed = [] if name in _DEAF and not {"/dev/stdin", "/dev/fd/0"} & set(args) or name == "git" and {"apply", "am"}.isdisjoint(args) else self.fed
        if name in self.functions:  # read again, without itself, when it is fed or calls one that was made after it
            (body, self.pours, made, home), functions, again = self.functions[name], self.functions, self.again
            self.functions = {k: v for k, v in functions.items() if k != name}
            if fed or again or any(self.functions[w][2] > made for command in body for w in command[:4] if w in self.functions):
                kept, self.changes, self.written, self.again = (self.changes, self.written), [], {}, True  # its installs were read where it is made
                self.run(body, home, depth + 1, text)
                self.changes, self.written = kept[0] + self.changes, {**self.written, **kept[1]}
            self.functions, self.again = functions, again
            return self.saves(writes, self.pours, cwds, True)
        if "$" in name and re.match(r"(==?|!=|=~|-(eq|ne|lt|le|gt|ge|nt|ot|ef)|\]\])$", "".join(args[:1])):
            return None  # the second half of `[[ a || $X == b ]]`
        typed = [w for w in words[: len(words) - len(args)][-1:] if name and "/" in w]  # `./tool`
        plain, stdin = [a for a in args if not a.startswith("-")], list(getattr(words, "stdin", None) or ())
        runs, loads = name in _SHELLS | {"eval", "source", "."} or bool(_RUNTIME.fullmatch(name)), None
        files, scripts = _program(name, args) if runs or name in ("awk", "gawk", "mawk", "sed", "gsed") else ([], [name] if (name == DYN or "$" in name) and not re.search(r"=\((?:[^()]|\$\([^()]*\))*" + (re.escape(name) if "$" in name else r"(\$\(|`)"), text) else [])  # `A=($X)` is read as 2 commands
        if fed and {"-", DYN} & set(files) or any(self.origin(w) for w in files if re.match(r"\s*[\x00$]", w)) or any(self.origin(w) for w in scripts):
            raise Refuse(PIPED)
        files = typed + [f for f in files if f != "-"] + (stdin if "-" in files else [])
        if _unpacks(name, args):
            self.bring(fed + (self.given if DYN in args else []), f"`{name}` unpacks or applies what it is given", cwds)
            files += [a.partition("=")[2] for a in args if a.startswith("--file=")] + plain + stdin
        elif name == "chmod" and re.match(r".*[+=][rwst]*x|[0-7]*[1357]", "".join(plain[:1])):
            files += plain[1:]
        elif name in ("cp", "mv", "ln", "install", "ditto", "rsync", "scp") and plain and not all(map((far := re.compile(r"[^/]+:" if name in ("rsync", "scp") else r"(?!)")).match, self.spelled(plain[-1], cwds))):
            *sources, to = [v for a in plain for v in self.spelled(a, cwds)]
            lands = [(s, os.path.join(to, os.path.basename(s)) if to.endswith(("/", ".")) or any(os.path.isdir(f) or f in self.fresh for f in self.folders(to, cwds)) else to) for s in sources if not far.match(s)]
            self.saves([f for s, f in lands if s in ("/dev/stdin", "/dev/fd/0")], fed, cwds, True)
            files += [s for s, f in lands if name == "install" or not self.reads(f, cwds)]
            loads = next((s for s, f in lands if self.loaded(f, cwds)), None)  # a folder too, whose files have names of their own
        elif name and fed and not runs and name not in _FILTERS and ("$" not in name or DYN in self.known(name, cwds)[0]) and not (name == "gh" and args[:1] != ["alias"]) \
                and not (name == "gpg" and {"--show-keys", "--verify", "--list-packets"} & set(args)) and any(_source(u) is not None for u in fed):
            raise Refuse(POURED.format(name=name))
        data = [v for a in [*files, *plain, *stdin] for v in self.spelled(a, cwds) if _READ.search(v)] if self.landed else []
        run = next((v for f in files for v in self.spelled(f, cwds) if v in data), loads if self.landed else None)
        if run:
            raise Refuse(NOT_DATA.format(file=run, tool=_beside("checked-download.mjs")))
        inputs = _once(fed, *(self.origin(a) for a in args), self.landed if data else [])
        if self.near:
            held = lambda f: next((p for p in [f, *self.folders(f, cwds)] if _HELD in p + "/"), None)
            touched = [p for a in [*typed, *args, *stdin] if (p := held(re.sub(r"^-[^=/]*=?", "", a)))]
            changes = name in ("find", "xattr") and any(re.match(r"-(exec|ok|delete|\w*[wdc]$)", a) for a in args)
            if touched and (any(held(f) for f in files) or changes or name not in _LOOKS and not runs):
                raise Refuse(STILL_HELD.format(path=touched[0]))
            inputs += touched
        if name in ("read", "mapfile", "readarray"):
            self.fetched.update({a: fed for a in plain})
        elif inputs and name not in {"curl", "wget", "gh"} | _SUMS and (fed or name in _FILTERS) and not (name.endswith("grep") and any(re.match(r"-[bhHilLnoqsvwxEFGP]*c|--count$", a) for a in args)):
            own = _options(args, {"-o", "-O", "-out", "-output", "--output"}, attached=name not in ("xmllint", "plutil", "openssl", "textutil"))[0] if name in _OWN_OUTPUT else {}
            outputs = plain if name == "tee" else [a for a in args if a == "-" or a in plain][1:] if name == "uniq" or name == "xxd" and "-r" in args else [f for o in ("-o", "-O", "-out", "-output", "--output") for f in own.get(o, [])]
            self.pours = inputs
            self.saves([*writes, *outputs], inputs, cwds, name in ("cat", "tee"))

    def gh(self, words: list[str], args: list[str], cwds: list[str]) -> None:
        """What gh downloads. What it prints is someone's text: read anywhere, and run nowhere."""
        group, verb = (*args[:2], "", "")[:2]
        plain = lambda v: re.sub(r"^(https://)?(api\.)?github\.com/", "", v)
        files = [f"https://api.github.com/{plain(v).lstrip('/')}" for a in args[1:] if _GH_FILES.search(a) for v in self.spelled(a, cwds)] if group == "api" else []
        gist = (group, verb) == ("gist", "view") or group == "api" and any(re.match(r"/?gists/", plain(a)) for a in args)
        self.pours = files or (["https://gist.github.com/"] if gist else ["file://"] if group != "completion" else [])
        if args[2:] in (["--help"], ["-h"]):
            return
        if group in ("extension", "extensions", "ext", "skill") and verb in ("install", "upgrade") and args[2:3] != ["."]:
            raise Refuse(ADDED.format(what=f"gh {group} {verb}"))
        if group == "gist" and verb == "clone" or group == "repo" and verb == "fork" and any(a.startswith("--clone") and a != "--clone=false" for a in args):
            raise Refuse(CLONES.format(url="a gist") if group == "gist" else "fork it with `--clone=false`, then `gh repo clone` the one you forked from, which is checked")
        other = next((v for v in ("GH_REPO", "GH_HOST") if v in self.variables or any(w.startswith(v + "=") for w in words)), "--hostname" if any(a.startswith("--hostname") for a in args) else None)
        if other and (files or verb in ("download", "clone")):
            raise Refuse(ODD.format(word=other, tool="gh", instead="Write `-R <owner>/<name>`" if other == "GH_REPO" else "It can ask github.com only, so leave it out"))
        if group == "api" or gist:
            self.saves(list(getattr(words, "writes", ())), self.pours, cwds, whole=True)
        elif (group, verb) == ("repo", "clone"):
            at = args.index("--") if "--" in args else len(args)
            repo, *to = _read(args[2:at], {}, {}, "git clone")[1] or ["."]
            known = ":" in plain(repo).partition("/")[0] or not re.search(r"[/$\x00]", repo)  # a whole address, or a name of our own
            self.git(["clone", *args[at + 1 :], repo if known else f"https://github.com/{plain(repo)}", *(to or [repo.rsplit("/", 1)[-1]])], cwds, "gh repo clone")
        elif verb == "download" and group in ("release", "run"):
            options, rest = _read(args[2:], _spellings("--clobber --skip-existing"), _GH_VALUES, "gh")
            of = "" if group == "run" else f"/releases/download/{self.spelled(rest[0], cwds)[0]}/" if rest else "/releases/latest/download/"
            named = [plain(v) for r in options.get("--repo", ["{owner}/{repo}"])[-1:] for v in self.spelled(r, cwds)]
            self.bring([f"https://github.com/{r}{of}" for r in named], f"`gh {group} download` brings files that can be opened or run", cwds)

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
        return [b for v in self.filled_in(word, cwds) for b in _braces(re.sub(r"\$\w+", self.guard.DYN, v) if self.guard.DYN in v else v)]

    def wrote(self, what: str, files: list[str], cwds: list[str], removes: bool = False) -> None:
        """A command writes, moves or removes these files: does one decide what an install brings?"""
        DYN = self.guard.DYN
        for f in (v for f in files for v in self.spelled(f.replace(ERRORS, "", 1), cwds)):
            name = os.path.basename(f)  # with a part only the shell knows, `$f` may be a manifest and `$f.md` can't
            self.written.setdefault(name, what)
            if not _is_manifest(re.sub(r"\x00\x01?|\$\w+", "*", f)) or DYN in name and removes:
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
        files += ["."] * (name == "ln" and len(files) == 1)
        if name in ("cp", "mv", "rsync", "ditto", "scp", "ln") and len(files) > 1:
            if not (name in ("rsync", "scp") and re.match(r"[^/]+:", files[-1])):  # to another host
                for dest in self.spelled(files[-1], cwds):
                    self.copied(name, args, [v for f in files[:-1] for v in self.spelled(f, cwds)], dest, cwds)
        elif name in ("sed", "perl") and any(re.match(r"-\w*i", a) for a in args):
            self.wrote(name, _edited(name, args), cwds, removes=True)
        elif name in ("tee", "rm"):
            self.wrote(name, files, cwds, removes=name == "rm")
            self.take(files if name == "rm" else [], cwds)
        elif name in ("tar", "bsdtar", "unzip") and _unpacks(name, args) or name == "patch" and "--dry-run" not in args:
            self.fill(name, _value(args, "-C" if "tar" in name else "-d", "--directory") or ".", cwds)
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
        if name in ("source", "."):
            return bool(args) and args[0].endswith("/bin/activate")
        if name in ("npm", "npx"):
            try:
                command, words = _npm_read(args)[::2] if name == "npm" else ("exec", _npx_read(args)[1])
            except Refuse:  # a word only the shell knows
                return False
            return (bool(words) and re.sub(r"(?<=.)@.*$", "", words[0]) in _CHECKERS) if command == "exec" else (command in _CALM_NPM or command == "init" and not words)
        if re.fullmatch(r"python[\d.]*", name):
            return _python(args)[0] in ("venv", "pip")
        return not name or name in _CALM or name in _SHELLS and bool(self.guard._shell_script(args)) or bool(re.fullmatch(r"pip[\d.]*", name)) or args in (["--version"], ["-v"])

    def git(self, args: list[str], cwds: list[str], by: str = "git clone") -> None:
        """What git puts in a folder: `worktree add`, or a branch, merge or reset that names its commit, can be read before it runs."""
        home, i = cwds, 0
        while i < len(args) and args[i].startswith("-"):  # `-C` is a folder before the verb and a branch after `switch`
            if args[i] == "-C" and i + 1 < len(args):
                home = self.folders(args[i + 1], home)
            i += 2 if args[i] in ("-C", "-c", "--git-dir", "--work-tree") else 1
        verb = args[i] if i < len(args) else ""
        options, rest = _options(args[i + 1 :], {"-b", "-B", "-c", "-C", "--reason", "--orphan", "-m", "-X", "-s", "--strategy"})
        if verb == "clone" and args[i + 1 :] not in (["--help"], ["-h"]):
            odd = next((c for c in _read(args[:i], {}, {"-C": "-C", "-c": "-c"}, "git clone")[0].get("-c", []) if not _CLONE_SETTINGS.match(c)), None)
            if odd:
                raise Refuse(ODD.format(word=f"-c {odd.partition('=')[0]}", tool="git clone", instead="Leave it out. It may name a program, or another server"))
            rest = _read(args[i + 1 :], _CLONE_FLAGS, _CLONE_VALUES, "git clone")[1]
            if rest:  # a path, and one that starts with a variable, is a folder here
                self.bring([v for v in self.spelled(rest[0], home) if re.search(r"://|^([\w.-]+@)?[\w.-]+:|^[\x00\x01]+$", v)], f"`{by}` brings files that can be run", home, CLONES)
                self.fill(by, rest[1] if len(rest) > 1 else re.sub(r"(/?\.git)?/*$", "", rest[0]).rsplit("/", 1)[-1].rsplit(":", 1)[-1] or ".", home)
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

    def install(self, words: list[str], name: str, args: list[str], cwds: list[str], subshell: bool) -> None:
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
                    if any(self.guard.DYN in w or "$" in w for w in request.get("specs", request.get("args", []))):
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
        if name not in ("npm", "npx"):
            return
        command, options, words = _npm_read(args) if name == "npm" else ("exec", *_npx_read(args))
        names = [re.sub(r"(?<=.)@.*$", "", w) for w in words]
        if command in ("install", "uninstall") and not _on(options, "--dry-run"):
            self.removed = self.removed - {*names} if command == "install" else self.removed | {*names}
        if command == "init" and not words:
            self.inited.add(cwd)
        if command not in ("exec", "init") or not words:
            return
        tool, what = names[0], "npx" if name == "npx" else "npm exec" if command == "exec" else "npm create"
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
            return self.within(*((where, [root]) if kind == "manifest" and (self.within(where, [root]) or not alone) else (path, [where]))) is not None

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
                raise Refuse(LOCK_FIRST.format(what=f"npm {'install' if how == 'install' else 'uninstall'}", why=f" ({why})", names=" <names>" * bool(named), week=TOMORROW if self.fix else WEEK_AGO))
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
        else:
            files, script = files + [a] * script, True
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
    options = _options(args, set(names))[0]
    return next((options[n][0] for n in names if n in options), None)


_XARGS_VALUES = {"-n", "-P", "-I", "-L", "-s", "-E", "-d", "-a", "-J", "-R", "-S"}
FRESH = "/.new-temporary-folder"  # with a number, stands for one `$(mktemp -d)`


def _plain(text: str, start: str) -> str:
    """The line with what can be read ahead written out: `${X}`, `$(pwd)`, `$(mktemp -d)`, the repository's top."""
    text = re.sub(r"\$\{([A-Za-z_]\w*)\}(?!\w)", r"$\1", text)
    text = re.sub(r"\$\(\s*<\s*(?![<(\s])", "$(cat ", text.replace("$(pwd)", "$PWD"))
    text = re.sub(r"\bfunction\s+([\w.:-]+)\s*(?:\(\s*\)\s*)?\{", r"\1() {", text)
    count = itertools.count(1)
    text = re.sub(r"\$\(mktemp -d[^()$`]*\)", lambda _: f"{FRESH}-{next(count)}", text)
    top = _top(start)
    call = "$(git rev-parse --show-toplevel)"
    if top and call in text and not re.search(r"\b(cd|pushd)\s+[\"']?[^\s\"'$]", text[: text.rindex(call)]):
        text = text.replace(call, top)
    return text


def _check(requests: list[dict], fix: str | None) -> dict:
    """What check-session-install.mjs says. Anything but its own answer is "could not check"."""
    script, node = _beside("check-session-install.mjs"), shutil.which("node") or os.path.expanduser("~/.local/bin/node")
    if not os.path.exists(script) or not os.path.exists(node):
        return {"code": 2, "lines": ["the checker or node is missing, so nothing was checked"]}
    left = _seconds_left()
    space = tempfile.mkdtemp(prefix="check-install-")  # everything the checker writes: gone with it, killed or not
    p = subprocess.Popen([node, script], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, start_new_session=True, env={**os.environ, "TMPDIR": space})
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


def verdict(command: str, cwd: str) -> str | None:
    """Why the command is refused, or None. Most refusals come as a Refuse."""
    if not _MENTIONS.search(command) and "checked-download" not in cwd:
        return None
    guard = _argv_guard()
    reader = Reader(guard, cwd)
    try:
        reader.text(_plain(command, cwd), [cwd])
    except guard.Unparsed:
        pass  # not a line this parser reads to its end; what it did find is still checked. Any other error is a refusal, in main
    if not reader.requests:
        return None
    result = _check(reader.requests, reader.fix)
    if result["code"] == 0:
        if result.get("waived"):
            try:
                with open(os.path.expanduser(LOG), "a", encoding="utf-8") as f:
                    f.write(json.dumps({"at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "advisory": reader.fix or "", "packages": result["waived"], "cwd": cwd, "command": command[:300]}) + "\n")
            except OSError:
                return "the exception could not be logged, so it can't be used"
        return None
    lines = result["lines"][:8] + ([f"and {len(result['lines']) - 8} more"] if len(result["lines"]) > 8 else [])
    dates = [r["before"] or "" for r in reader.requests if r["kind"] == "npm"]  # npm picks these versions, and its own age limit, if the user's file sets one, goes by the date
    late = [d for d in result.get("late") or [] if d < TOMORROW] if result["code"] == 2 else []  # the dates npm left a version out for. It says the same of one that doesn't exist, so a date that is late enough already isn't the cause
    dates = late or dates
    early = any(d < TOMORROW for d in dates)
    use = lambda date: f"add `--before={date}`" if not any(dates) else f"write `--before={date}` in place of the date on it" if all(dates) else f"give each npm install `--before={date}`, in place of any date it has"
    dated = f"{use(TOMORROW)} (before the tool's name, where there is one)"
    fix = f"For a security fix that can't wait, put `SECURITY_FIX=<its GHSA id>` before the command{f' and {dated}' if early else ''}: it is logged"
    advice = {
        1: "Do not install it, by any route. Tell the owner the name and version",
        3: f"For older versions {use(WEEK_AGO)} (npm), or name one. {fix}",
    }.get(result["code"], "Not checked is not clean. Fix what it names, or try again when the registry answers")
    if late:  # SECURITY_FIX doesn't lift the age limit in the user's .npmrc
        advice = "npm itself leaves out what is newer than that date, and says the same of a version that doesn't exist. " + (f"For this security fix {dated}" if reader.fix else f"Name an older version. {fix}")
    if result["code"] == 3 and all(r["kind"] in ("release", "repository", "publisher") for r in reader.requests):
        advice = f"Most malware is found within days. Wait, or ask the owner; for a release, take an older one{'. SECURITY_FIX covers packages, not downloads' * bool(reader.fix)}"
    if reader.bare and (result["code"] == 3 or late):
        advice = "Run `npm ci` first: this project has no node_modules, so npx fetches a new release and not the one its lockfile names. " + advice
    return "; ".join(lines) + ". " + advice


def main() -> int:
    signal.signal(signal.SIGALRM, lambda *_: _seconds_left())  # whatever is slow, an answer comes before the settings entry's own limit, which lets the command run
    signal.alarm(CHECK_SECONDS + 3)
    try:
        payload = json.load(sys.stdin)
        command = (payload.get("tool_input") or {}).get("command")
        if payload.get("tool_name", "Bash") not in ("Bash", "Monitor") or not isinstance(command, str):
            return 0
        why = verdict(command, payload.get("cwd") or os.getcwd())
    except Refuse as err:
        why = str(err)
    except Exception as err:  # the line names an installer or a download tool, and what it does isn't known
        why = f"the check itself failed ({type(err).__name__})"
    if why:
        why = re.sub(r"\x00\x01?", "...", why)
        print(json.dumps({"hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": f"install-guard (plan row 1.790) refused this command: {why}. Do only what this says, and don't reach the same thing another way.",
        }}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
