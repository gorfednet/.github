#!/usr/bin/env node
/**
 * A runner choice that falls back to a hosted runner when its variable is unset.
 *
 * `runs-on: ${{ fromJSON(vars.HEAVY_RUNS_ON || '"ubuntu-latest"') }}` reads as
 * "run on the pool". It means "run on the pool, or on GitHub's paid runners if
 * nobody set the variable". MoonMan found 4 heavy jobs on hosted runners on
 * 6 October 2026 that way, and nobody had noticed (its incidents file,
 * 19 October). An unset setting picked a default, and the default was the
 * expensive one (assessment 2026-11-12, pattern 2, item C2).
 *
 * Fail closed means an unset variable stops the job. The shared workflows in
 * gorfednet/.github do it by resolving to a label no runner has, with the
 * reason as its text ("no pool for this repository - set HEAVY_RUNS_ON").
 *
 * What is flagged: a `runs-on:` value, on its line or in the block under it,
 * holding an expression that reads a variable or input (`vars.X`, `inputs.x`,
 * `env.X`, `github.event.inputs.x`) and has `||` followed by a quoted literal,
 * where the operand before that `||` compares nothing (`==`, `!=`). So
 * `vars.X || 'ubuntu-latest'`, `(vars.X) || '...'` and
 * `vars.X && fromJSON(vars.X) || '...'` are fallbacks. A literal chosen by a
 * condition is not: `visibility == 'public' && '"ubuntu-latest"' || vars.HEAVY_RUNS_ON`
 * picks a hosted runner on purpose, for a public repository. A YAML comment is
 * not read.
 *
 * Known limit: a runner chosen in a matrix or an earlier job's output and then
 * passed to `runs-on` is not traced.
 *
 * Usage:
 *   node verification-kit/bin/check-fail-closed.mjs [--root .]
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { rejectUnknownArgument } from '../lib/cliArgs.mjs'
import { isMain } from '../lib/isMain.mjs'

const TOOL = 'check-fail-closed'

const RUNS_ON = /^(\s*(?:-\s*)?)runs-on\s*:(.*)$/
const READS_SETTING = /\b(?:vars|inputs|env|github\.event\.inputs)\./
const OR_LITERAL = /\|\|\s*\(*\s*['"]/g

/** A YAML value without its trailing comment. A `#` inside `${{ }}` or quotes stays. */
export function stripComment(value) {
  let inExpr = false
  let quote = ''
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]
    if (quote) {
      if (ch === quote) quote = ''
    } else if (inExpr) {
      if (value.startsWith('}}', i)) inExpr = false
      else if (ch === "'" || ch === '"') quote = ch
    } else if (value.startsWith('${{', i)) inExpr = true
    else if (ch === "'" || ch === '"') quote = ch
    else if (ch === '#' && (i === 0 || /\s/.test(value[i - 1]))) return value.slice(0, i)
  }
  return value
}

/** True when an expression in the value falls back to a literal on an unset setting. */
export function fallsBack(value) {
  for (const [, expr] of value.matchAll(/\$\{\{([\s\S]*?)\}\}/g)) {
    if (!READS_SETTING.test(expr)) continue
    for (const match of expr.matchAll(OR_LITERAL)) {
      const before = expr.slice(0, match.index)
      const operand = before.slice(before.lastIndexOf('||') + 1)
      if (!/[=!]=/.test(operand)) return true
    }
  }
  return false
}

function parseArgs(argv) {
  const args = { root: '.' }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--root') {
      if (argv[i + 1] === undefined || argv[i + 1].trim() === '') {
        console.error(`${TOOL}: --root needs a value`)
        process.exit(2)
      }
      args.root = argv[i + 1]
      i += 1
    } else rejectUnknownArgument(TOOL, argv[i])
  }
  return args
}

function scanFailure(message) {
  console.error(`\n✗ ${TOOL}: ${message}\n`)
  process.exit(2)
}

function yamlFiles(dir) {
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return [] // no such directory: the caller fails closed when nothing at all is found
  }
  const found = []
  for (const name of entries) {
    const path = join(dir, name)
    let isDir
    try {
      isDir = statSync(path).isDirectory()
    } catch (error) {
      scanFailure(`could not read ${path}: ${error.message}\n  This is a failure to scan, not a clean scan.`)
    }
    if (isDir) found.push(...yamlFiles(path))
    else if (/\.ya?ml$/.test(name)) found.push(path)
  }
  return found
}

/** Each runs-on value in a workflow's text that falls back, with its line. */
export function fallbacks(text) {
  const lines = text.split('\n')
  const found = []
  for (let i = 0; i < lines.length; i += 1) {
    const runsOn = RUNS_ON.exec(lines[i])
    if (!runsOn) continue
    let value = stripComment(runsOn[2])
    if (value.trim() === '') {
      /* The block form: every following line indented deeper than the key. */
      const indent = runsOn[1].length
      for (let j = i + 1; j < lines.length; j += 1) {
        if (lines[j].trim() === '') continue
        if (lines[j].search(/\S/) <= indent) break
        value += ` ${stripComment(lines[j]).trim()}`
      }
    }
    if (fallsBack(value)) found.push({ line: i + 1, text: value.trim() })
  }
  return found
}

function main() {
  const { root } = parseArgs(process.argv.slice(2))
  const files = [
    ...yamlFiles(join(root, '.github', 'workflows')),
    ...yamlFiles(join(root, '.github', 'actions')),
  ]
  if (files.length === 0) {
    scanFailure(`no workflow or action files under ${root}/.github/, so this check proved nothing.`)
  }

  const problems = []
  for (const file of files) {
    for (const hit of fallbacks(readFileSync(file, 'utf8'))) {
      problems.push({ file: relative(root, file), ...hit })
    }
  }

  if (problems.length > 0) {
    console.error(`\n✗ ${TOOL}: ${problems.length} runner choice(s) fall back when a variable is unset:\n`)
    for (const { file, line, text } of problems) console.error(`  ${file}:${line}  runs-on: ${text}`)
    console.error(
      '\n  An unset variable must stop the job, not pick a runner. Use the shared workflows’\n' +
        '  form, which resolves to "no pool for this repository - set HEAVY_RUNS_ON".\n',
    )
    process.exit(1)
  }

  console.log(`✓ fail closed: ${files.length} workflow file(s) under ${root}/.github/ choose no runner by fallback`)
}

if (isMain(import.meta.url)) main()
