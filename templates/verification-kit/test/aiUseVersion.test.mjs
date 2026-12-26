/**
 * Plan row 2.18. Each case is a shape the fleet has: three repositories
 * vendored 1.2 after 1.3 shipped, MoonMan's 1.3 copy is the published spec
 * re-indented, and papers.4thcltr.com keeps every edition on purpose.
 *
 * The first test is the one the row asks for: a stale copy watched failing,
 * then the same repository with the current copy passing.
 */
import { strict as assert } from 'node:assert'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, describe, it } from 'node:test'
import { canonicalHash, classify, compareVersions, parseArgs, pinHashes, versionParts } from '../bin/check-ai-use-version.mjs'

const CHECKER = fileURLToPath(new URL('../bin/check-ai-use-version.mjs', import.meta.url))
const workspaces = []
after(() => {
  for (const dir of workspaces) rmSync(dir, { recursive: true, force: true })
})

// A small stand-in for the published spec. The pin used here is built from it.
const spec = (version, extra = {}) => ({ name: 'AI Use Levels', version, licence: 'CC-BY-4.0', ...extra })
const pinFile = (dir, version = '1.3') => {
  const file = join(dir, 'pin.json')
  writeFileSync(file, JSON.stringify({ version, release: `v${version}.0`, sha256: canonicalHash(spec(version)) }))
  return file
}

/** A folder for a pin file, removed with the workspaces. */
function pinDir() {
  const dir = mkdtempSync(join(tmpdir(), 'aiuse-pin-'))
  workspaces.push(dir)
  return dir
}

function repo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'aiuse-'))
  workspaces.push(dir)
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' })
  git('init', '-q')
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), typeof body === 'string' ? body : JSON.stringify(body, null, 2))
  }
  git('add', '-A')
  return dir
}

const run = (dir, extra = [], pin = pinFile(dir)) => {
  return spawnSync('node', [CHECKER, '--root', dir, '--pin', pin, ...extra], { encoding: 'utf8' })
}

describe('check-ai-use-version', () => {
  it('fails a vendored 1.2 copy, and passes once it is replaced with 1.3', () => {
    const stale = repo({ 'src/vendor/ai-use-levels/spec.json': spec('1.2') })
    const bad = run(stale)
    assert.equal(bad.status, 1, bad.stdout)
    assert.match(bad.stdout, /stale\s+src\/vendor\/ai-use-levels\/spec\.json \(1\.2\)/)
    const fresh = repo({ 'src/vendor/ai-use-levels/spec.json': spec('1.3') })
    const good = run(fresh)
    assert.equal(good.status, 0, good.stderr)
    assert.match(good.stdout, /current/)
  })

  it('reads the published spec re-indented as current', () => {
    const dir = repo({ 'docs/ai-use/spec.json': JSON.stringify(spec('1.3'), null, 8) })
    assert.equal(run(dir).status, 0)
  })

  it('fails the pinned version with different content', () => {
    const dir = repo({ 'docs/ai-use/spec.json': spec('1.3', { licence: 'all rights reserved' }) })
    const result = run(dir)
    assert.equal(result.status, 1)
    assert.match(result.stdout, /edited/)
  })

  it('warns and passes a copy newer than the pin', () => {
    const dir = repo({ 'docs/ai-use/spec.json': spec('1.4') })
    const result = run(dir)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /::warning title=AI Use Levels ahead of the kit pin/)
  })

  it('finds a spec by what it says, not where it sits, and ignores other spec.json files', () => {
    const dir = repo({
      'a/b/c/spec.json': spec('1.2'),
      'tests/spec.json': { name: 'login flow', version: '0.1' },
    })
    const result = run(dir)
    assert.equal(result.status, 1)
    assert.doesNotMatch(result.stdout, /tests\/spec\.json/)
  })

  it('exempts older editions kept beside the pinned one, but not the lack of a pinned one', () => {
    const files = {
      'content/papers/ai-use-levels/1.0/spec.json': spec('1.0'),
      'content/papers/ai-use-levels/1.2/spec.json': spec('1.2'),
    }
    const only = run(repo(files))
    assert.equal(only.status, 1, 'old editions alone are not current')
    assert.match(only.stdout, /stale\s+content\/papers\/ai-use-levels\/1\.0/)
    const withCurrent = run(repo({ ...files, 'content/papers/ai-use-levels/1.3/spec.json': spec('1.3') }))
    assert.equal(withCurrent.status, 0, withCurrent.stdout + withCurrent.stderr)
    assert.match(withCurrent.stdout, /archive\s+content\/papers\/ai-use-levels\/1\.0/)
  })

  it('does not excuse a stale copy outside an edition directory, or one whose folder name lies', () => {
    const outside = repo({
      'content/papers/ai-use-levels/1.3/spec.json': spec('1.3'),
      'site/vendor/spec.json': spec('1.2'),
    })
    assert.equal(run(outside).status, 1)
    // A 1.2 spec filed under a folder called 1.1 is not an edition of itself.
    const lying = repo({
      'ed/1.3/spec.json': spec('1.3'),
      'ed/1.1/spec.json': spec('1.2'),
    })
    assert.equal(run(lying).status, 1)
  })

  it('fails closed on a spec with no readable version or invalid JSON', () => {
    assert.equal(run(repo({ 'x/spec.json': { name: 'AI Use Levels' } })).status, 1)
    assert.equal(run(repo({ 'x/spec.json': '{ "name": "AI Use Levels", ' })).status, 1)
  })

  it('passes a repository with no vendored spec, and fails it under --require', () => {
    const dir = repo({ 'README.md': 'nothing here\n' })
    const plain = run(dir)
    assert.equal(plain.status, 0, plain.stderr)
    assert.match(plain.stdout, /none/)
    assert.equal(run(dir, ['--require']).status, 1)
  })

  it('ignores a spec.json that is not JSON and does not name the spec, and test fixtures', () => {
    const dir = repo({
      'a/spec.json': '// comment\n{}\n',
      'b/spec.json': '',
      'test/fixtures/ai-use-levels-1.3.0/spec.json': spec('1.2'),
    })
    const result = run(dir)
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /none/)
  })

  it('refuses an argument it does not know, and an unreadable pin', () => {
    const dir = repo({ 'README.md': 'x\n' })
    assert.equal(run(dir, ['--archve', 'x']).status, 1)
    const bad = spawnSync('node', [CHECKER, '--root', dir, '--pin', join(dir, 'README.md')], { encoding: 'utf8' })
    assert.equal(bad.status, 1)
  })

  it('compares versions numerically, so 1.10 is newer than 1.9', () => {
    assert.ok(compareVersions(versionParts('1.10'), versionParts('1.9')) > 0)
    assert.equal(versionParts('v1.3'), null)
    assert.deepEqual(versionParts('1.3.0'), [1, 3, 0])
    assert.deepEqual(versionParts('1.3.1'), [1, 3, 1])
  })

  it('keeps the patch number: 1.3.1 against pin 1.3 is ahead, not edited', () => {
    const pin = { version: '1.3', sha256: 'a'.repeat(64) }
    const doc = (version) => JSON.stringify({ name: 'AI Use Levels', version })
    assert.equal(classify(doc('1.3.1'), pin).status, 'ahead')
    assert.equal(classify(doc('1.3.0'), pin).status, 'edited')
    assert.equal(classify(doc('1.3'), pin).status, 'edited')
    assert.equal(classify(doc('1.2.9'), pin).status, 'stale')
    assert.equal(classify(doc('1.4.0'), pin).status, 'ahead')
    assert.equal(classify(doc('1.3.1.2'), pin).status, 'unreadable')
  })

  it('a copy whose hash the pin lists is current whatever its version says', () => {
    const pin = { version: '1.3', sha256: [canonicalHash(spec('1.3')), canonicalHash(spec('1.3.1'))] }
    assert.equal(classify(JSON.stringify(spec('1.3.1')), pin).status, 'current')
    assert.equal(classify(JSON.stringify(spec('1.3')), pin).status, 'current')
  })

  it('a 1.3.1 copy whose hash the pin does not list is ahead; pin 1.3.1 against a 1.3 copy is stale', () => {
    const pin = { version: '1.3', sha256: canonicalHash(spec('1.3')) }
    assert.equal(classify(JSON.stringify(spec('1.3.1', { licence: 'other' })), pin).status, 'ahead')
    const pin131 = { version: '1.3.1', sha256: canonicalHash(spec('1.3.1')) }
    assert.equal(classify(JSON.stringify(spec('1.3')), pin131).status, 'stale')
    assert.equal(classify(JSON.stringify(spec('1.3.1', { licence: 'other' })), pin131).status, 'edited')
  })

  it('archive rule with patch editions: ed/1.3 beside ed/1.3.1', () => {
    const files = { 'ed/1.3/spec.json': spec('1.3'), 'ed/1.3.1/spec.json': spec('1.3.1') }
    // Pin 1.3.1: 1.3 is an archived older edition, 1.3.1 is current.
    const archived = run(repo(files), [], pinFile(pinDir(), '1.3.1'))
    assert.equal(archived.status, 0, archived.stdout + archived.stderr)
    assert.match(archived.stdout, /archive\s+ed\/1\.3\/spec/)
    assert.match(archived.stdout, /current\s+ed\/1\.3\.1/)
    // Pin 1.3: 1.3 is current, 1.3.1 is ahead and only warns.
    const ahead = run(repo(files))
    assert.equal(ahead.status, 0, ahead.stdout + ahead.stderr)
    assert.match(ahead.stdout, /current\s+ed\/1\.3\/spec/)
    assert.match(ahead.stdout, /ahead\s+ed\/1\.3\.1/)
  })

  it('pin-first patch roll: pin 1.3.1 listing both hashes keeps 1.2 + 1.3 editions green', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aiuse-pin-'))
    workspaces.push(dir)
    const pin = join(dir, 'pin.json')
    writeFileSync(pin, JSON.stringify({ version: '1.3.1', release: 'v1.3.1', sha256: [canonicalHash(spec('1.3')), canonicalHash(spec('1.3.1'))] }))
    const files = { 'content/papers/ai-use-levels/1.2/spec.json': spec('1.2'), 'content/papers/ai-use-levels/1.3/spec.json': spec('1.3') }
    const result = run(repo(files), [], pin)
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /archive\s+content\/papers\/ai-use-levels\/1\.2\/spec/)
    // The old rule still bites: a stale copy with no current edition beside it, and a folder that lies.
    assert.equal(run(repo({ 'content/papers/ai-use-levels/1.2/spec.json': spec('1.2') }), [], pin).status, 1)
    assert.equal(run(repo({ 'ed/1.3/spec.json': spec('1.3'), 'ed/1.1/spec.json': spec('1.2') }), [], pin).status, 1)
    assert.equal(run(repo({ 'ed/1.3/spec.json': spec('1.3'), 'site/spec.json': spec('1.2') }), [], pin).status, 1)
  })

  it('a current edition elsewhere does not archive a stale one: only a sibling folder counts', () => {
    const apart = run(repo({ 'a/1.2/spec.json': spec('1.2'), 'b/1.3/spec.json': spec('1.3') }))
    assert.equal(apart.status, 1, apart.stdout)
    assert.match(apart.stdout, /stale\s+a\/1\.2\/spec/)
    const deeper = run(repo({ 'ed/1.2/spec.json': spec('1.2'), 'ed/x/1.3/spec.json': spec('1.3') }))
    assert.equal(deeper.status, 1, deeper.stdout)
    assert.match(deeper.stdout, /stale\s+ed\/1\.2\/spec/)
  })

  it('CLI: a 1.3.1 copy against pin 1.3 warns and exits 0; with a pin of 1.3.1 and a 1.3 copy it fails', () => {
    const ahead = run(repo({ 'docs/spec.json': spec('1.3.1') }))
    assert.equal(ahead.status, 0, ahead.stdout + ahead.stderr)
    assert.match(ahead.stdout, /::warning title=AI Use Levels ahead of the kit pin/)
    assert.doesNotMatch(ahead.stdout, /edited/)
    const dir = repo({ 'docs/spec.json': spec('1.3') })
    const stale = run(dir, [], pinFile(pinDir(), '1.3.1'))
    assert.equal(stale.status, 1)
    assert.match(stale.stdout, /stale/)
  })

  it('classify returns null for a document that is not the spec', () => {
    assert.equal(classify('{"name":"other","version":"1.0"}', { version: '1.3', sha256: 'x' }), null)
  })

  it('parseArgs rejects a flag with no value and an old flag', () => {
    assert.throws(() => parseArgs(['--pin']), /needs a value/)
    assert.throws(() => parseArgs(['--archive', 'x']), /unknown argument/)
  })

  it('a pin listing two hashes reads either corrected edition as current, and a third as edited', () => {
    const corrected = (dir) => {
      const file = join(dir, 'pin.json')
      writeFileSync(
        file,
        JSON.stringify({
          version: '1.3',
          release: 'v1.3.1',
          sha256: [canonicalHash(spec('1.3')), canonicalHash(spec('1.3', { licence: 'CC-BY-4.0 corrected' }))],
        }),
      )
      return file
    }
    for (const copy of [spec('1.3'), spec('1.3', { licence: 'CC-BY-4.0 corrected' })]) {
      const dir = repo({ 'docs/ai-use/spec.json': copy })
      const result = run(dir, [], corrected(dir))
      assert.equal(result.status, 0, result.stdout + result.stderr)
      assert.match(result.stdout, /current/)
    }
    const dir = repo({ 'docs/ai-use/spec.json': spec('1.3', { licence: 'something else' }) })
    const result = run(dir, [], corrected(dir))
    assert.equal(result.status, 1)
    assert.match(result.stdout, /edited/)
  })

  it('pinHashes takes one hash or a list, and refuses an empty list or a bad entry', () => {
    const h = 'a'.repeat(64)
    assert.deepEqual(pinHashes({ sha256: h }), [h])
    assert.deepEqual(pinHashes({ sha256: [h, 'b'.repeat(64)] }), [h, 'b'.repeat(64)])
    assert.equal(pinHashes({ sha256: [] }), null)
    assert.equal(pinHashes({ sha256: [h, 'nope'] }), null)
    assert.equal(pinHashes({}), null)
  })

  it('refuses a pin whose hash list is empty', () => {
    const dir = repo({ 'README.md': 'x\n' })
    const file = join(dir, 'pin.json')
    writeFileSync(file, JSON.stringify({ version: '1.3', release: 'v1.3.0', sha256: [] }))
    assert.equal(run(dir, [], file).status, 1)
  })

  it('the shipped pin is well-formed and at 1.3', async () => {
    const pin = JSON.parse((await import('node:fs')).readFileSync(new URL('../lib/ai-use-levels-pin.json', import.meta.url), 'utf8'))
    assert.ok(pinHashes(pin), 'every hash is 64 hex')
    assert.deepEqual(versionParts(pin.version), [1, 3, 0])
  })
})
