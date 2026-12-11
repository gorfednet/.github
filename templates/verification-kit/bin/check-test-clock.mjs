#!/usr/bin/env node
/**
 * A test that reads today's date.
 *
 * About 6 incidents in the fleet came from a test reading the wall clock with no
 * fake timers and no fixture clock (assessment 2026-11-12, pattern 5, item C2).
 * MoonMan's `heal-drift` went red on main with no code change. BinderCurve's
 * `welcomeFixtures` test built its history at a fixed `NOW` and then cut a window
 * at the real date, so it failed once the calendar passed mid-November (PR 652).
 * A date inside a pull request gate fails on something the pull request cannot
 * change (verification rule 5).
 *
 * The rule: a test file that reads the clock either controls it or says why it
 * cannot. It controls it when it uses a fake-timer API (`useFakeTimers`,
 * `setSystemTime`, node:test's `mock.timers`, Playwright's `page.clock`) or
 * imports the repository's own clock helper, named with `--helper`. It says why
 * with a comment `clock: real <backlog-id>`, and the id must name an entry in the
 * backlog, so the waiver is a decision someone recorded.
 *
 * Known limit: only a direct read in the test file is seen. PR 652's line called
 * `filterHistoryByDays(points, days)`, whose default argument read `Date.now()`
 * in source, so the test file itself held no clock read. That class needs the
 * clock passed in explicitly, which a grep of the test file cannot prove.
 *
 * A comment line is not a read: the record of why this check exists has to be
 * able to quote `Date.now()`.
 *
 * Usage:
 *   node verification-kit/bin/check-test-clock.mjs
 *     [--root .]
 *     [--helper <import specifier substring>]   repeatable
 *     [--backlog docs/backlog.json]             relative to --root
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { rejectUnknownArgument } from '../lib/cliArgs.mjs'

const TOOL = 'check-test-clock'

function parseArgs(argv) {
  const args = { root: '.', helpers: [], backlog: 'docs/backlog.json' }
  for (let i = 0; i < argv.length; i += 1) {
    const next = () => {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) {
        console.error(`${TOOL}: ${argv[i]} needs a value`)
        process.exit(2)
      }
      i += 1
      return value
    }
    if (argv[i] === '--root') args.root = next()
    else if (argv[i] === '--helper') args.helpers.push(next())
    else if (argv[i] === '--backlog') args.backlog = next()
    else rejectUnknownArgument(TOOL, argv[i])
  }
  return args
}

const { root, helpers, backlog } = parseArgs(process.argv.slice(2))

/*
 * What counts as a test file: the `.test.` and `.spec.` names every runner in
 * the fleet uses (Vitest, node:test, Playwright, Jest), in JavaScript or
 * TypeScript.
 */
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/

/*
 * A read of the current time. `Date.UTC(...)`, `Date.parse(...)` and
 * `new Date(NOW)` are not reads: each builds a date from a value the test owns.
 * The word boundary keeps `fakeDate.now()` out.
 */
const CLOCK_READS = [
  { name: 'Date.now()', re: /(?<![\w$.])Date\.now\s*\(/ },
  { name: 'new Date()', re: /\bnew\s+Date\s*\(\s*\)/ },
  { name: 'new Date with no arguments', re: /\bnew\s+Date\s*(?:;|$|\)|,)/ },
  { name: 'Temporal.Now', re: /\bTemporal\.Now\b/ },
]

/* A file that does any of these sets the clock rather than reading it. */
const CLOCK_CONTROL = [
  /\buseFakeTimers\s*\(/,
  /\bsetSystemTime\s*\(/,
  /\bmock\.timers\.enable\s*\(/,
  /\bclock\.(?:install|setFixedTime|setSystemTime)\s*\(/,
]

const COMMENT_START = /^\s*(?:\/\/|\*|\/\*)/
const WAIVER = /clock:\s*real\s+([a-z0-9][a-z0-9._-]*[a-z0-9])/i

/* The kit's own tests hold these strings as fixtures (see check-machine-paths). */
const KIT_PATH = /(?:^|\/)verification-kit\//

function fail(message) {
  console.error(`\n\u2717 ${TOOL}: ${message}\n`)
  process.exit(2)
}

let files
try {
  const out = execFileSync('git', ['-C', root, 'ls-files', '-z'], {
    encoding: 'buffer',
    maxBuffer: 64 * 1024 * 1024,
  })
  files = out.toString('utf8').split('\0').filter(Boolean)
} catch (error) {
  fail(`could not list tracked files under ${root}/: ${error.message}\n  This is a failure to scan, not a clean scan.`)
}

const tests = files.filter((file) => TEST_FILE.test(file) && !KIT_PATH.test(file))
if (tests.length === 0) {
  fail(`${root}/ has no tracked *.test.* or *.spec.* files, so this check proved nothing.`)
}

/* Read lazily: a repository with no waiver needs no backlog. */
let backlogIds
function backlogHas(id) {
  if (backlogIds === undefined) {
    try {
      const doc = JSON.parse(readFileSync(join(root, backlog), 'utf8'))
      backlogIds = new Set((doc.entries ?? []).map((entry) => entry.id))
    } catch (error) {
      backlogIds = null
      console.error(`${TOOL}: could not read ${backlog} (${error.message}), so no waiver can be checked`)
    }
  }
  return backlogIds !== null && backlogIds.has(id)
}

const problems = []
for (const file of tests) {
  let text
  try {
    text = readFileSync(join(root, file), 'utf8')
  } catch {
    continue // deleted from the worktree but still in the index
  }
  const lines = text.split('\n')
  const reads = []
  for (let i = 0; i < lines.length; i += 1) {
    if (COMMENT_START.test(lines[i])) continue
    const hit = CLOCK_READS.find((read) => read.re.test(lines[i]))
    if (hit) reads.push({ line: i + 1, name: hit.name })
  }
  if (reads.length === 0) continue

  const code = lines.filter((line) => !COMMENT_START.test(line)).join('\n')
  if (CLOCK_CONTROL.some((re) => re.test(code))) continue
  if (helpers.some((helper) => importsHelper(code, helper))) continue

  const waiver = WAIVER.exec(text)
  if (waiver && backlogHas(waiver[1])) continue
  problems.push({ file, reads, waiver: waiver?.[1] })
}

function importsHelper(code, helper) {
  const quoted = `['"\`][^'"\`]*${helper.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^'"\`]*['"\`]`
  return new RegExp(`(?:\\bfrom\\s*|\\bimport\\s*\\(?\\s*|\\brequire\\s*\\(\\s*)${quoted}`).test(code)
}

if (problems.length > 0) {
  console.error(`\n\u2717 ${TOOL}: ${problems.length} test file(s) read the wall clock:\n`)
  for (const { file, reads, waiver } of problems) {
    for (const { line, name } of reads) console.error(`  ${file}:${line}  ${name}`)
    if (waiver) console.error(`    "clock: real ${waiver}" names no entry in ${backlog}`)
    console.error('')
  }
  console.error(
    '  A test that reads today\u2019s date fails on a date, not a defect.\n' +
      '  Pass the test\u2019s own fixed time instead, or use fake timers' +
      (helpers.length > 0 ? ` or the clock helper (${helpers.join(', ')})` : '') +
      '.\n  If the test must see the real clock, add a comment "clock: real <backlog-id>".\n',
  )
  process.exit(1)
}

console.log(`\u2713 test clock: ${tests.length} test file(s) under ${root}/ control the clock or do not read it`)
