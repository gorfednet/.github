#!/usr/bin/env node
/**
 * Keep one job's test results: every test by name, how it ended, how many
 * attempts it took and how long it ran. `report-test-history` reads a month of
 * these, which is what can say "this test never fails".
 *
 * Usage:
 *   node .../record-test-results.mjs --report <json> [--report <json>...] --out <file>
 *                                    [--label <job label>]
 *
 * Accepts Playwright JSON (`suites`) and Vitest JSON (`testResults`). The label
 * defaults to GITHUB_JOB; give each matrix shard its own. A report it cannot
 * read exits 1 and writes nothing.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { rejectUnknownArgument } from '../lib/cliArgs.mjs'
import { reportTests } from '../lib/testReports.mjs'

const TOOL = 'record-test-results'

function fail(message) {
  console.error(`✗ ${TOOL}: ${message}`)
  process.exit(1)
}

const args = { reports: [], out: '', label: '' }
const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i += 2) {
  const [flag, value] = [argv[i], argv[i + 1]]
  if (!['--report', '--out', '--label'].includes(flag)) rejectUnknownArgument(TOOL, flag)
  if (value === undefined || value.startsWith('--')) fail(`${flag} needs a value`)
  if (flag === '--report') args.reports.push(value)
  else args[flag.slice(2)] = value
}
if (args.reports.length === 0 || !args.out) fail('--report <json> and --out <file> are required')

// A runner that keeps its workspace must not upload an earlier run's record.
rmSync(args.out, { force: true })

const env = process.env
const runId = Number(env.GITHUB_RUN_ID)
const attempt = Number(env.GITHUB_RUN_ATTEMPT)
const label = args.label || env.GITHUB_JOB
if (!Number.isInteger(runId) || runId < 1 || !Number.isInteger(attempt) || attempt < 1 || !label) {
  fail('GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT and a job label (--label or GITHUB_JOB) are required: without them a rerun would be counted twice')
}

const root = env.GITHUB_WORKSPACE || process.cwd()
const tests = []
for (const path of args.reports) {
  try {
    tests.push(...reportTests(JSON.parse(readFileSync(path, 'utf8')), root))
  } catch (cause) {
    fail(`cannot read the report at ${path}: ${cause.message}`)
  }
}

// On a pull request GITHUB_SHA is the merge commit, which is what was tested.
const record = {
  v: 1,
  commit: env.GITHUB_SHA ?? '',
  runId,
  attempt,
  label,
  branch: env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME || '',
  event: env.GITHUB_EVENT_NAME ?? '',
  time: new Date().toISOString(),
  tests,
}
// Written beside and renamed, so a killed job leaves no half a record to upload.
mkdirSync(dirname(args.out), { recursive: true })
writeFileSync(`${args.out}.part`, `${JSON.stringify(record)}\n`, 'utf8')
renameSync(`${args.out}.part`, args.out)
console.log(`✓ ${TOOL}: ${tests.length} test(s) from ${args.reports.length} report(s) in ${args.out}`)
