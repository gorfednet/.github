/**
 * record-test-results and report-test-history, on invented reports. The report
 * reads a local stand-in for GitHub's API, so pages, downloads and a failing
 * page are the real code path.
 */
import { strict as assert } from 'node:assert'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, describe, it } from 'node:test'
import { deflateRawSync } from 'node:zlib'

const bin = (name) => fileURLToPath(new URL(`../bin/${name}`, import.meta.url))
const workspaces = []

after(() => {
  for (const dir of workspaces) rmSync(dir, { recursive: true, force: true })
})

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'kit-history-'))
  workspaces.push(dir)
  return dir
}

const ROOT = '/work/repo'
const attempt = (status, duration) => ({ status, duration })
const pwCase = (projectName, status, results) => ({ projectName, status, results })

/** One spec file: a retry pass and a skip in one browser, one title in two browsers, a test.fail(). */
const playwright = {
  config: { rootDir: `${ROOT}/e2e` },
  suites: [
    {
      title: 'cart.spec.ts',
      file: 'cart.spec.ts',
      suites: [
        {
          title: 'cart',
          specs: [
            {
              title: 'adds an item',
              file: 'cart.spec.ts',
              tests: [
                pwCase('chromium', 'flaky', [attempt('failed', 900), attempt('passed', 120.4)]),
                pwCase('webkit', 'expected', [attempt('passed', 300)]),
              ],
            },
            { title: 'waits for a coupon', file: 'cart.spec.ts', tests: [pwCase('chromium', 'skipped', [])] },
            { title: 'documents a bug', file: 'cart.spec.ts', tests: [pwCase('chromium', 'expected', [attempt('failed', 5)])] },
          ],
        },
      ],
    },
  ],
}

const assertion = (title, status, failureMessages = [], duration = 2.4) => ({ ancestorTitles: ['sum'], title, status, failureMessages, duration })
const vitest = {
  numTotalTests: 4,
  testResults: [
    {
      name: `${ROOT}/src/sum.test.ts`,
      status: 'failed',
      assertionResults: [assertion('adds', 'passed'), assertion('rounds', 'passed', ['boom']), assertion('later', 'skipped'), assertion('divides', 'failed', ['boom'])],
    },
    { name: `${ROOT}/src/broken.test.ts`, status: 'failed', assertionResults: [] },
  ],
}

const ENV = { GITHUB_RUN_ID: '7', GITHUB_RUN_ATTEMPT: '1', GITHUB_JOB: 'e2e', GITHUB_WORKSPACE: ROOT, GITHUB_SHA: 'abc', GITHUB_REF_NAME: 'main', GITHUB_EVENT_NAME: 'push' }

function record(reports, env = ENV) {
  const dir = tempDir()
  const out = join(dir, 'out', 'record.json')
  const args = reports.flatMap((report, i) => {
    const path = join(dir, `report-${i}.json`)
    writeFileSync(path, typeof report === 'string' ? report : JSON.stringify(report))
    return ['--report', path]
  })
  const result = spawnSync('node', [bin('record-test-results.mjs'), ...args, '--out', out], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } })
  return { result, out, json: existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : null }
}

const byId = (json) => Object.fromEntries(json.tests.map(({ id, ...rest }) => [id, rest]))

describe('record-test-results', () => {
  it('keeps each Playwright test with its browser, outcome, attempts and duration', () => {
    const { result, json } = record([playwright])
    assert.equal(result.status, 0, result.stderr)
    const tests = byId(json)
    assert.deepEqual(tests['e2e/cart.spec.ts [chromium] › cart › adds an item'], { status: 'passed', attempts: 2, retried: true, ms: 120 })
    assert.deepEqual(tests['e2e/cart.spec.ts [webkit] › cart › adds an item'], { status: 'passed', attempts: 1, retried: false, ms: 300 })
    assert.equal(tests['e2e/cart.spec.ts [chromium] › cart › waits for a coupon'].status, 'skipped')
    assert.deepEqual(tests['e2e/cart.spec.ts [chromium] › cart › documents a bug'], { status: 'passed', attempts: 1, retried: false, ms: 5 })
    assert.equal(json.tests.length, 4)
    const { tests: _, time, ...header } = json
    assert.deepEqual(header, { v: 1, commit: 'abc', runId: 7, attempt: 1, label: 'e2e', branch: 'main', event: 'push' })
    assert.ok(Date.parse(time))
  })

  it('reads Vitest, where a pass that kept an error passed on a retry', () => {
    const { result, json } = record([vitest])
    assert.equal(result.status, 0, result.stderr)
    const tests = byId(json)
    assert.deepEqual(tests['src/sum.test.ts › sum › adds'], { status: 'passed', attempts: 1, retried: false, ms: 2 })
    assert.deepEqual(tests['src/sum.test.ts › sum › rounds'], { status: 'passed', attempts: 2, retried: true, ms: 2 })
    assert.equal(tests['src/sum.test.ts › sum › later'].status, 'skipped')
    assert.equal(tests['src/sum.test.ts › sum › divides'].status, 'failed')
    assert.equal(tests['src/broken.test.ts › (the file failed outside its tests)'].status, 'failed')
  })

  it('records a run that failed outside any test as a failure', () => {
    const hook = { numTotalTests: 1, testResults: [{ name: `${ROOT}/a.test.ts`, status: 'failed', assertionResults: [assertion('x', 'skipped')] }] }
    const load = { suites: [], errors: [{ message: 'SyntaxError' }] }
    const tests = byId(record([hook, load]).json)
    assert.equal(tests['a.test.ts › (the file failed outside its tests)'].status, 'failed')
    assert.equal(tests['(run) › (an error outside any test)'].status, 'failed')
  })

  it('leaves no earlier record behind when it fails', () => {
    const { out } = record([playwright])
    const result = spawnSync('node', [bin('record-test-results.mjs'), '--report', '/nope.json', '--out', out], { env: { PATH: process.env.PATH, ...ENV } })
    assert.equal(result.status, 1)
    assert.equal(existsSync(out), false)
  })

  it('puts several reports of one job in one record', () => {
    assert.equal(record([playwright, vitest]).json.tests.length, 9)
  })

  it('writes nothing when any report cannot be read', () => {
    const unknown = { suites: [{ specs: [{ title: 't', file: 'a.ts', tests: [{ status: 'odd' }] }] }] }
    const outside = { numTotalTests: 0, testResults: [{ name: '/elsewhere/a.test.ts', assertionResults: [] }] }
    for (const bad of ['not json', '{}', 'null', unknown, outside]) {
      const { result, out } = record([playwright, bad])
      assert.equal(result.status, 1, `expected failure for ${JSON.stringify(bad)}`)
      assert.match(result.stderr, /cannot read the report/)
      assert.equal(existsSync(out), false)
    }
  })

  it('refuses to record without the run and attempt that stop a rerun counting twice', () => {
    const { GITHUB_RUN_ID, ...env } = ENV
    const { result, out } = record([playwright], env)
    assert.equal(result.status, 1)
    assert.equal(existsSync(out), false)
  })
})

/** A zip as upload-artifact makes one: deflated entries and a central directory. */
function zip(files) {
  const locals = []
  const central = []
  let offset = 0
  for (const [name, text] of Object.entries(files)) {
    const data = deflateRawSync(Buffer.from(text))
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(8, 8)
    local.writeUInt16LE(name.length, 26)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE(8, 10)
    entry.writeUInt32LE(data.length, 20)
    entry.writeUInt16LE(name.length, 28)
    entry.writeUInt32LE(offset, 42)
    locals.push(local, Buffer.from(name), data)
    central.push(entry, Buffer.from(name))
    offset += 30 + name.length + data.length
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(Object.keys(files).length, 10)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, ...central, end])
}

const hoursAgo = (n) => new Date(Date.now() - n * 60 * 60 * 1000).toISOString()
const run = (id, event = 'push', branch = 'main') => ({ id, event, head_branch: branch, status: 'completed', created_at: hoursAgo(id) })

const test = (id, status, extra = {}) => ({ id, status, retried: false, ms: 10, ...extra })
const artifact = (id, runId, tests, attemptNumber = 1) => ({
  id,
  name: `results-e2e-${runId}-${attemptNumber}`,
  expired: false,
  workflow_run: { id: runId },
  record: { v: 1, attempt: attemptNumber, label: 'e2e', tests },
})

/** `fail` is a predicate over the request URL; `limited` spends the rate limit once, `low` nearly. */
async function report({ runs, artifacts, fail = () => false, short = false, limited = false, low = false }) {
  const requests = []
  let spent = limited
  let nearly = low
  // Past the clock margin, so no test sleeps.
  const reset = String(Math.floor(Date.now() / 1000) - 60)
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost')
    requests.push(url.pathname + url.search)
    // A body that parses as an empty list: only the status says the request failed.
    if (fail(url)) return response.writeHead(502).end(JSON.stringify({ total_count: 0, workflow_runs: [], artifacts: [] }))
    if (spent) {
      spent = false
      return response.writeHead(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset }).end('{}')
    }
    if (nearly) {
      nearly = false
      response.setHeader('x-ratelimit-remaining', '99')
      response.setHeader('x-ratelimit-reset', reset)
    }
    const download = /artifacts\/(\d+)\/zip$/.exec(url.pathname)
    if (download) return response.end(zip({ 'record.json': JSON.stringify(artifacts.find((a) => a.id === Number(download[1])).record) }))
    const isRuns = url.pathname.endsWith('/runs')
    const day = url.searchParams.get('created')?.slice(0, 10)
    const list = isRuns ? runs.filter((r) => r.created_at.startsWith(day)) : artifacts.map(({ record: _, ...rest }) => rest)
    const page = Number(url.searchParams.get('page'))
    const body = list.slice((page - 1) * 100, page * 100)
    response.end(JSON.stringify({ total_count: list.length + (short ? 1 : 0), [isRuns ? 'workflow_runs' : 'artifacts']: body }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const summaryFile = join(tempDir(), 'summary.md')
  const env = { PATH: process.env.PATH, GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`, GH_TOKEN: 'x', GITHUB_STEP_SUMMARY: summaryFile }
  const child = spawn('node', [bin('report-test-history.mjs'), '--repo', 'example/site', '--artifact-prefix', 'results-', '--workflow', 'ci.yml'], { env })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => (stdout += chunk))
  child.stderr.on('data', (chunk) => (stderr += chunk))
  const status = await new Promise((resolve) => child.on('close', resolve))
  server.close()
  return { status, stdout, stderr, requests, summary: existsSync(summaryFile) ? readFileSync(summaryFile, 'utf8') : '' }
}

/** Filler artifacts of another workflow, so the ones under test land on page two. */
const filler = Array.from({ length: 100 }, (_, i) => ({ id: 1000 + i, name: 'build-output', expired: false, workflow_run: { id: 999 } }))

const month = () => ({
  runs: [run(1), run(2), run(3, 'pull_request', 'feature'), run(4)],
  artifacts: [
    // One record on the first page: a read that stopped there would look like a month.
    artifact(11, 1, [test('a', 'passed', { ms: 10 }), test('b', 'passed', { ms: 500 }), test('c', 'skipped')]),
    ...filler,
    // Run 2 was rerun: `a` failed and then passed, `b` passed both times.
    artifact(12, 2, [test('a', 'failed'), test('b', 'passed', { ms: 700 })], 1),
    artifact(13, 2, [test('a', 'passed', { ms: 30 }), test('b', 'passed', { ms: 900 })], 2),
    artifact(14, 3, [test('b', 'failed')]),
  ],
})

/** The part of the report under one `## ` heading. */
const section = (text, name) => text.split('\n## ').find((part) => part.startsWith(`${name}\n`)) ?? ''
const under = (part, heading) => part.split('\n### ').find((block) => block.startsWith(heading)) ?? ''

describe('report-test-history', () => {
  it('follows every page, counts a rerun once and splits main from pull requests', async () => {
    const { status, stdout, stderr, requests, summary } = await report(month())
    assert.equal(status, 0, stderr)
    assert.ok(requests.some((url) => url.includes('/actions/artifacts?per_page=100&page=2')))
    assert.match(stdout, /4 completed run\(s\), 3 with an artifact, 1 without one\. 4 record\(s\) read\./)
    assert.equal(summary, stdout)

    const main = section(stdout, 'main')
    assert.match(main, /3 completed run\(s\), 2 with an artifact, 1 without one\./)
    assert.match(main, /2 test\(s\) in 2 run\(s\)/)
    assert.match(under(main, 'Failures per test'), /None\./)
    assert.match(under(main, 'Passed on a retry'), /\| a \| 1 \| 2 \|/)
    assert.match(under(main, 'Never failed'), /^Never failed \(1\)[\s\S]*\| b \| 2 \|/)
    assert.doesNotMatch(under(main, 'Never failed'), /\| a \|/)
    assert.match(under(main, 'Slowest 20 by median'), /\| b \| 500 \| 900 \| 2 \|\n\| a \| 10 \| 30 \| 2 \|/)

    const pulls = section(stdout, 'pull requests')
    assert.match(under(pulls, 'Failures per test'), /\| b \| 1 \| 1 \|/)
    assert.doesNotMatch(main, /\| b \| 1 \| /)
  })

  for (const [name, options] of [
    ['a second page of artifacts', { fail: (url) => url.pathname.endsWith('/artifacts') && url.searchParams.get('page') === '2' }],
    // One day of the window, so every other day still answers.
    ['one page of runs', { fail: (url) => url.searchParams.get('created')?.startsWith(hoursAgo(240).slice(0, 10)) }],
    ['a download', { fail: (url) => url.pathname.endsWith('/13/zip') }],
    ['a list shorter than it promised', { short: true }],
  ]) {
    it(`exits 2 and shows no figure when ${name} fails`, async () => {
      const { status, stdout, summary } = await report({ ...month(), ...options })
      assert.equal(status, 2)
      assert.equal(stdout, '')
      assert.match(summary, /not reported/)
    })
  }

  it('waits out a spent rate limit and reads everything', async () => {
    const { status, stdout, stderr } = await report({ ...month(), limited: true })
    assert.equal(status, 0, stderr)
    assert.match(stderr, /near the rate limit, waiting/)
    assert.match(stdout, /4 record\(s\) read/)
  })

  it('stops short of the last requests other workflows need', async () => {
    const { status, stderr } = await report({ ...month(), low: true })
    assert.equal(status, 0, stderr)
    assert.match(stderr, /near the rate limit, waiting/)
  })

  it('never downloads an oversized artifact', async () => {
    const huge = (id, runId) => ({ ...artifact(id, runId, []), size_in_bytes: 2e9 })
    const good = artifact(11, 1, [test('a', 'passed')])
    const pull = await report({ runs: [run(1), run(3, 'pull_request', 'feature')], artifacts: [good, huge(14, 3)] })
    assert.equal(pull.status, 0, pull.stderr)
    assert.ok(!pull.requests.some((url) => url.includes('/14/zip')))
    assert.match(pull.stdout, /1 unreadable pull request artifact/)
    const main = await report({ runs: [run(1), run(2)], artifacts: [good, huge(12, 2)] })
    assert.equal(main.status, 2)
  })

  it('places a run of another branch even with no record', async () => {
    const { stdout } = await report({ runs: [run(1), run(5, 'push', 'feature')], artifacts: [artifact(11, 1, [test('e2e/a.spec.ts [chromium] › a', 'passed')])] })
    assert.match(section(stdout, 'other'), /1 completed run\(s\), 0 with an artifact/)
    assert.ok(stdout.includes('| e2e/a.spec.ts [chromium] › a |'))
  })

  it('passes over an unreadable pull request record, says so, and fails on one from main', async () => {
    const bad = (id, runId) => ({ ...artifact(id, runId, []), record: { v: 2 } })
    const good = artifact(11, 1, [test('a', 'passed')])
    const pull = await report({ runs: [run(1), run(3, 'pull_request', 'feature')], artifacts: [good, bad(14, 3)] })
    assert.equal(pull.status, 0, pull.stderr)
    assert.match(pull.stdout, /1 unreadable pull request artifact\(s\) were passed over/)
    const main = await report({ runs: [run(1), run(2)], artifacts: [good, bad(12, 2)] })
    assert.equal(main.status, 2)
    assert.equal(main.stdout, '')
  })

  it('exits 2 when there is nothing to read, rather than showing a quiet month', async () => {
    const { status, stderr } = await report({ runs: [run(1)], artifacts: filler })
    assert.equal(status, 2)
    assert.match(stderr, /nothing to read: 1 completed run/)
  })

  it('exits 0 on a month with failures: it has no threshold', async () => {
    const { status, stdout } = await report({ runs: [run(1)], artifacts: [artifact(11, 1, [test('a|<b>', 'failed')])] })
    assert.equal(status, 0)
    assert.match(stdout, /\| a\\\|&lt;b> \| 1 \| 1 \|/)
    const link = await report({ runs: [run(1)], artifacts: [artifact(11, 1, [test('[x](https://example.invalid)', 'failed')])] })
    assert.ok(link.stdout.includes('[x]\\(https://example.invalid)'))
  })

  it('cuts only the never-failed list to fit the step summary, and says how much', async () => {
    const many = Array.from({ length: 30000 }, (_, i) => test(`suite › a test with a fairly long name, number ${i}`, 'passed'))
    const { status, stdout, summary } = await report({ runs: [run(1)], artifacts: [artifact(11, 1, many)] })
    assert.equal(status, 0)
    assert.ok(Buffer.byteLength(summary) <= 1_000_000)
    assert.match(summary, /\d+ more not shown here/)
    assert.match(stdout, /number 29999 \| 1 \|/)
    assert.doesNotMatch(stdout, /more not shown/)
  })
})
