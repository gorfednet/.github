// Plan row 1.795: scripts/gates/checked-download.mjs holds a file that can be opened or run until it passes.
// Each case spawns the real script. The network, Apple's `spctl` and `xattr` are stand-ins; the archives are real, and nothing unpacks them.
import '../scripts/lib/tempDir.mjs'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const box = realpathSync(mkdtempSync(join(tmpdir(), 'checked-download-')))
const made = join(box, 'made')
mkdirSync(made)
mkdirSync(join(box, 'bin'))
execFileSync('python3', ['-I', '-c', String.raw`
import io, sys, tarfile, zipfile
def z(name, *files):
    with zipfile.ZipFile(name, 'w') as f:
        for n in files: f.writestr(n, 'x')
def t(name, *files):
    with tarfile.open(name, 'w:gz') as f:
        for n, mode, link in files:
            i = tarfile.TarInfo(n); i.mode = mode; i.size = 0 if link else 1
            if link == 'DIR': i.type, i.size, link = tarfile.DIRTYPE, 0, None; f.addfile(i); continue
            if link: i.type, i.linkname = tarfile.SYMTYPE, link
            f.addfile(i, None if link else io.BytesIO(b'x'))
z('data.zip', 'stops.txt', 'deep/er/trips.CSV', 'README', '.DS_Store', '__MACOSX/._stops.txt', 'old\\\\windows.csv', 'donn\xe9es.csv')
z('script.zip', 'stops.txt', 'deep/er/run.sh'); z('bare.zip', 'stops.txt', 'tool'); z('none.zip'); z('only.zip', '.DS_Store')
z('hidden.zip', 'a.csv', '.claude/settings.json'); z('tells.zip', 'a.csv', 'x/CLAUDE.md'); z('pkg.zip', 'package.json'); z('up.zip', '../a.csv'); z('back.zip', 'x\\..\\..\\a.csv'); z('root.zip', '/a.csv')
t('data.tgz', ('shut', 0o555, 'DIR'), ('shut/b.csv', 0o444, None)); t('link.tgz', ('a/b.csv', 0o644, '/etc/hosts')); t('up.tgz', ('../a.csv', 0o644, None))
i = zipfile.ZipInfo('a.csv'); i.create_system, i.external_attr = 3, 0o120777 << 16
with zipfile.ZipFile('link.zip', 'w') as f: f.writestr(i, '/etc/hosts')
b = open('data.zip', 'rb').read(); open('renamed.zip', 'wb').write(b.replace(b'stops.txt', b'stops.py ', 1))
open('both.zip', 'wb').write(b'#!/bin/sh\necho I RAN\nexit\n')
with zipfile.ZipFile('both.zip', 'a') as f: f.writestr('a.csv', 'x')
raw = io.BytesIO()
with tarfile.open(fileobj=raw, mode='w') as f:
    for n in ('a.csv', 'run.sh'): i = tarfile.TarInfo(n); i.size = 1; f.addfile(i, io.BytesIO(b'x'))
b = bytearray(raw.getvalue()); b[1024 + 148:1024 + 156] = b'9' * 8; open('damaged.tar', 'wb').write(b)
`], { cwd: made })
for (const f of ['i.sh', 'app.dmg', 'app.pkg', 'not.zip']) writeFileSync(join(made, f), `what ${f} holds`)

// The path says what is served, and the query how.
writeFileSync(join(box, 'net.mjs'), `import { readFileSync } from 'node:fs'
globalThis.fetch = async (url) => {
  const u = new URL(url), q = u.searchParams
  if (q.get('to')) return new Response(null, { status: 302, headers: { location: q.get('to') } })
  if (q.get('hang')) setInterval(() => {}, 1_000)
  if (q.get('hang')) return new Response(new ReadableStream({ start: (c) => c.enqueue(Buffer.from('half')) }))
  if (q.get('status')) return new Response('no', { status: Number(q.get('status')) })
  return new Response(readFileSync(${JSON.stringify(made)} + u.pathname))
}
`)
for (const [name, text] of [['spctl', `echo "$*" >> '${box}/spctl.txt'; echo "$APPLE" >&2; exit "$APPLE_EXIT"`], ['xattr', `echo "$*" >> '${box}/xattr.txt'; exit "$MARK_EXIT"`]]) {
  writeFileSync(join(box, 'bin', name), `#!/bin/sh\n${text}\n`)
  chmodSync(join(box, 'bin', name), 0o755)
}

let runs = 0
function get(address, name, { args = [], env = {}, there, prepare = () => {} } = {}) {
  const home = join(box, `home${runs++}`)
  mkdirSync(join(home, '.cache/checked-download/held'), { recursive: true })
  prepare(join(home, '.cache/checked-download'))
  const to = join(home, name)
  if (there) writeFileSync(to, there)
  const r = spawnSync(process.execPath, ['--import', join(box, 'net.mjs'), resolve('scripts/gates/checked-download.mjs'), address, to, ...args], {
    cwd: home, encoding: 'utf8', env: { ...process.env, PATH: `${join(box, 'bin')}:${process.env.PATH}`, HOME: home, APPLE_EXIT: '3', MARK_EXIT: '0', ...env },
  })
  const held = join(home, '.cache/checked-download/held')
  const kept = existsSync(held) ? readdirSync(held) : []
  const log = join(home, '.cache/checked-download/passed.jsonl')
  const logged = existsSync(log) && statSync(log).isFile()
  return { code: r.status, text: r.stdout + r.stderr, to, arrived: existsSync(to), kept: kept.map((d) => readdirSync(join(held, d)).map((f) => join(held, d, f))), log: logged ? readFileSync(log, 'utf8') : '' }
}
const APPLE = { APPLE: 'app: accepted\nsource=Notarized Developer ID', APPLE_EXIT: '0' }

const PASSED = [
  ['an archive of data', 'https://city.test/data.zip', 'data.zip', {}, /only data/],
  ['a tar of data', 'https://city.test/data.tgz', 'data.tgz', {}, /only data/],
  ['a notarized disk image', 'https://app.test/app.dmg', 'app.dmg', { env: APPLE }, /notarized/],
  ['a notarized installer', 'https://app.test/app.pkg', 'app.pkg', { env: APPLE }, /notarized/],
]
const HELD = [
  ['a script deep in an archive', 'https://city.test/script.zip', 'x.zip', {}, /run\.sh, which is not a kind of data/],
  ['a program with no ending', 'https://city.test/bare.zip', 'x.zip', {}, /holds tool/],
  ['a link out of a tar', 'https://city.test/link.tgz', 'x.tgz', {}, /b\.csv, which is a link/],
  ['a link out of a zip', 'https://city.test/link.zip', 'x.zip', {}, /a\.csv, which is a link/],
  ['a path out of a zip, as Windows writes it', 'https://city.test/back.zip', 'x.zip', {}, /leads out/],
  ['a path out of a zip', 'https://city.test/up.zip', 'x.zip', {}, /leads out/], ['a path out of a tar', 'https://city.test/up.tgz', 'x.tgz', {}, /leads out/], ['a path from the root', 'https://city.test/root.zip', 'x.zip', {}, /leads out/],
  ['settings a session would read', 'https://city.test/hidden.zip', 'x.zip', {}, /settings\.json, which is hidden/],
  ['instructions a session would read', 'https://city.test/tells.zip', 'x.zip', {}, /CLAUDE\.md, which tells a tool/], ['a package to install', 'https://city.test/pkg.zip', 'x.zip', {}, /package\.json, which tells a tool/],
  ['a script with a zip at its end', 'https://city.test/both.zip', 'x.zip', {}, /not a zip from its first byte/], ['the same called a tar', 'https://city.test/both.zip', 'x.tgz', {}, /cannot read/],
  ['the same called a tar that runs', 'https://city.test/both.zip', 'setup.tar.sh', {}, /nothing vouches/],
  ['a zip with two names for one file', 'https://city.test/renamed.zip', 'x.zip', {}, /cannot read/],
  ['a tar that goes on after a damaged entry', 'https://city.test/damaged.tar', 'x.tar', {}, /goes on after a damaged entry/],
  ['a zip called a tar', 'https://city.test/data.zip', 'x.tar', {}, /cannot read/],
  ['an archive of nothing', 'https://city.test/none.zip', 'x.zip', {}, /cannot read/], ['an archive of a Finder file', 'https://city.test/only.zip', 'x.zip', {}, /no files/],
  ['something else called a zip', 'https://city.test/not.zip', 'x.zip', {}, /not a zip/],
  ['a script', 'https://city.test/i.sh', 'i.sh', {}, /nothing vouches/],
  ['a script saved as data', 'https://city.test/i.sh', 'i.csv', {}, /nothing vouches/],
  ['an app Apple doesn\'t know', 'https://app.test/app.dmg', 'app.dmg', { env: { APPLE: 'app: rejected\nsource=Unnotarized Developer ID' } }, /no notarization/],
  ['an app that is signed and not notarized', 'https://app.test/app.pkg', 'app.pkg', { env: { APPLE: 'app: accepted\nsource=Developer ID', APPLE_EXIT: '0' } }, /no notarization/],
  ['an app Apple refuses, whatever it prints', 'https://app.test/app.dmg', 'app.dmg', { env: { APPLE: 'source=Notarized Developer ID' } }, /no notarization/],
  ['an app named as if notarized', 'https://app.test/app.pkg', 'source=Notarized Developer ID.pkg', { env: { APPLE: 'source=Notarized Developer ID.pkg: accepted\nsource=Developer ID', APPLE_EXIT: '0' } }, /no notarization/],
]
const NOTHING = [
  ['plain http', 'http://city.test/data.zip', {}, /not a plain https/],
  ['sent on to plain http', 'https://city.test/data.zip?to=http://city.test/data.zip', {}, /not a plain https/],
  ['a name and password', 'https://a:b@example.com/data.zip', {}, /not a plain https/],
  ['a server\'s error', 'https://city.test/data.zip?status=404', {}, /HTTP 404/],
  ['a GitHub release', 'https://github.com/a/b/releases/download/v1/x.zip', {}, /install-guard checks those/],
  ['a file past the limit', 'https://city.test/data.zip', { env: { CHECKED_DOWNLOAD_MAX: '20' } }, /the most this disk/],
  ['an app that can\'t be marked', 'https://app.test/app.pkg', { name: 'x.pkg', env: { ...APPLE, MARK_EXIT: '1' } }, /could not be marked/],
  ['a file whose pass can\'t be written down', 'https://city.test/data.zip', { prepare: (d) => mkdirSync(join(d, 'passed.jsonl')) }, /nothing was kept/],
  ['a file for a folder that isn\'t there', 'https://city.test/data.zip', { name: 'no/x.zip' }, /there is no folder/],
  ['a package from npm', 'https://registry.npmjs.org/x/-/x-1.0.0.tgz', {}, /install-guard checks those/],
  ['an option it doesn\'t have', 'https://city.test/data.zip', { args: ['--force'] }, /usage/],
]

describe('checked-download', () => {
  for (const [what, address, name, how, why] of PASSED) {
    it(`passes ${what}`, () => {
      const r = get(address, name, how)
      assert.match(r.text, why)
      assert.deepEqual([r.code, r.arrived, r.kept], [0, true, []])
      assert.equal(JSON.parse(r.log).sha256, createHash('sha256').update(readFileSync(r.to)).digest('hex'))
    })
  }
  for (const [what, address, name, how, why] of HELD) {
    it(`holds ${what}`, () => {
      const r = get(address, name, how)
      assert.match(r.text, why)
      assert.deepEqual([r.code, r.arrived, r.log], [1, false, ''])
      assert.equal(r.kept.length, 1)
      assert.equal(r.kept[0].length, 1)
      assert.equal(statSync(r.kept[0][0]).mode & 0o777, 0o600)
    })
  }
  for (const [what, address, how, why] of NOTHING) {
    it(`keeps nothing of ${what}`, () => {
      const r = get(address, how.name ?? 'x.zip', how)
      assert.match(r.text, why)
      assert.deepEqual([r.code, r.arrived, r.kept, r.log], [2, false, [], ''])
    })
  }
  it('leaves a file that is there already as it was', () => {
    const r = get('https://city.test/data.zip', 'x.zip', { there: 'mine' })
    assert.equal(r.code, 2)
    assert.equal(readFileSync(r.to, 'utf8'), 'mine')
  })
  it('marks an app as a browser would, so macOS looks again when it is opened', () => {
    const { to } = get('https://app.test/app.dmg', 'app.dmg', { env: APPLE })
    assert.ok(readFileSync(join(box, 'xattr.txt'), 'utf8').includes(`com.apple.quarantine 0081;00000000;checked-download; ${to}`))
  })
  it('asks Apple about an image as it is opened, and about an installer as it is installed', () => {
    const asked = readFileSync(join(box, 'spctl.txt'), 'utf8')
    assert.match(asked, /^--assess -t open --context context:primary-signature --verbose=2 \S+\/app\.dmg$/m)
    assert.match(asked, /^--assess -t install --verbose=2 \S+\/app\.pkg$/m)
  })
  it('clears what was held over a week ago, and one it can\'t clear stops nothing', () => {
    const week = (folder, days) => utimesSync(folder, new Date(), new Date(Date.now() - days * 86_400_000))
    const { code, kept } = get('https://city.test/data.zip', 'x.zip', { prepare: (d) => {
      for (const [name, days] of [['d-old', 8], ['d-new', 6], ['d-stuck', 8]]) {
        mkdirSync(join(d, 'held', name, 'in'), { recursive: true })
        writeFileSync(join(d, 'held', name, 'in/f'), '')
        if (name === 'd-stuck') chmodSync(join(d, 'held', name, 'in'), 0o555)
        week(join(d, 'held', name), days)
      }
    } })
    assert.equal(code, 0)
    assert.equal(kept.flat().filter((f) => f.includes('d-old')).length, 0)
    assert.equal(kept.flat().filter((f) => f.includes('d-new')).length, 1)
  })
  it('leaves nothing when it is stopped half way', async () => {
    const home = join(box, 'stopped')
    const held = join(home, '.cache/checked-download/held')
    mkdirSync(held, { recursive: true })
    const child = spawn(process.execPath, ['--import', join(box, 'net.mjs'), resolve('scripts/gates/checked-download.mjs'), 'https://city.test/x?hang=1', join(home, 'x.zip')], { env: { ...process.env, HOME: home } })
    const closed = new Promise((done) => child.on('close', done))
    while (readdirSync(held).flatMap((d) => readdirSync(join(held, d))).length === 0) await new Promise((done) => setTimeout(done, 20))
    child.kill('SIGTERM')
    await closed
    assert.deepEqual(readdirSync(held), [])
  })
})
