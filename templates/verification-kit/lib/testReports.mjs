/**
 * Reading Playwright and Vitest JSON reports, shared by the tool that asserts a
 * floor (`assert-tests-executed`) and the one that keeps a record
 * (`record-test-results`), so the two agree on what a Playwright retry is. Only
 * the record reads a Vitest one.
 */
import { isAbsolute, join, relative, sep } from 'node:path'

export function isVitestReport(reportJson) {
  return typeof reportJson.numTotalTests === 'number' && Array.isArray(reportJson.testResults)
}

/**
 * Every test case in a Playwright report, with the spec and suite that hold it.
 * `titles` are the describe titles above the spec; the outermost suite is the
 * file itself and is left out.
 */
export function* playwrightCases(report) {
  function* walk(node, titles) {
    for (const spec of node.specs ?? []) {
      for (const testCase of spec.tests ?? []) yield { node, spec, testCase, titles }
    }
    for (const child of node.suites ?? []) yield* walk(child, [...titles, child.title ?? '?'])
  }
  for (const suite of report.suites ?? []) yield* walk(suite, [])
}

/*
 * A test that failed and passed on a retry. Playwright exits 0 for these and the
 * aggregate line reads "flaky: 1", which says a count and not a name. A run of
 * gorfed.net's suite sat in that state for weeks: green every time, and the
 * failing assertion only findable by reading `retry` fields by hand.
 *
 * A retry that *passed* is the narrow thing the exit code hides, not merely "an
 * attempt failed": Playwright marks a `test.fail()` case `expected` with a failed
 * attempt, so counting any failed attempt reports intermittency that does not
 * exist. Bugbot found that on nine consumer pull requests at once.
 *
 * The evidence is an earlier attempt that failed or timed out and a final one
 * that passed. `timedOut` matters as much as `failed`: without it the most
 * common intermittent shape there is stays hidden.
 */
export function passedOnRetry(testCase) {
  const status = testCase.status ?? 'unknown'
  const attempts = testCase.results ?? []
  const finalAttempt = attempts[attempts.length - 1]
  const failedEarlier = attempts
    .slice(0, -1)
    .some((attempt) => attempt.status === 'failed' || attempt.status === 'timedOut')
  if (status === 'flaky' || (failedEarlier && finalAttempt?.status === 'passed')) {
    return true
  }
  return false
}

const PLAYWRIGHT_STATUS = {
  expected: 'passed',
  passed: 'passed',
  flaky: 'passed',
  unexpected: 'failed',
  failed: 'failed',
  timedOut: 'failed',
  skipped: 'skipped',
}
const VITEST_STATUS = { passed: 'passed', failed: 'failed', skipped: 'skipped', pending: 'skipped', todo: 'skipped', disabled: 'skipped' }

/** A path as the repository names it. A runner's own directory would change the id from one machine to the next. */
function repoPath(path, root) {
  const rel = relative(root, path)
  if (rel.startsWith('..') || isAbsolute(rel)) return null
  return rel.split(sep).join('/')
}

/** A failure no test carries, kept as a row of its own so the run is not recorded as clean. */
const outsideTests = (file, title) => ({ file, project: '', title: `(${title})`, status: 'failed', attempts: 1, retried: false, ms: null })

const milliseconds = (value) => (Number.isFinite(value) ? Math.round(value) : null)

function playwrightTests(report, root) {
  const rootDir = report.config?.rootDir
  const tests = [...playwrightCases(report)].map(({ node, spec, testCase, titles }) => {
    const status = PLAYWRIGHT_STATUS[testCase.status]
    const specFile = spec.file ?? node.file
    if (!status || !specFile || !spec.title) {
      throw new Error(`a Playwright test has no file, title or known status (status "${testCase.status}")`)
    }
    // `spec.file` is relative to the config's test directory, so two packages can
    // share one. The directory is prefixed when it lies inside the repository.
    const file = (rootDir && repoPath(join(rootDir, specFile), root)) || specFile
    const attempts = testCase.results ?? []
    return {
      file,
      project: testCase.projectName ?? '',
      title: [...titles, spec.title].join(' › '),
      status,
      attempts: attempts.length || 1,
      retried: passedOnRetry(testCase),
      ms: milliseconds(attempts[attempts.length - 1]?.duration),
    }
  })
  // A load or global-setup error fails the run while no test in it failed.
  if (report.errors?.length) tests.push(outsideTests('(run)', 'an error outside any test'))
  return tests
}

function vitestTests(report, root) {
  const tests = []
  for (const result of report.testResults) {
    if (typeof result.name !== 'string' || !Array.isArray(result.assertionResults)) {
      throw new Error('a Vitest file entry has no name or no assertionResults')
    }
    const file = isAbsolute(result.name) ? repoPath(result.name, root) : result.name
    if (!file) {
      throw new Error(`a Vitest test file lies outside ${root}, so it has no stable name. Run from the checkout or set GITHUB_WORKSPACE.`)
    }
    // A file that cannot load, or whose setup hook throws, fails with no failed
    // test in it: its tests are absent or skipped.
    if (result.status === 'failed' && !result.assertionResults.some((assertion) => assertion.status === 'failed')) {
      tests.push(outsideTests(file, 'the file failed outside its tests'))
    }
    for (const assertion of result.assertionResults) {
      const status = VITEST_STATUS[assertion.status]
      if (!status || typeof assertion.title !== 'string') {
        throw new Error(`a Vitest test in ${file} has no title or a status this kit does not know ("${assertion.status}")`)
      }
      // Vitest reports no retry count. It does keep the errors of the attempts
      // that failed, so a pass that carries errors passed on a retry. Several
      // soft assertions in one attempt make `attempts` an upper bound.
      const errors = assertion.failureMessages?.length ?? 0
      const retried = status === 'passed' && errors > 0
      tests.push({
        file,
        project: '',
        title: [...(assertion.ancestorTitles ?? []), assertion.title].join(' › '),
        status,
        attempts: status === 'failed' && errors > 1 ? null : retried ? errors + 1 : 1,
        retried,
        ms: milliseconds(assertion.duration),
      })
    }
  }
  return tests
}

export const testId = ({ file, project, title }) => `${file}${project ? ` [${project}]` : ''} › ${title}`

/**
 * One row per test in a report of either format.
 *
 * @param {any} report  the parsed JSON
 * @param {string} root the checkout, which file names are made relative to
 * @returns {{id: string, status: 'passed'|'failed'|'skipped', attempts: number|null, retried: boolean, ms: number|null}[]}
 * @throws when the JSON is neither format, or a test in it cannot be read
 */
export function reportTests(report, root) {
  let tests
  if (report && isVitestReport(report)) tests = vitestTests(report, root)
  else if (report && Array.isArray(report.suites)) tests = playwrightTests(report, root)
  else throw new Error('neither a Playwright report (`suites`) nor a Vitest one (`testResults`)')
  return tests.map(({ file, project, title, ...rest }) => ({ id: testId({ file, project, title }), ...rest }))
}
