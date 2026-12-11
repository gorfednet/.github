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
 * What is flagged: on a `runs-on:` line, a variable or input (`vars.X`,
 * `inputs.x`, `env.X`, `github.event.inputs.x`) followed by `||` and a quoted
 * literal. A literal chosen by a condition is not a fallback and is not flagged:
 * `visibility == 'public' && '"ubuntu-latest"' || vars.HEAVY_RUNS_ON` picks a
 * hosted runner on purpose, for a public repository.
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

const TOOL = 'check-fail-closed'

function parseArgs(argv) {
  const args = { root: '.' }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--root' && argv[i + 1] !== undefined) {
      args.root = argv[i + 1]
      i += 1
    } else rejectUnknownArgument(TOOL, argv[i])
  }
  return args
}

const { root } = parseArgs(process.argv.slice(2))

const RUNS_ON = /^\s*(?:-\s*)?runs-on\s*:(.*)$/
const FALLBACK = /\b(?:vars|inputs|env|github\.event\.inputs)\.[\w-]+\s*\|\|\s*['"]/

function yamlFiles(dir) {
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return []
  }
  const found = []
  for (const name of entries) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) found.push(...yamlFiles(path))
    else if (/\.ya?ml$/.test(name)) found.push(path)
  }
  return found
}

const files = [
  ...yamlFiles(join(root, '.github', 'workflows')),
  ...yamlFiles(join(root, '.github', 'actions')),
]
if (files.length === 0) {
  console.error(
    `\n✗ ${TOOL}: no workflow or action files under ${root}/.github/, so this check proved nothing.\n`,
  )
  process.exit(2)
}

const problems = []
for (const file of files) {
  const lines = readFileSync(file, 'utf8').split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const runsOn = RUNS_ON.exec(lines[i])
    if (runsOn && FALLBACK.test(runsOn[1])) {
      problems.push({ file: relative(root, file), line: i + 1, text: runsOn[1].trim() })
    }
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
