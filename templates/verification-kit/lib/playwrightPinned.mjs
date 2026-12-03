/**
 * Finds a workflow step that installs Playwright without an exact version
 * (plan row 1.250, rule V79 item 6). A footer job that runs
 * `npm install playwright-core` with no version takes whatever is newest that
 * day, so the check changes under a pull request that touched nothing
 * (rule 5). An exact `name@1.2.3` is the pin.
 *
 * Scope is narrow on purpose. Each command in a line (split on `&&`, `||`, `;`
 * and `|`) is read on its own. An install command (npm/pnpm/yarn/bun install, i,
 * add) is held to an exact version for every Playwright package after the verb.
 * A runner (npx, npm exec or x, dlx, bunx) is flagged only for a Playwright
 * package written with a non-exact `@` (`@latest`, `@^1`). A bare
 * `npx playwright install chromium` is not flagged: it runs whatever is already
 * installed, and without a lockfile entry it would fetch the newest, which this
 * check can't see (a known limit; the pinned install above it is what it checks).
 * A version that is not a literal `x.y.z` or `x.y.z-pre.1` (a variable such as
 * `$PW_VERSION`, or a prerelease with a hyphen inside it) reads as floating: it
 * fails closed, and the fix is to write the version out.
 */

const PACKAGES = new Set(['playwright', 'playwright-core', '@playwright/test'])
const MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun'])
const VERBS = new Set(['install', 'i', 'add'])
const EXACT = /^\d+\.\d+\.\d+(?:-[\w.]+)?$/

/** Splits `name@version` (scoped names keep their first @). */
function split(token) {
  const at = token.lastIndexOf('@')
  if (at <= 0) return { name: token, version: null }
  return { name: token.slice(0, at), version: token.slice(at + 1) }
}

/** Joins backslash continuations and drops comment-only lines and trailing comments. */
export function logicalLines(text) {
  const out = []
  let carry = null
  const source = text.split(/\r?\n/)
  // A YAML folded scalar (`run: >` or `>-`) is one command: join its indented lines.
  const folded = []
  for (let i = 0; i < source.length; i++) {
    const head = /^(\s*(?:-\s+)?run:\s*)>[-+]?\s*$/.exec(source[i])
    if (!head) {
      folded.push({ line: i + 1, raw: source[i] })
      continue
    }
    const indent = source[i].match(/^\s*/)[0].length
    const parts = []
    let j = i + 1
    while (j < source.length && (source[j].trim() === '' || source[j].match(/^\s*/)[0].length > indent)) {
      if (source[j].trim() !== '') parts.push(source[j].trim())
      j++
    }
    folded.push({ line: i + 2, raw: parts.join(' ') })
    i = j - 1
  }
  folded.forEach(({ line: index1, raw }) => {
    const index = index1 - 1
    const start = carry?.line ?? index + 1
    const joined = (carry?.text ?? '') + raw
    if (/\\\s*$/.test(raw)) {
      carry = { line: start, text: joined.replace(/\\\s*$/, ' ') }
      return
    }
    carry = null
    out.push({ line: start, text: joined.replace(/(^|\s)#.*$/, '') })
  })
  if (carry) out.push({ line: carry.line, text: carry.text })
  return out
}

/**
 * One command's tokens, or null when it is neither an install nor a runner.
 * An install is a package manager, then up to 4 option or value tokens (so
 * `npm --prefix "$DIR" install` reads), then a verb; its arguments follow the verb.
 */
function classify(tokens) {
  for (let i = 0; i < tokens.length; i++) {
    const word = tokens[i]
    if (MANAGERS.has(word)) {
      for (let j = i + 1; j < tokens.length && j <= i + 5; j++) {
        if (VERBS.has(tokens[j])) return { kind: 'install', args: tokens.slice(j + 1) }
        if ((tokens[j] === 'exec' || tokens[j] === 'x' || tokens[j] === 'dlx') && j === i + 1) {
          return { kind: 'runner', args: tokens.slice(j + 1) }
        }
      }
    }
    if (word === 'npx' || word === 'bunx') return { kind: 'runner', args: tokens.slice(i + 1) }
  }
  return null
}

/** @returns {{line:number, package:string, version:string|null, text:string}[]} */
export function findFloating(text) {
  const findings = []
  for (const { line, text: lineText } of logicalLines(text)) {
    for (const command of lineText.split(/&&|\|\||;|\|/)) {
      const tokens = command.trim().split(/\s+/).map((t) => t.replace(/^["'`({]+|["'`)}]+$/g, '')).filter(Boolean)
      const found = classify(tokens)
      if (!found) continue
      for (const token of found.args) {
        const { name, version } = split(token.replace(/^(?:--package|-p)=/, ''))
        if (!PACKAGES.has(name)) continue
        const floating = version === null ? found.kind === 'install' : !EXACT.test(version)
        if (floating) findings.push({ line, package: name, version, text: command.trim() })
      }
    }
  }
  return findings
}
