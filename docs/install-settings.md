# Settings that hold wherever npm and pip run

Plan row 1.795, part 4. Read and tried on 2 January 2027, on the Mac the sessions, ship-bot and the deploys share. Nothing here is switched on by merging this file: the steps at the end are run by hand, and the npm ones not before the hook files of plan row 1.867 are on the Mac.

`install-guard.py` reads the command a session types. An install inside a script, a Makefile or `npm run` passes it unseen. A setting in the user's own file is read by npm and pip themselves, so it holds there too.

## What to set

| | Setting | Needs | File |
|---|---|---|---|
| npm | npm 12.2.3 (18 November 2026). By default it runs no package's install script, and takes nothing from a git address, or from a URL off the registry | node 22.22.2 or later in the 22 line, 24.15.0 in the 24 line; here 22.23.5 and 24.22.3 | its own folder, linked from `~/.local/bin` and from node 24's `bin` |
| npm | `min-release-age=7` | npm 11.10 | `~/.npmrc` |
| npm | `min-release-age-exclude[]=@anthropic-ai/claude-code` and `min-release-age-exclude[]=@anthropic-ai/claude-code-*` | npm 11.17 | `~/.npmrc` |
| npm | `allow-scripts=@anthropic-ai/claude-code` | npm 11.16; 12.1 or later when an `npm run` script installs | `~/.npmrc` |
| pip | `only-binary = :all:`, under `[global]` | any pip here (21.2.4 and 26.0.1 both read it) | `~/.config/pip/pip.conf` |

A project's `.npmrc` wins over the user's, and the environment over both. A project's `package.json` can allow scripts too (`allowScripts`). pip reads this file only while `~/Library/Application Support/pip` doesn't exist, as now, and `PIP_CONFIG_FILE` or a venv's own `pip.conf` can change the answer. So each setting can be undone by whoever writes the script: it stops a mistake, not someone hiding.

**Moving npm is part of it.** npm 10.9.9 ignores every npm line above without a word: with an age limit no release could meet, it installed and exited 0.

**Why 12 and not 11.** npm 11 runs every install script and only warns. Its strict setting fails the whole install instead, in every project that has one. npm 12 skips the script and carries on.

**Why not `ignore-scripts=true`.** It also skips our own `pre` and `post` steps. Two sites finish their build in `postbuild`, and would deploy without it and without an error. It would also leave Claude Code without its program.

## What now covers an install inside a script

Once the steps below are done:

| In a script, a Makefile or `npm run` | Covered by | Still open |
|---|---|---|
| `npm install <name>`, `npx <name>`: npm picks the version | the age limit, dependencies included; no install script runs | known malware older than 7 days |
| `npm ci`, or `npm install` with a lockfile that fits | no install script runs | **the age limit does not apply**: npm takes what the lockfile names. In our repositories CI checks the lockfile for malware. And `npx npm@11 ci` in a script still runs every install script |
| A git address or a URL as a dependency | npm 12 refuses it | a local folder or tarball; by npm's documentation, a URL on the registry's own host, and nobody tried whether the age limit holds there |
| `pip install <name>` | wheels only, so no package's `setup.py` runs | its age, and known malware |
| `pip install .` or `-e .`, a git address, a URL | nothing: pip ran a local folder's `setup.py` with the setting on | all of it. What the folder asks for still has to come as wheels |
| Any code in a package, once it is imported or run | nothing | all of it |

The hook's malware test has no setting that matches it. Nothing here reaches another host, and `brew`, `uv` and the rest keep their own settings.

**pip has no age limit on this Mac.** `uploaded-prior-to` takes a number of days from pip 26.1, which needs Python 3.10. The system Python is 3.9, where 26.0.1 is the last pip, and it stops on `P7D` with "Invalid isoformat". Every Python here reads the same file, so a newer one beside it doesn't help. A fixed date works there but doesn't move. Don't put `P7D` in the file: every pip 26.0.1 install would fail, and so would the hook's own check.

## The seven packages with an install script

Each was installed with scripts off at the version our lockfiles hold, and its program run once, on Apple silicon.

| Package | Its script | Without it |
|---|---|---|
| `fsevents@2.3.3` | none: the lockfile marks one, the package has none | works: saw a file change |
| `esbuild@0.28.2` | swaps its launcher for the program itself, to start faster | works |
| `protobufjs@7.6.6` | prints a warning about version ranges | works |
| `msgpackr-extract@3.0.7` | builds the addon when no ready-made one fits | works: the ready-made one was there |
| `vnu-jar@26.12.22` | `vnu-java-downloader.js`, which can fetch a Java runtime from GitHub | works with the Java here: passed a good page, failed a bad one |
| `tesseract.js@7.0.0` | a donation message | works: its worker started. No picture was read |
| `workerd@1.20261101.1` | swaps its launcher for the program itself | works |

None needs its script here. On a machine with no Java `vnu-jar` may, and on a platform with no ready-made addon `msgpackr-extract` may.

**Claude Code does need its script**, and isn't in a lockfile. npm 12 with no `allow-scripts` line installed 2.1.358 with exit 0, and `claude` then said "native binary not installed". Its own documentation gives the same `allow-scripts` line.

## What else the settings reach

| | What was tried | Result |
|---|---|---|
| Site deploys, by ship-bot or by hand (`npm ci`, then the build) | `npm ci` with npm 12 and these settings in fresh clones of 13 sites and apps, 9 of them through their full build, `postbuild` included. Three more ran their build tool, and one only installed, since its build deploys. Nothing was uploaded | works: every install and build exited 0 |
| ship-bot | reads its deploys' npm from `~/.local/bin`, so it follows the link. Its nightly mutation run installs with `--ignore-scripts` already | no change needed |
| `site-deploy.sh` and its pinned wrangler | installs with `--ignore-scripts` already | no change needed |
| Claude Code's own updates | resolved 2.1.358 with an age limit it couldn't meet. With no exemption: refused. With only the main package exempt: resolved **without its program, and no error**. With both lines: complete | needs both exemption lines and `allow-scripts`. **An update through `-g` wasn't tried**, since the hook refuses `-g`, and Claude Code may start one by itself: step 5 reads it, straight after step 3 |
| Playwright | `npx playwright install` fetches browsers with its own code, not npm's; the package has no install script. After an npm 12 install its Chromium started | not reached |
| Dependabot, and the pool's and GitHub's jobs | they run on other machines, with their own npm and home folder | not reached. npm 10 there accepted all 25 lockfiles after npm 12 had rewritten them |
| A Python app's packaging script (`pip install ".[pyinstaller]"`) | everything it asks for resolved as wheels | works |
| `install-guard.py` | its check, on npm 11 and npm 12 | works since plan row 1.867. With the age limit, a young security fix needs a `--before` date on the command, and the refusal names it: see below |
| Sessions a background job starts. They find node 24's own npm, 11.19.1, first: 8 of the 28 running on 2 January 2027 | npm 12.2.3 on node 24, with these settings and an `npm ci` inside `npm run` | works. Left on 11.19.1, the same install fails with `EALLOWSCRIPTS`, and install scripts run with only a warning, so step 3 links npm there too |
| `npx npm@11 ci` or `npx npm@12 ci` typed while npm 10 is still the Mac's | an install that way, with the `allow-scripts` line there | fails with `EALLOWSCRIPTS`, so steps 2 and 3 go together |
| `npx npm@11.21.3 ci` once npm 12 is the Mac's | an install that way, with the same settings | works. npm 11 runs the install scripts and only warns |
| pnpm and Yarn, whose scripts can trip over the `allow-scripts` line when they call `npm install` (Claude Code's documentation) | looked for both, and for their lockfiles | neither is on this Mac, and no repository of ours uses them |
| What Claude Code starts through npm | looked for `npx` servers in its settings and in our repositories | none |
| Other pip requirements files | looked in our repositories | none |
| `npm view --json`, `npm pack --json` | npm 12 prints them in another shape | no script of ours reads either |

**What had to be fixed first** (plan row 1.867, tried on 2 January 2027 with npm 12.2.3; npm 12.2.4 wasn't out):

- **The hook's check.** npm 12.2.3 won't resolve a package with bundled parts when it only writes a lockfile, which is how the check works. It says packages of type "remote" are disabled (npm/cli issue 9800). Tailwind 4, which six of our sites use, has such a part, and so has npm itself. The check now passes `--allow-remote=all` to its own trial run, and refuses any address in that lockfile that isn't the npm registry's. `@tailwindcss/vite@4.1.18` and `npm@11.21.3` pass; a URL, asked for by name or brought by an override, is refused. Git addresses stay off.
- **The command the hook recommends**, `npm install --package-lock-only`, failed the same way. The hook now takes `--allow-remote=all` on a command with `--package-lock-only`, on no other, and has it in its messages. npm 10 ignores the option.
- **The hook's message for a security fix** now names `--before=<tomorrow>`, and `npx` takes `--before` too, in front of the tool's name. npx on npm 10, 11.19.1 and 12 picked by that date, as the check does.
- **`node-update.sh`** now keeps npm and npx that point into `~/.local/share/npm`, in `~/.local/bin` under `--link-shell` and in the new node folder on a patch. A link whose npm is gone isn't kept: node's own takes its place, and the script says so.

npm's own fix for the first two was merged on 1 December 2026 and is due in 12.2.4. Once the Mac's npm has it, both uses of `--allow-remote=all` can go.

Still open: `npm install -g npm@<version>`, which Claude Code's documentation suggests, may write over the link in `~/.local/bin`, with `--force` at least; it wasn't tried.

## A security fix under 7 days old

| Setting | The way through |
|---|---|
| `min-release-age`, when the fix is in a lockfile | nothing to do: `npm ci` doesn't apply it. A Dependabot pull request, its CI and its deploy all pass |
| `min-release-age`, when npm picks the version | a date on the command wins over the file: `SECURITY_FIX=<GHSA id> npm install <name>@<version> --before=<tomorrow's date>`. npm reads the date as its first minute in UTC, so copy the one the hook's refusal prints. The date lifts the limit for every dependency of that run; the hook still refuses a young one the advisory doesn't bring. In a script: `--before`, for that run only |
| `min-release-age`, with `npm audit fix` | npm keeps the vulnerable version, warns and exits with an error. Install the fixed version by name, as above |
| `min-release-age`, with `npx <tool>@<version>` | the same date, in front of the tool: `SECURITY_FIX=<GHSA id> npx --before=<tomorrow's date> <tool>@<version>`. After the tool's name it is the tool's own option, and npx doesn't see it |
| `min-release-age`, when the command names no exact version | nothing stops it: npm takes an older version without a word, which may be the vulnerable one. Name the fixed version |
| No install scripts | a fix that needs its script: add the name to `allow-scripts`, after someone reads the script |
| `only-binary` | a fix with no wheel: `--no-binary <name>` lifts it for that package. The hook refuses it in a session, so the owner decides |

## Steps

Run on the Mac when no deploy is running. Steps 1, 2, 3 and 5 go in this order, once the hook files of plan row 1.867 are on the Mac. Step 4 can go at any time. Steps 2 and 4 print "exists, stop" and change nothing when their file is already there.

**1. Put npm 12.2.3 in a folder of its own.** node's own folder is replaced at each node patch, and its npm with it.

```sh
mkdir -p ~/.local/share/npm/12.2.3 && echo '{"private":true}' > ~/.local/share/npm/12.2.3/package.json
```

```sh
cd ~/.local/share/npm/12.2.3 && npm install --ignore-scripts --no-audit --no-fund npm@12.2.3
```

Read back: `~/.local/share/npm/12.2.3/node_modules/.bin/npm --version` prints `12.2.3`. Nothing uses it yet. Undo: remove `~/.local/share/npm/12.2.3`, only after step 3 is undone: after a node patch the folder kept for a rollback links there too. A later npm goes in beside it the same way, in a folder named for its version: `node-update.sh` doesn't bring one.

**2. Write the npm settings.** `~/.npmrc` didn't exist on 2 January 2027; if it does now, add the lines by hand.

```sh
[ -e ~/.npmrc ] && echo "exists, stop" || printf '%s\n' 'min-release-age=7' 'min-release-age-exclude[]=@anthropic-ai/claude-code' 'min-release-age-exclude[]=@anthropic-ai/claude-code-*' 'allow-scripts=@anthropic-ai/claude-code' > ~/.npmrc
```

Read back: `~/.local/share/npm/12.2.3/node_modules/.bin/npm config list` shows all three settings under `"user" config`, both exemptions in one list. Undo: with step 3, below.

**3. Point npm and npx at it, straight after step 2.**

```sh
for d in ~/.local/bin ~/.local/share/node/24/bin; do for t in npm npx; do ln -sfn ~/.local/share/npm/12.2.3/node_modules/.bin/$t $d/$t.new && mv -f $d/$t.new $d/$t; done; done
```

Read back: `~/.local/bin/npm --version` and `PATH=~/.local/share/node/24/bin:$PATH npm --version` both print `12.2.3`, and so do the same two with `npx`. `npm config get min-release-age` prints `7`. `node-update.sh` keeps both links; read the first four again after any node patch all the same. node 22's own `bin/npm` stays 10.9.9 and ignores the settings; no job or running session had that folder in its PATH on 2 January 2027.

Undo steps 2 and 3 together: an npm 11 or 12 started from npm 10 trips over the `allow-scripts` line, and so does node 24's npm 11.19.1. This covers every node 24 folder, the one kept for a rollback included. It takes out every age and `allow-scripts` line and leaves the rest of the file, or removes it when nothing is left. If a link fails, it stops before the settings:

```sh
( set -e; for t in npm npx; do ln -sfn ~/.local/share/node/22/bin/$t ~/.local/bin/$t.new; mv -f ~/.local/bin/$t.new ~/.local/bin/$t; for d in ~/.local/share/node/v24.*/bin; do ln -sfn ../lib/node_modules/npm/bin/$t-cli.js $d/$t.new; mv -f $d/$t.new $d/$t; done; done; sed -i '' -e '/^min-release-age/d' -e '/^allow-scripts/d' ~/.npmrc; [ -s ~/.npmrc ] || rm ~/.npmrc )
```

Read back: the first two commands above print npm 10.9.9 and node 24's own, 11.19.1, and `grep -cE '^(min-release-age|allow-scripts)' ~/.npmrc` prints 0 or finds no file.

**4. Write pip's setting.**

```sh
mkdir -p ~/.config/pip && { [ -e ~/.config/pip/pip.conf ] && echo "exists, stop" || printf '[global]\nonly-binary = :all:\n' > ~/.config/pip/pip.conf; }
```

Read back: `python3 -m pip config list` prints `global.only-binary=':all:'`. Undo: remove the file.

**5. Read what only real use can show.**

- Claude Code, in a shell where `npm config get prefix` prints `~/.local` in full: `claude update`, then `claude --version` prints a version. If there was nothing newer, read it again after the next update. If it says "native binary not installed":
  1. `node ~/.local/lib/node_modules/@anthropic-ai/claude-code/install.cjs`, which puts the program in place if it was downloaded.
  2. Undo steps 2 and 3 either way, until the cause is known: the next update can break it again.
  3. If 1 found no program: `npm install -g @anthropic-ai/claude-code@latest` in a terminal where the prefix reads the same, by hand, since the hook refuses `-g` in a session.
- ship-bot: the next deploy of a site that installs packages is green in its log.
