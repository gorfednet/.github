/**
 * Each tell is watched failing on a deliberate break and passing on its near miss.
 * The PR-diff mode is tested on a real git repository: a tell already on the base
 * branch must not fail a PR that did not touch it (verification rule 5).
 */
import { strict as assert } from 'node:assert'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, describe, it } from 'node:test'
import { scanFile } from '../bin/check-design-tells.mjs'

const CHECKER = fileURLToPath(new URL('../bin/check-design-tells.mjs', import.meta.url))
const dirs = []
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))

const tells = (name, text) => scanFile(name, text, null).map((f) => f.tell)

describe('scanFile', () => {
  it('flags an arrow in link text, not one outside a link', () => {
    assert.deepEqual(tells('a.html', '<a href="/x">Read the study →</a>'), ['arrow-link'])
    assert.deepEqual(tells('a.html', '<a href="/x">Read the study</a> <span>→</span>'), [])
  })
  it('flags tracked uppercase, not tracking alone or uppercase alone', () => {
    const css = (body) => `.label { ${body} }`
    assert.deepEqual(tells('a.css', css('letter-spacing: 0.2em; text-transform: uppercase;')), ['tracked-caps'])
    assert.deepEqual(tells('a.css', css('letter-spacing: 0.02em;')), [])
    assert.deepEqual(tells('a.css', css('text-transform: uppercase; letter-spacing: 0;')), [])
  })
  it('flags near-black hexes, not a real colour that starts the same', () => {
    assert.deepEqual(tells('a.css', 'body { background: #0B0B0B; }'), ['near-black'])
    assert.deepEqual(tells('a.css', 'body { color: #111; }'), ['near-black'])
    assert.deepEqual(tells('a.css', 'body { color: #111827; }'), [])
    assert.deepEqual(tells('a.css', 'body { color: #1112; }'), [])
  })
  it('flags one radius on every card rule, not a varied set or two cards', () => {
    const rule = (n, r) => `.${n}-card { border-radius: ${r}; }\n`
    assert.deepEqual(tells('a.css', rule('a', '12px') + rule('b', '12px') + rule('c', '12px')), ['uniform-radius'])
    assert.deepEqual(tells('a.css', rule('a', '12px') + rule('b', '12px') + rule('c', '4px')), [])
    assert.deepEqual(tells('a.css', rule('a', '12px') + rule('b', '12px')), [])
  })
  it('flags a dot-joined text node, not a dot in an attribute or a comment', () => {
    assert.deepEqual(tells('a.html', '<p>Toronto · 2026 · Design</p>'), ['dot-join'])
    assert.deepEqual(tells('a.html', '<p title="a · b">Toronto</p>'), [])
    assert.deepEqual(tells('a.html', '<!-- <p>a · b</p> -->'), [])
  })
  it('ignores a tell inside a CSS comment', () => {
    assert.deepEqual(tells('a.css', '/* body { background: #111; } */'), [])
  })
})

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'designtells-'))
  dirs.push(dir)
  const git = (...a) => execFileSync('git', ['-C', dir, ...a], { stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 't@example.com')
  git('config', 'user.name', 't')
  return { dir, git }
}
const run = (dir, ...args) => spawnSync('node', [CHECKER, '--root', dir, ...args], { encoding: 'utf8' })

describe('check-design-tells CLI', () => {
  it('fails on a tell the PR added, passes on one already on main, and passes once restored', () => {
    const { dir, git } = repo()
    writeFileSync(join(dir, 'old.css'), 'body { background: #111; }\n')
    writeFileSync(join(dir, 'page.html'), '<a href="/x">More</a>\n')
    git('add', '.')
    git('commit', '-qm', 'base')
    git('checkout', '-qb', 'pr')

    writeFileSync(join(dir, 'page.html'), '<a href="/x">More →</a>\n')
    git('commit', '-qam', 'break')
    const broken = run(dir, '--base', 'main')
    assert.equal(broken.status, 1)
    assert.match(broken.stderr, /page\.html:1 {2}\[arrow-link\]/)
    assert.doesNotMatch(broken.stderr, /old\.css/)

    writeFileSync(join(dir, 'page.html'), '<a href="/x">More</a>\n')
    git('commit', '-qam', 'restore')
    const restored = run(dir, '--base', 'main')
    assert.equal(restored.status, 0, restored.stderr)
    assert.equal(run(dir, '--all').status, 1, '--all reads the old tell too')
  })
  it('fails closed on a base that does not resolve and on no mode', () => {
    const { dir, git } = repo()
    writeFileSync(join(dir, 'a.css'), 'a {}\n')
    git('add', '.')
    git('commit', '-qm', 'base')
    assert.equal(run(dir, '--base', 'nope').status, 2)
    assert.equal(run(dir).status, 2)
  })
  it('honours a named waiver', () => {
    const { dir, git } = repo()
    writeFileSync(join(dir, 'a.css'), 'body { background: #111; }\n')
    git('add', '.')
    git('commit', '-qm', 'base')
    assert.equal(run(dir, '--all', '--allow', 'near-black').status, 0)
  })
})
