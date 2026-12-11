#!/usr/bin/env node
/**
 * PR gate (plan row 1.375): a pull request that touches a path the room wall reads says what it did about the wall.
 *
 * The wall is a screen in the house that reads files this repository produces. The private ops repository holds the
 * contract that lists them; scripts/gates/wall-contract.paths.json is this repository's slice of it, pinned to a
 * contract commit. The check reads only the checkout, that file and the PR body: no network, no date.
 *
 * A PR that changes a listed path passes when its body has, on a line of its own, either
 *   Wall: unaffected, <reason of at least 10 characters>
 *   Wall: updated, <URL of the pull request in another repository that changes the wall>
 * A listed path that is not in the tree fails too: a rename or a removal must move the pinned list in the same PR.
 *
 *   WALL_PR_BODY=... node scripts/gates/check-wall-contract.mjs [--base HEAD^1] [--paths <file>]
 *
 * On a pull_request checkout HEAD is GitHub's merge commit and HEAD^1 the base tip, so `git diff HEAD^1 HEAD` is the
 * PR's own change. Exit 0 pass, 1 fail, 2 the check could not run (unreadable list, git failed, empty change list).
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const MIN_REASON = 10
export const UNAFFECTED_RE = /^[ \t]*Wall:[ \t]*unaffected,[ \t]*(\S[^\r\n]*?)[ \t]*$/im
const UPDATED_RE = /^[ \t]*Wall:[ \t]*updated,[ \t]*<?(https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/\d+)>?[ \t]*$/im

/** @returns {{ok: boolean, lines: string[]}} */
export function checkPr(paths, changed, body, { repo = '' } = {}) {
  const hit = paths.filter((p) => changed.includes(p))
  if (hit.length === 0) return { ok: true, lines: ['wall-contract: this PR touches no path the wall reads.'] }
  const head = `wall-contract: this PR touches ${hit.length === 1 ? 'a path' : 'paths'} the wall reads:`
  const describe = hit.map((p) => `  ${p}`)
  const text = String(body ?? '')
  const updated = UPDATED_RE.exec(text)
  if (updated && `${updated[2]}/${updated[3]}`.toLowerCase() !== repo.toLowerCase()) {
    return { ok: true, lines: [head, ...describe, `The body links the pull request that updates the wall: ${updated[1]}. OK.`] }
  }
  const m = UNAFFECTED_RE.exec(text)
  const reason = m?.[1]?.trim() ?? ''
  if (reason.length >= MIN_REASON) return { ok: true, lines: [head, ...describe, `The body says the wall is unaffected: "${reason}". OK.`] }
  return {
    ok: false,
    lines: [
      `${head} and the body neither links a wall update nor says why the wall is unaffected.`,
      ...describe,
      'Fix one of these, then edit the body or push to re-run this check:',
      '  - add a line of its own: "Wall: unaffected, <reason>" (reason of at least 10 characters), or',
      '  - add a line of its own: "Wall: updated, <URL of the pull request that updates the wall>" (a pull request in another repository).',
      m ? `The body has a Wall line, but its reason "${reason}" is under ${MIN_REASON} characters.` : 'The body has no "Wall: unaffected," line.',
      updated ? 'The "Wall: updated," link points at this repository, which cannot update the wall.' : 'The body has no "Wall: updated," link.',
    ],
  }
}

/** Reads and validates the vendored list. Throws on anything the check can't trust. */
export function loadPaths(file) {
  let doc
  try {
    doc = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`wall-contract: cannot read ${file} (${error.code ?? error.message})`)
  }
  const ok = Array.isArray(doc?.paths) && doc.paths.length > 0 && doc.paths.every((p) => typeof p === 'string' && p.trim() !== '' && !p.endsWith('/') && !p.includes('*'))
  if (!ok) throw new Error(`wall-contract: ${file} has no paths, or one is a folder or a pattern (only files are listed)`)
  if (!/^[0-9a-f]{40}$/.test(doc.contractCommit ?? '')) throw new Error(`wall-contract: ${file} does not pin a contract commit`)
  return doc.paths
}

const opt = (argv, name, dflt) => {
  const i = argv.indexOf(name)
  return i === -1 ? dflt : argv[i + 1]
}

export function run(argv, { root = process.cwd(), env = process.env, log = console.log, err = console.error } = {}) {
  try {
    const paths = loadPaths(path.resolve(root, opt(argv, '--paths', path.join('scripts/gates/wall-contract.paths.json'))))
    const missing = paths.filter((p) => !existsSync(path.join(root, p)))
    if (missing.length) {
      err('wall-contract: the pinned list names paths that are not in the tree (a rename or a removal; move scripts/gates/wall-contract.paths.json and the contract with it):')
      for (const p of missing) err(`  ${p}`)
      return 1
    }
    const base = opt(argv, '--base', 'HEAD^1')
    const out = execFileSync('git', ['-C', root, 'diff', '--name-only', '--no-renames', base, 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 })
    const changed = out.split('\n').filter(Boolean)
    if (changed.length === 0) throw new Error('wall-contract: the change list is empty, so nothing was checked (fail closed)')
    const r = checkPr(paths, changed, env.WALL_PR_BODY ?? '', { repo: env.GITHUB_REPOSITORY ?? '' })
    for (const l of r.lines) (r.ok ? log : err)(l)
    return r.ok ? 0 : 1
  } catch (error) {
    err(String(error.message ?? error).split('\n')[0])
    return 2
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = run(process.argv.slice(2))
}
