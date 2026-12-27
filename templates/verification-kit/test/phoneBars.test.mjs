import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { barChanges, barStamp, mark } from '../lib/phoneBarDiff.mjs'
import { stamp } from '../lib/phoneEdges.mjs'

const BIN = fileURLToPath(new URL('../bin/check-phone-bars.mjs', import.meta.url))
const made = []
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })))

const CSS = `.site-chrome {
  position: fixed;
  /* the band */
  height: 56px;
}
.site-header { background: #000; }
.card { position: relative; color: #111; }
.card-header { background: #222; }
table { table-layout: fixed; }
.hero { background-attachment: fixed; }
`
const BASE = {
  'src/a.css': CSS,
  'src/Bar.tsx': 'export const Bar = () => <nav className="fixed inset-x-0 bottom-0 tab-strip">tabs</nav>\nexport const price = "a fixed price"\n',
  'src/bar.css': '.tab-strip { color: red; }\n',
  'index.html': '<meta name="viewport" content="width=device-width">\n<p>hi</p>\n<style>\n.top { position: sticky; top: 0 }\n</style>\n',
}
/** A repository with `main`, and a branch on which `files` were changed. */
function branch(files) {
  const cwd = mkdtempSync(join(tmpdir(), 'bars-repo-'))
  made.push(cwd)
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, stdio: 'pipe' })
  const write = (all) => { for (const [file, text] of Object.entries(all)) { mkdirSync(dirname(join(cwd, file)), { recursive: true }); writeFileSync(join(cwd, file), text) } }
  git('init', '-q', '-b', 'main')
  write(BASE)
  git('add', '-A')
  git('commit', '-qm', 'base')
  git('checkout', '-qb', 'work')
  write(files)
  git('add', '-A')
  git('commit', '-qm', 'work')
  return cwd
}
const found = (files) => barChanges({ cwd: branch(files), base: 'main' }).map(({ text }) => text)
const css = (from, to) => ({ 'src/a.css': CSS.replace(from, to) })

for (const [what, files] of [
  ['a property of the fixed box', css('56px', '84px')],
  ['the paint of a header inside it', css('background: #000', 'background: transparent')],
  ['a rule in another file for a class fixed in a template', { 'src/bar.css': '.tab-strip { color: blue; }\n' }],
  ['a safe-area rule', { 'src/new.css': '.x { padding-top: env(safe-area-inset-top); }\n' }],
  ['the viewport tag', { 'index.html': BASE['index.html'].replace('width=device-width', 'width=device-width, viewport-fit=cover') }],
  ['a sticky rule in a page', { 'index.html': BASE['index.html'].replace('top: 0', 'top: 9px') }],
  ['a full-screen fixed layer', css('.card {', 'body::after { content: ""; position: fixed; inset: 0; }\n.card {')],
  ['a class list', { 'src/Bar.tsx': BASE['src/Bar.tsx'].replace('bottom-0', 'bottom-4') }],
  ['a style set in script', { 'src/b.ts': "el.style.cssText = 'position:fixed;top:0'\n" }],
  ['a bar taken away', css('  position: fixed;\n', '')],
]) test(`barChanges: sees ${what}`, () => assert.notDeepEqual(found(files), []))

for (const [what, files] of [
  ['a comment inside the fixed box', css('the band', 'the band across the top')],
  ['a box that is only relative', css('color: #111', 'color: #333')],
  ["a card's header", css('#222', '#333')],
  ['the paint of nothing, only spacing in the header', css('.site-header { background: #000; }', '.site-header { background: #000; }\n\n')],
  ['a fixed table and a fixed background', css('.hero { background-attachment: fixed; }', '.hero2 { background-attachment: fixed; }\n.t { table-layout: fixed; }')],
  ['a sentence with the word in it', { 'src/Bar.tsx': BASE['src/Bar.tsx'].replace('a fixed price', 'one fixed price, top to bottom') }],
  ['a test and a document', { 'test/bar.test.ts': "x = 'position: fixed'\n", 'docs/a.html': '<style>.a { position: fixed }</style>\n' }],
  ['a change of indent', css('  height: 56px', '      height: 56px')],
]) test(`barChanges: leaves alone ${what}`, () => assert.deepEqual(found(files), []))

test('mark: the same change gives the same mark after main moves on, and another change another', () => {
  const cwd = branch(css('56px', '84px'))
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, stdio: 'pipe' })
  const before = barStamp({ cwd, base: 'main' })
  assert.match(before, /^[0-9a-f]{12}$/)
  git('checkout', '-q', 'main')
  writeFileSync(join(cwd, 'src/a.css'), `.first { color: red; }\n${CSS}`)
  git('commit', '-qam', 'main moves')
  git('checkout', '-q', 'work')
  git('merge', '-q', '--no-edit', 'main')
  assert.equal(barStamp({ cwd, base: 'main' }), before)
  assert.notEqual(mark(barChanges({ cwd: branch(css('56px', '85px')), base: 'main' })), before)
  writeFileSync(join(cwd, 'src/a.css'), 'edited')
  assert.equal(barStamp({ cwd, base: 'main' }), 'uncommitted')
})

/** The gate as CI runs it, with no GitHub to ask. */
function gate(cwd, body, ...more) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [BIN, '--base', 'main', ...more], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, ...(body === undefined ? {} : { PR_BODY: body }) } })
  return { status, said: stdout + stderr }
}
const run = (bars, over = {}) => stamp({ clear: 3, screens: 3, fieldsClear: 0, fields: 0, pages: 1, model: 'iPhone 17, iOS 27.3', address: 'http://127.0.0.1:1', at: '2026-12-27T03:22Z', bars, ...over })

test('check-phone-bars: red without a run, with one that failed or is for other code, green with its own', () => {
  const cwd = branch(css('56px', '84px'))
  const mine = barStamp({ cwd, base: 'main' })
  assert.equal(gate(cwd, 'Looks fine on my phone.').status, 1)
  assert.match(gate(cwd, '').said, new RegExp(`no run in it. The mark of this change is ${mine}`))
  assert.match(gate(cwd, run('0123456789ab')).said, /a run on other code/)
  assert.match(gate(cwd, run(mine, { clear: 2 })).said, /not all clear/)
  assert.equal(gate(cwd, `${run(mine)}\n${run(mine, { clear: 2 })}`).status, 1)
  assert.equal(gate(cwd, run('uncommitted')).status, 1)
  assert.equal(gate(cwd, `## Checks\n\n${run('0123456789ab')}\n${run(mine)}\n`).status, 0)
})
test('check-phone-bars: green for a change that touches no bar, whatever the body says', () => {
  assert.equal(gate(branch(css('color: #111', 'color: #333')), '').status, 0)
})
test('check-phone-bars: could not tell is 2: a base that is not there, a body that is not there', () => {
  const cwd = branch(css('56px', '84px'))
  assert.equal(gate(cwd, '', '--base', 'nowhere').status, 2)
  assert.equal(gate(cwd, undefined).status, 2)
})
