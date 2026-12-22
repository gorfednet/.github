#!/usr/bin/env node
/**
 * What a repository's tests did over the last month, from the records
 * `record-test-results` uploaded: failures per test, passes on a retry, the
 * slowest 20 and the tests that never failed. It reads its own repository only.
 *
 * Usage:
 *   node .../report-test-history.mjs --artifact-prefix <p> --workflow <file>
 *                                    [--days 30] [--main main] [--repo owner/name]
 *
 * Writes markdown to stdout and, in Actions, to the step summary. Needs GH_TOKEN
 * or GITHUB_TOKEN with `actions: read`. Exits 0 whatever it finds, and 2 when it
 * could read nothing or any page or artifact failed: a partial read must never
 * look like a quiet month. An argument it does not know exits 1. It has no
 * threshold: there is no baseline yet.
 *
 * The rate limit belongs to every workflow in the repository, so it stops short
 * of the last 100 requests and waits for the reset: give the job 150 minutes.
 * The one record it passes over is an unreadable or oversized one from a pull request, which
 * anyone who can open one could otherwise use to stop every report for a month.
 * It counts those and says so.
 */
import { appendFileSync } from 'node:fs'
import { inflateRawSync } from 'node:zlib'
import { rejectUnknownArgument } from '../lib/cliArgs.mjs'
import { resolveRepoSlug } from '../lib/githubSlug.mjs'

const TOOL = 'report-test-history'
const DAY = 24 * 60 * 60 * 1000
// GitHub rejects a step summary over 1 MiB, so the never-failed lists are cut to fit.
const SUMMARY_LIMIT = 1_000_000
// A record of 100,000 tests is about 16 MB.
const RECORD_LIMIT = 64 * 1024 * 1024
const LONGEST_WAIT = 65 * 60 * 1000
// Requests left for the repository's other workflows.
const RESERVE = 100
// Past the reset, for a runner clock that runs fast.
const CLOCK_MARGIN = 30_000

function usage(message) {
  console.error(`✗ ${TOOL}: ${message}`)
  process.exit(2)
}

function parseArgs(argv) {
  const args = { 'artifact-prefix': '', workflow: '', days: '30', main: 'main', repo: undefined }
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]]
    const key = flag.slice(2)
    if (!flag.startsWith('--') || !Object.hasOwn(args, key)) rejectUnknownArgument(TOOL, flag)
    if (value === undefined || value.startsWith('--')) usage(`${flag} needs a value`)
    args[key] = value
  }
  if (!args['artifact-prefix'] || !args.workflow) usage('--artifact-prefix and --workflow are required')
  args.days = Number(args.days)
  if (!Number.isInteger(args.days) || args.days < 1) usage('--days must be a whole number, at least 1')
  return args
}

/** The files in a zip, by its central directory. The kit takes no dependency, and a runner may have no `unzip`. */
export function unzip(buffer) {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (end < 0) throw new Error('not a zip file')
  const count = buffer.readUInt16LE(end + 10)
  let at = buffer.readUInt32LE(end + 16)
  if (count === 0xffff || at === 0xffffffff) throw new Error('a zip64 archive, which this kit does not read')
  const files = []
  for (let n = 0; n < count; n += 1) {
    if (buffer.readUInt32LE(at) !== 0x02014b50) throw new Error('a broken zip directory')
    const method = buffer.readUInt16LE(at + 10)
    const size = buffer.readUInt32LE(at + 20)
    const nameLength = buffer.readUInt16LE(at + 28)
    const local = buffer.readUInt32LE(at + 42)
    const name = buffer.toString('utf8', at + 46, at + 46 + nameLength)
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28)
    const data = buffer.subarray(start, start + size)
    if (data.length !== size || (method !== 0 && method !== 8)) throw new Error(`cannot read ${name} from the zip`)
    if (!name.endsWith('/')) files.push({ name, data: method === 8 ? inflateRawSync(data, { maxOutputLength: RECORD_LIMIT }) : data })
    at += 46 + nameLength + buffer.readUInt16LE(at + 30) + buffer.readUInt16LE(at + 32)
  }
  return files
}

function client(slug, token, base) {
  let resume = 0
  /** Holds the next request until the limit resets. */
  function holdUntilReset(response) {
    const at = Number(response.headers.get('x-ratelimit-reset')) * 1000 + CLOCK_MARGIN
    if (!(at > CLOCK_MARGIN) || at - Date.now() > LONGEST_WAIT) return false
    resume = at
    return true
  }

  async function get(path, retrying = false) {
    if (resume) {
      const wait = Math.max(resume - Date.now(), 0)
      console.error(`${TOOL}: near the rate limit, waiting ${Math.ceil(wait / 1000)} s`)
      await new Promise((resolve) => setTimeout(resolve, wait))
      resume = 0
    }
    const response = await fetch(`${base}/repos/${slug}${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
      signal: AbortSignal.timeout(60_000),
    }).catch((cause) => {
      throw new Error(`GET ${path} failed: ${cause.cause?.message ?? cause.message}`)
    })
    const remaining = response.headers.get('x-ratelimit-remaining')
    if (response.ok) {
      if (remaining !== null && Number(remaining) < RESERVE) holdUntilReset(response)
      return response
    }
    // A repository token has 1,000 requests an hour, and others spend it too.
    const spent = [403, 429].includes(response.status) && remaining === '0'
    if (spent && !retrying && holdUntilReset(response)) return get(path, true)
    throw new Error(`GET ${path} answered ${response.status}${spent ? ' (the rate limit is spent)' : ''}`)
  }

  /** Every page of a list. Fewer items than the first page promised is a failed read. */
  async function all(path, key) {
    const items = new Map()
    let promised
    for (let page = 1; ; page += 1) {
      const body = await (await get(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`)).json()
      if (!Array.isArray(body[key]) || !Number.isInteger(body.total_count)) throw new Error(`GET ${path} page ${page} is not a list of ${key}`)
      promised ??= body.total_count
      for (const item of body[key]) items.set(item.id, item)
      if (body[key].length < 100) break
    }
    if (items.size < promised) throw new Error(`GET ${path} gave ${items.size} of ${promised} ${key}`)
    return [...items.values()]
  }

  return { get, all }
}

function parseRecord(data, name) {
  const record = JSON.parse(data.toString('utf8'))
  const sound =
    record?.v === 1 &&
    Number.isInteger(record.attempt) &&
    typeof record.label === 'string' &&
    Array.isArray(record.tests) &&
    record.tests.every((test) => typeof test?.id === 'string' && ['passed', 'failed', 'skipped'].includes(test.status))
  if (!sound) throw new Error(`${name} is not a test record`)
  return record
}

/**
 * The runs of the window and the records each uploaded.
 *
 * Runs are asked for a day at a time: GitHub returns at most 1,000 results for a
 * filtered run list, and says nothing about the rest.
 */
async function collect({ get, all }, args, now) {
  const since = now - args.days * DAY
  const runs = new Map()
  let running = 0
  for (let day = Math.floor(since / DAY) * DAY; day <= now; day += DAY) {
    const date = new Date(day).toISOString().slice(0, 10)
    const found = await all(`/actions/workflows/${encodeURIComponent(args.workflow)}/runs?created=${date}..${date}`, 'workflow_runs')
    for (const run of found) {
      if (Date.parse(run.created_at) < since) continue
      if (run.status !== 'completed') running += 1
      else runs.set(run.id, run)
    }
  }

  const artifacts = (await all('/actions/artifacts', 'artifacts')).filter(
    (artifact) => artifact.name.startsWith(args['artifact-prefix']) && runs.has(artifact.workflow_run?.id),
  )
  const records = []
  const withArtifact = new Set()
  let expired = 0
  let unreadable = 0
  for (const artifact of artifacts) {
    if (artifact.expired) {
      expired += 1
      continue
    }
    const fromPullRequest = bucketOf(runs.get(artifact.workflow_run.id), args.main) === 'pull requests'
    // Asked before downloading: a huge artifact would end the job, not just this record.
    const oversized = artifact.size_in_bytes > RECORD_LIMIT
    if (oversized && !fromPullRequest) throw new Error(`artifact ${artifact.name} is too large to be a record`)
    const zip = oversized ? null : Buffer.from(await (await get(`/actions/artifacts/${artifact.id}/zip`)).arrayBuffer())
    let read
    try {
      if (!zip) throw new Error('too large to be a record')
      const files = unzip(zip).filter((file) => file.name.endsWith('.json'))
      if (files.length === 0) throw new Error(`artifact ${artifact.name} holds no record`)
      read = files.map((file) => parseRecord(file.data, `${artifact.name}/${file.name}`))
    } catch (error) {
      if (!fromPullRequest) throw error
      console.error(`${TOOL}: passed over ${artifact.name}: ${error.message}`)
      unreadable += 1
      continue
    }
    records.push(...read.map((record) => ({ ...record, runId: artifact.workflow_run.id })))
    withArtifact.add(artifact.workflow_run.id)
  }
  return { runs, running, records, withArtifact, expired, unreadable }
}

function bucketOf(run, main) {
  if (run.event?.startsWith('pull_request')) return 'pull requests'
  return run.head_branch === main ? 'main' : 'other'
}

/**
 * One observation per test, job and run. The attempts of a rerun run are one
 * observation: it ends as the latest one that executed it did (an attempt that
 * skipped it says nothing), and a pass after a failure is a pass on a retry.
 */
export function observations(records) {
  const byKey = new Map()
  for (const record of records) {
    for (const test of record.tests) {
      if (test.status === 'skipped') continue
      const key = JSON.stringify([record.runId, record.label, test.id])
      if (!byKey.has(key)) byKey.set(key, { runId: record.runId, id: test.id, attempts: new Map() })
      const attempts = byKey.get(key).attempts
      const seen = attempts.get(record.attempt)
      // The same id twice in one job (two reports, or a repeated title): the worse one stands.
      attempts.set(record.attempt, {
        failed: test.status === 'failed' || Boolean(seen?.failed),
        retried: Boolean(test.retried) || Boolean(seen?.retried),
        ms: Math.max(test.ms ?? -1, seen?.ms ?? -1),
      })
    }
  }
  return [...byKey.values()].map(({ runId, id, attempts }) => {
    const ordered = [...attempts].sort(([a], [b]) => a - b).map(([, value]) => value)
    const last = ordered.at(-1)
    const retried = !last.failed && ordered.some((value) => value.failed || value.retried)
    return { runId, id, failed: last.failed, retried, ms: last.ms < 0 ? null : last.ms }
  })
}

export function perTest(seen) {
  const tests = new Map()
  for (const { runId, id, failed, retried, ms } of seen) {
    if (!tests.has(id)) tests.set(id, { id, runs: new Set(), failed: new Set(), retried: new Set(), ms: [] })
    const test = tests.get(id)
    test.runs.add(runId)
    if (failed) test.failed.add(runId)
    if (retried) test.retried.add(runId)
    if (ms !== null) test.ms.push(ms)
  }
  return [...tests.values()]
}

/** Nearest rank, so the figure is always one that was measured. */
export const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.ceil((p / 100) * values.length) - 1]

const cell = (text) => String(text).replace(/\s+/g, ' ').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/[\\|]/g, '\\$&').replace(/\]\(/g, ']\\(')

const table = (head, rows) => [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((row) => `| ${row.map(cell).join(' | ')} |`), '']

function countTable(tests, field, heading) {
  const rows = tests
    .filter((test) => test[field].size > 0)
    .sort((a, b) => b[field].size - a[field].size || a.id.localeCompare(b.id))
    .map((test) => [test.id, test[field].size, test.runs.size])
  return [`### ${heading}`, '', ...(rows.length ? table(['Test', 'Runs', 'Of'], rows) : ['None.', ''])]
}

function slowestTable(tests, by) {
  const rows = tests
    .filter((test) => test.ms.length > 0)
    .map((test) => ({ id: test.id, median: percentile(test.ms, 50), p90: percentile(test.ms, 90), n: test.ms.length }))
    .sort((a, b) => b[by] - a[by] || a.id.localeCompare(b.id))
    .slice(0, 20)
    .map((test) => [test.id, test.median, test.p90, test.n])
  return [`### Slowest 20 by ${by}`, '', ...table(['Test', 'Median ms', 'p90 ms', 'Timings'], rows)]
}

export function render({ runs, running, records, withArtifact, expired, unreadable }, args, slug, limit = Infinity) {
  const lines = [
    `# Test history, last ${args.days} days`,
    '',
    `${slug}, workflow \`${args.workflow}\`: ${runs.size} completed run(s), ${withArtifact.size} with an artifact, ${runs.size - withArtifact.size} without one.` +
      ` ${records.length} record(s) read.` +
      (running ? ` ${running} run(s) still going were left out.` : '') +
      (expired ? ` ${expired} artifact(s) had expired.` : '') +
      (unreadable ? ` ${unreadable} unreadable pull request artifact(s) were passed over.` : ''),
    '',
  ]
  const never = []
  for (const bucket of ['main', 'pull requests', 'other']) {
    const ofBucket = records.filter((record) => bucketOf(runs.get(record.runId), args.main) === bucket)
    if (bucket === 'other' && ![...runs.values()].some((run) => bucketOf(run, args.main) === bucket)) continue
    const tests = perTest(observations(ofBucket))
    const ids = [...runs.values()].filter((run) => bucketOf(run, args.main) === bucket).map((run) => run.id)
    const had = ids.filter((id) => withArtifact.has(id)).length
    lines.push(`## ${bucket === 'main' ? args.main : bucket}`, '', `${ids.length} completed run(s), ${had} with an artifact, ${ids.length - had} without one.`, '')
    if (tests.length === 0) {
      lines.push('No test was recorded as executed.', '')
      continue
    }
    lines.push(
      `${tests.length} test(s) in ${new Set(ofBucket.map((record) => record.runId)).size} run(s).`,
      '',
      ...countTable(tests, 'failed', 'Failures per test'),
      ...countTable(tests, 'retried', 'Passed on a retry'),
      ...slowestTable(tests, 'median'),
      ...slowestTable(tests, 'p90'),
    )
    const clean = tests
      .filter((test) => test.failed.size === 0 && test.retried.size === 0)
      .sort((a, b) => b.runs.size - a.runs.size || a.id.localeCompare(b.id))
    lines.push(`### Never failed (${clean.length})`, '', ...table(['Test', 'Runs'], []))
    // Rows go in after every other section is sized, so only these are ever cut.
    never.push({ at: lines.length - 1, rows: clean.map((test) => `| ${cell(test.id)} | ${test.runs.size} |`) })
  }

  let room = limit - Buffer.byteLength(lines.join('\n')) - 500
  const out = [...lines]
  for (let i = never.length - 1; i >= 0; i -= 1) {
    const { at, rows } = never[i]
    const share = room / (i + 1)
    let used = 0
    let kept = 0
    while (kept < rows.length && used + Buffer.byteLength(rows[kept]) + 1 <= share) used += Buffer.byteLength(rows[kept++]) + 1
    room -= used
    const cut = rows.length - kept
    out.splice(at, 0, ...rows.slice(0, kept), ...(cut ? ['', `${cut} more not shown here; the job log has them all.`] : []))
  }
  return `${out.join('\n')}\n`
}

function summary(text) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const { slug, source } = resolveRepoSlug({ flag: args.repo })
  console.error(`${TOOL}: ${slug} (from ${source})`)
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN
  if (!token) usage('GH_TOKEN or GITHUB_TOKEN is required')

  const collected = await collect(client(slug, token, process.env.GITHUB_API_URL || 'https://api.github.com'), args, Date.now())
  if (collected.records.length === 0) {
    throw new Error(
      `nothing to read: ${collected.runs.size} completed run(s) of ${args.workflow} in ${args.days} days, ` +
        `none with a readable artifact named ${args['artifact-prefix']}*`,
    )
  }
  process.stdout.write(render(collected, args, slug))
  summary(render(collected, args, slug, SUMMARY_LIMIT))
}

main().catch((error) => {
  console.error(`✗ ${TOOL}: ${error.message}`)
  summary(`# Test history: not reported\n\nThe read failed, so no figure is shown: ${cell(error.message)}\n`)
  process.exitCode = 2
})
