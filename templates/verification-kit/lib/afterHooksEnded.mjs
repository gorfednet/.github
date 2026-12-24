/**
 * Loaded by bin/run-node-tests.mjs ahead of each test file, for the 2 things a file's own report can't say. Each is a line
 * added to the file ?report= names in this file's URL.
 *
 * 1. Whether each top-level `before` and `after` hook ended. When an `after` never settles, Node 22 and 24 exit 0 with no
 *    failed test and no line in the report. So a hook of this file's own, behind the others, says that they have ended,
 *    and the runner takes silence for one that hasn't.
 *
 *      {"pid":71,"main":true,"hooksEnded":true}
 *
 *    Node runs the `after` hooks when the last test so far ends. One added later, below a late top-level `await` or from a
 *    timer, is run behind that, or with the next test, or never. So when nothing is left to do, and hooks were added since,
 *    this takes its word back and, before Node closes the report, has Node go through the hooks once more: each one not
 *    run yet is run, and each one is waited for.
 *
 * 2. Which forked children it left running. A forked child loads this file too, says so, and does the same for its own.
 *
 *      {"pid":72,"main":true,"loaded":true}
 *      {"pid":71,"main":true,"left":[72]}
 */
import { executionAsyncResource } from 'node:async_hooks'
import { subscribe } from 'node:diagnostics_channel'
import { openSync, writeSync } from 'node:fs'
import { after } from 'node:test'
import { isMainThread } from 'node:worker_threads'

// Taken before the test file loads, which may stub any of them and not put it back.
const [write, soon, pid, node] = [writeSync, setImmediate, process.pid, process.execPath]
// One process only. A worker and a forked child load this file too: a hook added in one that holds no test would print a
// report of its own.
const isTestFile = process.env.RUN_NODE_TESTS_FILE === 'true'
delete process.env.RUN_NODE_TESTS_FILE

let report
try {
  report = openSync(new URL(import.meta.url).searchParams.get('report'), 'a')
} catch (error) {
  if (isTestFile) throw error // a child may be forked without the right to write
}
const add = line => report !== undefined && write(report, `${JSON.stringify({ pid, main: isMainThread, ...line })}\n`)

add({ loaded: true })
const forked = new Set()
subscribe('child_process', ({ process: child }) => forked.add(child))
process.on('exit', () => {
  // One forked with `execArgv: []` doesn't load this file: it is the test's own to check. Nor is a wrapper's pid node's.
  const left = [...forked].filter(child => child.pid && child.exitCode === null && child.signalCode === null
    && child.spawnfile === node && child.spawnargs.includes(`--import=${import.meta.url}`))
  if (left.length > 0) add({ left: left.map(child => child.pid) })
})

if (isTestFile) after(() => {
  // None of what is read from the root is in Node's documentation. Red, and not a guess, on a Node that moves it.
  const root = executionAsyncResource()?.parentTest
  const closeReport = root?.harness?.teardown
  if (![root?.run, root?.createHook, closeReport].every(it => typeof it === 'function')
    || ![root.hooks?.before, root.hooks?.after].every(Array.isArray)) {
    throw new Error(`run-node-tests can't see the top-level hooks of Node ${process.version}: verification-kit/lib/afterHooksEnded.mjs needs an update`)
  }

  const early = root.hooks.before.length
  let seen
  let ended = false
  const count = () => root.hooks.before.length + root.hooks.after.length
  // By the root's own method: `after` called in a hook adds to that hook, and node:test's run() gives a file a new root.
  const addLast = () => {
    root.createHook('after', async () => {
      // Node starts a `before` when it is added, and only a test made after it would wait for it. This is that same run.
      for (const [i, hook] of root.hooks.before.entries()) {
        await hook.run()
        if (hook.error && i >= early) throw hook.error // an early one has failed the tests
      }
      ended = true
      add({ hooksEnded: true })
    }, { __proto__: null, parent: root, hookType: 'after', loc: [1, 1, import.meta.filename] })
    seen = count()
  }
  addLast()

  // In place of Node's own listener, which closes the report.
  if (!process.listeners('beforeExit').includes(closeReport)) return
  process.removeListener('beforeExit', closeReport)
  process.prependListener('beforeExit', function whenIdle() {
    if (ended && count() > seen) {
      ended = false
      addLast()
      add({ hooksEnded: false })
      root.run()
      soon(() => {}) // so Node comes back here: a hook that hasn't ended by then never will
      return
    }
    process.removeListener('beforeExit', whenIdle)
    closeReport()
  })
})
