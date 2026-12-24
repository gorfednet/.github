// Loaded by scripts/ci-tool-tests.sh ahead of a test file (plan row 1.695): writes the file AFTER_HOOKS_ENDED names once
// every top-level `after` hook has ended. When one never settles, Node ends with exit code 0, no failed test and no line in
// the report, so the script takes a missing file for that.
//
// Hooks run in the order they were added, and one added while they run goes to the end. This is the first added, and it
// adds the one that writes: that one is last, behind each hook the test file added while loading.
import { AsyncResource } from 'node:async_hooks'
import { writeFileSync } from 'node:fs'
import { after } from 'node:test'

const mark = process.env.AFTER_HOOKS_ENDED
// Gone before the tests start: a forked child or a worker loads this file too, and must neither write the mark nor open
// the report.
delete process.env.AFTER_HOOKS_ENDED

if (mark) {
  // Made outside every hook. `after` called straight from a hook would add to that hook, not to the file.
  const outside = new AsyncResource('after-hooks-ended')
  after(() => outside.runInAsyncScope(() => after(() => writeFileSync(mark, ''))))
}
