#!/usr/bin/env node
/**
 * Prove that a check can actually fail.
 *
 * A new guard is worth nothing until you have seen it go red. Every check in
 * this fleet was written by someone confident it worked, and several of them
 * did not: a grep-selected test gate that silently ran nothing, a monitor that
 * reported nine green specs against a three-month-old checkout, a coverage
 * matcher that credited a route because a different route's URL happened to
 * match its pattern.
 *
 * A canary applies a known-bad edit and asserts the named command notices.
 * If the command still passes, the guard is decoration and this says so.
 *
 * Usage:
 *   node verification-kit/bin/mutation-canary.mjs [--file canaries.json] [--only id,id] [--list]
 *
 * Canary shape:
 *   {
 *     "id":      "unique-name",
 *     "guards":  "what this proves, in a sentence",
 *     "command": "npm run lint",       // any shell command
 *     "file":    "src/thing.ts",
 *     "find":    "exact text, must appear exactly once",
 *     "replace": "the known-bad version",
 *     "timeoutSeconds": 300            // optional, for a command slower than the default limit
 *   }
 *
 * Only a command that ran to its own non-zero exit counts as "caught". One that
 * was stopped at its limit, killed by a signal or never started says nothing
 * about the guard, so it is a failure that names the canary.
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'

/**
 * Crash-durable revert record.
 *
 * A SIGKILL or an OOM kill lands while the working tree still holds a
 * deliberately broken file, and no handler can run to undo it. A JS-only
 * cleanup handler is decoration for exactly the failure it is meant to survive.
 * Persist the intent before mutating, and recover on the next start.
 */
const DIRTY_RECORD = '.mutation-canary-dirty.json'

/**
 * How long one command may run. The slowest of the kit's own 193 canaries took
 * 42 s on a hosted runner (22 December 2026), so this is close to three times
 * that and still lets a 20-minute job name several hangs and finish.
 */
const DEFAULT_TIMEOUT_SECONDS = 120
const MAX_TIMEOUT_SECONDS = 86_400 // one day; past about 24 days setTimeout overflows and fires at once
const STOP_GRACE_MS = 2_000 // SIGTERM to SIGKILL; a cancelled Actions step gets about 7 s in all
const KEPT_OUTPUT = 4_000 // characters of output kept to print when a command does not finish

function parseArgs(argv) {
  const args = { file: 'canaries.json', only: null, list: false }
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]
    if (flag === '--list') args.list = true
    else if (flag === '--file') { args.file = argv[i + 1]; i += 1 }
    else if (flag === '--only') { args.only = (argv[i + 1] ?? '').split(','); i += 1 }
    else if (flag.startsWith('--only=')) args.only = flag.slice('--only='.length).split(',')
  }
  return args
}

/**
 * Restore a mutated file, and say so when it did not work.
 *
 * This tool deliberately writes known-bad code into the working tree, so the
 * restore is the only thing standing between a canary run and a repository
 * left holding a defect on purpose. Ignoring `git checkout`'s exit status
 * meant a failed restore was indistinguishable from a successful one — and the
 * caller then deleted the crash record, which is the only note the next run
 * would have had to undo it.
 */
function revert(file) {
  const checkout = () => spawnSync('git', ['checkout', '--', file], { stdio: 'inherit' }).status
  // A null status is a git that was killed, as a Ctrl-C in a terminal does. That is no answer, so ask again.
  return (checkout() ?? checkout()) === 0
}

function recoverAbandonedRun() {
  if (!existsSync(DIRTY_RECORD)) return
  let record
  try {
    record = JSON.parse(readFileSync(DIRTY_RECORD, 'utf8'))
  } catch {
    console.error(
      `\n✗ ${DIRTY_RECORD} exists but cannot be parsed, so a previous run left a ` +
        'known-bad edit somewhere and this one cannot tell where.\n\n' +
        '  Check `git status`, restore by hand, then delete that file.\n',
    )
    process.exit(1)
  }
  const stuck = []
  for (const file of record.files ?? []) {
    console.warn(`[mutation-canary] recovering abandoned mutation in ${file}`)
    if (!revert(file)) stuck.push(file)
  }
  if (stuck.length > 0) {
    console.error(
      `\n✗ could not restore ${stuck.join(', ')} from a previous run.\n\n` +
        `  ${DIRTY_RECORD} is being kept so the next run tries again. Do not delete\n` +
        '  it until `git status` is clean — it is the only record of what was edited.\n',
    )
    process.exit(1)
  }
  rmSync(DIRTY_RECORD, { force: true })
}

/**
 * A `git status` that failed tells us nothing about the tree, and answering
 * "clean" to a question that could not be asked is how this tool would come to
 * overwrite work it was supposed to refuse to touch.
 */
function isClean(file) {
  const status = spawnSync('git', ['status', '--porcelain', '--', file], { encoding: 'utf8' })
  if (status.status !== 0) {
    console.error(
      `\n✗ could not read git status for ${file} ` +
        `(${(status.stderr ?? '').trim() || `exit ${status.status}`}).\n\n` +
        '  Refusing to mutate a file whose state is unknown: this tool writes\n' +
        '  known-bad code and relies on git to put it back.\n',
    )
    process.exit(1)
  }
  return (status.stdout ?? '').trim() === ''
}

/** Every running process. One that has ended and only waits to be reaped is not listed. */
function processes() {
  const ps = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,pgid=,stat=,args='], {
    encoding: 'utf8',
    timeout: 5_000,
    killSignal: 'SIGKILL',
    maxBuffer: 64 * 1024 * 1024,
  })
  return (ps.stdout ?? '').split('\n').flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line)
    return m && !m[4].startsWith('Z') ? [{ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), args: m[5] }] : []
  })
}

/** Every process under `root`, root included, whichever process group it moved to. */
function processTree(root) {
  const rows = processes()
  const tree = rows.filter((row) => row.pid === root)
  for (const parent of tree) tree.push(...rows.filter((row) => row.ppid === parent.pid)) // grows as it is walked
  return tree
}

/** Signal 0 only asks whether the target is there. Returns false once it is gone. */
function signal(target, name) {
  try {
    process.kill(target, name)
    return true
  } catch (cause) {
    return cause.code === 'EPERM'
  }
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

/**
 * End a command, its process group and every descendant found when it was
 * stopped, and return the pids that would not go.
 *
 * Killing the shell alone leaves its children running against a file that is
 * about to be reverted. The command leads its own process group, so the group
 * is signalled; `tree` adds descendants that started a group of their own.
 */
async function endTree(leader, tree) {
  const targets = [-leader, ...tree.map((row) => row.pid)]
  let left = targets
  for (const name of ['SIGTERM', 'SIGKILL']) {
    for (const target of left) signal(target, name)
    for (const until = Date.now() + STOP_GRACE_MS; Date.now() < until; ) {
      left = left.filter((target) => signal(target, 0))
      if (left.length === 0) return []
      await sleep(50)
    }
  }
  // Signal 0 also finds a process nobody has reaped yet, so ask `ps` before saying one is still there.
  const running = processes()
  if (running.length === 0) return [...new Set(left.map(Math.abs))] // no `ps` to ask
  const known = new Set(tree.map((row) => row.pid))
  return running.filter((row) => row.pgid === leader || known.has(row.pid)).map((row) => row.pid)
}

/** Set by a signal to this runner; the loop below restores the file, then ends by the same signal. */
let interrupted = null
let stopCurrent = () => {}
for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  // The command has its own process group, so a Ctrl-C no longer reaches it by itself.
  process.on(name, () => {
    interrupted ??= name
    stopCurrent()
  })
}

/** Called with no file mutated: end by the signal that asked the runner to stop, if one did. */
async function endIfInterrupted() {
  await new Promise(setImmediate) // a signal that landed during a synchronous git or node call is handled here
  if (!interrupted) return
  console.error(`  ✗ stopped by ${interrupted}; no file is left mutated`)
  process.removeAllListeners(interrupted)
  process.kill(process.pid, interrupted)
  process.exit(1)
}

/**
 * Run one command to its own exit, its limit or an interruption.
 *
 * Not `spawnSync`: on its timeout it kills only the shell, and it reports
 * `status: null`, which `status !== 0` reads as a guard doing its job. Output is
 * streamed and only its end is kept, so a noisy command is never cut short.
 */
function runCommand(command, limitMs) {
  return new Promise((resolve) => {
    let output = ''
    let stopping = false
    const child = spawn(command, { shell: true, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const closed = new Promise((done) => child.once('close', done))
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8')
      stream.on('data', (chunk) => { output = (output + chunk).slice(-KEPT_OUTPUT) })
    }

    const finish = async (result) => {
      clearTimeout(timer)
      stopCurrent = () => {}
      // The pipes can outlive the command if something it started still holds them.
      await Promise.race([closed, new Promise((done) => setTimeout(done, 1_000).unref())])
      child.stdout.destroy()
      child.stderr.destroy()
      resolve({ ...result, output })
    }
    const stop = async (why) => {
      if (stopping) return
      stopping = true
      const tree = processTree(child.pid)
      finish({ why, tree, left: await endTree(child.pid, tree) })
    }
    const timer = setTimeout(() => stop('limit'), limitMs)
    stopCurrent = () => stop('interrupted')

    child.once('error', (cause) => {
      if (stopping) return
      stopping = true
      finish({ why: 'not-started', detail: cause.message })
    })
    child.once('exit', (code, killedBy) => {
      if (stopping) return
      stopping = true
      signal(-child.pid, 'SIGKILL') // anything it left in the background
      // A shell reports its child's death by signal n as 128 + n, and a command
      // it could not run as 126 or 127. Neither is a guard saying no.
      if (killedBy || (code > 128 && code < 160)) {
        finish({ why: 'killed', detail: killedBy ?? `exit ${code}, signal ${code - 128}` })
      } else if (code === 126 || code === 127) finish({ why: 'not-started', detail: `exit ${code}` })
      else finish({ why: 'exit', code })
    })
  })
}

function describeUnfinished(id, limitSeconds, { why, detail, tree = [], left = [], output }) {
  const indent = (text) => text.split('\n').map((line) => `      ${line}`).join('\n')
  const headline = {
    limit: `TIMED OUT — ${id} was still running at its limit of ${limitSeconds} s, so it was stopped.`,
    killed: `DID NOT FINISH — the command of ${id} was killed (${detail}).`,
    'not-started': `DID NOT RUN — the command of ${id} could not be started (${detail}).`,
  }[why]
  const lines = [
    `  ✗ ${headline}`,
    '    That proves nothing about the guard, so it does not count as caught.',
  ]
  if (why === 'limit') {
    lines.push('    If the command is only slow, give this canary its own "timeoutSeconds".')
    lines.push('    Running at the limit:', indent(tree.map((r) => `${r.pid} (parent ${r.ppid}) ${r.args.slice(0, 160)}`).join('\n') || '(ps listed nothing)'))
  }
  if (left.length > 0) lines.push(`    Still there after SIGKILL: ${left.join(', ')}`)
  lines.push('    Last output:', indent(output.trimEnd().split('\n').slice(-20).join('\n') || '(none)'))
  return lines.join('\n')
}

const { file: manifestPath, only, list } = parseArgs(process.argv.slice(2))

recoverAbandonedRun()

let canaries
try {
  canaries = JSON.parse(readFileSync(manifestPath, 'utf8')).canaries
} catch (cause) {
  console.error(`\n✗ mutation-canary: cannot read ${manifestPath} (${cause.message})\n`)
  process.exit(1)
}

if (!Array.isArray(canaries) || canaries.length === 0) {
  console.error(`\n✗ mutation-canary: ${manifestPath} declares no canaries.\n`)
  process.exit(1)
}

if (list) {
  for (const c of canaries) console.log(`${c.id.padEnd(34)} ${c.command}  — ${c.guards}`)
  process.exit(0)
}

const selected = only ? canaries.filter((c) => only.includes(c.id)) : canaries

// A filter that matches nothing must not report success. This is the same
// fail-closed rule the kit applies everywhere else.
if (selected.length === 0) {
  console.error(`\n✗ mutation-canary: --only matched no canaries in ${manifestPath}\n`)
  process.exit(1)
}

let failures = 0

for (const canary of selected) {
  await endIfInterrupted()
  const { id, file, find, replace, command, guards, timeoutSeconds = DEFAULT_TIMEOUT_SECONDS } = canary
  process.stdout.write(`\n▶ ${id}\n  guards: ${guards}\n  command: ${command}\n`)

  if (typeof timeoutSeconds !== 'number' || !(timeoutSeconds > 0 && timeoutSeconds <= MAX_TIMEOUT_SECONDS)) {
    console.error(`  ✗ timeoutSeconds must be a number above 0 and at most ${MAX_TIMEOUT_SECONDS}, got ${JSON.stringify(timeoutSeconds)}`)
    failures += 1
    continue
  }

  if (!existsSync(file)) {
    console.error(`  ✗ target ${file} does not exist — the canary has drifted from the code`)
    failures += 1
    continue
  }

  if (!isClean(file)) {
    console.error(`  ✗ ${file} has uncommitted changes; refusing to mutate it`)
    failures += 1
    continue
  }

  const original = readFileSync(file, 'utf8')
  const occurrences = original.split(find).length - 1
  if (occurrences !== 1) {
    console.error(
      `  ✗ anchor appears ${occurrences} time(s) in ${file}, expected exactly 1.\n` +
        '    An anchor that matches zero times mutates nothing and the canary passes for\n' +
        '    the wrong reason; one that matches many is not the edit you described.',
    )
    failures += 1
    continue
  }

  writeFileSync(DIRTY_RECORD, JSON.stringify({ files: [file] }), 'utf8')
  writeFileSync(file, original.replace(find, replace), 'utf8')

  let result
  try {
    /**
     * A mutation that leaves the file unparseable is red for a reason that has
     * nothing to do with the guard. The command fails, the canary reports
     * "caught", and the whole exercise certifies a guard that may not exist —
     * deleting the test entirely would produce the same green tick. So the
     * mutated source has to still be a program before its behaviour means
     * anything.
     */
    if (/\.(mjs|cjs|js)$/.test(file)) {
      const parse = spawnSync('node', ['--check', file], { encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL' })
      if (parse.status === null) {
        console.error(`  ✗ DID NOT FINISH — \`node --check ${file}\` for ${id} (${parse.error?.code ?? parse.signal})`)
        failures += 1
        continue
      }
      if (parse.status !== 0) {
        console.error(
          `  ✗ INVALID CANARY — the edit leaves ${file} unparseable.\n` +
            `    ${(parse.stderr ?? '').split('\n').find((l) => l.includes('Error')) ?? ''}\n` +
            '    A syntax error fails the command for the wrong reason, so this proves\n' +
            '    nothing about the guard. Make the mutation a valid program that behaves\n' +
            '    badly, not a broken one.',
        )
        failures += 1
        continue
      }
    }
    result = await runCommand(command, timeoutSeconds * 1000)
  } finally {
    // The record is deleted only once the file is genuinely back. Deleting it
    // regardless threw away the one note that would let the next run undo a
    // restore that did not happen, leaving a deliberate defect on disk with
    // nothing pointing at it.
    if (revert(file)) {
      rmSync(DIRTY_RECORD, { force: true })
    } else {
      console.error(
        `\n✗ could not restore ${file} after mutating it.\n\n` +
          `  The known-bad edit is still on disk. ${DIRTY_RECORD} has been kept so the\n` +
          '  next run retries; restore by hand if that does not work, and do not commit\n' +
          '  until `git status` is clean.\n',
      )
      process.exit(1)
    }
  }

  await endIfInterrupted()

  if (result.why !== 'exit') {
    console.error(describeUnfinished(id, timeoutSeconds, result))
    failures += 1
  } else if (result.code !== 0) {
    console.log('  ✓ caught')
  } else {
    console.error(
      `  ✗ NOT CAUGHT — \`${command}\` still passed with the known-bad edit applied.\n` +
        '    The guard this canary describes is not doing the job it is credited with.',
    )
    failures += 1
  }
}

console.log(
  `\n${failures === 0 ? '✓' : '✗'} mutation-canary: ${selected.length - failures}/${selected.length} caught\n`,
)
// Not process.exit(): on some Node versions it can hang at shutdown (nodejs/node issue 64274).
process.exitCode = failures === 0 ? 0 : 1
