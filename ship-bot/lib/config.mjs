/**
 * Ship bot configuration: loading, defaults and validation.
 *
 * Validation fails closed. An unknown key is an error rather than something to
 * ignore, because a misspelt "pausedIfChanged" that is silently dropped would
 * deploy exactly what it was written to hold back.
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { touchesControlPlane } from './drafts.mjs'
import { TOOL_WORKTREES } from './gates-worktree.mjs'

export const READY_LABEL = 'ready-to-merge'
export const HOLD_LABEL = 'hold'

/**
 * Check names `--validate` does not report as unexpected when they appear on
 * a merged pull request without being in a repo's expectedChecks: the
 * runner-pool preflight (every listed job needs it, so it proves nothing on
 * its own) and the Claude reviewer's own jobs (gate (d) reads the review
 * verdict, not these check runs). Overridable with `ignoredChecks`.
 */
export const DEFAULT_IGNORED_CHECKS = ['heavy-runner-preflight', 'review / trigger', 'review / review']

/**
 * Check names the shared Claude reviewer workflow produces. They attach only when a pull request opens
 * or leaves draft (a later push attaches none), so as an expected check they strand every PR that was
 * pushed to after ready: ops 62, 74, 76 and 77 sat on "required checks never appeared: review / review".
 * The verdict comes from review-status.mjs (claudeReview), never from these runs.
 */
export const isReviewerCheck = (name) => /^review \/ /.test(name)

const TOP_KEYS = new Set([
  'note',
  'live',
  'maxMergesPerPass',
  'ignoredChecks',
  'ntfy',
  'allowedAuthors',
  'stateDir',
  'workRoot',
  'sourceRoot',
  'reviewGraceMinutes',
  'checksGraceMinutes',
  'defaultStepTimeoutMinutes',
  'gateTimeoutSeconds',
  'notify',
  'preflight',
  'ghPath',
  'githubApp',
  'autoPatch',
  'scripts',
  'repos',
])
const SCRIPT_KEYS = ['assertChecksStarted', 'reviewStatus', 'checkClosingKeywords']

const COMMON_REPO_KEYS = ['slug', 'dir', 'mode', 'note', 'todo', 'live', 'claudeReview', 'expectedChecks', 'coveredChecks', 'requireChecksAfterLabel', 'labelStartedChecks', 'draftReady', 'dependabotReady', 'toolWorktree']
const NTFY_KEYS = new Set(['url', 'topic', 'tokenFile'])
const GITHUB_APP_KEYS = new Set(['appId', 'privateKeyFile', 'owner', 'installationId', 'slug'])
const DEPLOY_REPO_KEYS = [
  'sourceDir',
  'workDir',
  'cloneUrl',
  'envFiles',
  'env',
  'copyFromSource',
  'preserve',
  'siblings',
  'setup',
  'deploy',
  'rollback',
  'pausedIfChanged',
  'notDeployFiles',
  'release',
  'needsHeadroom',
  'deployHost',
  'deployOn',
  'deployOnMergeReason',
]
const ALLOWED_REPO_KEYS = {
  deploy: new Set([...COMMON_REPO_KEYS, ...DEPLOY_REPO_KEYS]),
  'merge-only': new Set([...COMMON_REPO_KEYS, 'reason', 'release', 'pausedIfChanged', 'notDeployFiles']),
  off: new Set([...COMMON_REPO_KEYS, ...DEPLOY_REPO_KEYS, 'reason']),
}
/**
 * Keys from the Bugbot gate, retired on 2026-10-19 with Cursor (owner,
 * 2026-10-16). They are unknown keys like any other; this only says what
 * replaced them, so an old config fails with directions rather than a puzzle.
 */
const RETIRED_KEYS = {
  bugbot: 'renamed "claudeReview"',
  bugbotReviewStatus: 'renamed "reviewStatus", the path to review-status.mjs',
  bugbotGraceMinutes: 'renamed "reviewGraceMinutes"',
  bugbotWaitMinutes: 'removed: the bot no longer asks for a review, so there is no request to time out',
}
const STEP_KEYS = new Set(['name', 'command', 'timeoutMinutes', 'onlyIfChanged', 'onlyAfterFailureOf', 'note'])
const SIBLING_KEYS = new Set(['dir', 'slug', 'branch'])
const RELEASE_KEYS = new Set(['tagPrefix', 'parts', 'versionFile', 'workflow', 'smokeJob', 'rollbackJob'])
const VERSION_FILE_KEYS = ['versionFile', 'workflow', 'smokeJob', 'rollbackJob']
const TOOL_WORKTREE_KEYS = new Set(['name', 'tools', 'refresh', 'refreshTimeoutMinutes'])

export class ConfigError extends Error {
  constructor(problems) {
    super(`ship-bot config is not valid:\n${problems.map((p) => `  - ${p}`).join('\n')}`)
    this.problems = problems
  }
}

/** `~` and `~/x` expand to the home directory; everything else is resolved as given. */
export function expandHome(path, home = homedir()) {
  if (path === '~') return home
  if (path.startsWith('~/')) return join(home, path.slice(2))
  return path
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const isNonEmptyString = (v) => typeof v === 'string' && v.trim() !== ''
const isStringArray = (v) => Array.isArray(v) && v.every(isNonEmptyString)


/** `pausedIfChanged` only (lib/deploy.mjs `pathMatches`). `preserve` is left alone: it takes `git clean -e` patterns. */
function noGlobs(repo, label, problems) {
  for (const p of Array.isArray(repo.pausedIfChanged) ? repo.pausedIfChanged : []) {
    if (typeof p === 'string' && /[*?]/.test(p)) problems.push(`${label}.pausedIfChanged: "${p}" has a * or ?, and a pattern is a path or a "dir/" prefix, never a glob: it would match nothing and never pause`)
  }
  for (const p of Array.isArray(repo.notDeployFiles) ? repo.notDeployFiles : []) {
    if (typeof p === 'string' && /[*?]/.test(p)) problems.push(`${label}.notDeployFiles: "${p}" has a * or ?, and an entry is an exact file path, never a glob or a prefix: it would match nothing and clear nothing`)
    // A prefix would clear every Dockerfile later added under it, and a new one has to be a decision (plan row 1.182).
    if (typeof p === 'string' && p.endsWith('/')) problems.push(`${label}.notDeployFiles: "${p}" is a directory prefix: name each non-deploy file exactly, so a Dockerfile added later under it still pauses`)
  }
  // The same entry in both would say "pause" and "not a deploy file" at once.
  if (Array.isArray(repo.notDeployFiles) && Array.isArray(repo.pausedIfChanged)) {
    for (const p of repo.notDeployFiles) if (repo.pausedIfChanged.includes(p)) problems.push(`${label}.notDeployFiles: "${p}" is also in pausedIfChanged: a file is one or the other`)
  }
}

/**
 * A row's `release`. `{ tagPrefix }` tags from a `Release:` line or the automatic patch. With `parts: 4` the tag is
 * the version file's X.Y.Z.W and the tag's workflow deploys (lib/release.mjs `planVersionFileTag`, plan row 1.109).
 */
function validateRelease(repo, label, problems) {
  const r = repo.release
  if (r === undefined) return
  if (!isObject(r)) return void problems.push(`${label}.release: must be an object, { } or { "tagPrefix": "v" }`)
  checkUnknownKeys(r, RELEASE_KEYS, `${label}.release`, problems)
  if (r.tagPrefix !== undefined && !(typeof r.tagPrefix === 'string' && /^[A-Za-z]{0,8}$/.test(r.tagPrefix))) {
    problems.push(`${label}.release.tagPrefix: must be up to 8 letters, such as "v" (the default)`)
  }
  if (r.parts !== undefined && r.parts !== 4) problems.push(`${label}.release.parts: must be 4 (the tag is the version file's X.Y.Z.W) or left out`)
  for (const key of VERSION_FILE_KEYS) {
    if (r.parts !== 4 && r[key] !== undefined) problems.push(`${label}.release.${key}: only with parts 4`)
    if (r.parts === 4 && !isNonEmptyString(r[key])) problems.push(`${label}.release.${key}: required with parts 4`)
  }
  if (r.parts === 4 && isNonEmptyString(r.versionFile) && !isSafeRelative(r.versionFile)) problems.push(`${label}.release.versionFile: must be a relative path inside the repository`)
  if (r.parts === 4 && isNonEmptyString(r.workflow) && !/^[\w.-]+\.ya?ml$/.test(r.workflow)) problems.push(`${label}.release.workflow: must be a workflow file name, such as "milestone-release.yml"`)
}

const releaseOf = (r) => (r ? { tagPrefix: r.tagPrefix ?? 'v', ...(r.parts === 4 ? Object.fromEntries(['parts', ...VERSION_FILE_KEYS].map((k) => [k, r[k]])) : {}) } : null)

/**
 * A relative path that stays inside the directory it is joined to. Env files
 * and copied files are joined to the owner's clone and to the workspace; a `..`
 * would let a config entry copy something from, or write it to, anywhere.
 */
function isSafeRelative(p) {
  if (!isNonEmptyString(p) || isAbsolute(p)) return false
  return !p.replace(/\/$/, '').split('/').some((part) => part === '..' || part === '' || part === '.')
}

function checkUnknownKeys(obj, allowed, where, problems) {
  for (const key of Object.keys(obj)) {
    if (allowed.has(key)) continue
    const retired = Object.hasOwn(RETIRED_KEYS, key) ? ` (Bugbot was retired: ${RETIRED_KEYS[key]})` : ''
    problems.push(`${where}: unknown key "${key}"${retired}`)
  }
}

function validateSteps(steps, where, problems, { allowOnlyIfChanged, allowOnlyAfterFailureOf = false }) {
  if (!Array.isArray(steps)) {
    problems.push(`${where}: must be an array of steps`)
    return
  }
  const names = new Set()
  steps.forEach((step, i) => {
    const at = `${where}[${i}]`
    if (!isObject(step)) {
      problems.push(`${at}: must be an object`)
      return
    }
    checkUnknownKeys(step, STEP_KEYS, at, problems)
    if (!isNonEmptyString(step.name)) problems.push(`${at}.name: required, a non-empty string`)
    else if (names.has(step.name)) problems.push(`${at}.name: "${step.name}" is used twice in ${where}`)
    else names.add(step.name)
    if (!isStringArray(step.command) || step.command.length === 0) {
      problems.push(`${at}.command: required, a non-empty array of strings (program then arguments; no shell)`)
    }
    if (step.timeoutMinutes !== undefined && !(typeof step.timeoutMinutes === 'number' && step.timeoutMinutes > 0)) {
      problems.push(`${at}.timeoutMinutes: must be a positive number`)
    }
    if (step.onlyIfChanged !== undefined) {
      if (!allowOnlyIfChanged) problems.push(`${at}.onlyIfChanged: only deploy steps can be conditional`)
      else if (!isStringArray(step.onlyIfChanged) || step.onlyIfChanged.length === 0) {
        problems.push(`${at}.onlyIfChanged: must be a non-empty array of paths`)
      }
    }
    if (step.onlyAfterFailureOf !== undefined) {
      if (!allowOnlyAfterFailureOf) problems.push(`${at}.onlyAfterFailureOf: only rollback steps can be conditional on a failed deploy step`)
      else if (!isStringArray(step.onlyAfterFailureOf) || step.onlyAfterFailureOf.length === 0) {
        problems.push(`${at}.onlyAfterFailureOf: must be a non-empty array of deploy step names`)
      }
    }
    if (step.note !== undefined && typeof step.note !== 'string') problems.push(`${at}.note: must be a string`)
  })
}

/**
 * A row's own tool worktree (lib/gates-worktree.mjs): a detached `.claude/worktrees/<name>` in the row's clone that an installed
 * tool runs from, advanced to origin/main after every merge. `refresh` is a command run in that worktree after each advance
 * (install dependencies, rewrite a wrapper, smoke it). It lives in the owner-applied config, never in public code, so the
 * public repository names no private row.
 */
function validateToolWorktree(tw, label, problems, seen, repo) {
  const at = `${label}.toolWorktree`
  if (!isObject(tw)) return problems.push(`${at}: must be an object { "name": "x-main", "tools": "what runs from it", "refresh": [command, ...] }`)
  checkUnknownKeys(tw, TOOL_WORKTREE_KEYS, at, problems)
  if (typeof tw.name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,40}-main$/.test(tw.name)) problems.push(`${at}.name: required, lower-case letters, digits and "-", ending in "-main" (the janitor keeps those worktrees)`)
  // toolWorktreeFor lets a row's own entry replace the built-in one, so a row that already has a built-in worktree (gates, ops) would stop advancing it.
  if (TOOL_WORKTREES[repo.slug]) problems.push(`${at}: ${repo.slug} already has a built-in tool worktree, and a toolWorktree here would replace it`)
  // advanceTools keys its refusal memo (state.toolsRefused) and ownInstallFreshness reads it by name: a shared name would share one memo.
  if (typeof tw.name === 'string') {
    if (Object.values(TOOL_WORKTREES).some((t) => t.name === tw.name)) problems.push(`${at}.name: "${tw.name}" is a built-in tool worktree's name`)
    else if (seen.toolNames.has(tw.name)) problems.push(`${at}.name: "${tw.name}" is used by two rows`)
    else seen.toolNames.add(tw.name)
  }
  if (!isNonEmptyString(tw.tools)) problems.push(`${at}.tools: required, a few words naming what runs from it (it is quoted in a notification)`)
  if (tw.refresh !== undefined && (!isStringArray(tw.refresh) || tw.refresh.length === 0)) problems.push(`${at}.refresh: must be a non-empty command array, run in the worktree after each advance`)
  if (tw.refreshTimeoutMinutes !== undefined && !(Number.isInteger(tw.refreshTimeoutMinutes) && tw.refreshTimeoutMinutes >= 1 && tw.refreshTimeoutMinutes <= 60)) {
    problems.push(`${at}.refreshTimeoutMinutes: must be a whole number from 1 to 60`)
  }
  if (tw.refreshTimeoutMinutes !== undefined && tw.refresh === undefined) problems.push(`${at}.refreshTimeoutMinutes: only with refresh`)
}

/**
 * `autoPatch: { "folders": { "owner/name": "folder" } }` (lib/auto-patch.mjs, plan row 1.624): where merged config patches
 * live. Only a repository with a built-in tool worktree has a checkout that ship-bot itself keeps at main. The folder
 * must be a control-plane path, since the review of its pull request is the only gate a patch passes.
 */
function validateAutoPatch(raw, problems) {
  const folders = isObject(raw.autoPatch) ? raw.autoPatch.folders : undefined
  if (!isObject(folders) || Object.keys(folders).length === 0) return void problems.push('autoPatch: must be an object { "folders": { "owner/name": "folder" } } with at least one folder')
  checkUnknownKeys(raw.autoPatch, new Set(['folders']), 'autoPatch', problems)
  for (const [slug, folder] of Object.entries(folders)) {
    const at = `autoPatch.folders.${slug}`
    if (!Object.hasOwn(TOOL_WORKTREES, slug)) problems.push(`${at}: only a repository with a built-in tool worktree (${Object.keys(TOOL_WORKTREES).join(', ')})`)
    if (!Array.isArray(raw.repos) || !raw.repos.some((r) => r?.slug === slug)) problems.push(`${at}: no such row in repos`)
    if (!isSafeRelative(folder) || folder.endsWith('/')) problems.push(`${at}: must be a relative folder inside the repository (no "..", no leading or trailing "/")`)
    else if (!touchesControlPlane(`${folder}/x.json`, slug)) problems.push(`${at}: not a control-plane path, so its pull requests can merge without a clean review`)
  }
}

function validateRepo(repo, i, problems, seen) {
  const where = `repos[${i}]`
  if (!isObject(repo)) {
    problems.push(`${where}: must be an object`)
    return
  }
  const label = isNonEmptyString(repo.slug) ? `${where} (${repo.slug})` : where
  if (!['deploy', 'merge-only', 'off'].includes(repo.mode)) {
    problems.push(`${label}.mode: must be "deploy", "merge-only" or "off"`)
    return
  }
  checkUnknownKeys(repo, ALLOWED_REPO_KEYS[repo.mode], label, problems)

  if (!isNonEmptyString(repo.slug) || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo.slug)) {
    problems.push(`${label}.slug: required, "owner/name"`)
  } else if (seen.slugs.has(repo.slug.toLowerCase())) {
    problems.push(`${label}.slug: listed twice`)
  } else seen.slugs.add(repo.slug.toLowerCase())
  if (!isNonEmptyString(repo.dir) || repo.dir.includes('/')) {
    problems.push(`${label}.dir: required, the clone's directory name under sourceRoot`)
  } else if (seen.dirs.has(repo.dir)) {
    problems.push(`${label}.dir: "${repo.dir}" is used by two repos`)
  } else seen.dirs.add(repo.dir)
  if (repo.note !== undefined && typeof repo.note !== 'string') problems.push(`${label}.note: must be a string`)
  if (repo.todo !== undefined && !isStringArray(repo.todo)) problems.push(`${label}.todo: must be an array of strings`)
  if (repo.requireChecksAfterLabel !== undefined && typeof repo.requireChecksAfterLabel !== 'boolean') {
    problems.push(`${label}.requireChecksAfterLabel: must be true or false`)
  }
  // {workflow, checks}: the required checks that only the ready label starts, and the workflow file that posts them (gates.mjs labelLayout).
  const started = repo.labelStartedChecks
  if (started !== undefined) {
    const known = started !== null && typeof started === 'object' && Object.keys(started).every((k) => k === 'workflow' || k === 'checks')
    if (!known || !/^[\w.-]+\.ya?ml$/.test(started.workflow ?? '') || !isStringArray(started.checks) || started.checks.length === 0) {
      problems.push(`${label}.labelStartedChecks: must be {"workflow": "file.yml", "checks": ["name", ...]}`)
    } else {
      if (repo.requireChecksAfterLabel !== true) problems.push(`${label}.labelStartedChecks: needs requireChecksAfterLabel true`)
      if (!started.checks.every((name) => isStringArray(repo.expectedChecks) && repo.expectedChecks.includes(name))) problems.push(`${label}.labelStartedChecks: every check must also be in expectedChecks`)
    }
  }
  if (repo.live !== undefined && typeof repo.live !== 'boolean') problems.push(`${label}.live: must be true or false`)
  if (repo.draftReady !== undefined && typeof repo.draftReady !== 'boolean') problems.push(`${label}.draftReady: must be true or false`)
  if (repo.dependabotReady !== undefined && typeof repo.dependabotReady !== 'boolean') problems.push(`${label}.dependabotReady: must be true or false`)

  // coveredChecks only quiets `--validate`; the merge gate never reads it.
  if (repo.coveredChecks !== undefined && !isStringArray(repo.coveredChecks)) {
    problems.push(`${label}.coveredChecks: must be an array of check names or name prefixes`)
  }

  if (repo.toolWorktree !== undefined) validateToolWorktree(repo.toolWorktree, label, problems, seen, repo)

  if (repo.mode === 'off') return

  // A repo the bot can merge in must say exactly which checks prove a pull
  // request is good. Without the list, a workflow that silently did not run
  // leaves nothing to fail, and "every check passed" is true of zero checks.
  // Empty only for a repo whose single gate is the Claude review (ops): review-status.mjs is the gate
  // (assert-checks-started runs with --min-runs 0 there), and any check that does appear must pass.
  if (!isStringArray(repo.expectedChecks) || (repo.expectedChecks.length === 0 && !(repo.claudeReview === true && repo.mode === 'merge-only'))) {
    problems.push(`${label}.expectedChecks: required and non-empty for mode "${repo.mode}" (empty only for a merge-only repo with claudeReview true)`)
  }
  for (const name of isStringArray(repo.expectedChecks) ? repo.expectedChecks.filter(isReviewerCheck) : []) {
    problems.push(`${label}.expectedChecks: "${name}" is produced by the Claude reviewer workflow, which attaches only when a pull request opens; the review verdict comes from review-status, so remove it`)
  }
  if (typeof repo.claudeReview !== 'boolean') problems.push(`${label}.claudeReview: required, true or false`)

  if (repo.mode === 'merge-only') {
    if (!isNonEmptyString(repo.reason)) problems.push(`${label}.reason: required for merge-only (it is quoted in the PR comment)`)
    // A merge-only row may carry the tag plan it will deploy by (plan row 1.109): a dry run prints the planned tag, and nothing is tagged.
    if (repo.pausedIfChanged !== undefined && !(Array.isArray(repo.pausedIfChanged) && repo.pausedIfChanged.every(isSafeRelative))) problems.push(`${label}.pausedIfChanged: must be an array of relative paths inside the repository (no "..", no leading "/")`)
    if (repo.notDeployFiles !== undefined && !(Array.isArray(repo.notDeployFiles) && repo.notDeployFiles.every(isSafeRelative))) problems.push(`${label}.notDeployFiles: must be an array of relative paths inside the repository (no "..", no leading "/")`)
    noGlobs(repo, label, problems)
    validateRelease(repo, label, problems)
    // Nothing else reads these two on a merge-only row, so any other shape would be a key the bot quietly ignores.
    for (const key of ['release', 'pausedIfChanged', 'notDeployFiles']) {
      if (repo[key] !== undefined && repo.release?.parts !== 4) problems.push(`${label}: unknown key "${key}" (a merge-only row takes it only with release.parts 4, for a dry run)`)
    }
    return
  }

  // mode === 'deploy'
  for (const key of ['sourceDir', 'workDir', 'cloneUrl']) {
    if (repo[key] !== undefined && !isNonEmptyString(repo[key])) problems.push(`${label}.${key}: must be a non-empty string`)
  }
  for (const key of ['envFiles', 'copyFromSource', 'preserve', 'pausedIfChanged', 'notDeployFiles']) {
    if (repo[key] === undefined) continue
    if (!Array.isArray(repo[key]) || !repo[key].every(isSafeRelative)) {
      problems.push(`${label}.${key}: must be an array of relative paths inside the repository (no "..", no leading "/")`)
    }
  }
  noGlobs(repo, label, problems)
  if (repo.env !== undefined) {
    if (!isObject(repo.env)) problems.push(`${label}.env: must be an object of NAME: "value" strings`)
    else {
      for (const [name, value] of Object.entries(repo.env)) {
        if (!/^[A-Z][A-Z0-9_]*$/.test(name)) problems.push(`${label}.env.${name}: a name is capital letters, digits and "_"`)
        else if (/^(GH|GITHUB)_/.test(name)) problems.push(`${label}.env.${name}: the bot never hands a step a GitHub token`)
        if (!isNonEmptyString(value)) problems.push(`${label}.env.${name}: must be a non-empty string (a leading ~/ is the home directory)`)
      }
    }
  }
  if (repo.needsHeadroom !== undefined && typeof repo.needsHeadroom !== 'boolean') problems.push(`${label}.needsHeadroom: must be true or false`)
  // The bot runs `ssh <deployHost> true` (lib/deploy.mjs), so it is a plain [user@]host and never an ssh option.
  if (repo.deployHost !== undefined && !(typeof repo.deployHost === 'string' && /^(?:[A-Za-z0-9_][A-Za-z0-9._-]*@)?[A-Za-z0-9][A-Za-z0-9.-]*$/.test(repo.deployHost))) problems.push(`${label}.deployHost: must be a plain host or user@host that this Mac's ssh knows`)
  if (repo.deployHost !== undefined && repo.release?.parts === 4) problems.push(`${label}.deployHost: a version-file row is deployed by the tag's workflow, so this Mac reaches no host for it`)
  // Plan row 1.25: a visitor-facing row deploys only from a release. "merge" is the exemption for a deploy no visitor sees, and says why.
  if (repo.deployOn !== undefined && !['release', 'merge'].includes(repo.deployOn)) problems.push(`${label}.deployOn: must be "release" (the default) or "merge"`)
  if (repo.deployOn === 'merge' && !isNonEmptyString(repo.deployOnMergeReason)) problems.push(`${label}.deployOnMergeReason: required with deployOn "merge": why no visitor sees this deploy`)
  if (repo.deployOnMergeReason !== undefined && repo.deployOn !== 'merge') problems.push(`${label}.deployOnMergeReason: only with deployOn "merge"`)
  if (repo.siblings !== undefined) {
    if (!Array.isArray(repo.siblings)) problems.push(`${label}.siblings: must be an array`)
    else {
      repo.siblings.forEach((s, j) => {
        const at = `${label}.siblings[${j}]`
        if (!isObject(s)) return problems.push(`${at}: must be an object`)
        checkUnknownKeys(s, SIBLING_KEYS, at, problems)
        if (!isNonEmptyString(s.dir) || s.dir.includes('/')) problems.push(`${at}.dir: required, a directory name`)
        if (!isNonEmptyString(s.slug) || !s.slug.includes('/')) problems.push(`${at}.slug: required, "owner/name"`)
        if (!isNonEmptyString(s.branch)) problems.push(`${at}.branch: required`)
      })
    }
  }
  validateRelease(repo, label, problems)
  const versionFileRow = repo.release?.parts === 4
  if (repo.release !== undefined && !versionFileRow) {
    // A release deploy diffs only its own merge commit, so an earlier merge with no Release line (merged, never deployed) would escape both.
    if (Array.isArray(repo.pausedIfChanged) && repo.pausedIfChanged.length > 0) problems.push(`${label}.release: cannot be combined with pausedIfChanged (a release deploys everything merged since the last one, not just its own diff)`)
    if (Array.isArray(repo.deploy) && repo.deploy.some((d) => d?.onlyIfChanged)) problems.push(`${label}.release: cannot be combined with onlyIfChanged deploy steps (same reason)`)
  }
  if (!versionFileRow && Array.isArray(repo.notDeployFiles) && repo.notDeployFiles.length > 0) problems.push(`${label}.notDeployFiles: only a version-file row (release.parts 4) reads it, since only it pauses on an unlisted Dockerfile or compose file`)
  if (versionFileRow) {
    // pausingFiles (lib/deploy.mjs) pauses on an unlisted Dockerfile or compose file only when the literal list exists, so an empty or missing list would switch that check off (plan row 1.178).
    if (!Array.isArray(repo.pausedIfChanged) || repo.pausedIfChanged.length === 0) problems.push(`${label}.pausedIfChanged: a version-file row (release.parts 4) needs a non-empty literal list of its Dockerfiles and compose files, since an empty one switches the unlisted-image-file pause off`)
    // Every merge is tagged or pauses the repository, so the diff since the last deploy misses nothing and pausedIfChanged is safe here.
    if (repo.deployOn !== 'merge') problems.push(`${label}.release.parts: a version-file row tags every merge, so it needs deployOn "merge"`)
    // The tag's workflow deploys and rolls back. The bot runs no step of its own, so it can never redeploy an older commit from this Mac.
    // A setup step would run after the tag push, so its failure would read as "did not start" while the workflow deploys.
    if ([repo.deploy, repo.setup].some((steps) => Array.isArray(steps) && steps.length > 0) || repo.rollback !== undefined) problems.push(`${label}.release.parts: the tag's workflow deploys and rolls back, so deploy must be [], setup empty or absent, and rollback absent`)
  }
  validateSteps(repo.setup ?? [], `${label}.setup`, problems, { allowOnlyIfChanged: false })
  validateSteps(repo.deploy, `${label}.deploy`, problems, { allowOnlyIfChanged: true })
  if (Array.isArray(repo.deploy) && repo.deploy.length === 0 && !versionFileRow) problems.push(`${label}.deploy: needs at least one step`)
  if (Array.isArray(repo.deploy) && repo.deploy.length > 0 && repo.deploy.every((s) => s?.onlyIfChanged)) {
    problems.push(`${label}.deploy: every step is conditional, so a merge could deploy nothing and report success`)
  }
  if (repo.rollback !== undefined) {
    validateSteps(repo.rollback, `${label}.rollback`, problems, { allowOnlyIfChanged: false, allowOnlyAfterFailureOf: true })
    // A misspelt step name would leave the rollback that was meant to run after
    // a failure silently never running, so every name must be a real deploy step.
    const deployNames = new Set(Array.isArray(repo.deploy) ? repo.deploy.map((d) => d?.name) : [])
    if (Array.isArray(repo.rollback)) {
      repo.rollback.forEach((step, j) => {
        for (const name of Array.isArray(step?.onlyAfterFailureOf) ? step.onlyAfterFailureOf : []) {
          if (!deployNames.has(name)) problems.push(`${label}.rollback[${j}].onlyAfterFailureOf: "${name}" is not a deploy step of this repository`)
        }
      })
    }
  }
}

/**
 * @param {unknown} raw parsed JSON
 * @returns {string[]} every problem found; empty when valid
 */
export function validateConfig(raw) {
  const problems = []
  if (!isObject(raw)) return ['the config must be a JSON object']
  checkUnknownKeys(raw, TOP_KEYS, 'config', problems)

  if (typeof raw.live !== 'boolean') problems.push('live: required, true or false (false keeps the bot from acting even with --live)')
  if (raw.allowedAuthors !== undefined && (!isStringArray(raw.allowedAuthors) || raw.allowedAuthors.length === 0)) {
    problems.push('allowedAuthors: must be a non-empty array of GitHub logins')
  }
  for (const key of ['stateDir', 'workRoot', 'sourceRoot', 'ghPath']) {
    if (raw[key] !== undefined && !isNonEmptyString(raw[key])) problems.push(`${key}: must be a non-empty string`)
  }
  for (const key of ['reviewGraceMinutes', 'checksGraceMinutes', 'defaultStepTimeoutMinutes', 'gateTimeoutSeconds']) {
    if (raw[key] !== undefined && !(typeof raw[key] === 'number' && raw[key] > 0)) problems.push(`${key}: must be a positive number`)
  }
  if (raw.notify !== undefined && typeof raw.notify !== 'boolean') problems.push('notify: must be true or false')
  if (raw.note !== undefined && typeof raw.note !== 'string') problems.push('note: must be a string')
  if (raw.maxMergesPerPass !== undefined && !(Number.isInteger(raw.maxMergesPerPass) && raw.maxMergesPerPass > 0)) {
    problems.push('maxMergesPerPass: must be a positive whole number (default 2)')
  }
  if (raw.ignoredChecks !== undefined && !Array.isArray(raw.ignoredChecks)) problems.push('ignoredChecks: must be an array of check names')
  else if (Array.isArray(raw.ignoredChecks) && !raw.ignoredChecks.every(isNonEmptyString)) problems.push('ignoredChecks: must be an array of check names')
  if (raw.ntfy !== undefined) {
    if (!isObject(raw.ntfy)) problems.push('ntfy: must be an object { url, topic } (optional tokenFile)')
    else {
      checkUnknownKeys(raw.ntfy, NTFY_KEYS, 'ntfy', problems)
      if (!isNonEmptyString(raw.ntfy.url) || !/^https?:\/\/[^/\s]+\/?$/.test(raw.ntfy.url.trim())) {
        problems.push('ntfy.url: required, the server origin such as https://ntfy.gorfed.net (the topic goes in ntfy.topic)')
      }
      if (!isNonEmptyString(raw.ntfy.topic) || !/^[\w-]+$/.test(raw.ntfy.topic.trim())) problems.push('ntfy.topic: required, a topic name such as ops-report')
      if (raw.ntfy.tokenFile !== undefined && !isNonEmptyString(raw.ntfy.tokenFile)) problems.push('ntfy.tokenFile: must be a path')
    }
  }

  if (raw.githubApp !== undefined) {
    const app = raw.githubApp
    if (!isObject(app)) problems.push('githubApp: must be an object { appId, privateKeyFile } (optional owner, installationId)')
    else {
      checkUnknownKeys(app, GITHUB_APP_KEYS, 'githubApp', problems)
      if (!(Number.isInteger(app.appId) && app.appId > 0)) problems.push('githubApp.appId: required, the App ID number from the App\'s settings page')
      if (!isNonEmptyString(app.privateKeyFile)) problems.push('githubApp.privateKeyFile: required, the path to the App\'s private key (.pem), outside every repository')
      else if (/^(\.|[^~/])/.test(app.privateKeyFile.trim())) problems.push('githubApp.privateKeyFile: must be an absolute path or start with ~/')
      if (app.owner !== undefined && !(isNonEmptyString(app.owner) && /^[\w.-]+$/.test(app.owner))) problems.push('githubApp.owner: must be a GitHub account name')
      if (app.installationId !== undefined && !(Number.isInteger(app.installationId) && app.installationId > 0)) problems.push('githubApp.installationId: must be a positive whole number')
      if (app.slug !== undefined && !(isNonEmptyString(app.slug) && /^[\w.-]+$/.test(app.slug))) problems.push('githubApp.slug: must be the App\'s URL slug (its comments post as <slug>[bot])')
    }
  }

  if (raw.autoPatch !== undefined) validateAutoPatch(raw, problems)

  if (!isObject(raw.scripts)) problems.push(`scripts: required, an object with ${SCRIPT_KEYS.join(', ')}`)
  else {
    checkUnknownKeys(raw.scripts, new Set(SCRIPT_KEYS), 'scripts', problems)
    for (const key of SCRIPT_KEYS) {
      if (!isNonEmptyString(raw.scripts[key])) problems.push(`scripts.${key}: required, the path to the script`)
    }
  }

  if (raw.preflight !== undefined) validateSteps(raw.preflight, 'preflight', problems, { allowOnlyIfChanged: false })

  if (!Array.isArray(raw.repos) || raw.repos.length === 0) problems.push('repos: required, a non-empty array')
  else {
    const seen = { slugs: new Set(), dirs: new Set(), toolNames: new Set() }
    raw.repos.forEach((repo, i) => validateRepo(repo, i, problems, seen))
  }
  return problems
}

/**
 * Validate and fill defaults. Paths are expanded; nothing is touched on disk.
 *
 * @param {unknown} raw
 * @param {{home?: string}} [opts]
 */
// Every site deploy runs the shared helper from the gorfednet.github checkout
// next to the workspace (scripts/site-deploy.sh), and the helper refuses to run
// unless that checkout is origin/main's tip. A row that did not list it as a
// sibling ran with whatever an earlier deploy left there, and failed when main
// had moved since (MoonMan 324, 13 November 2026). So every deploy row syncs
// it, listed or not.
export const HELPER_SIBLING = Object.freeze({ dir: 'gorfednet.github', slug: 'gorfednet/.github', branch: 'main' })

function withHelper(repo) {
  const listed = repo.siblings ?? []
  if (repo.slug.toLowerCase() === HELPER_SIBLING.slug || listed.some((s) => s.dir === HELPER_SIBLING.dir)) return listed
  // A custom workDir could sit next to the owner's own clones, and a sibling
  // sync force-cleans its directory: only the bot's work root gets it implied.
  if (repo.workDir !== undefined) return listed
  return [{ ...HELPER_SIBLING }, ...listed]
}

export function normalizeConfig(raw, { home = homedir() } = {}) {
  const problems = validateConfig(raw)
  if (problems.length > 0) throw new ConfigError(problems)
  const x = (p) => resolve(expandHome(p, home))
  const stateDir = x(raw.stateDir ?? '~/.ship-bot')
  const workRoot = x(raw.workRoot ?? join(stateDir, 'work'))
  const sourceRoot = x(raw.sourceRoot ?? '~/Developer/gorfednet')
  return {
    live: raw.live,
    maxMergesPerPass: raw.maxMergesPerPass ?? 2,
    ignoredChecks: raw.ignoredChecks ?? [...DEFAULT_IGNORED_CHECKS],
    ntfy: raw.ntfy
      ? {
          url: raw.ntfy.url.trim().replace(/\/+$/, ''),
          topic: raw.ntfy.topic.trim(),
          tokenFile: raw.ntfy.tokenFile ? x(raw.ntfy.tokenFile) : null,
        }
      : null,
    allowedAuthors: raw.allowedAuthors ?? ['gorfednet'],
    stateDir,
    workRoot,
    sourceRoot,
    reviewGraceMinutes: raw.reviewGraceMinutes ?? 15,
    checksGraceMinutes: raw.checksGraceMinutes ?? 10,
    defaultStepTimeoutMinutes: raw.defaultStepTimeoutMinutes ?? 20,
    gateTimeoutSeconds: raw.gateTimeoutSeconds ?? 180,
    notify: raw.notify ?? true,
    preflight: raw.preflight ?? [],
    ghPath: raw.ghPath ? expandHome(raw.ghPath, home) : 'gh',
    githubApp: raw.githubApp
      ? {
          appId: raw.githubApp.appId,
          privateKeyFile: x(raw.githubApp.privateKeyFile),
          owner: raw.githubApp.owner ?? raw.repos[0].slug.split('/')[0],
          installationId: raw.githubApp.installationId ?? null,
          slug: raw.githubApp.slug ?? null,
        }
      : null,
    // null: ship-bot applies no config patch itself.
    autoPatch: raw.autoPatch ? { folders: { ...raw.autoPatch.folders } } : null,
    scripts: Object.fromEntries(SCRIPT_KEYS.map((k) => [k, x(raw.scripts[k])])),
    repos: raw.repos.map((repo) => {
      const base = {
        slug: repo.slug,
        name: repo.slug.split('/')[1],
        dir: repo.dir,
        mode: repo.mode,
        todo: repo.todo ?? [],
        // A repo merges only when the global live and its own live are both true.
        live: repo.live ?? false,
        note: repo.note ?? '',
        claudeReview: repo.claudeReview ?? false,
        expectedChecks: repo.expectedChecks ?? [],
        coveredChecks: repo.coveredChecks ?? [],
        requireChecksAfterLabel: repo.requireChecksAfterLabel ?? false,
        labelStartedChecks: repo.labelStartedChecks ?? null,
        // false opts a repo out of marking its own drafts ready (lib/drafts.mjs).
        draftReady: repo.draftReady ?? true,
        // false opts a repo out of asking for reviews of, and labelling, green Dependabot bumps (plan row 1.492, lib/drafts.mjs).
        dependabotReady: repo.dependabotReady ?? true,
        reason: repo.reason ?? '',
        ...(repo.mode === 'merge-only' && repo.release?.parts === 4 ? { release: releaseOf(repo.release), pausedIfChanged: repo.pausedIfChanged ?? [], notDeployFiles: repo.notDeployFiles ?? [] } : {}),
        // null: no tool runs from this row's clone beyond the built-in ones (lib/gates-worktree.mjs).
        toolWorktree: repo.toolWorktree
          ? { name: repo.toolWorktree.name, tools: repo.toolWorktree.tools, refresh: repo.toolWorktree.refresh ?? null, refreshTimeoutMinutes: repo.toolWorktree.refreshTimeoutMinutes ?? 15 }
          : null,
      }
      if (repo.mode !== 'deploy') return base
      const workDir = repo.workDir ? x(repo.workDir) : join(workRoot, repo.dir)
      return {
        ...base,
        sourceDir: repo.sourceDir ? x(repo.sourceDir) : join(sourceRoot, repo.dir),
        workDir,
        cloneUrl: repo.cloneUrl ?? `https://github.com/${repo.slug}.git`,
        envFiles: repo.envFiles ?? [],
        env: Object.fromEntries(Object.entries(repo.env ?? {}).map(([k, v]) => [k, expandHome(v, home)])),
        copyFromSource: repo.copyFromSource ?? [],
        preserve: repo.preserve ?? [],
        siblings: withHelper(repo).map((s) => ({
          ...s,
          path: join(dirname(workDir), s.dir),
          cloneUrl: `https://github.com/${s.slug}.git`,
        })),
        setup: repo.setup ?? [],
        deploy: repo.deploy,
        // null: no list given, so a failure redeploys the previous commit. An explicit [] (or a list no step of which applies) rolls nothing back.
        rollback: repo.rollback ?? null,
        pausedIfChanged: repo.pausedIfChanged ?? [],
        notDeployFiles: repo.notDeployFiles ?? [],
        // With `parts: 4` the tag is the version file's X.Y.Z.W and the tag's workflow deploys (plan row 1.109). Otherwise:
        // null: no tag. An object: a deploy tags the merge commit from the description's `Release: X.Y.Z sentence` (lib/release.mjs). With no line, a `deployOn: "merge"` row tags one patch above the newest tag with the title as the sentence; a `release` row needs the line.
        release: releaseOf(repo.release),
        // true: a merge waits while this Mac's 1-minute load is above its core count (the row's setup or deploy is timing-sensitive), and a setup that fails beside another full suite is tried once more with the test lock held (row 1.738).
        needsHeadroom: repo.needsHeadroom ?? false,
        // The ssh host the deploy steps need. While it does not answer, a merge waits for it instead of blocking the repository (plan row 3.32). null: no check.
        deployHost: repo.deployHost ?? null,
        // "release": merges never deploy; only a `release` or `hotfix` pull request does (lib/deploy-plan.mjs). "merge": every merge deploys.
        deployOn: repo.deployOn ?? 'release',
        deployOnMergeReason: repo.deployOnMergeReason ?? '',
      }
    }),
  }
}

/**
 * Every gate script the config names must exist. Without this, a moved or
 * deleted script fails every gate run with "cannot find module", which the
 * bot reads as "not ready" on every pull request, for every pass, quietly.
 *
 * @param {{scripts: Record<string,string>}} config a normalized config
 * @param {(p: string) => boolean} [exists]
 * @returns {string[]} one problem per missing script, naming the key and the path
 */
export function missingScripts(config, exists = existsSync) {
  return SCRIPT_KEYS.filter((key) => !exists(config.scripts[key])).map(
    (key) => `scripts.${key}: no file at ${config.scripts[key]} (the bot cannot gate a merge without it)`,
  )
}

/**
 * @param {string} path
 * @param {{home?: string, exists?: (p: string) => boolean}} [opts] `exists`
 *   answers whether a script path is on disk (tests inject it).
 */
export function loadConfig(path, { exists = existsSync, ...opts } = {}) {
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (cause) {
    throw new ConfigError([`cannot read ${path}: ${cause.message}`])
  }
  let raw
  try {
    raw = JSON.parse(text)
  } catch (cause) {
    throw new ConfigError([`${path} is not valid JSON: ${cause.message}`])
  }
  const config = normalizeConfig(raw, opts)
  const missing = missingScripts(config, exists)
  if (missing.length > 0) throw new ConfigError(missing)
  return config
}
