/**
 * Is this pull request ready to merge? Every gate fails closed: an error, an
 * unknown value or missing data is "not ready", never a pass.
 *
 * A block is `{key, kind, reason}`. `kind: 'wait'` is transient (checks still
 * running) and is only logged. `kind: 'fail'` needs a person, and the bot says
 * so on the PR once per head.
 */
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { HOLD_LABEL, READY_LABEL } from './config.mjs'
import { touchesControlPlane } from './drafts.mjs'
import { RateLimitError } from './github.mjs'
import { succeeded } from './runner.mjs'

export const OK_CONCLUSIONS = new Set(['success', 'skipped', 'neutral'])
/**
 * The login the Claude reviewer (claude-review.yml) posts its inline findings
 * as: the job's GITHUB_TOKEN. REST spells it `github-actions[bot]`, GraphQL
 * (where review threads come from) `github-actions`.
 */
export const isReviewerUser = (login) => login === 'github-actions[bot]' || login === 'github-actions'

const minutesBetween = (fromIso, now) => (now.getTime() - new Date(fromIso).getTime()) / 60000

/**
 * The one base besides a repository's default branch that the bot merges into (plan row 1.431): Desk's working
 * branch in ops, which also takes Desk's own pushes. Fixed here, never in the config, so no config can widen it.
 * - `expectedChecks: []`: the only workflow on that branch is the reviewer caller, whose check attaches only when a
 *   pull request opens, so no check is expected; any check that does appear must still pass.
 * - `requireClean`: review-status must read the head clean. Every finding answered is not enough.
 * - `sizeBudget`: a GitHub merge runs no git hook, so the bot makes the check the ops `pre-merge-commit` hook makes on a
 *   local merge into that branch: a change to `file` must leave it at most `key` bytes, as read from `budgetFile` on
 *   the default branch. Anything it can't read is a refusal.
 * - `docsTriage` (row 1.471 part 6): a head whose every changed path is a `.md` file under one of these folders, and
 *   not a control-plane path (drafts.mjs touchesControlPlane: a `CLAUDE.md`, `AGENTS.md`, `SKILL.md` or `REVIEW.md`
 *   at any depth), is docs only (docsOnlyChange). It merges on a triaged review instead of `requireClean`: the head's
 *   one verdict reads blocking=0, and every finding is a Low in a thread answered by an allowlisted reply (reviewGate
 *   `lowTriage`). Any other path in the diff, a rename from one included, keeps `requireClean`; so does the Desk
 *   brief and the plan. Such a pull request is never Low-strict for the 3-head stop (evaluateReview).
 * Nothing deploys from it, and nothing is advanced after the merge: the default branch did not move.
 */
export const EXTRA_BASES = Object.freeze({
  'gorfednet/ops': Object.freeze({
    'desk-log': Object.freeze({
      expectedChecks: Object.freeze([]),
      requireClean: true,
      sizeBudget: Object.freeze({ file: 'control/desk/brief.md', budgetFile: 'control/claude-home/size-budget.json', key: 'deskBriefBytes' }),
      docsTriage: Object.freeze(['control/reviews/', 'control/plans/', 'control/handoff/', 'control/briefs/']),
    }),
  }),
})

/** The extra-base entry for this repository and base ref, or null. The base must be named exactly; the slug is matched case-blind. */
export function extraBase(slug, ref) {
  const key = String(slug ?? '').toLowerCase()
  const bases = Object.hasOwn(EXTRA_BASES, key) ? EXTRA_BASES[key] : null
  if (!bases || typeof ref !== 'string' || !Object.hasOwn(bases, ref)) return null
  return bases[ref]
}

/**
 * Is a change docs only for an extra base's `docsTriage` folders? `names` is every path the head changed, a rename's old
 * name included (github.mjs compareFiles), or null when GitHub's list may be partial. True only when the list is
 * non-empty and each path is a plain relative path (no empty, `.` or `..` segment, no backslash, no control character)
 * that starts with one of the folders, ends in `.md` and is not control plane in `slug` (drafts.mjs touchesControlPlane).
 * Anything else, an unreadable list included, is false: the pull request keeps its base's `requireClean`.
 * GitHub's compare carries no file mode, so a symlink named `*.md` counts as Markdown here; nothing reads these files as
 * code (Desk and sessions read them as text), so that is accepted.
 */
export function docsOnlyChange(names, folders, slug = '') {
  return notDocsReason(names, folders, slug) === null
}

/** Why a change is not docs only (docsOnlyChange), for the refusal text, or null when it is. Names the first path that isn't. */
export function notDocsReason(names, folders, slug = '') {
  if (!Array.isArray(folders) || folders.length === 0) return 'its base has no docs folders'
  if (!Array.isArray(names)) return 'its file list could not be read in full (GitHub lists at most 300 files)'
  if (names.length === 0) return 'its file list is empty'
  const other = names.find((name) => !isDocsPath(name, folders, slug))
  if (other === undefined) return null
  const shown = typeof other === 'string' && !/[`\u0000-\u001f\u007f]/.test(other) ? `\`${other}\`` : JSON.stringify(String(other))
  return `it changes ${shown}`
}

function isDocsPath(name, folders, slug) {
  if (typeof name !== 'string' || !name.endsWith('.md') || /[\\\u0000-\u001f\u007f]/.test(name)) return false
  if (name.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) return false
  if (touchesControlPlane(name, slug)) return false
  return folders.some((f) => name.startsWith(f) && name.length > f.length)
}

/**
 * Cheap filters on the list response. Returns why a PR is skipped, or null.
 * Skipped PRs are only logged at debug level.
 */
export function ineligibleReason(pr, repo, defaultBranch, allowedAuthors) {
  const labels = (pr.labels ?? []).map((l) => l.name)
  if (pr.state && pr.state !== 'open') return 'not open'
  if (pr.draft) return 'draft'
  if (!labels.includes(READY_LABEL)) return `no ${READY_LABEL} label`
  if (labels.includes(HOLD_LABEL)) return `labelled ${HOLD_LABEL}`
  if (!allowedAuthors.includes(pr.user?.login)) return `author ${pr.user?.login ?? '(unknown)'} is not allowlisted`
  if (!defaultBranch) return 'GitHub did not report a default branch'
  if (pr.base?.ref !== defaultBranch && !extraBase(repo.slug, pr.base?.ref)) return `base ${pr.base?.ref} is not the default branch ${defaultBranch}`
  if ((pr.head?.repo?.full_name ?? '').toLowerCase() !== repo.slug.toLowerCase()) return 'head is in another repository (fork)'
  if (!pr.head?.sha) return 'no head sha'
  return null
}

/**
 * The extra base's size budget (EXTRA_BASES `sizeBudget`), the check the ops `pre-merge-commit` hook makes on a local
 * merge. Only a pull request that changes the file is checked, as the hook checks only a merge that stages it. The size
 * is the blob's byte size at `ref` (GitHub's test merge of the head into the base before the merge, the merge commit
 * after it), read from the contents API's `size` field so a file too large to send still counts. The budget is read from
 * the default branch, as the hook reads origin/main. Returns null when it fits, else a block: `fail` when over or
 * unreadable (the hook refuses both), `wait` when a read itself failed (the next pass reads again). Only an over-budget
 * block carries `over: true`. No reason names a commit, and bot.mjs masks the numbers in the comment key, so a refusal
 * comment stays one per head however often the base moves.
 * `files` is the pull request's changed files (pulls/files items).
 */
export async function sizeBudgetBlock(ctx, repo, budget, files, ref, defaultBranch) {
  if (!budget) return null
  if (!Array.isArray(files)) return { key: 'size-budget', kind: 'wait', reason: `the changed files could not be read, so the ${budget.file} size budget is unchecked` }
  if (!files.some((f) => f?.filename === budget.file || f?.previous_filename === budget.file)) return null
  if (!ref) return { key: 'size-budget', kind: 'wait', reason: `GitHub has no test merge of this head yet, so the ${budget.file} size budget is unchecked` }
  let size
  let json
  try {
    ;[size, json] = await Promise.all([ctx.github.getFileSize(repo.slug, budget.file, ref), ctx.github.getFileText(repo.slug, budget.budgetFile, defaultBranch)])
  } catch (cause) {
    if (cause instanceof RateLimitError) throw cause
    return { key: 'size-budget', kind: 'wait', reason: `could not read ${budget.file} or its budget: ${ctx.redactor.apply(String(cause.message).split('\n')[0])}` }
  }
  let limit
  try {
    limit = JSON.parse(json ?? '')?.[budget.key]
  } catch {
    limit = undefined
  }
  if (!Number.isInteger(limit) || limit <= 0) {
    return { key: 'size-budget', kind: 'fail', reason: `${budget.key} could not be read from ${budget.budgetFile} on ${defaultBranch}, so the ${budget.file} size budget can't be checked; refusing (the ops pre-merge-commit hook refuses the same)` }
  }
  if (!Number.isInteger(size)) return { key: 'size-budget', kind: 'fail', reason: `${budget.file} is not a file after the merge (missing, deleted or renamed away), so its size budget can't be checked; refusing` }
  if (size > limit) {
    return { key: 'size-budget', kind: 'fail', over: true, reason: `${budget.file} would be ${size} bytes after the merge, over its ${limit}-byte budget (+${size - limit}; ${budget.key} in ${budget.budgetFile}). Move the lesson to a skill, a template, a script or the history file and leave one line, then push.` }
  }
  return null
}

/** After GET /pulls/N: GitHub must have computed mergeability and found no conflict. */
export const CONFLICTED = 'conflicts with its base'
export function unmergeableReason(full, slug = null) {
  // Into an extra base GitHub's `unknown` (GraphQL UNKNOWN) is common just after a push to it: wait for the next pass.
  if (full.mergeable_state === 'unknown' && extraBase(slug, full.base?.ref)) return 'mergeability not computed yet (state unknown)'
  if (full.mergeable === true && full.mergeable_state !== 'dirty') return null
  if (full.mergeable === false || full.mergeable_state === 'dirty') return CONFLICTED
  return 'mergeability not computed yet'
}

/**
 * The most recent check run per name. A head can carry the same name more
 * than once (a label-triggered re-run beside the push run, or two workflows
 * with a job of the same name); only the latest says where that check stands.
 * Latest = latest started_at, ties broken by the higher id. A run with no
 * started_at has not started yet, so it counts as the newest.
 */
export function latestPerName(runs) {
  const newest = new Map()
  const rank = (r) => [r.started_at ?? '\uffff', Number(r.id ?? 0)]
  for (const r of runs) {
    const seen = newest.get(r.name)
    if (!seen) {
      newest.set(r.name, r)
      continue
    }
    const [a, ai] = rank(r)
    const [b, bi] = rank(seen)
    if (a > b || (a === b && ai > bi)) newest.set(r.name, r)
  }
  return [...newest.values()]
}

/** The workflow run a check run belongs to, read from its details_url (.../actions/runs/<id>/job/<id>). */
function workflowRunIdOf(run) {
  const m = /\/actions\/runs\/(\d+)(?:\/|$)/.exec(String(run?.details_url ?? ''))
  return m ? Number(m[1]) : null
}

/**
 * Drop check runs that a newer run of the same workflow replaced. Adding the
 * ready-to-merge label cancels the running CI and starts a labelled run; the
 * cancelled run's jobs that have no namesake in the new run (an unexpanded
 * `e2e` against the new `e2e (1)` .. `e2e (8)`) would otherwise block forever.
 *
 * Only a check run that is itself completed with conclusion `cancelled` can be
 * superseded, and only by a workflow run of the same workflow id and event, on
 * this head, with a strictly higher run id, that completed with success.
 * A rerun is the other way one is replaced: it is a new attempt of the same
 * run id, so no higher id ever appears. A cancelled check is superseded too
 * when its own workflow run is on attempt 2 or later, completed with success,
 * and the check finished at or before that attempt started (`run_started_at`).
 * A check with no such times, or one that finished inside the attempt, is kept.
 * Anything else is kept: a red shard, a cancel whose workflow run can't be
 * found, a cancel with no later green run. Cancelled is never success.
 *
 * `workflowRuns`: undefined = not read (nothing was cancelled, nothing is
 * superseded); null = the read failed. Returns the runs to judge and the
 * cancelled checks that may yet be superseded (a later run of the workflow, or
 * a later attempt of its own run, is still going, or the read failed), which wait instead of failing.
 */
export function dropSupersededCancels(runs, workflowRuns, sha) {
  const waiting = new Set()
  if (!Array.isArray(runs) || workflowRuns === undefined) return { runs, waiting }
  const list = Array.isArray(workflowRuns) ? workflowRuns : []
  const byId = new Map(list.map((w) => [Number(w.id), w]))
  const kept = runs.filter((r) => {
    if (r.status !== 'completed' || r.conclusion !== 'cancelled') return true
    if (workflowRuns === null) {
      waiting.add(r)
      return true
    }
    const own = byId.get(workflowRunIdOf(r))
    if (!own || own.head_sha !== sha) return true
    // Its own run on a later attempt (a rerun keeps the run id). Only a check that finished before that attempt began is the earlier attempt's.
    if (Number.isInteger(own.run_attempt) && own.run_attempt > 1 && r.completed_at && own.run_started_at && r.completed_at <= own.run_started_at) {
      if (own.status === 'completed' && own.conclusion === 'success') return false
      if (own.status !== 'completed') waiting.add(r)
    }
    const later = list.filter(
      (w) => Number(w.id) > Number(own.id) && w.workflow_id === own.workflow_id && w.event === own.event && w.head_sha === sha,
    )
    if (later.some((w) => w.status === 'completed' && w.conclusion === 'success')) return false
    if (later.some((w) => w.status !== 'completed')) waiting.add(r)
    return true
  })
  return { runs: kept, waiting }
}

/** A workflow run already on this attempt or a later one is never rerun by the bot, whatever the state file remembers. */
export const MAX_RERUN_ATTEMPT = 3
/** How long a workflow run must have sat cancelled before the bot reruns it: a label's own replacement run needs time to appear. */
export const RERUN_SETTLE_MINUTES = 10
/** More reruns than this on one head is a pattern for a person. Every rerun the bot ever asked for on the head counts, refused ones too, not only this pass's. */
export const MAX_RERUNS_PER_HEAD = 2
/** The bot reads each cancelled check run's annotations before a rerun. A plan that would need more reads than this is a person's. */
export const MAX_ANNOTATION_READS = 10
/**
 * GitHub's annotation on a job that ran past its `timeout-minutes`. Such a job, and its workflow run, both report
 * `cancelled`, never `timed_out`, so the annotation is the only thing that tells a timeout from a cancel.
 */
export const TIMEOUT_ANNOTATION = /exceeded the maximum execution time/i
/**
 * Checks that only sum up other jobs of their own workflow run (`if: always()` over `needs`), so a cancelled shard turns
 * them red (plan row 1.637). Red here is `failure` alone. Being on this list never makes one a pass (`evaluateChecks` doesn't
 * read it): it only lets the bot rerun the run whose cancelled jobs it sums up. A job that tests anything itself stays off it.
 */
export const SUMMARY_CHECKS = new Set(['root-suite', 'e2e-success', 'e2e-gate', 'mutation-canary-success'])
const isRedSummary = (r) => r.status === 'completed' && r.conclusion === 'failure' && SUMMARY_CHECKS.has(r.name)

/** How long after the bot's ask, or after a rerun's last check ended, GitHub may still owe the summary's new check run. */
export const SUMMARY_GAP_MINUTES = 5

/**
 * The check runs with an old attempt's red summary put back to queued while the rerun the bot asked for (`reruns`, the head's
 * memory) is going. GitHub creates a summary's new check run only once its shards end, so until then the old red one is still
 * the latest of its name and would draw a refusal. Old = it ended before the ask. Going = a check of that run is unfinished, or
 * the ask or the run's last check is under SUMMARY_GAP_MINUTES old. Queued is a wait, never a pass.
 * Accepted: a rerun cut off before it made a new summary can draw a second comment once the wait ends and the old red one shows.
 */
export function awaitRerunSummaries(runs, reruns, now) {
  if (!Array.isArray(runs)) return runs
  const waits = (r) => {
    const id = workflowRunIdOf(r)
    const ask = isRedSummary(r) ? reruns?.[id] : null
    // An unreadable time is NaN, which is never less: no wait.
    if (!ask || ask.refused || ask.failed || !(Date.parse(r.completed_at) < Date.parse(ask.at))) return false
    const own = runs.filter((x) => workflowRunIdOf(x) === id)
    return own.some((x) => x.status !== 'completed') || [ask.at, ...own.map((x) => x.completed_at)].some((t) => Math.abs(minutesBetween(t, now)) < SUMMARY_GAP_MINUTES)
  }
  return runs.map((r) => (waits(r) ? { ...r, status: 'queued', conclusion: null } : r))
}

/**
 * The cancelled workflow runs that alone keep this head from green, for the bot to rerun once (plan row 1.59).
 * Returns `{ids, settling, checks}`: the run ids to rerun now, with `checks[id]` the ids of that run's cancelled
 * check runs (bot.mjs reads their annotations first: a job that hit its timeout reports `cancelled` too, and a
 * timeout is never rerun), or `settling: true` (and no ids) when the head qualifies but a cancel is younger
 * than RERUN_SETTLE_MINUTES. Anything else in the way, or unreadable, is `{ids: [], settling: false, checks: {}}`:
 * fail closed.
 *
 * A head qualifies only when all of this holds:
 * - the check runs, statuses and workflow runs were all read;
 * - every latest check run is completed, and each is green or cancelled (one red check and nothing is rerun), but for
 *   a red SUMMARY_CHECKS one that belongs to a run being rerun: its shards were cancelled, and the rerun runs it again;
 * - every latest status is success;
 * - every expected check is on the head, and each is success, one of the cancelled ones or such a summary (a required check that
 *   is missing or was skipped is a refusal no rerun of another run lifts);
 * - no cancelled check may yet be superseded (`dropSupersededCancels` has none waiting), and at least one stands;
 * - each cancelled check maps to a workflow run on this head, and the newest run of that workflow and event on
 *   the head is itself completed with conclusion `cancelled` and below MAX_RERUN_ATTEMPT (a run with cancelled shards and a
 *   red summary concludes `cancelled` too, so one that concluded `failure` is never rerun);
 * - where the repository requires checks that started after the label (`requireAfterLabel`), that run was
 *   created at or after `labeledAt`: a rerun gives a run from before the label new check runs that start after
 *   it, and those would pass for the labelled run the repository asks for;
 *   and every green expected check or status started at or after `labeledAt` too (one from before the label
 *   still blocks the head, so the rerun would be spent for nothing);
 *   Where a label starts some checks (`labelStarted`, labelLayout) only those must have started after it;
 * - that run has at least 1 cancelled check run with an id, and the plan needs at most MAX_ANNOTATION_READS reads;
 * - the bot has asked for none of those runs before on this head (`asked`), and they and the earlier asks
 *   together stay within MAX_RERUNS_PER_HEAD.
 * The settle time is why a young cancel waits: adding ready-to-merge cancels a run and starts its replacement
 * moments later, a rerun in that gap would race the replacement, and a concurrency group could cancel it.
 * Only the newest run of a workflow is offered: once it is green, the older cancelled ones are superseded.
 */
export function cancelledRunsToRerun({ runs, statuses, workflowRuns, sha, now, asked = [], expectedChecks = [], requireAfterLabel = false, labeledAt = undefined, labelStarted = null }) {
  const none = { ids: [], settling: false, checks: {} }
  if (!Array.isArray(runs) || !Array.isArray(statuses) || !Array.isArray(workflowRuns) || !Array.isArray(asked) || !Array.isArray(expectedChecks) || !sha || !(now instanceof Date)) return none
  const dropped = dropSupersededCancels(runs, workflowRuns, sha)
  const latest = latestPerName(dropped.runs)
  if (latest.some((r) => r.status !== 'completed' || dropped.waiting.has(r))) return none
  const summaries = latest.filter(isRedSummary)
  if (latest.some((r) => !OK_CONCLUSIONS.has(r.conclusion) && r.conclusion !== 'cancelled' && !summaries.includes(r))) return none
  if (latestPerContext(statuses).some((s) => s.state !== 'success')) return none
  // A required check that is absent, or present and neither success nor cancelled (skipped, neutral), is a refusal a rerun of something else cannot lift.
  const contexts = new Set(latestPerContext(statuses).map((x) => x.context))
  const layout = labelLayout({ runs, workflowRuns, sha, labelStarted: requireAfterLabel ? labelStarted : null })
  for (const name of expectedChecks) {
    const named = (layout ? latestPerName(dropped.runs.filter(layout.pullRun)) : latest).filter((r) => r.name === name)
    if (named.length === 0 && (layout || !contexts.has(name))) return none
    if (named.some((r) => r.conclusion !== 'success' && r.conclusion !== 'cancelled' && !summaries.includes(r))) return none
    // The same after-label test evaluateChecks applies: a green required check from before the label still blocks, and no rerun of another run lifts that.
    if (requireAfterLabel && !NO_LABEL_RERUN_CHECKS.has(name) && !layout?.countsBeforeLabel(name)) {
      if (named.some((r) => r.conclusion === 'success' && !(labeledAt && r.started_at && r.started_at >= labeledAt))) return none
      if (latestPerContext(statuses).some((x) => x.context === name && !(labeledAt && x.created_at && x.created_at >= labeledAt))) return none
    }
  }
  const byId = new Map(workflowRuns.map((w) => [Number(w.id), w]))
  const ids = new Set()
  const checks = {}
  let settling = false
  for (const r of latest.filter((x) => x.conclusion === 'cancelled')) {
    const own = byId.get(workflowRunIdOf(r))
    if (!own || own.head_sha !== sha || own.workflow_id === undefined || own.workflow_id === null || !own.event) return none
    const newest = workflowRuns
      .filter((w) => w.workflow_id === own.workflow_id && w.event === own.event && w.head_sha === sha && Number(w.id) >= Number(own.id))
      // Another label starts a run of the label's workflow that only skips: it replaced nothing.
      .filter((w) => !(layout?.isNew && layout.isLabelRun(w) && w.status === 'completed' && w.conclusion === 'skipped'))
      .sort((a, b) => Number(b.id) - Number(a.id))[0]
    if (!newest || newest.status !== 'completed' || newest.conclusion !== 'cancelled') return none
    if (!Number.isInteger(newest.run_attempt) || newest.run_attempt < 1 || newest.run_attempt >= MAX_RERUN_ATTEMPT) return none
    if (asked.map(Number).includes(Number(newest.id))) return none
    // A run from before the label is not the labelled run this repository requires, and a rerun would dress it as one.
    if (requireAfterLabel && !(labeledAt && newest.created_at && newest.created_at >= labeledAt)) return none
    const cancelledIn = runs.filter((x) => x.status === 'completed' && x.conclusion === 'cancelled' && workflowRunIdOf(x) === Number(newest.id)).map((x) => x.id)
    if (cancelledIn.length === 0 || cancelledIn.some((id) => !Number.isSafeInteger(id) || id <= 0)) return none
    checks[Number(newest.id)] = [...new Set(cancelledIn)].sort((a, b) => a - b)
    const age = newest.updated_at ? minutesBetween(newest.updated_at, now) : NaN
    // A time more than a few minutes ahead of this Mac's clock is not a time to wait on.
    if (!Number.isFinite(age) || age < -RERUN_SETTLE_MINUTES) return none
    if (age < RERUN_SETTLE_MINUTES) settling = true
    ids.add(Number(newest.id))
  }
  // A red summary of a run that is not being rerun stays red: no rerun of another run lifts it.
  if (summaries.some((r) => !ids.has(workflowRunIdOf(r)))) return none
  if (ids.size === 0 || asked.length + ids.size > MAX_RERUNS_PER_HEAD) return none
  if (Object.values(checks).reduce((n, list) => n + list.length, 0) > MAX_ANNOTATION_READS) return none
  return settling ? { ids: [], settling: true, checks: {} } : { ids: [...ids].sort((a, b) => a - b), settling: false, checks }
}

/** The most recent commit status per context (latest created_at, ties by id). */
export function latestPerContext(statuses) {
  const newest = new Map()
  for (const s of statuses) {
    const seen = newest.get(s.context)
    const newer =
      !seen ||
      (s.created_at ?? '') > (seen.created_at ?? '') ||
      ((s.created_at ?? '') === (seen.created_at ?? '') && Number(s.id ?? 0) > Number(seen.id ?? 0))
    if (newer) newest.set(s.context, s)
  }
  return [...newest.values()]
}

/**
 * Gates (b), (c) and (f): every check and status on the head finished green,
 * and every expected check is present, successful and (optionally) newer than
 * the ready-to-merge label.
 */
/**
 * Checks whose workflow never runs on the `labeled` event (the shared ai-use-trailers caller triggers on
 * opened, synchronize, reopened and ready_for_review), so no run can follow the label. The "after the label"
 * wait skips them: their pre-label result on the same head is the only one there will be (plan row 1.187).
 */
export const NO_LABEL_RERUN_CHECKS = new Set(['trailers / trailers'])

/**
 * Where the ready label starts some required checks in a workflow of their own (the row's `labelStartedChecks`, plan row 1.785:
 * BinderCurve's `e2e-success` in `e2e.yml`), the other required checks run before the label and never again. Which rule a head
 * gets is read from the head, never configured, because pull requests of both kinds are open while the repository changes over:
 *
 *   every check run with a label-started name comes from   | rule
 *   -------------------------------------------------------|----------------------------------------------------------
 *   a `pull_request` run of that workflow (`isNew`)         | that check after the label; the others at any time
 *   that workflow and another one (`mixed`)                 | all after the label. The others were run by the old workflow
 *                                                           | files, whose run before the label may be a cheaper one
 *   another workflow, nowhere, or the runs weren't read     | all after the label
 *
 * Only `pull_request` runs count for a required check of such a row, so a green dispatch on the branch hides no red one. That
 * takes the event of each check's run: while the list is unread, or lacks one of them (`unlisted`), the head waits.
 * Null when the row has no such checks: nothing here then changes a decision.
 */
export function labelLayout({ runs, workflowRuns, sha, labelStarted }) {
  if (!labelStarted) return null
  const byId = new Map((Array.isArray(workflowRuns) ? workflowRuns : []).map((w) => [Number(w.id), w]))
  const names = new Set(labelStarted.checks)
  const pullRun = (r) => {
    const own = byId.get(workflowRunIdOf(r))
    return own && own.event === 'pull_request' && own.head_sha === sha ? own : null
  }
  const isLabelRun = (w) => Boolean(w) && String(w.path).split('@')[0] === `.github/workflows/${labelStarted.workflow}`
  const named = runs.filter((r) => names.has(r.name))
  const isNew = labelStarted.checks.every((name) => named.some((r) => r.name === name)) && named.every((r) => isLabelRun(pullRun(r)))
  return {
    names,
    isNew,
    mixed: named.some((r) => isLabelRun(pullRun(r))) && named.some((r) => !isLabelRun(pullRun(r))),
    isLabelRun,
    pullRun,
    countsBeforeLabel: (name) => isNew && !names.has(name),
    // `waiting` is a run held for a person's approval. It can sit for weeks, so it is not on its way.
    running: [...byId.values()].some((w) => w.event === 'pull_request' && w.head_sha === sha && w.status !== 'completed' && w.status !== 'waiting'),
    read: Array.isArray(workflowRuns),
    unlisted: (r) => workflowRunIdOf(r) !== null && !byId.has(workflowRunIdOf(r)),
  }
}

const RELABEL = `Take \`${READY_LABEL}\` off and put it back: that starts a new run.`

export function evaluateChecks({ runs, statuses, expectedChecks, graceOver, labeledAt = undefined, requireAfterLabel = false, workflowRuns = undefined, sha = undefined, labelStarted = null, labelGraceOver = false }) {
  const blocks = []
  if (!Array.isArray(runs) || !Array.isArray(statuses)) {
    return [{ key: 'checks-unreadable', kind: 'wait', reason: 'could not read the checks on this head' }]
  }
  // Only the latest run of each name is judged; older runs of it are history.
  const dropped = dropSupersededCancels(runs, workflowRuns, sha)
  const others = latestPerName(dropped.runs)
  const waitingCancels = others.filter((r) => dropped.waiting.has(r))
  const otherStatuses = latestPerContext(statuses)

  const pending = [
    ...others.filter((r) => r.status !== 'completed').map((r) => r.name),
    ...waitingCancels.map((r) => `${r.name} (cancelled; a later run or attempt of its workflow may replace it)`),
    ...otherStatuses.filter((s) => s.state === 'pending').map((s) => s.context),
  ]
  const failed = [
    ...others
      .filter((r) => r.status === 'completed' && !OK_CONCLUSIONS.has(r.conclusion) && !waitingCancels.includes(r))
      .map((r) => `${r.name} (${r.conclusion ?? 'no conclusion'})`),
    ...otherStatuses.filter((s) => s.state !== 'pending' && s.state !== 'success').map((s) => `${s.context} (${s.state})`),
  ]
  if (failed.length > 0) {
    blocks.push({ key: 'checks-failed', kind: 'fail', reason: `checks did not pass on this head: ${failed.join(', ')}` })
  }
  if (pending.length > 0) {
    blocks.push({ key: 'checks-pending', kind: 'wait', reason: `checks still running: ${pending.join(', ')}` })
  }

  const layout = labelLayout({ runs, workflowRuns, sha, labelStarted: requireAfterLabel ? labelStarted : null })
  if (layout && (!layout.read || runs.some((r) => expectedChecks.includes(r.name) && layout.unlisted(r)))) {
    blocks.push({ key: 'workflow-runs-unread', kind: 'wait', reason: 'could not read the workflow run behind every required check on this head' })
    return blocks
  }
  // With isNew the superseded cancels of the label's checks are judged too: one that nothing posted again must not uncover an older green one.
  const judged = layout ? latestPerName(runs.filter((r) => layout.pullRun(r) && ((layout.isNew && layout.names.has(r.name)) || dropped.runs.includes(r)))) : others
  const hidden = judged.filter((r) => layout && expectedChecks.includes(r.name) && !others.includes(r) && (r.status !== 'completed' || dropped.waiting.has(r)))
  if (hidden.length > 0) {
    blocks.push({ key: 'checks-pending', kind: 'wait', reason: `required checks still running: ${hidden.map((r) => r.name).join(', ')}` })
  }
  // A run that hasn't posted its checks yet may be the older workflow files' own, which would make this head a mixed one.
  if (layout?.isNew && layout.running) blocks.push({ key: 'checks-pending', kind: 'wait', reason: 'a workflow run of this pull request is still going' })

  const missing = []
  const notSuccess = []
  const beforeLabel = []
  for (const name of expectedChecks) {
    const matchedRuns = judged.filter((r) => r.name === name)
    const matchedStatuses = layout ? [] : otherStatuses.filter((s) => s.context === name)
    if (matchedRuns.length + matchedStatuses.length === 0) {
      missing.push(name)
      continue
    }
    for (const r of matchedRuns) {
      if (r.status === 'completed' && r.conclusion !== 'success' && !dropped.waiting.has(r)) notSuccess.push(`${name} (${r.conclusion ?? 'no conclusion'})`)
      if (requireAfterLabel && !NO_LABEL_RERUN_CHECKS.has(name) && !layout?.countsBeforeLabel(name) && !(labeledAt && r.started_at && r.started_at >= labeledAt)) beforeLabel.push(name)
    }
    for (const s of matchedStatuses) {
      if (s.state !== 'pending' && s.state !== 'success') notSuccess.push(`${name} (${s.state})`)
      if (requireAfterLabel && !NO_LABEL_RERUN_CHECKS.has(name) && !(labeledAt && s.created_at && s.created_at >= labeledAt)) beforeLabel.push(name)
    }
  }
  if (layout) return [...blocks, ...labelStartedBlocks({ layout, labeledAt, beforeLabel, notSuccess, missing, idle: pending.length + hidden.length === 0, labelGraceOver, graceOver })]
  if (requireAfterLabel && !labeledAt) {
    blocks.push({ key: 'label-time-unknown', kind: 'wait', reason: `could not tell when ${READY_LABEL} was added` })
  } else if (beforeLabel.length > 0) {
    // The repo re-runs its full gate when the label is added. A result from
    // before that is the cheaper per-push gate, so wait for the re-run rather
    // than judge it.
    blocks.push({
      key: 'checks-before-label',
      kind: 'wait',
      reason: `waiting for checks to re-run after ${READY_LABEL} was added: ${[...new Set(beforeLabel)].join(', ')}`,
    })
  } else if (notSuccess.length > 0) {
    blocks.push({ key: 'expected-not-success', kind: 'fail', reason: `required checks did not succeed: ${notSuccess.join(', ')}` })
  }
  if (missing.length > 0) {
    blocks.push({
      key: 'expected-missing',
      kind: pending.length > 0 || !graceOver ? 'wait' : 'fail',
      reason: `required checks never appeared on this head: ${missing.join(', ')}`,
    })
  }
  return blocks
}

/**
 * The required-check blocks where a label starts some of them (labelLayout). A check that is absent, or only there from before
 * the label, waits while something may still post it. Once nothing is running and the label and the head are both past the
 * grace, nothing will: that is a refusal with its way out. The key carries the label's time, so the comment is made again when
 * the way out was tried and the run is missing again.
 */
function labelStartedBlocks({ layout, labeledAt, beforeLabel, notSuccess, missing, idle, labelGraceOver, graceOver }) {
  const blocks = []
  const old = [...new Set(beforeLabel)]
  const absent = missing.filter((name) => layout.names.has(name))
  const others = missing.filter((name) => !layout.names.has(name))
  const awaited = [...new Set([...old, ...absent])]
  if (!labeledAt) {
    blocks.push({ key: 'label-time-unknown', kind: 'wait', reason: `could not tell when ${READY_LABEL} was added` })
  } else if (awaited.length > 0 && idle && !layout.running && labelGraceOver) {
    const wayOut = layout.mixed ? 'This head was also checked by an older version of the workflows, so its other checks do not count. Merge the default branch into this branch and push.' : old.some((name) => !layout.names.has(name)) ? `${RELABEL} If this branch is older than a change to the workflows, merge the default branch into it and push instead.` : RELABEL
    const label = awaited.filter((name) => layout.names.has(name))
    const rest = awaited.filter((name) => !layout.names.has(name))
    blocks.push({
      key: `label-run-missing-${labeledAt.replace(/\D/g, '')}`,
      kind: 'fail',
      ...(layout.mixed ? {} : { noStall: true }), // only the label brings the run
      reason: `stuck: no result since ${READY_LABEL} was added for ${(label.length > 0 ? label : rest).join(', ')}, and nothing is running that would post one. ${label.length > 0 && rest.length > 0 ? `Also from before the label: ${rest.join(', ')}. ` : ''}${wayOut}`,
    })
  } else if (awaited.length > 0) {
    blocks.push({ key: 'checks-before-label', kind: 'wait', reason: `waiting for checks to run after ${READY_LABEL} was added: ${awaited.join(', ')}` })
  }
  // A result from before the label that has to come again is awaited above, not judged.
  const bad = notSuccess.filter((x) => !old.includes(x.replace(/ \([^()]*\)$/, '')))
  if (labeledAt && bad.length > 0) {
    const relabel = bad.some((x) => [...layout.names].some((name) => ['cancelled', 'skipped', 'neutral'].some((c) => x === `${name} (${c})`)))
    // Where only the label's workflow runs after the label, relabelling brings no other check back.
    const rerun = layout.isNew && bad.some((x) => x.endsWith(' (cancelled)') && !layout.names.has(x.slice(0, -' (cancelled)'.length)))
    blocks.push({
      key: relabel ? `expected-not-success-${labeledAt.replace(/\D/g, '')}` : 'expected-not-success',
      kind: 'fail',
      reason: `required checks did not succeed: ${bad.join(', ')}${relabel ? `. ${RELABEL}` : ''}${rerun ? '. For a cancelled check the label does not start, rerun its workflow run or push.' : ''}`,
    })
  }
  if (others.length > 0) {
    blocks.push({ key: 'expected-missing', kind: !idle || layout.running || !graceOver ? 'wait' : 'fail', reason: `required checks never appeared on this head: ${others.join(', ')}` })
  }
  return blocks
}

/** Run one of the verification kit's gate scripts. They only GET, except review-status, which fetches into the clone it is given. */
export function runGateScript(ctx, script, args, extraEnv = {}) {
  const env = { ...ctx.baseEnv, GH_TOKEN: ctx.token, ...extraEnv }
  delete env.GITHUB_EVENT_PATH
  return ctx.runner.run({
    kind: 'gate',
    cmd: ctx.nodePath,
    args: [script, ...args],
    cwd: dirname(script),
    env,
    timeoutMs: ctx.config.gateTimeoutSeconds * 1000,
  })
}

/**
 * Is this a verdict worth remembering? A pass (exit 0) always is. A "no" (exit
 * 1) only from review-status with its verdict line: assert-checks-started and
 * check-closing-keywords also exit 1 when they could not read GitHub, and a
 * transient failure must clear on the next pass, not 10 minutes later.
 */
function cacheable(ctx, script, r) {
  if (r.timedOut || r.error) return false
  if (r.code === 0) return true
  return r.code === 1 && script === ctx.config.scripts.reviewStatus && /^#\d+\s+(findings|not-run)\b/m.test(r.stdout ?? '')
}

/**
 * Run a gate script, or reuse its output for the same inputs (cache.mjs).
 * `memo.inputs` names everything the answer depends on that the bot can see;
 * `memo.fresh` forces a real run (the re-check before a merge), and
 * `memo.used` records that a remembered answer was given. Each script makes
 * its own REST calls with the same token, so none starts on a spent quota.
 */
async function gate(ctx, script, args, extraEnv, memo) {
  const key = memo && ctx.readCache ? `${script}|${args.join(' ')}|${memo.inputs}` : null
  if (key && !memo.fresh) {
    const hit = ctx.readCache.getGate(key)
    if (hit) {
      memo.used = true
      if (ctx.gateStats) ctx.gateStats.cached += 1
      return hit
    }
  }
  const low = ctx.github.lowQuota?.()
  if (low) throw new RateLimitError(low)
  const result = await runGateScript(ctx, script, args, extraEnv)
  if (ctx.gateStats) ctx.gateStats.ran += 1
  if (key && cacheable(ctx, script, result)) ctx.readCache.setGate(key, result)
  return result
}

/** Everything about the checks on a head that could change a gate script's answer. */
export function checksDigest(runs, statuses) {
  const lines = [
    ...runs.map((r) => `r ${r.id ?? ''} ${r.name} ${r.status} ${r.conclusion ?? ''} ${r.started_at ?? ''}`),
    ...statuses.map((s) => `s ${s.id ?? ''} ${s.context} ${s.state} ${s.created_at ?? ''}`),
  ].sort()
  return createHash('sha1').update(lines.join('\n')).digest('hex').slice(0, 16)
}

const firstLine = (result, redactor) => {
  const text = `${result.stderr ?? ''}\n${result.stdout ?? ''}\n${result.error ?? ''}`
  const line = text
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l && !/^[✗✓]?\s*$/.test(l))
  return redactor.apply(line ?? (result.timedOut ? 'timed out' : `exit ${result.code}`)).slice(0, 300)
}

/**
 * Does a reviewer thread open with Low and a delimiter: `Low: x`, `Low. x`, `Low - x`, `**Low** x`,
 * `Severity: Low. x`? Fail closed: anything else is counted as Medium (High, Medium, plain prose, an empty
 * body, `Lowering x`, `Low-risk`, `Low/Medium: x`, `Low to Medium`, `Low (High if x)`, `[Low] x`).
 */
export const opensWithLow = (body) => /^[^a-z]*(?:severity\b[^a-z]*)?low(?:\*\*|[:.]|\s?[-–—]\s)/i.test(String(body ?? '').trim())

/**
 * Parse review-status's first line: `#N  state  detail`. It exits 0 only for
 * `clean`, 1 for `findings` or `not-run`, 2 when GitHub cannot be read.
 * Anything else is undetermined.
 */
export function parseReviewStatus(result, prNumber) {
  const m = /^#(\d+)\s+(clean|findings|not-run)\s*(.*)$/m.exec(result.stdout ?? '')
  if (!m || Number(m[1]) !== prNumber) return { state: 'undetermined', detail: 'unrecognised output from review-status' }
  let state = m[2]
  // Past the review round cap a Low-only round prints `clean ... triage by reply` (plan row 5.8).
  // That is findings with a relief for the human gate, not a clean review: the bot still needs
  // `requireClean` and every thread answered, so it reads it as findings.
  if (state === 'clean' && /triage by reply/.test(m[3])) {
    if (result.code !== 0 || result.timedOut || result.error) return { state: 'undetermined', detail: `printed clean but exited ${result.code}` }
    return { state: 'findings', detail: m[3], relief: true }
  }
  // Exit code and printed state must agree; if they do not, trust neither.
  if (result.code !== (state === 'clean' ? 0 : 1) || result.timedOut || result.error) {
    return { state: 'undetermined', detail: `printed ${state} but exited ${result.code}` }
  }
  return { state, detail: m[3] }
}

/**
 * A reviewer thread is triaged when it is resolved, or when an allowlisted
 * login replied after the reviewer's latest comment in it. Sessions cannot
 * resolve review threads in the permission mode they run in, so a reply is the
 * other way to show a person (or their session) read the finding. A reply that
 * predates the reviewer's latest comment answered something earlier, not what
 * is there now.
 */
export function isTriaged(thread, allowedAuthors) {
  if (thread.isResolved === true) return true
  return repliedAfterReviewer(thread, allowedAuthors)
}

/** An allowlisted login replied in the thread after the reviewer's latest comment in it. Resolving is not a reply. */
export function repliedAfterReviewer(thread, allowedAuthors) {
  const comments = Array.isArray(thread.comments) ? thread.comments : []
  const reviewerTimes = comments.filter((c) => isReviewerUser(c.author)).map((c) => c.createdAt)
  // Without a timestamp for every reviewer comment there is nothing to compare a reply to.
  if (reviewerTimes.length === 0 || reviewerTimes.some((t) => !t)) return false
  const latestReviewer = reviewerTimes.sort().pop()
  return comments.some((c) => allowedAuthors.includes(c.author) && c.createdAt && c.createdAt > latestReviewer)
}

/**
 * Prose for rule 1.350 (e): Markdown, by extension. That takes in Markdown agents load as instructions (REVIEW.md, CLAUDE.md,
 * SKILL.md, rules under claude-home), which the rule names as prose; a Low there is answered in its thread. Anything else, a
 * path-less thread included, is code (fail closed).
 */
export const isProsePath = (path) => typeof path === 'string' && /\.(?:md|markdown)$/i.test(path)

/**
 * Rule 1.350 (e), plan row 1.352: on a Low-strict control-plane PR a Low on a prose file is answered in its thread. The
 * thread opens with Low, sits on a Markdown file, and has an allowlisted reply after the reviewer's latest comment.
 * A Low on code, a Medium or High anywhere, or an unanswered prose Low still needs a clean review of a new head.
 */
export const isAnsweredProseLow = (thread, allowedAuthors) => opensWithLow(thread.body) && isProsePath(thread.path) && repliedAfterReviewer(thread, allowedAuthors)

/**
 * The tokens review-status prints after a verdict on the head (scripts/lib/reviewVerdict.mjs gateTokens):
 * `[blocking=<m> verdicts=<k> headBlocking=<x>]`. A missing or `?` value reads null.
 */
export function gateTokensOf(detail) {
  const m = /\[blocking=(\d+|\?) verdicts=(\d+|\?) headBlocking=(\d+|\?)\]/.exec(String(detail ?? ''))
  const n = (v) => (v === undefined || v === '?' ? null : Number(v))
  return { blocking: n(m?.[1]), verdicts: n(m?.[2]), headBlocking: n(m?.[3]) }
}

/** The reviewer's threads raised on the commit a verdict read: the head itself, or the older head named in `detail`. */
function threadsOnReviewed(threads, sha, detail) {
  const reviewed = /Claude reviewed ([0-9a-f]{7,40})\b/.exec(detail ?? '')?.[1] ?? sha
  return {
    reviewed,
    onHead: threads.filter((t) => {
      const c = t.comments?.[0]?.commit
      return typeof c === 'string' && (c === sha || c.startsWith(reviewed))
    }),
  }
}

/**
 * Gate (d). The PR's final head must have a Claude review (claude-review.yml,
 * read by review-status.mjs): clean, or with findings whose every reviewer
 * thread is triaged. An unreviewed head always waits, however many reviews
 * earlier heads had.
 *
 * The bot never asks for a review. Whether a push needs one is a judgement
 * (~/.claude/rules/shipping.md: a clean merge of main, a regenerated file, a
 * moved pin or budget number, or a lint fix does not), so an unreviewed head
 * gets one comment saying what a person can do, after the automatic review on
 * open or ready-for-review has had time to land.
 *
 * Returns `{blocks}`.
 */
/** The local clone review-status judges merges of main in: a deploy row's sourceDir, else the one under sourceRoot. */
const cloneDir = (ctx, repo) => repo.sourceDir ?? (ctx.config.sourceRoot && repo.dir ? join(ctx.config.sourceRoot, repo.dir) : null)

async function reviewGate(ctx, repo, pr, sha, { headSince, memo, draft = false, requireClean = false, cleanWhy = null, controlPlane = null, lowTriage = false, seen = null }) {
  // Why a clean review is required, for the refusal text: the bot readied it in a deploying repo, or the base asks for it (EXTRA_BASES).
  const whyClean = cleanWhy ?? 'The bot readies or readied this pull request itself and the repo deploys'
  const now = ctx.clock.now()
  // --clone lets review-status accept a head that only adds clean merges of main to a clean-reviewed head.
  const script = await gate(ctx, ctx.config.scripts.reviewStatus, ['--pr', String(pr.number), '--repo', repo.slug, ...(cloneDir(ctx, repo) ? ['--clone', cloneDir(ctx, repo)] : [])], {}, memo)
  const status = parseReviewStatus(script, pr.number)
  if (seen) seen.reviewStatus = status
  if (seen) seen.baseMerges = baseMergesFrom(script.stdout)
  // For the board only (lib/board.mjs): review-status's own verdict on this head.
  if (seen) seen.review = status.state
  if (status.state === 'undetermined') {
    return { blocks: [{ key: 'review-undetermined', kind: 'wait', reason: `Claude review state unknown: ${ctx.redactor.apply(status.detail)}` }] }
  }
  if (status.state === 'clean') {
    // A forced re-review (`claude review force`) can read the SAME head clean while the reviewer's threads from its first review of
    // that head still stand. On a strict pull request those threads were raised on this commit, so a clean verdict doesn't lift them
    // (plan row 1.305). A merge of main reads clean with every thread on an earlier commit, and passes.
    if (requireClean || controlPlane || lowTriage) {
      const threads = (await ctx.github.listReviewThreads(repo.slug, pr.number)).filter((t) => isReviewerUser(t.author))
      // The commit the clean verdict READ, which review-status prints: the head itself, or the older head whose clean review a
      // head of clean merges of main inherits. Comparing to the PR head would let a merge of main shed a forced-clean head's threads.
      // Unreadable: fall back to the head, as before.
      const { reviewed, onHead } = threadsOnReviewed(threads, sha, status.detail)
      // Row 1.352: a control-plane PR's answered prose Lows on that commit don't hold it. A bot-readied PR in a deploying repo still does.
      // Every verdict on this head must carry blocking=0: a Medium or High one review left only in its verdict comment has no thread here.
      const answeredProse = !requireClean && gateTokensOf(status.detail).headBlocking === 0 && onHead.every((t) => isAnsweredProseLow(t, ctx.config.allowedAuthors))
      if (onHead.length > 0 && !answeredProse && lowTriage && !requireClean) {
        const headBlocking = gateTokensOf(status.detail).headBlocking
        const fix =
          headBlocking !== 0
            ? `A verdict on that commit read blocking=${headBlocking ?? '?'} (a Medium or High, or a count ship-bot can't read), so a reply lifts nothing: push a fix and get a clean review of the new commit.`
            : DOCS_FIX.threads
        return { blocks: [{ key: DOCS_KEY, kind: 'fail', reason: `The Claude reviewer reads this head clean, but ${onHead.length} of its thread(s) were raised on the commit it reviewed (${reviewed.slice(0, 7)}). ${DOCS_TRIAGE_WHY}, so each of them must be a Low with a reply after the reviewer's latest comment in it, and every verdict on that commit must read blocking=0. ${fix}` }] }
      }
      if (onHead.length > 0 && !answeredProse && (requireClean || (threads.some((t) => !opensWithLow(t.body)) && (await controlPlane())))) {
        return {
          blocks: [
            {
              key: 'review-not-clean',
              kind: 'fail',
              reason: `The Claude reviewer reads this head clean, but ${onHead.length} of its thread(s) were raised on the commit it reviewed (${reviewed.slice(0, 7)}), and this pull request merges only on a clean review of a new head (${cleanWhy ?? 'a control-plane pull request that ever had a Medium or High, or one the bot readied itself in a deploying repository'}). A forced re-review of the same head doesn't lift them: push a fix, even for a Low, and get a clean review of the new commit.${requireClean ? '' : ' A reply answers a Low on a Markdown file only when every verdict on that commit read blocking=0 and the clean verdict is its own, not one inherited through merges of main.'}`,
            },
          ],
        }
      }
    }
    return { blocks: [] }
  }

  if (status.state === 'not-run') {
    // A draft gets no automatic review, so the bot asks for one (bot.mjs
    // comments `claude review` once per head) and waits for the next pass.
    if (draft) return { blocks: [{ key: 'draft-review-request', kind: 'request', reason: `the Claude reviewer has not run on this head (${sha.slice(0, 7)})` }] }
    if (minutesBetween(headSince, now) < ctx.config.reviewGraceMinutes) {
      return { blocks: [{ key: 'review-grace', kind: 'wait', reason: "giving the Claude reviewer's automatic review time to land" }] }
    }
    return {
      blocks: [
        {
          key: 'review-not-run',
          kind: 'fail',
          noStall: true, // only a comment on the pull request brings a review; a pushed fix is a new unreviewed head
          reason: [
            `The Claude reviewer has not reviewed this head (${sha.slice(0, 7)}), and nothing merges without a review of the final head, except a head that only adds clean merges of main (below). The bot never asks for one itself.`,
            '- If the commits since the last review changed code someone wrote, comment `claude review` here. The bot merges once that review is clean, or every finding has an answer.',
            '- A head that only adds conflict-free merges of main to a head whose newest review was clean reads clean without a new review. If this head did not (the newest review had findings, even Lows answered by reply; a merge needed a conflict resolution; or the clone is missing or lacks the tip of main), comment `claude review`. A fetch that fails is retried on the next pass.',
            '- If they regenerated files, moved a pin or budget number, or fixed lint, say so here and comment `claude review` anyway: the bot cannot tell which kind a push was, and it merges on that review.',
            '- If this repository has no Claude reviewer yet, a session merges it after reading the diff.',
          ].join('\n'),
        },
      ],
    }
  }

  // A pull request the bot readied itself, in a repo that deploys, merges on
  // a clean review only. Every session posts as the owner's login, so "every
  // finding has an answer" proves no person read it (plan row 1.12). The same holds for a pull request
  // that changes control-plane paths while a Medium or High reviewer thread stands: .github 164 merged
  // at 19:08 ET on 13 November 2026 with 5 threads open, each "answered" by the session that wrote it.
  let strict = requireClean
  let proseWhy = null
  // What lifts the refusal on a docs-only pull request (lowTriage), named per reason: a reply lifts only an unanswered Low.
  let docsFix = null
  // A docs-only pull request into an extra base with `docsTriage` (lowTriage) takes the row 1.352 test below on every head,
  // whatever its paths and thread history: a Medium or High never merges, and each Low is answered in its own thread.
  if (!strict && (controlPlane || lowTriage)) {
    // Low-strict (shipping.md, "Review in the inner loop"; plan row 1.305): a control-plane PR that EVER had a Medium or High
    // merges only on a clean review, every Low on it fixed with a push. So a resolved Medium or High counts, even one fixed on an
    // earlier commit: the head's findings are then Lows or Mediums, and only a clean review of a new head lifts them.
    // (A clean head returned above, so a resolved earlier Medium never blocks a clean review of a new head.)
    const all = (await ctx.github.listReviewThreads(repo.slug, pr.number)).filter((t) => isReviewerUser(t.author))
    if (lowTriage || (all.some((t) => !opensWithLow(t.body)) && (await controlPlane()))) {
      strict = true
      // Rule 1.350 (e), plan row 1.352: Low-strict covers code. When every finding this head's review raised is a Low on a
      // Markdown file answered in its thread, the PR merges on those replies. Fail closed, in this order:
      // - this head has exactly one verdict, with blocking=0, so no Medium or High sits only in a verdict comment (two reviews of
      //   one head could pair an old Low thread with a new thread-less finding). Accepted gap: a run that died before its verdict
      //   can leave threads, so a retry's thread-less Low (never a Medium or High) can still pair with them;
      // - its finding count is readable and no more than the threads raised on the reviewed commit (a finding only in the verdict
      //   comment, or one added to an older thread, has no thread here to judge);
      // - each of those threads is an answered Markdown Low, and every reviewer thread on the PR is resolved or answered.
      const { onHead } = threadsOnReviewed(all, sha, status.detail)
      const tokens = gateTokensOf(status.detail)
      const count = /(\d+)\s+(?:Low\s+)?finding\(s\)/.exec(status.detail ?? '')?.[1]
      const [why, fix] =
        tokens.blocking !== 0 || tokens.verdicts !== 1
          ? [`the verdict must be this head's only one and read blocking=0 (read blocking=${tokens.blocking ?? '?'}, verdicts=${tokens.verdicts ?? '?'})`, tokens.blocking === 0 ? DOCS_FIX.verdicts : DOCS_FIX.blocking]
          : count === undefined || Number(count) === 0 || Number(count) > onHead.length
            ? [`the verdict's ${count ?? '?'} finding(s) don't all have a thread raised on the reviewed commit (${onHead.length})`, DOCS_FIX.noThread]
            : !onHead.every((t) => isAnsweredProseLow(t, ctx.config.allowedAuthors))
              ? ['a finding on this head is a Medium, a High, a Low on code, or a Markdown Low with no reply after the reviewer\'s latest comment', DOCS_FIX.threads]
              : !all.every((t) => isTriaged(t, ctx.config.allowedAuthors))
                ? ['a reviewer thread from an earlier commit has no reply after the reviewer\'s latest comment and is not resolved', DOCS_FIX.earlier]
                : [null, null]
      if (why === null) return { blocks: [] }
      proseWhy = why
      docsFix = fix
    }
  }
  if (strict && lowTriage && !requireClean) {
    return { blocks: [{ key: DOCS_KEY, kind: 'fail', reason: `The Claude reviewer reported findings on this head (${ctx.redactor.apply(status.detail)}). ${DOCS_TRIAGE_WHY}, so it merges when this head's one verdict reads blocking=0 and every finding is a Low with a reply in its thread, but not here: ${proseWhy}. ${docsFix}` }] }
  }
  if (strict) {
    return {
      blocks: [
        {
          key: 'review-not-clean',
          kind: 'fail',
          reason: `The Claude reviewer reported findings on this head (${ctx.redactor.apply(status.detail)}). ${requireClean ? whyClean : 'This pull request changes control-plane paths and a Medium or High thread was raised on it at some point (a thread that does not open with Low counts as Medium, resolved or not; fix whatever this head still has, Lows on code included, then get a clean review; a Low on a Markdown file is answered by a reply in its thread)'}, so it merges only on a clean review: push a fix and get a clean review of the new commit. ${requireClean ? 'A reply or resolving a thread does not lift this.' : `A reply does not lift a Medium, a High or a Low on code, nor does resolving a thread. Fix each with a push; a Medium or High raised on any earlier commit still counts. When this head's only findings are Lows on Markdown files, a reply in each thread answers them${proseWhy ? `, but not here: ${proseWhy}` : ''}.`} A change that must merge with its findings goes in a fresh pull request that a session labels after reading them.`,
        },
      ],
    }
  }

  // Reviewed with findings: pass only once every reviewer thread on the PR
  // has an answer from a person.
  const threads = await ctx.github.listReviewThreads(repo.slug, pr.number)
  const reviewerThreads = threads.filter((t) => isReviewerUser(t.author))
  const open = reviewerThreads.filter((t) => !isTriaged(t, ctx.config.allowedAuthors))
  if (open.length > 0) {
    const list = open.map((t) => `- ${t.path ?? '(general)'}${t.line ? `:${t.line}` : ''} ${t.url}`).join('\n')
    return {
      blocks: [
        {
          key: 'review-threads',
          kind: 'fail',
          reason: `The Claude reviewer reported findings; ${open.length} of its comment thread(s) have no answer yet. Reply to each (saying what was done or why it is fine) or resolve it:\n${list}`,
        },
      ],
    }
  }
  if (reviewerThreads.length === 0) {
    // Findings with no thread to resolve: nothing a person could have triaged.
    return {
      blocks: [
        {
          key: 'review-findings-no-threads',
          kind: 'fail',
          reason: `The Claude reviewer reported findings (${ctx.redactor.apply(status.detail)}) but left no review thread to resolve; a person must look`,
        },
      ],
    }
  }
  return { blocks: [] }
}

/** Why a docs-only pull request merges on answered Lows, for the refusal text (EXTRA_BASES `docsTriage`). */
const DOCS_TRIAGE_WHY = "Every file this pull request changes is Markdown under its base's docs folders"
/**
 * The docs-only refusal's own comment key (postOnce keys on it), so a head first refused under the clean rule still gets
 * this text. bot.mjs syncNeedsFix reads it as a review block; evaluateReview's 3-head stop doesn't count it as Low-strict.
 */
export const DOCS_KEY = 'docs-not-triaged'
/** What lifts a docs-only refusal, by reason. */
const DOCS_FIX = Object.freeze({
  blocking: 'A Medium or High (or a verdict ship-bot cannot read) takes a push and a clean review of the new commit; a reply lifts nothing.',
  verdicts: 'This head has more than one verdict, so a reply lifts nothing: push a new commit and answer the Lows its one review raises.',
  noThread: 'A finding with no thread (one only in the verdict comment or about the pull request body) cannot be answered by a reply: fix it and push, or, for a pull request body Low that is the head\'s only finding, edit the body and comment `claude review force`.',
  threads: "Reply in each Low's thread after the reviewer's latest comment; resolving a thread raised on this head does not answer it. A Medium or High takes a push and a clean review of the new commit.",
  earlier: 'Reply in that thread or resolve it: a thread from an earlier commit takes either.',
})

/**
 * The comment Desk posts on a pull request when it starts the fresh session after a 3-head stop (rule 1.350, plan row 1.373):
 * the whole body is this line, from an allowlisted login. Heads count again from the first head reviewed after it.
 *
 * Trust: every session posts as the owner's login, so ship-bot can't tell Desk's comment from the stopped session's. The rule
 * gives the line to Desk alone; it is honoured only once the count it closes is stopped, so it can't be used to dodge the
 * stop beforehand.
 */
export const FRESH_SESSION_LINE = '3-head stop: fresh session'
const isFreshSessionLine = (c, allowedAuthors) => allowedAuthors.includes(c?.user?.login) && String(c.body ?? '').trim() === FRESH_SESSION_LINE
/** A copy of scripts/lib/reviewVerdict.mjs's MARKER; test/threeHeadStop.test.mjs pins the two together. */
export const VERDICT_RE = /<!--\s*claude-review\s+head=([0-9a-f]{40})\s+findings=(\d+)(?:\s+blocking=(\d+))?\s*-->/
/** The reviewer's verdict comments come from the job's GITHUB_TOKEN (scripts/lib/reviewVerdict.mjs REVIEW_BOT_LOGIN). */
const isVerdictComment = (c) => c?.user?.login === 'github-actions[bot]'

/**
 * A head can't merge past its findings when any verdict on it was blocking (High or Medium; a verdict line with no blocking
 * count counts as blocking), or, on a Low-strict pull request, when any verdict on it had findings. The worst verdict counts:
 * a forced clean re-review doesn't undo the stop.
 */
const cantMergePast = (h, strict) => h.worst.blocking || (strict && h.worst.findings)

/**
 * The reviewed heads review-status names as clean merges of the base on top of the head reviewed before them (its second line,
 * `  base-merges: <sha> <sha>` or `  base-merges: none`; plan row 1.662). It alone judges a merge. Null when it judged none: no
 * line (an older script, no usable clone), a line this can't read whole, or more than one.
 */
export function baseMergesFrom(stdout) {
  const lines = String(stdout ?? '').split('\n').filter((l) => l.includes('base-merges:'))
  const m = lines.length === 1 ? /^ {2}base-merges: (none|[0-9a-f]{40}(?: [0-9a-f]{40})*)$/.exec(lines[0]) : null
  return m && new Set(m[1] === 'none' ? [] : m[1].split(' '))
}

/**
 * Rule 1.350's 3-head stop, read from the pull request's comments (plan row 1.373). Pure: no GitHub or git reads.
 *
 * A count runs from the pull request's opening, and again from each fresh-session line posted while the count before it was
 * stopped (a line posted earlier is ignored). Its heads are the distinct heads whose FIRST verdict ever lands in it, in order,
 * so a forced re-review of an older head after the line doesn't start a new count.
 *
 * What a reviewed head adds to its count (plan row 1.662; `baseMerges` is baseMergesFrom's set, null when nobody judged them):
 *
 *   the reviewed head                              | counts | its verdict
 *   -----------------------------------------------|--------|-------------------------------------------------------
 *   new work, a hand-resolved merge, can't be told | yes    | is its round's
 *   clean base merge, first head of its count      | yes    | is its round's (a fresh session may push only that)
 *   clean base merge, any other: blocking          | no     | goes to the round under it, and its own gate holds it
 *   clean base merge, any other: clean or Low      | no     | its own gate only
 *
 * A round is a counted head and the base merges on top of it. R3 is the count's third round. It can't be merged past when its
 * counted head can't, or when a merge in it had a blocking finding.
 *
 *   rounds in the count   | current head         | R3                                | state
 *   ----------------------|----------------------|-----------------------------------|----------------------------------
 *   1 or 2                | any                  | n/a                               | null (its own gate still holds it)
 *   0, after a line       | any                  | n/a                               | 'waiting' (no fresh head reviewed yet)
 *   0, no line            | any                  | n/a                               | null
 *   3 or more             | R3's counted head    | no merge in it had a blocking one | 'atThird' (the caller reads its gate)
 *   3 or more             | R3's counted head    | a merge in it had a blocking one  | 'stopped'
 *   3 or more             | any other            | can't be merged past              | 'stopped'
 *   3 or more             | any other            | can be merged past                | null
 *
 * With `baseMerges` null every head counts. That isn't always the stricter count (a clean merge can be the third head), so
 * `unsure` says when leaving merges out could stop what this count doesn't: a head from the third ever reviewed on can't be merged
 * past. It looks across fresh-session lines, because which of them count depends on the merges too.
 *
 * Returns `{ state, third, heads, merges, distinct, unsure }`: `heads` counted and `merges` not counted in the current count,
 * `distinct` heads ever reviewed. `third.worst` is R3's.
 */
export function threeHeadStop(comments, sha, allowedAuthors, { strict = false, baseMerges = null } = {}) {
  const at = (c) => String(c?.created_at ?? '')
  const list = [...(Array.isArray(comments) ? comments : [])].sort((a, b) => (at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0))
  // A count is every head first reviewed in it, in order, each with its own worst verdict.
  const epochs = [[]]
  // Every head ever reviewed, in order, with its worst verdict over all its reviews.
  const everyHead = new Map()
  const roundsOf = (epoch) => {
    const rounds = []
    for (const h of epoch) {
      if (rounds.length > 0 && baseMerges?.has(h.head)) rounds[rounds.length - 1].merges.push(h)
      else rounds.push({ head: h.head, own: h.worst, merges: [] })
    }
    return rounds.map((r) => {
      const mergeBlocking = r.merges.some((h) => h.worst.blocking)
      return { head: r.head, mergeBlocking, worst: { findings: r.own.findings || mergeBlocking, blocking: r.own.blocking || mergeBlocking } }
    })
  }
  for (const c of list) {
    const epoch = epochs[epochs.length - 1]
    if (isFreshSessionLine(c, allowedAuthors)) {
      const third = roundsOf(epoch)[2]
      if (third && cantMergePast(third, strict)) epochs.push([])
      continue
    }
    if (!isVerdictComment(c)) continue
    const m = VERDICT_RE.exec(c.body ?? '')
    if (!m) continue
    // Each verdict is judged on its own: it has findings, and it is blocking when it has findings and its blocking count is above 0
    // or missing. A clean verdict is never blocking, token or not.
    const findings = Number(m[2]) > 0
    const blocking = findings && (m[3] === undefined || Number(m[3]) > 0)
    const ever = everyHead.get(m[1])
    everyHead.set(m[1], { worst: { findings: findings || Boolean(ever?.worst.findings), blocking: blocking || Boolean(ever?.worst.blocking) } })
    if (!ever) {
      epoch.push({ head: m[1], worst: { findings, blocking } })
      continue
    }
    // A later verdict on a head of this count can only worsen it; one on a head from an earlier count doesn't count here.
    const own = epoch.find((h) => h.head === m[1])
    if (own) {
      own.worst.findings ||= findings
      own.worst.blocking ||= blocking
    }
  }
  const cur = epochs[epochs.length - 1]
  const rounds = roundsOf(cur)
  const third = rounds[2] ?? null
  const unsure = baseMerges === null && [...everyHead.values()].slice(2).some((h) => cantMergePast(h, strict))
  const base = { heads: rounds.length, merges: cur.length - rounds.length, distinct: everyHead.size, third, unsure }
  if (!third) return { ...base, state: cur.length === 0 && epochs.length > 1 ? 'waiting' : null }
  if (third.head === sha && !third.mergeBlocking) return { ...base, state: 'atThird' }
  return { ...base, state: cantMergePast(third, strict) ? 'stopped' : null }
}

/** How many distinct heads review-status says were reviewed, or null when its line doesn't tell (then the comments are read). */
export function headsReviewedFrom(status) {
  const round = /\(round (\d+) of \d+\)/.exec(status.detail ?? '')?.[1]
  if (round !== undefined) return Number(round)
  if (status.state === 'not-run') {
    const earlier = /reviewed earlier heads: ([0-9a-f, ]+)\)/.exec(status.detail ?? '')?.[1]
    return earlier ? earlier.split(',').filter((h) => h.trim()).length : 0
  }
  return null
}

const stopBlock = (sha, found, why) => ({
  key: 'three-head-stop',
  kind: 'fail',
  noStall: true, // a push can't lift it: Desk's design read and a fresh session do
  reason: `3-head stop (rule 1.350): ${why} This pull request is held, and no label lifts it. Its session writes the \`## Next\` line \`Stopped: 3-head\` and ends. Desk runs one Opus or Fable design read of the whole diff, writes a fresh brief by hand, starts the fresh session and comments \`${FRESH_SESSION_LINE}\` here as the whole comment. Heads count again from the first head reviewed after that comment. Nobody waives it. (Head ${sha.slice(0, 7)}, ${found.heads} head(s) counted${found.merges > 0 ? `, ${found.merges} clean merge(s) of the base not counted` : ''}.)`,
})

/**
 * Gate (d), with rule 1.350's 3-head stop over it (plan row 1.373; ops 446 reached 14 heads and 449 13 while "no round 4" was
 * written and waived). A pull request whose third reviewed head still has a finding it can't merge past (cantMergePast, or the
 * Low-strict gate refusing it for anything but an unanswered Markdown Low a reply lifts) is held, and so is every later head of
 * the same count, until a head reviewed after Desk's fresh-session line. A clean merge of the base doesn't count as a head
 * (plan row 1.662). See threeHeadStop for the tables.
 */
export async function evaluateReview(ctx, repo, pr, sha, opts) {
  const inner = { review: null, reviewStatus: null, baseMerges: null }
  const result = await reviewGate(ctx, repo, pr, sha, { ...opts, seen: inner })
  if (opts.seen) opts.seen.review = inner.review
  const status = inner.reviewStatus
  if (!status || status.state === 'undetermined') return result
  // Under 3 heads ever reviewed nothing can be stopped: skip the comments read (the GitHub quota is shared).
  const known = headsReviewedFrom(status)
  if (known !== null && known < 3) return result
  const comments = await ctx.github.listIssueComments(repo.slug, pr.number)
  const { baseMerges } = inner
  // `distinct` is every head reviewed, base merges too, as review-status's round is; only `heads` leaves them out.
  let found = threeHeadStop(comments, sha, ctx.config.allowedAuthors, { baseMerges })
  // review-status counted 3 or more heads but the comments show fewer: the two readers of the verdict line disagree. Fail closed.
  if (known !== null && found.distinct < known) {
    return { blocks: [{ key: 'three-head-undetermined', kind: 'wait', reason: `review-status counts ${known} reviewed heads but the verdict comments show ${found.distinct}; the 3-head stop can't be read` }] }
  }
  if (found.distinct < 3) return result
  // Low-strict (requireClean, or a control-plane PR that ever had a Medium or High) widens "can't merge past" to any finding.
  // A docs-only head (lowTriage) is never Low-strict (row 1.471 part 6, decided): so a pull request stopped at its third head
  // for a Low while it changed something else is released by a later head that changes only docs. What merges is then docs
  // only, under the docs rule, and a blocking third head still stops it.
  let threads = null
  const reviewerThreads = async () => (threads ??= (await ctx.github.listReviewThreads(repo.slug, pr.number)).filter((t) => isReviewerUser(t.author)))
  const strict = opts.requireClean || Boolean(opts.controlPlane && (await reviewerThreads()).some((t) => !opensWithLow(t.body)) && (await opts.controlPlane()))
  if (strict) found = threeHeadStop(comments, sha, ctx.config.allowedAuthors, { strict, baseMerges })
  if (found.state === 'waiting') {
    // A draft's unreviewed head keeps the bot's `claude review` request: that review is what releases the hold.
    if (status.state === 'not-run' && result.blocks.some((b) => b.kind === 'request')) return result
    return { blocks: [stopBlock(sha, found, 'the count before the fresh-session comment was stopped, and no head has been reviewed since it.')] }
  }
  if (found.state === 'stopped') {
    return { blocks: [stopBlock(sha, found, `the third counted head (${found.third.head.slice(0, 7)}) had a finding it couldn't merge past (a review of it, or of a clean merge of the base on top of it, ${found.third.worst.blocking ? 'had a blocking finding' : 'had findings, and this pull request is Low-strict'}), and a later head doesn't restart the count.`)] }
  }
  if (found.state === 'atThird') {
    const blocking = found.third.worst.blocking
    // review-not-clean is the Low-strict gate refusing the head. An unanswered Markdown Low on a control-plane PR is lifted by a
    // reply on the next pass (row 1.352), so it alone doesn't stop the PR; on a bot-readied PR in a deploying repo every Low does.
    let strictRefusal = result.blocks.some((b) => b.key === 'review-not-clean')
    if (strictRefusal && !opts.requireClean) {
      const { onHead } = threadsOnReviewed(await reviewerThreads(), sha, status.detail)
      if (onHead.length > 0 && onHead.every((t) => opensWithLow(t.body) && isProsePath(t.path))) strictRefusal = false
    }
    if (blocking || strictRefusal) {
      return { blocks: [stopBlock(sha, found, `the third counted head still has a finding it can't merge past (${[blocking && 'a review of it had a blocking finding', strictRefusal && 'the Low-strict gate refuses it'].filter(Boolean).join('; ')}).`)] }
    }
  }
  // A clone was there to judge the merges in, and nobody did: every head counts, and where leaving the merges out could stop
  // this pull request instead, one whose own gate passes waits. Without this a clone that goes missing would lift a stop. A row with no clone
  // configured never judges them, so there every head counts and nothing waits.
  if (found.unsure && result.blocks.length === 0 && cloneDir(ctx, repo)) {
    return { blocks: [{ key: 'three-head-undetermined', kind: 'wait', reason: "review-status did not judge which reviewed heads only merge the base (is the repository's clone usable?), and the 3-head stop depends on it" }] }
  }
  return result
}

/**
 * Every gate for one PR head. Stops at the first gate that blocks, so the
 * gate scripts only run on PRs whose checks are green.
 *
 * `fresh` runs every gate script for real. Without it a script's answer may be
 * one remembered from an earlier pass with the same inputs, and the result
 * says so with `cached: true`; the caller re-runs fresh before acting on a
 * ready result.
 *
 * `skipReview` leaves gate (d) out and marks the result `reviewSkipped: true`. It is only for marking a
 * control-plane draft ready so that its review starts (bot.mjs readyForReview): such a result is never a reason
 * to label or merge.
 *
 * `rule`, when given, is an async function called just before gate (d) that returns the review rule, `{requireClean,
 * cleanWhy, lowTriage}`, in place of those options, or `{block}` to stop there (bot.mjs reviewRule).
 *
 * `checks` (passing, failing, pending or unread) and `review` (review-status's verdict, or null when no
 * gate got that far) say what was read on the way, for the board (lib/board.mjs). Nothing decides on them.
 *
 * @returns {Promise<{ready: boolean, blocks: object[], cached: boolean, checks: string, review: string|null}>}
 */
export async function evaluatePull(ctx, repo, pr, { headState, fresh = false, draft = false, requireClean = false, cleanWhy = null, waitForRuns = false, controlPlane = null, lowTriage = false, rule = null, skipReview = false }) {
  const sha = pr.head.sha
  const now = ctx.clock.now()
  const memo = { inputs: '', fresh, used: false }
  const seen = { checks: 'unread', review: null }
  const blocked = (blocks) => ({ ready: false, blocks, cached: memo.used, ...seen })

  // (b) (c) (f)
  let runs
  let statuses
  try {
    ;[runs, statuses] = await Promise.all([ctx.github.listCheckRuns(repo.slug, sha), ctx.github.listStatuses(repo.slug, sha)])
  } catch (cause) {
    if (cause instanceof RateLimitError) throw cause
    return blocked([{ key: 'checks-unreadable', kind: 'wait', reason: `could not read checks: ${ctx.redactor.apply(cause.message)}` }])
  }
  // How long this head has existed: the earlier of when the bot first saw it
  // and when its first check started. The second survives a lost state file
  // and makes a dry run's answer the same as a live run's.
  // Into an extra base the pull request's last change counts too (a push moves it): a pass that keeps no state (an observed
  // row, a dry run) sees every head for the first time, and the zero-run grace below would otherwise never end there.
  const headSince = [headState.firstSeenAt, ...runs.map((r) => r.started_at), ...(waitForRuns && pr.updated_at ? [new Date(pr.updated_at).toISOString()] : [])].filter(Boolean).sort()[0]
  const graceOver = minutesBetween(headSince, now) >= ctx.config.checksGraceMinutes
  let labeledAt
  const requireAfterLabel = repo.requireChecksAfterLabel && !draft
  if (requireAfterLabel) {
    try {
      const events = await ctx.github.listIssueEvents(repo.slug, pr.number)
      labeledAt = events
        .filter((e) => e.event === 'labeled' && e.label?.name === READY_LABEL)
        .map((e) => e.created_at)
        .sort()
        .pop()
    } catch (cause) {
      if (cause instanceof RateLimitError) throw cause
      labeledAt = undefined
    }
  }
  const labelStarted = requireAfterLabel ? (repo.labelStartedChecks ?? null) : null
  const labelGraceOver = graceOver && Boolean(labeledAt) && minutesBetween(labeledAt, now) >= ctx.config.checksGraceMinutes
  // Only a cancelled run can be superseded, so only then is the extra read made, and where a label starts some checks
  // (labelLayout). Unreadable = null: the cancelled checks wait, and every required check must be from after the label.
  let workflowRuns
  if ((labelStarted || runs.some((r) => r.status === 'completed' && r.conclusion === 'cancelled')) && ctx.github.listWorkflowRuns) {
    try {
      workflowRuns = await ctx.github.listWorkflowRuns(repo.slug, sha)
    } catch (cause) {
      if (cause instanceof RateLimitError) throw cause
      workflowRuns = null
    }
  }
  const checkBlocks = evaluateChecks({
    runs: awaitRerunSummaries(runs, headState.reruns, now),
    workflowRuns,
    sha,
    statuses,
    expectedChecks: repo.expectedChecks,
    graceOver,
    labeledAt,
    requireAfterLabel,
    labelStarted,
    labelGraceOver,
  })
  // A lasting refusal of that read would hold every pull request of the row at debug level only: said once per head (every pass where no state is kept).
  if (checkBlocks.some((b) => b.key === 'workflow-runs-unread') && !headState.runsUnreadSaid) {
    headState.runsUnreadSaid = true
    ctx.say?.('warn', `${repo.slug}#${pr.number}: could not read the workflow run behind every required check on ${sha.slice(0, 7)}; it waits until that read works`)
  }
  seen.checks = checkBlocks.some((b) => b.kind === 'fail') ? 'failing' : checkBlocks.length > 0 ? 'pending' : 'passing'
  if (checkBlocks.length > 0) {
    // A cancelled run that alone blocks a labelled head (plan row 1.59): bot.mjs reruns `rerun` once. Never a pass.
    const plan = draft ? { ids: [], settling: false, checks: {} } : cancelledRunsToRerun({ runs, statuses, workflowRuns, sha, now, asked: Object.keys(headState.reruns ?? {}).map(Number), expectedChecks: repo.expectedChecks, requireAfterLabel, labeledAt, labelStarted })
    if (plan.settling) {
      // The bot will rerun it by itself once the cancel has settled, so this pass is a wait: no refusal comment, no stall clock.
      seen.checks = 'pending'
      return blocked([{ key: 'cancel-settling', kind: 'wait', reason: `a cancelled workflow run is all that blocks this head; the bot reruns it once it has sat cancelled for ${RERUN_SETTLE_MINUTES} minutes with no replacement run` }])
    }
    return { ...blocked(checkBlocks), rerun: plan.ids, rerunChecks: plan.checks }
  }

  // What the scripts below read, as far as the bot can see it: the head, the
  // pull request's last change (title, body, labels and comments all move
  // updated_at) and every check on the head.
  memo.inputs = `${sha}|${pr.updated_at ?? 'unknown'}|${checksDigest(runs, statuses)}`
  // Without updated_at the inputs are not known, so nothing is reused.
  const scriptMemo = pr.updated_at ? memo : undefined

  // (a) the kit's own "did CI start at all" check.
  // A repo whose only workflow is the reviewer caller (ops) expects no check, and a head pushed after
  // ready has no run at all: the review verdict (gate d) is its gate, so zero runs is not a fault there.
  // Runs that did start must still all have started.
  const noCi = repo.expectedChecks.length === 0
  // Into an extra base no check is expected, so a head seen moments ago with no run yet could pass before a workflow it does
  // carry has registered one. Give it the checks grace first: zero runs inside it is a wait.
  if (waitForRuns && runs.length === 0 && statuses.length === 0 && !graceOver) {
    return blocked([{ key: 'no-runs-yet', kind: 'wait', reason: `no check has registered on this head yet; waiting ${ctx.config.checksGraceMinutes} minutes for any before the gates read it` }])
  }
  const started = await gate(ctx, ctx.config.scripts.assertChecksStarted, ['--pr', String(pr.number), '--repo', repo.slug, ...(noCi ? ['--min-runs', '0'] : [])], {}, scriptMemo)
  if (!succeeded(started)) {
    return blocked([
      {
        key: 'checks-not-started',
        kind: graceOver ? 'fail' : 'wait',
        reason: `assert-checks-started did not pass: ${firstLine(started, ctx.redactor)}`,
      },
    ])
  }

  // (e) closing keywords. The repository is named twice, by --repo and by
  // GITHUB_REPOSITORY: the script in gorfednet/.github reads the flag, and an
  // older copy (bindercurve.com before 2026-10-20) read only the variable and
  // otherwise defaulted to bindercurve.com.
  const closing = await gate(ctx, ctx.config.scripts.checkClosingKeywords, ['--pr', String(pr.number), '--repo', repo.slug], { GITHUB_REPOSITORY: repo.slug }, scriptMemo)
  const closingText = `${closing.stdout ?? ''}${closing.stderr ?? ''}`
  if (!succeeded(closing) || /nothing to scan/i.test(closingText)) {
    return blocked([{ key: 'closing-keywords', kind: 'fail', reason: `check-closing-keywords did not pass: ${firstLine(closing, ctx.redactor)}` }])
  }

  // (d) the Claude reviewer's verdict on this head. A clean review that is
  // required cannot come from a repo with no reviewer: fail closed.
  if (skipReview) return { ready: true, blocks: [], cached: memo.used, ...seen, reviewSkipped: true }
  // The review rule may hang on a read only this gate needs (bot.mjs reviewRule: GitHub's compare for a docs-only head), so it
  // is resolved here, after the cheaper gates: a head with red or pending checks costs no read.
  if (rule) {
    const r = await rule()
    if (r.block) return blocked([r.block])
    ;({ requireClean, cleanWhy, lowTriage } = r)
  }
  if ((requireClean || lowTriage) && !repo.claudeReview) {
    const why = requireClean ? `${cleanWhy ?? 'The bot readied this pull request itself and the repo deploys'}, so it needs a clean Claude review` : `${DOCS_TRIAGE_WHY}, so it merges on a Claude review whose findings are answered Lows`
    return blocked([{ key: 'review-required', kind: 'fail', noStall: true, reason: `${why}, but this repo has no Claude reviewer configured. A person labels it.` }])
  }
  if (repo.claudeReview) {
    let result
    try {
      result = await evaluateReview(ctx, repo, pr, sha, { headSince, memo: scriptMemo, draft, requireClean, cleanWhy, controlPlane, lowTriage, seen })
    } catch (cause) {
      if (cause instanceof RateLimitError) throw cause
      seen.review = 'undetermined'
      return blocked([{ key: 'review-undetermined', kind: 'wait', reason: `could not read the Claude review state: ${ctx.redactor.apply(cause.message)}` }])
    }
    if (result.blocks.length > 0) return blocked(result.blocks)
  }

  return { ready: true, blocks: [], cached: memo.used, ...seen }
}
