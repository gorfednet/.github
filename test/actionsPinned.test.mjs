/**
 * Backlog assess-1112-d2: every third-party action (anything outside the gorfednet org) is pinned
 * by a full commit SHA with its version in a comment, in the workflows and composite actions here
 * and in the workflow templates other repositories copy. Our own org's actions follow @main by design.
 */
import { strict as assert } from 'node:assert'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const yamls = (dir) =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    if (statSync(p).isDirectory()) return n === 'node_modules' ? [] : yamls(p)
    return /\.ya?ml$/.test(n) ? [p] : []
  })

/** Every `uses:` value in a YAML text, block or flow style, with whatever follows it on the line. */
const uses = (text) =>
  text
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .flatMap((line) => [...line.matchAll(/(?:^\s*(?:-\s+)?|[{,]\s*)["']?uses["']?\s*:\s*["']?([^\s"',}#]+)["']?(.*)$/g)])
    .map((m) => ({ ref: m[1], rest: m[2] }))

const unpinned = (text) =>
  uses(text)
    .filter(({ ref }) => !ref.startsWith('./') && !ref.startsWith('gorfednet/'))
    .filter(({ ref, rest }) => !/@[0-9a-f]{40}$/.test(ref) || !/#\s*v\d/.test(rest))
    .map(({ ref }) => ref)

describe('third-party actions are SHA-pinned', () => {
  const sha = 'a'.repeat(40)

  it('flags a tag, a branch, a short sha and a sha with no version comment', () => {
    for (const ref of ['actions/checkout@v7', 'actions/checkout@main', `actions/checkout@${sha.slice(0, 7)}`]) {
      assert.deepEqual(unpinned(`      - uses: ${ref} # v7\n`), [ref])
      assert.deepEqual(unpinned(`      - name: x\n        uses: "${ref}" # v7\n`), [ref])
      assert.deepEqual(unpinned(`      - { uses: ${ref} } # v7\n`), [ref])
    }
    assert.deepEqual(unpinned(`- uses: actions/checkout@${sha}\n`), [`actions/checkout@${sha}`])
    // Another org whose name only starts like ours is third-party.
    assert.deepEqual(unpinned('- uses: gorfednet-x/a@main\n'), ['gorfednet-x/a@main'])
  })

  it('accepts a pinned action, our own org, a local path and a comment', () => {
    assert.deepEqual(unpinned(`- uses: actions/checkout@${sha} # v7\n`), [])
    assert.deepEqual(unpinned('- uses: gorfednet/.github/.github/actions/x@main\n- uses: ./.github/workflows/a.yml\n'), [])
    assert.deepEqual(unpinned('# - uses: actions/checkout@v7\n'), [])
  })

  for (const [dir, floor] of [['.github', 40], ['templates', 1]]) {
    it(`finds none in ${dir}`, () => {
      const files = yamls(join(root, dir))
      const seen = files.flatMap((f) => uses(readFileSync(f, 'utf8')))
      assert.ok(seen.length >= floor, `fail closed: read only ${seen.length} uses in ${files.length} files`)
      const bad = files.flatMap((f) => unpinned(readFileSync(f, 'utf8')).map((u) => `${f.slice(root.length)}: ${u}`))
      assert.deepEqual(bad, [])
    })
  }
})
