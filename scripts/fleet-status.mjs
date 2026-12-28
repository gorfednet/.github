#!/usr/bin/env node
/**
 * One view of the fleet's open work, as status.json (render it with write-status-md.mjs).
 *
 *   node scripts/fleet-status.mjs [--out status.json] [--local] [--from status.json] [--only owner/name] [--include-private]
 *
 * Per repository: open pull requests (review verdict, CI state, the first unchecked
 * `## Next` line), branches ahead of the default branch with no pull request, lapsed
 * backlog dates, the last successful deploy run, incident lines dated in the last
 * 7 days, dependabot pull requests that are red or unreviewed, and whether the
 * default branch is red, failed Dependabot updater jobs (`updaterFailed`, never part of `mainRed`),
 * and the count of open Dependabot alerts past their target
 * (`alertsOverdue`, null when the alerts could not be read). Fleet-wide, from one search: the open report
 * issues (`reportIssues`, lib/reportIssues.mjs). `--local` adds the Mac rows (`local`: dirty clones,
 * clones behind origin, worktrees over 7 days, sessions idle over 24 h; `--no-fetch` skips the git fetch).
 * Hosted rows per repository: `idlePrs` (untouched over 3 days) and `duplicatePrs` (two open PRs naming one backlog id). `--from` reuses an earlier status.json for the
 * repositories (so --local can be added to a fresh copy without asking GitHub again).
 *
 * A private repository's row is reduced to its slug and counts (`redacted: true`),
 * because the workflow publishes status.json on a public branch. `--include-private`
 * keeps the full row (the local wrapper passes it; nothing it prints is published).
 *
 * Fails closed: a repository that cannot be read becomes a row with `unavailable`
 * set to the reason, and the process exits 1 after writing the file. A failed issue
 * search alone exits 5. Token:
 * FLEET_READ_TOKEN or GH_TOKEN.
 */
import { execFile, execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { CARRY_HOURS } from './lib/carryHours.mjs'

import { isMain } from '../templates/verification-kit/lib/isMain.mjs'
import { lapsedBacklog, pinnedRefs, UPDATER_PATH } from './fleet-report.mjs'
import { backlogIds, collectLocal, duplicatePrs, idlePrs } from './lib/hygiene.mjs'
import { LOCAL_COUNTS_SOURCE, readLocalCounts } from './lib/localCounts.mjs'
import { collectPrCost } from './lib/prCost.mjs'
import { fourCounts } from './lib/fourCounts.mjs'
import { backlogFromStatus, buildInventory, collectHerdrJobs, collectSessions, collectWorktrees, fetchOpenPrs, planRows, summarizeInventory } from './lib/inventory.mjs'
import { collectReportIssues } from './lib/reportIssues.mjs'
import { claudeReviewVerdict } from './lib/reviewVerdict.mjs'

const DAY = 86_400_000
const FAILED = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'ERROR', 'STALE'])
const INCIDENT_FILES = ['docs/incidents.md', 'docs/ledger.md', 'docs/incident-ledger.md', 'INCIDENTS.md', 'docs/audit/incidents.md', 'docs/audit/ledger.md']

/** Open (not landed, not declined) backlog entries, enough to map them: id, title, status, reviewBy. */
export function openBacklog(backlog) {
  const entries = Array.isArray(backlog) ? backlog : (backlog?.entries ?? [])
  return entries
    .filter((e) => e && typeof e.id === 'string' && !['landed', 'declined'].includes(e.status) && e.id !== 'example-entry-replace-me')
    .map((e) => ({ id: e.id, title: String(e.title ?? ''), status: String(e.status ?? ''), reviewBy: typeof e.reviewBy === 'string' ? e.reviewBy : null }))
}

/** The first unchecked `- [ ]` line under a `## Next` heading, else null. */
export function nextItem(body) {
  let inNext = false
  for (const line of String(body ?? '').split(/\r?\n/)) {
    if (/^#{1,6}\s+/.test(line)) {
      inNext = /^##\s+Next\s*$/i.test(line.trim())
      continue
    }
    if (!inNext) continue
    const match = /^\s*[-*]\s+\[ \]\s+(.+?)\s*$/.exec(line)
    if (match) return match[1]
  }
  return null
}

// Events whose runs record the default branch head, not the commit that triggered them.
const FOREIGN_HEAD_EVENTS = new Set(['issue_comment', 'workflow_run'])

/**
 * True for a run of GitHub's own Dependabot updater (plan row 1.601). It fails on dependency state, usually upstream,
 * so it says nothing about the commit GitHub files it under (main's head at that moment). Matched on the event and the exact path:
 * GitHub sets both, and a workflow file in a repository always has a `.github/workflows/` path. Never on the name: a
 * repository workflow can be called "Dependabot Updates" too, and a real updater run's `name` is its job's title.
 * Every other `dynamic` run (code scanning, Pages) still counts.
 */
export const isUpdaterRun = (run) => run?.event === 'dynamic' && run.path === UPDATER_PATH

/**
 * How many updater jobs last failed among `runs`. All of a repository's updater runs share one workflow id,
 * so the latest run is picked per job: the run name without its " - Update #<n>" suffix.
 */
export function updaterFailures(runs) {
  const latest = new Map()
  for (const run of (Array.isArray(runs) ? runs : []).filter((r) => isUpdaterRun(r) && r.status === 'completed')) {
    const job = String(run.name ?? run.id).replace(/ - Update #\d+$/, '')
    if (!latest.has(job) || (run.run_number ?? 0) > (latest.get(job).run_number ?? 0)) latest.set(job, run)
  }
  return [...latest.values()].filter((r) => FAILED.has(String(r.conclusion).toUpperCase())).length
}

/** A finished run whose every job was skipped: it says nothing about the commit. */
const ranNothing = (run) => run.status === 'completed' && String(run.conclusion).toUpperCase() === 'SKIPPED'

/**
 * green, red, pending or none for one commit, from the REST results a fine-grained token can read:
 * `runs` is the `workflow_runs` array of `actions/runs?head_sha=` and `status` the combined commit status.
 * Only the latest run of each workflow counts, so a re-run replaces the attempt it superseded.
 * Comment-triggered runs (`issue_comment`, the review caller) and `workflow_run` runs (a workflow chained off another
 * run) are dropped before the latest run per workflow is picked: both record the default branch head as head_sha
 * whatever commit triggered them, so they don't speak for that commit. A failed review run leaves the PR's review at
 * not-run. Cost: a gate chained by `workflow_run` on main would be ignored here too (none in the fleet, 6 Dec 2026),
 * and fleet-report.mjs still reads such runs on main (row 1.266, .github 381).
 * Dependabot updater runs (`isUpdaterRun`) are dropped too, and counted by `updaterFailures` instead.
 * A run whose every job was skipped replaces no other run of its workflow (plan row 1.785): a workflow that a label starts
 * gets such a run from each other label, and it would hide the red, cancelled or running one before it.
 */
export function ciState(runs, status = null) {
  const latest = new Map()
  for (const run of Array.isArray(runs) ? runs : []) {
    if (FOREIGN_HEAD_EVENTS.has(run.event) || isUpdaterRun(run)) continue
    const key = run.workflow_id ?? run.name ?? run.id
    const seen = latest.get(key)
    if (seen && ranNothing(run) !== ranNothing(seen)) {
      if (ranNothing(seen)) latest.set(key, run)
      continue
    }
    if (!seen || (run.run_number ?? 0) > (seen.run_number ?? 0) || ((run.run_number ?? 0) === (seen.run_number ?? 0) && (run.run_attempt ?? 1) > (seen.run_attempt ?? 1))) latest.set(key, run)
  }
  const statuses = Array.isArray(status?.statuses) ? status.statuses : []
  if (latest.size === 0 && statuses.length === 0) return 'none'
  let pending = false
  for (const run of latest.values()) {
    if (run.status !== 'completed') {
      pending = true
      continue
    }
    if (FAILED.has(String(run.conclusion).toUpperCase())) return 'red'
  }
  if (statuses.length > 0) {
    // The combined state of a commit with no statuses reads "pending", so it only counts when some exist.
    const state = String(status.state).toUpperCase()
    if (FAILED.has(state)) return 'red'
    if (state === 'PENDING') pending = true
  }
  return pending ? 'pending' : 'green'
}

/** Count of lines dated within the 7 days up to `today` (YYYY-MM-DD). */
export function recentLines(text, today) {
  const end = Date.parse(`${today}T00:00:00Z`)
  let count = 0
  for (const line of String(text).split(/\r?\n/)) {
    for (const m of line.matchAll(/\b(\d{4}-\d{2}-\d{2})\b/g)) {
      const t = Date.parse(`${m[1]}T00:00:00Z`)
      if (Number.isFinite(t) && t <= end && end - t < 7 * DAY) {
        count += 1
        break
      }
    }
  }
  return count
}

export const isDependabot = (login) => /dependabot/i.test(login ?? '')

/** Dependabot pull requests that are red or lack a clean review. */
export function dependabotRed(prs) {
  return prs.filter((p) => isDependabot(p.author) && (p.ci === 'red' || p.review !== 'clean')).length
}

const HOUR = 3_600_000

/**
 * Open Dependabot alerts past their target: critical or high older than 72 hours, every other severity
 * older than 7 days (docs/maintenance.md in ops, plan row 3.20l). `alerts` is the REST list for
 * `state=open`. Counts only: nothing about a package, an advisory or a path leaves this function.
 * An alert whose age can't be read, or whose severity isn't one of the four known, counts against the shorter 72-hour target (and an undated one as overdue), because it can't be shown to be within the longer one.
 */
export function overdueAlerts(alerts, now = new Date()) {
  let count = 0
  for (const alert of Array.isArray(alerts) ? alerts : []) {
    const severity = String(alert?.security_advisory?.severity ?? alert?.security_vulnerability?.severity ?? '').toLowerCase()
    const limit = ['medium', 'low'].includes(severity) ? 7 * 24 * HOUR : 72 * HOUR
    const age = now - Date.parse(alert?.created_at)
    if (!Number.isFinite(age) || age > limit) count += 1
  }
  return count
}

/**
 * The overdue count for one repository, or null (UNKNOWN) when the alerts can't be read: a token without
 * the Dependabot alerts permission answers 403 or 404, and alerts switched off answer 403. Never 0 then,
 * because 0 would read as "nothing is overdue". The workflow log is public, so for a repository whose row is redacted only the HTTP status is logged, never the error text.
 */
export function alertsOverdue(slug, now, json, log = console.error, redact = false) {
  return readAlerts(slug, now, json, log, redact).count
}

/**
 * Why a read of the alerts failed, as one of five fixed words (never the error text): GitHub's primary or
 * secondary rate limit (both answer 403, some 429, and say "rate limit" in the body: checked first, so a
 * quota that ran out is never read as a token gap), alerts switched off for the repository, an archived
 * repository, a token without the Dependabot alerts permission (403 or 404 with no other cause), or
 * anything else. Told apart from GitHub's wording, so a wording change falls
 * to `no-token-access` or `read-error`, never to a count.
 */
export function alertsUnreadReason(text) {
  if (/rate limit|abuse detection|HTTP 429/i.test(text)) return 'rate-limited'
  if (/disabled/i.test(text)) return 'alerts-off'
  if (/archived/i.test(text)) return 'archived'
  if (/HTTP (403|404)|not accessible|permission/i.test(text)) return 'no-token-access'
  return 'read-error'
}

/** `{ count, why }`: the overdue count, or `count: null` with the fixed-word reason it could not be read. */
export function readAlerts(slug, now, json, log = console.error, redact = false) {
  try {
    const pages = json(['api', '--paginate', '--slurp', `repos/${slug}/dependabot/alerts?state=open&per_page=100`])
    return { count: overdueAlerts(pages.flat(), now), why: null }
  } catch (cause) {
    const text = String(cause.stderr || cause.message)
    const reason = redact ? (/HTTP (\d{3})/.exec(text)?.[0] ?? 'read failed') : text.trim().split('\n')[0]
    log(`::warning::fleet-status could not read Dependabot alerts for ${slug}: ${reason}`)
    return { count: null, why: alertsUnreadReason(text) }
  }
}

/** The repositories to cover: fleet.json plus any ship-bot repo it lacks. */
/** Where a repository keeps the kit manifest: fleet.json's evidencePaths where it moves the file (this repository holds the canonical copy under templates/). */
export const KIT_MANIFEST = 'verification-kit/MANIFEST.json'
export const kitPathFor = (project) => project?.evidencePaths?.[KIT_MANIFEST] ?? KIT_MANIFEST

/** fleet.json projects stood down with monitorClass dormant (TowIt, wychwood: archived on GitHub, plan row 4.7). */
export const dormantRepos = (fleet) => fleet.projects.filter((p) => p.monitorClass === 'dormant').map((p) => p.slug)

/** Dormant projects are left out, from fleet.json and ship-bot alike, and named once in the dormant line instead. */
export function repoList(fleet, shipBotConfig) {
  const dormant = dormantRepos(fleet)
  const slugs = fleet.projects.map((p) => p.slug).filter((s) => !dormant.includes(s))
  for (const repo of shipBotConfig?.repos ?? []) if (repo.slug && !slugs.includes(repo.slug) && !dormant.includes(repo.slug)) slugs.push(repo.slug)
  return slugs
}

const execFileAsync = promisify(execFile)

/**
 * The most recent successful run of any workflow whose name or path mentions deploy.
 * Asks each such workflow for its own latest success, so a busy repository's other runs can't push it out of a page.
 * `api` takes a path and returns parsed JSON.
 */
export function latestDeploy(slug, api, listed = null) {
  const workflows = listed ?? api(`repos/${slug}/actions/workflows?per_page=100`).workflows ?? []
  let best = null
  for (const w of workflows) {
    if (w.state !== 'active' || !/deploy/i.test(`${w.name} ${w.path}`)) continue
    const run = (api(`repos/${slug}/actions/workflows/${w.id}/runs?status=success&per_page=1`).workflow_runs ?? [])[0]
    if (run && (!best || run.updated_at > best.at)) best = { name: w.name, at: run.updated_at, url: run.html_url }
  }
  return best
}


/** The repository whose kit every caller's gate runs, and where its manifest lives. */
export const KIT_SOURCE = { slug: 'gorfednet/.github', manifest: 'templates/verification-kit/MANIFEST.json' }
const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/

/** Workflow files most likely to call the shared gate come first, so the read usually stops after one or two. */
const callerLike = (w) => /pr-check|verif|gate|ci|test/i.test(w.path)
const callerFirst = (a, b) => Number(callerLike(b)) - Number(callerLike(a))

/** A `uses:` target that is the verification-gate action itself. setup-node, claude-review and the like say nothing about the kit. */
const gateAction = (target) => target === '.github/actions/verification-gate'

const PR_CHECK_USES = /^([ \t]*)uses:[ \t]*["']?gorfednet\/\.github\/\.github\/workflows\/pr-check-[^/@\s]+\.ya?ml@([^\s#"']+)/
const emptyValue = (raw) => ['', '""', "''", '~', 'null'].includes(raw.replace(/(^|\s)#.*$/, '').trim())

/**
 * The refs of the pr-check reusable-workflow calls in a workflow that pass a non-empty `verification-kit`.
 * Each pr-check workflow defaults that input to "" and runs its gate step only when it is not empty, so a call
 * without it runs no kit and is not a pin. The `with:` read is the call's own job only: the lines around the
 * `uses:` key at its indent or deeper.
 */
function prCheckGateRefs(body) {
  const lines = body.split('\n')
  const indentOf = (line) => line.match(/^[ \t]*/)[0].length
  const skip = (line) => line.trim() === '' || /^\s*#/.test(line)
  const refs = []
  for (let i = 0; i < lines.length; i++) {
    const m = PR_CHECK_USES.exec(lines[i])
    if (!m) continue
    const indent = m[1].length
    let from = i
    while (from > 0 && (skip(lines[from - 1]) || indentOf(lines[from - 1]) >= indent)) from--
    let to = i
    while (to + 1 < lines.length && (skip(lines[to + 1]) || indentOf(lines[to + 1]) >= indent)) to++
    let passes = false
    for (let j = from; j <= to; j++) {
      const w = /^([ \t]*)with:[ \t]*(.*)$/.exec(lines[j])
      if (!w || w[1].length !== indent) continue
      const flow = /^\{(.*)\}\s*(#.*)?$/.exec(w[2].trim())
      if (flow) {
        const kit = /(?:^|,)\s*["']?verification-kit["']?\s*:\s*([^,]*)/.exec(flow[1])
        if (kit && !emptyValue(kit[1])) passes = true
        continue
      }
      for (let k = j + 1; k <= to && (skip(lines[k]) || indentOf(lines[k]) > indent); k++) {
        const kit = /^[ \t]*["']?verification-kit["']?[ \t]*:(.*)$/.exec(lines[k])
        if (kit && !skip(lines[k]) && !emptyValue(kit[1])) passes = true
      }
    }
    if (passes) refs.push(m[2])
  }
  return refs
}

const VENDORED_RUN = /^(?:(?:then|do|else)\s+)?node(?:\s+--?[\w-]+(?:=\S+)?)*\s+(?:\.\/)?verification-kit\/bin\/[\w.-]+\.mjs(?:\s|$)/

/** The commands in a `run:` value (inline, or the indented lines of a block scalar), comments cut, split on && ; || and |. */
function runCommands(body) {
  const lines = body.split('\n')
  const out = []
  const split = (text) => text.replace(/\s#.*$/, '').split(/&&|\|\||;|\|/).map((c) => c.trim()).filter(Boolean)
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(lines[i])
    if (!m || /^\s*#/.test(lines[i])) continue
    const rest = m[2].trim()
    if (/^[|>][+-]?\d*\s*(#.*)?$/.test(rest)) {
      const keyIndent = lines[i].match(/^(\s*)(?:-\s+)?/)[0].length
      for (let j = i + 1; j < lines.length; j++) {
        const indent = lines[j].match(/^(\s*)/)[1].length
        if (lines[j].trim() !== '' && indent < keyIndent + (/^\s*-\s/.test(lines[i]) ? 0 : 1)) break
        if (lines[j].trim() !== '' && !/^\s*#/.test(lines[j])) out.push(...split(lines[j]))
      }
    } else if (rest !== '') out.push(...split(rest.replace(/^(["'])(.*)\1$/, '$2')))
  }
  return out
}

/** True when a `run:` value invokes `node` on a script in the repository's own vendored kit (verification-kit/bin/, exactly). */
export const runsVendoredKit = (body) => runCommands(body).some((c) => VENDORED_RUN.test(c))

/**
 * The ref a repository's workflows pin the shared gate to, read from the `uses: gorfednet/.github/...@ref`
 * lines (the gate runs this repository's kit at that ref, not the repository's vendored copy). Reads the
 * workflow files the run already listed, caller-like names first, and takes the pin from the files that call the
 * verification-gate action, or a pr-check reusable workflow at main with a non-empty `verification-kit` (which
 * calls the action at main; without that input it runs no gate and is no pin; at another ref it is an error). Every active file is read; differing refs across files are an error. Answers `{ ref }`; with no active gate
 * caller, `{ vendored: true }` when a workflow runs the repository's own verification-kit/bin (the vendored
 * kit is what runs there), else `{ none: true }` for a tier-0 repository (fleet.json: gate off) or
 * `{ untiered: true }` for one fleet.json does not list (informational, never a failure); `{ error }` for
 * everything else: an empty or unreadable list, a gate call with a mixed or unparseable
 * ref, or no gate caller at tier 1 and above. Never a silent "current". Error text names no path, so it can be published.
 * `text` is (path) => string | null (null: the file is not on the default branch, so it is skipped; a read that throws propagates).
 */
export function readKitPin(workflows, text, { tier } = {}) {
  if (!Array.isArray(workflows)) return { error: 'workflow list empty' }
  // An empty list is a repository with no workflows (the API answers 200): it falls through to the tier rules below,
  // so a tier-0 repository reads `none` and a tier-1 one reads an error.
  const files = workflows.filter((w) => w.state === 'active' && /^\.github\/workflows\/[^/]+\.ya?ml$/.test(w.path ?? '')).sort(callerFirst)
  let vendored = false
  const found = new Set()
  for (const w of files) {
    const body = text(w.path)
    // Not on the default branch (renamed, deleted, or only ever seen on a PR branch): it pins nothing there, so skip it.
    // A read that throws is not this case; it reaches the caller's catch and the row goes unavailable or error.
    if (body === null) continue
    // A direct call of the action runs the kit at the ref written. A pr-check-*.yml reusable workflow calls
    // verification-gate@main itself, but only when the caller passes verification-kit, and only main's copy is known to:
    // what a pr-check workflow at another ref calls (nothing at all before the gate step existed) is not in the caller's
    // text, so that is an error rather than a guess. No fleet caller pins pr-check anywhere but main.
    const viaPrCheck = prCheckGateRefs(body)
    if (viaPrCheck.some((ref) => ref !== 'main')) return { error: 'a workflow calls a pr-check workflow at a ref other than main, so the gate it runs cannot be read' }
    const gate = [...pinnedRefs([body]).filter((u) => gateAction(u.target)), ...viaPrCheck.map((ref) => ({ ref }))]
    if (gate.length === 0) {
      if (runsVendoredKit(body)) vendored = true
      continue
    }
    const refs = [...new Set(gate.map((u) => u.ref))]
    if (refs.length !== 1) return { error: `a workflow pins the gate at ${refs.length} different refs` }
    if (!SAFE_REF.test(refs[0])) return { error: 'a workflow pins the gate at an unreadable ref' }
    found.add(refs[0])
  }
  if (found.size > 1) return { error: `workflows pin the gate at ${found.size} different refs` }
  if (found.size === 1) return { ref: [...found][0] }
  if (vendored) return { vendored: true }
  if (tier === 0) return { none: true }
  if (tier === undefined) return { untiered: true }
  return { error: workflows.length === 0 ? 'workflow list empty' : 'no active workflow calls the shared gate' }
}

/** A pin with the kit version at its ref: `main` is the canonical kit itself (no call); any other ref's manifest is read once per process (the cache is shared within one process only). */
export function resolveKitPin(pin, json, cache = new Map()) {
  if (pin.error || pin.none || pin.untiered || pin.vendored || pin.ref === 'main') return pin
  if (!cache.has(pin.ref)) {
    let outcome
    try {
      const body = fileText(KIT_SOURCE.slug, `${KIT_SOURCE.manifest}?ref=${encodeURIComponent(pin.ref)}`, json)
      outcome = body === null ? { error: `ref ${pin.ref} has no kit manifest` } : { version: JSON.parse(body).version ?? '' }
    } catch (cause) {
      // A rate limit is the run's problem, not the ref's: let the row go unavailable. Any other failure answers this row only and is not cached.
      if (/rate limit/i.test(String(cause.stderr || cause.message))) throw cause
      return { ref: pin.ref, error: `ref ${pin.ref} unreadable` }
    }
    cache.set(pin.ref, outcome)
  }
  const got = cache.get(pin.ref)
  return got.error ? { ref: pin.ref, error: got.error } : { ref: pin.ref, version: got.version }
}

/** ahead_by for each branch against base (null when the branch shares no history with it), 8 requests at a time (a repository can hold hundreds of branches). */
export async function aheadCounts(slug, base, names, run = (args) => execFileAsync('gh', args, { encoding: 'utf8' }).then((r) => r.stdout)) {
  const results = new Array(names.length)
  let next = 0
  const worker = async () => {
    while (next < names.length) {
      const i = next++
      try {
        results[i] = Number((await run(['api', `repos/${slug}/compare/${base}...${names[i]}`, '--jq', '.ahead_by'])).trim())
      } catch (cause) {
        // An orphan or otherwise unrelated branch has no common ancestor: GitHub answers 404. Record it, don't fail the repository.
        if (!/No common ancestor|HTTP 404/i.test(String(cause.stderr || cause.message))) throw cause
        results[i] = null
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, names.length) }, worker))
  return results
}

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 })
}
const ghJson = (args) => JSON.parse(gh(args))

function fileText(slug, path, json = ghJson) {
  try {
    const out = json(['api', `repos/${slug}/contents/${path}`])
    if (out.encoding !== 'base64') throw new Error(`${path} came back without content`)
    return Buffer.from(out.content, 'base64').toString('utf8')
  } catch (cause) {
    if (/HTTP 404/.test(String(cause.stderr || cause.message))) return null
    throw cause
  }
}

/** True when the repository API says the repository is not public. Unknown visibility counts as private. */
export const isPrivateRepo = (repo) => repo.private === true || (repo.visibility ?? 'private') !== 'public'

/** A private repository's pin as ref, version and state only: no file path or message from its workflows. */
export const redactPin = (pin) => ({
  ...(typeof pin.ref === 'string' ? { ref: pin.ref } : {}),
  ...(typeof pin.version === 'string' ? { version: pin.version } : {}),
  ...(pin.none === true ? { none: true } : {}),
  ...(pin.untiered === true ? { untiered: true } : {}),
  ...(pin.vendored === true ? { vendored: true } : {}),
  ...(pin.error ? { error: 'unreadable' } : {}),
})

/** The slug and counts only: no title, branch, next line, backlog id or run URL leaves a private repository. */
export function redactRepo(full) {
  return {
    slug: full.slug,
    redacted: true,
    mainRed: full.mainRed,
    openPrCount: full.openPrs.length,
    lapsedBacklogCount: full.lapsedBacklog.length,
    noPrCount: full.branchesAhead.length,
    idlePrCount: full.idlePrs.length,
    duplicatePrCount: full.duplicatePrs.length,
    dependabotRedCount: full.dependabotRed,
    // A count: no package, job title or run URL.
    ...(Number.isInteger(full.updaterFailed) ? { updaterFailed: full.updaterFailed } : {}),
    // A count. The report-issue search is checked against it, then it is dropped.
    ...(Number.isInteger(full.openIssueCount) ? { openIssueCount: full.openIssueCount } : {}),
    // A version number is not private; the fleet-wide check needs it from every row.
    kitVersion: full.kitVersion,
    // A private repository's redacted row keeps `archived: true`, so the flag is published for it too. The slug and the counts
    // are already public, and the kit check needs the flag to skip a repository nobody can change (plan rows 1.198, 1.200).
    ...(full.archived === true ? { archived: true } : {}),
    // A ref and a version number name nothing private; the gate's version is what the fleet-wide check reads.
    ...(full.kitPin ? { kitPin: redactPin(full.kitPin) } : {}),
    // A count (or null for UNKNOWN) names no package or advisory.
    alertsOverdue: full.alertsOverdue,
  }
}

/**
 * One repository's row, with errors turned into an `unavailable` row. Privacy is decided from the
 * repository record before anything else is parsed, and a failed privacy read counts as private, so a
 * private repository that then fails to read publishes only the word "unreadable" (an error message can
 * quote the file it choked on). `json` and `log` are injectable for tests.
 */
export async function collectRepo(slug, now = new Date(), { includePrivate = false, json = ghJson, log = console.error, kitPath = KIT_MANIFEST, carryBranches, pinCache, tier } = {}) {
  let repo
  let isPrivate = true
  try {
    repo = json(['api', `repos/${slug}`])
    isPrivate = isPrivateRepo(repo)
  } catch (cause) {
    repo = cause
  }
  try {
    if (repo instanceof Error) throw repo
    return await gatherRepo(slug, now, { includePrivate, json, repo, kitPath, carryBranches, log, pinCache, tier })
  } catch (cause) {
    const detail = String(cause.stderr || cause.message).trim().split('\n')[0]
    // A rate-limit answer names no file, so it is safe to say even for a private repository: without it, 18 rows
    // that all read "unreadable" at once cannot be told from a quota at zero (16 November 2026).
    const limited = /rate limit/i.test(detail)
    const reason = limited ? 'GitHub rate limit exceeded' : isPrivate && !includePrivate ? 'unreadable' : detail
    log(`::error::fleet-status could not read ${slug}: ${reason}`)
    return { slug, unavailable: reason }
  }
}

/**
 * A public repository's face: whether it has a description, homepage and topics, its latest release, and how long
 * its oldest commit past that release has waited (first-release rule, plan row 1.66). Booleans and counts only.
 * `unread` is a read that failed, never a pass. A rate limit still throws, so it is never shown as a gap.
 */
export function readFace(slug, repo, now, json = ghJson) {
  const face = {
    description: typeof repo.description === 'string' && repo.description.trim() !== '',
    homepage: typeof repo.homepage === 'string' && repo.homepage.trim() !== '',
    topics: Array.isArray(repo.topics) ? repo.topics.length : 0,
    release: null,
    unreleasedDays: null,
  }
  try {
    let latest = null
    try {
      latest = json(['api', `repos/${slug}/releases/latest`])
    } catch (cause) {
      if (!/HTTP 404/.test(String(cause.stderr || cause.message))) throw cause
    }
    if (latest === null || typeof latest.tag_name !== 'string') return face
    face.release = latest.tag_name
    const cmp = json(['api', `repos/${slug}/compare/${encodeURIComponent(latest.tag_name)}...${encodeURIComponent(repo.default_branch)}`])
    const commits = Array.isArray(cmp.commits) ? cmp.commits : []
    // Nothing missing from the release reached main before the release existed, so a sync merge made earlier cannot date it.
    const releasedAt = Date.parse(latest.published_at ?? latest.created_at)
    const floor = Number.isFinite(releasedAt) ? releasedAt : -Infinity
    // The earliest the work could have reached main: a merge commit, or a commit dated on or after the release (a direct push,
    // squash or bot commit). A non-merge commit dated before the release is a branch commit that came in through a merge.
    const times = commits
      .filter((c) => (Array.isArray(c.parents) && c.parents.length > 1) || Date.parse(c.commit?.committer?.date) >= floor)
      .map((c) => Date.parse(c.commit?.committer?.date))
      .filter(Number.isFinite)
    const oldest = times.length > 0 ? Math.max(Math.min(...times), floor) : null
    if (cmp.ahead_by === 0) face.unreleasedDays = 0
    else if (Number.isInteger(cmp.ahead_by) && oldest !== null) face.unreleasedDays = Math.max(0, Math.floor((now - oldest) / DAY))
    else face.unread = true
  } catch (cause) {
    if (/rate limit/i.test(String(cause.stderr || cause.message))) throw cause
    face.unread = true
  }
  return face
}

/** Updater jobs are read over this many days: long enough to outlast merges, short enough that a dropped job's failure ages out. */
export const UPDATER_DAYS = 7

/**
 * Failed updater jobs in the last UPDATER_DAYS, whatever head they were filed under: read from main's current head they
 * would vanish at the next merge. One request, and none for a repository GitHub lists no updater for. Null (not read,
 * never 0) when the read fails, so it can't cost the row its `mainRed`; a rate limit still throws, as in readFace.
 */
export function readUpdaterFailures(slug, workflows, now, json, log = console.error) {
  const updater = workflows.find((w) => w.path === UPDATER_PATH)
  if (!updater) return 0
  const since = new Date(now - UPDATER_DAYS * DAY).toISOString().slice(0, 10)
  try {
    return updaterFailures(json(['api', '--paginate', '--slurp', `repos/${slug}/actions/workflows/${updater.id}/runs?created=%3E%3D${since}&per_page=100`]).flatMap((pg) => pg.workflow_runs ?? []))
  } catch (cause) {
    const text = String(cause.stderr || cause.message)
    if (/rate limit/i.test(text)) throw cause
    // The status only: the workflow log is public and the repository may not be.
    log(`::warning::fleet-status could not read Dependabot updater runs for ${slug}: ${/HTTP \d{3}/.exec(text)?.[0] ?? 'read failed'}`)
    return null
  }
}

/** CI state of a commit from the Actions and commit-status REST endpoints (no Checks permission needed). */
function ciForCommit(slug, sha, json) {
  // Paginated: comment-triggered runs (claude-review) record the default branch head as head_sha and can bury main's push run past page 1.
  const runs = json(['api', '--paginate', '--slurp', `repos/${slug}/actions/runs?head_sha=${sha}&per_page=100`]).flatMap((pg) => pg.workflow_runs ?? [])
  const status = json(['api', `repos/${slug}/commits/${sha}/status`])
  return ciState(runs, status)
}

export async function gatherRepo(slug, now = new Date(), { includePrivate = false, json = ghJson, repo = null, kitPath = KIT_MANIFEST, carryBranches, log = console.error, pinCache = new Map(), tier } = {}) {
  const today = now.toISOString().slice(0, 10)
  if (repo === null) repo = json(['api', `repos/${slug}`])
  const base = repo.default_branch
  const isPrivate = isPrivateRepo(repo)
  const raw = json([
    'pr', 'list', '--repo', slug, '--state', 'open', '--limit', '100',
    '--json', 'number,title,createdAt,updatedAt,labels,isDraft,headRefName,headRefOid,body,author',
  ])
  const openPrs = raw.map((p) => {
    const comments = json(['api', '--paginate', '--slurp', `repos/${slug}/issues/${p.number}/comments?per_page=100`]).flat()
    const ci = ciForCommit(slug, p.headRefOid, json)
    return {
      number: p.number,
      title: p.title,
      ageDays: Math.max(0, Math.floor((now - Date.parse(p.createdAt)) / DAY)),
      labels: p.labels.map((l) => l.name),
      draft: p.isDraft,
      review: claudeReviewVerdict(comments, p.headRefOid).state,
      headSha: p.headRefOid,
      ci,
      next: nextItem(p.body),
      author: p.author?.login ?? null,
    }
  })
  const prBranches = new Set(raw.map((p) => p.headRefName))
  // A light run (every 2 hours) keeps the previous full run's branch list: the compare calls, one per
  // branch, are the bulk of a run's GitHub requests, and the owner's 5,000-an-hour quota is shared.
  let branchesAhead
  // The carried list is the last full read's, so branches that have since gained a PR are dropped from it.
  if (carryBranches) branchesAhead = carryBranches.filter((b) => !prBranches.has(b.branch))
  else {
    const branches = json(['api', '--paginate', '--slurp', `repos/${slug}/branches?per_page=100`]).flat()
    // `status` is this report's own orphan branch (fleet-status.yml), with no history in common with main.
    const candidates = branches.map((b) => b.name).filter((n) => n !== base && n !== 'status' && !prBranches.has(n))
    const counts = await aheadCounts(slug, base, candidates)
    branchesAhead = candidates
      .map((branch, i) => (counts[i] === null ? { branch, ahead: 0, unrelated: true } : { branch, ahead: counts[i] }))
      .filter((b) => b.unrelated || b.ahead > 0)
  }
  const backlogText = fileText(slug, 'docs/backlog.json', json)
  const backlog = backlogText === null ? null : JSON.parse(backlogText)
  const lapsed = backlog === null ? [] : lapsedBacklog(backlog, today)
  const workflows = json(['api', `repos/${slug}/actions/workflows?per_page=100`]).workflows ?? []
  const deploy = latestDeploy(slug, (path) => json(['api', path]), workflows)
  let incidents = 0
  for (const path of INCIDENT_FILES) {
    const text = fileText(slug, path, json)
    if (text !== null) {
      incidents = recentLines(text, today)
      break
    }
  }
  // null: the repository carries no kit. An unreadable manifest is a thrown error, so the row is `unavailable`, never null.
  const manifestText = fileText(slug, kitPath, json)
  const kitVersion = manifestText === null ? null : (JSON.parse(manifestText).version ?? '')
  // The gate runs the kit at the ref the callers pin, so that ref (not the vendored manifest above) is the drift to report.
  let kitPin
  try {
    kitPin = resolveKitPin(readKitPin(workflows, (path) => fileText(slug, path, json), { tier }), json, pinCache)
    // A repository that runs its own vendored kit is held to its vendored manifest, as before.
    // A tier-0 repository is not a kit consumer: one kit script copied into its CI (MoonMan's check-ai-use-version) with no
    // MANIFEST.json is no kit to hold to a version, so it reads none. At tier 1 and above a missing manifest stays an error.
    if (kitPin.vendored) kitPin = kitVersion !== null ? { vendored: true, version: kitVersion } : tier === 0 ? { none: true } : { error: 'vendored kit has no manifest' }
  } catch (cause) {
    if (/rate limit/i.test(String(cause.stderr || cause.message))) throw cause
    kitPin = { error: 'workflow files unreadable' }
  }
  const mainSha = json(['api', `repos/${slug}/commits/${base}`]).sha
  const mainRed = ciForCommit(slug, mainSha, json) === 'red'
  const updaterFailed = readUpdaterFailures(slug, workflows, now, json, log)
  const alerts = readAlerts(slug, now, json, log, isPrivate && !includePrivate)
  const full = {
    slug,
    defaultBranch: base,
    mainRed,
    openPrs,
    branchesAhead,
    lapsedBacklog: lapsed,
    backlogOpen: openBacklog(backlog),
    idlePrs: idlePrs(raw, now),
    duplicatePrs: backlog === null ? [] : duplicatePrs(raw, backlogIds(backlog)),
    lastDeploy: deploy,
    // GitHub's count holds pull requests too. Past the list's limit of 100 the difference is unknown.
    ...(Number.isInteger(repo.open_issues_count) && raw.length < 100 ? { openIssueCount: Math.max(0, repo.open_issues_count - raw.length) } : {}),
    // The sha is already read for the CI check; the four counts compare it with ship-bot's lastDeployedSha.
    mainSha,
    incidents7d: incidents,
    dependabotRed: dependabotRed(openPrs),
    // Never part of mainRed. Absent when it could not be read.
    ...(updaterFailed === null ? {} : { updaterFailed }),
    kitVersion,
    kitPin,
    // Additive: set only when GitHub says archived. The kit check ignores such a row (plan row 1.198).
    ...(repo.archived === true ? { archived: true } : {}),
    alertsOverdue: alerts.count,
    // Public, unarchived rows only: the report lists what is missing from each repository's face.
    ...(!isPrivate && repo.archived !== true ? { face: readFace(slug, repo, now, json) } : {}),
    // Public rows only: which private repositories have alerts switched off is not published.
    ...(alerts.why ? { alertsUnread: alerts.why } : {}),
  }
  return isPrivate && !includePrivate ? redactRepo(full) : full
}

/** slug -> branch list to carry from an earlier status.json. A redacted private row has only a count: carried as that many placeholders, so redactRepo gives the same count and no branch call is made. */
export function carryMap(earlier) {
  return new Map(earlier.repos.map((r) => [r.slug, r.branchesAhead ?? (Number.isInteger(r.noPrCount) ? Array.from({ length: r.noPrCount }, () => ({ branch: '(private)', ahead: 1 })) : undefined)]))
}

/** Run `fn` over `items`, at most `limit` at once; results keep the input order. */
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i], i)
    }
  }))
  return out
}

/** A repository's open issue count checks the search and is not part of the report: rows are written without it. */
export const withoutIssueCounts = (rows) => rows.map(({ openIssueCount, ...row }) => row)

/** 1: a repository was unreadable. 5: every repository was read and only the issue search failed. */
export const exitCode = (failed, issues) => (failed > 0 ? 1 : issues?.measured === false ? 5 : 0)

/**
 * The inventory (plan row 1.17). PRs come from one cached GraphQL search; backlog entries from the rows
 * above; sessions, worktrees and Herdr jobs only on a run that looked at the Mac. Anything that could not
 * be read is null ("not measured").
 */
/**
 * The plan of record lives in private gorfednet/ops since plan row 1.30: Desk edits it on ops' `desk-log`
 * branch, and ops main trails it. Read through the API with the run's token, desk-log first. Only row ids and
 * substring matches come out of it; no plan text reaches STATUS.md. Null when neither ref can be read.
 */
export const PLAN_SOURCE = { slug: 'gorfednet/ops', path: 'control/plan-of-record.md', refs: ['desk-log', 'main'] }
export function readPlanOfRecord(json = ghJson, log = console.error) {
  for (const ref of PLAN_SOURCE.refs) {
    try {
      const text = fileText(PLAN_SOURCE.slug, `${PLAN_SOURCE.path}?ref=${ref}`, json)
      if (text !== null) return { text, ref }
    } catch (cause) {
      log(`::warning::inventory: plan of record unreadable at ${PLAN_SOURCE.slug}@${ref}: ${String(cause.message).split('\n')[0]}`)
    }
  }
  return null
}

/**
 * The Mac's counts (replan row N7), read from the ops data branch with the run's own token: one request, that
 * ref only, no other ref tried. Null when the file is absent, unreadable or refused by the strict reader, so a
 * hosted run says "not measured" and never 0. Only a rule id is logged, never a key or a value.
 */
export function fetchLocalCounts(json = ghJson, { now = Date.now(), log = console.error } = {}) {
  const { slug, path, ref } = LOCAL_COUNTS_SOURCE
  let text
  try {
    text = fileText(slug, `${path}?ref=${ref}`, json)
  } catch (cause) {
    log(`::warning::fleet-status: local counts unreadable: ${String(cause.message).split('\n')[0].replace(/https?:\/\/\S+/g, '<url>')}`)
    return null
  }
  return readLocalCounts(text, { now, log })
}

export function collectInventory(status, { includePrivate = false, local = false, now = new Date(), json = ghJson } = {}) {
  const readJson = (rel) => JSON.parse(readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8'))
  const plan = readPlanOfRecord(json)
  if (plan === null) console.error('::warning::inventory: no plan of record read, so no item matches a plan row this run')
  const planText = plan?.text ?? ''
  let prs = null
  try {
    prs = fetchOpenPrs({ cacheFile: join(process.env.TMPDIR ?? '/tmp', 'fleet-inventory-prs.json') })
  } catch (cause) {
    console.error(`::warning::inventory: pull requests not measured: ${String(cause.message).split('\n')[0]}`)
  }
  const backlog = backlogFromStatus(status)
  const root = join(homedir(), 'Developer', 'gorfednet')
  const inv = buildInventory({
    rows: planRows(planText),
    planText,
    today: now.toISOString().slice(0, 10),
    prs,
    backlog,
    sessions: local ? collectSessions() : null,
    worktrees: local ? collectWorktrees(root) : null,
    jobs: local ? collectHerdrJobs() : null,
    fleetRepos: repoList(readJson('fleet.json'), readJson('ship-bot/config.example.json')),
  })
  return { ...summarizeInventory(inv, { includePrivate, now, privateReposNotItemised: (status.repos ?? []).filter((r) => r.redacted).length }), planRead: plan !== null }
}

function arg(name) {
  const at = process.argv.indexOf(name)
  return at !== -1 ? process.argv[at + 1] : null
}

if (isMain(import.meta.url)) {
  const outPath = arg('--out') ?? 'status.json'
  const now = new Date()
  const fleet = JSON.parse(readFileSync(new URL('../fleet.json', import.meta.url), 'utf8'))
  const ship = JSON.parse(readFileSync(new URL('../ship-bot/config.example.json', import.meta.url), 'utf8'))
  if (process.env.FLEET_READ_TOKEN && !process.env.GH_TOKEN) process.env.GH_TOKEN = process.env.FLEET_READ_TOKEN
  let slugs = repoList(fleet, ship)
  if (arg('--only')) slugs = slugs.filter((s) => s === arg('--only'))
  let repos = []
  let failed = 0
  let carriedFrom = null
  if (arg('--from')) {
    repos = JSON.parse(readFileSync(arg('--from'), 'utf8')).repos
    failed = repos.filter((r) => r.unavailable).length
  } else {
    // Fanned out (plan row 1.14): the run is every 2 hours on a hosted runner, so it
    // has to take seconds. Each repository is read by its own `--only` child,
    // 10 at a time; a child that dies yields an `unavailable` row, never a gap.
    const extra = process.argv.includes('--include-private') ? ['--include-private'] : []
    // --carry-branches <earlier status.json>: a light run, reusing each repository's branch list from it.
    // Only while that read is under 23 hours old (it carries `branchesReadAt`): a dropped or late daily run
    // makes the next one full, whatever the hour is.
    const earlier = arg('--carry-branches') ? JSON.parse(readFileSync(arg('--carry-branches'), 'utf8')) : null
    const fresh = earlier?.branchesReadAt && now - Date.parse(earlier.branchesReadAt) < CARRY_HOURS * 3600 * 1000
    const carry = fresh ? carryMap(earlier) : null
    if (carry) extra.push('--carry-branches', arg('--carry-branches'))
    carriedFrom = carry ? earlier.branchesReadAt : null
    const rows = await mapLimit(slugs, 10, async (slug) => {
      if (slugs.length === 1) return collectRepo(slug, now, { includePrivate: process.argv.includes('--include-private'), carryBranches: carry?.get(slug), kitPath: kitPathFor(fleet.projects.find((p) => p.slug === slug)), tier: fleet.projects.find((p) => p.slug === slug)?.tier })
      try {
        const tmp = join(mkdtempSync(join(tmpdir(), 'fleet-status-')), 'one.json')
        await execFileAsync(process.execPath, [fileURLToPath(import.meta.url), '--only', slug, '--out', tmp, ...extra], { env: process.env, maxBuffer: 1 << 26 })
          .then((r) => process.stderr.write(r.stderr))
          // A child that could not read its repository exits 1 after writing its row; its ::error:: lines still reach the log.
          .catch((e) => process.stderr.write(e.stderr ?? ''))
        return JSON.parse(readFileSync(tmp, 'utf8')).repos[0]
      } catch (cause) {
        return { slug, unavailable: `read process failed: ${String(cause.message).split('\n')[0]}` }
      }
    })
    for (const row of rows) {
      if (row.unavailable) failed += 1
      repos.push(row)
    }
  }
  // With --from the repository data is the earlier snapshot's, so its generatedAt is kept.
  const prior = arg('--from') ? JSON.parse(readFileSync(arg('--from'), 'utf8')).generatedAt : null
  const status = { generatedAt: prior ?? now.toISOString(), renderedAt: now.toISOString(), repos, dormant: dormantRepos(fleet), branchesReadAt: carriedFrom ?? now.toISOString(), carried: carriedFrom !== null }
  if (process.argv.includes('--local')) {
    // The `local` object exists only when this run looked at the Mac; its absence means "not measured".
    status.local = collectLocal(join(homedir(), 'Developer', 'gorfednet'), { fetch: !process.argv.includes('--no-fetch') })
    if (status.local.dirtyClones !== null) status.dirtyLocal = status.local.dirtyClones
  }
  if (process.argv.includes('--local')) {
    // Plan row 1.169: the four counts, from ship-bot's board and state on this Mac. No GitHub read. Local only.
    const bot = join(homedir(), '.ship-bot')
    const readJson = (f) => { try { return JSON.parse(readFileSync(join(bot, f), 'utf8')) } catch { return null } }
    status.fourCounts = fourCounts({ board: readJson('board.json'), shipState: readJson('state.json'), repos, now: now.getTime() })
  }
  if (process.argv.includes('--local') && !process.argv.includes('--no-pr-cost')) {
    // Plan row 1.26: token cost of PRs closed in the last 7 days, from this Mac's transcripts and ~/.desk/pr-cost.jsonl.
    // Local only: the hosted run has neither, so the published STATUS.md never carries it. Null is "not measured".
    const cost = await collectPrCost({ now })
    status.prCost = cost.error ? null : cost
    if (cost.error) status.prCostUnread = cost.error
  }
  if (!process.argv.includes('--local') && !arg('--only')) {
    // (Not in a per-repository child: the parent reads the file once.)
    // A hosted run has no Mac: the janitor's daily counts stand in for the local rows (absent means "not measured").
    const counts = fetchLocalCounts(ghJson, { now: now.getTime() })
    if (counts) status.localCounts = counts
  }
  // One search for the whole fleet (plan row 1.441). A --from run reads nothing, so it keeps the earlier list.
  if (arg('--from')) {
    const earlierIssues = JSON.parse(readFileSync(arg('--from'), 'utf8')).reportIssues
    if (earlierIssues) status.reportIssues = earlierIssues
  } else if (!arg('--only')) {
    status.reportIssues = collectReportIssues(repos, { json: ghJson, now, dormant: status.dormant, includePrivate: process.argv.includes('--include-private') })
    // A per-repository child keeps the count: it is how the parent gets it.
    status.repos = withoutIssueCounts(repos)
  }
  if (process.argv.includes('--inventory')) {
    status.inventory = collectInventory(status, { includePrivate: process.argv.includes('--include-private'), local: process.argv.includes('--local'), now })
  }
  writeFileSync(outPath, `${JSON.stringify(status, null, 2)}\n`)
  console.log(`fleet-status: ${repos.length} repositories, ${failed} unavailable -> ${outPath}`)
  // Red after the file is written.
  const code = exitCode(failed, status.reportIssues)
  if (code !== 0) process.exit(code)
}
