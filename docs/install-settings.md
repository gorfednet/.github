# Settings that hold wherever npm and pip run

Plan row 1.795, part 4. Read and tried on 2 January 2027, on the Mac the sessions, ship-bot and the deploys share. Nothing here is switched on by merging this file: the steps at the end are run by hand.

`install-guard.py` reads the command a session types. An install inside a script, a Makefile or `npm run` passes it unseen. A setting in the user's own file is read by npm and pip themselves, so it holds there too.

## What to set

| | Setting | Needs | File |
|---|---|---|---|
| npm | npm 12.2.3 (18 November 2026). By default it runs no package's install script, and takes nothing from a git address or a URL | node 22.22.2 or later in the 22 line; here 22.23.5 | its own folder, linked from `~/.local/bin` |
| npm | `min-release-age=7` | npm 11.10 | `~/.npmrc` |
| npm | `min-release-age-exclude[]=@anthropic-ai/claude-code` and `min-release-age-exclude[]=@anthropic-ai/claude-code-*` | npm 11.17 | `~/.npmrc` |
| npm | `allow-scripts=@anthropic-ai/claude-code` | npm 11.16; 12.1 or later when an `npm run` script installs | `~/.npmrc` |
| pip | `only-binary = :all:`, under `[global]` | any pip here (21.2.4 and 26.0.1 both read it) | `~/.config/pip/pip.conf` |

A project's `.npmrc` wins over the user's, and the environment over both. Each setting can be undone by whoever writes the script: it stops a mistake, not someone hiding.

**Moving npm is part of it.** npm 10.9.9 ignores every npm line above without a word: with an age limit no release could meet, it installed and exited 0.

**Why 12 and not 11.** npm 11 runs every install script and only warns. Its strict setting fails the whole install instead, in every project that has one. npm 12 skips the script and carries on.

**Why not `ignore-scripts=true`.** It also skips our own `pre` and `post` steps. Two sites finish their build in `postbuild`, and would deploy without it and without an error. It would also leave Claude Code without its program.

## What now covers an install inside a script

Once the steps below are done:

| In a script, a Makefile or `npm run` | Covered by | Still open |
|---|---|---|
| `npm install <name>`, `npx <name>`: npm picks the version | the age limit, dependencies included; no install script runs | known malware older than 7 days |
| `npm ci`, or `npm install` with a lockfile that fits | no install script runs | **the age limit does not apply**: npm takes what the lockfile names. In our repositories CI checks the lockfile for malware |
| A git address or a URL as a dependency | npm 12 refuses it | a local folder or tarball |
| `pip install <name>` | wheels only, so no package's `setup.py` runs | its age, and known malware |
| `pip install .` or `-e .`, a git address, a URL | nothing: pip ran a local folder's `setup.py` with the setting on | all of it. What the folder asks for still has to come as wheels |
| Any code in a package, once it is imported or run | nothing | all of it |

The hook's malware test has no setting that matches it. Nothing here reaches another host, and `brew`, `uv`, `pnpm`, `yarn` and the rest keep their own settings.

**pip has no age limit on this Mac.** `uploaded-prior-to` takes a number of days from pip 26.1, which needs Python 3.10. The Mac's Python is 3.9, where 26.0.1 is the last pip, and it stops on `P7D` with "Invalid isoformat". A fixed date works there but doesn't move. Don't put `P7D` in the file: every pip 26.0.1 install would fail, and so would the hook's own check.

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
| Site deploys, by ship-bot or by hand (`npm ci`, then the build) | <!-- builds --> | |
| ship-bot | reads its deploys' npm from `~/.local/bin`, so it follows the link. Its nightly mutation run installs with `--ignore-scripts` already | no change needed |
| `site-deploy.sh` and its pinned wrangler | installs with `--ignore-scripts` already | no change needed |
| Claude Code's own updates | resolved 2.1.358 with an age limit it couldn't meet. With no exemption: refused. With only the main package exempt: resolved **without its program, and no error**. With both lines: complete | needs both exemption lines and `allow-scripts`. An update through `-g` wasn't tried: step 5 reads it |
| Playwright | `npx playwright install` fetches browsers with its own code, not npm's; the package has no install script | not reached |
| Dependabot, and the pool's and GitHub's jobs | they run on other machines, with their own npm and home folder | not reached. npm 10 there accepted all 25 lockfiles after npm 12 had rewritten them |
| A Python app's packaging script (`pip install ".[pyinstaller]"`) | everything it asks for resolved as wheels | works |
| `install-guard.py` | its check ran on npm 11 and npm 12 | works, but for a package that carries bundled parts, as npm itself does: see below |
| node 24's own npm, 11.19.1, first in some background jobs' PATH | an `npm ci` inside `npm run`, with the `allow-scripts` line there | fails with `EALLOWSCRIPTS`. None of those jobs runs npm today |
| `npx npm@11 ci` or `npx npm@12 ci` typed while npm 10 is still the Mac's | the same | fails the same way, so steps 2 and 3 go together |
| `npm view --json`, `npm pack --json` | npm 12 prints them in another shape | no script of ours reads either |

Two things need a fix of their own, in plan row 1.867:

- npm 12 won't resolve a package with bundled parts when it only writes a lockfile (npm/cli issue 9800), so the hook refuses `npx npm@11.21.3` and says packages of type "remote" are disabled. The install itself works. The hook's check has to pass `--allow-remote=all` to its own trial run. Until then the next npm can't be installed the way step 1 does it.
- `node-update.sh --link-shell` points `~/.local/bin/npm` back at the npm that comes with node 22, and every npm line above stops counting with no error. Without that option it leaves npm alone.

## A security fix under 7 days old

| Setting | The way through |
|---|---|
| `min-release-age`, when the fix is in a lockfile | nothing to do: `npm ci` doesn't apply it. A Dependabot pull request, its CI and its deploy all pass |
| `min-release-age`, when npm picks the version | a date on the command wins over the file: `SECURITY_FIX=<GHSA id> npm install <name>@<version> --before=<tomorrow's date>`. The hook asks for the same advisory as today. In a script: `--before`, for that run only |
| No install scripts | a fix that needs its script: add the name to `allow-scripts`, after someone reads the script |
| `only-binary` | a fix with no wheel: `--no-binary <name>` lifts it for that package. The hook refuses it in a session, so the owner decides |

## Steps

Run on the Mac, in this order, when no deploy is running. Every line can be run again.

**1. Put npm 12.2.3 in a folder of its own.** node's own folder is replaced at each node patch, and its npm with it.

```sh
mkdir -p ~/.local/share/npm/12.2.3 && echo '{"private":true}' > ~/.local/share/npm/12.2.3/package.json
```

```sh
cd ~/.local/share/npm/12.2.3 && npm install --ignore-scripts --no-audit --no-fund npm@12.2.3
```

Read back: `~/.local/share/npm/12.2.3/node_modules/.bin/npm --version` prints `12.2.3`. Nothing uses it yet.

**2. Write the npm settings.** `~/.npmrc` didn't exist on 2 January 2027; if it does now, add the lines by hand.

```sh
[ -e ~/.npmrc ] && echo "exists, stop" || printf '%s\n' 'min-release-age=7' 'min-release-age-exclude[]=@anthropic-ai/claude-code' 'min-release-age-exclude[]=@anthropic-ai/claude-code-*' 'allow-scripts=@anthropic-ai/claude-code' > ~/.npmrc
```

Read back: `~/.local/share/npm/12.2.3/node_modules/.bin/npm config list` shows all three settings under `"user" config`, both exemptions in one list. Undo: remove `~/.npmrc`, after step 3 is undone.

**3. Point npm and npx at it, straight after step 2.**

```sh
for t in npm npx; do ln -sfn ~/.local/share/npm/12.2.3/node_modules/.bin/$t ~/.local/bin/$t.new && mv -f ~/.local/bin/$t.new ~/.local/bin/$t; done
```

Read back, in a new shell: `npm --version` prints `12.2.3`, `npm config get prefix` prints `~/.local` in full, and `npm config get min-release-age` prints `7`.

Undo, which brings npm 10.9.9 back:

```sh
for t in npm npx; do ln -sfn ~/.local/share/node/22/bin/$t ~/.local/bin/$t.new && mv -f ~/.local/bin/$t.new ~/.local/bin/$t; done
```

**4. Write pip's setting.**

```sh
mkdir -p ~/.config/pip && { [ -e ~/.config/pip/pip.conf ] && echo "exists, stop" || printf '[global]\nonly-binary = :all:\n' > ~/.config/pip/pip.conf; }
```

Read back: `python3 -m pip config list` prints `global.only-binary=':all:'`. Undo: remove the file.

**5. Read what only real use can show.**

- Claude Code: `claude update`, then `claude --version` prints a version. If there was nothing newer, read it again after the next update. If it says "native binary not installed": `node ~/.local/lib/node_modules/@anthropic-ai/claude-code/install.cjs`, then undo step 3.
- ship-bot: the next deploy of a site that installs packages is green in its log.
