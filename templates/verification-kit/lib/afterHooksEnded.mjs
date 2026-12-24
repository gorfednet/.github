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
import { writeFileSync } from 'node:fs'
import { after } from 'node:test'

const mark = process.env.RUN_NODE_TESTS_MARK
if (mark) {
  // For this process only. A worker loads this file too and must not write the mark. A forked child must not open the
  // report its parent is writing: fork() hands on execArgv, and the runner put its own flags first.
  delete process.env.RUN_NODE_TESTS_MARK
  process.execArgv.splice(0, Number(process.env.RUN_NODE_TESTS_FLAGS))
  delete process.env.RUN_NODE_TESTS_FLAGS
  // Made outside every hook: `after` called straight from a hook would add to that hook, not to the file.
  const outside = new AsyncResource('after-hooks-ended')
  after(() => outside.runInAsyncScope(() => after(() => writeFileSync(mark, ''))))
}
