/**
 * check-test-clock: a test file that reads the clock controls it or says why not.
 *
 * The failing cases are shaped on MoonMan's `heal-drift` and BinderCurve's
 * `welcomeFixtures` (PR 652). The near misses are the lines a careless pattern
 * would flag: a fixed date built with Date.UTC, a date parsed from the test's
 * own constant, a mock named fakeDate, and a comment quoting Date.now().
 */
import { strict as assert } from 'node:assert'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, describe, it } from 'node:test'

const CHECKER = fileURLToPath(new URL('../bin/check-test-clock.mjs', import.meta.url))
const workspaces = []

after(() => {
  for (const dir of workspaces) rmSync(dir, { recursive: true, force: true })
})

function repo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'testclock-'))
  workspaces.push(dir)
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' })
  git('init', '-q')
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), body)
  }
  git('add', '-A')
  return dir
}

const run = (dir, extra = []) => spawnSync('node', [CHECKER, '--root', dir, ...extra], { encoding: 'utf8' })

const BACKLOG = JSON.stringify({ entries: [{ id: 'real-clock-needed' }] })

describe('check-test-clock', () => {
  it('fails on a fixture time mixed with the real clock', () => {
    const dir = repo({
      'src/welcome.test.ts': [
        'const NOW = Date.UTC(2026, 9, 16, 15, 0, 0)',
        "it('cuts the month', () => {",
        '  const month = filterHistoryByDays(welcomePriceHistory(NOW), 30, Date.now())',
        '})',
      ].join('\n'),
    })
    const result = run(dir)
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stderr, /src\/welcome\.test\.ts:3 {2}Date\.now\(\)/)
  })

  it('fails on new Date() with no arguments', () => {
    const dir = repo({ 'e2e/drift.spec.ts': 'const today = new Date()\n' })
    const result = run(dir)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /drift\.spec\.ts:1 {2}new Date\(\)/)
  })

  it('passes near misses: Date.UTC, Date.parse, new Date(value), a fake named fakeDate, a comment', () => {
    const dir = repo({
      'src/near.test.ts': [
        'const NOW = Date.UTC(2026, 9, 16)',
        "const parsed = Date.parse('2026-10-16T12:00:00Z')",
        'const fixed = new Date(NOW)',
        'const later = fakeDate.now()',
        '// a test that called Date.now() here went red on a date',
      ].join('\n'),
    })
    const result = run(dir)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /1 test file/)
  })

  it('passes a file that uses fake timers', () => {
    const dir = repo({
      'src/timers.test.ts': 'vi.useFakeTimers()\nvi.setSystemTime(0)\nconst t = Date.now()\n',
    })
    assert.equal(run(dir).status, 0)
  })

  it('does not count a fake-timer call that is only in a comment', () => {
    const dir = repo({ 'src/timers.test.ts': '// vi.useFakeTimers()\nconst t = Date.now()\n' })
    assert.equal(run(dir).status, 1)
  })

  it('passes a file that imports the named clock helper, and only that helper', () => {
    const body = (from) => `import { fixedClock } from '${from}'\nconst t = Date.now()\n`
    const withHelper = repo({ 'src/a.test.ts': body('../test/clock.ts') })
    assert.equal(run(withHelper, ['--helper', 'test/clock']).status, 0)
    const otherImport = repo({ 'src/a.test.ts': body('../test/other.ts') })
    assert.equal(run(otherImport, ['--helper', 'test/clock']).status, 1)
  })

  it('passes a waiver that names a backlog entry, and fails one that does not', () => {
    const waived = (id) =>
      repo({
        'docs/backlog.json': BACKLOG,
        'src/live.test.ts': `// clock: real ${id}\nconst t = Date.now()\n`,
      })
    assert.equal(run(waived('real-clock-needed')).status, 0)
    const result = run(waived('no-such-entry'))
    assert.equal(result.status, 1)
    assert.match(result.stderr, /no-such-entry" names no entry in docs\/backlog\.json/)
  })

  it('fails a waiver when the backlog cannot be read', () => {
    const dir = repo({ 'src/live.test.ts': '// clock: real real-clock-needed\nconst t = Date.now()\n' })
    const result = run(dir)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /could not read docs\/backlog\.json/)
  })

  it('ignores files that are not tests, and the vendored kit', () => {
    const dir = repo({
      'src/clock.ts': 'export const now = () => Date.now()\n',
      'verification-kit/test/x.test.mjs': 'const t = Date.now()\n',
      'src/ok.test.ts': 'const t = 1\n',
    })
    assert.equal(run(dir).status, 0)
  })

  it('fails on Date() without new, dayjs(), moment() and a new Date( split across lines', () => {
    for (const body of ['const s = Date()\n', 'const d = dayjs()\n', 'const m = moment()\n', 'const d = new Date(\n)\n']) {
      const dir = repo({ 'src/a.test.ts': body })
      assert.equal(run(dir).status, 1, body)
    }
  })

  it('passes near misses of those: new DateFormat, dayjs(NOW), a method named Date()', () => {
    const dir = repo({
      'src/a.test.ts': 'const f = new DateFormat()\nconst d = dayjs(NOW)\nconst x = obj.Date()\n',
    })
    assert.equal(run(dir).status, 0, run(dir).stderr)
  })

  it('reads code after a block comment on the same line, and not a read inside a string', () => {
    assert.equal(run(repo({ 'src/a.test.ts': '/* note */ const t = Date.now()\n' })).status, 1)
    assert.equal(run(repo({ 'src/a.test.ts': "const s = 'Date.now() is banned'\n" })).status, 0)
    assert.equal(run(repo({ 'src/a.test.ts': 'const s = `at ${Date.now()}`\n' })).status, 1)
  })

  it('does not count a partial fake that leaves Date real, or a string naming the call', () => {
    const partial = repo({
      'src/a.test.ts': "vi.useFakeTimers({ toFake: ['setTimeout'] })\nconst d = new Date()\n",
    })
    assert.equal(run(partial).status, 1)
    const jest = repo({ 'src/a.test.ts': "jest.useFakeTimers({ doNotFake: ['Date'] })\nconst t = Date.now()\n" })
    assert.equal(run(jest).status, 1)
    const full = repo({
      'src/a.test.ts': "vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] })\nconst d = new Date()\n",
    })
    assert.equal(run(full).status, 0)
    const mention = repo({ 'src/a.test.ts': "const hint = 'call useFakeTimers() first'\nconst t = Date.now()\n" })
    assert.equal(run(mention).status, 1)
  })

  it('refuses an empty --helper, which would match every import', () => {
    const dir = repo({ 'src/a.test.ts': "import { y } from './z'\nconst t = Date.now()\n" })
    const result = run(dir, ['--helper', ''])
    assert.equal(result.status, 2)
    assert.match(result.stderr, /non-empty value/)
  })

  it('takes a waiver only from a comment', () => {
    const dir = repo({
      'docs/backlog.json': BACKLOG,
      'src/a.test.ts': "const s = 'clock: real real-clock-needed'\nconst t = Date.now()\n",
    })
    assert.equal(run(dir).status, 1)
  })

  it('fails closed on a repository with no test files', () => {
    const dir = repo({ 'src/index.ts': 'export {}\n' })
    const result = run(dir)
    assert.equal(result.status, 2)
    assert.match(result.stderr, /proved nothing/)
  })

  it('fails closed when the root is not a git repository', () => {
    const dir = mkdtempSync(join(tmpdir(), 'testclock-nogit-'))
    workspaces.push(dir)
    const result = run(dir)
    assert.equal(result.status, 2)
    assert.match(result.stderr, /failure to scan/)
  })

  it('refuses an unknown argument', () => {
    const dir = repo({ 'src/ok.test.ts': 'const t = 1\n' })
    const result = run(dir, ['--helpers', 'x'])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /unknown argument/)
  })
})
