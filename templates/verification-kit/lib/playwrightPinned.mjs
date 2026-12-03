/**
 * Finds a workflow step that installs Playwright without an exact version
 * (plan row 1.250, rule V79 item 6). A footer job that runs
 * `npm install playwright-core` with no version takes whatever is newest that
 * day, so the check changes under a pull request that touched nothing
 * (rule 5). An exact `name@1.2.3` is the pin.
 *
 * Scope is narrow on purpose. It reads `run:` text for an install command
 * (npm/pnpm/yarn/bun install, i, add) naming playwright, playwright-core or
 * @playwright/test, and for npx/dlx/bunx naming one of them with an `@` that is
 * not an exact version (`@latest`, `@^1`). A bare `npx playwright install
 * chromium` uses the locked copy and is not flagged.
 */

const PACKAGES = new Set(['playwright', 'playwright-core', '@playwright/test'])
const INSTALL = /\b(?:npm|pnpm|yarn|bun)\s+(?:(?:--?[\w-]+(?:=\S+)?|\S+=\S+)\s+)*(?:install|i|add)\b/
const RUNNER = /\b(?:npx|bunx|pnpm\s+dlx|yarn\s+dlx)\b/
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
  text.split(/\r?\n/).forEach((raw, index) => {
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

/** @returns {{line:number, package:string, version:string|null, text:string}[]} */
export function findFloating(text) {
  const findings = []
  for (const { line, text: lineText } of logicalLines(text)) {
    const install = INSTALL.test(lineText)
    const runner = RUNNER.test(lineText)
    if (!install && !runner) continue
    for (const token of lineText.split(/\s+/)) {
      const bare = token.replace(/^["']|["']$/g, '')
      const { name, version } = split(bare)
      if (!PACKAGES.has(name)) continue
      if (install && (version === null || !EXACT.test(version))) {
        findings.push({ line, package: name, version, text: lineText.trim() })
      } else if (!install && runner && version !== null && !EXACT.test(version)) {
        findings.push({ line, package: name, version, text: lineText.trim() })
      }
    }
  }
  return findings
}
