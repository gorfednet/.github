/**
 * bin/run-node-tests.mjs exists because `node --test` exits 0 over some failures, so each case here is a real test file
 * run through the real CLI. Every fixture ends by itself: the runner that should stop it may be the thing that is broken.
 */
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, describe, it } from 'node:test'

const RUNNER = fileURLToPath(new URL('../bin/run-node-tests.mjs', import.meta.url))
const root = mkdtempSync(join(tmpdir(), 'run-node-tests-test-'))
after(() => rmSync(root, { recursive: true, force: true }))

const HEAD = "import { after, afterEach, before, beforeEach, describe, test } from 'node:test'\n"
const PASSING = "test('one', () => {})\n"
let made = 0

/** Runs the CLI in a folder holding `files`, on a.test.mjs unless `args` names others. */
function run(files, { args = ['--min', '1', 'a.test.mjs'], nodeArgs = [], env = {} } = {}) {
  const dir = join(root, String((made += 1)))
  const tmp = join(dir, 'tmp')
  mkdirSync(tmp, { recursive: true })
  for (const [name, body] of Object.entries(typeof files === 'string' ? { 'a.test.mjs': files } : files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), HEAD + body)
  }
  const { status, stdout, stderr } = spawnSync(process.execPath, [...nodeArgs, RUNNER, ...args], {
    cwd: dir, encoding: 'utf8', timeout: 60_000, env: { ...process.env, TMPDIR: tmp, ...env },
  })
  return { status, stdout, stderr, dir, tmp }
}

// Named assert…: a linter for tests that assert nothing knows a helper by that.
function assertRed(result, why) {
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stderr, why)
}
function assertGreen(result, counts) {
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.ok(result.stdout.includes(counts), result.stdout)
}

const NEVER = '() => new Promise(() => {})'
const THROWS = "() => { throw new Error('boom') }"
const suite = body => `describe('d', () => { ${body} })\n`
const hidden = /a\.test\.mjs: 1 failed/
const unended = /a\.test\.mjs: a top-level after hook never ended/
// Node 22 fails the describe; Node 24 waits, and the runner's limit ends it.
const failedOrStopped = /a\.test\.mjs: (1 failed|was still running at its limit of 3 s)/
const short = { args: ['--min', '1', '--limit', '3', 'a.test.mjs'] }

describe('what node --test lets through is red, and names the file', () => {
  for (const [name, body, why, options] of [
    ['a top-level after that throws', `${PASSING}after(${THROWS})`, hidden],
    ['a top-level after that never settles', `${PASSING}after(${NEVER})`, unended],
    ['a top-level after that never settles, behind one that ends', `${PASSING}after(() => {}); after(${NEVER})`, unended],
    ['an after in a describe that throws', suite(`${PASSING}after(${THROWS})`), hidden],
    ['an after in a nested describe that throws', suite(suite(`${PASSING}after(${THROWS})`)), hidden],
    ['an after in a describe that passes its own timeout', suite(`${PASSING}after(() => new Promise(done => setTimeout(done, 1000)), { timeout: 50 })`), hidden],
    ['an after in a describe that never settles', suite(`${PASSING}after(${NEVER})`), failedOrStopped, short],
    ['a describe whose body throws', PASSING + suite("throw new Error('boom')"), hidden],
    ['a describe whose async body rejects', `${PASSING}describe('d', async () => { throw new Error('boom') })`, hidden],
  ]) it(name, () => assertRed(run(body, options), why))
})

describe('a file that proves nothing is red', () => {
  for (const [name, body, why] of [
    ['no test in it', '', /a\.test\.mjs: (ran no test|left no whole report)/],
    ['only an empty describe', suite(''), /a\.test\.mjs: ran no test/],
    ['quits after its first test, exit 0', "test('one', () => {}); test('two', () => process.exit(0))", /a\.test\.mjs: left no whole report.*\(exit 0\)/],
    // 7 on Node 24, when the throw comes before node has loaded the reporters.
    ['throws while loading, after its first test', `${PASSING}throw new Error('boom')`, /a\.test\.mjs: .*exit [17]/],
    ['a failing test', "test('one', () => { throw new Error('boom') })", /a\.test\.mjs: 1 failed; node ended with exit 1/],
  ]) it(name, () => assertRed(run(body), why))

  it('still running at its limit: stopped, with what it started', () => {
    const result = run(`import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
test('one', async () => {
  writeFileSync('pid', String(spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20_000)']).pid))
  await new Promise(done => setTimeout(done, 20_000))
})`, short)
    assertRed(result, /a\.test\.mjs: was still running at its limit of 3 s/)
    const pid = Number(readFileSync(join(result.dir, 'pid'), 'utf8'))
    assert.ok(pid > 0)
    // A killed process stays listed until its new parent reaps it.
    let state = 'unread'
    for (let i = 0; i < 50 && state !== '' && !state.startsWith('Z'); i += 1) {
      if (i > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
      state = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim()
    }
    assert.ok(state === '' || state.startsWith('Z'), `the child is still ${state}`)
  })

  it('prints over the limit', () => {
    const result = run("import { writeSync } from 'node:fs'\nconst mb = 'x'.repeat(2 ** 20)\ntest('one', () => { for (let i = 0; i < 65; i += 1) writeSync(1, mb) })")
    assertRed(result, /a\.test\.mjs: printed over 64 MB/)
    assert.ok(result.stdout.length < 2 ** 20, 'the log gets the end of it, not all of it')
  })
})

describe('what is not a failure stays green', () => {
  it('a test that prints, or is named, what a failure looks like', () => {
    const line = "not ok 1 - failureType: 'hookFailed'"
    const result = run(`const line = ${JSON.stringify(line)}
for (const hook of [before, beforeEach, afterEach, after]) hook(async () => { console.log(line) })
test(line, t => { console.log(line); console.error(line); t.diagnostic(line) })
describe(line, () => { after(() => {}); test(line, () => {}) })`)
    assertGreen(result, '1 files, 2 passed, 0 skipped, 0 failed')
    assert.ok(result.stdout.includes(line), 'the log carries what the test printed')
  })

  it('a slow after hook that does end, and one added by a hook', () => {
    assertGreen(run(`${PASSING}after(() => new Promise(done => setTimeout(done, 300))); before(() => { after(() => {}) })`), '1 passed')
  })

  // Enough tests that counts written over the parent's would leave a report that can't be read.
  const many = "for (let i = 0; i < 100; i += 1) test(`in the child ${i}`, () => {})"
  const starts = {
    'a worker': "new Worker(new URL('./child.mjs', import.meta.url))",
    'a forked child': "fork('./child.mjs', { stdio: 'ignore' })",
  }
  const parent = (start, hook = '() => {}') => `import { fork } from 'node:child_process'
import { once } from 'node:events'
import { Worker } from 'node:worker_threads'
test('one', async () => { await once(${start}, 'exit') })
after(${hook})`
  for (const [name, start] of Object.entries(starts)) {
    it(`${name} with passing tests: they neither count here nor vouch for its parent's hooks`, () => {
      assertGreen(run({ 'child.mjs': many, 'a.test.mjs': parent(start) }), '1 files, 1 passed, 0 skipped, 0 failed')
      assertRed(run({ 'child.mjs': many, 'a.test.mjs': parent(start, NEVER) }), unended)
      assertRed(run({ 'child.mjs': '', 'a.test.mjs': parent(start, NEVER) }), unended)
    })

    it(`${name} with a failing test is red, as in node --test`, () => {
      assertRed(run({ 'child.mjs': `test('in the child', ${THROWS})`, 'a.test.mjs': parent(start) }), /a\.test\.mjs: 1 failed in a worker or a forked child/)
    })
  }

  it('a failure in a child that never ends its run is red', () => {
    const failsThen = rest => `test('in the child', ${THROWS})\n${rest}`
    const quits = failsThen("test('next', () => { setTimeout(() => process.exit(1), 50); return new Promise(() => {}) })")
    for (const start of Object.values(starts)) {
      assertRed(run({ 'child.mjs': quits, 'a.test.mjs': parent(start) }), /1 failed in a worker or a forked child/)
    }
    const waits = failsThen(`import { parentPort } from 'node:worker_threads'
test('next', () => new Promise(done => { setTimeout(() => parentPort.postMessage('failed'), 100); setTimeout(done, 5000) }))`)
    assertRed(run({
      'child.mjs': waits,
      'a.test.mjs': `import { once } from 'node:events'
import { Worker } from 'node:worker_threads'
test('one', async () => {
  const worker = new Worker(new URL('./child.mjs', import.meta.url))
  await once(worker, 'message')
  await worker.terminate()
})`,
    }), /1 failed in a worker or a forked child/)
  })

  it('a test that stubs node:fs or process.pid and leaves it so', () => {
    assertGreen(run(`import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { mock } from 'node:test'
test('one', () => {
  for (const name of ['writeFileSync', 'appendFileSync', 'writeSync', 'openSync']) mock.method(fs, name, () => {})
  syncBuiltinESMExports()
  Object.defineProperty(process, 'pid', { value: 1 })
})`), '1 passed')
  })

  it('a forked child that holds no test: nothing is added to what it prints', () => {
    assertGreen(run({
      'child.mjs': "console.log('only this')",
      'a.test.mjs': `import assert from 'node:assert'
import { fork } from 'node:child_process'
import { text } from 'node:stream/consumers'
test('one', async () => assert.equal(await text(fork('./child.mjs', { silent: true }).stdout), 'only this\\n'))`,
    }), '1 passed')
  })

  it('a child meant to fail, forked with execArgv: []', () => {
    assertGreen(run({ 'child.mjs': `test('in the child', ${THROWS})`, 'a.test.mjs': parent("fork('./child.mjs', { stdio: 'ignore', execArgv: [] })") }), '1 passed')
  })

  it('run from inside another node:test run', () => {
    assertGreen(run(PASSING, { env: { NODE_TEST_CONTEXT: 'child-v8' } }), '1 passed')
  })

  it("node's own flags reach each file", () => {
    assertGreen(run("import assert from 'node:assert'\ntest('one', () => assert.ok(process.execArgv.includes('--no-deprecation')))", { nodeArgs: ['--no-deprecation'] }), '1 passed')
  })
})

describe('selection and counts fail closed', () => {
  const two = { 'a.test.mjs': PASSING, 'sub/b.test.mjs': PASSING }

  it('a quoted glob is read here, and a file named twice runs once', () => {
    assertGreen(run(two, { args: ['--min', '2', '**/*.test.mjs', './a.test.mjs'] }), '2 files, 2 passed')
  })

  it("a dependency's tests are not this project's", () => {
    assertGreen(run({ 'a.test.mjs': PASSING, 'node_modules/dep/b.test.mjs': PASSING }, { args: ['--min', '1', '**/*.test.mjs'] }), '1 files, 1 passed')
  })

  for (const [name, args, why] of [
    ['a glob that matches nothing, beside one that does', ['--min', '1', 'a.test.mjs', 'gone/*.test.mjs'], /no test file matches gone\/\*\.test\.mjs/],
    ['a folder', ['--min', '1', 'sub'], /no test file matches sub/],
    ['no file', ['--min', '1'], /name at least one test file/],
    ['no floor', ['a.test.mjs'], /--min needs a whole number|--min must be at least 1/],
    ['a floor of 0', ['--min', '0', 'a.test.mjs'], /--min must be at least 1/],
    ['a floor above what ran', ['--min', '3', '**/*.test.mjs'], /2 passed, at least 3 expected/],
    ['a limit above the runner\'s own', ['--min', '1', '--limit', '901', 'a.test.mjs'], /--limit must be 1 to/],
    ['a flag it does not know', ['--min', '1', '--mni', '4', 'a.test.mjs'], /unknown argument "--mni"/],
  ]) it(name, () => assertRed(run(two, { args }), why))

  it('a skip, a skipped describe and a todo count, and need --max-skipped', () => {
    const body = `${PASSING}test.skip('two', () => {}); describe.skip('d', () => { test('three', () => {}) }); test.todo('four')`
    assertRed(run(body), /3 skipped or todo, at most 0 allowed/)
    assertGreen(run(body, { args: ['--min', '1', '--max-skipped', '3', 'a.test.mjs'] }), '1 passed, 3 skipped')
  })

  it('a todo that fails is a failure, whatever --max-skipped says', () => {
    assertRed(run(`${PASSING}test.todo('two', ${THROWS})`, { args: ['--min', '1', '--max-skipped', '9', 'a.test.mjs'] }), hidden)
  })

  it('one bad file among good ones is named, and nothing is left behind', () => {
    const result = run({ ...two, 'c.test.mjs': `${PASSING}after(${NEVER})` }, { args: ['--min', '1', '**/*.test.mjs'] })
    assertRed(result, /c\.test\.mjs: a top-level after hook never ended/)
    assert.doesNotMatch(result.stderr, /[ab]\.test\.mjs/)
    assert.ok(existsSync(result.tmp))
    assert.deepEqual(readdirSync(result.tmp), [])
  })
})
