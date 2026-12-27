# ~/.claude hooks

Record copies of the hooks in `~/.claude/hooks/`, and `plugin-usage.py`. The live files are there. They're code with tests, so they stayed in this repository when plan row 1.30 moved the rest of the `~/.claude` copy (rules, agents, skills, settings) to private `gorfednet/ops` `control/claude-home/`. They were in `docs/claude-home/` until then.

## gh-poll-guard.py (plan row 5.10)

A `PreToolUse` hook on Bash and Monitor. It refuses GitHub polling in code that runs:

- a `while`/`until` loop that calls `gh` or `review-status.mjs`;
- a counted `for` loop (`seq`, `{1..N}`) that calls them and sleeps;
- a `while`/`until` busy-wait (`do :; done`);
- `gh run watch` or `gh pr checks --watch` without `--interval 60`, and `watch … gh`.

Quoted text and heredocs written to a doc are data, so writing up or searching for a loop isn't refused. A string passed to `bash -c`, `eval` or `ssh`, and a heredoc fed to a shell or a `.sh` file, are code.

The refusal tells the session to start one `gh run watch <id> --interval 60 --exit-status` with `run_in_background`.

- Why: on 13 November 2026 the 5,000-an-hour quota hit 0 twice. Default-interval watchers and 3 session poll loops drained it, and one busy-wait spun a core for 3.5 hours.
- Settings entry: `gh-poll-guard.settings.json`, merged into the `hooks` block of `~/.claude/settings.json`.
- Tests: `test/ghPollGuard.test.mjs`, run by the verification-kit workflow. The 3 real commands are in `test/fixtures/gh-poll-guard/`.
- It fails open. Bad input or an internal error lets the command run.
- Not covered: a script written with the Write tool and run by name, a shell function that wraps `gh`, zsh `repeat`, and `curl` to api.github.com.

Install it as a copy of this file at origin/main, never from a working checkout: `git -C <.github clone>/.claude/worktrees/gates-main show HEAD:scripts/claude-hooks/gh-poll-guard.py > ~/.claude/hooks/gh-poll-guard.py`. The entry goes in `~/.claude/settings.json`. fleet-status's "Installed tools behind main" row compares the installed copy with every committed version and reports how far behind it is.

## argv-guard.py (plan row 5.14)

A `PreToolUse` hook on Bash and Monitor. It refuses the git and gh commands the settings deny list refuses, plus the kill class below, in spellings a glob can't see. The deny list matches the command text. This hook splits the command into simple commands, strips the quoting and reads the arguments.

- It reads through `git -C <dir>`, `git -c k=v`, a path to `git` or `gh`, `hc run ... --`, `gate-run <repo> '<cmd>'`, `bash -c`, `eval`, `env`, `nice`, `sudo`, `timeout` and `ssh host "<cmd>"`. Options that take a value are skipped (`env -u X`, `nice -n 5`, `bash -o pipefail -c`). An unquoted heredoc has its `$(...)` and backticks read, because the shell runs them.
- **ssh reach is kept.** The remote command in `ssh host "..."` is judged like a local one, which the settings globs never did. `ssh -t host "git reset --hard"`, `git clean -fd` and `git checkout -f` are refused there too. It matches the `hc *git reset --hard*` policy in settings: a destructive command is refused on another host as it is on this one. Only a quoted remote command is read: `ssh host git reset --hard` (unquoted) and `ssh host bash -s <<EOF` are not.
- It reads every command in a chain (`&&`, `;`, `|`, a new line), a subshell, a `$(...)` and backticks. Backticks inside double quotes run, so they count.
- A long git option counts at any prefix (`--forc`, `--force-with-l`, `--upl=x`), which is how git resolves it. Short flags are read out of a cluster (`-Af`, `-fu`). A value glued to a flag (`-bfix`, `-o ci.skip`) is not a flag.
- `git push`: force (`-f`, `--force*`, `+ref`), `--delete`, `:ref`, `--mirror`, `--prune`, `--no-verify`, `--exec`, `--receive-pack`, and any `src:main` refspec (`HEAD:main`, `x:refs/heads/main`). A plain `git push origin main` passes: release steps use it.
- Other git: `reset --hard`, `clean` with force and no dry run, `-f` or `--force` on `checkout`, `switch`, `add` and `worktree remove`, `switch --discard-changes`, `--upload-pack`, `--output` on the log family, and `-c core.hooksPath=` in any case.
- gh: `pr merge`, `repo delete`, `repo rename`, `repo edit --visibility`, `run delete`, `release delete`, `label delete`, `label edit`, `label create --force`, `secret` and `variable` `delete` or `remove`, and `pr close --delete-branch`. `gh auth token` and `gh auth status --show-token` are not read here: where a captured token goes is data flow, which arguments don't show. Settings keeps the bare forms.
- `gh api`: `--hostname`, method DELETE, a write to `pulls/N/merge` or `merges`, a merge mutation on `graphql`, and `force` on `git/refs`. A mutation named inside a GraphQL string is text.
- Text is data. A PR body, a commit message, a heredoc written to a file, a search pattern and an `echo` can all name a refused command.
- A line it can't read passes: a variable in flag position, an unbalanced quote, an unknown wrapper or an internal error. The settings deny list and the auto-mode classifier still read that command.
- **One exception (plan row 1.602): an unreadable nested script refuses the line.** A script handed to `bash -c`, `eval`, `ssh`, `hc run --` or `gate-run` with an unbalanced quote or an unclosed heredoc (`bash -c "echo it's"; killall claude`) used to void the whole line, and the shell still ran the rest of it. The refusal says to balance the quotes or put the script in a file. Apostrophes in readable scripts pass, and so do nested `${a[@]+"${a[@]}"}`, `$((1<<n))`, `$'it\'s'` and comments inside `$(...)`.
- Settings entry: `argv-guard.settings.json`, merged into the `hooks` block of `~/.claude/settings.json`. The command is `python3 -I ~/.claude/hooks/argv-guard.py || true`: a deny is exit 0 plus JSON, so `|| true` hides nothing, and a missing hook file (settings copied before the hook) lets every command through instead of blocking all of them. Install the hook file first anyway. The record of that file is in private ops `control/claude-home/`.
- Tests: `test/argvGuard.test.mjs`. `test/fixtures/argv-guard/cases.json` holds the residual and everyday commands from the settings case table and the 30 most common git and gh commands in the fleet's transcripts. Every residual one is refused. No everyday or fleet one is. `nestedUnread` and `nestedReadable` hold both sides of the nested-script rule, and `parsedPast` the expansions that must not hide the command after or inside them.
- **Reach is frozen.** The wrapper list above is closed and best-effort. Every other way to reach `git` or `gh` passes by design, and the settings deny list is the backstop. A new wrapper is not a bug in this hook.
- Kill class (plan row 1.565): `pkill` in any wrapper spelling (BSD pkill reads every word after the pattern as one more pattern), `kill` given `pgrep` output (`kill $(pgrep x)`, backticks, `pgrep x | xargs kill`, with xargs options clustered (`-rn 1`) or not, inside a substitution too, `$((pgrep x | xargs kill) 2>&1)` included, or piped out of a loop or group whose last command is the `pgrep`, or `xargs sh -c 'kill …'`), `killall` of `claude`, `node`, `hc` or `herdr` (or with `-m`, or `-u` or `-t` and no name) unless the last signal before the first name is `-0` (the options are read as this Mac's BSD `killall` reads them, so Linux-only spellings such as `--user` or `-r` through ssh are not covered; `-s`, show-only on BSD but a signal on Linux, is refused too, and so is a variable between `-0` and the name, `killall -0 ${SIG:--9} claude`, because it can hold a later signal), and `hc run ... -- claude` without `--outlive-parent` on hc (`hc run --help`; the flag is hc's, though the guard also accepts it after `claude`) (`claude --version` and `claude mcp` pass). Other `killall` targets (`killall Dock`), `pgrep` alone and `kill <pid>` pass.
- **Kill-class reach is frozen too (plan row 1.602).** The spellings above are the closed list, best-effort. Every other way to signal a session passes by design, and the settings deny list and the auto-mode classifier are the backstop. A new kill spelling is not a bug in this hook: don't file one. A false refusal of an everyday command is. Not covered: `pids=$(pgrep x); kill $pids`, a loop or group where another command follows the `pgrep`, a `for` or `while read` loop fed by `$(pgrep)`, `xargs killall`, `killall` of a shell or interpreter, `xargs kill < <(pgrep x)`, `xargs kill <<< "$(pgrep x)"`, `pgrep x | tee >(xargs kill)`, a variable holding pgrep output piped to xargs, `xargs pkill`, `find -exec pkill`, an `hc run` launch with no `--`, `kill $(ps ... | grep ...)`, a command inside `$((...))`, a line that is itself unreadable, an unreadable heredoc fed to a shell (`bash <<EOF`), an unreadable script after `xargs sh -c`, GNU `xargs --replace kill` (its value is optional).
- Not covered: a script written to a file and run by name, a shell function or alias that wraps `git` or `gh`, `xargs git ...`, a flag held in a variable, `... | bash` and `bash -s <<EOF` with the command on stdin.
- Known passes, out of scope: `time -p`, `stdbuf`, `arch`, `find -exec`, `git -c alias.*`, `git rebase --exec`, `git submodule foreach` and `gh api graphql -F query=@file`.
- Install it the same way as gh-poll-guard.py: a copy of this file at origin/main.

## context-cap.py (plan row 1.61)

A `PreToolUse` hook on every tool. Once a session's context passes 200,000 tokens it refuses new work. The refusal tells the session to write `/handoff`, start its successor from it and end the turn.

- Context size is the newest main-chain assistant message's usage in the transcript (`transcript_path`): input plus cache read plus cache creation tokens. 200,000 passes and 200,001 is refused.
- Nothing lifts the hold. It lasts until the session ends, unless compaction brings the context back under the cap.
- Why: sessions past the cap processed 26% of all tokens in the week of 13 to 19 November 2026, and 3 sessions passed 300,000 on 20 November. The cap was a rule nothing enforced.
- At 180,000 it warns once per session, as context for the model, on the first tool call at or past that line. It refuses nothing there. The record is an empty file named for the session in `~/.desk/context-cap-warned/`. With nowhere to write it, there's no warning and the hold still works. A compacted session that climbs back is warned again.
- Refused past the cap: `Agent`, `Task`, `Workflow`, `WebFetch`, `WebSearch`, and `Edit`, `Write`, `MultiEdit` or `NotebookEdit` outside the handoff's files.
- The handoff's files, from the file's repository root: `docs/handoff/<date>-*.md`, `control/handoff/<date>-*.md` and `docs/backlog.json`. The root is the nearest directory above the file with a `.git`. `src/docs/handoff/` doesn't count. A memory file (`~/.claude/projects/*/memory/*.md`) and temp files (`/tmp`, `/private/tmp`, `$TMPDIR`) count too.
- Every other tool passes: `Read`, `Grep`, `Glob`, `Skill`, session tools, MCP tools.
- `Bash` and `Monitor` aren't read in this version. So git, gh, labels (`--remove-label`, `--add-label hold`, `gh pr ready --undo`), cleanup (`hc kill`, `hc rm`, `kill`, `git worktree remove`), waits (`hc wait`) and gate scripts always run. A session can also still do work through the shell. Reading shell commands was cut from this version: each review round found new holes in the allowlist.
- A subagent's calls pass (`agent_id` in the input). Its context isn't this transcript's, and no `Agent` call starts past the cap.
- Desk is exempt up to its hold, with its warning 20,000 under it. The hold is `limits.deskHoldTokens` in `~/.desk/capacity.json`, which `capacity/capacity.mjs` writes from `THRESHOLDS` (row 1.355: Desk's numbers have one home, and this hook holds none of them). An unread hold (no file, no `limits`, no key, not an integer, or under 200,000) is the 200,000 cap: Desk keeps its rotation refusal and files and loses only the headroom, and its warning and refusal name the unread state. A warning there doesn't use up the one under the real hold. Past its hold it's held too. Its refusal names `/desk-rotate`, and it can still write what a rotation writes: `control/desk/*.md`, `control/briefs/*.md` and `~/.desk/*.md` (the successor's prompt `~/.desk/rotate.md`; no subdirectory). Desk can keep running past its hold until a turn that can rotate, so those writes must pass. Install `capacity/` first, and copy a hook that reads the hold only once `~/.desk/capacity.json` shows `limits.deskHoldTokens` (`install.sh` returns before the first run ends), or Desk is held at 200,000 until it does.
- Desk is the session whose transcript id is a line in `~/.desk/context-cap-exempt`. The id is the transcript's file name without `.jsonl`, a UUID. It's also the `session_id` hooks get, and the hook checks both. The app's own `local_` id for a session is a different value and never matches. An id belongs to 1 session. A session Desk starts inherits Desk's environment and never its id, so none is exempt by accident.
- It fails open. A missing or unreadable transcript, no usage in it, bad input, an unknown event, an internal error and a 4-second alarm all let the call run.
- A refusal is exit 2 with the reason on stderr, the only non-zero exit. So the settings command has no `|| true`. It starts with `[ -r ~/.claude/hooks/context-cap.py ] || exit 0`, because `python3` also exits 2 on a missing script.
- Install order:
  1. Desk writes its transcript UUID, alone on a line, to `~/.desk/context-cap-exempt`. Desk reads it from its own scratchpad or tool-results path: it's the directory named with a UUID, after the project directory. `/desk-rotate` gains that step for each successor, and drops the retired id once the old Desk has stopped.
  2. One live subagent tool call proves `agent_id` is in the `PreToolUse` input. Without it a subagent of a session past the cap is held too.
  3. Copy this file at origin/main to `~/.claude/hooks/`, the same way as gh-poll-guard.py.
  4. Merge `context-cap.settings.json` into the `hooks` block of `~/.claude/settings.json`.
- Settings before the file lets every call through. Settings before the Desk id holds Desk at 200,000.
- Tests: `test/contextCap.test.mjs`. Test overrides: `CONTEXT_CAP_EXEMPT_FILE`, `CONTEXT_CAP_TEMP_ROOTS`, `CONTEXT_CAP_STATE_DIR`, `CONTEXT_CAP_CAPACITY_FILE`.
- Not covered: work done through `Bash`, `SendMessage` to a subagent that is still running, a skill that forks, and MCP tools that do work. The warning relies on `additionalContext` in a `PreToolUse` hook's output. A client that ignores it loses the warning and keeps the hold. Nothing prunes `~/.desk/context-cap-warned/` yet.

## always-pr-remind.py

A `PostToolUse` hook on Bash. After a commit or push on a feature branch it reminds the session to open a PR when the branch has none.

- It reads the command's own words (plan row 1.471, part 5). The command splits into simple commands. A heredoc body, a quoted string, arithmetic and a comment are never read as a git call. A `$( ... )` inside double quotes is read as the commands it runs, with its own heredoc bodies dropped. A script or PR body that only mentions a commit stays quiet.
- A git call counts in command position only: after the shell words `if`, `then`, `else`, `elif`, `do`, `while`, `until`, `!` and `{`, `NAME=value` words, the wrappers `sudo`, `env`, `command`, `time`, `nohup`, `exec`, `nice` and `xargs`, or `timeout <duration>`, or right after a `--` word (`hc run ... -- git push`). Its subcommand, after git's global options, is `commit` or `push`.
- A `git -C <dir>` call reads the branch of `<dir>`, each `-C` taken in turn as git does, with `~` and exported variables expanded. A `cd <dir>` earlier in the command moves the folder later calls start from, when that folder exists, and only inside its own subshell or `$( ... )`. The session's folder may already be the one after the command, so a relative `cd` is followed only when it goes down and isn't already the end of that folder. At most 6 folders are resolved a command. A reminder about a folder other than the session's names the repository. A tag push (`--tags`, `refs/tags/`, a `vX.Y.Z` word) stays quiet. One message per repository, at most 3 repositories a command.
- Not covered: a command inside a quoted string run by another program (`bash -c '...'`, `ssh host "..."`, `gate-run repo '...'`, a heredoc fed to a shell), backticks inside double quotes, `--git-dir`, `--work-tree` and a `GIT_DIR=` prefix (they read the session's folder), a `-C` value from a shell variable the hook can't see or from `"$( ... )"` (the call is skipped), a git call after a wrapper whose option takes a value (`sudo -u name git push`), a relative `cd` that goes up, `cd -P`, `pushd`, `"$((cmd) ...)"` with no space (read as arithmetic), and a `case` pattern's `)` inside `"$( ... )"`.
- It reads the PR with `gh pr view --json url,state`. Only the "no pull requests found" message from gh means no PR. Any other gh failure says it could not check.
- Fixed 14 November 2026: the call was `--json url state`, gh took `state` as the PR selector, and open PRs were reported as missing.
- Tests: `test/alwaysPrRemind.test.mjs`, with a stub `gh` on PATH.
- It fails open.
- Install it the same way as gh-poll-guard.py: a copy of this file at origin/main.

## public-push-guard.mjs: a git pre-push hook (plan row 1.30g)

Keeps private detail (private addresses, session ids, tailnet and internal host names, private repository names, owner quotes) out of pushes to public repositories. It replaces the shell-text parser of .github 216, which refused everyday commands.

- Git runs it, so the shell spelling of the push doesn't matter. It reads the remote URL and the refs and shas git is about to send: branches, tags, `--all`, `--mirror`, a push from a worktree.
- Outgoing commits are those reachable from the sent shas and not from anything the remote holds now. The hook asks the remote with `git ls-remote` (tracking refs go stale, or point at another repository after a `set-url`) and refuses the push when it can't. Both that call and the fetch of the default branch tip go through `git-net`, which the installer copies beside the hook (row 1.511): 2 attempts each, of 20 s and 45 s, so one stalled TLS handshake to GitHub doesn't refuse the push. Without an executable `git-net` each makes one plain attempt, as before. `scripts/privacy-guard.mjs` reads them (messages, every commit's diff, the net diff). The hook itself reads ref names and each annotated tag in a chain: its own `tag` name, its tagger line and its message (below). A delete sends no commits and passes.
- A repository on the local private list is read only for a listed mail address (below). A remote that is a path on this machine (or `file://`) publishes nothing and passes. Any other remote, including one it has never heard of, counts as public. For a `gorfednet/` repository that isn't on the list yet, the hook asks `gh` for the whole list once more first: a repository made since the list was cut (`gh repo create --private --push`) is on it by then. Other owners are never looked up.
- The target repository's `.github/privacy-guard-allow.txt` is read from the remote's default branch tip, as `git ls-remote` reports it now (fetched when this clone is behind), never from the working tree, the push's own base or any commit the pusher sent. A change in the push can't clear itself (a single new `site` line is the exception: it counts for the push that adds it), and a branch cut before an exemption landed still sees it. The file goes to `privacy-guard.mjs` with `--allow`. A name a `repo` line clears isn't flagged in ref names or tag messages.
- The public sites `fleet.json` lists (each project whose repository name is a web domain, unless it sets `"publicSite": false`) count as said in every repository, as a `site` allowlist line does. The hook reads the copy `install-git-hooks.sh` puts beside the guard, never one a push carries, so reinstall after the fleet gains a site. A broken copy refuses the push; a missing one (an older install) adds no sites.
- The list is `~/.claude/git-hooks/private-repos.txt`, one `owner/name` a line. It is refreshed from `gh repo list gorfednet` at install, at most once a day by the first push after it goes stale, and by the one extra ask above. A failed refresh is ignored (the list stands, retry in an hour). `gh` is only ever asked for the whole list, never about one repository. The list can't live in this public repository because it names private ones.
- Known limitation: the first push to an empty remote that is public, or not on the list after the extra ask, is refused whatever it holds. An empty remote has no published commit to diff against, so the hook can't tell outgoing commits from published ones, and it fails closed. Create the repository with its first commit by hand (the web UI or `gh repo create --add-readme`), then push. A private repository made since the list was cut is not caught by this: the extra ask puts it on the list first.
- Once the remote is public it fails closed: a missing or empty list, a missing guard script, a root commit with no published ancestor or a crash all refuse. So do a chain of more than 20 tags, a tag object with no `tag` or `object` line, and an object whose type git can't read. Exit 1 blocks the push.

### How names are read in refs and tags (plan rows 1.30h and 1.30i)

- A ref name and a tag's own name are read three ways for a private repository name. As path parts with any extension (`notes/<name>.bak`). As words, which also split on `_`, `@`, `+`, `=` and `,` (`notes/<name>_v2`). As words again with every dot read as a slash, except a dotted private name's own dots (`v2.<name>`, `<site>.migration`, `v2.<name>_x`, `private.<name>`). The third reading finds everything the first two do. They stay as a second stop.
- A name the target's default branch already says counts only on a line that says `private` or `visibility`, as in the CI guard. So `private/<name>` is refused on such a repository and `notes/<name>` passes.
- A tag message is read as words, with the owner-quote rule too.
- The tagger line is read for addresses, session ids and host names, since a default git identity is built from the machine's host name. Private repository names aren't read there, because an everyday address can sit at a domain that shares one.

### The private address list (plan row 1.502)

- `~/.claude/git-hooks/private-addresses.txt` (mode 600) lists mail addresses that may appear in no repository, private ones included. One `<32 hex salt>:<64 hex HMAC-SHA256 of the lowercased address, keyed by the salt>` a line, `#` for a comment. It holds no address, and it's never committed: a salt beside its hash slows a guess and doesn't stop one.
- What belongs on it: an address that may appear in no repository, such as a personal one that was never public. Never the address that signs commits: it is in every commit, so listing it refuses every push (22 December 2026, `docs/incidents.md`). Most machines have none to list.
- The 3 commands, run from the installed copy only. None prints an address:

  ```bash
  # Add one, kept out of the shell history.
  read -rs A; printf %s "$A" | node ~/.claude/git-hooks/public-push-guard.mjs --add-address; unset A
  # Say that none belongs on it. Pushes stop printing the notice.
  node ~/.claude/git-hooks/public-push-guard.mjs --none-listed
  # Empty it, whatever state it is in. Pushes print the notice again.
  node ~/.claude/git-hooks/public-push-guard.mjs --reset
  ```

- `--add-address` refuses an address that signs commits (row 1.633): one in the global git config or `GIT_AUTHOR_EMAIL` or `GIT_COMMITTER_EMAIL`, in the config of a clone under the `AUDIT_ROOT` the installer ran with (one set at the time wins), or on an author or committer line of `origin`'s default branch in one of those clones. An old address that signed one commit there counts: it is in a repository already, so the list can't keep it out. It says how many clones it couldn't read in full. It compares the way a push is read, so an address whose `+tag` form signs commits is refused too. It reads what the clones hold now and asks no remote. It doesn't read trailers: an address your commits carry in a `Co-Authored-By` line would still refuse them. If pushes are ever refused for the address that signs them, `--reset` is the way back.
- `--none-listed` and `--reset` drop whatever was listed and say how many entries went. `--none-listed` leaves a `# none-listed` line in the list. The line lives in the file, so a lost file still refuses. The next `--add-address` takes it out. The installer makes an empty list once and never overwrites it.
- Read in every added line, path, ref name, tag, commit message and author or committer line, in any case and inside a longer string (`mailto:`, a trailer, JSON, URL, HTML and other escapes, a `+tag`, a file name). A longer local part or another domain is another address and passes. A refusal names the place, never the address or its hash.
- On a private repository every added line counts. On a public one, a value the same file already held at the merge base passes, as for every rule.
- Installed, a missing or unreadable list refuses every push except one to a path on this machine. So does one that has lost its entries (`private-addresses.filled` marks a list that had some). One never filled prints a one-line notice on each push until `--none-listed`. Run from a checkout, a missing one is that notice.
- The CI guard reads the same lines from the secret `PRIVATE_ADDRESSES`. Decided 22 December 2026 (row 1.633): it stays optional and unset. There is no address to list, and salted hashes in a second store would be one more copy to keep in step. Unset, the guard writes one plain log line, not an annotation, and the rule doesn't run. Set it only once the local list holds an address and pushes also come from somewhere without this hook.
- It can't see an address in text sent through `gh` (a PR body, a comment), a push from another host, base64, a compressed file, a merged tag's own header, split over 2 lines, or joined to a word by a letter, digit, hyphen, dot or underscore (`cv-<address>`).

### Approved addresses (plan row 1.754): the design, not built yet

Only an approved address may be pushed. This replaces the list of refused ones above. "Approved" means a noreply, a reserved example domain, a known bot, or a line on the target's list: `.github/privacy-guard-allow.txt` for a public repository, one list in the private ops repository for all the private ones. Only what a push adds is judged.

| Where the address sits | Public target | Private target |
|---|---|---|
| Added line of a file, approved | pass | pass |
| Added line of a file, not approved | refuse (as today) | refuse |
| Lockfile or vendored folder | read, as today | skip |
| Path or ref name, not approved | refuse | refuse |
| Commit or tag message, not approved | refuse | refuse |
| Author, committer or tagger line, not approved | refuse | refuse |
| Line taken out, or already on the remote | pass | pass |
| List never installed, or not yet marked as approved | built-in approvals only | say what would be refused, and pass |
| List installed, then missing or unreadable | refuse | refuse |
| Remote is a path on this machine | pass, nothing read | pass, nothing read |

A refusal names the file and line, never the address, and prints the line that approves it with the address left for the person to fill in.

### Known gaps

- A hyphen join passes by design: `fix-<name>`, `<name>-v2`, `<name>-v1.2.3`. In every reading a hyphen makes a longer name, as in the CI guard. Refusing it would refuse every public repository whose name extends a private one.
- Commit author and committer lines are read for a listed mail address only, here or in the CI guard. A commit made under a default identity publishes the host name.
- A private name that is also a common word is refused in a ref on a public repository that has never said it, for example `docs/<word>_notes`, `<word>.test.mjs` or `<word>.md-fix`. A session that hits this renames its branch, or the repository gets a `repo` line in its allowlist.
- The guard's own check for a tag with no `tag` line is a second stop. Git can't peel such a tag, so the outgoing-commit step refuses it first.

Install it (copies from origin/main, never a working tree):

```bash
bash scripts/claude-hooks/install-git-hooks.sh
```

It installs from the checkout the script sits in, whatever folder it is run from. A path given as its argument wins. A copy outside a checkout refuses and prints the line to run.

It puts `hook` in `~/.claude/git-hooks` under every client hook name (`pre-commit`, `commit-msg`, `post-checkout`, `pre-push` and the rest of `git help hooks`) and the four receive-side names (`pre-receive`, `update`, `post-receive`, `post-update`, which fire only inside the repository being pushed to). A global `core.hooksPath` hides every repository's `.git/hooks`, so any name left out would stop running in every clone, wherever it lives and whenever its hook was added. `hook` runs the repository's own hook of the same name afterwards, with the same arguments and input, and leaves at once when there is none. That includes the receive-side hooks of any local repository you push to, bare or not, inside `AUDIT_ROOT` or not. Two names are the exception, because they fire on nearly every git command (`reference-transaction` on each ref update, `post-index-change` on each index write) and linking them slowed git-heavy suites several times over: they are linked only when a clone under `AUDIT_ROOT` (default `~/Developer/gorfednet`) has its own hook of that name, so a hook of either name added later needs a new install. Never linked: `push-to-checkout` (it would replace git's own working-tree update), `proc-receive` (a two-way protocol) and `fsmonitor-watchman` (git expects its output). The installer sets the global `core.hooksPath` and stops if it already points somewhere else. Every file is written through a temp file and renamed, so a failed install keeps the old hooks. The hook runs the Node the installer resolved (`scripts/lib/resolve-node.sh`, recorded in `node-path`).

- A clone with its own local `core.hooksPath` (husky, `.githooks`) skips the global hook. The installer lists those clones. For a public one, and for a private one too (the address list), add `node ~/.claude/git-hooks/public-push-guard.mjs "$@"` to its own pre-push hook.
- `git push --no-verify` skips every git hook. Its deny entry goes in `control/claude-home/settings.json` in `gorfednet/ops`.
- Tests: `test/publicPushGuard.test.mjs` installs the hook into a throwaway HOME and pushes to a local bare repository through an insteadOf rewrite of a fake github.com URL. The values it plants are invented and built at run time.

## desk-event.py (plan row 1.56)

A hook on `Stop`, `StopFailure`, `Notification` and `PermissionRequest`. It appends one JSON line to `~/.desk/events.jsonl`, so a control session reads one file instead of polling terminal screens.

- Line: `{"session","cwd","event","kind","at","ts"}` (`ts` is epoch seconds), plus `background_tasks` or `session_crons` (a count) on a `Stop` that arrives with background tasks or scheduled wakes pending (a pause, not a finish; both are documented `Stop` input fields; a reader treats an absent one as no information), plus `permission_mode` on a `PermissionRequest`, plus a `message` (first 200 characters) on a `Notification`. `event` is `turn-ended` (a `Stop`, or a `StopFailure` with `kind` `StopFailure`) or `waiting-on-prompt` (`kind` `permission_request`, `permission_prompt`, `elicitation_dialog`, `elicitation_url_dialog` or `agent_needs_input`). `at` is Toronto time with its EST or EDT label, from the system zone database.
- A print-mode run (`claude -p`) that has a `DESK_SESSION_NAME` writes no `turn-ended` line (row 1.726): one nested in a named session inherits the name, so its turn end woke the control session. The hook skips only on a set name and `CLAUDE_CODE_ENTRYPOINT` exactly `sdk-cli`; a missing or any other value writes the line. A run with no name (a job runner's, or one nested in an unnamed session) writes under its own id. The variable isn't documented and nothing documented tells print mode apart. Seen on 2.1.358: a nested `-p` run under a `cli` parent carried `sdk-cli`; no other parent value was tried, nor an interactive session started with `sdk-cli` already set (if it kept it, its turn ends would be lost). Prompts are written as before. A call a nested run is denied still writes a `permission_request` under the parent's name, with no turn end of its own after it any more, so until the parent's next line the waker can wake on it at once and the parked alarm can page after 20 minutes. The readers have to discount it.
- `session` is `DESK_SESSION_NAME` when the starter set it (`desk-start` does), else the session id. The hook input has no session name on these events.
- `PermissionRequest` fires when the dialog opens. `Notification` `permission_prompt` follows about 6 seconds later, so a prompt can appear twice. Readers take the first. On a `PermissionRequest` line, tool input and tool name are never copied (a test plants a command and checks the whole line). The `Notification` `message` is copied as it comes, cut at 200 characters: it can name the tool ("Claude needs your permission to use Bash") or carry text an MCP server sent, so treat `events.jsonl` as holding tool names.
- `PermissionRequest` also fires when a call that can't prompt is auto-denied. The hook input has no field that tells that apart from a real dialog (`permission_mode` is recorded as the only hint, and it can't settle it). A real dialog is the one followed, about 6 seconds later, by a `permission_prompt` line from the same session. A `permission_request` with no such line and a later event of another kind was not a dialog.
- It only writes that line. It prints nothing, exits 0 on any error and changes no tool call.
- Docs it rests on (code.claude.com/docs/en/hooks): Stop "runs when the main Claude Code agent has finished responding", API errors fire `StopFailure`. Notification exit code and stderr are ignored. `permission_prompt` fires "about six seconds after Claude asks for permission". `PermissionRequest` ignores exit 2.
- Dialogs with no event: folder trust (hooks wait until it's accepted) and the autocompact size dialog. A read outside the working directory is a permission prompt, so it does report.
- Limits: nothing marks a prompt answered (the next `turn-ended` or later line from that session does), a user interrupt fires no `Stop`, a session started from another session's shell inherits `DESK_SESSION_NAME`, and the file has no rotation yet.
- Settings entry: `desk-event.settings.json`, merged into the `hooks` block of `~/.claude/settings.json`. Install the file the same way as gh-poll-guard.py.
- Tests: `test/deskEvent.test.mjs`.

## desk-reminders.py (plan row 1.263)

A hook on `UserPromptSubmit` and `SessionStart`. In the Desk session only, it prints the owner's open items as additional context when they change, so Desk opens its reply with what is waiting on him.

- Desk session: the input's `session_id` equals `session` in `~/.desk/desk-session.json`. A missing, unreadable or non-matching file prints nothing.
- Items: the `- [ ]` lines under `YOU:` in the Desk checklist (`control/desk/checklist.md` on the `desk-log` worktree of the private ops repository), up to the first blank line, in file order. At most 8, each cut to 300 characters (a cut line ends with an ellipsis), then a last line `+N more in the checklist` when more are open, under the line `Owner open items (open the reply with these):`. Ticked `- [x]` lines never print. Nothing open prints nothing.
- Prints on change (plan row 1.471, cut 7): on `UserPromptSubmit` the items print only when they differ from the last ones recorded for that session in `~/.desk/desk-reminders-last.json`. `SessionStart` (new, resumed or compacted) always prints. A missing or unreadable record prints. Every Desk run records the current items, an empty list included, so items that close and reopen print again.
- Never blocks, never changes a tool call, always exits 0. No network, no `gh`, no model call.
- Install: copy the file to `~/.claude/hooks/desk-reminders.py` and merge `desk-reminders.settings.json` into the `hooks` block of `~/.claude/settings.json`, through an ops PR under `control/claude-home/`.
- Test overrides: `DESK_SESSION_FILE`, `DESK_CHECKLIST_FILE`, `DESK_REMINDERS_STATE_FILE`.
- Limit: the hook is silent until the successor Desk arms `desk-waker --wait`, which writes `desk-session.json`. A stale file keeps feeding the retired Desk until then.
- Tests: `test/deskReminders.test.mjs`. The truncation, line-cut and session-match tests were watched failing against a broken hook.

## desk-message-guard.py (plan row 1.62)

A `PreToolUse` hook on the session-message tools. It refuses a message to Desk from a turn the owner didn't start. The refusal tells the session to put the result in the PR's `## Next` and end the turn.

- Why: every message to Desk starts a turn that re-reads its whole context. Turns the owner didn't start cost Desk 1,270M processed tokens in the week of 13 to 19 November 2026, 46% of its total. On 20 November 33 of its 170 turns were messages from other sessions. The rule already sent results to `## Next`. Nothing enforced it.
- Tools read: `SendMessage`, `send_message` and any `mcp__*__send_message`. No other tool is read.
- The target is every top-level string in the call, or list of strings, except the message's own text (`message`, `summary`, `body`, `subject` and the like).
- A target is Desk when it's a title that starts `Active Remote Control [Desk`, with no letter, digit, hyphen or underscore straight after. `[Desk (28 Nov)]` is Desk. `[Desktop sync]` and `[Desk2]` aren't. The match is at the start and case-sensitive.
- A target is also Desk when it's an app session id (`local_…`) whose record carries that title. The desktop app keeps 1 record a session under `~/Library/Application Support/Claude/claude-code-sessions/`, with `title`, `sessionId` and `cliSessionId`. That store isn't documented, so a release can move it. Then a send by id passes and a send by title is still refused.
- An id listed in `~/.desk/context-cap-exempt` is Desk too, as a target and as a sender. It's the file `context-cap.py` reads.
- Desk's own sends pass, so a handover to its successor works. The sender is Desk when its id is in that file, or when the record whose `cliSessionId` is the hook's `session_id` carries the Desk title. `Retiring Desk` counts as a sender too: `/desk-rotate` gives the outgoing Desk that name while it finishes the handover. `Retired Desk` doesn't. That file doesn't exist until `context-cap.py`'s install writes it, so today the records decide.
- The owner's turn passes. The hook reads the newest prompt in the transcript: a main-chain `user` line with an `origin`, a `promptSource` or a `turnOrigin`. `origin.kind` `human` is the owner, typed at the Mac or sent from another device.
- A session's first prompt never counts as the owner's turn. It's the session's brief. A brief typed into a new session records as `human` whoever typed it, and 151 of the 1,408 `human` prompts measured were first prompts. So a session he opens with "tell Desk X" is refused once, and the message says a later turn of his passes.
- A scheduled task's turn passes (`origin.subkind` `scheduled-trigger`). The Desk timer and the owner's reminders are scheduled-task sessions, and each exists to send Desk 1 message. A session's own scheduled wake has no such origin and is refused.
- Refused: a turn started by a background-task notice, by another session's message, by a starter session's brief (`turnOrigin` `host_synthetic`) or by the session's own scheduled wake. A subagent's send is held like its session's.
- Only those shapes are refused. They were measured over 400 transcripts on 28 November 2026. A turn start of any other shape passes, so a renamed field stops the guard and never the Desk timer or the owner.
- Each refusal appends 1 line to `~/.desk/desk-message-guard.jsonl`: `ts`, `tool` and `start` (what began the turn). It holds no id and no message text. That count is the row's measure.
- Known false refusals. A notice or another session's message that lands in the middle of his turn becomes the newest prompt (13 of 1,571 notices and 102 of 712 session messages landed mid-turn). His answer to a question dialog inside a turn he didn't start isn't a prompt. A reply to a question Desk itself sent is another session's message. A scheduled task that waits on a background job before it sends is woken by a notice. Each gets the refusal and its `## Next` route.
- It fails open. Bad input, another event, no string target, a missing or unreadable transcript, a transcript with no prompt in it, a missing or corrupt session record, an internal error and a 4-second alarm all let the call run.
- A refusal is exit 2 with the reason on stderr, the only non-zero exit. The settings command starts with `[ -r ~/.claude/hooks/desk-message-guard.py ] || exit 0`, because `python3` also exits 2 on a missing script.
- Install: copy this file at origin/main to `~/.claude/hooks/`, the same way as gh-poll-guard.py. Then merge `desk-message-guard.settings.json` into the `hooks` block of `~/.claude/settings.json`. Settings before the file lets every call through.
- Tests: `test/deskMessageGuard.test.mjs`. Test overrides: `DESK_MESSAGE_GUARD_SESSIONS_DIR`, `DESK_MESSAGE_GUARD_DESK_FILE`, `DESK_MESSAGE_GUARD_LOG`.
- Not covered: a message typed into a session's terminal from a shell (`hc send`), a session in a cloud or on another machine, and a Desk whose title was changed. Text typed into a session by `hc send` records as his, so that session's next send to Desk passes. So does any send in a turn he started, whatever he asked for, and a scheduled task a session creates to do the sending. A target nested inside an object isn't read. A transcript that restarts in a new file makes the owner's next message read as a first prompt, and it's refused once.

## start-session-gate.py (plan rows 1.322 and 1.424)

A `PreToolUse` hook on `start_session` (and any `mcp__*__start_session`). It runs 2 checks on the call's `prompt`, the same 2 that `desk-start` runs: `brief-tier` (row 1.424), then the row gate (row 1.322). Desk's `start_session` skipped both: on 5 December 2026 six sessions started on finished rows, and on 11 December a sweep ran on Opus.

- Both helpers sit beside the real `desk-start` script: the hook follows the `~/.local/bin/desk-start` link and takes its siblings `brief-tier` and `row-gate`. Neither is on `PATH`.
- The prompt is written to a temporary file with a random name, since the gate also reads row ids from a brief's file name. Line ends of any kind (`\r`, U+2028) are folded first, as the helpers' own readers do, and a leading byte-order mark is dropped.
- **Tier, fail closed.** It runs when the prompt is shaped like a brief. Outside closed fenced code (CommonMark fences; an unclosed fence hides nothing), that is a `# ` title or a `## Brief:` title, or a line that starts `Model:` or `Work:`, with list, quote or bold marks allowed before or around the label. A row named in a form the gate reads counts too. It runs `brief-tier <file> --model <m>`. The model is the call's `model` field, else the caller's own model from the newest main-thread assistant entry in its transcript (a start with no `model` inherits it; a subagent's entry and `<synthetic>` are skipped, and an id brief-tier doesn't know reads as above Sonnet), else `""`, which brief-tier also reads as above Sonnet. A `Model:` line in the brief never decides it, because the session runs on the call's model. Exit 0 goes on to the row gate. Exit 65 refuses with brief-tier's line and the model the hook read. So do a missing `brief-tier`, a missing link, no `node`, a run past 10 seconds, any other exit, exit 65 with no line, a prompt over 1 MiB, an internal error, exit or signal once the check has begun, and the hook's own time running out during it.
- **Row gate, fail open.** It runs only when the prompt names a row outright: a `# Brief:` title, a `Row:` or `Plan row:` line, or a queue marker. A row id in prose doesn't count. Exit 0 starts the session. Exit 65 with a line refuses with that line. The gate also refuses when every PR a row lists has merged, and when its fetch of the plan fails, so an offline start with a row id is refused with a fetch error. A missing gate, a gate that times out (25 seconds, less what the tier check used), any other exit code, exit 65 with no line and any internal error let the start run: `desk-start` still gates the scripted route.
- A prompt with none of these shapes is everyday work and passes with neither check run.
- `start_session` has no override. A meant start goes through `desk-start <brief>` (`--allow-done` for the row gate), which runs the same tier check.
- Known false refusals. On every model: a line outside a fence that starts `Work:` (or `- Work:`, `**Work:**`) with prose or an empty value after it (`Work: rebase on main and fix the failing spec`), and an unfenced YAML `work:` key; a quoted sweep brief, such as a draft pasted for review. On Opus or Fable (the field or the caller's model), with no `Work:` line: a `# ` heading outside a fence (`# Context`, an unfenced `# rebuild the manifest` shell comment); a line that starts `Model:` (`Model: opus keeps timing out on the review job`), and unfenced frontmatter with a `model:` key. A Sonnet caller is read as `""` and refused the same way when the call has no `model` field and its transcript is missing, has no assistant entry yet, or holds over 2 MiB after its newest one. A `model` value such as `default` or `inherit` reads as above Sonnet. A Sonnet caller that passes `model: opus` is read as Opus, though `start_session` may cap it at Sonnet. With no `node` on the hook's `PATH`, every brief-shaped start is refused, row briefs included.
- A refusal is exit 2 with the reason on stderr. The settings command starts with `[ -r ~/.claude/hooks/start-session-gate.py ] || exit 0`, because `python3` also exits 2 on a missing script.
- Install: copy this file at origin/main to `~/.claude/hooks/`, the same way as gh-poll-guard.py. Then merge `start-session-gate.settings.json` into the `hooks` block of `~/.claude/settings.json`. Settings before the file lets every start through.
- Tests: `test/startSessionGate.test.mjs`, with a stand-in gate and a stand-in `brief-tier` on brief-tier's contract. Test overrides: `START_SESSION_GATE_BIN`, `START_SESSION_TIER_BIN`, `START_SESSION_GATE_LINK`.
- Not covered: a start that goes another way than the `start_session` tool; a sweep asked in prose with no brief shape (`resume the paused PRs in the docs repo`); a brief passed by path (`Read control/briefs/<name>.md and carry it out`), since the hook reads only the prompt; a brief whose only title sits inside a closed code fence; a row id in prose; a `model` value that names a cheap model but which `start_session` rejects and replaces with the caller's; a caller whose model changed after its newest assistant entry was written. The test overrides are read from the hook's environment, so a session that sets `START_SESSION_TIER_BIN` to a script that exits 0 switches the tier check off.
