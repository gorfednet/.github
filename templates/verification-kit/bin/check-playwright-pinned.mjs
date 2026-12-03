#!/usr/bin/env node
/**
 * A workflow that installs Playwright must pin it (plan row 1.250, rule V79
 * item 6, rule 5). The footer job runs in a browser, so it installs
 * playwright-core and a Chromium. A floating `npm install playwright-core`
 * takes the newest release that day, so the footer check can go red on a pull
 * request that touched nothing. Use `playwright-core@1.2.3`, or the
 * repository's locked @playwright/test through the shared setup-playwright action.
 *
 * Usage:
 *   node verification-kit/bin/check-playwright-pinned.mjs [--root <dir>]
 *
 * Reads `.github/workflows/*.yml|yaml` and `.github/actions/** /action.yml`
 * under the root (default: the current directory). Exit 0 pass, 1 a floating
 * install, 2 no workflow files found (fails closed: rule 2).
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { findFloating } from '../lib/playwrightPinned.mjs'
import { isMain } from '../lib/isMain.mjs'

function files(root) {
  const out = []
  const workflows = join(root, '.github', 'workflows')
  if (existsSync(workflows)) {
    for (const name of readdirSync(workflows).sort()) if (/\.ya?ml$/.test(name)) out.push(join(workflows, name))
  }
  const walk = (dir) => {
    if (!existsSync(dir)) return
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else if (/^action\.ya?ml$/.test(name)) out.push(path)
    }
  }
  walk(join(root, '.github', 'actions'))
  return out
}

export function main(argv) {
  let rootArg = '.'
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--root') rootArg = argv[++i] ?? ''
    else if (arg.startsWith('--root=')) rootArg = arg.slice('--root='.length)
    else {
      console.error(`check-playwright-pinned: unknown argument ${JSON.stringify(arg)}. Usage: check-playwright-pinned.mjs [--root <dir>]`)
      return 2
    }
  }
  if (rootArg === '') {
    console.error('check-playwright-pinned: --root needs a directory.')
    return 2
  }
  const root = resolve(rootArg)
  const list = files(root)
  if (list.length === 0) {
    console.error(`check-playwright-pinned: no workflow files under ${root}/.github. A run that read nothing proves nothing.`)
    return 2
  }
  let bad = 0
  for (const file of list) {
    for (const finding of findFloating(readFileSync(file, 'utf8'))) {
      bad++
      const shown = finding.version === null ? `${finding.package} (no version)` : `${finding.package}@${finding.version}`
      console.error(`::error file=${relative(root, file)},line=${finding.line}::${shown} is not pinned to an exact version. Use ${finding.package}@<x.y.z> (rule 5), or the locked copy through setup-playwright.`)
    }
  }
  if (bad > 0) return 1
  console.log(`check-playwright-pinned: ${list.length} workflow file(s) read, no floating Playwright install.`)
  return 0
}

if (isMain(import.meta.url)) process.exit(main(process.argv.slice(2)))
