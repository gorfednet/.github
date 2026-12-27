#!/usr/bin/env node
/**
 * Rules drift guard (plan of record row 5.4).
 *
 * The rules, skills, agent briefs and memory indexes this repository carries
 * are copied into sessions and other repositories, so a retired tool or a
 * model that left the roster, once written into one of them, keeps getting
 * obeyed. This fails on:
 *
 *   - retired terms: Cursor (and `.cursor/`), Bugbot, coordinator sessions;
 *   - model names outside the current roster: Haiku 5.5, Sonnet 5.6, Opus 5.6,
 *     Fable 5.2. A bare family name ("Sonnet builder") is a tier and passes;
 *     a versioned one must match the roster's version where the roster gives
 *     one. Older Claude generations and other vendors' models fail.
 *
 * Historical mentions pass only through the allowlists below, each entry with
 * its reason:
 *
 *   - ARCHIVES: dated archive files (a file name that starts with YYYY-MM-DD),
 *     which record what was true on that day and are not edited afterwards;
 *   - a retirement statement: a list of retired terms joined to "retired" and
 *     a date, either way round ("Cursor and Bugbot were retired on
 *     2026-10-16", "the owner retired Cursor on 2026-10-16"). Only the
 *     statement itself is excused. The rest of the line is checked, so
 *     "Bugbot retired 2026-10-16, so ask the coordinator session" still
 *     fails, and an off-roster model never passes;
 *   - LINES: exact line fragments in a named file. Only the fragment is
 *     excused; a retired term or a model elsewhere on the line still fails.
 *
 * Fails closed. Each of these exits 1: no files in scope, or only excused
 * archives; a named file missing; an allowlist entry without a reason; a LINES
 * entry that matches no line in its file; an ARCHIVES pattern that matches no
 * file in scope. An allowlist entry that excuses nothing is how an allowlist
 * grows wide. (The retirement-clause rule is a pattern, not an entry, and is
 * not checked for use.)
 *
 * Two profiles. `github` (the default, run by this repository's CI) reads what
 * .github still carries. `ops` reads the reviewed copy of `~/.claude`, Desk's
 * brief and the handoffs, which plan row 1.30 moved to gorfednet/ops `control/`.
 * Ops has no CI, so the weekly lessons run checks it by hand:
 * `node scripts/check-rules-drift.mjs --profile ops --root <ops clone>`.
 *
 * Usage: node scripts/check-rules-drift.mjs [--root <dir>] [--profile github|ops]
 * Exit:  0 clean, 1 drift or a fail-closed error.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isMain } from './lib/isMain.mjs'

/** What this repository carries, by kind. Named paths must exist; globs match the git index. */
export const SCOPE = {
  rules: [
    'docs/verification-rules.md',
    'docs/content-guidelines.md',
    'docs/programme-template.md',
    'REVIEW.md',
    'templates/CLAUDE.snippet.md',
    'templates/handoff.md',
    'glob:**/CLAUDE.md',
    'glob:**/AGENTS.md',
    'glob:**/rules/*.md',
  ],
  skills: ['glob:**/SKILL.md', 'glob:**/skills/**/*.md'],
  agents: ['glob:**/agents/*.md'],
  memory: ['glob:**/MEMORY.md'],
}

/** gorfednet/ops `control/`: the `~/.claude` copy, Desk's brief and .github's handoffs (plan row 1.30). */
export const OPS_SCOPE = {
  rules: ['control/claude-home/CLAUDE.md', 'glob:control/claude-home/rules/*.md'],
  skills: ['glob:control/claude-home/skills/**/*.md'],
  agents: ['control/desk/brief.md', 'glob:control/claude-home/agents/*.md'],
  memory: ['glob:control/handoff/*.md'],
}

/**
 * The current model roster, the versions the fleet's sessions run (Opus and
 * Sonnet 5.6 since 2026-12-21). A versioned mention must say the roster's
 * version. A bare family name is a tier and always passes. `null` would mean "any
 * version", which is how a Sonnet 3.5 instruction would get through.
 */
export const ROSTER = { Haiku: '5.5', Sonnet: '5.6', Opus: '5.6', Fable: '5.2' }

/** .github keeps no dated archives in scope since its handoffs moved to ops. */
export const ARCHIVES = []

export const OPS_ARCHIVES = [
  {
    pattern: /^control\/handoff\/\d{4}-\d{2}-\d{2}-[^/]+\.md$/,
    reason: 'Dated session handoffs: a record of that day, written once and not maintained.',
  },
]

const TERM = '(?:`?\\.cursor/?`?|Cursor(?: Bugbot)?|Bugbot|coordinator sessions?|coordinators?)'
// One term, or a list that ends "... and X" ("Cursor, Bugbot and coordinator
// sessions"). A bare comma never joins terms, so in "send it to the
// coordinator, Bugbot was retired on ..." the coordinator stays outside the
// statement and is still reported.
const TERMS = `${TERM}(?:(?:\\s*,\\s*${TERM})*\\s*,?\\s+and\\s+${TERM})?`
const DATE = '\\d{4}-\\d{2}-\\d{2}'
export const RETIREMENT_LINE = {
  pattern: new RegExp(
    `(?<![\\w.])${TERMS}\\s+(?:(?:was|were|is|are|has been|have been)\\s+)?retired(?:\\s+on)?\\s+${DATE}` +
      `|\\bretired\\s+(?:the\\s+)?${TERMS}\\s+(?:on\\s+)?${DATE}`,
    'gi',
  ),
  reason: 'A statement that names what was retired and when is the record of the retirement, not a use of the term.',
}

export const LINES = [
  {
    file: 'docs/verification-rules.md',
    text: 'repositories before Bugbot said so on all nine at once',
    reason: 'Incident history behind a rule: who found the flake-detector miss, at the time.',
  },
  {
    file: 'docs/verification-rules.md',
    text: 'showed one Bugbot line and looked ready to merge',
    reason: 'Incident history behind assert-checks-started: what the checks panel showed then.',
  },
  {
    file: 'docs/verification-rules.md',
    text: '`.cursor/projects/` path whose workspace has since been renamed',
    reason: "Incident history: a path in denseware.com's hero builder, quoted as the defect.",
  },
]

const RETIRED = [
  { name: 'Cursor', pattern: /\bCursor\b|\.cursor(?:rules)?\b/ },
  { name: 'Bugbot', pattern: /bugbot/i },
  { name: 'coordinator sessions', pattern: /\bcoordinators?\b/i },
]

const FAMILY = /\b(Haiku|Sonnet|Opus|Fable)(?:[ -](\d+(?:\.\d+)?))?\b/g
const MODEL_ID = /\bclaude-([a-z]+)-(\d+)(?:-(\d{1,2})\b)?/g
const OLD_STYLE = /\bClaude (\d+(?:\.\d+)?) (Haiku|Sonnet|Opus|Fable)\b/g
const BARE_GENERATION = /\bClaude (Instant|\d+(?:\.\d+)?)(?!\.?\d)\b(?! (?:Haiku|Sonnet|Opus|Fable)\b)/g
const LEGACY_ID = /\bclaude-(?:instant|\d)(?:[-.]\w+)*/g
const OTHER_VENDOR = /\b(?:GPT-?\d[\w.-]*|ChatGPT|Gemini(?: [\d.]+\w*)?|Llama ?\d[\w.]*)/gi

function capitalize(word) {
  return word.charAt(0).toUpperCase() + word.slice(1)
}

function rosterVerdict(family, version) {
  if (!(family in ROSTER)) return `${family} is not a roster family`
  const pinned = ROSTER[family]
  if (version === undefined || pinned === null || version === pinned) return null
  return `the roster has ${family} ${pinned}`
}

/**
 * Every drift finding on one line. With `excuseRetirements`, the text of each
 * retirement statement is cut out before retired terms are looked for, so only
 * the statement is excused and the rest of the line is still read.
 */
export function lineFindings(line, { excuseRetirements = false } = {}) {
  const text = excuseRetirements ? line.replace(RETIREMENT_LINE.pattern, ' ') : line
  const found = RETIRED.filter((term) => term.pattern.test(text)).map((term) => `retired term (${term.name})`)
  for (const [, family, version] of line.matchAll(FAMILY)) {
    const why = rosterVerdict(family, version)
    if (why) found.push(`model ${family} ${version} outside the roster: ${why}`)
  }
  for (const [match, word, major, minor] of line.matchAll(MODEL_ID)) {
    if (word === 'code' || word === 'review') continue
    const family = capitalize(word)
    const version = minor === undefined ? major : `${major}.${minor}`
    const why = rosterVerdict(family, version)
    if (why) found.push(`model id ${match} outside the roster: ${why}`)
  }
  for (const [match, version, family] of line.matchAll(OLD_STYLE)) {
    const why = rosterVerdict(family, version)
    if (why) found.push(`model ${match} outside the roster: ${why}`)
  }
  // "Claude 2.1", "Claude Instant": a generation with no family. It is on the
  // roster only if its version is one the roster pins for some family.
  const rosterVersions = new Set(Object.values(ROSTER))
  for (const [match, version] of line.matchAll(BARE_GENERATION)) {
    if (!rosterVersions.has(version)) found.push(`model ${match} outside the roster`)
  }
  for (const [match] of line.matchAll(LEGACY_ID)) found.push(`model id ${match} outside the roster`)
  for (const [match] of line.matchAll(OTHER_VENDOR)) found.push(`model ${match} outside the roster`)
  return found
}

function globToRegExp(glob) {
  let out = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*' && glob[i + 1] === '*' && glob[i + 2] === '/') {
      out += '(?:.*/)?'
      i += 2
    } else if (c === '*' && glob[i + 1] === '*') {
      out += '.*'
      i += 1
    } else if (c === '*') out += '[^/]*'
    else out += c.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${out}$`)
}

/** The files in scope, and the fail-closed errors met while resolving them. */
export function resolveScope(root, tracked, scope = SCOPE, archives = ARCHIVES) {
  const files = new Set()
  const errors = []
  for (const [kind, entries] of Object.entries(scope)) {
    for (const entry of entries) {
      if (entry.startsWith('glob:')) {
        const re = globToRegExp(entry.slice(5))
        for (const path of tracked) if (re.test(path)) files.add(path)
      } else if (!tracked.includes(entry) || !existsSync(join(root, entry))) {
        errors.push(`${kind}: ${entry} is named in scope but is not a tracked file`)
      } else files.add(entry)
    }
  }
  if (files.size === 0) errors.push('no files in scope: the guard would pass having read nothing')
  else if ([...files].every((f) => archives.some((a) => a.pattern.test(f)))) {
    errors.push('every file in scope is an excused archive: the guard would pass having checked nothing')
  }
  return { files: [...files].sort(), errors }
}

export function checkAllowlists({ archives = ARCHIVES, lines = LINES } = {}) {
  const errors = []
  for (const entry of [...archives, RETIREMENT_LINE, ...lines]) {
    if (typeof entry.reason !== 'string' || entry.reason.trim().length < 20) {
      errors.push(`allowlist entry ${entry.text ?? entry.pattern} has no reason`)
    }
  }
  return errors
}

export function scan(root, files, { archives = ARCHIVES, lines: allowed = LINES } = {}) {
  const findings = []
  const usedLines = new Set()
  const usedArchives = new Set()
  for (const file of files) {
    const archive = archives.find((a) => a.pattern.test(file))
    if (archive) {
      usedArchives.add(archive)
      continue
    }
    const lines = readFileSync(join(root, file), 'utf8').split('\n')
    lines.forEach((line, i) => {
      if (lineFindings(line).length === 0) return
      // A LINES entry excuses its quoted fragment and nothing else: the
      // fragment is cut out and the rest of the line is read, so a retired
      // term or a model added beside it is still reported.
      const excused = allowed.find((l) => l.file === file && line.includes(l.text))
      if (excused) usedLines.add(excused)
      const rest = excused ? line.replace(excused.text, ' ') : line
      const found = lineFindings(rest, { excuseRetirements: true })
      for (const what of found) findings.push(`${file}:${i + 1}: ${what}\n    ${line.trim()}`)
    })
  }
  const stale = [
    ...allowed.filter((l) => !usedLines.has(l)).map(
      (l) => `allowlist entry for ${l.file} matched nothing: "${l.text}". Remove it.`,
    ),
    ...archives.filter((a) => !usedArchives.has(a)).map(
      (a) => `archive allowlist pattern ${a.pattern} matched no file in scope. Remove it.`,
    ),
  ]
  return { findings, stale }
}

export const OPS_LINES = [
  {
    file: 'control/desk/brief.md',
    text: 'held by the retired fleet-coordinator-5',
    reason: 'Incident history: the name of a session that held Herdr jobs, quoted as it was.',
  },
  {
    file: 'control/desk/brief.md',
    text: 'Model: Opus 5.5, effort high.',
    reason: "ops main's copy of Desk's brief isn't live (ops REVIEW.md, row 1.355) and no pull request edits it; the live one is on desk-log.",
  },
]

export const PROFILES = {
  github: { scope: SCOPE, archives: ARCHIVES, lines: LINES },
  ops: { scope: OPS_SCOPE, archives: OPS_ARCHIVES, lines: OPS_LINES },
}

function main(argv) {
  const rootFlag = argv.indexOf('--root')
  const root = rootFlag === -1 ? process.cwd() : argv[rootFlag + 1]
  const profileFlag = argv.indexOf('--profile')
  const name = profileFlag === -1 ? 'github' : argv[profileFlag + 1]
  const profile = PROFILES[name]
  if (!profile) {
    console.error(`check-rules-drift: unknown --profile ${name}; use ${Object.keys(PROFILES).join(' or ')}`)
    return 1
  }
  let tracked
  try {
    tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
      .split('\0')
      .filter(Boolean)
  } catch (err) {
    console.error(`check-rules-drift: cannot list tracked files in ${root}: ${err.message}`)
    return 1
  }
  const { files, errors } = resolveScope(root, tracked, profile.scope, profile.archives)
  errors.push(...checkAllowlists(profile))
  const { findings, stale } = files.length ? scan(root, files, profile) : { findings: [], stale: [] }
  console.log(`check-rules-drift: scanned ${files.length} file(s) (profile ${name})`)
  for (const file of files) console.log(`  ${file}`)
  const problems = [...errors, ...stale, ...findings]
  if (problems.length === 0) {
    console.log('check-rules-drift: no retired terms or off-roster models')
    return 0
  }
  for (const p of problems) console.error(`::error::${p}`)
  console.error(
    `check-rules-drift: ${problems.length} problem(s). Rewrite the line for today's tools and roster; ` +
      'a historical mention belongs in a dated archive file or a line that states the retirement and its date.',
  )
  return 1
}

if (isMain(import.meta.url)) process.exit(main(process.argv.slice(2)))
