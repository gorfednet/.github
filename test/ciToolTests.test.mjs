// scripts/ci-tool-tests.sh (plan row 1.217): each way it must fail, with the near-miss beside it.
import '../scripts/lib/tempDir.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, statSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const script = new URL('../scripts/ci-tool-tests.sh', import.meta.url).pathname
const example = JSON.parse(readFileSync(new URL('../ship-bot/config.example.json', import.meta.url), 'utf8'))
const workflow = readFileSync(new URL('../.github/workflows/tool-tests.yml', import.meta.url), 'utf8')

/** A suite dir whose tests are `pass` passing, `skip` skipped, `fail` failing. */
function suite({ pass = 0, skip = 0, fail = 0, files = 1 } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tool-tests-')))
  mkdirSync(join(dir, 'test'))
  for (let f = 0; f < files; f++) {
    const body = [`import test from 'node:test'`, `import assert from 'node:assert/strict'`]
    for (let i = 0; i < pass; i++) body.push(`test('p${i}', () => {})`)
    for (let i = 0; i < skip; i++) body.push(`test('s${i}', { skip: 'macOS only' }, () => {})`)
    for (let i = 0; i < fail; i++) body.push(`test('f${i}', () => assert.fail('planted'))`)
    writeFileSync(join(dir, 'test', `t${f}.test.mjs`), body.join('\n'))
  }
  return dir
}
// NODE_TEST_CONTEXT is what an outer `node --test` sets, and the script has to clear it.
const env = { ...process.env, NODE_TEST_CONTEXT: 'child-v8', TEST_TMP_OWNED: undefined }
const run = (dir, floor, skipped) => spawnSync('bash', [script, dir, String(floor), String(skipped)], { encoding: 'utf8', env })

test('passes at exactly the floor and the skip count', () => {
  const r = run(suite({ pass: 5, skip: 2 }), 5, 2)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /5 passed/)
})

test("every test file gets git with no background clean-up, after the caller's own rules (row 1.749)", () => {
  const dir = suite({ pass: 1 })
  writeFileSync(join(dir, 'test', 'git.test.mjs'), [
    `import test from 'node:test'`,
    `import assert from 'node:assert/strict'`,
    `import { execFileSync } from 'node:child_process'`,
    `const get = (key) => execFileSync('git', ['config', key], { encoding: 'utf8' }).trim()`,
    `test('rules', () => assert.deepEqual(['maintenance.auto', 'gc.auto', 'maintenance.worktree-prune.auto', 'x.mine'].map(get), ['false', '0', '0', 'kept']))`,
  ].join('\n'))
  // Only the caller's one rule, so what this file's own process holds can't stand in for the script's preload.
  const bare = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('GIT_CONFIG_')))
  const r = spawnSync('bash', [script, dir, '2', '0'], { encoding: 'utf8', env: { ...bare, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'x.mine', GIT_CONFIG_VALUE_0: 'kept' } })
  assert.equal(r.status, 0, r.stderr)
})

test('near-miss: a floor one above the passing count fails', () => {
  const r = run(suite({ pass: 5, skip: 2 }), 6, 2)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /only 5 passed, at least 6 expected/)
})

test('a failing test fails the job (the planted-failure case)', () => {
  const r = run(suite({ pass: 5, fail: 1 }), 1, 0)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /1 tests failed/)
})

test('a skip count that moves either way fails', () => {
  assert.match(run(suite({ pass: 5, skip: 3 }), 5, 2).stderr, /3 skipped, exactly 2 expected/)
  assert.match(run(suite({ pass: 5, skip: 1 }), 5, 2).stderr, /1 skipped, exactly 2 expected/)
})

test('an empty selection fails closed', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tool-tests-')))
  mkdirSync(join(dir, 'test'))
  const r = run(dir, 1, 0)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /No test files match/)
})

test('bad arguments are refused, a floor of 0 included', () => {
  assert.equal(spawnSync('bash', [script, 'x', 'abc', '0'], { encoding: 'utf8', env }).status, 2)
  assert.equal(run(suite({ pass: 5 }), 0, 0).status, 2, 'a floor of 0 proves nothing')
})

test('a todo test fails', () => {
  const dir = suite({ pass: 5 })
  writeFileSync(join(dir, 'test', 'todo.test.mjs'), "import test from 'node:test'\ntest('t', { todo: true }, () => {})\n")
  const r = run(dir, 5, 0)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /1 tests are marked todo/)
})

test('a cancelled test fails', () => {
  const dir = suite({ pass: 5 })
  writeFileSync(join(dir, 'test', 'hang.test.mjs'), "import test from 'node:test'\ntest('h', () => new Promise(() => {}))\n")
  const r = run(dir, 5, 0)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /cancelled|failed/)
})

test('a missing summary fails closed', () => {
  const bin = realpathSync(mkdtempSync(join(tmpdir(), 'tool-tests-bin-')))
  writeFileSync(join(bin, 'node'), `#!/bin/sh\ncase "$1" in --import=*) exit 0 ;; esac\nexec '${process.execPath}' "$@"\n`)
  chmodSync(join(bin, 'node'), 0o755)
  const r = spawnSync('bash', [script, suite({ pass: 5 }), '5', '0'], { encoding: 'utf8', env: { ...env, PATH: `${bin}:${process.env.PATH}` } })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /TAP summary is missing a count/)
})

// Plan row 1.645: each file in its own process, no report read from a pipe, one limit a file.

/** A suite dir holding exactly these files. */
function suiteOf(files) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tool-tests-')))
  mkdirSync(join(dir, 'test'))
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, 'test', name), body)
  return dir
}
const passing = (n, skipped = 0) =>
  [`import test from 'node:test'`, ...Array.from({ length: n + skipped }, (_, i) => `test('t${i}', { skip: ${i >= n} }, () => {})`)].join('\n')
/** A file that writes its own pid and those of 2 children, one in a process group of its own, then never ends. */
const endless = (pidFile) => `import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const kid = (detached) => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached, stdio: 'ignore' }).pid
writeFileSync(${JSON.stringify(pidFile)}, [process.pid, kid(false), kid(true)].join(' '))
for (;;) {}
`
const pidsIn = (file) => readFileSync(file, 'utf8').split(' ').map(Number)
const running = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
/** With the limit or the stop broken the endless file would run on, so each test ends what it started. */
const endAfter = (t, pidFile) => t.after(() => {
  for (const pid of existsSync(pidFile) ? pidsIn(pidFile) : []) if (running(pid)) process.kill(pid, 'SIGKILL')
})
/** The pids still there after up to 5 s: a killed process stays listed until its new parent reaps it. */
async function leftOf(pids) {
  let left = pids
  for (const until = Date.now() + 5000; left.length > 0 && Date.now() < until; await delay(50)) left = left.filter(running)
  return left
}

test('a file that never ends is killed with its children and named, and the other files still count', async (t) => {
  const pidFile = join(realpathSync(mkdtempSync(join(tmpdir(), 'tool-tests-pids-'))), 'pids')
  endAfter(t, pidFile)
  const dir = suiteOf({ 'a.test.mjs': passing(2), 'b.test.mjs': endless(pidFile), 'c.test.mjs': passing(3) })
  const r = spawnSync('bash', [script, dir, '5', '0'], { encoding: 'utf8', env: { ...env, CI_TOOL_TESTS_FILE_LIMIT: '10' }, timeout: 60_000, killSignal: 'SIGKILL' })
  assert.equal(r.status, 1, r.stderr)
  assert.match(r.stderr, /b\.test\.mjs was still running at its limit of 10 s, so it was killed/)
  assert.doesNotMatch(r.stderr, /[ac]\.test\.mjs was still running/)
  assert.match(r.stdout, /3 files, 5 passed, 0 failed/)
  const pids = pidsIn(pidFile)
  assert.equal(pids.length, 3)
  assert.deepEqual(await leftOf(pids), [], 'a process outlived the limit')
})

test('near-miss: a file that takes a while but ends inside the limit passes', () => {
  const slow = `import test from 'node:test'\ntest('slow', () => new Promise((done) => setTimeout(done, 1500)))\n`
  const r = spawnSync('bash', [script, suiteOf({ 'a.test.mjs': slow }), '1', '0'], { encoding: 'utf8', env: { ...env, CI_TOOL_TESTS_FILE_LIMIT: '30' } })
  assert.equal(r.status, 0, r.stderr)
})

test('a run that is stopped takes its files with it', async (t) => {
  const pidFile = join(realpathSync(mkdtempSync(join(tmpdir(), 'tool-tests-pids-'))), 'pids')
  endAfter(t, pidFile)
  const child = spawn('bash', [script, suiteOf({ 'a.test.mjs': endless(pidFile) }), '1', '0'], { env: { ...env, CI_TOOL_TESTS_FILE_LIMIT: '60' }, stdio: ['ignore', 'ignore', 'pipe'] })
  let said = ''
  child.stderr.on('data', (chunk) => { said += chunk })
  const ended = once(child, 'close')
  for (const until = Date.now() + 20_000; !existsSync(pidFile) || readFileSync(pidFile, 'utf8') === ''; await delay(50)) assert.ok(Date.now() < until, 'the file never started')
  child.kill('SIGTERM')
  const [code] = await ended
  assert.equal(code, 143)
  assert.match(said, /stopped while .*a\.test\.mjs was running/)
  assert.deepEqual(await leftOf(pidsIn(pidFile)), [], 'a process outlived the run')
})

test('counts are added up over every file', () => {
  const dir = suiteOf({ 'a.test.mjs': passing(2, 1), 'b.test.mjs': passing(3), 'c.test.mjs': passing(4, 2) })
  const r = run(dir, 9, 3)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /3 files, 9 passed, 0 failed, 3 skipped, 0 cancelled, 0 todo/)
  assert.match(run(dir, 10, 3).stderr, /only 9 passed, at least 10 expected/)
  assert.match(run(dir, 9, 2).stderr, /3 skipped, exactly 2 expected/)
})

test('failures are added up over every file, each file named', () => {
  const failing = `import test from 'node:test'\ntest('f', () => { throw new Error('planted') })\n`
  const r = run(suiteOf({ 'a.test.mjs': failing, 'b.test.mjs': passing(3), 'c.test.mjs': failing }), 3, 0)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /2 tests failed/)
  assert.match(r.stderr, /a\.test\.mjs: node exited 1/)
  assert.match(r.stderr, /c\.test\.mjs: node exited 1/)
  assert.match(r.stderr, /planted/)
})

test('one file with no summary fails the suite by name, though it exits 0 and the floor is met', () => {
  const quits = `import test from 'node:test'\ntest('q', () => process.exit(0))\ntest('never', () => {})\n`
  const r = run(suiteOf({ 'a.test.mjs': passing(5), 'b.test.mjs': quits }), 5, 0)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /b\.test\.mjs: the TAP summary is missing a count.*\(exit 0\)/)
  assert.doesNotMatch(r.stderr, /a\.test\.mjs/)
})

test('one file that runs no test fails the suite by name, by a relative path as in CI too', () => {
  for (const body of ['export {}\n', `import { describe } from 'node:test'\ndescribe('d', () => {})\n`]) {
    const dir = suiteOf({ 'a.test.mjs': passing(5), 'b.test.mjs': body })
    for (const [arg, cwd] of [[dir, undefined], ['.', dir]]) {
      const r = spawnSync('bash', [script, arg, '5', '0'], { encoding: 'utf8', env, cwd })
      assert.equal(r.status, 1)
      assert.match(r.stderr, /b\.test\.mjs(: .*it)? ran no test/)
      assert.doesNotMatch(r.stderr, /a\.test\.mjs/)
    }
  }
})

test('a file that throws while loading, after its first test, fails the suite', () => {
  const throws = `import test from 'node:test'\ntest('a', () => {})\nthrow new Error('planted')\n`
  const r = run(suiteOf({ 'a.test.mjs': passing(5), 'b.test.mjs': throws }), 5, 0)
  assert.equal(r.status, 1, 'the tests after the throw never existed, and nothing said so')
  assert.match(r.stderr, /b\.test\.mjs: node exited 1/)
  assert.match(r.stderr, /planted/)
})

// Plan row 1.695: Node ends with exit code 0 and `# fail 0` for each of these. The timer in 'held' ends by itself.
const boom = `throw new Error('planted')`
const held = `new Promise(() => { setTimeout(() => {}, 300) })`
const FAILED = /b\.test\.mjs: a hook or a describe failed outside any test/
const hiddenHooks = [
  ['throws', `() => { ${boom} }`, FAILED],
  ['rejects', `async () => { await null; ${boom} }`, FAILED],
  ['passes its own timeout', `() => ${held}, { timeout: 50 }`, FAILED],
  ['never settles', '() => new Promise(() => {})', /b\.test\.mjs: a top-level after hook never ended/],
  ['never settles while a timer holds the process', `() => ${held}`, /b\.test\.mjs: a top-level after hook never ended/],
]
const imports = `import { after, before, beforeEach, afterEach, describe, test } from 'node:test'\n`
const inDescribe = (body) => `describe('d', () => {\n${body}\n})`
for (const [what, hook, top] of hiddenHooks) {
  const body = `after(${hook})\ntest('one', () => {})`
  // In a describe the hook that never settles is cancelled, on Node 24 as on Node 22 (row 1.691).
  const inside = what.startsWith('never') ? /b\.test\.mjs: a hook or a describe failed outside any test/ : FAILED
  for (const [where, text, says] of [
    ['at the top of a file', body, top],
    ['in a describe', inDescribe(body), inside],
    ['in a describe in a describe', inDescribe(inDescribe(body)), inside],
  ]) {
    test(`an after hook that ${what}, ${where}, fails the suite and names the file`, () => {
      const dir = suiteOf({ 'a.test.mjs': passing(5), 'b.test.mjs': imports + text })
      const r = spawnSync('bash', [script, dir, '5', '0'], { encoding: 'utf8', env: { ...env, CI_TOOL_TESTS_FILE_LIMIT: '20' } })
      assert.equal(r.status, 1, r.stdout)
      assert.match(r.stderr, says)
      assert.doesNotMatch(r.stderr, /::error::.*a\.test\.mjs/)
    })
  }
}

// Plan row 1.705: Node goes through the top-level hooks when the tests so far have ended, and may never run one added later.
const later = `import { existsSync, writeFileSync } from 'node:fs'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { Worker } from 'node:worker_threads'
${imports}test('one', () => {})
`
const NEVER_ENDED = /b\.test\.mjs: a top-level after hook never ended, or a before hook added late/
const lateHooks = [
  ['an after hook below a late top-level await', (hook) => `await sleep(100)\nafter(${hook})`, 6],
  ['an after hook below a late top-level await, with a test under it', (hook) => `await sleep(100)\nafter(${hook})\ntest('two', () => {})`, 7],
  ['an after hook from a timer', (hook) => `setTimeout(() => after(${hook}), 100)`, 6],
  ['a before hook from a timer', (hook) => `setTimeout(() => before(${hook}), 100)`, 6],
]
for (const [what, late, passes] of lateHooks) {
  for (const [how, hook, says] of [['never settles', '() => new Promise(() => {})', NEVER_ENDED], ['throws', `() => { ${boom} }`, FAILED]]) {
    test(`${what} that ${how} fails the suite and names the file`, () => {
      const r = run(suiteOf({ 'a.test.mjs': passing(5), 'b.test.mjs': later + late(hook) }), 5, 0)
      assert.equal(r.status, 1, r.stdout)
      assert.match(r.stderr, says)
      assert.doesNotMatch(r.stderr, /::error::.*a\.test\.mjs/)
    })
  }
  test(`near-miss: ${what} that ends is run, waited for and passes`, () => {
    const dir = suiteOf({ 'a.test.mjs': passing(5) })
    const ended = JSON.stringify(join(dir, 'ended'))
    writeFileSync(join(dir, 'test', 'b.test.mjs'), later + late(`async () => { await sleep(100); writeFileSync(${ended}, '') }`))
    const r = run(dir, passes, 0)
    assert.equal(r.status, 0, r.stderr)
    assert.ok(existsSync(join(dir, 'ended')), 'the hook ran to its end')
  })
}

// A forked child or a worker inherits the reporter flags. Each child here ends by itself.
const forks = (body, options = '') => later + body.replaceAll('KID', `fork(new URL('../kid.mjs', import.meta.url), { stdio: 'ignore', ${options} })`)
const leaves = `test('leaves one', () => { const kid = KID; kid.unref(); kid.disconnect() })`
/** Runs one file beside a kid.mjs with this body. */
function withKid(kid, file, more = {}) {
  const dir = suiteOf({ 'a.test.mjs': file })
  writeFileSync(join(dir, 'kid.mjs'), `import { test } from 'node:test'\nimport { setTimeout as sleep } from 'node:timers/promises'\n${kid}\n`)
  return spawnSync('bash', [script, dir, '2', '0'], { encoding: 'utf8', env: { ...env, ...more } })
}
const kidFails = `test('in the child', () => { ${boom} })`
const LEFT = /a\.test\.mjs: a forked child was still running when the file ended/

test('a forked child still running when its file ends fails the suite, its own failure never seen', () => {
  const r = withKid(`await sleep(3000)\n${kidFails}`, forks(leaves))
  assert.equal(r.status, 1, r.stdout)
  assert.match(r.stderr, LEFT)
})

test('the same from a temporary folder whose name a URL has to escape', () => {
  const TMPDIR = join(realpathSync(mkdtempSync(join(tmpdir(), 'tool-tests-'))), `it's (a) 100% #1 & ?`)
  mkdirSync(TMPDIR)
  const late = `await sleep(3000)\n${kidFails}`
  assert.match(withKid(late, forks(leaves), { TMPDIR }).stderr, LEFT)
  const near = withKid('', forks(''), { TMPDIR })
  assert.match(near.stderr, /only 1 passed, at least 2 expected/)
  assert.doesNotMatch(near.stderr, /hook|child/)
})

test('near-miss: a child with no test that is waited for, and any forked with execArgv: [], pass', () => {
  const waits = `test('waits', async () => { await once(KID, 'exit') })`
  const waited = withKid('await sleep(300)', forks(waits))
  assert.equal(waited.status, 0, waited.stderr)
  assert.match(waited.stdout, /1 files, 2 passed/)
  for (const [kid, file] of [[kidFails, waits], [`await sleep(3000)\n${kidFails}`, leaves]]) {
    const own = withKid(kid, forks(file, 'execArgv: []'))
    assert.equal(own.status, 0, own.stderr)
    assert.match(own.stdout, /1 files, 2 passed/)
  }
})

// Using node:test, it writes its report over its file's, and each of these is lost: a child's failure under the file's
// longer report when the first test starts the child, the file's own line, and the file's counts under a longer child's.
const many = (name) => `for (let i = 0; i < 200; i++) test('${name} ' + i, () => {})`
const waitsFor = (start) => `test('waits', async () => { await once(${start}, 'exit') })`
const worker = `new Worker(new URL('../kid.mjs', import.meta.url))`
for (const [what, kid, file] of [
  ['a failure in a forked child', kidFails, `${waitsFor('KID')}\n${many('after')}`],
  ['a failure in a worker', kidFails, `${waitsFor(worker)}\n${many('after')}`],
  ['a describe that failed in the file itself', `test('in the child', () => {})`, `describe('d', () => { ${boom} })\n${waitsFor('KID')}\n${many('after')}`],
  ['a skipped test in the file itself', many('in the child'), `test('skips', { skip: true }, () => {})\n${waitsFor('KID')}`],
]) {
  test(`${what} fails the suite, though a report written over another no longer shows it`, () => {
    const r = withKid(kid, forks(file).replace("test('one', () => {})", ''))
    assert.equal(r.status, 1, r.stdout)
    assert.match(r.stderr, /a\.test\.mjs: 1 forked children or workers used node:test and wrote over its report/)
  })
}

test('a describe whose body throws before its first test fails the suite and names the file', () => {
  const throws = `${imports}describe('d', () => { ${boom} })\ntest('one', () => {})\n`
  const r = run(suiteOf({ 'a.test.mjs': passing(5), 'b.test.mjs': throws }), 5, 0)
  assert.equal(r.status, 1, r.stdout)
  assert.match(r.stderr, FAILED)
})

test('near-miss: hooks that end, and "not ok" in what a test prints, its name or its diagnostics, pass', () => {
  const line = `not ok 2 - x\\n  ---\\n  failureType: 'hookFailed'\\n  ...\\nnot ok 3 - y`
  const noisy = `${imports}
for (const hook of [before, beforeEach, afterEach, after]) hook(async () => { console.log("${line}") })
test("${line}", (t) => { t.diagnostic("${line}"); console.log("${line}"); console.error("${line}") })
describe("${line}", () => { after(() => {}); test("    ${line}", () => {}) })
`
  const r = run(suiteOf({ 'a.test.mjs': noisy }), 2, 0)
  assert.equal(r.status, 0, r.stderr)
})

/** A `node` that takes the flags and writes this report, with every hook ended. */
function reports(tap) {
  const bin = realpathSync(mkdtempSync(join(tmpdir(), 'tool-tests-bin-')))
  writeFileSync(join(bin, 'tap'), tap)
  writeFileSync(join(bin, 'node'), `#!/bin/sh
case "$1" in --import=*) ;; *) exec '${process.execPath}' "$@" ;; esac
for a in "$@"; do case "$a" in --test-reporter-destination=*.tap)
  cat '${join(bin, 'tap')}' >"\${a#*=}"
  a="\${a#*=}"
  printf '%s\\n' '{"pid":1,"main":true,"loaded":true}' '{"pid":1,"main":true,"hooksEnded":true}' >"\${a%.tap}.said" ;;
esac; done
`)
  chmodSync(join(bin, 'node'), 0o755)
  return { ...env, PATH: `${bin}:${process.env.PATH}` }
}
test('"not ok" inside a detail is passed over, and the same line after the detail fails', () => {
  const tap = (after) => ['TAP version 13', 'ok 1 - one', '  ---', '  error: |-', '    a', '    not ok 1 - quoted', '    ...', '    not ok 2 - quoted', '  ...', ...after,
    '1..1', '# tests 1', '# pass 1', '# fail 0', '# cancelled 0', '# skipped 0', '# todo 0'].join('\n')
  const go = (after) => spawnSync('bash', [script, suiteOf({ 'a.test.mjs': '' }), '1', '0'], { encoding: 'utf8', env: reports(tap(after)) })
  const quoted = go([])
  assert.equal(quoted.status, 0, quoted.stderr)
  const real = go(['not ok 2 - a.test.mjs'])
  assert.equal(real.status, 1)
  assert.match(real.stderr, /a\.test\.mjs: a hook or a describe failed outside any test/)
})

test('a child or a worker that inherits the flags neither disturbs the report nor marks the hooks as ended', () => {
  const forks = `import { after, test } from 'node:test'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
test('starts both', async () => {
  const kid = join(tmpdir(), 'kid.mjs')
  writeFileSync(kid, '')
  await once(fork(kid), 'exit')
  await once(new Worker(kid), 'exit')
})
test('and another', () => {})
`
  const r = run(suiteOf({ 'a.test.mjs': forks }), 2, 0)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /1 files, 2 passed/)
  const stuck = run(suiteOf({ 'a.test.mjs': `${forks}after(() => new Promise(() => {}))\n` }), 2, 0)
  assert.equal(stuck.status, 1, 'the child ended its hooks, not this file')
  assert.match(stuck.stderr, /a\.test\.mjs: a top-level after hook never ended/)
})

test('without any of the files it preloads, nothing runs', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tool-tests-')))
  const lib = join(root, 'templates', 'verification-kit', 'lib')
  const alone = join(root, 'scripts', 'ci-tool-tests.sh')
  mkdirSync(join(root, 'scripts'))
  mkdirSync(lib, { recursive: true })
  mkdirSync(join(root, 'scripts', 'lib'))
  writeFileSync(alone, readFileSync(script))
  for (const path of [join(lib, 'afterHooksEnded.mjs'), join(lib, 'nodeTestCounts.mjs'), join(root, 'scripts', 'lib', 'quietGit.mjs')]) {
    const file = basename(path)
    const r = spawnSync('bash', [alone, suite({ pass: 5 }), '5', '0'], { encoding: 'utf8', env })
    assert.equal(r.status, 1)
    assert.match(r.stderr, new RegExp(`${file.replace('.', '\\.')} is missing`))
    writeFileSync(path, '')
  }
})

test('files run at the same time: each of these 2 waits for the other to start', () => {
  const both = realpathSync(mkdtempSync(join(tmpdir(), 'tool-tests-both-')))
  const waits = (mine, other) => `import test from 'node:test'
import { existsSync, writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(join(both, mine))}, '')
test('meets the other', async () => {
  while (!existsSync(${JSON.stringify(join(both, other))})) await new Promise((done) => setTimeout(done, 20))
})
`
  const dir = suiteOf({ 'a.test.mjs': waits('a', 'b'), 'b.test.mjs': waits('b', 'a') })
  const r = spawnSync('bash', [script, dir, '2', '0'], { encoding: 'utf8', env: { ...env, CI_TOOL_TESTS_FILE_LIMIT: '20' } })
  assert.equal(r.status, 0, r.stderr)
})

test('a child that a finished file left running is ended', async (t) => {
  const pidFile = join(realpathSync(mkdtempSync(join(tmpdir(), 'tool-tests-pids-'))), 'pids')
  endAfter(t, pidFile)
  const leaves = `import test from 'node:test'
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
test('leaves one', () => {
  const kid = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  kid.unref()
  writeFileSync(${JSON.stringify(pidFile)}, String(kid.pid))
})
`
  assert.equal(run(suiteOf({ 'a.test.mjs': leaves }), 1, 0).status, 0)
  assert.deepEqual(await leftOf(pidsIn(pidFile)), [])
})

test('near-miss: a file with 1 real test is not taken for an empty one', () => {
  assert.equal(run(suiteOf({ 'a.test.mjs': passing(1) }), 1, 0).status, 0)
})

test('a summary line that a test prints, or adds to the report as a diagnostic, is not counted', () => {
  const prints = `import test from 'node:test'\ntest('p', (t) => t.diagnostic('pass 999'))\nprocess.on('exit', () => console.log('# pass 999'))\n`
  assert.match(run(suiteOf({ 'a.test.mjs': prints }), 2, 0).stderr, /only 1 passed, at least 2 expected/)
})

test('a Node that does not take the reporter flags is refused before any file runs', () => {
  const bin = realpathSync(mkdtempSync(join(tmpdir(), 'tool-tests-bin-')))
  writeFileSync(join(bin, 'node'), '#!/bin/sh\ncase "$*" in --version) echo v18.0.0;; *) exit 9;; esac\n')
  chmodSync(join(bin, 'node'), 0o755)
  const r = spawnSync('bash', [script, suite({ pass: 5 }), '5', '0'], { encoding: 'utf8', env: { ...env, PATH: `${bin}:${process.env.PATH}` } })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /Node v18\.0\.0 does not take --test-reporter-destination/)
})

test('the limit is 240 s in CI and longer only outside it', () => {
  const at241 = (GITHUB_ACTIONS) => spawnSync('bash', [script, suite({ pass: 1 }), '1', '0'], { encoding: 'utf8', env: { ...env, GITHUB_ACTIONS, CI_TOOL_TESTS_FILE_LIMIT: '241' } })
  const hosted = at241('true')
  assert.equal(hosted.status, 2)
  assert.match(hosted.stderr, /must be 1 to 240 seconds/)
  assert.equal(at241(undefined).status, 0)
})

test('the limit can be shortened for a test, never raised or switched off', () => {
  for (const limit of ['0', '-1', 'none', '99999', '1.5']) {
    const r = spawnSync('bash', [script, suite({ pass: 1 }), '1', '0'], { encoding: 'utf8', env: { ...env, CI_TOOL_TESTS_FILE_LIMIT: limit } })
    assert.equal(r.status, 2, limit)
    assert.match(r.stderr, /CI_TOOL_TESTS_FILE_LIMIT must be 1 to/)
  }
})

// Plan row 1.668: nothing a test file makes outlives the run, and no file fills the disk with its output.

const fresh = (prefix) => realpathSync(mkdtempSync(join(tmpdir(), prefix)))
/** A file that makes a folder in its temporary folder and leaves it. `last` is its test's last line. */
const leaving = (seen, last = '') => `import test from 'node:test'
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
test('leaves a folder', () => {
  mkdtempSync(join(tmpdir(), 'left-behind-'))
  writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ tmp: tmpdir(), real: realpathSync(tmpdir()) }))
  ${last}
})
`
const runIn = (base, dir, floor, extra = {}) =>
  spawnSync('bash', [script, dir, String(floor), '0'], { encoding: 'utf8', env: { ...env, TMPDIR: base, ...extra }, timeout: 60_000, killSignal: 'SIGKILL' })

test('each file gets a temporary folder of its own, by its real path, and what it leaves is named and removed', () => {
  const base = fresh('b-')
  const seen = fresh('s-')
  const r = runIn(base, suiteOf({ 'a.test.mjs': leaving(join(seen, 'a')), 'b.test.mjs': leaving(join(seen, 'b')), 'c.test.mjs': passing(1) }), 3)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /a\.test\.mjs: left 1 in its temporary folder, now removed: left-behind-/)
  assert.match(r.stdout, /b\.test\.mjs: left 1 in its temporary folder/)
  assert.doesNotMatch(r.stdout, /c\.test\.mjs: left/, 'near-miss: a file that leaves nothing is not named')
  const [a, b] = ['a', 'b'].map((name) => JSON.parse(readFileSync(join(seen, name), 'utf8')))
  assert.notEqual(a.tmp, b.tmp)
  assert.equal(a.tmp, a.real)
  assert.ok(a.tmp.startsWith(`${base}/`), a.tmp)
  assert.deepEqual(readdirSync(base), [])
})

test('a bare mktemp lands in the file\'s temporary folder, and one with a template goes where it says', () => {
  const elsewhere = fresh('e-')
  const seen = join(fresh('s-'), 'a')
  const calls = `import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
const made = (...args) => execFileSync('mktemp', args, { encoding: 'utf8' }).trim()
test('makes them', () => {
  writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ tmp: tmpdir(), file: made(), dir: made('-d'), named: made(${JSON.stringify(join(elsewhere, 'n.XXXXXX'))}) }))
})
`
  const r = runIn(fresh('b-'), suiteOf({ 'a.test.mjs': calls }), 1)
  assert.equal(r.status, 0, r.stderr)
  const got = JSON.parse(readFileSync(seen, 'utf8'))
  assert.ok(got.file.startsWith(`${got.tmp}/`), got.file)
  assert.ok(got.dir.startsWith(`${got.tmp}/`), got.dir)
  assert.ok(got.named.startsWith(`${elsewhere}/n.`), got.named)
  assert.match(r.stdout, /left 2 in its temporary folder/)
})

test('a file\'s folder is removed when that file ends, not only with the run', () => {
  const seen = join(fresh('s-'), 'a')
  const waits = `import test from 'node:test'
import { existsSync, readFileSync } from 'node:fs'
test('sees the other folder go', async () => {
  const gone = () => existsSync(${JSON.stringify(seen)}) && !existsSync(JSON.parse(readFileSync(${JSON.stringify(seen)}, 'utf8')).tmp)
  for (const until = Date.now() + 15_000; !gone(); await new Promise((done) => setTimeout(done, 50))) if (Date.now() > until) throw new Error('still there')
})
`
  const r = runIn(fresh('b-'), suiteOf({ 'a.test.mjs': leaving(seen), 'b.test.mjs': waits }), 2)
  assert.equal(r.status, 0, r.stderr)
})

/** A copy of a check.sh beside one test file, its floor lowered to 1. */
function gate(tool, body) {
  const dir = fresh('g-')
  mkdirSync(join(dir, tool, 'test'), { recursive: true })
  mkdirSync(join(dir, 'scripts', 'lib'), { recursive: true })
  const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
  writeFileSync(join(dir, 'scripts/lib/resolve-node.sh'), source('scripts/lib/resolve-node.sh'))
  writeFileSync(join(dir, 'scripts/lib/quietGit.mjs'), source('scripts/lib/quietGit.mjs')) // ship-bot's preloads it
  writeFileSync(join(dir, tool, 'check.sh'), source(`${tool}/check.sh`).replace(/^MIN_TESTS=\d+$/m, 'MIN_TESTS=1'))
  writeFileSync(join(dir, tool, 'test', 'a.test.mjs'), body)
  return join(dir, tool, 'check.sh')
}

test('each check.sh leaves nothing, passed, failed or stopped, a locked folder included', async () => {
  const body = (seen, last) => `import test from 'node:test'
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
test('leaves a locked folder', () => {
  const left = mkdtempSync(join(tmpdir(), 'left-'))
  mkdirSync(join(left, 'locked'))
  writeFileSync(join(left, 'locked', 'file'), '')
  chmodSync(join(left, 'locked'), 0o000)
  writeFileSync(${JSON.stringify(seen)}, '')
  ${last}
})
`
  for (const tool of ['ship-bot', 'capacity']) {
    for (const [last, status] of [['', 0], [`throw new Error('planted')`, 1]]) {
      const base = fresh('b-')
      const r = spawnSync('bash', [gate(tool, body(join(fresh('s-'), 'a'), last))], { encoding: 'utf8', env: { ...env, NODE_TEST_CONTEXT: undefined, TMPDIR: base } })
      assert.equal(r.status, status, r.stderr)
      assert.deepEqual(readdirSync(base), [])
    }
    const base = fresh('b-')
    const seen = join(fresh('s-'), 'a')
    // Its own process group, stopped as a whole: what Ctrl-C does.
    const child = spawn('bash', [gate(tool, body(seen, 'return new Promise((done) => setTimeout(done, 30_000))'))], { env: { ...env, NODE_TEST_CONTEXT: undefined, TMPDIR: base }, stdio: 'ignore', detached: true })
    const ended = once(child, 'close')
    for (const until = Date.now() + 20_000; !existsSync(seen); await delay(50)) assert.ok(Date.now() < until, 'the file never started')
    process.kill(-child.pid, 'SIGTERM')
    assert.equal((await ended)[0], 143)
    assert.deepEqual(readdirSync(base), [])
  }
})

test('a failed run leaves nothing either, a locked folder included, and a link out of it is not followed', () => {
  const base = fresh('b-')
  const outside = fresh('o-')
  writeFileSync(join(outside, 'keep'), '')
  chmodSync(outside, 0o500)
  const locks = `import test from 'node:test'
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
test('locks and fails', () => {
  const locked = join(tmpdir(), 'locked')
  mkdirSync(join(locked, 'inner'), { recursive: true })
  writeFileSync(join(locked, 'inner', 'file'), '')
  symlinkSync(${JSON.stringify(outside)}, join(locked, 'out'))
  chmodSync(join(locked, 'inner'), 0o000)
  chmodSync(locked, 0o500)
  throw new Error('planted')
})
`
  const r = runIn(base, suiteOf({ 'a.test.mjs': locks }), 1)
  assert.equal(r.status, 1)
  assert.deepEqual(readdirSync(base), [], r.stderr)
  assert.equal(statSync(outside).mode & 0o777, 0o500)
  assert.ok(existsSync(join(outside, 'keep')))
  chmodSync(outside, 0o700)
})

test('a run that is stopped leaves no folder', async () => {
  const base = fresh('b-')
  const seen = join(fresh('s-'), 'a')
  const stays = leaving(seen, 'return new Promise((done) => setTimeout(done, 30_000))')
  const child = spawn('bash', [script, suiteOf({ 'a.test.mjs': stays }), '1', '0'], { env: { ...env, TMPDIR: base }, stdio: 'ignore' })
  const ended = once(child, 'close')
  for (const until = Date.now() + 20_000; !existsSync(seen); await delay(50)) assert.ok(Date.now() < until, 'the file never started')
  child.kill('SIGTERM')
  assert.equal((await ended)[0], 143)
  assert.deepEqual(readdirSync(base), [])
})

/** A file that prints `kib` KiB and stops there, so a broken cap costs no more disk than that; `stays` then keeps it running. */
const prints = (kib, stays = false) => `import test from 'node:test'
import { writeSync } from 'node:fs'
test('prints', async () => {
  for (let i = 0; i < ${kib}; i++) writeSync(1, 'x'.repeat(1023) + '\\n')
  ${stays ? 'await new Promise((done) => setTimeout(done, 40_000))' : ''}
})
`
const capped = { CI_TOOL_TESTS_PRINT_LIMIT: String(1024 * 1024), CI_TOOL_TESTS_FILE_LIMIT: '20' }

test('a file that prints over the print limit is killed and named, running or ended', () => {
  for (const stays of [true, false]) {
    const base = fresh('b-')
    const r = runIn(base, suiteOf({ 'a.test.mjs': passing(2), 'b.test.mjs': prints(2048, stays) }), 2, capped)
    assert.equal(r.status, 1, r.stdout)
    assert.match(r.stderr, /b\.test\.mjs printed over 1048576 bytes/)
    assert.doesNotMatch(r.stderr, /a\.test\.mjs|still running at its limit/)
    assert.match(r.stdout, /2 files, 2 passed/)
    assert.ok(r.stderr.length < 200_000, `${r.stderr.length} bytes reached the log`)
    assert.deepEqual(readdirSync(base), [])
  }
})

test('near-miss: a file that prints just under the print limit passes', () => {
  const r = runIn(fresh('b-'), suiteOf({ 'a.test.mjs': prints(1000) }), 1, capped)
  assert.equal(r.status, 0, r.stderr)
})

test('the print limit is 64 MB, shortened for a test, never raised or switched off', () => {
  assert.match(readFileSync(script, 'utf8'), /^PRINT_LIMIT=\$\(\(64 \* 1024 \* 1024\)\)$/m)
  for (const limit of ['0', '-1', 'none', String(64 * 1024 * 1024 + 1)]) {
    const r = runIn(fresh('b-'), suite({ pass: 1 }), 1, { CI_TOOL_TESTS_PRINT_LIMIT: limit })
    assert.equal(r.status, 2, limit)
    assert.match(r.stderr, /CI_TOOL_TESTS_PRINT_LIMIT must be 1 to/)
  }
})

test('a direct run of a file that imports the helper leaves nothing, passed, failed or stopped, stuck or not', async () => {
  const helper = new URL('../scripts/lib/tempDir.mjs', import.meta.url).href
  const file = (seen, last) => join(suiteOf({ 'a.test.mjs': `import '${helper}'\n${leaving(seen, last)}` }), 'test', 'a.test.mjs')
  // Under ci-tool-tests.sh its own `mktemp` is first on PATH, and would answer for the helper's.
  const path = process.env.PATH.split(':').filter((d) => d === '/usr/bin' || !existsSync(join(d, 'mktemp'))).join(':')
  const direct = { ...env, NODE_TEST_CONTEXT: undefined, PATH: path }
  /** The watcher looks once a second. */
  const emptied = async (base) => {
    for (const until = Date.now() + 10_000; readdirSync(base).length > 0 && Date.now() < until; await delay(100)) {}
    return readdirSync(base)
  }
  // A bare `mktemp`, which on macOS ignores TMPDIR without the helper's own.
  const bare = `return import('node:child_process').then(({ execSync }) => execSync('test "$(dirname "$(mktemp)")" = "\${TMPDIR%/}"'))`
  for (const [args, last, code] of [[[], '', 0], [['--test'], '', 0], [[], bare, 0], [[], `throw new Error('planted')`, 1]]) {
    const base = fresh('b-')
    const r = spawnSync(process.execPath, [...args, file(join(fresh('s-'), 'a'), last)], { env: { ...direct, TMPDIR: base } })
    assert.equal(r.status, code)
    assert.deepEqual(readdirSync(base), [])
  }
  // Waiting, or stuck in synchronous code that no signal handler could interrupt. Both end by themselves in the end.
  for (const last of ['return new Promise((done) => setTimeout(done, 30_000))', 'for (const until = Date.now() + 30_000; Date.now() < until;) {}']) {
    const base = fresh('b-')
    const seen = join(fresh('s-'), 'a')
    const child = spawn(process.execPath, [file(seen, last)], { env: { ...direct, TMPDIR: base }, stdio: 'ignore' })
    const ended = once(child, 'close')
    for (const until = Date.now() + 20_000; !existsSync(seen); await delay(50)) assert.ok(Date.now() < until, 'the file never started')
    const sent = Date.now()
    child.kill('SIGTERM')
    assert.equal((await ended)[1], 'SIGTERM')
    assert.ok(Date.now() - sent < 10_000, 'the signal did not end it')
    assert.deepEqual(await emptied(base), [])
  }
})

test('a run whose reader has gone still ends its files and removes its folder', async (t) => {
  const base = fresh('b-')
  const pidFile = join(fresh('s-'), 'pids')
  endAfter(t, pidFile)
  const child = spawn('bash', [script, suiteOf({ 'a.test.mjs': endless(pidFile) }), '1', '0'], { env: { ...env, TMPDIR: base, CI_TOOL_TESTS_FILE_LIMIT: '30' } })
  const ended = once(child, 'exit')
  for (const until = Date.now() + 20_000; !existsSync(pidFile) || readFileSync(pidFile, 'utf8') === ''; await delay(50)) assert.ok(Date.now() < until, 'the file never started')
  child.stdout.destroy()
  child.stderr.destroy()
  child.kill('SIGTERM')
  await ended
  assert.deepEqual(await leftOf(pidsIn(pidFile)), [], 'a process outlived the run')
  assert.deepEqual(readdirSync(base), [])
})

test('the ship-bot row expects tool-tests (a head whose workflow never starts is blocked) and keeps the trailers gate', () => {
  const job = workflow.match(/^jobs:\n {2}([a-z-]+):/m)[1]
  const row = example.repos.find((r) => r.slug === 'gorfednet/.github')
  assert.ok(row.expectedChecks.includes(job))
  assert.ok(row.expectedChecks.includes('trailers / trailers'))
  const patch = JSON.parse(readFileSync(new URL('../ship-bot/patches/2026-12-11-wall-contract-expected-check.json', import.meta.url), 'utf8'))
  assert.deepEqual(patch.repos['gorfednet/.github'].expectedChecks, row.expectedChecks, 'the newest patch for the row replaces the whole key, so it must equal the example row (the 2026-12-03 patch was the one until row 1.375)')
})

test('the workflow runs both suites, each step with !cancelled(), no paths filter', () => {
  assert.match(workflow, /ci-tool-tests\.sh ship-bot \d+ \d+/)
  assert.match(workflow, /ci-tool-tests\.sh capacity \d+ \d+/)
  const steps = workflow.split('      - name: ').slice(1)
  assert.equal(steps.length, 2)
  for (const s of steps) assert.match(s, /if: \$\{\{ !cancelled\(\) \}\}/)
  assert.doesNotMatch(workflow, /^\s+paths:/m)
})
