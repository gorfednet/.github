/**
 * The node:test reporter bin/run-node-tests.mjs gives each test file: one line of counts, written when the run ends.
 *
 *   {"executed":3,"skipped":1,"failed":0}
 *
 * Executed is a test that passed and was neither skipped nor todo. A describe isn't a test, but two kinds count, because
 * neither Node's own totals nor its exit code show them: one that fails by itself (its hook failed, or its body threw) is
 * a failure, and a skipped one is a skip, since the tests inside it are never reported.
 */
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
  yield `${JSON.stringify(n)}\n`
}
