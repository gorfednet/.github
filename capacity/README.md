# Capacity check (plan row 1.9)

A LaunchAgent (`net.gorfed.capacity`, every 15 minutes) that makes local reads, plus the pool check's GitHub reads with the `gh` token, and writes `~/.desk/capacity.json`. Desk reads it first on every pass and fills free slots from the plan. It carries `limits`, the one home of Desk's numbers: the disk floor `minDiskGb` (row 1.660), its ceilings `maxWorking`, `maxBuilders`, `atMacCeiling` and `perPassStarts` (row 1.300), and its token points (row 1.355): `deskRotateTokens` (rotate on a turn of any kind past it), `deskLeavingTokens` (rotate on a "leaving the Mac" turn past it) and `deskHoldTokens` (where `context-cap.py` holds Desk's new work). Change a number in `THRESHOLDS` here and nowhere else: the tests compare with `THRESHOLDS`, so it's a 1-line change, live at the first run after `install.sh`. Every other reader (desk-pass, the dispatcher, the hook, the Desk brief, rules and skills) names the key, never the number.

| State | Rule | Free slots |
|-------|------|-----------|
| `headroom` | 1-minute load under 0.7 x cores, at least 4 GB of memory and 15 GB of disk free, fewer than `maxWorking` working sessions | `maxWorking` minus working, capped at `maxBuilders` |
| `hold` on disk | under 15 GB of disk free, or free disk unread (`reason` says which). It comes before every other rule | 0 |
| `hold` | load over cores, or under 4 GB of memory free (`reason` names the figure) | 0 |
| during a backup | CPU idle under 40% or under 4 GB of memory free is `hold`; load is ignored. Otherwise `headroom` if fewer than `maxWorking` sessions are working | as `headroom` |
| `hold` on usage | weekly usage at the hold line or over: 90, or the owner's weekly target (`reason` says so) | 0 |
| `steady` | anything between | 0 |

Inputs: `os.loadavg()` against `sysctl -n hw.ncpu`; free plus inactive pages from `vm_stat` (`freeGb`, memory); free space of the home volume from `statfs`, blocks open to a user x block size (`diskFreeGb`, `null` when unread); working sessions = non-archived files under the Claude app's `claude-code-sessions` store with `lastActivityAt` in the last 10 minutes (the store has no explicit running flag, so this is a proxy), plus Herdr sessions: Claude Code terminals with status `working` in `~/.local/bin/hc ls` (absolute path, since launchd's PATH lacks it). If either count can't be read, `working` is `null` and the state is at most `steady`.

CPU idle (read only while a backup runs) is the median of 5 `top` samples taken 5 seconds apart, after dropping the first (it covers the time since boot). One spike can't set `hold` (2 December 2026: one 2-second sample read 9.4% idle at load 41.8, the next five read 71 to 83%). Any unreadable sample, or fewer than 3 samples, is unknown (`idlePct: null`), so the load rule applies. Thresholds are unchanged.

Backups: Time Machine (`tmutil status` shows `Running = 1`) and Backblaze (a `bztransmit` process) make the load average count their disk waits, so while either runs the CPU idle figure (the median described above) replaces the load test. This is the rule of ops `builder-ok`. If the backup or the idle figure can't be read, the load rule applies. `capacity.json` carries `backup` and `idlePct`. After a change here, rerun `capacity/install.sh`.

Pool queue: set `CAPACITY_QUEUE_CMD` to a command that prints one number (one cached read of the pool, never per repo). Unset, `poolQueue` is `null` and the message says "unknown queued". Weekly usage is `usage.pct` in `~/.herdr-jobs/state.json`, the file `scripts/lib/usageAlert.mjs` reads. At the hold line (90, or the owner's target below) or over the state is `hold`. A missing or unreadable file, or a value that isn't a number from 0 to 1000, leaves the usual rules (except under a raised target, below) and records `weeklyUsage: null` with `weeklyUsageReason`. A reading's age comes from `usage.at` (epoch ms or ISO text) alone, never the file's mtime, which the reconciler rewrites on every job change. With no usable `usage.at` the reason is `no-timestamp`; more than 5 minutes in the future is `future-dated`. Usage only rises within a week, so a reading at or over the hold line taken after the most recent Friday 05:00 America/Toronto reset (from the time-zone database) stays valid at any age, because Herdr skips refreshes while its hold file exists. A reading under the hold line is `stale` after `USAGE_MAX_AGE_MS` (2 hours; 45 minutes, `RAISED_USAGE_MAX_AGE_MS`, while the line is above 90), and a reading over the line from before the reset is `stale` too, so it can't hold starts after the weekly reset. When Herdr's refresh fails it writes `usage.pct: null`; the check then keeps the last valid reading from `capacity.json` (`weeklyUsage`, `weeklyUsageAt`, reason `kept: ...`) instead of reading headroom. `weeklyUsageLast` (`{pct, at}`) is the newest reading since the last reset, whether or not it still counts, so a reading that expired under a raised target holds again when the line drops to it or under it. It lives through failed runs, and the weekly reset clears it. The hold pushes "hold: weekly usage at N%, ..." once, like any other hold: pushes follow the state, so an overload hold that begins or ends during a usage hold (still `hold`) pushes nothing more.

ntfy topic `ops-report` (token from `~/.ship-bot/ntfy.token`) gets "headroom for N, M queued", "hold: <reason>" or, for a load or CPU hold, "overloaded, hold" only when the state changes. The low-disk page is apart from it (below). A change into `steady` pushes nothing.

## Free disk (row 1.660)

On 23 December 2026 free disk fell from 8.8 GB to 0.1 GB in 9 minutes while a runaway test wrote its log, and nothing held. There are 2 floors in `THRESHOLDS`: `minDiskGb` (15) holds starts, and `pageDiskGb` (8) pages the owner. That fall used 8.7 GB: 15 leaves room for one like it, and under 8 one like it fills the disk.

The state push goes out only on a change of state, so a Mac already holding on load would never say the disk is low. The page has its own memo, `diskLowPushed`: true from the delivered "disk low" line until the delivered "disk back" one. A failed run keeps it.

| Free disk | `diskLowPushed` before | Sent | After, delivered | After, refused |
|-----------|------------------------|------|------------------|----------------|
| 15 GB or over | false | nothing | false | |
| 15 GB or over | true | `disk back: N GB free` | false | true, sent again next run |
| 8 to under 15 GB (`hold`) | false or true | nothing | unchanged | |
| under 8 GB (`hold`) | false | `disk low: N GB free, under 8 GB; starts are held` | true | false, sent again next run if still under 8 GB |
| under 8 GB (`hold`) | true | nothing | true | |
| unread (`hold`) | false or true | nothing | unchanged | |

Both lines go to the box's ntfy and the off-box one, and either delivering counts. When the state changes in the same run, its own "hold: N GB of disk free, under 15 GB" goes out too.

Two limits. The job runs every 15 minutes, longer than those 9, so a fast fall can fill the disk between 2 runs: `builder-ok` reading the disk live is part 2 of the row, in ops. And a run that fails before it reads the disk (`sysctl` or `vm_stat`) sends no page: it records `unknown`, which stops starts, and pings the dead-man service as failed.

### A record that can't be written (row 1.732)

On a disk with no room for `capacity.json` the page still goes out, because it is sent before the write, but nothing that run delivered is remembered, so the page, and any other line due that run, repeats each run until there is room. A `disk low` first delivered in such a run has no memo: if the disk is back over 15 GB before a write works, `disk back` isn't sent.

No old reading stays in `capacity.json` either. The dispatcher takes load, memory and disk live, but usage, session counts and limits from this file, so an old `hold` or `steady` would feed it old ones.

| Old `capacity.json` | Failed run, write works | Failed run, write fails | Next good run after the failed write |
|---------------------|-------------------------|-------------------------|--------------------------------------|
| `headroom`, `hold` or `steady` | `unknown`, memos carried | renamed to `capacity.json.kept` (removed if the rename fails) | as if the file were there (after a failed rename: as for unreadable) |
| `unknown` | `unknown`, memos carried | stays, with its old usage and limits | as usual |
| missing | `unknown` | stays missing | reads `.kept` if there is one, else as a first run |
| unreadable | `unknown` | removed | reads `.kept` if there is one, else as a first run |

Only `capacity.mjs` reads `capacity.json.kept`, and only when `capacity.json` doesn't read, so what the owner was told before the failing run, and the last usage reading, survive. The next record written deletes it. A leftover `capacity.json.tmp` is never read. A first run has no memos: it says `headroom for N, ...` or `hold: <reason>` again, the usage line again unless it is the plain default (a target whose `limits.json` was removed meanwhile isn't told), `disk low` again if still under 8 GB (`disk back` isn't sent) and any pool line again.

A missing file is unknown to every reader. `context-cap.py` then holds Desk at its 200,000-token cap in place of `limits.deskHoldTokens`, and its message says to reinstall capacity: check free disk first. If the old file can't be renamed or removed, it counts until it is 30 minutes old.

## Pool liveness (`pool` in capacity.json, owner 20 November 2026)

The self-hosted pool serves each repository through its `HEAVY_RUNS_ON` variable, and the supervisor writes `HEAVY_RUNNER_HEARTBEAT` (unix seconds) on each served repository every 300 s. Each run reads the repository list once, paged and never committed: the token owner's own repositories (`GET /user/repos?affiliation=owner&per_page=100`, the account is a user, and `/orgs/<name>/repos` answers 404 for one), or an organization's (`GET /orgs/<org>/repos?type=all&per_page=100`) when `CAPACITY_POOL_ORG` names one. Archived repositories are skipped. Per repository:

- `GET /repos/<r>/actions/variables/HEAVY_RUNNER_HEARTBEAT`: a 404 means not a pool repository, skipped. A heartbeat older than 15 minutes means not served.
- `GET /repos/<r>/actions/runs?status=queued&per_page=20` (pool repositories only), then each run's jobs (`filter=latest`): the oldest queued job that asks for a `self-hosted` runner, aged from the job's own `created_at` (a re-run's new attempt, not the run's first), older than 15 minutes means queued with no runner.
- `GET /repos/<r>/actions/runs?status=in_progress&per_page=20`, then `GET /repos/<r>/actions/runs/<id>/jobs?filter=latest&per_page=100` for each: a job still `queued` over 15 minutes inside a run that has started (a run is in progress as soon as one job runs) also counts as queued.

A read that fails in transport is tried once more before it counts as failed, so one stalled connection among the reads doesn't raise `pool check failed`. A 404 on a run or job list, or a 200 without its `workflow_runs` or `jobs` list, is a failed read, not an empty queue. A heartbeat dated more than a minute in the future counts as stale. Only a queued job that asks for a self-hosted runner counts toward the wait. Pool lines go out on both paths, the box's ntfy and the off-box one (the public topic gets counts and a fixed reason only, such as `pool queue: 2 repositories, longest 41 min` and `pool check failed: 2 read(s) failed`, never a repository name), and `lastPushedKey` moves only when one delivered.

| `pool.state` | Rule |
|--------------|------|
| `ok` | at least one heartbeat is fresh and nothing has queued past 15 minutes |
| `down` | every heartbeat is stale |
| `queued` | a queued run or job has waited over 15 minutes in a repository with no job running on a self-hosted runner (`queued` lists `{repo, minutes}`, the longest wait per repository). A wait behind the repository's own running CI is normal on a healthy pool: it is recorded as `behind` and is no alert |
| `unknown` | any read failed, the repository list failed, or no repository has a heartbeat. Never `ok` |

Every read sends `If-None-Match` from `~/.desk/capacity-etags.json` (beside capacity.json, pruned to the URLs of the last run), and a 304 is free. The heartbeat value changes every 300 s, so each run's heartbeat read per pool repository is a full, counted one: with 4 runs an hour that is about 96 counted reads an hour across the pool for heartbeats alone. Each 404 (the repositories that are not pool repositories, one heartbeat read each) is counted too, which brings an idle hour to about 130. The list, the run lists and the job lists are mostly 304s. The token is `GH_TOKEN`, else `gh auth token` (`install.sh` finds `gh` with `command -v` when it installs and puts its folder first on the plist PATH, and refuses to install without one; `/opt/homebrew/bin/gh` and `/usr/local/bin/gh` are still tried as a fallback). A missing token makes the state `unknown`.

One ntfy line on each change of state or of the set of queued repositories, so a storm is one message and minutes moving alone is no change: `pool down: no heartbeat for 23 min` (the newest heartbeat's age), `pool queue: <repo> 41 min, <repo> 18 min`, `pool check failed: <reason>`, and `pool back` when it returns to `ok`. `pool queue` goes out at most once an hour (`pool.lastQueuePushAt`): a change inside the hour is recorded and not sent, and the gap resets when the pool is `ok`, so a queue that clears and returns pushes at once. `pool down` and `pool check failed` pushes on every change, but only from the second unknown run in a row (one failed check says nothing, and doesn't reset the hour for `pool queue`). A first `ok` says nothing. `pool.lastPushedKey` remembers what was last delivered, so a failed push is retried. The pool check never fails the run and is bounded: up to 6 repositories are read at once, every read stops at a 120 s deadline (the state is then `unknown`, reason `pool check deadline passed`), and `run()` stops waiting for the whole check at 150 s, so `capacity.json` and the dead-man ping are never held back by a stalled GitHub. `install.sh` copies `pool.mjs` beside `capacity.mjs`.

Install: `capacity/install.sh` (runs the tests first), from the gates-main worktree only. The script refuses any other checkout, because a copy installed from a working checkout drifts behind main (13 November 2026: 3 commits behind). fleet-status's "Installed tools behind main" row reports a stale copy. Remove: `capacity/install.sh --uninstall`. Tests: `capacity/check.sh`.

Failure handling: if a run throws, it writes `state: "unknown"` with an `error` and exits 1 (when that can't be written either, it leaves no old reading in `capacity.json`: see "Free disk"). If the session store is missing or empty, `working` is `null` and the state is at most `steady`. Desk treats a missing file, `unknown`, or `at` older than 30 minutes as unknown. A push is retried each run until it succeeds (`lastPushedState`). The installed plist sets no `CAPACITY_QUEUE_CMD`; add it to the plist's EnvironmentVariables by hand and note that re-running `install.sh` overwrites it. This job is a standing automation; the owner asked for the scheduled check on 13 November 2026.

## Owner weekly usage target (row 1.576)

`limits.holdUsagePct` is the hold line `classify` uses: 90 by default. The owner moves it, up or down, for one week with one file, `~/.desk/limits.json` (chosen because `~/.desk/` already holds `capacity.json` and the other Desk-local state; no other local config is read by capacity):

```json
{ "holdUsagePct": 97, "until": "2026-12-25T10:00:00Z" }
```

Write it to a temporary file in the same folder, then rename it over `limits.json`, so a run never reads half a file. Half a file isn't valid JSON: the line would drop to 90 for that run and push twice.

```sh
printf '%s\n' '{ "holdUsagePct": 97, "until": "2026-12-25T10:00:00Z" }' > ~/.desk/limits.json.tmp && mv ~/.desk/limits.json.tmp ~/.desk/limits.json
```

It applies only while now is before `until`. `until` is required: a file without one keeps 90 (`default: override has no until`). It is capped at the first Friday 05:00 America/Toronto refill after the file was written (the file's mtime; from the time-zone database, no fixed offset), so a target never rolls into the next week. Re-saving or touching the file counts as writing it and moves that cap, so edit it only to set a target.

The reading's validity uses the same line. While the line is above 90 (Herdr's readings come 32 to 36 minutes apart, so 45 minutes covers one cycle):

| Newest reading since the reset | State |
|--------------------------------|-------|
| at or over the line, any age | `hold` |
| under the line, up to 45 minutes old | the machine's own rules |
| under the line, older, at 90 or over | `hold` (`reason`: weekly usage was N% at the last reading, too old for the target) |
| under the line, under 90, 45 minutes to 2 hours old | the machine's own rules, as under the default line |
| under 90 and over 2 hours old, none this week, or no usage source | `hold` (`reason`: weekly usage unknown while the target is N%) |

One failed probe is enough to pass the 45 minutes: Herdr keeps it for 30 more, so at 90 or over the state can be `hold` for about 25 minutes until the next good reading.

One ntfy line goes out when the line, its source or its end changes: a target starts, lapses, is removed or can't be read. It reads like `weekly usage line: 97% (override file) until Fri 25 Dec, 05:00 ET`. `lastPushedHold` holds the last one ntfy accepted. A refused push is sent again at the next run, and a failed run in between says nothing.

A failed run records `holdUsagePctSource: default: failed run`. Expired, unreadable, not valid JSON, `holdUsagePct` not a number from 50 to 100, no `until` or an unreadable one, or a file dated in the future: the line stays 90 and `limits.holdUsagePctSource` says why (`default: ...`). A missing file is `default: no override file`. Any error keeps 90, never a higher line. While an override applies, `limits.holdUsagePctSource` is `override file` and `limits.holdUsagePctUntil` is its ISO end; otherwise that is `null`. `desk-pass` shows both on its CAPACITY line (ops part 2 of 2).
