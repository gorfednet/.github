/**
 * `--validate`: does each repository's expectedChecks match what its CI
 * really posts? The list is hand-kept, and a renamed job leaves the bot
 * waiting forever for a check that will never appear (or, worse, a check
 * nobody listed passes unseen). The sample is the check names on the last
 * few merged pull requests, which are the heads the repository's full CI
 * most recently ran on.
 *
 * Read-only: it lists pull requests, check runs and commit statuses, nothing
 * else, so it runs the same in dry, observe and live.
 */
import { READY_LABEL } from './config.mjs'
import { EXTRA_BASES, latestPerContext, latestPerName } from './gates.mjs'

export const VALIDATE_SAMPLE = 3
/** --check-patch reads this many merged PRs (listed by last update, default base branch only) and keeps the newest VALIDATE_SAMPLE by merge date. */
export const PATCH_CHECK_POOL = 30

/** Conclusions of a check run that gated nothing. */
const NON_GATING = new Set(['skipped', 'neutral'])

/**
 * The merged pull requests the name check reads, newest merge first: the one behind the branch's head commit, then the
 * pool by merge date. GitHub's list is cut by last update, so a comment on old PRs can push the latest merge out of a
 * short page: the head's PR is read exactly, then a wider pool for the counts.
 */
export async function newestMerged({ github, slug, branch, afterLabel, sample = VALIDATE_SAMPLE }) {
  const atHead = await github.getMergedPullAtHead(slug, branch)
  const pool = await github.listMergedPulls(slug, PATCH_CHECK_POOL, afterLabel ? READY_LABEL : undefined, branch)
  const headOk = atHead && (!afterLabel || atHead.labels?.some((l) => l.name === READY_LABEL))
  const byMerge = (a, b) => Date.parse(b.merged_at ?? 0) - Date.parse(a.merged_at ?? 0) || b.number - a.number
  const rest = [...pool].filter((p) => !headOk || p.number !== atHead.number).sort(byMerge)
  return (headOk ? [atHead, ...rest] : rest).slice(0, sample)
}

/**
 * `pullsFor(repo)` replaces the sample: lib/auto-patch.mjs passes the name check's own, so the two never judge a name on different pull requests.
 * @param {{config: object, github: object, repoNames?: string[], selectRepos: Function, sample?: number, pullsFor?: Function}} deps
 * @returns {Promise<{slug: string, sampled: number[], missing: string[], unexpected: string[], ok: boolean, error?: string}[]>}
 */
export async function validateExpectedChecks({ config, github, repoNames, selectRepos, sample = VALIDATE_SAMPLE, pullsFor }) {
  const ignored = new Set(config.ignoredChecks)
  const results = []
  for (const repo of selectRepos(config.repos, repoNames)) {
    if (repo.mode === 'off') continue
    const covered = repo.coveredChecks ?? []
    const result = { slug: repo.slug, sampled: [], missing: [], unexpected: [], ok: false }
    results.push(result)
    try {
      // A repository that runs its full gate only after the ready label is
      // sampled on labelled pull requests alone: an unlabelled merge (a
      // dependency bot's, or a hand merge) never ran the tier the bot waits for.
      // Only merges into the default branch: one into an extra base (gates.mjs EXTRA_BASES, ops desk-log) runs none of the row's checks.
      const hasExtra = Object.hasOwn(EXTRA_BASES, repo.slug.toLowerCase())
      const base = hasExtra ? (await github.getRepo(repo.slug))?.default_branch : undefined
      if (hasExtra && !base) throw new Error('GitHub did not report a default branch')
      const pulls = pullsFor
        ? await pullsFor(repo)
        : repo.requireChecksAfterLabel
        ? await github.listMergedPulls(repo.slug, sample, READY_LABEL, base)
        : await github.listMergedPulls(repo.slug, sample, undefined, base)
      if (pulls.length === 0) {
        result.error = 'no merged pull request to sample'
        continue
      }
      const seenOn = new Map()
      // On how many sampled pull requests each check gated something: a run
      // that was skipped or neutral decided nothing, so it is not an
      // unexpected required check. Statuses have no skipped state.
      const gatedOn = new Map()
      for (const pr of pulls) {
        result.sampled.push(pr.number)
        const sha = pr.head?.sha ?? pr.merge_commit_sha
        const [runs, statuses] = await Promise.all([github.listCheckRuns(repo.slug, sha), github.listStatuses(repo.slug, sha)])
        const names = new Set([...latestPerName(runs).map((r) => r.name), ...latestPerContext(statuses).map((s) => s.context)])
        for (const name of names) seenOn.set(name, (seenOn.get(name) ?? 0) + 1)
        const gated = new Set([
          ...latestPerName(runs).filter((r) => !NON_GATING.has(r.conclusion)).map((r) => r.name),
          ...latestPerContext(statuses).map((s) => s.context),
        ])
        for (const name of gated) gatedOn.set(name, (gatedOn.get(name) ?? 0) + 1)
      }
      // Missing: an expected check that gated less than every sampled pull
      // request: absent, or skipped or neutral, which decided nothing (the
      // merge gate refuses a skipped required check).
      result.missing = repo.expectedChecks
        .filter((name) => (gatedOn.get(name) ?? 0) < pulls.length)
        .map((name) => {
          const seen = seenOn.get(name) ?? 0
          const gated = gatedOn.get(name) ?? 0
          const skipped = seen > gated ? `, skipped or neutral on ${seen - gated}` : ''
          return `${name} (on ${gated} of ${pulls.length}${skipped})`
        })
      // Unexpected: a check CI posts that no one listed, minus the agreed exclusions.
      result.unexpected = [...seenOn.keys()]
        .filter((name) => !repo.expectedChecks.includes(name) && !ignored.has(name))
        .filter((name) => (gatedOn.get(name) ?? 0) > 0)
        .filter((name) => !covered.some((c) => name === c || name.startsWith(c)))
        .sort()
        .map((name) => `${name} (on ${seenOn.get(name)} of ${pulls.length})`)
      result.ok = result.missing.length === 0 && result.unexpected.length === 0
    } catch (cause) {
      result.error = cause.message
    }
  }
  return results
}

/** One block per repository, for the terminal. */
export function formatValidation(results) {
  const lines = []
  for (const r of results) {
    if (r.error) {
      lines.push(`${r.slug}: could not validate: ${r.error}`)
      continue
    }
    const on = `last ${r.sampled.length} merged: #${r.sampled.join(', #')}`
    if (r.ok) {
      lines.push(`${r.slug}: ok (${on})`)
      continue
    }
    lines.push(`${r.slug}: differs (${on})`)
    for (const m of r.missing) lines.push(`  missing    ${m}`)
    for (const u of r.unexpected) lines.push(`  unexpected ${u}`)
  }
  const bad = results.filter((r) => !r.ok).length
  lines.push(bad === 0 ? `validate: ${results.length} repo(s) match their expectedChecks` : `validate: ${bad} of ${results.length} repo(s) differ`)
  return lines.join('\n')
}

/**
 * Row 1.181. The expectedChecks a patch sets, as {slug, names, allow} per repository.
 * `allowUnseen` in the patch is {"owner/name": ["check name", ...]}: names a person
 * has said may be absent from the merged history (a check whose caller merges later).
 */
export function patchedExpectedChecks(patch) {
  const allowUnseen = patch.allowUnseen === undefined ? {} : patch.allowUnseen
  const out = []
  const add = (slug, fields, row) => {
    if (!Array.isArray(fields?.expectedChecks) || fields.expectedChecks.length === 0) return
    const listed = allowUnseen !== null && typeof allowUnseen === 'object' && !Array.isArray(allowUnseen) ? allowUnseen[slug] : undefined
    const bad = (patch.allowUnseen !== undefined && (allowUnseen === null || typeof allowUnseen !== 'object' || Array.isArray(allowUnseen))) || (listed !== undefined && !(Array.isArray(listed) && listed.every((n) => typeof n === 'string')))
    out.push({ slug, names: fields.expectedChecks, allow: new Set(bad ? [] : (listed ?? [])), allowBad: bad, row })
  }
  for (const [slug, fields] of Object.entries(patch.repos ?? {})) add(slug, fields, fields)
  for (const row of patch.add ?? []) add(row.slug, row, row)
  return out
}

/**
 * A patched expectedChecks name must be one that a check run or status carried on
 * the newest merged pull request into the default branch (rows 1.184 and 1.192): the PR
 * behind the branch's head commit when it is one, else the newest by merge date (ties: higher
 * number). The verdict rests on that one head's checks: a name an earlier merge added after
 * the newest PR's CI ran is refused until a later merge runs it, or the patch allows it.
 * The older PRs of the sample only fill the counts. The merge gate
 * matches names exactly, so a name nobody posts blocks every pull request there
 * (28 November 2026: "ci-runner / test", where the check run is "test").
 * A repository with no merged pull request fails closed unless the patch allows
 * the names. An exact match only: a prefix or a job name alone is absent.
 *
 * @returns {Promise<{slug: string, sampled: number[], absent: string[], stale: string[], allowed: string[], ok: boolean, error?: string}[]>}
 */
export async function checkPatchedNames({ patch, config, github, sample = VALIDATE_SAMPLE }) {
  const results = []
  for (const { slug, names, allow, allowBad, row } of patchedExpectedChecks(patch)) {
    const result = { slug, sampled: [], absent: [], stale: [], allowed: [], counts: {}, ok: false }
    results.push(result)
    try {
      if (allowBad) throw new Error('allowUnseen must be {"owner/name": ["check name", ...]}')
      const live = config?.repos?.find((r) => r.slug === slug)
      // A key the patch sets to null is removed by applyPatch, so it must not fall back to the live row.
      const own = Object.hasOwn(row, 'requireChecksAfterLabel') ? row.requireChecksAfterLabel : live?.requireChecksAfterLabel
      const afterLabel = own === true
      // Calls a repository: 2 + L + sum(C+S), 9 usually (getRepo, the head PR, 1 list page, then 3 pulls' check runs and
      // statuses), 13 at the 5-page list cap, plus 1 per extra 100 check runs or statuses. The quota is read before the
      // first call and after it: a fresh client has seen no response yet, so only the second read can stop a run.
      const quota = (where) => {
        const low = github.lowQuota?.()
        if (low) throw new Error(`GitHub quota low (${low.remaining} left, resets ${low.resetAt}); stopped ${where}`)
      }
      quota(`before reading ${slug}`)
      const branch = (await github.getRepo(slug))?.default_branch
      if (!branch) throw new Error('GitHub did not report a default branch')
      if (typeof github.getMergedPullAtHead !== 'function') throw new Error('the GitHub client cannot read the pull request behind the head commit')
      quota(`after the first call on ${slug}`)
      const pulls = await newestMerged({ github, slug, branch, afterLabel, sample })
      const seen = new Map()
      let newest = new Set()
      for (const [i, pr] of pulls.entries()) {
        const low = github.lowQuota?.()
        if (low) throw new Error(`GitHub quota low (${low.remaining} left, resets ${low.resetAt}); stopped before reading #${pr.number}`)
        result.sampled.push(pr.number)
        const sha = pr.head?.sha ?? pr.merge_commit_sha
        const [runs, statuses] = await Promise.all([github.listCheckRuns(slug, sha), github.listStatuses(slug, sha)])
        // A skipped or neutral run decides nothing, and the merge gate fails an expected check whose latest run is one:
        // a skipped reusable-workflow caller posts the caller's bare name.
        const here = new Set([
          ...latestPerName(runs).filter((r) => !NON_GATING.has(r.conclusion)).map((r) => r.name),
          ...latestPerContext(statuses).map((s) => s.context),
        ])
        for (const name of here) seen.set(name, (seen.get(name) ?? 0) + 1)
        if (i === 0) newest = here
      }
      for (const name of names) {
        result.counts[name] = seen.get(name) ?? 0
        // Row 1.184: a name must gate on the newest sampled pull request, so a name renamed away 2 merges ago is refused.
        if (newest.has(name)) continue
        if (allow.has(name)) result.allowed.push(name)
        else if (seen.has(name)) result.stale.push(name)
        else result.absent.push(name)
      }
      result.newestNames = [...newest]
      result.ok = result.absent.length === 0 && result.stale.length === 0
    } catch (cause) {
      result.error = cause.message
    }
  }
  return results
}

export function formatPatchCheck(results) {
  const lines = []
  for (const r of results) {
    const on = r.sampled.length === 0 ? 'no merged pull request' : `last ${r.sampled.length} merged: #${r.sampled.join(', #')}`
    if (r.error) lines.push(`${r.slug}: could not check: ${r.error}`)
    else {
      lines.push(r.ok ? `${r.slug}: ok (${on})${r.allowed.length ? `, allowed unseen: ${r.allowed.join(', ')}` : ''}` : `${r.slug}: refused (${on})`)
      for (const [name, n] of Object.entries(r.counts)) lines.push(`  "${name}" on ${n} of ${r.sampled.length} sampled PRs`)
      for (const n of r.stale) {
        const now = (r.newestNames ?? []).slice(0, 8)
        lines.push(`  "${n}" ran on an older sampled PR but not on the newest, #${r.sampled[0]}: it was renamed or runs only on some PRs, and would stall as expected-missing; use the name the newest carried${now.length ? ` (${now.map((x) => `"${x}"`).join(', ')}${(r.newestNames ?? []).length > now.length ? ', ...' : ''})` : ''}. If a later merge added it after #${r.sampled[0]}'s CI ran, merge once more and check again`)
      }
      for (const n of r.absent) {
        lines.push(`  no merged pull request carried "${n}" in the sample (the ${VALIDATE_SAMPLE} most recently merged PRs); a name that cannot have run yet goes in the patch's "allowUnseen"`)
      }
    }
  }
  const bad = results.filter((r) => !r.ok).length
  lines.push(bad === 0 ? `check-patch: ${results.length} repo(s) name only checks that ran` : `check-patch: ${bad} of ${results.length} repo(s) refused`)
  return lines.join('\n')
}
