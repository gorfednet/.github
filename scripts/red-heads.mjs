#!/usr/bin/env node
/**
 * Which test turned a pull request red, and what the next green head changed (plan row 1.672).
 *
 *   node scripts/red-heads.mjs [--days 14] [--out ~/.desk/red-heads] [--cache ~/.desk/red-heads-cache.json]
 *                              [--repo owner/name]...
 *
 * A scheduled report (the janitor's daily run, step 4c), never a pull request check. The report names
 * private repositories, so it is written under `~/.desk` and only counts go to stdout.
 *
 * For every pull request head with a failed job in the window it reads the failing test names from the
 * job's log, finds the next head on that pull request where the same job passed, and compares what the
 * pull request itself changes at the two heads:
 *
 *   product     only files that are not tests differ
 *   test        only test files differ
 *   both        both differ
 *   rerun only  the same head passed on a rerun, or a later head carries the same changes on the same base
 *   unknown     anything else, with the reason: never dropped
 *
 * "Test" is a path under test/, tests/, e2e/, __tests__/, __snapshots__/ or fixtures/, or a name such as
 * x.test.ts, x.spec.ts, test_x.py, test-x.sh or x.snap. Lockfiles and generated records, workflow files,
 * documents and test-runner config are neither: a head that changed only those is unknown. So is one where
 * the failing test's file was added by the pull request and then taken out (a deliberate break).
 *
 * A log GitHub no longer has is counted as unreadable. A failed job whose log names no test (a build, lint
 * or summary job) is counted by job name. Reviewer jobs and cancelled jobs are only counted.
 *
 * GitHub reads are cached by run, job and commit pair, so a finished run is read once. Exit 0 report
 * written, 1 a list it depends on could not be read (no report), 2 bad argument, 4 the quota is too low
 * to go on (what was read is cached, so the next run continues).
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { isMain } from '../templates/verification-kit/lib/isMain.mjs'

const DAY = 86400000
/** The quota is shared with the owner and the runner pool; below this the run stops. */
export const QUOTA_FLOOR = 1500
export const KINDS = ['product', 'test', 'both', 'rerun only', 'unknown']
/** Part of a log's cache key: raise it when `failingTests` changes, so the logs are read again. */
const PARSER = 4
/** Likewise for `reduceCompare`. */
const COMPARE = 2
const RED = ['failure', 'timed_out']
/** A run superseded by a push may hold a job that had already failed. */
const OPENED = [...RED, 'cancelled']
const REVIEW_JOB = /(^|\/ )review$|claude[- ]?review/i
/** Repositories with tests that fleet.json does not list. */
const EXTRA_REPOS = ['gorfednet/ops']

// ---------- test names from a log ----------

const clean = (name) =>
  name
    .replace(/^(?:file:\/\/)?(?:\/[^\s:]*?)?\/(?:_work|home\/runner\/work)\/[^/]+\/[^/]+\//, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300)

const DURATION = /\s+\(\d+(\.\d+)?m?s\)$/

/** A job log as plain lines: no timestamps, no colour, and none of the shell source a step echoes. */
export function logLines(text) {
  return text
    .split('\n')
    .map((line) => line.replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z /, ''))
    .filter((line) => !line.startsWith('\x1b[36;1m'))
    .map((line) => line.replace(/\x1b\[[0-9;]*m/g, '').replace(/\r$/, ''))
}

/** Playwright's closing "N failed" lists, or the numbered headers when a job was cut before its summary. */
function playwright(lines) {
  const title = (line) => {
    const m = /^\s*(?:\d+\) )?(?:\[[^\]]+\] › )?([^\s›]+\.[cm]?[jt]sx?):\d+:\d+ › (.+?)[\s─]*$/.exec(line)
    return m ? `${m[1]} › ${m[2]}` : null
  }
  const listed = []
  let summaries = 0
  for (let i = 0; i < lines.length; i++) {
    if (/^\s+\d+ (flaky|skipped|passed|did not run|interrupted)\b/.test(lines[i])) summaries++
    if (!/^\s+\d+ failed$/.test(lines[i])) continue
    summaries++
    for (let j = i + 1; j < lines.length && title(lines[j]); j++) listed.push(title(lines[j]))
  }
  // With a summary, a numbered header that is not under "failed" is a flaky test that passed on retry.
  if (summaries > 0) return listed
  return lines.filter((l) => /^\s+\d+\) /.test(l)).map(title).filter(Boolean)
}

function vitest(lines) {
  const found = []
  for (const line of lines) {
    const m = /^\s*FAIL\s+(?:\|[\w-]+\|\s+|[\w-]+\s+)?([^\s>]+\.[cm]?[jt]sx?)( > .+?)?(?: \[ .* \])?(?: \(\d+(?:\.\d+)? ?m?s\))?\s*$/.exec(line)
    if (m) found.push(`${m[1]}${m[2] ?? ''}`)
  }
  return found
}

/** node:test's spec reporter: the "failing tests:" block names each failed test under its file. */
function nodeSpec(lines) {
  const found = []
  for (let i = 0; i < lines.length; i++) {
    const at = /^\s*test at (.+?):\d+:\d+$/.exec(lines[i])
    const failed = at && /^\s*✖ (.+)$/.exec(lines[i + 1] ?? '')
    if (failed) found.push(`${at[1]}: ${failed[1].replace(DURATION, '')}`)
  }
  return found
}

/**
 * TAP `not ok` lines, leaves only: a suite's own line follows its children at a shallower indent. A failure's
 * `---` detail block is skipped, since it quotes whatever the test printed; a block cut before its `...` ends
 * where the indentation steps back out. A runner's repeat of the failed lines carries quoted detail keys
 * without their block, so a "name" that is such a key is not one.
 */
function tap(lines) {
  const found = []
  let block = null
  let childIndents = []
  for (let i = 0; i < lines.length; i++) {
    if (block !== null) {
      const indent = lines[i].search(/\S/)
      if (lines[i] === `${block}...`) {
        block = null
        continue
      }
      if (indent < 0 || indent >= block.length) continue
      block = null
    }
    const m = /^(\s*)(not ok|ok) \d+ - (.+?)( # (?:SKIP|TODO)\b.*)?$/i.exec(lines[i])
    if (!m || m[3].startsWith('failureType: ')) continue
    block = /^(\s*)---$/.exec(lines[i + 1] ?? '')?.[1] ?? null
    if (block !== null) i++
    const depth = m[1].length
    const hasFailedChild = childIndents.some((d) => d > depth)
    childIndents = childIndents.filter((d) => d <= depth)
    if (m[2] !== 'not ok' || m[4]) continue
    childIndents.push(depth)
    if (!hasFailedChild) found.push(m[3])
  }
  return found
}

const pytest = (lines) => lines.map((l) => /^FAILED (\S+::\S+)/.exec(l)?.[1]).filter(Boolean)

/** Every failing test a job log names, each once. */
export function failingTests(text) {
  const lines = logLines(text)
  const all = [playwright, vitest, nodeSpec, tap, pytest].flatMap((read) => read(lines))
  return [...new Set(all.map(clean).filter(Boolean))].sort()
}

// ---------- what the fix changed ----------

const GENERATED = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|ai-use\.json|poetry\.lock|uv\.lock)$/
const CI_CONFIG = /^\.github\/workflows\//
const DOCS = /\.mdx?$|^docs\//
const RUNNER_CONFIG = /(^|\/)(playwright|vitest|jest)\.[^/]*config[^/]*$/
const TEST_PATH =
  /(^|\/)(test|tests|e2e|__tests__|__snapshots__|fixtures)\/|\.(test|spec)\.[^/]+$|(^|\/)test_[^/]*\.py$|_test\.(py|go|sh)$|(^|\/)test-[^/]*\.sh$|(^|\/)conftest\.py$|\.snap$/

export function pathKind(path) {
  if (GENERATED.test(path)) return 'generated'
  if (CI_CONFIG.test(path)) return 'ci'
  if (TEST_PATH.test(path)) return 'test'
  if (DOCS.test(path)) return 'docs'
  return RUNNER_CONFIG.test(path) ? 'config' : 'product'
}

/**
 * The kind of change between the pull request's own diff at the red head and at the green one.
 * Each diff is `{ mergeBase, files: { path: signature }, truncated }`.
 */
export function fixKind(red, green) {
  if (red.truncated || green.truncated) return { kind: 'unknown', why: 'over 300 changed files' }
  const paths = new Set([...Object.keys(red.files), ...Object.keys(green.files)])
  const changed = [...paths].filter((p) => red.files[p] !== green.files[p])
  if (changed.length === 0) {
    return red.mergeBase === green.mergeBase ? { kind: 'rerun only' } : { kind: 'unknown', why: 'only the base moved' }
  }
  const kinds = new Set(changed.map(pathKind))
  if (kinds.has('product') && kinds.has('test')) return { kind: 'both' }
  if (kinds.has('product')) return { kind: 'product' }
  if (kinds.has('test')) return { kind: 'test' }
  return { kind: 'unknown', why: 'only docs, config or generated files changed' }
}

/** Whether a failing test's file was added by the pull request at the red head and is gone at the green one. */
export function takenOut(test, red, green) {
  const file = /^(\S+?\.\w+)(?=: | › | > |::)/.exec(test)?.[1]
  if (!file) return false
  return (red.added ?? []).some((p) => (p === file || p.endsWith(`/${file}`)) && !(p in green.files))
}

/** A compare answer reduced to what `fixKind` needs: the added and removed lines, so a moved hunk is no change. */
export function reduceCompare(value) {
  const files = {}
  for (const f of value.files ?? []) {
    const lines = f.patch?.split('\n').filter((l) => l.startsWith('+') || l.startsWith('-'))
    const what = lines ? lines.join('\n') : (f.sha ?? '')
    files[f.filename] = createHash('sha1').update(`${f.status === 'removed' ? 'removed' : 'kept'}\n${what}`).digest('hex')
  }
  const added = (value.files ?? []).filter((f) => f.status === 'added').map((f) => f.filename)
  return { mergeBase: value.merge_base_commit?.sha ?? null, files, added, truncated: (value.files?.length ?? 0) >= 300 }
}

// ---------- reading GitHub ----------

export class Stop extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/** A list the report cannot do without: any failure stops the run, so a short list never reads as a quiet week. */
function must(api, path) {
  const result = api(path)
  if (result.value === undefined) throw new Stop(1, `could not read ${path}: ${result.message}`)
  return result.value
}

/** Runs created in [from, to], splitting the window when GitHub's 1,000-result cap would cut it. */
export function listRuns(api, repo, from, to) {
  const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z')
  const path = (page) => `repos/${repo}/actions/runs?event=pull_request&per_page=100&created=${iso(from)}..${iso(to)}&page=${page}`
  const first = must(api, path(1))
  // GitHub may report the cap itself as the count, so the cap is split too.
  if (first.total_count >= 1000) {
    if (to - from <= 60000) throw new Stop(1, `more than 1000 runs in one minute in ${repo}`)
    const mid = from + Math.floor((to - from) / 2)
    return [...listRuns(api, repo, from, mid), ...listRuns(api, repo, mid + 1000, to)]
  }
  const runs = [...first.workflow_runs]
  for (let page = 2; runs.length < first.total_count; page++) {
    const batch = must(api, path(page)).workflow_runs
    if (batch.length === 0) throw new Stop(1, `the run list of ${repo} ended at ${runs.length} of ${first.total_count}`)
    runs.push(...batch)
  }
  return runs
}

function listPulls(api, repo, since) {
  const pulls = []
  for (let page = 1; ; page++) {
    const batch = must(api, `repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=100&page=${page}`)
    pulls.push(...batch)
    if (batch.length < 100 || Date.parse(batch.at(-1).updated_at) < since) return pulls
  }
}

/** The pull request a run belongs to: GitHub leaves `pull_requests` empty once it merges, so the branch decides. */
export function pullOf(run, pulls) {
  const named = run.pull_requests?.[0]?.number
  const at = Date.parse(run.created_at)
  const slack = 600000
  return (
    pulls.find((p) => p.number === named) ??
    pulls.find(
      (p) =>
        p.head.ref === run.head_branch &&
        p.head.repo?.full_name === run.head_repository?.full_name &&
        Date.parse(p.created_at) - slack <= at &&
        (!p.closed_at || at <= Date.parse(p.closed_at) + slack),
    ) ??
    null
  )
}

function cached(cache, key, now, read) {
  const hit = cache[key]
  if (hit) {
    hit.seen = now
    return hit.value
  }
  const { value, keep } = read()
  if (keep) cache[key] = { seen: now, value }
  return value
}

/** One repository's failing tests and counts. `api(path, { raw })` answers `{ value }` or `{ status, message }`. */
export function collectRepo({ api, repo, since, now, cache }) {
  const out = { rows: [], unreadable: 0, unnamed: {}, reviewJobs: 0, cancelledJobs: 0, noPull: 0 }
  const runs = listRuns(api, repo, since, now).filter((r) => r.status === 'completed')
  const suspects = runs.filter((r) => OPENED.includes(r.conclusion) || r.run_attempt > 1)
  if (suspects.length === 0) return out
  const pulls = listPulls(api, repo, since)

  const jobsOf = (run) =>
    cached(cache, `jobs ${repo} ${run.id} ${run.run_attempt}`, now, () => {
      const jobs = []
      for (let page = 1; ; page++) {
        const result = api(`repos/${repo}/actions/runs/${run.id}/jobs?filter=all&per_page=100&page=${page}`)
        if (result.value === undefined) return { value: null, keep: false }
        jobs.push(...result.value.jobs.map((j) => ({ id: j.id, name: j.name, attempt: j.run_attempt, conclusion: j.conclusion })))
        if (jobs.length >= result.value.total_count) return { value: jobs, keep: true }
        if (result.value.jobs.length === 0) return { value: null, keep: false }
      }
    })

  const testsOf = (job) =>
    cached(cache, `log ${repo} ${job.id} ${PARSER}`, now, () => {
      const result = api(`repos/${repo}/actions/jobs/${job.id}/logs`, { raw: true })
      if (result.value !== undefined && result.value !== '') return { value: { tests: failingTests(result.value) }, keep: true }
      // Gone for good is cached; an outage is asked again next run.
      return { value: { unreadable: true }, keep: result.status === 404 || result.status === 410 }
    })

  // (pull request, red head) -> the jobs that failed there.
  const heads = new Map()
  for (const run of suspects) {
    const jobs = jobsOf(run)
    if (jobs === null) {
      out.unreadable++
      continue
    }
    out.cancelledJobs += jobs.filter((j) => j.conclusion === 'cancelled' && !REVIEW_JOB.test(j.name)).length
    const failed = jobs.filter((j) => RED.includes(j.conclusion))
    if (failed.length === 0) continue
    const pull = pullOf(run, pulls)
    if (!pull) {
      out.noPull++
      continue
    }
    for (const job of failed) {
      if (REVIEW_JOB.test(job.name)) {
        out.reviewJobs++
        continue
      }
      const read = testsOf(job)
      if (read.unreadable) out.unreadable++
      else if (read.tests.length === 0) out.unnamed[job.name] = (out.unnamed[job.name] ?? 0) + 1
      else {
        const key = `${pull.number} ${run.head_sha}`
        if (!heads.has(key)) heads.set(key, { pull, sha: run.head_sha, failed: [] })
        heads.get(key).failed.push({ run, job, tests: read.tests })
      }
    }
  }

  /** The first head at or after the failure where the same job of the same workflow passed. */
  const greenFor = (pull, sha, { run, job }, test) => {
    const later = runs
      .filter(
        (r) =>
          r.workflow_id === run.workflow_id &&
          pullOf(r, pulls)?.number === pull.number &&
          Date.parse(r.created_at) >= Date.parse(run.created_at),
      )
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id)
    for (const candidate of later) {
      if (candidate.conclusion === 'skipped') continue
      // Another shard may hold the test now: a head where it still failed is not green for it.
      const still = candidate.head_sha !== sha && heads.get(`${pull.number} ${candidate.head_sha}`)?.failed.some((f) => f.tests.includes(test))
      if (still) continue
      const jobs = jobsOf(candidate)
      if (jobs === null) return 'unread'
      const passed = jobs.some(
        (j) => j.name === job.name && j.conclusion === 'success' && (candidate.id !== run.id || j.attempt > job.attempt),
      )
      if (passed) return candidate
    }
    return null
  }

  const diffOf = (base, sha) =>
    cached(cache, `cmp ${repo} ${base}...${sha} ${COMPARE}`, now, () => {
      const result = api(`repos/${repo}/compare/${base}...${sha}`)
      if (result.value === undefined) return { value: null, keep: result.status === 404 }
      return { value: reduceCompare(result.value), keep: true }
    })

  const classify = ({ pull, sha }, mine, test) => {
    const greens = mine.map((f) => greenFor(pull, sha, f, test))
    if (greens.includes('unread')) return { kind: 'unknown', why: 'a later run could not be read' }
    if (greens.some((g) => g === null)) {
      return { kind: 'unknown', why: pull.state === 'open' ? 'no green head yet' : 'closed with no green head' }
    }
    const green = greens.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0]
    if (green.head_sha === sha) return { kind: 'rerun only' }
    const before = diffOf(pull.base.sha, sha)
    const after = diffOf(pull.base.sha, green.head_sha)
    if (!before || !after) return { kind: 'unknown', why: 'a head could not be compared' }
    if (before.mergeBase === sha || after.mergeBase === green.head_sha) return { kind: 'unknown', why: 'base already holds the head' }
    if (takenOut(test, before, after)) return { kind: 'unknown', why: 'the failing test file was added and taken out' }
    return fixKind(before, after)
  }

  for (const head of heads.values()) {
    for (const test of new Set(head.failed.flatMap((f) => f.tests))) {
      const { kind, why } = classify(head, head.failed.filter((f) => f.tests.includes(test)), test)
      out.rows.push({ repo, pr: head.pull.number, head: head.sha.slice(0, 9), test, kind, ...(why ? { why } : {}) })
    }
  }
  return out
}

// ---------- the report ----------

const tally = (items) => items.reduce((m, k) => m.set(k, (m.get(k) ?? 0) + 1), new Map())
const cell = (text) => String(text).replace(/\|/g, '\\|')

export function summarise(results) {
  const rows = results.flatMap((r) => r.rows)
  const unnamed = {}
  for (const r of results) for (const [name, n] of Object.entries(r.unnamed)) unnamed[name] = (unnamed[name] ?? 0) + n
  const sum = (field) => results.reduce((s, r) => s + r[field], 0)
  const perHead = new Map()
  for (const r of rows) {
    const key = `${r.repo}#${r.pr}@${r.head}`
    perHead.set(key, (perHead.get(key) ?? new Set()).add(r.kind))
  }
  const headKinds = tally([...perHead.values()].map((s) => (s.size === 1 ? [...s][0] : 'mixed')))
  return {
    rows,
    headKinds: Object.fromEntries([...KINDS, 'mixed'].map((k) => [k, headKinds.get(k) ?? 0])),
    kinds: Object.fromEntries(KINDS.map((k) => [k, rows.filter((r) => r.kind === k).length])),
    reasons: Object.fromEntries(tally(rows.filter((r) => r.why).map((r) => r.why))),
    redHeads: perHead.size,
    unreadable: sum('unreadable'),
    unnamed,
    reviewJobs: sum('reviewJobs'),
    cancelledJobs: sum('cancelledJobs'),
    noPull: sum('noPull'),
  }
}

export function renderCounts(s) {
  const unnamed = Object.values(s.unnamed).reduce((a, b) => a + b, 0)
  return [
    `${s.rows.length} failing-test lines on ${s.redHeads} red heads: ${KINDS.map((k) => `${k} ${s.kinds[k]}`).join(', ')}`,
    `by head: ${Object.entries(s.headKinds).map(([k, n]) => `${k} ${n}`).join(', ')}`,
    `not in the lines: ${s.unreadable} unreadable, ${unnamed} failed jobs naming no test, ${s.reviewJobs} reviewer jobs, ${s.cancelledJobs} cancelled jobs, ${s.noPull} red runs with no pull request`,
  ].join('\n')
}

export function renderReport(s, { from, to, repos, calls }) {
  const day = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(new Date(ms))
  const lines = [
    `# Red heads, ${day(from)} to ${day(to)} (ET)`,
    '',
    `${repos} repositories, ${calls} GitHub calls this run.`,
    '',
    renderCounts(s),
    '',
    '## Unknown, by reason',
    ...Object.entries(s.reasons).map(([why, n]) => `- ${why}: ${n}`),
    '',
    '## Failed jobs naming no test',
    ...Object.entries(s.unnamed)
      .sort((a, b) => b[1] - a[1])
      .map(([name, n]) => `- ${name}: ${n}`),
    '',
    '## Lines',
    '',
    '| Repository | PR | Red head | Test | Fix |',
    '|---|---|---|---|---|',
    ...s.rows
      .sort((a, b) => a.repo.localeCompare(b.repo) || a.pr - b.pr || a.head.localeCompare(b.head) || a.test.localeCompare(b.test))
      .map((r) => `| ${r.repo} | ${r.pr} | ${r.head} | ${cell(r.test)} | ${r.kind}${r.why ? ` (${r.why})` : ''} |`),
  ]
  return `${lines.join('\n')}\n`
}

// ---------- main ----------

/** `gh api`, counting every call and stopping before the shared quota runs low. */
export function ghApi(run = (args) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 })) {
  let calls = 0
  const api = (path, { raw = false } = {}) => {
    // `rate_limit` costs nothing against the quota it reports.
    if (calls % 100 === 0) {
      const left = JSON.parse(run(['api', 'rate_limit'])).resources.core.remaining
      if (left < QUOTA_FLOOR) throw new Stop(4, `${left} GitHub calls left, under the floor of ${QUOTA_FLOOR}`)
    }
    calls++
    try {
      // A log is colour codes, which gh 2.103 refuses to print without this.
      const text = run(['api', ...(raw ? ['--allow-escape-sequences'] : []), path])
      return { value: raw ? text : JSON.parse(text) }
    } catch (cause) {
      const text = String(cause.stderr || cause.message).trim()
      if (/rate limit/i.test(text)) throw new Stop(4, text.split('\n')[0])
      const code = text.match(/\bHTTP (\d{3})\b/)
      return { status: code ? Number(code[1]) : null, message: text.split('\n')[0] }
    }
  }
  api.calls = () => calls
  return api
}

function write(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(`${path}.tmp`, text)
  renameSync(`${path}.tmp`, path)
}

export function fleetRepos(registry) {
  return [...new Set([...registry.projects.map((p) => p.slug), ...EXTRA_REPOS])]
}

export function main(argv, { api = ghApi(), now = Date.now(), log = console.log, error = console.error } = {}) {
  const o = { days: 14, out: join(homedir(), '.desk/red-heads'), cache: join(homedir(), '.desk/red-heads-cache.json'), repos: [] }
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]]
    if (value === undefined || !['--days', '--out', '--cache', '--repo'].includes(flag)) {
      error(`red-heads: bad argument ${flag}`)
      return 2
    }
    if (flag === '--repo') o.repos.push(value)
    else o[flag.slice(2)] = flag === '--days' ? Number(value) : value
  }
  if (!(o.days > 0)) {
    error('red-heads: --days must be a positive number')
    return 2
  }
  const root = dirname(dirname(fileURLToPath(import.meta.url)))
  const repos = o.repos.length ? o.repos : fleetRepos(JSON.parse(readFileSync(join(root, 'fleet.json'), 'utf8')))
  let cache = {}
  if (existsSync(o.cache)) {
    try {
      cache = JSON.parse(readFileSync(o.cache, 'utf8'))
    } catch {
      error(`red-heads: ${o.cache} is not JSON; reading everything again`)
    }
  }
  const from = now - o.days * DAY
  const save = () => {
    // Nothing older than the window can be asked for again; a week's margin covers a skipped run.
    for (const [key, entry] of Object.entries(cache)) if (entry.seen < from - 7 * DAY) delete cache[key]
    write(o.cache, JSON.stringify(cache))
  }
  // A run that is killed keeps all but its last few reads.
  let asked = 0
  const read = (path, opts) => {
    if (++asked % 50 === 0) save()
    return api(path, opts)
  }
  const results = []
  try {
    for (const repo of repos) {
      results.push(collectRepo({ api: read, repo, since: from, now, cache }))
      save()
    }
  } catch (cause) {
    save()
    if (!(cause instanceof Stop)) throw cause
    error(`red-heads: no report: ${cause.message}`)
    return cause.code
  }
  const summary = summarise(results)
  const report = join(o.out, 'report.md')
  const calls = api.calls?.() ?? 0
  write(report, renderReport(summary, { from, to: now, repos: repos.length, calls }))
  write(join(o.out, 'report.json'), `${JSON.stringify({ from: new Date(from).toISOString(), to: new Date(now).toISOString(), calls, ...summary }, null, 1)}\n`)
  log(renderCounts(summary))
  log(`${calls} GitHub calls; report: ${report}`)
  return 0
}

if (isMain(import.meta.url)) process.exit(main(process.argv.slice(2)))
