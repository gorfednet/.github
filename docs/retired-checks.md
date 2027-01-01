# Retired checks

A check taken out on purpose is a recorded decision, not a weakening
(`~/.claude/rules/shipping.md`, "When CI is red"). Each entry says what the
check caught, why it went, and what still catches that class. Newest first.

## 2027-01-01: the gate's "vendored pin check is missing" error (plan row 1.824)

**One branch removed.** The shared gate's pin step no longer looks for the caller's vendored `check-actions-pinned.mjs`.

**What it caught:** a caller whose kit manifest listed the check while the file was gone.

**Why it went:** the step now runs this repository's check for every caller, so the vendored file decides nothing.

**What catches that class now:** the step itself, and the caller's kit drift check for a missing kit file.

## 2027-01-01: the AI-use trailer gate no longer fails an empty range (plan row 1.786)

**One guarantee narrowed.** `scripts/gates/check-ai-use-trailers.mjs` exits 0 on a range it read that holds no commit to check: none of the branch's own, or only ones committed before `--since`.

**What it caught:** a miswired caller whose head is already in its base, and a branch whose commits are all dated before the cutoff.

**Why it went:** it was red on branches with nothing wrong in them.

**What catches that class now:** a ref that names no commit, and a shallow checkout, still fail. Nothing catches a caller that passes the wrong but valid refs; the shared workflow takes both from the pull request event, and the log says "nothing to check".

## 2026-12-26: the list of refused mail addresses (plan row 1.754)

**One rule removed.** `private-address` in `scripts/privacy-guard.mjs`, with the push hook's `--add-address`, `--none-listed` and `--reset`, the hashed list beside the installed hook, the `PRIVATE_ADDRESSES` variable, and their tests.

**What it caught:** an address on the list, in any repository. The list was never filled, so it never refused anything.

**Why it went:** it needed a secret and protected only what was on it. The owner chose a list of approved addresses.

**What catches that class now:** the `email` rule, which refuses every address nobody approved, in files, paths, messages, refs, tags and author lines, for public and private repositories. The private half only reports until its list says `private refuse`. On a private repository it doesn't read what the old rule would have: files git calls binary, lockfiles and vendored folders. On neither does it read quoted-printable, or an address with a file extension after an ending outside `MAIL_TLDS`. The old rule also ignored every exemption: a `commit <sha>` or `path <glob> *` allowlist line now clears an address like any other finding.

## 2026-12-22: no check that every fleet repository is in a project ranking (plan row 1.640)

**One check removed.** `test/planOfRecord.test.mjs` failed on a fleet repository that `docs/plan-ranking.json` didn't place. `scripts/plan-of-record.mjs` exited 1 on the same fault. The script, the ranking file and the test are deleted.

**What it caught:** a repository missing from the ranking, which would have left its backlog out of the ranked list.

**Why it went:** the owner retired the project order on 22 December 2026. The ranking went with it.

**What catches that class now:** nothing needs to. The inventory takes its repositories from `repoList`, the same list `fleet-status` reads.

## 2026-12-21: a failed Dependabot updater run no longer makes `main` red (plan row 1.601)

**Two scheduled reports narrowed.** `fleet-status` leaves GitHub's own updater runs (event `dynamic`, path `dynamic/dependabot/dependabot-updates`) out of `mainRed`, and `fleet-report` lists that workflow under "Not judged". Every other run on `main` still counts, a repository workflow named "Dependabot Updates" included.

**What it caught:** an updater job that failed, usually on upstream dependency state, filed by GitHub under the head of `main`.

**Why it went:** it called `main` red on 21 December 2026 with every check of the commit green.

**What catches that class now:** the "Dependency updates failing" line in `STATUS.md`, with the count and the repositories for the last 7 days.

## 2026-12-11: one roll-up exempt from "no hosted job for a private caller" (plan row 1.389)

**One guarantee narrowed.** `browser-compat.yml`'s `compat-success` job runs on `ubuntu-latest` for private callers too. Every other job in the shared workflows still has to carry the pool expression. `test/orgWorkflows.test.mjs` exempts this one job by name, and only while it has `permissions: {}`, a timeout of 5 minutes or less, no checkout, no secret and no caller command.

**What it caught:** a paid hosted job in a private repository (owner, 2026-11-20: free runners only), and with it a hosted job that could run caller code or hold a secret off the pool.

**Why it went:** the roll-up runs seconds of work after every browser has passed, but waited for a pool slot to do it: 12 and 33 minutes on 2 of 8 green private PR runs (7 Dec 2026). The fleet's runner rule allows roll-ups hosted (`docs/how-the-fleet-runs.md`), and other private repositories' roll-ups already run hosted. It bills 1 hosted minute a run, reruns and superseded runs included: 564 `pull_request` runs across the 6 private callers in the 30 days to 11 December 2026.

**What it costs when the Actions budget stops hosted runs:** this job can't start, so every private caller's required `browser-compat / compat-success` check fails or stays unfinished while `plan` and `compat` are green on the pool, and its pull requests wait, as private roll-ups elsewhere already do. Read the job's budget annotation before looking for another cause. Accepted on 11 December 2026 against the pool wait it removes. The recovery is a one-line revert of `runs-on` in this repository, which is public and runs free, so the revert merges during a stop.

**What catches that class now:** the exemption test fails on a secret, a checkout, a build command, token permissions, a long timeout, `continue-on-error`, a dropped `if: always()`, a `name:` or matrix that would rename the check, or a second hosted job (watched red, then green). The `HEAVY_RUNS_ON` refusal of hosted names is unchanged for every other job.

## 2026-12-11: the kit drift check's one-behind grace has no expiry date (plan row 1.391)

**One failure retired.** `check-kit-drift` no longer fails a kit one release behind after 2026-12-15. It warns and exits 0 on any date. Canary `drift-tolerance-never-expires` went with it.

**What it caught:** a vendored kit left one release behind past a fixed date. Nothing on record: every consumer that ran the online form was already failing on distance.

**Why it went:** a date is not something a pull request can change, so the day after it every online one-behind run would have gone red for no reason in the change (the 2026-10 right-sizing rule).

**What catches that class now:** distance. A kit more than one minor, or any major, behind still fails, and the scheduled fleet kit-lag report (`fleet-kit-versions`, `kitSummary`) names lagging copies. Canary `drift-calendar-fails-behind` puts a date test back and must be caught by the fake-clock tests in `kitDrift.test.mjs`.

## 2026-12-02: kit lag no longer fails the fleet-status run (plan row 1.218)

**One failure narrowed.** `fleet-kit-versions` no longer exits 1 for a readable gate pin or vendored copy more than one minor, or any major, behind canonical. It prints a `::warning title=Kit lag` line and exits 0.

**What it caught:** a vendored kit or pin over one minor behind. The last 5 scheduled runs (2 Dec 2026) were all red on it, and the report says red since 15 Nov.

**Why it went:** the standing red hid the run's last step, "Every repository was readable", and taught everyone to ignore the run (verification-floor rule 5 in spirit: a scheduled report belongs in a report).

**What catches that class now:** `kitSummary` in STATUS.md (unchanged) and a `Kit lag:` line in the ntfy digest (`kitLagLine`). A pin or copy ahead of canonical is not lag and still fails the step, as does an unreadable pin or version, as does a run that measured nothing, an unreadable repository ("Every repository was readable") and a failed publish. `test/fleetKit.test.mjs` runs a lagging fixture to a warning with exit 0 and an unreadable one to exit 1.

## 2026-12-02: kit check skips archived repositories (plan rows 1.198, 1.200)

**One guarantee narrowed.** `fleet-kit-versions` and `kitSummary` no longer measure a repository GitHub reports archived. `fleet-status.mjs` writes `archived: true` on its row, and a row with no flag still counts as live.

**What it caught:** a vendored kit or gate pin far behind canonical in a repository nobody can change.

**Why it went:** an archived repository is read-only, so the failure could never be fixed and stayed red.

**What catches that class now:** `kitSummary` prints "N archived, not checked", so the skip is visible in STATUS.md. An unarchived repository still fails as before. The redacted row of a private archived repository keeps the flag, and `test/fleetStatus.test.mjs` fails if either producer line drops it.

## 2026-11-20: hosted runs for the shared reviewer and the production healthcheck

**Two guarantees retired.** On 20 November 2026 the owner moved every paid CI job to local infrastructure. The same day the Actions budget began refusing every hosted job in private repositories.

**What they caught:**
- `claude-review.yml` ran hosted so the job holding the review token never ran on a self-hosted runner (owner decision, 19 October 2026).
- `production-healthcheck.yml` ran hosted so a dead pool host, which also serves the sites, still showed as a red health check rather than a job that never starts.

**Why they went:** the owner's instruction replaces the 19 October decision, and the budget stops both jobs anyway. He refined it the same day to allow free runners. So a public caller still runs both hosted; only private callers moved.

**What catches that class now:**
- The token, from a fork: the reviewer refuses a pull request whose head is a fork, on both triggers, so a fork's code never reaches the pool job that holds it. A failed read of the head repository fails the job. `test/claudeReview.test.mjs` covers both paths.
- The token, from a same-repository pull request or a dependency install: pool jobs run that code on the same hosts, so the pool's per-job isolation is what keeps it from the review job's token. The design and its residual risk are recorded privately (ops, `control/handoff/2026-11-21-pool-reviewer.md`) and sent to the owner. The review job also runs only after the fork check.
- A dead pool host: the capacity pool check (`capacity/pool.mjs`, run on a Mac off the pool) alerts on stale heartbeats and long queues. It merges first (.github 273) and is installed before this change merges.
- The outside vantage of `production-healthcheck.yml`: it ran hosted, so it saw the sites from the public internet. On the pool it sees them from the home network, so some outages aren't visible to it. The gap and its follow-up are tracked privately. Public callers keep the hosted run, which still has the outside view.

## 2026-11-17: vendored-kit version and missing-kit failures in fleet-status (plan row 2.9)

**One failure removed, one check added.** `fleet-kit-versions` used to fail only on the vendored `verification-kit/` copy a repository carries. It now also fails on the gate ref the repository's workflows pin, because that ref is the kit the gate runs. The vendored-copy failure stays. The `missing` failure is the one retired.

**What the removed failure caught:** the `missing` gap, a repository at tier 1 or above with no vendored kit at all.

**Why it went:** the shared gate runs the kit at the pinned ref, not the vendored copy, so a repository with no copy but a current pin was reported red for nothing.

**What stays:** a vendored copy far behind, ahead of or unreadable against the canonical kit still fails, in any repository that carries one. The gate no longer runs that copy, but `production-healthcheck.yml` still runs `verification-kit/bin/check-live-og-image.mjs` and `verification-kit/bin/assert-tests-executed.mjs` from the caller's checkout, so a stale copy is old code in the live monitor. The failure can go once that workflow runs the kit from its own checkout.

**What catches that class now:**
- A repository whose workflows call the gate fails when the pin is far behind, ahead of canonical, unreadable, or at mixed refs.
- A tier 1 or above repository with no gate caller and no vendored kit run fails as an error row (`kitFailures` turns a `none` pin at tier 1 or above into `error`).
- A call of a `pr-check-*` reusable workflow counts as a gate caller only when it passes a non-empty `verification-kit` at `@main`. Without that input the workflow skips its gate step, so the call is no caller and the row above applies (the old `missing` case). At any other ref the row fails as an error: the gate a pr-check workflow runs at that ref can't be read from the caller, and before the gate step existed it ran none.
- A repository that runs its own `verification-kit/bin` is reported as `vendored` and still fails on its copy's gap.
- `check-kit-drift` compares a vendored copy with its own manifest.

## 2026-11-16: two Node checks narrowed for the user-owned Node (plan row 3.20k)

**Narrowed, not dropped.** Both stay in force. Each now has one exception, written so a patch needs no sudo and no reinstall of the agents. The ledger line is in `ship-bot/INCIDENTS.md` (16 November 2026, plan row 3.20k).

**1. The private-folder refusal** (`scripts/lib/resolve-node.sh`, and `privateInterpreters` in `scripts/lib/installed-tools.mjs`).
- **What it caught:** a LaunchAgent running on another tool's Node, the 14 November class: ship-bot's agent ran Hermes Agent's `~/.hermes/node/bin/node` through the shell's `~/.local/bin/node` link, so archiving Hermes would have stopped the only merger.
- **Why it changed:** the Node the owner now wants lives in `~/.local/share/node/`, a dot-folder of home, so the blanket refusal would reject the very install it exists to make patchable.
- **What it allows:** one candidate, spelled exactly `~/.local/share/node/<major>/bin/node`, that resolves to a `v<version>` directory there. A stable link into any other tool, a dangling link, a damaged install with no `bin/node` and a `..` spelling all still refuse (tests in `ship-bot/test/resolve-node.test.mjs` and `test/installedTools.test.mjs`, each watched failing with the exception widened).
- **What catches that class now:** the same refusal for every other path, including `~/.local/bin/node` (it points into the same folder and is still refused), and the "Installed tools behind main" row on fleet-status, which flags any agent whose program resolves into a private folder other than that exact link.

**2. The "Node version" drift row** (`nodeVersionDrift` in `scripts/lib/installed-tools.mjs`).
- **What it caught:** an agent running a Node that `check.sh` never passed on, because the recorded `app.node-version` and the running version differed (16 November 2026, plan row 1.22a).
- **Why it changed:** every patch of the user-owned Node would make the row fire until the installers were rerun, which taught the owner to ignore it.
- **What it allows:** on the stable link only, a patch or minor at or above the recorded version, within the same major. A different major, a downgrade, any other program path or no record still fires.
- **What catches a patch or minor now:** `node-update.sh` runs the new `node --version` before and after the link swap and puts the old link back on failure. A Node that can't run ship-bot or capacity stops their heartbeats and healthchecks.io emails the owner (ship-bot period 2 min, grace 10 min, `docs/heartbeats.md`). `scripts/node-update.sh <major> --check` reads installed against latest. `app.node-version` stays at the version `check.sh` passed on and the next installer run refreshes it.

## 2026-11-15: per-PR rules drift on the `~/.claude` copy, Desk's brief and handoffs

**Moved, not dropped:** plan row 1.30 moved `docs/claude-home/` (rules, agents, skills), `docs/desk/brief.md` and `docs/handoff/` to the private ops repository, under `control/`. This repository's CI ran `check-rules-drift.mjs` on them per PR. It can't now: the files are gone, and ops has no CI beyond its reviewer.

**What it caught:** a retired tool or an off-roster model written into a rule, skill, agent brief or handoff.

**What still catches it:** `check-rules-drift.mjs --profile ops --root <ops clone>`. It's the same guard with an ops scope, and it fails closed on a missing brief or CLAUDE.md. The weekly lessons run executes it every Friday, ops REVIEW.md asks each `control/claude-home/` PR to show it exiting 0, and the ops reviewer reads every rule change. The CI step here still covers everything this repository carries.

## 2026-10-20: the nginx vhost record and `check-vhost-capture.mjs`

**Removed:** `infra/nginx/vhosts/` and `infra/nginx/CAPTURE.json` (a hashed copy
of dapyllil's live nginx `conf.d`), `scripts/check-vhost-capture.mjs`,
`test/vhostCapture.test.mjs`, the workflow step "The vhost record has not been
edited or gone stale", and the `check-machine-paths` waiver that existed only
for `CAPTURE.json`'s host path. `infra/nginx/README.md` now points at the new
record; `infra/nginx/proposed/` (the security-header proposal) stays.

**What it caught:** an edit to the copy made as though it deployed something
(the copy's hash no longer matched `CAPTURE.json`), and a copy left past its
dated re-capture. It could not compare the copy with the host, since a runner
has no route to it.

**Why it went:** the copy was a record, not the configuration, so it drifted
within a week: on 2026-10-16 `gorfed.net.conf` differed from the host and two
live files were missing, while the check stayed green because it hashed the
copy against itself (backlog `vhost-capture-drift-gorfed-work-and-assist`).
gorfednet/ops#13 (merged 2026-10-20) made the record something that deploys:
`hosts/dapyllil/webserver/conf.d/` holds all twelve live files plus
`00-error-cache-control.conf`, and `webserver-conf` there diffs the record
against the host, applies a change with `nginx -t`, a reload and a rollback,
and pulls a change made on the host. That is backlog
`vhost-record-should-be-the-source`. A public repository was also the wrong
place for the host's full configuration.

**What catches that class now:** `webserver-conf diff` in gorfednet/ops, which
compares the record with the host itself. That is what the dated hash stood in
for. 4thcltr.com's scheduled `check-live-headers.mjs` still compares that
site's served headers with its repository's vhost.

## 2026-11-18: the ship bot's release spacing and its unreadable release-time refusal

**Removed:** from `ship-bot/lib/deploy-plan.mjs`, two refusals on a `release`
pull request: the 6-day minimum between releases in one repository, with its
`Early release: <why>` exemption line, and the refusal when `lastReleasedAt` in
the state file could not be parsed. The `now` input and the `easternDay` helper
that only they used went with them. Recording the release time on deploy is
unchanged.

**What they caught:** a second release inside 6 days of the last one, unless
the body carried `Early release`; and a state file whose release time could not
be read, which the bot refused rather than guess a spacing from.

**Why they went:** on 18 November 2026 the owner moved releases from a weekly
rhythm to milestones. With no weekly rhythm, spacing has nothing to protect.
The unreadable-time refusal only guarded the spacing check.

**What catches that class now:** the milestone decision itself, which makes a
release a choice about what ships rather than a clock. A release still needs a
`## Release notes` section with a bullet saying what ships, a `Local gate:`
line, a `Smoke:` line, and a head that contains `main`. Ship-bot refuses one
without them. An `Early release:` line no longer counts as a release note.

## 2026-10-19: the ship bot's Bugbot gate

**Removed:** from `ship-bot/` (the merge bot on the owner's Mac), gate (d)'s
Bugbot half: running the kit's `bugbot-review-status.mjs`, the `bugbot run`
comment it posted once per unreviewed head, its wait timeout, its
usage-limit detection, and the filter that left Bugbot's check runs out of
the checks gate. The config keys `bugbot`, `scripts.bugbotReviewStatus`,
`bugbotGraceMinutes` and `bugbotWaitMinutes` went with it.

**What it caught:** a head Bugbot had not reviewed, or reviewed with
findings nobody had answered; the bot did not merge it. It also stopped a
Bugbot usage-limit error from reading as a wait nobody heard about.

**Why it went:** the owner retired Cursor and Bugbot on 2026-10-16. Every
repository then read `not-run`, so the gate either held every merge or
posted `bugbot run`, which nobody may comment any more. Its script came from
TowIt's dormant kit, and the entry below removes it from the kit.

**What catches that class now:** the same gate on the Claude reviewer. It
runs `review-status.mjs` (bindercurve.com `scripts/`) for the verdict on the
current head, merges on `clean`, or on `findings` once every thread the
reviewer opened is resolved or answered after its latest comment, and holds
a `not-run` head with one comment per head. It never asks for a review,
since shipping.md leaves whether a push needs one to a person. Renamed keys:
`claudeReview`, `scripts.reviewStatus`, `reviewGraceMinutes`; an old key is
refused with what replaced it. Check runs named for Bugbot are judged like
any other check.

## 2026-10-19: `bugbot-verdict.yml` and the kit's Bugbot status check

**Removed:** `.github/workflows/bugbot-verdict.yml`; from the kit (v0.46.0),
`bin/bugbot-review-status.mjs`, `lib/bugbotConclusion.mjs` and
`test/bugbotConclusion.test.mjs`; the canaries
`bugbot-neutral-read-as-skipped`, `bugbot-api-failure-reads-as-clean` and
`bugbot-timeout-reads-as-a-pass`; `.cursor/BUGBOT.md`.

**What it caught:** a Bugbot `NEUTRAL` check run, which the GitHub checks
panel prints in the same bucket as a clean pass, though Bugbot uses it for
*reviewed, and found things*. On 2026-09-08 that hid five findings across
three bindercurve.com pull requests (#177, #179, #182), and all three were
logged as never reviewed. It also failed closed when the review did not finish
or the API lookup failed, so neither could read as clean.

**Why it went:** the owner retired Cursor and Bugbot on 2026-10-16. With no
Bugbot check runs, the workflow could only answer `not-run`. A search of the
org on 2026-10-19 (`gh search code bugbot-verdict.yml --owner gorfednet`) found
no caller, and in the kit only this workflow called the status script.

**What catches that class now:** `review-status.mjs`, which ships with the
Claude reviewer (`claude-review.yml`, `REVIEW.md`). It reads the reviewer's
verdict on the current head as `clean`, `findings` or `not-run`, and is a
merge gate under `~/.claude/rules/shipping.md` and each adopting repository's
`AGENTS.md`. The unknown-flag canary that lived in the Bugbot status script
now mutates `assert-checks-started.mjs`, which has the same argument handling.

**Consumers:** each copy of the kit still holds the three files until its next
refresh. `check-kit-drift` reports a v0.45.0 copy as one minor behind (a
warning), and `refresh-kit.mjs` deletes files upstream no longer ships.
bindercurve.com's `src/lib/testing/bugbotConclusion.test.ts` imports the
vendored `lib/bugbotConclusion.mjs`, so that test goes in the same change as
its refresh.
