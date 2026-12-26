/**
 * Backlog assess-1112-d2: every third-party action (anything outside the gorfednet org) is pinned
 * by a full commit SHA, in workflows and in composite actions. Our own org's actions follow @main by design.
 */
import { strict as assert } from 'node:assert'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

const root = new URL('..', import.meta.url).pathname
const yamls = (dir) =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    if (statSync(p).isDirectory()) return yamls(p)
    return /\.ya?ml$/.test(n) ? [p] : []
  })

export const unpinned = (text) =>
  [...text.matchAll(/^\s*(?:-\s*)?uses:\s*([^\s#]+)/gm)]
    .map((m) => m[1])
    .filter((u) => !u.startsWith('./') && !u.startsWith('gorfednet/') && !/@[0-9a-f]{40}$/.test(u))

describe('third-party actions are SHA-pinned', () => {
  it('detects a tag-pinned action and ignores own-org and local ones', () => {
    assert.deepEqual(unpinned('- uses: actions/checkout@v7\n'), ['actions/checkout@v7'])
    assert.deepEqual(unpinned('- uses: gorfednet/.github/.github/actions/x@main\n- uses: ./.github/workflows/a.yml\n'), [])
    assert.deepEqual(unpinned(`- uses: actions/checkout@${'a'.repeat(40)} # v7\n`), [])
  })
  it('finds none in .github', () => {
    const files = yamls(join(root, '.github'))
    assert.ok(files.length > 10, 'fail closed: workflows were found')
    const bad = files.flatMap((f) => unpinned(readFileSync(f, 'utf8')).map((u) => `${f}: ${u}`))
    assert.deepEqual(bad, [])
  })
})
