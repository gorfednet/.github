/**
 * Served copies of kit files (plan row 1.216a). A static site can't serve
 * verification-kit/assets/..., so kit-copies.json names a served path. refresh-kit
 * writes the copy and check-kit-drift holds it. Each failing case below was watched
 * failing against the check before the check existed, and each has its near-miss pass.
 */
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, describe, it } from 'node:test'

const CHECKER = fileURLToPath(new URL('../bin/check-kit-drift.mjs', import.meta.url))
const REFRESHER = fileURLToPath(new URL('../bin/refresh-kit.mjs', import.meta.url))
const workspaces = []
after(() => { for (const dir of workspaces) rmSync(dir, { recursive: true, force: true }) })

const CSS = '.ai-use-item{display:inline-block}\n'
const sha = (text) => createHash('sha256').update(Buffer.from(text)).digest('hex')
const LIST = { copies: [{ from: 'assets/ai-use-item/ai-use-item.css', to: 'public/ai-use-item.css' }] }

/** A project with a vendored kit shipping one asset, an optional list, and an optional served copy. */
function project({ list = LIST, rawList, copy = CSS, asset = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kit-copies-'))
  workspaces.push(dir)
  const kit = join(dir, 'verification-kit')
  mkdirSync(join(kit, 'bin'), { recursive: true })
  writeFileSync(join(kit, 'bin/a.mjs'), 'a\n')
  const files = { 'bin/a.mjs': sha('a\n') }
  if (asset) {
    mkdirSync(join(kit, 'assets/ai-use-item'), { recursive: true })
    writeFileSync(join(kit, 'assets/ai-use-item/ai-use-item.css'), CSS)
    files['assets/ai-use-item/ai-use-item.css'] = sha(CSS)
  }
  writeFileSync(join(kit, 'MANIFEST.json'), JSON.stringify({ version: '1.0.0', files }))
  if (rawList !== undefined) writeFileSync(join(dir, 'kit-copies.json'), rawList)
  else if (list) writeFileSync(join(dir, 'kit-copies.json'), JSON.stringify(list))
  if (copy !== null) {
    mkdirSync(join(dir, 'public'), { recursive: true })
    writeFileSync(join(dir, 'public/ai-use-item.css'), copy)
  }
  return dir
}

const drift = (dir) => spawnSync('node', [CHECKER, '--offline'], { cwd: dir, encoding: 'utf8' })

describe('check-kit-drift: served copies', () => {
  it('passes when the listed copy equals its source, offline', () => {
    const r = drift(project())
    assert.equal(r.status, 0, r.stderr)
  })
  it('passes a project that does not vendor the AI Use item and has no list', () => {
    const r = drift(project({ list: null, copy: null, asset: false }))
    assert.equal(r.status, 0, r.stderr)
  })
  it('fails closed: a project that vendors the AI Use item and has no list (deleted or never written)', () => {
    const r = drift(project({ list: null, copy: null }))
    assert.equal(r.status, 1, r.stdout)
    assert.match(r.stderr, /kit-copies\.json is missing/)
  })
  it('prints how many served copies it checked', () => {
    assert.match(drift(project()).stdout, /1 served copy\(ies\) match/)
  })
  it('refuses a to that is a symlink, or sits under one', () => {
    for (const make of [
      (dir) => { symlinkSync(join(dir, 'elsewhere.css'), join(dir, 'public/ai-use-item.css')) },
      (dir) => { mkdirSync(join(dir, 'real'), { recursive: true }); symlinkSync(join(dir, 'real'), join(dir, 'linked')) },
    ]) {
      const under = make.toString().includes('linked')
      const dir = project({ copy: under ? null : CSS, list: { copies: [{ from: 'assets/ai-use-item/ai-use-item.css', to: under ? 'linked/ai-use-item.css' : 'public/ai-use-item.css' }] } })
      if (!under) rmSync(join(dir, 'public/ai-use-item.css'))
      make(dir)
      const r = drift(dir)
      assert.equal(r.status, 1, r.stdout)
      assert.match(r.stderr, /symlink/)
    }
  })
  it('refuses a to that names a .git path', () => {
    const r = drift(project({ list: { copies: [{ from: 'assets/ai-use-item/ai-use-item.css', to: '.git/hooks/pre-push' }] } }))
    assert.equal(r.status, 1)
    assert.match(r.stderr, /names a \.git path/)
  })
  it('fails a copy that was edited by hand, and names it and the remedy', () => {
    const r = drift(project({ copy: `${CSS}.x{color:red}\n` }))
    assert.equal(r.status, 1)
    assert.match(r.stderr, /differs here\s+public\/ai-use-item\.css/)
    assert.match(r.stderr, /refresh-kit\.mjs/)
  })
  it('fails a copy that is missing (fail closed)', () => {
    const r = drift(project({ copy: null }))
    assert.equal(r.status, 1)
    assert.match(r.stderr, /missing\s+public\/ai-use-item\.css/)
  })
  it('fails a list that is not JSON', () => {
    const r = drift(project({ rawList: '{ nope' }))
    assert.equal(r.status, 1)
    assert.match(r.stderr, /not valid JSON/)
  })
  it('fails an empty list, which would certify nothing', () => {
    const r = drift(project({ list: { copies: [] } }))
    assert.equal(r.status, 1)
    assert.match(r.stderr, /lists no copies/)
  })
  it('fails a from the kit does not ship', () => {
    const r = drift(project({ list: { copies: [{ from: 'assets/nope.css', to: 'public/nope.css' }] } }))
    assert.equal(r.status, 1)
    assert.match(r.stderr, /not a file the kit ships/)
  })
  for (const [name, to] of [['escapes the project', '../out.css'], ['is absolute', '/etc/x.css'], ['lands inside the kit', 'verification-kit/assets/ai-use-item/ai-use-item.css'], ['lands inside the kit under a dotted name', 'verification-kit/..ai-use-item.css'], ['is a directory path', 'public/']]) {
    it(`fails a to that ${name}`, () => {
      const r = drift(project({ list: { copies: [{ from: 'assets/ai-use-item/ai-use-item.css', to }] } }))
      assert.equal(r.status, 1, r.stdout)
      assert.match(r.stderr, /kit-copies\.json/)
    })
  }
  it('fails a to listed twice', () => {
    const entry = { from: 'assets/ai-use-item/ai-use-item.css', to: 'public/ai-use-item.css' }
    const r = drift(project({ list: { copies: [entry, entry] } }))
    assert.equal(r.status, 1)
    assert.match(r.stderr, /listed twice/)
  })
})

/** The fixture canonical a refresh reads: one asset, a new version. */
function origin(dir, css) {
  const root = join(dir, 'origin')
  const kit = join(root, 'templates/verification-kit')
  mkdirSync(join(kit, 'assets/ai-use-item'), { recursive: true })
  writeFileSync(join(kit, 'assets/ai-use-item/ai-use-item.css'), css)
  writeFileSync(join(kit, 'MANIFEST.json'), JSON.stringify({ version: '2.0.0', files: { 'assets/ai-use-item/ai-use-item.css': sha(css) } }))
  return `file://${root}`
}
const refresh = (dir, css, args = []) =>
  spawnSync('node', [REFRESHER, '--kit', 'verification-kit', ...args], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, REFRESH_KIT_ORIGIN: origin(dir, css), REFRESH_KIT_SUPERSEDED: '1' },
  })

describe('refresh-kit: served copies', () => {
  it('writes the served copy from the refreshed kit file, and the drift check then passes', () => {
    const next = '.ai-use-item{display:inline-block;color:red}\n'
    const dir = project({ copy: CSS })
    const r = refresh(dir, next)
    assert.equal(r.status, 0, r.stderr)
    assert.equal(readFileSync(join(dir, 'public/ai-use-item.css'), 'utf8'), next)
    assert.match(r.stdout, /1 served copy/)
    // The drift check reads the refreshed manifest, so the pair is green again.
    assert.equal(drift(dir).status, 0)
  })
  it('creates a missing served copy and its directory', () => {
    const dir = project({ copy: null })
    assert.equal(refresh(dir, CSS).status, 0)
    assert.ok(existsSync(join(dir, 'public/ai-use-item.css')))
  })
  it('--dry-run names the copy and writes nothing', () => {
    const dir = project({ copy: null })
    const r = refresh(dir, CSS, ['--dry-run'])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /copy\s+verification-kit\/assets\/ai-use-item\/ai-use-item\.css -> public\/ai-use-item\.css/)
    assert.equal(existsSync(join(dir, 'public/ai-use-item.css')), false)
  })
  it('refuses a list that names a file the new kit does not ship, rather than skipping it', () => {
    const dir = project({ list: { copies: [{ from: 'assets/gone.css', to: 'public/gone.css' }] }, copy: null })
    const r = refresh(dir, CSS)
    assert.equal(r.status, 1)
    assert.match(r.stderr, /not a file the kit ships/)
  })
  it('writes an explicit opt-out for a project with no list, and copies nothing', () => {
    const dir = project({ list: null, copy: null })
    const r = refresh(dir, CSS)
    assert.equal(r.status, 0, r.stderr)
    assert.doesNotMatch(r.stdout, /served copy/)
    assert.match(r.stdout, /explicit opt-out/)
    assert.equal(existsSync(join(dir, 'public')), false)
    assert.match(JSON.parse(readFileSync(join(dir, 'kit-copies.json'), 'utf8')).optOut, /No AI Use item/)
  })
  it('leaves a site that already lists copies alone', () => {
    const dir = project({ copy: CSS })
    const before = readFileSync(join(dir, 'kit-copies.json'), 'utf8')
    assert.equal(refresh(dir, CSS).status, 0)
    assert.equal(readFileSync(join(dir, 'kit-copies.json'), 'utf8'), before)
  })
  it('--dry-run says it would write the opt-out and writes nothing', () => {
    const dir = project({ list: null, copy: null })
    const r = refresh(dir, CSS, ['--dry-run'])
    assert.match(r.stdout, /kit-copies\.json \(explicit opt-out\)/)
    assert.equal(existsSync(join(dir, 'kit-copies.json')), false)
  })
})

describe('the roll-out: no consumer goes red without a refresh-fixable path', () => {
  it('(a) a consumer vendored before the item existed, refreshed once, passes the drift check with no hand edit', () => {
    const dir = project({ list: null, copy: null, asset: false })
    assert.equal(drift(dir).status, 0, 'the old kit passes before the refresh')
    const r = refresh(dir, CSS)
    assert.equal(r.status, 0, r.stderr)
    const after = drift(dir)
    assert.equal(after.status, 0, after.stderr)
    assert.match(after.stdout, /opts out of the AI Use item/)
  })
  it('(b) deleting the list after a site adopts the item fails the check', () => {
    const dir = project({ copy: CSS })
    assert.equal(drift(dir).status, 0)
    rmSync(join(dir, 'kit-copies.json'))
    const r = drift(dir)
    assert.equal(r.status, 1, r.stdout)
    assert.match(r.stderr, /kit-copies\.json is missing/)
  })
  it('(b) emptying the list fails the check', () => {
    const r = drift(project({ list: { copies: [] } }))
    assert.equal(r.status, 1)
    assert.match(r.stderr, /lists no copies/)
  })
  it('(b) the opt-out a refresh writes back after a deletion fails while the site measures the item', () => {
    const dir = project({ copy: CSS })
    writeFileSync(join(dir, 'footer-align.json'), JSON.stringify({ pages: [{ rows: [{ items: [{ selector: '[data-ai-use-item]' }] }] }] }))
    rmSync(join(dir, 'kit-copies.json'))
    assert.equal(refresh(dir, CSS).status, 0)
    const r = drift(dir)
    assert.equal(r.status, 1, r.stdout)
    assert.match(r.stderr, /opted out.*measures \[data-ai-use-item\]/)
  })
  it('an opt-out with copies, or with no reason, is an error', () => {
    assert.equal(drift(project({ list: { optOut: 'x', copies: LIST.copies } })).status, 1)
    assert.equal(drift(project({ list: { optOut: ' ' } })).status, 1)
  })
})
