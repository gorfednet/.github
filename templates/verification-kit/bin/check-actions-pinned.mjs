#!/usr/bin/env node
/**
 * A third-party action pinned by tag or branch can be changed under us by whoever holds it (plan row
 * 1.761). Pin the full commit SHA with the version in a comment:
 * `uses: actions/checkout@<40 hex> # v7`. Dependabot, where set up for github-actions, updates both.
 *
 * Usage:
 *   node verification-kit/bin/check-actions-pinned.mjs [--root <dir>]
 *
 * Reads `.github/workflows/*.yml|yaml`, every `action.yml` under `.github/actions` and one at the
 * root. Known limits: a local action elsewhere (`uses: ./tools/x`) isn't opened, and a line inside a
 * `run: |` block that starts with `uses:` is read as one.
 * Exit 0 pass, 1 an unpinned action, 2 nothing to read or a bad argument (rule 2).
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { thirdParty, unpinned } from '../lib/actionsPinned.mjs'
import { isMain } from '../lib/isMain.mjs'

const TOOL = 'check-actions-pinned'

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
      const stat = statSync(path, { throwIfNoEntry: false }) // a broken symlink has none
      if (stat?.isDirectory()) walk(path)
      else if (/^action\.ya?ml$/.test(name)) out.push(path)
    }
  }
  walk(join(root, '.github', 'actions'))
  // An action the repository publishes from its root.
  for (const name of ['action.yml', 'action.yaml']) if (existsSync(join(root, name))) out.push(join(root, name))
  return out
}

export function main(argv) {
  const root = argv.length === 0 ? '.' : argv[0] === '--root' && argv.length === 2 ? argv[1] : ''
  if (root === '') {
    console.error(`${TOOL}: takes only --root <dir>, got ${JSON.stringify(argv.join(' '))}.`)
    return 2
  }
  const base = resolve(root)
  const list = files(base)
  if (list.length === 0) {
    console.error(`${TOOL}: no workflow or action files under ${base}. A run that read nothing proves nothing.`)
    return 2
  }
  let seen = 0
  let bad = 0
  for (const file of list) {
    const text = readFileSync(file, 'utf8')
    seen += thirdParty(text).length
    for (const { ref, line } of unpinned(text)) {
      bad += 1
      console.error(`::error file=${relative(base, file)},line=${line}::"${ref}" is not pinned. Use <owner>/<action>@<40-character commit SHA> # <version>.`)
    }
  }
  if (bad > 0) return 1
  console.log(`✓ ${TOOL}: ${seen} third-party use(s) in ${list.length} file(s), all pinned`)
  return 0
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2))
