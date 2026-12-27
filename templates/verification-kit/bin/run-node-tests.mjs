#!/usr/bin/env node
/**
 * Runs node:test files and fails on what `node --test` lets through.
 *
 *   node verification-kit/bin/run-node-tests.mjs --min <n> [--max-skipped <n>] [--limit <seconds>] <file or 'glob'>...
 *
 * `node --test` exits 0 when an `after` hook in a `describe` fails or a `describe` body throws (Node 22), when a top-level
 * `after` never settles (Node 22 and 24), and when a file or a glob holds no test. On Node 22 it can also hang on the pipe
 * it reads each file's report from. So each file runs here as `node <file>`, a program of its own that writes its report
 * to a file, as many at once as `node --test` would run.
 *
 * A file fails, by name, when: a test, a hook or a `describe` failed, a top-level hook never ended, it ran no test, it
 * quit before its report was whole (exit 0 included), node exited non-zero, it was still running at its limit, or it
 * printed over PRINT_LIMIT. Verdicts come from node's own events, so a test may print `not ok` or be named it. A todo that
 * fails is a failure.
 *
 * A test that fails in a worker or a fork()ed child fails the file that started it. A child meant to fail is forked with
 * `execArgv: []`. One started with spawn() is the test's own to check. A forked child still running when the file ends is
 * waited for, up to the file's limit, when it uses node:test. Anything else left running is stopped, a `detached` child
 * forked with the runner's flags included. Out of reach, so the test that starts it ends it: a `detached` child started
 * with spawn(), forked with other flags or another program, one that renames itself, or one of a process that was killed or
 * crashed before it could name it.
 *
 * The run fails when a pattern matches no file, fewer than --min tests passed, or more than --max-skipped (0 unless given)
 * were skipped or todo. Set --min to what the suite runs today. The exit code is the verdict: nothing else reads a report.
 *
 * Node flags go before the script, as for `node --test`: node --disable-warning=ExperimentalWarning .../run-node-tests.mjs
 */
import { spawn, spawnSync } from 'node:child_process'
import { closeSync, existsSync, fstatSync, globSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync } from 'node:fs'
import { availableParallelism, constants, tmpdir } from 'node:os'
import { basename, join, normalize } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { rejectUnknownArgument } from '../lib/cliArgs.mjs'

/** Seconds one file may take: about 3 times the slowest measured where this method is used. --limit only shortens it. */
const FILE_LIMIT = process.env.GITHUB_ACTIONS === 'true' ? 270 : 900
/** Bytes one file may print, so a test stuck in a loop that logs can't fill the disk before its limit. */
const PRINT_LIMIT = 64 * 1024 * 1024
/** Bytes of a file's output that reach the log: the end of it, where the failures are. */
const SHOWN = 256 * 1024
/**
 * Milliseconds a forked child left running gets to its first use of node:test, from when it is seen to have loaded. After
 * that it is taken for a program without tests.
 */
const FIRST_TEST = 5000
const COUNTS = new URL('../lib/nodeTestCounts.mjs', import.meta.url).href
const HOOKS_ENDED = new URL('../lib/afterHooksEnded.mjs', import.meta.url).href

const fail = message => {
  console.error(`✗ run-node-tests: ${message}`)
  process.exit(1)
}

function parse(argv) {
  const options = { '--min': '', '--max-skipped': '0', '--limit': String(FILE_LIMIT) }
  const files = new Set()
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg.startsWith('--')) {
      if (!(arg in options)) rejectUnknownArgument('run-node-tests', arg)
      options[arg] = argv[(i += 1)] ?? ''
      if (!/^\d{1,9}$/.test(options[arg])) fail(`${arg} needs a whole number, got "${options[arg]}"`)
      continue
    }
    // A file's own name first: a path may hold a character a glob gives a meaning.
    // node_modules is left out, as `node --test` does: a dependency's tests must not hold up this project's floor.
    const exclude = path => basename(path) === 'node_modules'
    const found = (existsSync(arg) ? [arg] : globSync(arg, { exclude })).filter(path => statSync(path).isFile())
    if (found.length === 0) fail(`no test file matches ${arg}, so nothing was checked`)
    for (const path of found) files.add(normalize(path))
  }
  const [min, maxSkipped, limit] = Object.values(options).map(Number)
  if (min < 1) fail('--min must be at least 1: a floor of 0 passes over a suite that ran nothing')
  if (limit < 1 || limit > FILE_LIMIT) fail(`--limit must be 1 to ${FILE_LIMIT} seconds, got ${limit}`)
  if (files.size === 0) fail('name at least one test file')
  return { min, maxSkipped, limit, files: [...files].sort() }
}

const sizeOf = path => statSync(path, { throwIfNoEntry: false })?.size ?? 0

function tail(path) {
  if (!existsSync(path)) return ''
  const fd = openSync(path, 'r')
  try {
    const { size } = fstatSync(fd)
    const buffer = Buffer.alloc(Math.min(size, SHOWN))
    const got = readSync(fd, buffer, 0, buffer.length, size - buffer.length)
    return `${size > SHOWN ? `[the first ${size - SHOWN} bytes are left out]\n` : ''}${buffer.toString('utf8', 0, got)}`
  } finally {
    closeSync(fd)
  }
}

function linesOf(report) {
  try {
    return readFileSync(report, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
  } catch {
    return [] // No report, or one cut in half: no counts, so red.
  }
}

/** What is wrong with a file that ended, and its counts. */
function judge({ pid, code, signal, report }) {
  const ended = signal ? `killed by ${signal}` : `exit ${code}`
  const lines = linesOf(report)
  const own = line => line.main && line.pid === pid
  const counts = lines.find(line => own(line) && 'executed' in line)
  const inChildren = lines.filter(line => line.failure && !own(line)).length
  if (!counts) {
    return { problems: [`left no whole report, so it ran no test or quit partway (${ended})`] }
  }
  const problems = []
  if (counts.executed + counts.skipped + counts.failed === 0) problems.push('ran no test')
  if (counts.failed > 0) problems.push(`${counts.failed} failed`)
  if (inChildren > 0) problems.push(`${inChildren} failed in a worker or a forked child`)
  if (code !== 0) problems.push(`node ended with ${ended}`)
  // Only alone: a file that is red already may have ended before its hooks ran.
  if (problems.length === 0 && !lines.findLast(line => own(line) && 'hooksEnded' in line)?.hooksEnded) problems.push('a top-level after hook never ended, or a before hook added late')
  return { counts: { ...counts, failed: counts.failed + inChildren }, problems }
}

/** The files running now, by process group, each with the forked children it left that are waited for. */
const running = new Map()
const kill = pid => {
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
}
/** Ends a file and what it started, but for a child started `detached`: each file leads its own process group. */
const killGroup = pid => kill(-pid)

function isRunning(pid) {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  try {
    // Ended, and listed until a parent asks: in a container there may be none that does.
    return !/\) Z [^)]*$/.test(readFileSync(`/proc/${pid}/stat`, 'utf8'))
  } catch {
    return true // no /proc on a Mac
  }
}

/**
 * Stops a forked child a report named, if its command line still holds `mark`, the flag only that file's processes were
 * started with. By now the pid may be another program's. A child that renames itself (process.title) is left running.
 */
function killChild(pid, mark) {
  let command
  try {
    command = existsSync('/proc/self/cmdline')
      ? readFileSync(`/proc/${pid}/cmdline`, 'utf8')
      : spawnSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout ?? ''
  } catch {
    return // Already gone.
  }
  if (command.includes(mark)) kill(pid)
}

/** The forked children a file's report names as left running, that still are. */
const leftRunning = lines => lines.flatMap(line => line.left ?? []).filter(isRunning)

/**
 * Waits for the forked children a file left running that run tests, with their pids in `waiting`. Says whether one still
 * is at the deadline, and how many were let go for want of a test. Those stay in `waiting`, to be stopped with the file.
 */
async function childrenEnd({ deadline, report, waiting, isStopped }) {
  const loadedAt = new Map()
  const letGo = new Set()
  let read = -1
  for (;;) {
    const lines = linesOf(report)
    waiting.clear()
    for (const pid of leftRunning(lines)) waiting.add(pid)
    const testless = new Set()
    for (const pid of waiting) {
      const said = lines.filter(line => line.pid === pid)
      if (said.length === 0 || said.some(line => line.tests)) {
        letGo.delete(pid) // still starting, or in its tests: one that came to them late is waited for again
        continue
      }
      if (!loadedAt.has(pid)) loadedAt.set(pid, Date.now())
      testless.add(pid)
      if (Date.now() - loadedAt.get(pid) > FIRST_TEST) letGo.add(pid)
    }
    if (isStopped()) return { late: false, testless: 0 }
    // One more look after the last has gone: it may have left a child of its own.
    if ([...waiting].every(pid => letGo.has(pid)) && lines.length === read) return { late: false, testless: testless.size }
    if (Date.now() > deadline) {
      return { late: [...waiting].some(pid => !testless.has(pid)), testless: testless.size }
    }
    read = lines.length
    await sleep(50)
  }
}

function runFile(file, base, limit) {
  return new Promise(done => {
    const [log, report] = ['log', 'json'].map(kind => `${base}.${kind}`)
    const counts = new URL(COUNTS)
    counts.searchParams.set('report', report)
    const hooksEnded = new URL(HOOKS_ENDED)
    hooksEnded.searchParams.set('report', report)
    const flags = [
      `--import=${hooksEnded.href}`,
      '--test-reporter=spec', '--test-reporter-destination=stdout',
      // It prints nothing there. Not /dev/null: node syncs a destination file at the end, and Linux refuses that one.
      `--test-reporter=${counts.href}`, '--test-reporter-destination=stderr',
    ]
    const env = { ...process.env, RUN_NODE_TESTS_FILE: 'true' }
    delete env.NODE_TEST_CONTEXT // set inside another node:test run, where it turns the report into something else
    const fd = openSync(log, 'a')
    const child = spawn(process.execPath, [...flags, ...process.execArgv, file], { env, stdio: ['ignore', fd, fd], detached: true })
    closeSync(fd)
    const waiting = new Set()
    const mark = flags[0] // names this file's own report
    if (child.pid) running.set(child.pid, { file, waiting, mark })
    const began = Date.now()
    let stopped
    let note = ''
    const stop = why => {
      stopped ??= why
      killGroup(child.pid)
    }
    const loud = () => sizeOf(log) > PRINT_LIMIT
    const tooLoud = `printed over ${PRINT_LIMIT / 1024 / 1024} MB, so it was stopped`
    const timer = setTimeout(() => stop(`was still running at its limit of ${limit} s, so it was stopped`), limit * 1000)
    const meter = setInterval(() => loud() && stop(tooLoud), 500)
    const end = verdict => {
      clearTimeout(timer)
      clearInterval(meter)
      running.delete(child.pid)
      const said = tail(log) + note
      rmSync(log, { force: true })
      done({ file, said, seconds: Math.round((Date.now() - began) / 1000), counts: { executed: 0, skipped: 0, failed: 0 }, ...verdict })
    }
    child.on('error', cause => end({ problems: [`could not start: ${cause.message}`] }))
    child.on('exit', async (code, signal) => {
      clearTimeout(timer)
      const verdict = () => judge({ pid: child.pid, code, signal, report })
      // A file that is red already isn't waited on.
      if (!stopped && verdict().problems.length === 0) {
        const { late, testless } = await childrenEnd({ deadline: began + limit * 1000, report, waiting, isStopped: () => stopped })
        if (late) stopped = `a forked child with tests was still running at the limit of ${limit} s, so it was stopped`
        if (testless > 0) note = `\n[run-node-tests: ${testless} forked child(ren) left running hadn't used node:test, and weren't waited for]\n`
      }
      killGroup(child.pid) // what it left running
      for (const pid of leftRunning(linesOf(report))) waiting.add(pid) // a file that is red was not waited on
      waiting.forEach(pid => killChild(pid, mark)) // one forked `detached` isn't in the group
      if (loud()) stopped ??= tooLoud // it may have ended between two looks
      end(stopped ? { problems: [stopped] } : verdict())
    })
  })
}

const { min, maxSkipped, limit, files } = parse(process.argv.slice(2))
const work = mkdtempSync(join(tmpdir(), 'run-node-tests-'))
process.on('exit', () => {
  for (const [pid, { file, waiting, mark }] of running) {
    console.error(`✗ stopped while ${file} was running`)
    killGroup(pid)
    waiting.forEach(child => killChild(child, mark))
  }
  rmSync(work, { recursive: true, force: true })
})
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(128 + constants.signals[signal]))

const results = []
const queue = files.entries()
const lane = async () => {
  for (const [i, file] of queue) {
    const result = await runFile(file, join(work, String(i)), limit)
    results.push(result)
    console.log(`\n── ${file} (${result.seconds} s)\n${result.said}`)
    // Said now too, so a job that ends before the suite does still names it.
    if (result.problems.length > 0) console.log(`✗ ${file}: ${result.problems.join('; ')}`)
  }
}
await Promise.all(Array.from({ length: Math.max(availableParallelism() - 1, 1) }, lane))

const total = key => results.reduce((n, { counts }) => n + counts[key], 0)
const [executed, skipped] = [total('executed'), total('skipped')]
const problems = results.filter(r => r.problems.length > 0).map(r => `${r.file}: ${r.problems.join('; ')}`)
if (results.length !== files.length) problems.push(`${results.length} of ${files.length} files were run`)
if (executed < min) problems.push(`${executed} passed, at least ${min} expected`)
if (skipped > maxSkipped) problems.push(`${skipped} skipped or todo, at most ${maxSkipped} allowed`)
console.log(`\nrun-node-tests: ${files.length} files, ${executed} passed, ${skipped} skipped, ${total('failed')} failed (at least ${min} passed, at most ${maxSkipped} skipped)`)
if (problems.length > 0) {
  console.error(`✗ run-node-tests: ${problems.join('\n  ')}`)
  process.exitCode = 1 // not exit(): a slow reader of a pipe would lose the end of the log
}
