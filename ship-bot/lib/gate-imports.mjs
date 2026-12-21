/**
 * Every relative import reachable from the installed gate scripts, and every
 * file one names with `new URL('./x', import.meta.url)` (lib/git-net, row 1.511), must
 * resolve inside the copy (install.sh runs this before the swap). A gate that
 * later imports something outside scripts/lib would otherwise fail only when
 * a merge needs it.
 *
 *   node lib/gate-imports.mjs <gate-scripts dir>   exit 0, or 1 naming what is missing
 */
import { accessSync, constants, existsSync, readFileSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import { INSTALLED_PATHS } from './gate-source.mjs'
import { isMain } from './isMain.mjs'

const IMPORT = /(?:\bfrom|\bimport\s*\(|^\s*import)\s*['"](\.{1,2}\/[^'"]+)['"]/gm
const URL_REF = /\bnew URL\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g

/** @returns {string[]} what is missing or outside `root`; empty when every import resolves */
export function unresolvedGateImports(root) {
  const top = resolve(root)
  const problems = []
  const seen = new Set()
  const todo = Object.values(INSTALLED_PATHS).map((p) => resolve(top, p))
  while (todo.length) {
    const f = todo.pop()
    if (seen.has(f)) continue
    seen.add(f)
    if (!f.startsWith(top + sep)) problems.push(`outside the copy: ${f}`)
    else if (!existsSync(f)) problems.push(`missing: ${f}`)
    else if (/\.[cm]?js$/.test(f)) {
      const text = readFileSync(f, 'utf8')
      for (const m of [...text.matchAll(IMPORT), ...text.matchAll(URL_REF)]) todo.push(resolve(dirname(f), m[1]))
    } else if (!/\.json$/.test(f)) {
      // Anything else a gate names is run (lib/git-net): a copy that lost its executable bit fails every call.
      try { accessSync(f, constants.X_OK) } catch { problems.push(`not executable: ${f}`) }
    }
  }
  return problems
}

if (isMain(import.meta.url)) {
  const problems = unresolvedGateImports(process.argv[2] ?? '.')
  for (const p of problems) console.error(`gate-imports: ${p}`)
  process.exit(problems.length ? 1 : 0)
}
