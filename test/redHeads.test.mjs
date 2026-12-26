// scripts/red-heads.mjs (plan row 1.672): which test turned a head red, and what the next green head changed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  Stop,
  collectRepo,
  failingTests,
  fixKind,
  ghApi,
  listRuns,
  main,
  pathKind,
  pullOf,
  reduceCompare,
  renderCounts,
  summarise,
  takenOut,
} from '../scripts/red-heads.mjs'

const stamp = (lines) => lines.map((l) => `2026-12-24T01:02:03.0000000Z ${l}`).join('\n')

test('playwright: the failed list is read and a flaky test is not', () => {
  const log = stamp([
    '  1) [chromium] › e2e/a.spec.ts:39:3 › @a suite › loads ───────────',
    '  2) [chromium] › e2e/b.spec.ts:12:3 › b › passed on retry ───────',
    '  1 failed',
    '    [chromium] › e2e/a.spec.ts:39:3 › @a suite › loads ',
    '  1 flaky',
    '    [chromium] › e2e/b.spec.ts:12:3 › b › passed on retry ',
    '  37 passed (2.9m)',
  ])
  assert.deepEqual(failingTests(log), ['e2e/a.spec.ts › @a suite › loads'])
})

test('playwright: a run cut before its summary still names the numbered failures; a flaky-only summary names none', () => {
  const header = '  1) [webkit] › e2e/a.spec.ts:39:3 › a › loads ──────'
  assert.deepEqual(failingTests(stamp([header])), ['e2e/a.spec.ts › a › loads'])
  assert.deepEqual(failingTests(stamp([header, '  1 flaky', '  3 passed (1s)'])), [])
})

test('vitest: a failed test is read through the colour codes; the file count line is not a test', () => {
  const log = stamp([
    '\x1b[41m\x1b[1m FAIL \x1b[22m\x1b[49m \x1b[30m\x1b[42m unit \x1b[49m\x1b[39m src/a.test.ts\x1b[2m > \x1b[22mfilm\x1b[2m > \x1b[22mkeeps the ship',
    ' Test Files  1 failed | 306 passed (307)',
    '  FAIL — budget violations:',
  ])
  assert.deepEqual(failingTests(log), ['src/a.test.ts > film > keeps the ship'])
})

test('node:test: the failing tests block names the file, with the runner path cut off', () => {
  const log = stamp([
    ' ✖ host scripts are executable (5.8ms)',
    ' ✖ failing tests:',
    '',
    'test at file:///opt/actions-runner/_work/r/r/test/web.test.mjs:1137:1',
    '✖ host scripts are executable (5.80475ms)',
  ])
  assert.deepEqual(failingTests(log), ['test/web.test.mjs: host scripts are executable'])
  assert.deepEqual(failingTests(stamp(['✖ 61 problems (0 errors, 61 warnings)'])), [])
})

test('node:test: a GitHub-hosted runner path is cut, bare and behind file://, so one test keeps one name', () => {
  for (const at of ['/home/runner/work/.github/.github/', 'file:///home/runner/work/.github/.github/']) {
    const log = stamp([`test at ${at}test/fleetRegistry.test.mjs:410:14`, '✖ fleet registry (5.8ms)'])
    assert.deepEqual(failingTests(log), ['test/fleetRegistry.test.mjs: fleet registry'], at)
  }
  // Near miss: a directory that only starts like the runner's work folder is part of the name.
  const other = stamp(['test at /home/runner/workshop/r/r/test/web.test.mjs:1:1', '✖ stays whole (1ms)'])
  assert.deepEqual(failingTests(other), ['/home/runner/workshop/r/r/test/web.test.mjs: stays whole'])
})

test('TAP: the failed leaf is named and its suite is not; a passing line and echoed shell are not', () => {
  const log = stamp([
    '    not ok 15 - what tier 2 is evidenced by',
    '    ok 16 - another',
    'not ok 445 - fleet registry',
    'ok 446 - fine',
    'not ok 447 - a lone top-level test',
    '\x1b[36;1mnot ok 9 - only the script being echoed\x1b[0m',
  ])
  assert.deepEqual(failingTests(log), ['a lone top-level test', 'what tier 2 is evidenced by'])
})

test('TAP: what a failure detail quotes is not a test, and hides none', () => {
  const log = stamp([
    '    not ok 1 - prints like a report',
    '      ---',
    "        not ok 1 - failureType: 'hookFailed'",
    '      ...',
    "        not ok 1 - failureType: 'hookFailed'",
    'not ok 2 - the suite',
    '  ---',
    '  ...',
    'not ok 3 - expected to fail # TODO later',
  ])
  assert.deepEqual(failingTests(log), ['prints like a report'])
})

test('TAP: a detail block cut before its end swallows nothing, and a failure listed without one still counts', () => {
  const log = stamp([
    'not ok 9 - only in the repeated list',
    '    not ok 1 - first',
    '      ---',
    '      duration_ms: 1',
    '    not ok 2 - second',
    '      ---',
    '',
    'not ok 3 - third',
  ])
  assert.deepEqual(failingTests(log), ['first', 'only in the repeated list', 'second'])
})

test('a test file the pull request added and took out is a break, one it only stopped changing is not', () => {
  const at = (files, added = []) => ({ files, added })
  const red = at({ 'pkg/test/zz.test.js': '1', 'test/old.test.js': '1' }, ['pkg/test/zz.test.js'])
  assert.equal(takenOut('pkg/test/zz.test.js: proof', red, at({})), true)
  assert.equal(takenOut('test/zz.test.js > a', red, at({})), true)
  assert.equal(takenOut('test/old.test.js: kept', red, at({})), false)
  assert.equal(takenOut('pkg/test/zz.test.js: proof', red, red), false)
  assert.equal(takenOut('a test with no file', red, at({})), false)
})

test('pytest: FAILED with a node id is a test, a bare FAILED line is not', () => {
  assert.deepEqual(failingTests(stamp(['FAILED tests/x.py::test_a - boom', 'FAILED to fetch'])), ['tests/x.py::test_a'])
})

const diff = (files, mergeBase = 'm') => ({ mergeBase, files, truncated: false })
const red = diff({ 'src/a.ts': '1', 'test/a.test.ts': '1' })

test('fix kind: product, and not when a test moved with it', () => {
  assert.deepEqual(fixKind(red, diff({ 'src/a.ts': '2', 'test/a.test.ts': '1' })), { kind: 'product' })
  assert.notEqual(fixKind(red, diff({ 'src/a.ts': '2', 'test/a.test.ts': '2' })).kind, 'product')
})

test('fix kind: test, and not for a product file that only looks like one', () => {
  assert.deepEqual(fixKind(red, diff({ 'src/a.ts': '1', 'test/a.test.ts': '2' })), { kind: 'test' })
  assert.deepEqual(fixKind(diff({}), diff({ 'src/testimonials.ts': '1' })), { kind: 'product' })
})

test('fix kind: both, and not when the second file is only a lockfile', () => {
  assert.deepEqual(fixKind(red, diff({ 'src/a.ts': '2', 'test/a.test.ts': '2' })), { kind: 'both' })
  assert.deepEqual(fixKind(red, diff({ 'src/a.ts': '1', 'test/a.test.ts': '2', 'package-lock.json': '1' })), { kind: 'test' })
})

test('fix kind: rerun only needs the same changes on the same base', () => {
  assert.deepEqual(fixKind(red, diff({ ...red.files })), { kind: 'rerun only' })
  assert.deepEqual(fixKind(red, diff({ ...red.files }, 'newer')), { kind: 'unknown', why: 'only the base moved' })
})

test('fix kind: unknown for CI config alone and for a cut file list, not for CI config beside product code', () => {
  assert.equal(fixKind(diff({}), diff({ '.github/workflows/ci.yml': '1' })).kind, 'unknown')
  assert.equal(fixKind(red, { ...red, truncated: true }).kind, 'unknown')
  assert.deepEqual(fixKind(diff({}), diff({ '.github/workflows/ci.yml': '1', 'src/a.ts': '1' })), { kind: 'product' })
})

test('fix kind: documents or runner config alone are unknown, beside product code they are not', () => {
  for (const p of ['README.md', 'docs/handoff/a.md', 'playwright.config.ts', 'vitest.config.mjs']) {
    assert.equal(fixKind(diff({}), diff({ [p]: '1' })).kind, 'unknown', p)
    assert.equal(fixKind(diff({}), diff({ [p]: '1', 'src/a.ts': '1' })).kind, 'product', p)
  }
})

test('test paths', () => {
  for (const p of ['e2e/a.ts', 'src/__tests__/a.ts', 'src/a.spec.ts', 'tests/x.py', 'scripts/test-deploy.sh', 'a/conftest.py']) {
    assert.equal(pathKind(p), 'test', p)
  }
  for (const p of ['src/latest/a.ts', 'scripts/contest.mjs', 'src/spec.ts', 'src/config.ts']) assert.equal(pathKind(p), 'product', p)
})

test('a compare keeps changed lines, so a hunk that only moved is the same change', () => {
  const at = (patch) => reduceCompare({ merge_base_commit: { sha: 'm' }, files: [{ filename: 'a', status: 'modified', patch }] }).files.a
  assert.equal(at('@@ -1 +1 @@\n-x\n+y'), at('@@ -9 +9 @@ fn\n context\n-x\n+y'))
  assert.notEqual(at('@@ -1 +1 @@\n-x\n+y'), at('@@ -1 +1 @@\n-x\n+z'))
})

const pull = (over) => ({
  number: 7,
  state: 'closed',
  created_at: '2026-12-20T00:00:00Z',
  updated_at: '2026-12-21T00:00:00Z',
  closed_at: '2026-12-21T00:00:00Z',
  head: { ref: 'f', repo: { full_name: 'o/r' } },
  base: { sha: 'base' },
  ...over,
})
const run = (id, over) => ({
  id,
  workflow_id: 1,
  run_attempt: 1,
  status: 'completed',
  conclusion: 'success',
  head_sha: 'red',
  head_branch: 'f',
  head_repository: { full_name: 'o/r' },
  pull_requests: [],
  created_at: `2026-12-20T0${id}:00:00Z`,
  ...over,
})
const job = (id, conclusion, over) => ({ id, name: 'unit', run_attempt: 1, conclusion, ...over })

/** A GitHub that answers from a table and records what was asked. */
function github({ runs, jobs, logs = {}, diffs = {}, pulls = [pull()] }) {
  const asked = []
  const api = (path) => {
    asked.push(path)
    if (path.includes('/actions/runs?')) return { value: { total_count: runs.length, workflow_runs: runs } }
    if (path.includes('/pulls?')) return { value: pulls }
    const j = /actions\/runs\/(\d+)\/jobs/.exec(path)
    if (j) return { value: { total_count: jobs[j[1]].length, jobs: jobs[j[1]] } }
    const l = /actions\/jobs\/(\d+)\/logs/.exec(path)
    if (l) return logs[l[1]] === undefined ? { status: 410, message: 'gone' } : { value: logs[l[1]] }
    const c = /compare\/base\.\.\.(\w+)/.exec(path)
    if (c && diffs[c[1]]) return { value: diffs[c[1]] }
    return { status: 404, message: 'no' }
  }
  return { api, asked }
}

const since = Date.parse('2026-12-11T00:00:00Z')
const now = Date.parse('2026-12-25T00:00:00Z')
const collect = (api, cache = {}) => collectRepo({ api, repo: 'o/r', since, now, cache })
const compare = (line) => ({ merge_base_commit: { sha: 'm' }, files: [{ filename: 'src/a.ts', status: 'modified', patch: `+${line}` }] })
const failLog = stamp(['FAILED tests/x.py::test_a - boom'])

test('a red head, then a green one that changed product code; a run is read once', () => {
  const world = {
    runs: [run(1, { conclusion: 'failure' }), run(2, { head_sha: 'green' })],
    jobs: { 1: [job(11, 'failure')], 2: [job(21, 'success')] },
    logs: { 11: failLog },
    diffs: { red: compare('a'), green: compare('b') },
  }
  const cache = {}
  const first = github(world)
  assert.deepEqual(collect(first.api, cache).rows, [{ repo: 'o/r', pr: 7, head: 'red', test: 'tests/x.py::test_a', kind: 'product' }])
  const second = github(world)
  assert.equal(collect(second.api, cache).rows.length, 1)
  assert.deepEqual(second.asked.filter((p) => !/runs\?|pulls\?/.test(p)), [], 'jobs, logs and compares come from the cache')
})

test('a green run whose job was skipped is not the green head', () => {
  const { api } = github({
    runs: [run(1, { conclusion: 'failure' }), run(2, { head_sha: 'docs' }), run(3, { head_sha: 'green' })],
    jobs: { 1: [job(11, 'failure')], 2: [job(21, 'skipped')], 3: [job(31, 'success')] },
    logs: { 11: failLog },
    diffs: { red: compare('a'), green: compare('b'), docs: compare('a') },
  })
  assert.equal(collect(api).rows[0].kind, 'product')
})

test('a later attempt on the same head is rerun only; an earlier passing attempt is not', () => {
  const rerun = github({
    runs: [run(1, { run_attempt: 2 })],
    jobs: { 1: [job(11, 'failure'), job(12, 'success', { run_attempt: 2 })] },
    logs: { 11: failLog },
  })
  assert.equal(collect(rerun.api).rows[0].kind, 'rerun only')
  const broke = github({
    runs: [run(1, { run_attempt: 2, conclusion: 'failure' })],
    jobs: { 1: [job(11, 'success'), job(12, 'failure', { run_attempt: 2 })] },
    logs: { 12: failLog },
  })
  assert.deepEqual(collect(broke.api).rows.map((r) => [r.kind, r.why]), [['unknown', 'closed with no green head']])
})

test('a gone log, a job naming no test, a reviewer and a run with no pull request are counted, never dropped', () => {
  const { api } = github({
    runs: [run(1, { conclusion: 'failure' }), run(2, { conclusion: 'failure', head_branch: 'other' })],
    jobs: {
      1: [job(11, 'failure'), job(12, 'failure', { name: 'build' }), job(13, 'failure', { name: 'review / review' })],
      2: [job(21, 'failure')],
    },
    logs: { 12: stamp(['##[error]Process completed with exit code 1.']) },
  })
  const out = collect(api)
  assert.deepEqual([out.rows.length, out.unreadable, out.unnamed, out.reviewJobs, out.noPull], [0, 1, { build: 1 }, 1, 1])
  assert.match(renderCounts(summarise([out])), /1 unreadable, 1 failed jobs naming no test, 1 reviewer jobs, 0 cancelled jobs, 1 red runs/)
})

test('a cancelled run is opened: its failed job is read and its cancelled one counted', () => {
  const { api } = github({
    runs: [run(1, { conclusion: 'cancelled' })],
    jobs: { 1: [job(11, 'failure'), job(12, 'cancelled', { name: 'e2e' })] },
    logs: { 11: failLog },
  })
  const out = collect(api)
  assert.deepEqual([out.rows.length, out.cancelledJobs], [1, 1])
})

test('a head where the same test still failed in another job is not its green head', () => {
  const { api } = github({
    runs: [run(1, { conclusion: 'failure' }), run(2, { head_sha: 'moved', conclusion: 'failure' }), run(3, { head_sha: 'green' })],
    jobs: {
      1: [job(11, 'failure')],
      2: [job(21, 'success'), job(22, 'failure', { name: 'other shard' })],
      3: [job(31, 'success')],
    },
    logs: { 11: failLog, 22: failLog },
    diffs: { red: compare('a'), moved: compare('a'), green: compare('b') },
  })
  assert.equal(collect(api).rows.find((r) => r.head === 'red').kind, 'product')
})

test('a later run whose jobs cannot be read makes the line unknown, not green further on', () => {
  const world = github({
    runs: [run(1, { conclusion: 'failure' }), run(2, { head_sha: 'next' }), run(3, { head_sha: 'green' })],
    jobs: { 1: [job(11, 'failure')], 3: [job(31, 'success')] },
    logs: { 11: failLog },
  })
  const api = (path) => (path.includes('runs/2/jobs') ? { status: 500, message: 'down' } : world.api(path))
  assert.deepEqual(collect(api).rows.map((r) => r.why), ['a later run could not be read'])
})

test('an outage on a log is asked again, a gone log is not; an empty page short of the total is not kept', () => {
  const cache = {}
  const world = github({ runs: [run(1, { conclusion: 'failure' })], jobs: { 1: [job(11, 'failure')] } })
  const down = (path) => (path.endsWith('/logs') ? { status: 502, message: 'bad gateway' } : world.api(path))
  assert.equal(collect(down, cache).unreadable, 1)
  assert.equal(Object.keys(cache).some((k) => k.startsWith('log ')), false)
  collect(world.api, cache)
  assert.equal(Object.keys(cache).some((k) => k.startsWith('log ')), true)
  const short = {}
  const cut = (path) => (path.includes('/jobs?') ? { value: { total_count: 2, jobs: path.endsWith('page=1') ? [job(11, 'failure')] : [] } } : world.api(path))
  assert.equal(collect(cut, short).unreadable, 1)
  assert.deepEqual(short, {})
})

test('a compare of 300 files is cut, so its line is unknown', () => {
  const files = Array.from({ length: 300 }, (_, i) => ({ filename: `src/${i}.ts`, status: 'modified' }))
  assert.equal(reduceCompare({ files }).truncated, true)
  assert.equal(reduceCompare({ files: files.slice(1) }).truncated, false)
})

test('main exits 4 when the quota stops it, and writes no report', () => {
  const dir = mkdtempSync(join(tmpdir(), 'red-heads-'))
  try {
    const api = () => {
      throw new Stop(4, 'low')
    }
    const args = ['--repo', 'o/r', '--out', dir, '--cache', join(dir, 'cache.json')]
    assert.equal(main(args, { api, now, log: () => {}, error: () => {} }), 4)
    assert.equal(existsSync(join(dir, 'report.md')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a branch reused by two pull requests goes to the one open at the time', () => {
  const old = pull({ number: 3, created_at: '2026-12-01T00:00:00Z', closed_at: '2026-12-02T00:00:00Z' })
  assert.equal(pullOf(run(1), [old, pull()]).number, 7)
  assert.equal(pullOf(run(1, { head_repository: { full_name: 'fork/r' } }), [pull()]), null)
})

test('a run list GitHub would cut at 1,000 is split, and one that ends short stops the report', () => {
  let asked = 0
  const big = () => {
    asked++
    return { value: asked === 1 ? { total_count: 1001, workflow_runs: [] } : { total_count: 1, workflow_runs: [run(asked)] } }
  }
  assert.equal(listRuns(big, 'o/r', since, now).length, 2)
  const short = (path) => ({ value: { total_count: 5, workflow_runs: path.endsWith('page=1') ? [run(1)] : [] } })
  assert.throws(() => listRuns(short, 'o/r', since, now), Stop)
})

test('the quota floor stops before a call is spent, and above it the call goes through', () => {
  const at = (remaining) => ghApi((args) => JSON.stringify(args[1] === 'rate_limit' ? { resources: { core: { remaining } } } : { ok: 1 }))
  assert.throws(() => at(10)('repos/o/r'), (e) => e instanceof Stop && e.code === 4)
  assert.deepEqual(at(4000)('repos/o/r'), { value: { ok: 1 } })
})

test('main writes the report outside stdout, and writes none when a list fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'red-heads-'))
  try {
    const { api } = github({
      runs: [run(1, { conclusion: 'failure' })],
      jobs: { 1: [job(11, 'failure')] },
      logs: { 11: failLog },
    })
    const said = []
    const args = ['--repo', 'o/private', '--out', dir, '--cache', join(dir, 'cache.json')]
    assert.equal(main(args, { api, now, log: (l) => said.push(l), error: (l) => said.push(l) }), 0)
    assert.match(readFileSync(join(dir, 'report.md'), 'utf8'), /\| o\/private \| 7 \| red \| tests\/x\.py::test_a \| unknown/)
    assert.doesNotMatch(said.join('\n'), /o\/private/)
    rmSync(join(dir, 'report.md'))
    const down = () => ({ status: 500, message: 'down' })
    assert.equal(main(args, { api: down, now, log: () => {}, error: () => {} }), 1)
    assert.equal(existsSync(join(dir, 'report.md')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
