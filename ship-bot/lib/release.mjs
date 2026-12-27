/**
 * Releases for a repository that ships only from a release tag (4thcltr.com:
 * `scripts/require-release-tag.sh` refuses any HEAD that is not on an exact tag).
 *
 * A pull request states its release on a line of its own in the description:
 *
 *   Release: 3.9.7 One sentence for the tag and the GitHub release.
 *
 * The session that labels the pull request writes that line (the sentence is
 * editorial copy, reviewed with the rest of the pull request). The bot checks
 * the version is a real bump over the newest tag, merges, tags the merge
 * commit with an annotated tag carrying that sentence, pushes the tag and
 * deploys it.
 *
 * On a row where every merge deploys (`deployOn: "merge"`), a pull request
 * with no such line is tagged too (plan row 1.101): one patch above the
 * newest tag, with the pull request's title as the sentence. A line is then
 * needed only to state a minor or major bump, or a sentence that is not the
 * title. A line that is there always wins, and a wrong one is never replaced
 * by the automatic tag. On a row that deploys only from a labelled release, a
 * pull request with no line is merged and nothing else.
 *
 * What the bot does not do: `npm run rates` (a network fetch that rewrites a
 * tracked file; it belongs in the pull request, committed before labelling)
 * and any version bump commit (the tag is the version).
 */

const LINE = /^Release:[ \t]+(\S+)[ \t]+(\S.*?)[ \t]*$/gm
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/
const MAX_MESSAGE = 300

export const parseSemver = (text) => {
  const m = SEMVER.exec(text)
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

export function compareSemver(a, b) {
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1
  return 0
}

/**
 * @returns {{kind: 'none'} | {kind: 'invalid', reason: string} | {kind: 'release', version: string, message: string}}
 */
export function parseRelease(body) {
  const text = String(body ?? '').replace(/\r\n?/g, '\n')
  const lines = [...text.matchAll(LINE)]
  // A line that starts "Release:" but does not parse is a typo to report, not a pull request to merge as a non-release.
  const attempted = text.split('\n').filter((l) => /^Release:/.test(l) || /^[\s#>*+\-`_]*(?:\d+[.)]\s*)?[`*_]*release\s*:[`*_]*\s*v?\d/i.test(l)).length
  if (attempted === 0) return { kind: 'none' }
  if (attempted > 1) return { kind: 'invalid', reason: `the description has ${attempted} "Release:" lines; it must have exactly one` }
  if (lines.length === 0) return { kind: 'invalid', reason: 'the "Release:" line needs a version and a sentence: `Release: 3.9.7 One sentence.`' }
  const [, version, message] = lines[0]
  if (!parseSemver(version)) return { kind: 'invalid', reason: `"${version}" is not a bare X.Y.Z version (no leading v)` }
  if (message.length > MAX_MESSAGE) return { kind: 'invalid', reason: `the release sentence is ${message.length} characters; the limit is ${MAX_MESSAGE}` }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(message)) return { kind: 'invalid', reason: 'the release sentence has a control character' }
  return { kind: 'release', version, message }
}

/**
 * Decide what a pull request's description means against the repository's
 * existing tags. Reads only (a tag list), so a dry run can ask it too.
 *
 * @param {{tagPrefix: string}} release the repo's release config
 * @param {string} body the pull request description
 * @param {string[]} tagNames every tag in the repository
 * @param {{title?: string|null}} [auto] give `title` (even an empty one) on a row where every merge deploys: a
 *   description with no line then plans the automatic patch tag, and never comes back as `none`
 * @returns {{kind: 'none'} | {kind: 'invalid', reason: string, auto?: true} |
 *   {kind: 'release', version: string, tag: string, message: string, auto?: true}} `auto` marks the automatic tag
 */
export function planRelease(release, body, tagNames, auto = {}) {
  const parsed = parseRelease(body)
  if (parsed.kind === 'invalid') return parsed
  const newest = tagNames
    .filter((t) => t.startsWith(release.tagPrefix))
    .map((t) => parseSemver(t.slice(release.tagPrefix.length)))
    .filter(Boolean)
    .sort(compareSemver)
    .at(-1)
  if (parsed.kind === 'none') return 'title' in auto ? planPatch(release, auto.title, newest) : parsed
  const tag = `${release.tagPrefix}${parsed.version}`
  if (tagNames.includes(tag)) return { kind: 'invalid', reason: `tag ${tag} already exists` }
  if (newest && compareSemver(parseSemver(parsed.version), newest) <= 0) {
    return { kind: 'invalid', reason: `version ${parsed.version} must be higher than the newest tag ${release.tagPrefix}${newest.join('.')}` }
  }
  return { kind: 'release', version: parsed.version, tag, message: parsed.message }
}

/** A pull request title as a tag's sentence, with a written sentence's limits. Returns `{ message }` or `{ reason }`. */
function titleSentence(title) {
  const message = String(title ?? '').replace(/[ \t\r\n]+/g, ' ').trim()
  if (message === '') return { reason: 'the pull request title is empty' }
  if (message.length > MAX_MESSAGE) return { reason: `the pull request title is ${message.length} characters; the limit is ${MAX_MESSAGE}` }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(message)) return { reason: 'the pull request title has a control character' }
  return { message }
}

/**
 * The automatic tag: one patch above the newest X.Y.Z tag, the title as its sentence. The title gets the same
 * limits as a written sentence. Anything it cannot plan from is refused, never guessed: a first tag, or a title
 * that cannot be the sentence, takes a `Release:` line.
 */
function planPatch(release, title, newest) {
  const refuse = (reason) => ({ kind: 'invalid', auto: true, reason })
  if (!newest) return refuse(`there is no ${release.tagPrefix}X.Y.Z tag to bump`)
  const { message, reason } = titleSentence(title)
  if (reason) return refuse(reason)
  const version = `${newest[0]}.${newest[1]}.${newest[2] + 1}`
  return { kind: 'release', version, tag: `${release.tagPrefix}${version}`, message, auto: true }
}

const FOUR = /^(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?$/
const parseFour = (text, parts) => {
  const m = FOUR.exec(text)
  return m && (m[4] !== undefined || parts === 3) ? [1, 2, 3, 4].map((i) => Number(m[i] ?? 0)) : null
}
const compareFour = (a, b) => compareSemver(a, b) || a[3] - b[3]

/**
 * The tag for a row whose version file is its release line (`release.parts: 4`, plan row 1.109): the tag is the
 * version. `versionText` is the version file at the merge commit, `X.Y.Z.W`.
 *   - the file is above the newest tag: the tag is the file's version (a new line opens)
 *   - the file is on the newest tag's line: the newest tag with its fourth part plus 1
 *   - the file's line is below the newest tag's: refused, a tag never goes back a line
 * A tag that starts with the prefix and a digit must be X.Y.Z.W, or a legacy X.Y.Z (read as X.Y.Z.0): anything
 * else is a tag list the bot will not guess over. Tags that do not start that way belong to something else.
 * @returns {{kind: 'invalid', auto: true, reason: string} | {kind: 'release', version: string, tag: string, message: string, auto: true}}
 */
export function planVersionFileTag(release, versionText, tagNames, title) {
  const refuse = (reason) => ({ kind: 'invalid', auto: true, reason })
  const file = parseFour(String(versionText ?? '').trim(), 4)
  if (!file) return refuse(`${release.versionFile} does not hold a bare X.Y.Z.W version`)
  const versions = []
  for (const name of tagNames) {
    if (!name.startsWith(release.tagPrefix) || !/^\d/.test(name.slice(release.tagPrefix.length))) continue
    const v = parseFour(name.slice(release.tagPrefix.length), 3)
    if (!v) return refuse(`the tag ${name} is not ${release.tagPrefix}X.Y.Z.W, so the newest tag cannot be read from the tag list`)
    versions.push(v)
  }
  const newest = versions.sort(compareFour).at(-1)
  let next = file
  if (newest && compareFour(file, newest) <= 0) {
    if (compareSemver(file, newest) < 0) return refuse(`${release.versionFile} (${file.join('.')}) is on a lower line than the newest tag ${release.tagPrefix}${newest.join('.')}`)
    next = [newest[0], newest[1], newest[2], newest[3] + 1]
  }
  const { message, reason } = titleSentence(title)
  if (reason) return refuse(reason)
  const version = next.join('.')
  return { kind: 'release', version, tag: `${release.tagPrefix}${version}`, message, auto: true }
}

/**
 * How a tag-triggered deploy workflow ended (`release.workflow`), read from its finished run's jobs. The
 * workflow's own rollback job is the only rollback: once it ran, its result is the answer. A run cancelled before its
 * deploy ends with the rollback job `cancelled`, not `skipped` (plan row 1.690). That rollback never started, so the
 * smoke job is the answer. The proof is an empty `steps` list and a null `runner_id`, both: GitHub empties `steps` on a
 * run some months old whose jobs did run. Either one missing or unreadable counts as started.
 *
 * A job that is listed with no conclusion has not ended. When that is the rollback job, or the smoke job where the smoke
 * is the answer, the run is `not-settled` and nobody may act on it yet: a re-run started after the run was read as
 * completed (plan row 1.719). A job that is not listed reads as skipped.
 * @param {{name: string, conclusion: string|null, runner_id?: number|null, steps?: object[]}[]} jobs the run's latest attempt
 * @returns {'deployed'|'rolled-back'|'rollback-failed'|'failed-not-rolled-back'|'not-settled'}
 */
export function tagDeployStatus(jobs, { smokeJob, rollbackJob }) {
  const find = (name) => jobs.find((j) => j.name === name)
  const conclusion = (name) => {
    const job = find(name)
    if (!job) return 'skipped'
    return typeof job.conclusion === 'string' && job.conclusion !== '' ? job.conclusion : null
  }
  const rollback = conclusion(rollbackJob)
  if (rollback === null) return 'not-settled'
  if (rollback === 'success') return 'rolled-back'
  const { steps, runner_id: runnerId } = find(rollbackJob) ?? {}
  const neverStarted = rollback === 'cancelled' && runnerId === null && Array.isArray(steps) && steps.length === 0
  if (rollback !== 'skipped' && !neverStarted) return 'rollback-failed'
  const smoke = conclusion(smokeJob)
  if (smoke === null) return 'not-settled'
  return smoke === 'success' ? 'deployed' : 'failed-not-rolled-back'
}

/**
 * `tagDeployStatus` for a run already read as completed. A job seems to be listed only once the jobs it needs have
 * ended: in past re-runs each job's `created_at` is that moment (read 25 December 2026; GitHub's docs don't say). So
 * early in a re-run the rollback job is missing, not unfinished. The answer is therefore `not-settled` when a listed job
 * is from a later attempt than the run, or when the run, read again after its jobs, is not completed on the same attempt.
 * @param {{id: number, run_attempt?: number}} run the run as read before its jobs
 */
export async function readTagDeploy(github, slug, run, release) {
  const jobs = await github.listRunJobs(slug, run.id)
  if (jobs.some((j) => j.run_attempt > run.run_attempt)) return 'not-settled'
  const after = await github.getWorkflowRun(slug, run.id)
  return after?.status === 'completed' && after.run_attempt === run.run_attempt ? tagDeployStatus(jobs, release) : 'not-settled'
}

/** Is this workflow run a push of the row's `release.workflow`? Its `path` reads `.github/workflows/<file>@<ref>` for a run on a tag or branch. */
export const isTagRunOf = (run, workflow) => run.event === 'push' && String(run.path).split('@')[0].endsWith(`/${workflow}`)

/** The ref patterns that cover every `<prefix>X.Y.Z.W` tag (`~ALL` is GitHub's own name for every ref). */
const tagPatterns = (prefix) => new Set([`refs/tags/${prefix}*.*.*.*`, `refs/tags/${prefix}*`, `refs/tags/*`, 'refs/tags/**', '~ALL'])
/** GitHub's role ids for a ruleset bypass: 5 is Admin, the owner. Any lower role is a writer, and a writer's tag push deploys. */
const ADMIN_ROLE = 5

/** Does a ruleset ref pattern match this full ref? `*` stays inside a path part, `**` crosses them, `~ALL` is every ref. */
const refGlobMatches = (pattern, ref) => {
  if (pattern === '~ALL') return true
  const re = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*').replace(/\?/g, '[^/]')
  return new RegExp(`^${re}$`).test(ref)
}

/**
 * Does the repository have a tag ruleset that stops a writer's push of `<prefix>X.Y.Z.W` (plan row 1.109/1.173)? Its
 * tag push starts the deploy workflow unattended, so who may create such a tag is who may deploy. Reads rulesets as
 * GitHub returns them (each fetched singly, so `conditions` and `rules` are there). Pure: no rulesets is a problem.
 * @param {object[]} rulesets every ruleset that applies to the repository, organisation ones included
 * @returns {string[]} problems; empty means the ruleset is in place
 */
export function tagRulesetProblems(rulesets, { tagPrefix }, appId) {
  const covering = []
  for (const r of Array.isArray(rulesets) ? rulesets : []) {
    if (r?.target !== 'tag' || r.enforcement !== 'active') continue
    const include = r.conditions?.ref_name?.include
    const exclude = r.conditions?.ref_name?.exclude ?? []
    if (!Array.isArray(include) || !include.some((p) => tagPatterns(tagPrefix).has(p))) continue
    if (!Array.isArray(exclude) || exclude.length > 0) continue
    covering.push(r)
  }
  if (covering.length === 0) return [`no active tag ruleset covers refs/tags/${tagPrefix}*.*.*.* (target "tag", enforcement "active", that pattern included, nothing excluded)`]
  const problems = []
  const types = new Set(covering.flatMap((r) => (Array.isArray(r.rules) ? r.rules.map((x) => x?.type) : [])))
  for (const need of ['creation', 'update', 'deletion']) if (!types.has(need)) problems.push(`no covering tag ruleset has the "${need}" rule`)
  const bypass = covering.flatMap((r) => (Array.isArray(r.bypass_actors) ? r.bypass_actors : []))
  for (const b of bypass) {
    const ok = (b?.actor_type === 'Integration' && b.actor_id === appId) || b?.actor_type === 'OrganizationAdmin' || (b?.actor_type === 'RepositoryRole' && b.actor_id === ADMIN_ROLE)
    if (!ok) problems.push(`the ruleset lets ${b?.actor_type ?? 'an unknown actor'} ${b?.actor_id ?? ''} bypass it: only ship-bot's App (${appId}), the organisation's admins and the Admin role may`.replace('  ', ' '))
    else if (b.bypass_mode && b.bypass_mode !== 'always') problems.push(`a bypass for ${b.actor_type} ${b.actor_id ?? ''} is "${b.bypass_mode}", so it cannot create the tag by itself`.replace('  ', ' '))
  }
  // GitHub enforces each ruleset on its own, so the App must bypass every covering ruleset that restricts creation, not just one.
  // A ruleset with exclusions or an odd pattern is not "covering", but it still binds the tag when it matches a sample one.
  const sample = `refs/tags/${tagPrefix}1.2.3.4`
  const binding = new Set(covering)
  for (const r of Array.isArray(rulesets) ? rulesets : []) {
    if (r?.target !== 'tag' || r.enforcement !== 'active' || binding.has(r)) continue
    const inc = r.conditions?.ref_name?.include
    const exc = r.conditions?.ref_name?.exclude ?? []
    if (!Array.isArray(inc) || !Array.isArray(exc)) continue
    if (inc.some((p) => refGlobMatches(p, sample)) && !exc.some((p) => refGlobMatches(p, sample))) binding.add(r)
  }
  for (const r of binding) {
    if (!(Array.isArray(r.rules) && r.rules.some((x) => x?.type === 'creation'))) continue
    const ok = (Array.isArray(r.bypass_actors) ? r.bypass_actors : []).some((b) => b?.actor_type === 'Integration' && b.actor_id === appId && b.bypass_mode === 'always')
    if (!ok) problems.push(`ship-bot's App (${appId}) is not allowed to bypass ruleset "${r.name ?? r.id}", which restricts creating the tag: it pushes the tag as that App, so its tag push would be refused`)
  }
  return problems
}
