/**
 * Loaded by bin/run-node-tests.mjs ahead of each test file, for the 2 things a file's own report can't say.
 *
 * 1. Whether each top-level `after` hook ended. When one never settles, Node 22 and 24 exit 0 with no failed test and no
 *    line in the report, so the file RUN_NODE_TESTS_MARK names is written once they all have, and the runner takes a
 *    missing one for a hook that didn't.
 *
 *    Node runs the hooks when the last test so far ends. One added later, below a late top-level `await` or from a timer,
 *    is run behind them, or with the next test, or never. So when nothing is left to do, and before Node closes the
 *    report, this has Node go through the hooks once more: each one not run yet is run, and each one is waited for.
 *
 * 2. Which forked children it left running, as a line in the report (?report= in this file's URL). A forked child loads
 *    this file too, says that it has, and does the same for its own.
 */
import { AsyncResource, executionAsyncResource } from 'node:async_hooks'
import { subscribe } from 'node:diagnostics_channel'
import { openSync, rmSync, writeSync } from 'node:fs'
import { after } from 'node:test'

// Taken before the test file loads, which may stub any of them and not put it back.
const [open, remove, write, soon, pid] = [openSync, rmSync, writeSync, setImmediate, process.pid]

const report = open(new URL(import.meta.url).searchParams.get('report'), 'a')
const add = line => write(report, `${JSON.stringify({ pid, ...line })}\n`)
add({ loaded: true })
const forked = new Set()
subscribe('child_process', ({ process: child }) => forked.add(child))
process.on('exit', () => {
  // One forked with `execArgv: []` doesn't load this file: it is the test's own to check.
  const left = [...forked].filter(child => child.pid && child.exitCode === null && child.signalCode === null
    && child.spawnargs.includes(`--import=${import.meta.url}`))
  if (left.length > 0) add({ left: left.map(child => child.pid) })
})

const mark = process.env.RUN_NODE_TESTS_MARK
if (mark) {
  // For this process only. A worker and a forked child load this file too: one must not vouch for its parent, and a hook
  // added in one that holds no test would print a report of its own.
  delete process.env.RUN_NODE_TESTS_MARK
  // Neither the root nor its hooks are in Node's documentation. Red, and not a guess, on a Node that moves them.
  const moved = () => new Error(`run-node-tests can't see the top-level hooks of Node ${process.version}: verification-kit/lib/afterHooksEnded.mjs needs an update`)
  let root
  // Made outside every hook: `after` called straight from a hook would add to that hook, not to the file.
  const outside = new AsyncResource('after-hooks-ended')
  const others = process.listeners('beforeExit')
  after(() => {
    root = executionAsyncResource()?.parentTest
    if (typeof root?.run !== 'function' || !Array.isArray(root.hooks?.after)) throw moved()
    // With --test-force-exit Node leaves when the first hooks have ended, and this is the only word on them.
    outside.runInAsyncScope(() => after(() => open(mark, 'w')))
  })
  // The call above set up node:test, whose one listener closes the report.
  const added = process.listeners('beforeExit').filter(listener => !others.includes(listener))
  if (added.length !== 1) throw moved()
  const [closeReport] = added
  process.removeListener('beforeExit', closeReport)

  let [seen, ended] = [0, true]
  process.on('beforeExit', function whenIdle() {
    // No root: no test has ended, which is red without this. Again for as long as a hook, once run, led to another.
    if (root && ended && root.hooks.after.length > seen) {
      remove(mark, { force: true })
      seen = root.hooks.after.length
      ended = false
      root.run().then(() => { ended = true })
      soon(() => {}) // so Node comes back here: a hook that hasn't ended by then never will
      return
    }
    if (root && ended) open(mark, 'w')
    process.removeListener('beforeExit', whenIdle)
    closeReport()
  })
}
