# Weekly mutation run (plan rows 1.35 and 1.784)

A report, never a gate. Stryker changes ship-bot's source one small way at a time and
reruns the unit tests. A change no test notices is a survivor: an assertion is missing
or can't fail.

- Once installed, runs on the Mac from launchd, Saturdays at 23:00, not from Actions. This
  repository is public, so the pool refuses its jobs, and hosted minutes are capped.
  It is never a required check and never runs on a pull request. The Mac is where
  Node and the ntfy token already are.
- Schedule it with `bash ship-bot/mutation/install.sh` (`--uninstall` removes it). It runs
  `nightly.mjs --notify` from its own clone of main in `~/.ship-bot/mutation/src`.
  State lives in `~/.ship-bot/mutation/` (`state.json`, `report.json`, `digest.txt`,
  `run.txt`). `--budget-min` sets a run's time (default 240; the job passes 230).
- A run that breaks posts a one-line digest saying so. A job that never starts sends
  nothing: `digest.txt`'s date is how to tell.
- One run at a time per state folder: a second one clears the first one's sandbox.
- Resumable: source is cut into 100-line units, so one
  finishes inside its 90-minute cap (69 lines took 23 minutes on 1 January 2027). Each run takes the units never run,
  then changed ones (source or tests), then the oldest, until the budget is spent.
  Each result is saved as the unit finishes.
- The digest (at most 10 lines, posted to ntfy `ops-report` through
  `scripts/janitor-notify.sh`) has the score, the last 5 runs and the top 10
  survivors. `report.json` has the same.
- Canary: `fixtures/planted/` holds a dead assertion that can't fail. It runs first
  in every run. If its `>=` mutant isn't listed as surviving, the digest says the
  run itself is broken.
- Stryker is pinned exactly in `package.json` and `package-lock.json`.
- `overrides` in `package.json` hold minimatch and qs at patched versions, because Stryker's
  own ranges refuse them and Dependabot can't move past those. Drop each one once Stryker
  asks for a patched version itself.
