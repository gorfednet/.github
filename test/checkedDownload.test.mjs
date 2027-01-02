// Plan row 1.795: scripts/gates/checked-download.mjs holds a file that can be opened or run until it passes.
// Each case spawns the real script. The network, Apple's `spctl` and `xattr` are stand-ins; the archives are real, and nothing unpacks them onto the disk.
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
mkdirSync(join(box, 'odd'))
writeFileSync(join(box, 'odd/python3'), '#!/bin/sh\necho DATA\nexit 1\n', { mode: 0o755 })
mkdirSync(join(box, 'bin'))
execFileSync('python3', ['-I', '-c', String.raw`
import io, struct, tarfile, zipfile, zlib
def z(name, *files):
    with zipfile.ZipFile(name, 'w') as f:
        for n in files: f.writestr(n, 'x')
def t(name, *files, how='gz'):
    with tarfile.open(name, 'w:' + how) as f:
        for n, mode, link in files:
            i = tarfile.TarInfo(n); i.mode = mode; i.size = 0 if link else 1
            if link == 'DIR': i.type, i.size, link = tarfile.DIRTYPE, 0, None; f.addfile(i); continue
            if link: i.type, i.linkname = tarfile.SYMTYPE, link
            f.addfile(i, None if link else io.BytesIO(b'x'))
z('accent.zip', '\xc9t\xe9.csv', '\u8def\u7ebf.csv'); z('word.zip', 'json'); z('drive.zip', 'C:a.csv')
z('data.zip', 'stops.txt', 'deep/er/trips.CSV', 'README', '.DS_Store', '__MACOSX/._stops.txt', 'old\\\\windows.csv', 'donn\xe9es.csv')
z('script.zip', 'stops.txt', 'deep/er/run.sh'); z('bare.zip', 'stops.txt', 'tool'); z('none.zip'); z('only.zip', '.DS_Store')
z('hidden.zip', 'a.csv', '.claude/settings.json'); z('tells.zip', 'a.csv', 'x/CLAUDE.md'); z('pkg.zip', 'package.json'); z('up.zip', '../a.csv'); z('back.zip', 'x\\..\\..\\a.csv'); z('root.zip', '/a.csv')
for n, k in (('data.tgz', 'gz'), ('data.tbz2', 'bz2'), ('data.tar.xz', 'xz')): t(n, ('shut', 0o555, 'DIR'), ('shut/b.csv', 0o755, None), how=k)
t('link.tgz', ('a/b.csv', 0o644, '/etc/hosts')); t('up.tgz', ('../a.csv', 0o644, None))
i = zipfile.ZipInfo('a.csv'); i.create_system, i.external_attr = 3, 0o120777 << 16
with zipfile.ZipFile('link.zip', 'w') as f: f.writestr(i, '/etc/hosts')
b = open('data.zip', 'rb').read(); open('renamed.zip', 'wb').write(b.replace(b'stops.txt', b'stops.py ', 1))
open('joined.zip', 'wb').write(open('only.zip', 'rb').read() + open('tells.zip', 'rb').read().replace(b'CLAUDE', b'readme'))
class Pipe(io.RawIOBase):
    def __init__(self, f): self.f = f
    def writable(self): return True
    def write(self, b): return self.f.write(b)
with open('stream.zip', 'wb') as o, zipfile.ZipFile(Pipe(o), 'w', zipfile.ZIP_DEFLATED) as f: f.writestr('a.csv', 'x')
z('quiet.zip', '\xe9t\xe9.csv'); b = bytearray(open('quiet.zip', 'rb').read()); k = b.rindex(b'PK\x01\x02'); b[7] &= 0xf7; b[k + 9] &= 0xf7; open('quiet.zip', 'wb').write(b)
with zipfile.ZipFile('big.zip', 'w', zipfile.ZIP_LZMA) as f: f.writestr('a.csv', b'0' * 8_000_000)
open('both.zip', 'wb').write(b'#!/bin/sh\necho I RAN\nexit\n')
with zipfile.ZipFile('both.zip', 'a') as f: f.writestr('a.csv', 'x')
def tarfile_of(n):
    o = io.BytesIO()
    with tarfile.open(fileobj=o, mode='w') as f: i = tarfile.TarInfo(n); i.size = 1; f.addfile(i, io.BytesIO(b'x'))
    return o.getvalue()
raw = io.BytesIO()
with tarfile.open(fileobj=raw, mode='w') as f:
    for n in ('a.csv', 'run.sh'): i = tarfile.TarInfo(n); i.size = 1; f.addfile(i, io.BytesIO(b'x'))
whole = raw.getvalue(); b = bytearray(whole); b[1024 + 148:1024 + 156] = b'9' * 8; open('damaged.tar', 'wb').write(b)
open('after.tar', 'wb').write(tarfile_of('a.csv') + whole)
def tarof(name, member, pax=None, glob=None):
    with tarfile.open(name,'w',format=tarfile.PAX_FORMAT,pax_headers=glob or {}) as f:
        i=tarfile.TarInfo(member); i.size=1; i.pax_headers=pax or {}; f.addfile(i,io.BytesIO(b'x'))
with tarfile.open('latin.tar', 'w', format=tarfile.GNU_FORMAT, encoding='latin-1') as f: i = tarfile.TarInfo('\xc9t\xe9.csv'); i.size = 1; f.addfile(i, io.BytesIO(b'x'))
tarof('global.tar','run.sh',glob={'path':'a.csv'})
tarof('sparse.tar','x.csv',pax={'GNU.sparse.name':'run.sh','path':'a.csv'})
tarof('nul.tar','x.csv',pax={'path':'run.sh\0.csv'})
def extra(n,crc): return struct.pack('<HHBL',0x7075,5+len(n),1,zlib.crc32(crc))+n
i=zipfile.ZipInfo('a.csv'); i.extra=extra(b'run.sh',b'a.csv')
with zipfile.ZipFile('other.zip','w') as z: z.writestr(i,'x')
b=open('other.zip','rb').read(); c=b.rindex(b'PK\x01\x02'); open('local.zip','wb').write(b[:c]+b[c:].replace(struct.pack('<H',0x7075),struct.pack('<H',0x9999)))
with zipfile.ZipFile('two.zip','w') as z: z.writestr('a.csv','x'); z.writestr('run.sh','x')
# run.sh is taken out of the directory, still in the file
b=bytearray(open('two.zip','rb').read()); c=b.rindex(b'PK\x01\x02'); e=b.rindex(b'PK\x05\x06'); b2=b[:c]+b[e:]; k=b2.rindex(b'PK\x05\x06'); n=e-c
b2[k+8:k+12]=struct.pack('<HH',1,1); b2[k+12:k+16]=struct.pack('<L',struct.unpack('<L',b2[k+12:k+16])[0]-n); open('unlisted.zip','wb').write(b2)
`], { cwd: made })
for (const f of ['i.sh', 'app.dmg', 'app.pkg', 'not.zip']) writeFileSync(join(made, f), `what ${f} holds`)

// The path says what is served, and the query how.
writeFileSync(join(box, 'net.mjs'), `import { readFileSync } from 'node:fs'
globalThis.fetch = async (url) => {
  const u = new URL(url), q = u.searchParams
  if (q.get('loop')) return new Response(null, { status: 302, headers: { location: url } })
  if (q.get('to')) return new Response(null, { status: 302, headers: { location: q.get('to') } })
  if (q.get('hang')) setInterval(() => {}, 1_000)
  if (q.get('hang')) return new Response(new ReadableStream({ start: (c) => c.enqueue(Buffer.from('half')) }))
  if (q.get('status') && q.get('open')) return setInterval(() => {}, 1_000), new Response(new ReadableStream({}), { status: 404 })
  if (q.get('status')) return new Response('no', { status: Number(q.get('status')) })
  return new Response(readFileSync(${JSON.stringify(made)} + u.pathname))
}
`)
for (const [name, text] of [['spctl', `echo "$*" >> '${box}/spctl.txt'; echo "$APPLE" >&2; exit "$APPLE_EXIT"`], ['xattr', `echo "$*" >> '${box}/xattr.txt'; exit "$MARK_EXIT"`]]) {
  writeFileSync(join(box, 'bin', name), `#!/bin/sh\n${text}\n`)
  chmodSync(join(box, 'bin', name), 0o755)
}

let runs = 0
function get(address, name, { args = [], env = {}, there, prepare = () => {}, home = join(box, `home${runs++}`) } = {}) {
  mkdirSync(join(home, '.cache/checked-download/held'), { recursive: true })
  prepare(join(home, '.cache/checked-download'))
  const to = join(home, name)
  if (there) writeFileSync(to, there)
  const r = spawnSync(process.execPath, ['--import', join(box, 'net.mjs'), resolve('scripts/gates/checked-download.mjs'), address, to, ...args], {
    cwd: home, encoding: 'utf8', timeout: 20_000, killSignal: 'SIGKILL', env: { ...process.env, PATH: `${join(box, 'bin')}:${process.env.PATH}`, HOME: home, APPLE_EXIT: '3', MARK_EXIT: '0', CHECKED_DOWNLOAD_SPARE: '0', ...env },
  })
  const held = join(home, '.cache/checked-download/held')
  const kept = existsSync(held) ? readdirSync(held) : []
  const log = join(home, '.claude/hooks/new-packages/passed.jsonl')
  const logged = existsSync(log) && statSync(log).isFile()
  return { code: r.status, text: r.stdout + r.stderr, to, arrived: existsSync(to), kept: kept.map((d) => readdirSync(join(held, d)).map((f) => join(held, d, f))), log: logged ? readFileSync(log, 'utf8') : '' }
}
const APPLE = { APPLE: 'app: accepted\nsource=Notarized Developer ID', APPLE_EXIT: '0' }

// Name, mode and contents of every file in an archive, in order of name.
const LISTED = `
import json, sys, tarfile, zipfile
p = sys.argv[1]
if p.endswith('zip'): z = zipfile.ZipFile(p); got = [[i.filename, i.external_attr >> 16 & 0o777, z.read(i).decode()] for i in z.infolist()]
else: t = tarfile.open(p); got = [[i.name, i.mode, t.extractfile(i).read().decode()] for i in t]
print(json.dumps(sorted(got, key=lambda g: g[0].lower())))`

const PASSED = [
  ['an archive of data', 'https://city.test/data.zip', 'data.zip', {}, /only data/, ['deep/er/trips.CSV', 'donn\xe9es.csv', 'old/windows.csv', 'README', 'stops.txt']],
  ['an older tar with accents in Latin-1', 'https://city.test/latin.tar', 'data.tar', {}, /only data/],
  ['an archive with names in French and Chinese', 'https://city.test/accent.zip', 'data.zip', {}, /only data/, ['\xc9t\xe9.csv', '\u8def\u7ebf.csv']],
  ['a tar of data', 'https://city.test/data.tgz', 'data.tgz', {}, /only data/, ['shut/b.csv']], ['a bz2 tar of data', 'https://city.test/data.tbz2', 'data.tbz2', {}, /only data/, ['shut/b.csv']], ['an xz tar of data', 'https://city.test/data.tar.xz', 'data.tar.xz', {}, /only data/, ['shut/b.csv']],
  ['the listed data of a script with a zip at its end', 'https://city.test/both.zip', 'x.zip', {}, /only data/, ['a.csv']], ['the listed data of two zips joined', 'https://city.test/joined.zip', 'x.zip', {}, /only data/, ['a.csv', 'x/readme.md']],
  ['one name of a file with two in a zip', 'https://city.test/other.zip', 'x.zip', {}, /only data/, ['a.csv']], ['the same, only beside the file', 'https://city.test/local.zip', 'x.zip', {}, /only data/, ['a.csv']],
  ['what a zip lists and not what it hides', 'https://city.test/unlisted.zip', 'x.zip', {}, /only data/, ['a.csv']], ['a zip as Finder streams it', 'https://city.test/stream.zip', 'x.zip', {}, /only data/, ['a.csv']],
  ['one name of a file with two in a tar', 'https://city.test/global.tar', 'x.tar', {}, /only data/, ['a.csv']], ['the same, with a name for sparse files', 'https://city.test/sparse.tar', 'x.tar', {}, /only data/, ['a.csv']],
  ['names that are UTF-8 and don\'t say so', 'https://city.test/quiet.zip', 'x.zip', {}, /only data/, ['\xe9t\xe9.csv']],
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
  ['a script with a zip at its end, called a tar', 'https://city.test/both.zip', 'x.tgz', {}, /cannot read/],
  ['the same called a tar that runs', 'https://city.test/both.zip', 'setup.tar.sh', {}, /nothing vouches/],
  ['a zip with two names for one file', 'https://city.test/renamed.zip', 'x.zip', {}, /and header .* differ/],
  ['a tar with a name cut short', 'https://city.test/nul.tar', 'x.tar', {}, /a name cut short/], ['a tar after a tar', 'https://city.test/after.tar', 'x.tar', {}, /goes on after/],
  ['a file called json', 'https://city.test/word.zip', 'x.zip', {}, /json, which is not a kind/], ['a path to a drive', 'https://city.test/drive.zip', 'x.zip', {}, /leads out/],
  ['an archive when there is no python3', 'https://city.test/data.zip', 'x.zip', { env: { PATH: join(box, 'bin') } }, /python3: ENOENT/],
  ['an archive python3 ends badly on', 'https://city.test/data.zip', 'x.zip', { env: { PATH: `${join(box, 'odd')}:${process.env.PATH}` } }, /python3: 1/],
  ['an archive whose data has no room', 'https://city.test/big.zip', 'x.zip', { env: { CHECKED_DOWNLOAD_MAX: '4000' } }, /more room than the disk has/],
  ['a tar that goes on after a damaged entry', 'https://city.test/damaged.tar', 'x.tar', {}, /goes on after its last entry/],
  ['a zip called a tar', 'https://city.test/data.zip', 'x.tar', {}, /cannot read/],
  ['an archive of nothing', 'https://city.test/none.zip', 'x.zip', {}, /no files/], ['an archive of a Finder file', 'https://city.test/only.zip', 'x.zip', {}, /no files/],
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
  ['an error that never ends', 'https://city.test/data.zip?status=404&open=1', {}, /HTTP 404/],
  ['a GitHub release', 'https://github.com/a/b/releases/download/v1/x.zip', {}, /install-guard checks those/],
  ['a file past the limit', 'https://city.test/data.zip', { env: { CHECKED_DOWNLOAD_MAX: '20' } }, /the most this disk/],
  ['an app that can\'t be marked', 'https://app.test/app.pkg', { name: 'x.pkg', env: { ...APPLE, MARK_EXIT: '1' } }, /could not be marked/],
  ['a file whose pass can\'t be written down', 'https://city.test/data.zip', { prepare: (d) => mkdirSync(join(d, '../../.claude/hooks/new-packages/passed.jsonl'), { recursive: true }) }, /nothing was kept/],
  ['a file for a folder that isn\'t there', 'https://city.test/data.zip', { name: 'no/x.zip' }, /there is no folder/],
  ['a name with a line break', 'https://app.test/app.pkg', { name: 'x\nsource=Notarized Developer ID\n.pkg', env: APPLE }, /control character/],
  ['a disk with too little room', 'https://city.test/data.zip', { env: { CHECKED_DOWNLOAD_SPARE: '9e18' } }, /0\.0 GB, the most this disk/],
  ['a file sent on in a circle', 'https://city.test/a?loop=1', {}, /redirects too often/],
  ['a package from PyPI', 'https://pypi.org/x.zip', {}, /install-guard checks those/],
  ['a package from npm', 'https://registry.npmjs.org/x/-/x-1.0.0.tgz', {}, /install-guard checks those/],
  ['an option it doesn\'t have', 'https://city.test/data.zip', { args: ['--force'] }, /usage/],
]

describe('checked-download', () => {
  for (const [what, address, name, how, why, files] of PASSED) {
    it(`passes ${what}`, () => {
      const r = get(address, name, how)
      assert.match(r.text, why)
      assert.deepEqual([r.code, r.arrived, r.kept], [0, true, []])
      const hash = (f) => createHash('sha256').update(readFileSync(f)).digest('hex')
      assert.deepEqual([JSON.parse(r.log).hash, JSON.parse(r.log).came], [`sha256:${hash(r.to)}`, hash(join(made, new URL(address).pathname))])
      if (!files) return
      assert.deepEqual(JSON.parse(execFileSync('python3', ['-I', '-c', LISTED, r.to], { encoding: 'utf8' })), files.map((f) => [f, 0o644, 'x']))
      assert.doesNotMatch(readFileSync(r.to, 'latin1'), /run\.sh|I RAN|DS_Store/)
    })
  }
  it('asks Apple about one file once in 2 days, and about another file under the same name at once', () => {
    const home = join(box, 'again')
    const record = join(home, '.claude/hooks/new-packages/passed.jsonl')
    const asked = (address, name, env = APPLE) => {
      writeFileSync(join(box, 'spctl.txt'), '')
      const r = get(address, name, { home, env })
      return [r.code, readFileSync(join(box, 'spctl.txt'), 'utf8').split('\n').length - 1]
    }
    assert.deepEqual(asked('https://app.test/app.dmg', '1.dmg'), [0, 1])
    assert.deepEqual(asked('https://app.test/app.dmg', '2.dmg', {}), [0, 0])
    assert.deepEqual(asked('https://app.test/app.dmg', '3.pkg', {}), [1, 1], 'judged as another kind')
    assert.deepEqual(asked('https://app.test/app.pkg', '4.dmg', {}), [1, 1], 'another file')
    writeFileSync(record, readFileSync(record, 'utf8').replace(/"at":"[^"]+"/, `"at":"${new Date(Date.now() - 2 * 86_400_000).toISOString()}"`))
    assert.deepEqual(asked('https://app.test/app.dmg', '5.dmg', {}), [1, 1], '2 days on')
  })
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
    for (const f of ['app.dmg', 'app.pkg']) get(`https://app.test/${f}`, f, { env: APPLE })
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
  for (const [when, address, name, slow] of [['fetching', 'https://city.test/x?hang=1', 'x.zip'], ['reading an archive', 'https://city.test/data.zip', 'x.zip', 'python3'], ['asking Apple', 'https://app.test/app.pkg', 'x.pkg', 'spctl']]) {
    it(`leaves nothing when it is stopped while ${when}`, async () => {
      const home = join(box, `stopped ${when}`)
      const held = join(home, '.cache/checked-download/held')
      mkdirSync(held, { recursive: true })
      // Says it has started, then takes a while, then vouches.
      if (slow) writeFileSync(join(home, slow), `#!/bin/sh\necho $$ > '${home}/started'\n${slow === 'spctl' ? 'sleep 1; echo source=Notarized Developer ID >&2' : 'exec sleep 60'}\n`, { mode: 0o755 })
      const child = spawn(process.execPath, ['--import', join(box, 'net.mjs'), resolve('scripts/gates/checked-download.mjs'), address, join(home, name)], { env: { ...process.env, PATH: `${home}:${join(box, 'bin')}:${process.env.PATH}`, HOME: home, MARK_EXIT: '0', CHECKED_DOWNLOAD_SPARE: '0' } })
      const closed = new Promise((done) => child.on('close', done))
      const begun = () => (slow ? existsSync(join(home, 'started')) && readFileSync(join(home, 'started'), 'utf8') : readdirSync(held).flatMap((d) => readdirSync(join(held, d))).length)
      while (child.exitCode === null && !begun()) await new Promise((done) => setTimeout(done, 20))
      child.kill('SIGTERM')
      assert.equal(await closed, 2)
      assert.deepEqual([readdirSync(held), existsSync(join(home, name))], [[], false])
      // Killed isn't yet gone: the system still has to collect it once the script has ended. One that lives sleeps for a minute.
      const lives = () => { try { return process.kill(Number(readFileSync(join(home, 'started'), 'utf8')), 0) } catch (err) { return err.code !== 'ESRCH' } }
      for (const end = Date.now() + 5000; slow === 'python3' && lives() && Date.now() < end; ) await new Promise((done) => setTimeout(done, 20))
      if (slow === 'python3') assert.equal(lives(), false)
    })
  }
})
