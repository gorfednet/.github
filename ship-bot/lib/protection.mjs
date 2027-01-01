/**
 * Branch protection from the ship bot's config, for protect-branches.sh.
 *
 * GitHub's PUT replaces the whole rule, so the rule in force is read first and
 * sent back with the config's checks added. Nothing in it is loosened: the one
 * exception is a check named with --drop-check. A rule that cannot be read in
 * full is never written over.
 *
 * The read and write shapes differ. Both are from GitHub's REST documentation,
 * "Get branch protection" and "Update branch protection" (API 2022-11-28):
 * https://docs.github.com/en/rest/branches/branch-protection?apiVersion=2022-11-28
 */
import { spawnSync } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import { selectRepos } from './bot.mjs'
import { expandHome, loadConfig, READY_LABEL } from './config.mjs'
import { isMain } from './isMain.mjs'

const USAGE = `Add each configured repository's expectedChecks to the branch rule on its default
branch, keeping every stricter setting already there. Also turn on the repository's
delete_branch_on_merge where it is off.

  ship-bot/protect-branches.sh                       dry run: print each rule before and after; change nothing
                                                     (--dry-run says the same)
  ship-bot/protect-branches.sh --write               write the rules, then read each one back
  ship-bot/protect-branches.sh --repo MoonMan        only that repository (repeatable; default: every one not "off")
  ship-bot/protect-branches.sh --config <path>       default ~/.ship-bot/config.json
  ship-bot/protect-branches.sh --repo MoonMan --drop-check <name>
                                                     also take this check off the rule (repeatable)

Exit 0: every rule is, or in a dry run would be, as printed. Exit 1: at least one
repository was refused, unreadable or not as sent. Exit 2: bad arguments or config.
Needs gh, signed in as an admin of the repositories.
`

/** Settings GitHub returns as {enabled} and takes as a plain boolean. Every read carries all of them. */
const SWITCHES = [
  'enforce_admins',
  'required_linear_history',
  'allow_force_pushes',
  'allow_deletions',
  'block_creations',
  'required_conversation_resolution',
  'lock_branch',
  'allow_fork_syncing',
]
/** Read with the rule, but set through its own endpoint: the PUT has no field for it. */
const SIGNATURES = 'required_signatures'
/** These permit something, so off is the stricter side. For the other switches it is on. */
const PERMITS = new Set(['allow_force_pushes', 'allow_deletions', 'allow_fork_syncing'])

const REVIEW_SWITCHES = ['dismiss_stale_reviews', 'require_code_owner_reviews', 'require_last_push_approval']

/** In the read and safe to leave behind: links and names, not settings. */
const LINKS = ['url', 'name', 'protection_url', 'contexts_url', 'users_url', 'teams_url', 'apps_url', 'enforcement_level']
/**
 * Every setting this file carries. Anything else in a read is refused, because the PUT would drop it. Adding a name
 * here only silences that refusal: parseRule has to read it, putBody send it, and looser and describeRule show it too.
 */
const KNOWN = Object.fromEntries(Object.entries({
  rule: ['enabled', 'required_status_checks', 'required_pull_request_reviews', 'restrictions', SIGNATURES, ...SWITCHES],
  switch: ['enabled'],
  checks: ['strict', 'contexts', 'checks'],
  check: ['context', 'app_id'],
  reviews: ['dismissal_restrictions', 'bypass_pull_request_allowances', 'required_approving_review_count', ...REVIEW_SWITCHES],
  people: ['users', 'teams', 'apps'],
}).map(([part, names]) => [part, new Set([...LINKS, ...names])]))

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

function object(value, label, known) {
  if (!isObject(value)) throw new Error(`${label} is not an object`)
  const odd = Object.keys(value).filter((k) => !known.has(k))
  // A setting this script does not know would be dropped by the PUT.
  if (odd.length > 0) throw new Error(`${label} has a setting this script does not know: ${odd.join(', ')}`)
  return value
}

function bool(value, label) {
  if (typeof value !== 'boolean') throw new Error(`${label} is missing or not true/false`)
  return value
}

/** {users, teams, apps} as GitHub returns them (objects), to the logins and slugs it takes. */
function people(value, label) {
  object(value, label, KNOWN.people)
  const names = (key, id) => {
    if (!Array.isArray(value[key])) throw new Error(`${label}.${key} is missing`)
    return value[key].map((entry) => {
      if (typeof entry?.[id] !== 'string' || entry[id] === '') throw new Error(`${label}.${key} has an entry with no ${id}`)
      return entry[id]
    }).sort()
  }
  return { users: names('users', 'login'), teams: names('teams', 'slug'), apps: names('apps', 'slug') }
}

function parseChecks(value) {
  const label = 'required_status_checks'
  object(value, label, KNOWN.checks)
  if (!Array.isArray(value.checks) || !Array.isArray(value.contexts)) throw new Error(`${label} has no list of checks`)
  const checks = value.checks.map((c) => {
    object(c, `${label}: a check`, KNOWN.check)
    if (typeof c.context !== 'string' || c.context === '') throw new Error(`${label} has a check with no name`)
    if (c.app_id !== null && !Number.isInteger(c.app_id)) throw new Error(`${label}: "${c.context}" has no readable app_id`)
    return { context: c.context, app_id: c.app_id === -1 ? null : c.app_id }
  })
  const names = (list) => [...new Set(list)].sort()
  if (!isDeepStrictEqual(names(checks.map((c) => c.context)), names(value.contexts))) throw new Error(`${label}: its two lists of checks differ`)
  return { strict: bool(value.strict, `${label}.strict`), checks }
}

function parseReviews(value) {
  const label = 'required_pull_request_reviews'
  object(value, label, KNOWN.reviews)
  const count = value.required_approving_review_count
  if (!Number.isInteger(count)) throw new Error(`${label}.required_approving_review_count is missing`)
  const reviews = { required_approving_review_count: count }
  for (const key of REVIEW_SWITCHES) reviews[key] = bool(value[key], `${label}.${key}`)
  for (const key of ['dismissal_restrictions', 'bypass_pull_request_allowances']) {
    if (value[key] !== undefined) reviews[key] = people(value[key], `${label}.${key}`)
  }
  return reviews
}

/** GitHub's GET body as a rule: the one shape the rest of this file works on. Throws on anything half-read. */
export function parseRule(raw) {
  object(raw, 'the rule', KNOWN.rule)
  if (raw.enabled === false) throw new Error('the rule reads as not enabled')
  // GitHub leaves these three out when they are not set.
  const rule = {
    required_status_checks: raw.required_status_checks === undefined ? null : parseChecks(raw.required_status_checks),
    required_pull_request_reviews: raw.required_pull_request_reviews === undefined ? null : parseReviews(raw.required_pull_request_reviews),
    restrictions: raw.restrictions === undefined ? null : people(raw.restrictions, 'restrictions'),
  }
  for (const key of [...SWITCHES, SIGNATURES]) rule[key] = bool(object(raw[key], key, KNOWN.switch).enabled, `${key}.enabled`)
  return rule
}

/** The rule for a branch that has none: no pull request required and admins free, as the README explains. */
function emptyRule() {
  const rule = { required_status_checks: null, required_pull_request_reviews: null, restrictions: null }
  for (const key of [...SWITCHES, SIGNATURES]) rule[key] = false
  return rule
}

/**
 * The rule in force (null: none) with the repository's expectedChecks added and
 * force pushes and deletion refused. A check already there keeps its app; a new
 * one has app_id undefined, which GitHub fills with the app that last reported it.
 */
export function ruleAfter(repo, before, drop = []) {
  const base = before ?? emptyRule()
  const had = base.required_status_checks
  const kept = (had?.checks ?? []).filter((c) => !drop.includes(c.context))
  const added = [...new Set(repo.expectedChecks)].filter((name) => !kept.some((c) => c.context === name)).map((context) => ({ context, app_id: undefined }))
  const checks = [...kept, ...added]
  return {
    ...base,
    required_status_checks: had || checks.length > 0 ? { strict: had?.strict ?? false, checks } : null,
    allow_force_pushes: false,
    allow_deletions: false,
  }
}

/** A rule as the PUT takes it. */
export function putBody(rule) {
  const checks = rule.required_status_checks
  return {
    required_status_checks: checks && {
      strict: checks.strict,
      // Never `contexts` as well, though the documentation marks it required: GitHub answers 422 to a body with both
      // (github3.py issue 1112), and go-github sends `checks` alone. Only `checks` carries the app.
      // No app_id: GitHub picks the app that last reported it. -1: any app, which the GET returns as null.
      checks: checks.checks.map(({ context, app_id: app }) => (app === undefined ? { context } : { context, app_id: app ?? -1 })),
    },
    required_pull_request_reviews: rule.required_pull_request_reviews,
    restrictions: rule.restrictions,
    ...Object.fromEntries(SWITCHES.map((key) => [key, rule[key]])),
  }
}

/** Every way `after` asks for less than `before`: [{what, check?}]. A changed list of people counts, whichever way it moved. */
export function looser(before, after) {
  const found = []
  if (!before) return found
  const was = before.required_status_checks
  const now = after.required_status_checks
  for (const c of was?.checks ?? []) {
    if (!now?.checks.some((n) => n.context === c.context && n.app_id === c.app_id)) found.push({ what: `"${c.context}" is no longer required as it was`, check: c.context })
  }
  if (was?.strict && !now?.strict) found.push({ what: 'a branch no longer has to be up to date' })
  for (const key of [...SWITCHES, SIGNATURES]) {
    const strict = !PERMITS.has(key)
    if (before[key] === strict && after[key] !== strict) found.push({ what: `${key} goes from ${before[key]} to ${after[key]}` })
  }
  if (before.restrictions && !isDeepStrictEqual(before.restrictions, after.restrictions)) found.push({ what: 'who may push changes' })
  const pr = before.required_pull_request_reviews
  const prNow = after.required_pull_request_reviews
  if (pr && !prNow) found.push({ what: 'a pull request is no longer required' })
  if (pr && prNow) {
    if (prNow.required_approving_review_count < pr.required_approving_review_count) found.push({ what: 'fewer approvals are required' })
    for (const key of REVIEW_SWITCHES) if (pr[key] && !prNow[key]) found.push({ what: `${key} goes off` })
    if (pr.dismissal_restrictions && !isDeepStrictEqual(pr.dismissal_restrictions, prNow.dismissal_restrictions)) found.push({ what: 'who may dismiss a review changes' })
    if (prNow.bypass_pull_request_allowances && !isDeepStrictEqual(pr.bypass_pull_request_allowances, prNow.bypass_pull_request_allowances)) found.push({ what: 'who may bypass the pull request changes' })
  }
  return found
}

/** Is the rule read back the one sent? GitHub chose the app of a check sent without one, so any app matches there. */
export function sameRule(sent, read) {
  const list = (rule) => rule.required_status_checks?.checks ?? []
  const unpinned = new Set(list(sent).filter((c) => c.app_id === undefined).map((c) => c.context))
  const plain = (rule) => ({
    ...rule,
    required_status_checks: rule.required_status_checks && {
      strict: rule.required_status_checks.strict,
      checks: list(rule).map((c) => `${c.context}\t${unpinned.has(c.context) ? 'chosen by GitHub' : c.app_id}`).sort(),
    },
  })
  return isDeepStrictEqual(plain(sent), plain(read))
}

const onOff = (rule, key) => (rule[key] ? 'yes' : 'no')

/** A rule in words, one setting per line. Everything is listed, so a before and an after line up. */
export function describeRule(rule) {
  if (!rule) return ['no branch rule (rulesets are not read here)']
  const checks = rule.required_status_checks
  const pr = rule.required_pull_request_reviews
  const names = ({ users, teams, apps }) => [...users, ...teams.map((t) => `team ${t}`), ...apps.map((a) => `app ${a}`)].join(', ') || 'nobody'
  const lines = [
    `checks required: ${checks?.checks.map((c) => c.context).join(', ') || 'none'}${checks?.strict ? ' (branch up to date)' : ''}`,
    `pull request required: ${pr ? `yes, ${pr.required_approving_review_count} approvals` : 'no'}`,
  ]
  for (const key of REVIEW_SWITCHES) if (pr?.[key]) lines.push(`${key}: yes`)
  if (pr?.dismissal_restrictions) lines.push(`may dismiss a review: ${names(pr.dismissal_restrictions)}`)
  if (pr?.bypass_pull_request_allowances) lines.push(`may bypass the pull request: ${names(pr.bypass_pull_request_allowances)}`)
  lines.push(`admins held: ${onOff(rule, 'enforce_admins')}`)
  lines.push(`force push allowed: ${onOff(rule, 'allow_force_pushes')}; deletion allowed: ${onOff(rule, 'allow_deletions')}`)
  if (rule.restrictions) lines.push(`may push: ${names(rule.restrictions)}`)
  const shown = ['enforce_admins', 'allow_force_pushes', 'allow_deletions']
  for (const key of [...SWITCHES, SIGNATURES]) {
    if (rule[key] && !shown.includes(key)) lines.push(`${key}: yes`)
  }
  return lines
}

/** Every selected repo whose mode is not "off". An unmatched name throws; an empty plan throws. */
export function protectionPlan(config, names = []) {
  const repos = selectRepos(config.repos, names).filter((r) => r.mode !== 'off')
  if (repos.length === 0) throw new Error('no repositories to protect (every selected repo is mode "off")')
  return repos
}

/** `gh api -i` prints the status line, the headers, a blank line, then the body, and does so for an error too. */
export function parseResponse(text) {
  const match = /^HTTP\/[\d.]+ (\d{3})[^\n]*\n([\s\S]*)$/.exec(text ?? '')
  if (!match) return { status: null, body: undefined }
  const end = /\r?\n\r?\n/.exec(match[2])
  let body
  try {
    body = JSON.parse(end ? match[2].slice(end.index + end[0].length) : '')
  } catch {
    body = undefined
  }
  return { status: Number(match[1]), body }
}

function ghApi(args, input) {
  const run = spawnSync('gh', ['api', '-i', '-H', 'Accept: application/vnd.github+json', '-H', 'X-GitHub-Api-Version: 2022-11-28', ...args], {
    input: input ?? '',
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
  })
  const answer = run.error ? { status: null, body: undefined } : parseResponse(run.stdout)
  // gh missing, not signed in or timed out: say which.
  return answer.status === null ? { ...answer, why: run.error?.code ?? run.stderr?.trim().split('\n')[0] } : answer
}

const said = ({ status, body, why }) => (status === null ? `no answer from gh${why ? ` (${why})` : ''}` : `HTTP ${status}${typeof body?.message === 'string' ? ` ${body.message}` : ''}`)

function get(api, path) {
  const answer = api([path])
  if (answer.status !== 200 || answer.body === undefined) throw new Error(`could not read ${path}: ${said(answer)}`)
  return answer.body
}

/** The rule in force, or null when GitHub says there is none. Every other answer throws. */
export function readRule(api, slug, branch) {
  const answer = api([`repos/${slug}/branches/${encodeURIComponent(branch)}/protection`])
  // A missing repository, a missing branch and a token without admin are 404s too, with another message.
  if (answer.status === 404 && answer.body?.message === 'Branch not protected') return null
  if (answer.status !== 200 || answer.body === undefined) throw new Error(`the rule is unreadable: ${said(answer)}`)
  try {
    return parseRule(answer.body)
  } catch (cause) {
    throw new Error(`the rule is unreadable: ${cause.message}`)
  }
}

/** All of a paged {total_count, [key]: []} list. A short read throws: a missing name would look unreported. */
function getAll(api, path, key) {
  const all = []
  for (let page = 1; page <= 20; page += 1) {
    const body = get(api, `${path}?per_page=100&page=${page}`)
    if (!Array.isArray(body[key]) || !Number.isInteger(body.total_count)) throw new Error(`could not read ${path}: no ${key} in the answer`)
    all.push(...body[key])
    if (all.length >= body.total_count) return all
    if (body[key].length === 0) break
  }
  throw new Error(`could not read every entry of ${path}`)
}

/**
 * What reported on the head of the newest merged pull request: {pr, has(check)}. Where the full gate runs only after
 * the ready label (`afterLabel`), an unlabelled merge never ran it, so only a labelled one counts, as in validate.mjs.
 */
export function readReported(api, slug, branch, afterLabel = false) {
  const pulls = get(api, `repos/${slug}/pulls?state=closed&base=${encodeURIComponent(branch)}&sort=updated&direction=desc&per_page=100`)
  if (!Array.isArray(pulls)) throw new Error('could not read the merged pull requests')
  const [newest] = pulls.filter((p) => p.merged_at && (!afterLabel || p.labels?.some((l) => l.name === READY_LABEL))).sort((a, b) => Date.parse(b.merged_at) - Date.parse(a.merged_at))
  if (!newest) throw new Error(`no ${afterLabel ? 'labelled ' : ''}merged pull request to compare the check names with`)
  const at = `repos/${slug}/commits/${newest.head.sha}`
  const runs = getAll(api, `${at}/check-runs`, 'check_runs')
  const statuses = getAll(api, `${at}/status`, 'statuses')
  return {
    pr: newest.number,
    // A check tied to an app is met only by that app. A commit status names no app, so it can't vouch for a tied one.
    has: ({ context, app_id: app }) => {
      const tied = app !== undefined && app !== null
      return (!tied && statuses.some((s) => s.context === context)) || runs.some((r) => r.name === context && (!tied || r.app?.id === app))
    },
  }
}

/** Why a required check can't be vouched for, or null. GitHub would wait for a check nothing reports on every pull request. */
function unreported({ repo, api, branch, before, after }) {
  const required = after.required_status_checks?.checks ?? []
  if (required.length === 0) return null
  let reported
  try {
    reported = readReported(api, repo.slug, branch, repo.requireChecksAfterLabel)
  } catch (cause) {
    return cause.message
  }
  const silent = required.filter((c) => !reported.has(c)).map((c) => c.context)
  if (silent.length === 0) return null
  const old = silent.filter((name) => before?.required_status_checks?.checks.some((c) => c.context === name))
  const fresh = silent.filter((name) => !old.includes(name))
  const named = old.filter((name) => repo.expectedChecks.includes(name))
  const stale = old.filter((name) => !named.includes(name))
  return [
    `not reported on the newest ${repo.requireChecksAfterLabel ? `merged pull request labelled ${READY_LABEL}` : 'merged pull request'} (#${reported.pr}): ${silent.join(', ')}.`,
    'GitHub waits for a required check on every pull request.',
    ...(fresh.length > 0 ? [`If ${fresh.join(', ')} is new, merge one that runs it and try again.`] : []),
    ...(named.length > 0 ? [`${named.join(', ')} is already required and the config expects it: see which app and job report it, and if the job is gone, correct expectedChecks first.`] : []),
    ...(stale.length > 0 ? [`${stale.join(', ')} is already required: if the job is gone, take it off with --drop-check.`] : []),
  ].join(' ')
}

/** Turn on delete_branch_on_merge where it is off. Its failure says nothing about the rule, which is already settled. */
function deleteMergedBranches({ repo, api, write, out }) {
  const setting = `delete_branch_on_merge (repository setting, was off; way back: PATCH repos/${repo.slug} with it false)`
  if (!write) {
    out(`   would turn on ${setting}\n`)
    return true
  }
  const answer = api(['--method', 'PATCH', `repos/${repo.slug}`, '-F', 'delete_branch_on_merge=true'])
  if (answer.status === 200) out(`   turned on ${setting}\n`)
  else out(`   FAILED: the rule is as printed, but GitHub did not take delete_branch_on_merge: ${said(answer)}\n`)
  return answer.status === 200
}

/** One repository, start to finish. Returns true when its rule is, or would be, as printed. `build` is for the tests. */
export function protectRepo({ repo, api, write, drop, out, build = ruleAfter }) {
  const show = (title, rule) => out(`   ${title}:\n${describeRule(rule).map((l) => `     ${l}\n`).join('')}`)
  const refuse = (why) => {
    out(`   REFUSED, nothing sent: ${why}\n`)
    return false
  }
  out(`== ${repo.slug}\n`)
  let sent = false
  try {
    const about = get(api, `repos/${repo.slug}`)
    const branch = about.default_branch
    if (typeof branch !== 'string' || branch === '') return refuse('could not read the default branch')
    const before = readRule(api, repo.slug, branch)
    show(`before (${branch})`, before)
    const absent = drop.filter((name) => !before?.required_status_checks?.checks.some((c) => c.context === name))
    if (absent.length > 0) return refuse(`--drop-check names a check the rule does not have: ${absent.join(', ')}`)

    const after = build(repo, before, drop)
    show('after', after)
    const loose = looser(before, after)
    for (const { what } of loose) out(`   LOOSER: ${what}\n`)
    if (loose.some((l) => !drop.includes(l.check))) return refuse('the result would be looser than the rule in force')

    const path = `repos/${repo.slug}/branches/${encodeURIComponent(branch)}/protection`
    const unchanged = before !== null && sameRule(after, before)
    const problem = unreported({ repo, api, branch, before, after })
    if (unchanged) {
      out('   no change to the rule\n')
      if (problem) out(`   WARNING, about the rule in force: ${problem}\n`)
    } else {
      if (problem) return refuse(problem)
      if (after[SIGNATURES]) return refuse('the rule requires signed commits, and GitHub does not say whether a write keeps that. Add the checks in Settings, Branches')
      const body = JSON.stringify(putBody(after))
      out(`   ${write ? 'sending' : 'would send'}: PUT ${path}\n     ${body}\n`)
      if (before) out(`   way back: PUT the same path with\n     ${JSON.stringify(putBody(before))}\n`)
      else out('   way back: delete the rule in the repository settings (there was none)\n')
      if (write) {
        // The reads above take a while. A rule someone changed meanwhile must not be put back as it was.
        if (!isDeepStrictEqual(readRule(api, repo.slug, branch), before)) return refuse('the rule changed while this was running. Run it again')
        sent = true
        const answer = api(['--method', 'PUT', path, '--input', '-'], body)
        if (answer.status >= 400 && answer.status < 500) {
          out(`   FAILED: GitHub refused the rule, so nothing was changed: ${said(answer)}\n`)
          return false
        }
        if (answer.status !== 200) throw new Error(`GitHub did not confirm the rule: ${said(answer)}`)
        const read = readRule(api, repo.slug, branch)
        show('read back', read)
        if (!read || !sameRule(after, read)) throw new Error('the rule read back is not the one sent')
      }
    }
    return about.delete_branch_on_merge === true || deleteMergedBranches({ repo, api, write, out })
  } catch (cause) {
    if (!sent) return refuse(cause.message)
    out(`   FAILED after sending: ${cause.message}. Read the rule on GitHub; the way back is above.\n`)
    return false
  }
}

export function parseArgs(argv) {
  const opts = { write: false, config: '~/.ship-bot/config.json', names: [], drop: [], help: false }
  let dry = false
  const rest = [...argv]
  const value = (flag) => {
    const next = rest.shift()
    if (!next || next.startsWith('--')) throw new Error(`${flag} needs a value`)
    return next
  }
  while (rest.length > 0) {
    const arg = rest.shift()
    if (arg === '--write') opts.write = true
    else if (arg === '--dry-run') dry = true
    else if (arg === '--config') opts.config = value(arg)
    else if (arg === '--repo') opts.names.push(value(arg))
    else if (arg === '--drop-check') opts.drop.push(value(arg))
    else if (arg === '-h' || arg === '--help') opts.help = true
    else throw new Error(`unknown argument ${arg}`)
  }
  if (dry && opts.write) throw new Error('--dry-run and --write contradict each other')
  if (opts.drop.length > 0 && opts.names.length !== 1) throw new Error('--drop-check needs exactly one --repo')
  return opts
}

export function main(argv, { api = ghApi, out = (s) => process.stdout.write(s), err = (s) => process.stderr.write(s) } = {}) {
  let opts
  let repos
  try {
    opts = parseArgs(argv)
    if (opts.help) {
      out(USAGE)
      return 0
    }
    // The bot's own loader, so a config the bot would refuse is refused here too.
    repos = protectionPlan(loadConfig(expandHome(opts.config)), opts.names)
    const needed = opts.drop.filter((name) => repos[0].expectedChecks.includes(name))
    if (needed.length > 0) throw new Error(`--drop-check names a check the config expects: ${needed.join(', ')}`)
  } catch (cause) {
    err(`protect-branches.sh: ${cause.message}\n`)
    return 2
  }
  const failed = repos.filter((repo) => !protectRepo({ repo, api, write: opts.write, drop: opts.drop, out })).map((r) => r.slug)
  if (!opts.write) out('Dry run: nothing was changed. --write applies it.\n')
  else if (failed.length === 0) out('Done.\n')
  if (failed.length > 0) err(`protect-branches.sh: not done: ${failed.join(', ')}\n`)
  return failed.length > 0 ? 1 : 0
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2))
