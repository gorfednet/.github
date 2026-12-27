/**
 * Backlog assess-1112-d2: every third-party action (anything outside the gorfednet org) is pinned
 * by a full commit SHA with its version in a comment, in the workflows and composite actions here
 * and in what other repositories copy: the workflow templates, and the YAML blocks of the READMEs.
 * Our own org's actions follow @main by design. Whether the comment names the right version needs
 * the network, so it isn't read here.
 */
import { strict as assert } from 'node:assert'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const sources = (dir) =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    if (statSync(p).isDirectory()) return ['node_modules', 'fixtures'].includes(n) ? [] : sources(p)
    return /\.(ya?ml|md)$/.test(n) ? [p] : []
  })

/** A file's YAML: all of a workflow, only the fenced yaml blocks of a Markdown file (prose may say "uses:"). */
const yamlOf = (file) => {
  const text = readFileSync(file, 'utf8')
  if (!file.endsWith('.md')) return text
  return [...text.matchAll(/^[ \t>]*```ya?ml\b.*\n([\s\S]*?)^[ \t>]*```/gm)].map((m) => m[1].replace(/^[ \t]*> ?/gm, '')).join('\n')
}

/**
 * Every `uses:` in a YAML text, block or flow style, quoted or anchored. A value left for the next line
 * reads as empty, so unpinned.
 */
const KEY = /(?:^\s*(?:-\s+)*(?:&\S+\s+)?|[{,[]\s*)(?:uses\s*:(?=\s|$)|(["'])uses\1\s*:)\s*["']?([^\s"',}\]#]*)/g
const uses = (text) =>
  text
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .flatMap((line) => [...line.matchAll(KEY)].map((m) => ({ ref: m[2], versioned: /#\s*(?:\S*\/)?v?\d/.test(line) })))

const thirdParty = (text) => uses(text).filter(({ ref }) => !ref.startsWith('./') && !ref.startsWith('gorfednet/'))
const unpinned = (text) =>
  thirdParty(text)
    .filter(({ ref, versioned }) => !versioned || !/(@[0-9a-f]{40}|^docker:.*@sha256:[0-9a-f]{64})$/.test(ref))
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
    assert.deepEqual(unpinned('- uses:\n    actions/checkout@v7\n'), [''], 'a value on the next line')
    assert.deepEqual(unpinned('- uses: actions/checkout@v7\r\n'), ['actions/checkout@v7'], 'CRLF')
    assert.deepEqual(unpinned(`steps: [{ uses: a/b@${sha} }, { uses: c/d@v1 }] # v7\n`), ['c/d@v1'], 'second on the line')
    assert.deepEqual(unpinned('- {"uses":"actions/checkout@v7"} # v7\n'), ['actions/checkout@v7'], 'JSON style')
    assert.deepEqual(unpinned('steps: [uses: a/b@v1] # v1\n'), ['a/b@v1'], 'a pair in a list')
    assert.deepEqual(unpinned('- &a uses: actions/checkout@v7 # v7\n'), ['actions/checkout@v7'], 'anchored')
    // Another org whose name only starts like ours is third-party.
    assert.deepEqual(unpinned('- uses: gorfednet-x/a@main\n'), ['gorfednet-x/a@main'])
  })

  it('accepts a pinned action, our own org, a local path and a comment', () => {
    assert.deepEqual(unpinned(`- uses: actions/checkout@${sha} # v7\n`), [])
    assert.deepEqual(unpinned('- uses: gorfednet/.github/.github/actions/x@main\n- uses: ./.github/workflows/a.yml\n'), [])
    assert.deepEqual(unpinned(`- uses: pypa/gh-action-pypi-publish@${sha} # release/v1.13.0\n`), [])
    assert.deepEqual(unpinned(`- uses: docker://alpine@sha256:${'b'.repeat(64)} # 3.20\n`), [])
    assert.deepEqual(unpinned('# - uses: actions/checkout@v7\n'), [])
  })

  // Floors sit just under what is there (43 and 3 on 26 December 2026), and each file named must yield a third-party use.
  for (const [dir, floor, named] of [
    ['.github', 40, ['workflows/fleet-audit.yml', 'workflows/verification-kit.yml', 'actions/setup-node/action.yml']],
    ['templates', 2, ['verification-kit/templates/footer-job.yml', 'verification-kit/README.md']],
  ]) {
    it(`finds none in ${dir}`, () => {
      const files = [...sources(join(root, dir)), ...(dir === 'templates' ? [join(root, 'README.md')] : [])]
      const read = files.map((f) => [f.slice(root.length), yamlOf(f)])
      const seen = read.flatMap(([, text]) => thirdParty(text))
      assert.ok(seen.length >= floor, `fail closed: read only ${seen.length} third-party uses in ${read.length} files`)
      const byName = new Map(read)
      for (const n of named) assert.ok(thirdParty(byName.get(`${dir}/${n}`) ?? '').length > 0, `${dir}/${n} was not read`)
      assert.deepEqual(read.flatMap(([f, text]) => unpinned(text).map((u) => `${f}: ${u}`)), [])
    })
  }
})
