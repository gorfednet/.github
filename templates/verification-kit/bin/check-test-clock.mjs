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
 * cannot. It controls it when it fakes Date (`useFakeTimers` with Date among the
 * faked APIs, `setSystemTime`, node:test's `mock.timers.enable`, Playwright's
 * `clock.install`) or imports the repository's own clock helper, named with
 * `--helper`. It says why with a comment `clock: real <backlog-id>`, and the id
 * must name an entry in the backlog, so the waiver is a decision someone recorded.
 *
 * Comments and the text of quoted strings are not code. The record of why this
 * check exists has to be able to quote `Date.now()`, and a string that mentions
 * `useFakeTimers()` fakes nothing. A waiver counts only inside a comment.
 *
 * Known limits:
 * - Only a direct read in the test file is seen. PR 652's line called
 *   `filterHistoryByDays(points, days)`, whose default argument read `Date.now()`
 *   in source, so the test file held no clock read. That class needs the clock
 *   passed in, which a scan of the test file cannot prove.
 * - Control counts for the whole file. A block that calls `useRealTimers()` and
 *   then reads the clock, beside a block that fakes it, is not caught.
 * - A read that does not depend on the date (elapsed time, a unique name stamp)
 *   is flagged the same way. Pass a value in, or waive it with a backlog id.
 * - A regex literal holding a quote or a comment marker can confuse the scanner.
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
import { isMain } from '../lib/isMain.mjs'

const TOOL = 'check-test-clock'

/*
 * What counts as a test file: the `.test.` and `.spec.` names every runner in
 * the fleet uses (Vitest, node:test, Playwright, Jest), in JavaScript or
 * TypeScript.
 */
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/

/*
 * A read of the current time. `Date.UTC(...)`, `Date.parse(...)` and
 * `new Date(NOW)` are not reads: each builds a date from a value the test owns.
 * The lookbehind keeps `fakeDate.now()` and `x.Date()` out.
 */
const CLOCK_READS = [
  { name: 'Date.now()', re: /(?<![\w$.])Date\s*\.\s*now\s*\(/g },
  { name: 'new Date()', re: /\bnew\s+Date\b\s*(?:\(\s*\)|(?![\s(]))/g },
  { name: 'Date()', re: /(?<!\bnew\s+)(?<![\w$.])Date\s*\(\s*\)/g },
  { name: 'Temporal.Now', re: /\bTemporal\s*\.\s*Now\b/g },
  { name: 'dayjs() or moment() with no argument', re: /(?<![\w$.])(?:dayjs|moment)\s*\(\s*\)/g },
]

/* A file that does any of these sets the clock rather than reading it. */
const CLOCK_CONTROL = [
  /\bsetSystemTime\s*\(/,
  /\bmock\s*\.\s*timers\s*\.\s*enable\s*\(/,
  /\bclock\s*\.\s*(?:install|setFixedTime|setSystemTime)\s*\(/,
]
const FAKE_TIMERS = /\buseFakeTimers\s*\(/

const WAIVER = /clock:\s*real\s+([a-z0-9][a-z0-9._-]*[a-z0-9])/i

/* The kit's own tests hold these strings as fixtures (see check-machine-paths). */
const KIT_PATH = /(?:^|\/)verification-kit\//

/**
 * Split JavaScript or TypeScript into what runs and what is prose.
 * Returns `code` with comments blanked (strings kept, for import specifiers),
 * `bare` with comments and string text blanked (template `${}` stays code), and
 * the comment text. Newlines survive everywhere, so an index maps to a line.
 */
export function scan(text) {
  let code = ''
  let bare = ''
  let comments = ''
  const stack = [] // open template literals, each with its `${` depth
  let i = 0
  const put = (ch, keepInCode, keepInBare) => {
    const blank = ch === '\n' ? '\n' : ' '
    code += keepInCode ? ch : blank
    bare += keepInBare ? ch : blank
  }
  let state = 'code'
  let quote = ''
  while (i < text.length) {
    const ch = text[i]
    const two = text.slice(i, i + 2)
    if (state === 'code') {
      if (two === '//') {
        const end = text.indexOf('\n', i)
        const stop = end === -1 ? text.length : end
        comments += text.slice(i, stop) + '\n'
        for (; i < stop; i += 1) put(text[i], false, false)
        continue
      }
      if (two === '/*') {
        const end = text.indexOf('*/', i + 2)
        const stop = end === -1 ? text.length : end + 2
        comments += text.slice(i, stop) + '\n'
        for (; i < stop; i += 1) put(text[i], false, false)
        continue
      }
      if (ch === "'" || ch === '"') {
        state = 'string'
        quote = ch
        put(ch, true, true)
      } else if (ch === '`') {
        state = 'template'
        put(ch, true, true)
      } else if (ch === '{' && stack.length > 0) {
        stack[stack.length - 1] += 1
        put(ch, true, true)
      } else if (ch === '}' && stack.length > 0) {
        stack[stack.length - 1] -= 1
        put(ch, true, true)
        if (stack[stack.length - 1] === 0) {
          stack.pop()
          state = 'template'
        }
      } else put(ch, true, true)
      i += 1
      continue
    }
    if (ch === '\\') {
      put(ch, true, false)
      if (i + 1 < text.length) put(text[i + 1], true, false)
      i += 2
      continue
    }
    if (state === 'string') {
      if (ch === quote || ch === '\n') {
        state = 'code'
        put(ch, true, true)
      } else put(ch, true, false)
      i += 1
      continue
    }
    // template
    if (ch === '`') {
      state = 'code'
      put(ch, true, true)
      i += 1
    } else if (two === '${') {
      stack.push(1)
      state = 'code'
      put('$', true, true)
      put('{', true, true)
      i += 2
    } else {
      put(ch, true, false)
      i += 1
    }
  }
  return { code, bare, comments }
}

/** True when the file fakes Date for the test, false when it only reads it. */
export function controlsClock(code, bare) {
  if (CLOCK_CONTROL.some((re) => re.test(bare))) return true
  if (!FAKE_TIMERS.test(bare)) return false
  /*
   * A partial fake leaves Date real: `useFakeTimers({ toFake: ['setTimeout'] })`
   * or Jest's `doNotFake: ['Date']`. The option values are strings, so they are
   * read from `code`.
   */
  for (const match of code.matchAll(/\btoFake\s*:\s*\[([^\]]*)\]/g)) {
    if (!/['"`]Date['"`]/.test(match[1])) return false
  }
  for (const match of code.matchAll(/\bdoNotFake\s*:\s*\[([^\]]*)\]/g)) {
    if (/['"`]Date['"`]/.test(match[1])) return false
  }
  return true
}

function importsHelper(code, helper) {
  const escaped = helper.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const quoted = `['"\`][^'"\`\\n]*${escaped}[^'"\`\\n]*['"\`]`
  return new RegExp(`(?:\\bfrom\\s*|\\bimport\\s*\\(?\\s*|\\brequire\\s*\\(\\s*)${quoted}`).test(code)
}

/** Each clock read in `bare`, with its 1-based line. */
export function clockReads(bare) {
  const reads = []
  for (const { name, re } of CLOCK_READS) {
    for (const match of bare.matchAll(re)) {
      const line = bare.slice(0, match.index).split('\n').length
      reads.push({ line, name })
    }
  }
  return reads.sort((a, b) => a.line - b.line)
}

function parseArgs(argv) {
  const args = { root: '.', helpers: [], backlog: 'docs/backlog.json' }
  for (let i = 0; i < argv.length; i += 1) {
    const next = () => {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--') || value.trim() === '') {
        console.error(`${TOOL}: ${argv[i]} needs a non-empty value`)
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

function fail(message) {
  console.error(`\n✗ ${TOOL}: ${message}\n`)
  process.exit(2)
}

function main() {
  const { root, helpers, backlog } = parseArgs(process.argv.slice(2))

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
  const backlogHas = (id) => {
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
    const { code, bare, comments } = scan(text)
    const reads = clockReads(bare)
    if (reads.length === 0) continue
    if (controlsClock(code, bare)) continue
    if (helpers.some((helper) => importsHelper(code, helper))) continue
    const waiver = WAIVER.exec(comments)
    if (waiver && backlogHas(waiver[1])) continue
    problems.push({ file, reads, waiver: waiver?.[1] })
  }

  if (problems.length > 0) {
    console.error(`\n✗ ${TOOL}: ${problems.length} test file(s) read the wall clock:\n`)
    for (const { file, reads, waiver } of problems) {
      for (const { line, name } of reads) console.error(`  ${file}:${line}  ${name}`)
      if (waiver) console.error(`    "clock: real ${waiver}" names no entry in ${backlog}`)
      console.error('')
    }
    console.error(
      '  A test that reads today’s date fails on a date, not a defect.\n' +
        '  Pass the test’s own fixed time instead, or fake Date' +
        (helpers.length > 0 ? ` or use the clock helper (${helpers.join(', ')})` : '') +
        '.\n  If the test must see the real clock, add a comment "clock: real <backlog-id>".\n',
    )
    process.exit(1)
  }

  console.log(`✓ test clock: ${tests.length} test file(s) under ${root}/ control the clock or do not read it`)
}

if (isMain(import.meta.url)) main()
