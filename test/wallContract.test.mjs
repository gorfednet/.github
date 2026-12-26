// scripts/gates/check-wall-contract.mjs (plan row 1.375): each way it must fail, with the near-miss beside it.
import '../scripts/lib/tempDir.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { checkPr, loadPaths, run } from '../scripts/gates/check-wall-contract.mjs'

const PINNED = new URL('../scripts/gates/wall-contract.paths.json', import.meta.url).pathname
const paths = loadPaths(PINNED)
const body = (...lines) => lines.join('\n')

test('a PR touching no listed path passes with no Wall line', () => {
  assert.equal(checkPr(paths, ['README.md', 'docs/x.md'], '').ok, true)
})

test('a listed path with no Wall line fails, and names the path', () => {
  const r = checkPr(paths, ['ship-bot/lib/board.mjs', 'README.md'], 'Fixes the board.')
  assert.equal(r.ok, false)
  assert.match(r.lines.join('\n'), /ship-bot\/lib\/board\.mjs/)
  assert.doesNotMatch(r.lines.join('\n'), /README/)
})

test('every pinned path fails alone, so none is a dead entry', () => {
  for (const p of paths) assert.equal(checkPr(paths, [p], '').ok, false, p)
})

test('Wall: unaffected passes with a reason of 10 characters, fails below, fails inline in prose', () => {
  assert.equal(checkPr(paths, ['fleet.json'], 'Wall: unaffected, only a comment moved').ok, true)
  assert.equal(checkPr(paths, ['fleet.json'], 'Wall: unaffected, none').ok, false)
  assert.equal(checkPr(paths, ['fleet.json'], 'Wall: unaffected,').ok, false)
  assert.equal(checkPr(paths, ['fleet.json'], 'I wrote Wall: unaffected, only a comment moved in prose').ok, false)
  assert.equal(checkPr(paths, ['fleet.json'], body('## Notes', '  Wall: Unaffected, row added for a dormant site', '')).ok, true)
})

test('Wall: updated needs a pull request link in another repository', () => {
  const link = 'https://github.com/example-org/other-repo/pull/12'
  assert.equal(checkPr(paths, ['fleet.json'], `Wall: updated, ${link}`, { repo: 'example-org/dot-github' }).ok, true)
  assert.equal(checkPr(paths, ['fleet.json'], `Wall: updated, <${link}>`, { repo: 'example-org/dot-github' }).ok, false, 'angle brackets are a template, not a link')
  assert.equal(checkPr(paths, ['fleet.json'], `Wall: updated, ${link}\r\n`, { repo: 'example-org/dot-github' }).ok, true, 'CRLF body')
  assert.equal(checkPr(paths, ['fleet.json'], `Wall: updated, ${link}/files`, { repo: 'example-org/dot-github' }).ok, false, 'trailing text')
  assert.equal(checkPr(paths, ['fleet.json'], `Wall: updated, ${link}`, { repo: 'other-org/dot-github' }).ok, false, 'another owner')
  assert.equal(checkPr(paths, ['fleet.json'], `Wall: updated, ${link}`).ok, false, 'no repository known: no link counts')
  // near-miss: the link is to this repository, which cannot change the wall
  const own = checkPr(paths, ['fleet.json'], 'Wall: updated, https://github.com/example-org/dot-github/pull/3', { repo: 'Example-Org/Dot-Github' })
  assert.equal(own.ok, false)
  assert.match(own.lines.join('\n'), /points at this repository/)
  // near-miss: not a pull request URL, no URL
  assert.equal(checkPr(paths, ['fleet.json'], 'Wall: updated, https://github.com/example-org/other-repo/issues/12').ok, false)
  assert.equal(checkPr(paths, ['fleet.json'], 'Wall: updated, soon').ok, false)
})

test('loadPaths fails closed on an empty list, a folder, a pattern and a missing commit pin', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wall-paths-')))
  const write = (doc) => {
    const f = join(dir, 'p.json')
    writeFileSync(f, JSON.stringify(doc))
    return f
  }
  const sha = 'a'.repeat(40)
  assert.deepEqual(loadPaths(write({ contractCommit: sha, paths: ['a.mjs'] })), ['a.mjs'])
  assert.throws(() => loadPaths(write({ contractCommit: sha, paths: [] })), /no paths/)
  assert.throws(() => loadPaths(write({ contractCommit: sha, paths: ['dir/'] })), /folder or a pattern/)
  assert.throws(() => loadPaths(write({ contractCommit: sha, paths: ['a/*.mjs'] })), /folder or a pattern/)
  assert.throws(() => loadPaths(write({ paths: ['a.mjs'] })), /pin a contract commit/)
  assert.throws(() => loadPaths(join(dir, 'missing.json')), /cannot read/)
})

test('the vendored list pins a contract commit and every listed path is a file in this tree', () => {
  const doc = JSON.parse(readFileSync(PINNED, 'utf8'))
  assert.match(doc.contractCommit, /^[0-9a-f]{40}$/)
  const root = new URL('..', import.meta.url).pathname
  for (const p of doc.paths) assert.ok(existsSync(join(root, p)), `${p} is in the tree`)
  assert.equal(run(['--base', 'no-such-ref'], { root, env: { WALL_PR_BODY: '' }, log() {}, err() {} }), 2, 'an unreadable base never passes')
})

/** A throwaway git repo with the pinned files, a base commit and one change commit. */
function repoWith(changed) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wall-git-')))
  const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  for (const p of paths) {
    mkdirSync(dirname(join(dir, p)), { recursive: true })
    writeFileSync(join(dir, p), 'x\n')
  }
  mkdirSync(join(dir, 'scripts/gates'), { recursive: true })
  writeFileSync(join(dir, 'scripts/gates/wall-contract.paths.json'), readFileSync(PINNED))
  writeFileSync(join(dir, 'README.md'), 'r\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'base')
  for (const p of changed) writeFileSync(join(dir, p), 'changed\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'change')
  return dir
}
const go = (dir, bodyText) => {
  const out = []
  const code = run(['--base', 'HEAD^1'], { root: dir, env: { WALL_PR_BODY: bodyText, GITHUB_REPOSITORY: 'example-org/dot-github' }, log: (l) => out.push(l), err: (l) => out.push(l) })
  return { code, out: out.join('\n') }
}

test('end to end on a git diff: red without a Wall line, green with one, green when no listed path changed', () => {
  const dir = repoWith(['capacity/pool.mjs'])
  const red = go(dir, 'No wall line here.')
  assert.equal(red.code, 1)
  assert.match(red.out, /capacity\/pool\.mjs/)
  assert.equal(go(dir, 'Wall: unaffected, only the log text changed').code, 0)
  assert.equal(go(repoWith(['README.md']), '').code, 0)
})

test('a listed path missing from the tree fails, even with a Wall line', () => {
  const dir = repoWith(['README.md'])
  execFileSync('git', ['-C', dir, 'rm', '-q', 'fleet.json'])
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'rm'])
  const r = go(dir, 'Wall: unaffected, nothing at all reads this')
  assert.equal(r.code, 1)
  assert.match(r.out, /fleet\.json/)
})

test('an unreadable base is "could not run", not a pass', () => {
  const dir = repoWith(['README.md'])
  const out = []
  assert.equal(run(['--base', 'no-such-ref'], { root: dir, env: {}, log() {}, err: (l) => out.push(l) }), 2)
})

test('the reason boundary: 9 characters fail, 10 pass; CRLF bodies work; only the visible body counts', () => {
  assert.equal(checkPr(paths, ['fleet.json'], 'Wall: unaffected, 123456789').ok, false)
  assert.equal(checkPr(paths, ['fleet.json'], 'Wall: unaffected, 1234567890').ok, true)
  assert.equal(checkPr(paths, ['fleet.json'], 'x\r\nWall: unaffected, only a comment moved\r\n').ok, true)
  assert.equal(checkPr(paths, ['fleet.json'], '<!--\nWall: unaffected, only a comment moved\n-->').ok, false, 'inside an HTML comment')
  assert.equal(checkPr(paths, ['fleet.json'], '```\nWall: unaffected, only a comment moved\n```').ok, false, 'inside a code fence')
  assert.equal(checkPr(paths, ['fleet.json'], '~~~\nWall: unaffected, only a comment moved\n~~~\n').ok, false, 'inside a tilde fence')
  assert.equal(checkPr(paths, ['fleet.json'], '```\ncode\n```\nWall: unaffected, only a comment moved').ok, true, 'after a closed fence')
  assert.equal(checkPr(paths, ['fleet.json'], 'Wall: unaffected, <reason of at least 10 characters>').ok, false, 'the template line')
})

test('the gate\'s own files need a Wall line too', () => {
  for (const p of ['scripts/gates/check-wall-contract.mjs', 'scripts/gates/wall-contract.paths.json', '.github/workflows/wall-contract.yml']) {
    assert.equal(checkPr(paths, [p], '').ok, false, p)
  }
})

test('a PR that drops a list entry and changes that file is still caught (the base list counts)', () => {
  const dir = repoWith(['README.md'])
  const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { stdio: 'pipe' })
  const doc = JSON.parse(readFileSync(PINNED, 'utf8'))
  doc.paths = doc.paths.filter((p) => p !== 'scripts/gh-quota-sample.mjs')
  writeFileSync(join(dir, 'scripts/gates/wall-contract.paths.json'), JSON.stringify(doc))
  writeFileSync(join(dir, 'scripts/gh-quota-sample.mjs'), 'changed\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'drop')
  const r = go(dir, '')
  assert.equal(r.code, 1)
  assert.match(r.out, /scripts\/gh-quota-sample\.mjs/)
})
