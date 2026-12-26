// Turns git's background clean-up off for this process and the git it starts (plan row 1.749). Git does not pass
// these to the far side of a local-path push, so a fixture that pushes into a repository with worktrees isn't covered.
//
// After a commit, a merge or a fetch git starts `maintenance run --auto` in the background. Its worktree-prune task
// removes an unlocked `.git/worktrees/<name>` that has no `gitdir` file, whatever its age, and `git worktree add`
// makes that folder before it writes `locked` or anything else into it. A fixture that adds a worktree right after a commit can lose it halfway.
//
// scripts/ci-tool-tests.sh and ship-bot/check.sh preload this into every test file. A file that must hold when run alone imports it too.
export const QUIET_GIT_RULES = [
  ['maintenance.auto', 'false'],
  ['gc.auto', '0'],
  // For a `maintenance run --auto` that something calls itself, which the first rule does not stop.
  ['maintenance.worktree-prune.auto', '0'],
]

/** Adds the rules to `env`, after any GIT_CONFIG_* rules it already has, and returns it. */
export function quietGit(env) {
  let n = Number(env.GIT_CONFIG_COUNT ?? 0)
  for (const [key, value] of QUIET_GIT_RULES) {
    env[`GIT_CONFIG_KEY_${n}`] = key
    env[`GIT_CONFIG_VALUE_${n}`] = value
    n += 1
  }
  env.GIT_CONFIG_COUNT = String(n)
  return env
}

quietGit(process.env)
