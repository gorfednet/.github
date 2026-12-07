#!/usr/bin/env node
/**
 * The design tells a machine can grep (backlog assess-1112-b3-no-design-review-in-gate).
 *
 * The 12 November output-quality assessment found one formula on every property:
 * near-black ground, tracked uppercase labels, arrows on links, dot-joined meta
 * strings, one radius on every card. Anthropic's own `frontend-design` calibration
 * list names them as the marks of generated work. A reviewer who reads code does
 * not see them and a pixel diff only catches change, so they passed every gate.
 * The `design-reviewer` agent judges the rendered page; this check covers the five
 * tells a grep can see.
 *
 * Rule 5 of the verification floor: a PR check fails only on what the PR can change.
 * So this reads the diff against --base and reports a tell only where the PR added
 * or edited a line (a CSS rule is reported when any line inside it changed).
 * --all scans every tracked file instead, for a scheduled report.
 *
 * Tells:
 *   arrow-link      an arrow glyph inside an <a>...</a> text
 *   tracked-caps    letter-spacing and text-transform: uppercase in one rule
 *   near-black      #0b0b0b, #0a0a0a, #111 or #111111 standing in for black
 *   uniform-radius  three or more `card` rules, all sharing one border-radius
 *   dot-join        a text node joined by " · "
 *
 * Comments are ignored. Exit 1 on a tell, 2 when the scan could not run (a base that
 * does not resolve, git failing): never a clean report.
 *
 * Usage:
 *   node verification-kit/bin/check-design-tells.mjs --base origin/main [--root .]
 *   node verification-kit/bin/check-design-tells.mjs --all [--root .]
 *   --allow <tell>   repeatable; a waiver visible in the caller's config
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isMain } from '../lib/isMain.mjs'

const STYLE_FILE = /\.(?:css|scss|html|svelte|vue|astro|jsx|tsx)$/i
const MARKUP_FILE = /\.(?:html|svelte|vue|astro|jsx|tsx)$/i
const KIT_PATH = /(?:^|\/)verification-kit\//

const ARROW = '[\\u2192\\u2197\\u279C\\u2794\\u27F6\\u21D2]'
const ARROW_LINK = new RegExp(`<a\\b[^>]*>[^<]*${ARROW}`, 'i')
const NEAR_BLACK = /#(?:0b0b0b|0a0a0a|111111|111)(?![0-9a-f])/i
const DOT_JOIN = />[^<>{}]*\S · \S[^<>{}]*</

export function parseArgs(argv) {
  const args = { root: '.', base: '', all: false, allow: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const next = () => {
      i += 1
      return argv[i] ?? ''
    }
    if (argv[i] === '--root') args.root = next()
    else if (argv[i] === '--base') args.base = next()
    else if (argv[i] === '--all') args.all = true
    else if (argv[i] === '--allow') args.allow.push(next())
    else throw new Error(`unknown argument ${argv[i]}`)
  }
  if (!args.all && !args.base) throw new Error('give --base <ref> (the PR diff) or --all')
  return args
}

/** Blank out comments, keeping line numbers. */
function stripComments(text) {
  return text
    .replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
}

/** Innermost CSS rules as { selector, body, start, end } (1-based lines). */
function cssRules(text) {
  const rules = []
  let line = 1
  let selStart = 0
  let selLine = 1
  const stack = []
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]
    if (c === '\n') line += 1
    if (c === '{') {
      stack.push({ selector: text.slice(selStart, i).trim(), bodyStart: i + 1, start: selLine })
      selStart = i + 1
      selLine = line
    } else if (c === '}') {
      const top = stack.pop()
      if (top) {
        const body = text.slice(top.bodyStart, i)
        if (!body.includes('{')) rules.push({ selector: top.selector, body, start: top.start, end: line })
      }
      selStart = i + 1
      selLine = line
    } else if (c === ';' && stack.length === 0) {
      selStart = i + 1
      selLine = line
    }
  }
  return rules
}

/** `changed` is a Set of 1-based line numbers, or null for every line. */
export function scanFile(name, text, changed) {
  const found = []
  const touched = (a, b = a) => changed === null || [...changed].some((l) => l >= a && l <= b)
  const clean = stripComments(text)

  clean.split('\n').forEach((l, i) => {
    const n = i + 1
    if (!touched(n)) return
    if (MARKUP_FILE.test(name) && ARROW_LINK.test(l)) found.push({ tell: 'arrow-link', line: n, text: l.trim() })
    if (MARKUP_FILE.test(name) && DOT_JOIN.test(l)) found.push({ tell: 'dot-join', line: n, text: l.trim() })
    if (NEAR_BLACK.test(l)) found.push({ tell: 'near-black', line: n, text: l.trim() })
  })

  const rules = cssRules(clean)
  for (const r of rules) {
    if (!touched(r.start, r.end)) continue
    const tracking = /letter-spacing\s*:\s*([^;}]+)/i.exec(r.body)?.[1].trim()
    const tracked = tracking !== undefined && !/^(?:normal|0(?:px|em|rem)?)$/i.test(tracking)
    if (tracked && /text-transform\s*:\s*uppercase/i.test(r.body)) {
      found.push({ tell: 'tracked-caps', line: r.start, text: r.selector })
    }
  }
  const cards = rules
    .map((r) => ({ r, radius: /border-radius\s*:\s*([^;]+)/i.exec(r.body)?.[1].trim() }))
    .filter((x) => /card/i.test(x.r.selector) && x.radius)
  const byRadius = new Map()
  for (const x of cards) byRadius.set(x.radius, [...(byRadius.get(x.radius) ?? []), x.r])
  for (const [radius, group] of byRadius) {
    if (group.length >= 3 && group.length === cards.length && group.some((r) => touched(r.start, r.end))) {
      found.push({
        tell: 'uniform-radius',
        line: group[0].start,
        text: `${group.length} card rules all use border-radius: ${radius}`,
      })
    }
  }
  return found
}

const WHY = {
  'arrow-link': 'an arrow glyph in link text. Say where the link goes',
  'tracked-caps': 'tracked uppercase on a label. Set the label in sentence case',
  'near-black': 'a near-black hex standing in for black. Use the property’s own palette token',
  'uniform-radius': 'one radius on every card. Vary it with the card’s role',
  'dot-join': 'a meta string joined with a middle dot. Use separate elements',
}

function changedLines(root, base, file) {
  const out = execFileSync('git', ['-C', root, 'diff', '-U0', '--no-color', `${base}...HEAD`, '--', file], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  const set = new Set()
  for (const m of out.matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(m[1])
    const count = m[2] === undefined ? 1 : Number(m[2])
    for (let k = 0; k < count; k += 1) set.add(start + k)
  }
  return set
}

function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`✗ check-design-tells: ${error.message}`)
    process.exit(2)
  }
  const { root, base, all, allow } = args
  let files
  try {
    const git = (...a) =>
      execFileSync('git', ['-C', root, ...a], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 }).toString('utf8')
    files = (all ? git('ls-files', '-z') : git('diff', '--name-only', '--diff-filter=AM', '-z', `${base}...HEAD`))
      .split('\0')
      .filter(Boolean)
  } catch (error) {
    console.error(
      `\n✗ check-design-tells: could not list files (${String(error.message).split('\n')[0]}).\n` +
        '  This is a failure to scan, not a clean scan.\n',
    )
    process.exit(2)
  }
  const problems = []
  let scanned = 0
  for (const file of files) {
    if (!STYLE_FILE.test(file) || KIT_PATH.test(file)) continue
    let text
    try {
      text = readFileSync(join(root, file), 'utf8')
    } catch {
      continue
    }
    scanned += 1
    let changed = null
    if (!all) {
      try {
        changed = changedLines(root, base, file)
      } catch {
        console.error(`\n✗ check-design-tells: could not read the diff of ${file}.\n`)
        process.exit(2)
      }
    }
    for (const f of scanFile(file, text, changed)) if (!allow.includes(f.tell)) problems.push({ file, ...f })
  }
  if (problems.length > 0) {
    console.error(`\n✗ check-design-tells: ${problems.length} design tell(s):\n`)
    for (const p of problems) console.error(`  ${p.file}:${p.line}  [${p.tell}] ${p.text}\n    ${WHY[p.tell]}\n`)
    process.exit(1)
  }
  console.log(
    `✓ check-design-tells: ${scanned} style or markup file(s) read, no tells${all ? '' : ` in the lines changed against ${base}`}.`,
  )
}

if (isMain(import.meta.url)) main()
