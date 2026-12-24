/**
 * The node:test reporter bin/run-node-tests.mjs gives each test file: one line of counts, added to the file its own URL
 * names (?report=) when the run ends.
 *
 *   {"pid":71,"main":true,"executed":3,"skipped":1,"failed":0}
 *
 * Added, not written to the reporter's destination: a worker and a forked child inherit the reporter flags, and node opens
 * a destination once for each, so one's counts would be written over another's and a failure in it lost.
 *
 * Executed is a test that passed and was neither skipped nor todo. A describe isn't a test, but two kinds count, because
 * neither Node's own totals nor its exit code show them: one that fails by itself (its hook failed, or its body threw) is
 * a failure, and a skipped one is a skip, since the tests inside it are never reported. A todo that fails is a failure.
 */
import { appendFileSync } from 'node:fs'
import { isMainThread } from 'node:worker_threads'

const report = new URL(import.meta.url).searchParams.get('report')

export default async function* counts(source) {
  const n = { executed: 0, skipped: 0, failed: 0 }
  for await (const { type, data } of source) {
    if (type !== 'test:pass' && type !== 'test:fail') continue
    const suite = data.details?.type === 'suite'
    // Red only because of a test in it, and that test is counted where it failed.
    if (suite && data.details.error?.failureType === 'subtestsFailed') continue
    if (type === 'test:fail') n.failed += 1
    else if (data.skip !== undefined || data.todo !== undefined) n.skipped += 1
    else if (!suite) n.executed += 1
  }
  appendFileSync(report, `${JSON.stringify({ pid: process.pid, main: isMainThread, ...n })}\n`)
  yield ''
}
