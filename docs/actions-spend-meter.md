# Hosted Actions spend meter

Replan row N6. Hosted Actions minutes have a monthly cap set by the owner. A budget stop would halt the hosted Claude reviewer, and so every merge. Until this meter nothing measured the spend.

## Where it runs, and why not here

This repository is public. Its `status.json`, `STATUS.md`, workflow logs, run annotations, branch history and Activity page are all world-readable, and each of them leaks something about a spend meter that runs in a public workflow: a figure, a band, or the time a threshold was crossed. Review rounds 3 to 6 on the first version (which published a state and an opaque memo from `fleet-status`) found a new leak after each fix, so the meter was taken out of every public output. A test pins that: it fails when a tracked file outside a short list names the meter, its fields, the billing endpoint or "Actions spend" in so many words. It can't catch a figure under a neutral name, so a review still has to.

It runs as a private job on the Mac (plan row 1.863): `scripts/actions-spend-meter.mjs`, LaunchAgent `net.gorfed.actions-spend`, at 00:25, 04:25, 08:25, 12:25, 16:25 and 20:25 local time, and once when it is loaded. A run makes one GitHub call, or two when the first answers 404: about 12 a day at most, out of 5,000 an hour.

| File in `~/.desk/actions-spend/` | What it is |
|---|---|
| `cap.json` | the monthly cap, `{ "capUsd": <number> }`, written by hand. Without it the meter reads unknown |
| `memo.json`, `memo.copy.json` | the memo, twice |
| `reading.json` | the last reading, or why there is none |

All are readable by the owner's account only. The log, `~/.desk/logs/actions-spend.log`, says what each run did and never a figure. Lines with figures go to the box's ntfy topic `ops-report` alone. The blind line and the "can't save" line go there, and to the off-box topic in a fixed wording with no figure or reason: `reading.json` has the reason. When a threshold line can't be delivered on the box, the off-box topic gets "a line could not be delivered on the box" each run until it is.

## Turning it on and off

- On, or to update it: `capacity/install-spend-meter.sh`, from the gates-main worktree. It runs the tests first.
- Off: `capacity/install-spend-meter.sh --uninstall`. The files above stay. Pause the `actions-spend` dead-man check too, or it reports the job as down.
- Try the alert: `node ~/.desk/actions-spend-app/scripts/actions-spend-meter.mjs --test-alert` sends one line marked TEST, from invented numbers, and leaves the real memo alone.
- Dead-man check: `docs/heartbeats.md`, job `actions-spend`. Until `~/.heartbeats/actions-spend.url` exists, a job that stops running tells nobody.

## What each run does

The memo is two private copies, each dated and replaced by rename. Every run writes both, and the next reads the newest good one. "Missing" = neither exists. "Unreadable" = none is good and one exists. "Unknown" = the call failed, the report looks wrong, or there is no usable cap. "Sent" = ntfy answered 2xx. A blind line may go off-box too, with no figure.

| # | Reading | Memo | Threshold | Push | Saved | Exit |
|---|---------|------|-----------|------|-------|------|
| 1 | known | good | none due, or already sent | none | thresholds as they were; clock and blind mark cleared, as in rows 2 to 6 | 0 |
| 2 | known | good | new | sent | it and every lower one | 0 |
| 3 | known | good | new | failed: off-box hears only that a line waits | not recorded: the next run tries again | 1 |
| 4 | known | good | dropped 5 points under | none (a lower one due: rows 2, 3) | removed, so it can fire again | 0 |
| 5 | known | missing, or last month's | any | rows 1 to 3, nothing sent yet | this month's memo | 0, or 1 as row 3 |
| 6 | known | unreadable | any passed | the highest, sent once more at worst | repaired, as row 2 or 3 | 1 |
| 7 | unknown, under 24 h | good | kept | none | clock started, or kept | 0 |
| 8 | unknown, 24 h or more | good, no blind mark | kept | blind line sent, or failed | blind mark, or none so the next run tries again | 0, or 1 if failed |
| 9 | unknown, 24 h or more | good, blind mark | kept | none | as it was | 0 |
| 10 | unknown | last month's | none sent yet | rows 7, 8 | its clock carried over, blind mark cleared | as rows 7, 8 |
| 11 | unknown | missing | none sent yet | none | clock starts now | 0 |
| 12 | unknown | unreadable | none sent yet | none | repaired, clock starts now | 1 |
| 13 | any | a copy, or the reading, can't be written | as its row | as its row, plus a "can't save" line every run | what could be | 1 |
| 14 | job crashed or never ran | any | any | none: the dead-man check alerts, once it is enrolled | nothing | 1 or none |

The dead-man ping says "failed" on exit 1 and while the meter is blind (rows 8, 9). An empty report on the 1st is unknown and neither starts, clears nor fires the clock. A clock dated ahead of now restarts at now.

## What the library does

`meterFromReport` turns one billing usage report into hosted minutes, net dollars (after the included minutes, which is what a budget stop counts), whole percent of the cap, and a projection to month end.

The projection is "about", not exact. It runs on gross dollars, because net reads 0 for as long as the included minutes cover usage, so an early overflow would not move it. The rate for the days left is the larger of the month's average and the last 7 days', so a late spike counts. The discount applied so far is subtracted, and it is at most the whole allowance, so the figure leans high. The first day counts as a whole day.

Thresholds fire once each a month. A jump past several pushes only the highest and records them all. A push that fails records nothing and retries on the next run. A new calendar month starts with nothing fired. A reading five points under a threshold re-arms it, so one that wavers on the line sends one line. A memo that cannot be read counts as nothing sent: that can repeat one line, and the run repairs the files. Until row 1.863 it counted the passed thresholds as sent, which could pass the cap in silence.

## Unknown is not zero

If the report cannot be read, or looks wrong (no `usageItems`, no Actions row, a non-numeric amount), the reading is `unknown` with a fixed reason and no numbers. The reason is never the call's own text, since a JSON error can quote part of the report: it names a status code (401 token not accepted, 403 permission or rate limit, 404 which GitHub also answers to a token without the permission), an over-large report, or a body that was not JSON. An empty report in the first day of a month is "not reported yet" (the report lags by hours), still unknown and never 0. An unknown reading pushes no threshold line and leaves the thresholds as they were. It does start a clock: the memo records `unknownSince`, and once the readings have been unknown for 24 hours one "meter is blind" line goes out (`blindSent`). It carries no figure, only that no threshold can fire until the meter reads again. A reading that works clears the clock and the mark, so a second blind spell in the same month is told too. The clock runs on through a month's end, and a meter still blind in the new month says so again. An empty report on the first day of a month is normal and leaves the clock alone. A `gh` call that stalls is killed at 60 seconds and reads as unknown, so a launchd job always exits.

No per-repository figure is kept anywhere, because the report lists a repository on every row.

## The token

The read is `GET /users/<owner>/settings/billing/usage` (the account is a user; the organization path is asked only after a 404, and its own failure is named as that). It needs the classic scope `user`, or the fine-grained account permission "Plan: Read-only". GitHub answers 404 to a token without it. `BILLING_READ_TOKEN`, when set, is used for that one call in place of the usual token. The LaunchAgent does not set it, so it only serves a run by hand. The `gh` login on the Mac did not have the scope when the job was wired.

A limit: a report that stops updating still reads as known.

## Overflow counts against the meter

Only public repositories may overflow to a hosted runner. That never includes bindercurve.com. The trigger is a stale pool heartbeat or a 15-minute wait by the oldest queued job (`shipping.md`, "Runners"). A hosted runner bills the same minutes whatever sent the job there. Overflow is inside the meter's minutes and dollars once the billing report shows them. There is no separate overflow counter.

- A pool outage shows as a higher projection and, if it is large enough, as a 70%, 90% or 100% line. That is the signal to put a repository back on the pool or hold BinderCurve, not a bill to read afterwards.
- The meter is month to date, so the pool setting coming back after the queue clears shows as the projection flattening.
- The billing report lags by hours, so the first minutes of an overflow show on a later run.
- To see how much of a month was overflow, compare the month's minutes with the steady-state estimate in the CI resourcing plan (private ops). No per-repository split is kept; read it from the billing page.

Changing the overflow switch itself (`HEAVY_RUNS_ON` and the heartbeat threshold) is a separate pull request.
