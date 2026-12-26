/**
 * bin/run-node-tests.mjs exists because `node --test` exits 0 over some failures, so each case here is a real test file
 * run through the real CLI. Every fixture ends by itself: the runner that should stop it may be the thing that is broken.
 */
import { strict as assert } from 'node:assert'
import { execFile, spawn, spawnSync } from 'node:child_process'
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

/** A folder holding `files`, and how to run the CLI in it: on a.test.mjs unless `args` names others. */
function prepare(files, { args = ['--min', '1', 'a.test.mjs'], nodeArgs = [], env = {}, timeout = 60_000 } = {}) {
  const dir = join(root, String((made += 1)))
  const tmp = join(dir, 'tmp')
  mkdirSync(tmp, { recursive: true })
  for (const [name, body] of Object.entries(typeof files === 'string' ? { 'a.test.mjs': files } : files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), /\.(cjs|sh)$/.test(name) ? body : HEAD + body)
  }
  const options = { cwd: dir, encoding: 'utf8', timeout, env: { ...process.env, TMPDIR: tmp, ...env } }
  return { dir, tmp, command: [process.execPath, [...nodeArgs, RUNNER, ...args], options] }
}
function run(files, how) {
  const { dir, tmp, command } = prepare(files, how)
  const { status, stdout, stderr } = spawnSync(...command)
  return { status, stdout, stderr, dir, tmp }
}
/** The same, without holding up the cases beside it: for the ones that wait. */
function runBeside(files, how) {
  const { dir, tmp, command } = prepare(files, how)
  return new Promise(done => {
    execFile(...command, (error, stdout, stderr) => done({ status: error ? error.code : 0, stdout, stderr, dir, tmp }))
  })
}
const beside = { concurrency: 4 }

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
const short = { args: ['--min', '1', '--limit', '3', 'a.test.mjs'] }

describe('what node --test lets through is red, and names the file', () => {
  for (const [name, body, why, options] of [
    ['a top-level after that throws', `${PASSING}after(${THROWS})`, hidden],
    ['a top-level after that never settles', `${PASSING}after(${NEVER})`, unended],
    ['a top-level after that never settles, behind one that ends', `${PASSING}after(() => {}); after(${NEVER})`, unended],
    ['an after in a describe that throws', suite(`${PASSING}after(${THROWS})`), hidden],
    ['an after in a nested describe that throws', suite(suite(`${PASSING}after(${THROWS})`)), hidden],
    ['an after in a describe that passes its own timeout', suite(`${PASSING}after(() => new Promise(done => setTimeout(done, 1000)), { timeout: 50 })`), hidden],
    ['an after in a describe that never settles', suite(`${PASSING}after(${NEVER})`), hidden],
    // Node 24 waits on these unless the runner has it cancel them.
    ['a test that never settles', `${PASSING}test('h', ${NEVER})`, hidden],
    ['a before that never settles', `before(${NEVER})\n${PASSING}`, hidden],
    ['a describe whose body throws', PASSING + suite("throw new Error('boom')"), hidden],
    ['a describe whose async body rejects', `${PASSING}describe('d', async () => { throw new Error('boom') })`, hidden],
  ]) it(name, () => assertRed(run(body, options), why))
})

// Node runs the top-level after hooks each time the last test so far ends. One added later than that is run behind them,
// or with the next test, or never.
const LATE = "import { setTimeout as sleep } from 'node:timers/promises'\nimport { writeFileSync } from 'node:fs'\n" + PASSING
const lateHooks = {
  'below a late top-level await': hook => `await sleep(100)\nafter(${hook})`,
  'below a late top-level await, with a test under it': hook => `await sleep(100)\nafter(${hook})\ntest('two', () => {})`,
  'from a timer, once the first ones have ended': hook => `setTimeout(() => after(${hook}), 100)`,
  'from a timer, while a first one runs': hook => `after(() => sleep(300))\nsetTimeout(() => after(${hook}), 100)`,
  'by top-level code that a late hook lets go on': hook => `await sleep(100)\nawait new Promise(done => after(done))\nawait sleep(100)\nafter(${hook})`,
}
describe('a top-level after hook added once the first ones have started', beside, () => {
  for (const [name, late] of Object.entries(lateHooks)) {
    it(`${name}: red when it never settles or throws, run and green when it ends`, async () => {
      assertRed(await runBeside(LATE + late(NEVER)), unended)
      assertRed(await runBeside(LATE + late(THROWS)), hidden)
      const ends = await runBeside(LATE + late("async () => { await sleep(50); writeFileSync('ended', '') }"))
      assertGreen(ends, '0 skipped, 0 failed')
      assert.ok(existsSync(join(ends.dir, 'ended')), 'the hook was run')
    })
  }

  it('a before hook added late: red when it never settles or throws, green when it ends', async () => {
    for (const first of ['', 'after(() => sleep(300))']) {
      const late = hook => `${LATE}${first}\nsetTimeout(() => before(${hook}), 100)`
      assertRed(await runBeside(late(NEVER)), unended)
      assertRed(await runBeside(late(THROWS)), hidden)
      assertGreen(await runBeside(late('() => sleep(300)')), '1 passed')
    }
    assertRed(await runBeside(`before(${THROWS})\n${PASSING}`), hidden)
  })

  it('with none added late, beforeExit comes once, as in node', async () => {
    assertGreen(await runBeside(`${PASSING}after(() => {})
let times = 0
process.on('beforeExit', () => { times += 1 })
process.on('exit', () => { if (times !== 1) process.exitCode = 1 })`), '1 passed')
  })

  it('node:test was in use before the runner: a preload that adds hooks', async () => {
    const files = body => ({ 'preload.cjs': "require('node:test').beforeEach(() => {})", 'a.test.mjs': LATE + body })
    const how = { nodeArgs: ['--require=./preload.cjs'] }
    // The runner itself gets the flag too, from the same folder.
    assertGreen(await runBeside(files('after(() => {})'), how), '1 passed')
    assertRed(await runBeside(files(`await sleep(100)\nafter(${NEVER})`), how), unended)
  })

  // Node 22 cancels a pending test by itself, so only this shows on Node 22 that Node 24 is told to (row 1.691).
  it("node's beforeExit handler is told not to wait for a pending test", async () => {
    const preload = `require('node:test').beforeEach(() => {})
const real = process.listeners('beforeExit').find(listener => listener.name === 'exitHandler')
process.removeListener('beforeExit', real)
process.on('beforeExit', function exitHandler(noWait) {
  if (process.argv[1].endsWith('a.test.mjs')) require('node:fs').writeFileSync('told', String(noWait))
  return real(noWait)
})`
    const result = await runBeside({ 'preload.cjs': preload, 'a.test.mjs': PASSING }, { nodeArgs: ['--require=./preload.cjs'] })
    assertGreen(result, '1 passed')
    assert.equal(readFileSync(join(result.dir, 'told'), 'utf8'), 'true')
  })

  it('a test that stubs what node:fs deletes with, and leaves it so', async () => {
    const stub = "import fs from 'node:fs'\nimport { syncBuiltinESMExports } from 'node:module'\nfor (const name of ['lstatSync', 'unlinkSync', 'rmSync']) fs[name] = () => { throw new Error('stub') }\nsyncBuiltinESMExports()\n"
    assertGreen(await runBeside(LATE + stub + 'await sleep(100)\nafter(() => {})', short), '1 passed')
    assertRed(await runBeside(`${LATE}${stub}await sleep(100)\nafter(${NEVER})`, short), unended)
  })

  it('node ends the run itself with --test-force-exit: the first hooks still count', async () => {
    assertGreen(await runBeside(`${PASSING}after(() => {})`, { nodeArgs: ['--test-force-exit'] }), '1 passed')
  })
})

describe('a forked child still running when its file ends', beside, () => {
  const fork = (options = '') => `fork('./child.mjs', { stdio: 'ignore', ${options} })`
  // Let go of, so the file ends without it. Each child ends by itself.
  const leaves = (start, first = '') => `import { fork } from 'node:child_process'
import { once } from 'node:events'
test('one', async () => {
  const child = ${start}
  ${first}
  child.unref()
  child.disconnect()
})`
  const FAILS = "throw new Error('boom')"
  const slow = (then, first = '') => `import { setTimeout as sleep } from 'node:timers/promises'
import { writeFileSync } from 'node:fs'
${first}
test('in the child', async () => { await sleep(700); writeFileSync('ended', ''); ${then} })`
  const inChild = /a\.test\.mjs: 1 failed in a worker or a forked child/
  const ended = ({ dir }) => existsSync(join(dir, 'ended'))

  for (const [name, parent, first] of [
    ['before it has loaded', leaves(fork())],
    // Longer than a loaded child gets to its first test.
    ['held up for 6 s before it has loaded', leaves(fork("execArgv: ['--import=./held-up.mjs', ...process.execArgv]"))],
    ['before its first test', leaves(fork()), 'await sleep(500)'],
    ['in its first test', leaves(fork(), "await once(child, 'message')"), "test('zero', () => { process.send('began') })"],
    ['detached', leaves(fork('detached: true'))],
  ]) it(`${name}: waited for, red when a test in it fails, green when it ends well`, async () => {
    const files = { 'a.test.mjs': parent, 'held-up.mjs': 'await new Promise(done => setTimeout(done, 6000))' }
    const [fails, ends] = await Promise.all([FAILS, ''].map(then => runBeside({ ...files, 'child.mjs': slow(then, first) })))
    assertRed(fails, inChild)
    assertGreen(ends, '1 files, 1 passed, 0 skipped, 0 failed')
    assert.ok(ended(ends), 'the child was waited for')
  })

  it('one whose first test blocks it for longer than a child gets to its first test', async () => {
    const blocks = `import { spawnSync } from 'node:child_process'\ntest('in the child', () => { spawnSync('sleep', ['6.5']); ${FAILS} })`
    assertRed(await runBeside({ 'child.mjs': blocks, 'a.test.mjs': leaves(fork()) }), inChild)
  })

  it('a child of that child is waited for too', async () => {
    const files = { 'grandchild.mjs': slow(FAILS), 'child.mjs': leaves(fork().replace('child', 'grandchild')), 'a.test.mjs': leaves(fork()) }
    assertRed(await runBeside(files), inChild)
  })

  it('one that never ends its tests is stopped at the limit, and says so', async () => {
    const hangs = "import { writeFileSync } from 'node:fs'\ntest('in the child', () => new Promise(done => setTimeout(done, 6000)))\nafter(() => writeFileSync('ended', ''))"
    const starts = [fork(), fork('detached: true')]
    const results = await Promise.all(starts.map(start => runBeside({ 'child.mjs': hangs, 'a.test.mjs': leaves(start) }, short)))
    await new Promise(done => setTimeout(done, 4000))
    for (const result of results) {
      assertRed(result, /a\.test\.mjs: a forked child with tests was still running at the limit of 3 s/)
      assert.ok(!ended(result), 'it lived on')
    }
  })

  it('one forked detached that prints over the limit is stopped too', async () => {
    const loud = `import { writeFileSync, writeSync } from 'node:fs'
test('in the child', async () => {
  const mb = 'x'.repeat(2 ** 20)
  for (let i = 0; i < 65; i += 1) writeSync(1, mb)
  await new Promise(done => setTimeout(done, 4000))
  writeFileSync('ended', '')
})`
    const result = await runBeside({ 'child.mjs': loud, 'a.test.mjs': leaves("fork('./child.mjs', { detached: true })") })
    assertRed(result, /a\.test\.mjs: printed over 64 MB/)
    await new Promise(done => setTimeout(done, 4500))
    assert.ok(!ended(result), 'it lived on')
  })

  it('one started through a wrapper is not held to the limit', async () => {
    const serves = 'setTimeout(() => {}, 15_000)'
    const wrapper = { 'wrap.sh': `#!/bin/sh\n"${process.execPath}" "$@"\n` }
    const wrapped = leaves(fork("execPath: './wrap.sh'")).replace('const child', "chmodSync('wrap.sh', 0o755)\n  const child")
    assertGreen(await runBeside({ ...wrapper, 'child.mjs': serves, 'a.test.mjs': `import { chmodSync } from 'node:fs'\n${wrapped}` }, short), '1 passed')
  })

  it('one forked detached is stopped with a runner that is itself stopped', async () => {
    const child = slow('').replace('sleep(700)', 'sleep(6000)')
    const result = await runBeside({ 'child.mjs': child, 'a.test.mjs': leaves(fork('detached: true')) }, { timeout: 2000 })
    assert.equal(result.status, 143, result.stderr)
    await new Promise(done => setTimeout(done, 5500))
    assert.ok(!ended(result), 'it lived on')
  })

  it('one with no test in it is stopped, and is no failure, at the limit too', async () => {
    const files = { 'child.mjs': "import { writeFileSync } from 'node:fs'\nsetTimeout(() => writeFileSync('ended', ''), 15_000)", 'a.test.mjs': leaves(fork()) }
    for (const result of await Promise.all([runBeside(files), runBeside(files, short)])) {
      assertGreen(result, '1 passed')
      assert.ok(!ended(result), 'it was not waited for to its end')
      assert.match(result.stdout, /1 forked child\(ren\) left running hadn't used node:test/)
    }
  })

  // The child's pid, which its parent notes. It ends by itself after 15 s, and is stopped here if the runner has not.
  const gone = async ({ dir }) => {
    const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'))
    assert.ok(pid > 1, `no pid: ${pid}`)
    for (let i = 0; i < 100; i += 1) {
      // Gone, or killed and still listed until its new parent reaps it.
      const state = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim()
      if (state === '' || state.startsWith('Z')) return
      await new Promise(done => setTimeout(done, 50))
    }
    process.kill(pid, 'SIGKILL')
    assert.fail('it lived on')
  }
  const serves = 'setTimeout(() => {}, 15_000)'
  const noted = () => `import { writeFileSync } from 'node:fs'\n${leaves(fork('detached: true')).replace('child.unref()', "writeFileSync('pid', String(child.pid))\n  child.unref()")}`

  it('one forked detached with no test in it is stopped too', async () => {
    for (const result of await Promise.all([runBeside({ 'child.mjs': serves, 'a.test.mjs': noted() }), runBeside({ 'child.mjs': serves, 'a.test.mjs': noted() }, short)])) {
      assertGreen(result, '1 passed')
      await gone(result)
    }
  })

  it('one forked detached by a file that is red is stopped too', async () => {
    const result = await runBeside({ 'child.mjs': serves, 'a.test.mjs': `${noted()}\ntest('two', ${THROWS})` })
    assertRed(result, hidden)
    await gone(result)
  })

  it('one that comes to its first test late, while another is still in its own, is waited for again', async () => {
    const late = `import { setTimeout as sleep } from 'node:timers/promises'
setTimeout(() => test('in the late child', async () => { await sleep(7000); ${FAILS} }), 6500)`
    const files = { 'long.mjs': slow('').replace('sleep(700)', 'sleep(12000)'), 'late.mjs': late }
    const parent = leaves(`[${fork().replace('child', 'long')}, ${fork().replace('child', 'late')}]`).replace(/  child\.unref\(\)\n  child\.disconnect\(\)/, '  for (const one of child) { one.unref(); one.disconnect() }')
    assertRed(await runBeside({ ...files, 'a.test.mjs': parent }), inChild)
  })

  // A report names a pid as left running. By the time it is stopped, the number may be another program's.
  it('a pid the report names that is not a child of this file is not stopped', async () => {
    const other = spawn('sleep', ['15'], { stdio: 'ignore' })
    try {
      const names = `import { appendFileSync } from 'node:fs'
test('one', () => {
  const url = process.execArgv.find(flag => flag.includes('afterHooksEnded')).slice('--import='.length)
  appendFileSync(new URL(url).searchParams.get('report'), JSON.stringify({ pid: process.pid, main: true, left: [${other.pid}] }) + '\\n')
  throw new Error('boom')
})`
      assertRed(await runBeside(names), hidden)
      await new Promise(done => setTimeout(done, 200))
      assert.equal(other.signalCode, null, 'it was stopped')
    } finally {
      other.kill('SIGKILL')
    }
  })

  it('one meant to fail, forked with execArgv: [], is not waited for', async () => {
    const result = await runBeside({ 'child.mjs': slow(FAILS), 'a.test.mjs': leaves(fork('execArgv: []')) })
    assertGreen(result, '1 passed')
    assert.ok(!ended(result))
  })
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
