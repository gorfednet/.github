/**
 * The node:test reporter bin/run-node-tests.mjs gives each test file. It adds to the file its own URL names (?report=): a
 * line when node:test is first used, one for each failure as it happens, and one with the counts when the run ends.
 *
 *   {"pid":71,"main":true,"tests":true}
 *   {"pid":71,"main":true,"failure":true}
 *   {"pid":71,"main":true,"executed":3,"skipped":1,"failed":1}
 *
 * The first is written as this file loads, ahead of any test: one that blocks the process would hold it back. A failure
 * is written as it happens, because a child that exits early or is stopped never gets to its counts.
 *
 * Added, not written to the reporter's destination: a worker and a forked child inherit the reporter flags, and node opens
 * a destination once for each, so one's counts would be written over another's and a failure in it lost.
 *
 * Executed is a test that passed and was neither skipped nor todo. A describe isn't a test, but two kinds count, because
 * neither Node's own totals nor its exit code show them: one that fails by itself (its hook failed, or its body threw) is
 * a failure, and a skipped one is a skip, since the tests inside it are never reported. A todo that fails is a failure.
 */
import { openSync, writeSync } from 'node:fs'
import { isMainThread } from 'node:worker_threads'

// Taken before the test file loads, which may stub any of them and not put it back.
const [write, pid] = [writeSync, process.pid]
const report = openSync(new URL(import.meta.url).searchParams.get('report'), 'a')
const add = line => write(report, `${JSON.stringify({ pid, main: isMainThread, ...line })}\n`)
add({ tests: true })

export default async function* counts(source) {
  const n = { executed: 0, skipped: 0, failed: 0 }
  for await (const { type, data } of source) {
    if (type !== 'test:pass' && type !== 'test:fail') continue
    const suite = data.details?.type === 'suite'
    // Red only because of a test in it, and that test is counted where it failed.
    if (suite && data.details.error?.failureType === 'subtestsFailed') continue
    if (type === 'test:fail') {
      n.failed += 1
      add({ failure: true })
    } else if (data.skip !== undefined || data.todo !== undefined) n.skipped += 1
    else if (!suite) n.executed += 1
  }
  add(n)
  yield '' // nothing for the destination node insists on
}
