/**
 * Loaded by bin/run-node-tests.mjs ahead of each test file: writes the file RUN_NODE_TESTS_MARK names once every top-level
 * `after` hook has ended. When one never settles, Node 22 and 24 exit 0 with no failed test and no line in the report, so
 * the runner takes a missing file for that.
 *
 * Hooks run in the order they were added, and one added while they run goes to the end. This is the first added, and it
 * adds the one that writes: that one is last, behind each hook the test file added while loading.
 *
 * Known gap: a hook added once these have started, below a late top-level `await` or from a timer, can be missed.
 */
import { AsyncResource } from 'node:async_hooks'
import { openSync } from 'node:fs'
import { after } from 'node:test'

const mark = process.env.RUN_NODE_TESTS_MARK
// Taken before the test file loads, which may stub it and not put it back.
const open = openSync
if (mark) {
  // For this process only. A worker and a forked child load this file too: one must not vouch for its parent, and a hook
  // added in one that holds no test would print a report of its own.
  delete process.env.RUN_NODE_TESTS_MARK
  // Made outside every hook: `after` called straight from a hook would add to that hook, not to the file.
  const outside = new AsyncResource('after-hooks-ended')
  after(() => outside.runInAsyncScope(() => after(() => open(mark, 'w'))))
}
