#!/usr/bin/env node
/**
 * Downloads a file that can be opened or run, and holds it back until it passes (plan row 1.795).
 *
 *   node checked-download.mjs <https address> <file>
 *
 * For what nobody can be asked about beforehand. install-guard.py is to refuse curl for those and name this. A GitHub
 * release, a file from a publisher on the hook's list, and a package from npm or PyPI are checked by that hook as they
 * are typed.
 *
 * The file lands alone in an empty folder, ~/.cache/checked-download/held/<random>/, readable and not runnable. It
 * goes to <file> when one of these is true, and stays there otherwise:
 *   1. it is a disk image or a macOS installer that Apple has notarized, by this Mac's own reading;
 *   2. it is a zip or tar that lists data and nothing else, by the name and kind of every file. Then <file> is a new
 *      archive with just those files, written here, and the one that came is dropped.
 *
 * Exit 0: it passed and is at <file>. 1: it is held, and why. 2: nothing was kept. A large file takes longer than a
 * session's command may: run it in the background.
 * Nobody is sent the file. macOS may ask Apple about an app by its hash. Apple's answer says whose a file is and that
 * Apple found no malware in it, not that it is harmless.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants, copyFileSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statfsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { addToRecord, printable, readRecord } from './known-malware-lib.mjs'

const MAX_BYTES = Number(process.env.CHECKED_DOWNLOAD_MAX) || 8e9
const SPARE_BYTES = Number(process.env.CHECKED_DOWNLOAD_SPARE ?? 5e9) // left free on the disk, whatever is fetched
const ARCHIVE = /\.(zip|tgz|tbz2?|txz|tar|tar\.(gz|bz2|xz))$/i

/**
 * Writes a new archive holding the data in the one that came, or says what in it isn't data. The one that came is never
 * passed on: two programs can read one archive and see different files, links or names, and only one of them would have
 * been checked. What leaves here was written by this, from the names it judged and the bytes it read, with every file a
 * plain one. Nothing is unpacked onto the disk.
 */
const REWRITE = String.raw`
import os, re, shutil, stat, sys, tarfile, zipfile
DATA = set('csv tsv txt json jsonl geojson ndjson xml kml gpx md html htm pdf xlsx pbf shp shx dbf prj cpg sbn sbx qpj qix tfw gpkg parquet png jpg jpeg webp gif tif tiff ttf otf woff woff2'.split())
PLAIN = {'readme', 'license', 'licence', 'copying', 'notice', 'version', 'changelog'}
# These are data by their ending, and tell a tool or a session what to run once they are in a project.
TELLS = re.compile(r'(package(-lock)?|npm-shrinkwrap|composer|deno|[jt]sconfig|nodemon|turbo|vercel|firebase|jest\.config|project)\.json|(claude|agents|gemini|skill)(\.local)?\.md|cmakelists\.txt|.*(requirements|constraints).*\.txt|(pom|build)\.xml', re.I)
path, new, most = sys.argv[1], sys.argv[2], float(sys.argv[3])
name = path.lower()
how = 'zip' if name.endswith('.zip') else 'gz' if name.endswith('gz') else 'bz2' if name.endswith(('bz2', 'tbz')) else 'xz' if name.endswith('xz') else ''
def from_zip():
    with zipfile.ZipFile(path) as z:
        for i in z.infolist():
            n = i.orig_filename
            if not i.flag_bits & 0x800: # many zips hold UTF-8 names and don't say so
                try: n = n.encode('cp437').decode('utf-8')
                except ValueError: pass
            yield n, n[-1:] in ('/', '\\'), stat.S_IFMT(i.external_attr >> 16) in (0, stat.S_IFREG, stat.S_IFDIR), i.file_size, i.date_time, lambda: z.open(i)
def from_tar():
    with tarfile.open(path, 'r:' + how) as t:
        for i in t: yield i.name, i.isdir(), i.isfile() or i.isdir(), i.size, i.mtime, lambda: t.extractfile(i)
        t.fileobj.seek(t.offset)
        for rest in iter(lambda: t.fileobj.read(1 << 20), b''):
            if rest.strip(b'\0'): raise ValueError('it goes on after its last entry')
def main(raw):
    class Limited:
        def __init__(self, f): self.f = f
        def read(self, n):
            if raw.tell() > most: raise ValueError('its data takes more room than the disk has')
            return self.f.read(n)
    fast = {'gz': {'compresslevel': 6}, 'xz': {'preset': 1}}.get(how, {})
    files = 0
    with zipfile.ZipFile(raw, 'w', zipfile.ZIP_DEFLATED) if how == 'zip' else tarfile.open(fileobj=raw, mode='w:' + how, format=tarfile.GNU_FORMAT, **fast) as out:
        for entry, folder, plain, size, when, data in from_zip() if how == 'zip' else from_tar():
            parts = [p for p in re.split(r'[/\\]', entry) if p not in ('', '.')]
            last = parts[-1] if parts else ''
            if '\0' in entry: return entry, 'has a name cut short'
            if re.match(r'[/\\]|[A-Za-z]:', entry) or '..' in parts: return entry, 'has a path that leads out of its folder'
            if not plain: return entry, 'is a link or a device'
            if last == '.DS_Store' or last.startswith('._'): continue # Finder's own, left out of the new one
            if any(p.startswith('.') for p in parts): return entry, 'is hidden, as settings are'
            if folder: continue
            if TELLS.fullmatch(last): return entry, 'tells a tool what to run'
            if ('.' not in last or last.rpartition('.')[2].lower() not in DATA) and last.lower() not in PLAIN: return entry, 'is not a kind of data file'
            with data() as f:
                if how == 'zip':
                    i = zipfile.ZipInfo('/'.join(parts), when)
                    i.compress_type, i.external_attr = zipfile.ZIP_DEFLATED, (stat.S_IFREG | 0o644) << 16
                    with out.open(i, 'w', force_zip64=size > 1 << 30) as to: shutil.copyfileobj(Limited(f), to, 1 << 20)
                else:
                    i = tarfile.TarInfo('/'.join(parts))
                    i.size, i.mtime = size, int(when)
                    out.addfile(i, Limited(f))
            files += 1
    return None if files else ('', 'no files to vouch for')
os.umask(0o077)
try:
    with open(new, 'xb') as raw: found = main(raw)
except Exception as err:
    found = '', 'something this cannot read: ' + (str(err) or type(err).__name__)
print(ascii(found[0])[1:-1][:120] + (', which ' if found[0] else '') + ascii(found[1])[1:-1] if found else 'DATA')
`

/** Writes the data in an archive to `fresh`, and says why it can't, or null. */
async function rewrite(file, fresh, most) {
  const child = spawn('python3', ['-I', '-c', REWRITE, file, fresh, most], { env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'ignore'], timeout: 1_500_000, killSignal: 'SIGKILL' })
  stop = () => child.kill('SIGKILL')
  let said = ''
  child.stdout.setEncoding('utf8').on('data', (d) => (said += d))
  const how = await new Promise((done) => child.on('error', (err) => done(err.code)).on('close', (code, signal) => done(signal ?? code)))
  if (how === 0 && said.trim() === 'DATA') return null
  rmSync(fresh, { force: true })
  return how === 0 ? `it holds ${printable(said.trim())}` : `it could not be read through (python3: ${how})`
}
let stop = () => {}

/** Runs one of macOS's own tools on a file it is given by full path. */
const tool = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 120_000 })

/** Does Apple vouch for it? `spctl` reads the signature and the notarization ticket, with no opening. */
function notarized(file) {
  const how = /\.dmg$/i.test(file) ? ['-t', 'open', '--context', 'context:primary-signature'] : ['-t', 'install']
  const r = tool('spctl', ['--assess', ...how, '--verbose=2', file])
  return r.status === 0 && /^source=(Notarized Developer ID|Apple System|Mac App Store)$/m.test(r.stderr + r.stdout)
}

/** Fetches to `file`, and says its hash. Every address on the way has to be https. */
async function fetchTo(address, file, dest) {
  let url = new URL(address)
  let res
  for (let hops = 0; ; hops++) {
    if (url.protocol !== 'https:' || url.username) throw new Error(`${url.protocol}//${url.host} is not a plain https address`)
    res = await fetch(url, { redirect: 'manual', headers: { 'accept-encoding': 'identity' }, signal: AbortSignal.timeout(1_800_000) })
    if (res.status < 300 || res.status > 399) break
    if (hops === 5 || !res.headers.get('location')) throw new Error('it redirects too often, or to nowhere')
    url = new URL(res.headers.get('location'), url)
  }
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}, with nothing to keep`)
  const free = Math.min(...[file, dest].map((f) => statfsSync(dirname(f))).map((d) => d.bavail * d.bsize))
  const most = Math.max(0, Math.min(MAX_BYTES, (free - SPARE_BYTES) / 3)) // what came, what is written from it, and the copy that leaves
  const tooBig = () => new Error(`it is over ${(most / 1e9).toFixed(1)} GB, the most this disk has room to check`)
  if (Number(res.headers.get('content-length')) > most) throw tooBig()
  const hash = createHash('sha256')
  let size = 0
  const count = new Transform({
    transform(chunk, _, next) {
      size += chunk.length
      hash.update(chunk)
      next(size > most ? tooBig() : null, chunk)
    },
  })
  await pipeline(Readable.fromWeb(res.body), count, createWriteStream(file, { flags: 'wx', mode: 0o600 }))
  return { came: hash.digest('hex'), most }
}

/** A file is in the record by its own hash, under the kind it was judged as. */
const passOf = (file, sha256) => ({ name: extname(file).toLowerCase(), version: '', hash: `sha256:${sha256}` })

/** Why it passes and which file to hand over, or what holds it. */
async function judge(file, most, came, record) {
  if (/\.(dmg|pkg)$/i.test(file) && record.find('file', passOf(file, came))?.fresh) return { passed: 'notarized by Apple, which was asked about this same file in the last 2 days', from: file }
  if (/\.(dmg|pkg)$/i.test(file)) return notarized(file) ? { passed: 'notarized by Apple', from: file } : { held: 'this Mac finds no notarization by Apple on it' }
  if (!ARCHIVE.test(file)) return { held: 'nothing vouches for it' }
  const from = join(dirname(file), '.new')
  const held = await rewrite(file, from, most)
  return held ? { held } : { passed: "only data in it. The archive was written again with just that, so its checksum isn't the publisher's", from }
}

async function hashOf(file) {
  const hash = createHash('sha256')
  await pipeline(createReadStream(file), hash)
  return hash.digest('hex')
}

async function download(address, to) {
  if (/(^|\.)(github\.com|githubusercontent\.com|npmjs\.org|pythonhosted\.org|pypi\.org)$/.test(new URL(address).hostname)) throw new Error('fetch this one with curl, gh, npm or pip: install-guard checks those as they are typed')
  const dest = resolve(to)
  if (existsSync(dest)) throw new Error(`${dest} is there already`)
  if (/[\x00-\x1f\x7f]/.test(dest)) throw new Error('its name holds a line break or another control character')
  if (!existsSync(dirname(dest))) throw new Error(`there is no folder ${dirname(dest)}`)
  accessSync(dirname(dest), constants.W_OK)
  const root = join(homedir(), '.cache/checked-download/held')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  for (const old of readdirSync(root)) {
    try {
      if (Date.now() - lstatSync(join(root, old)).mtimeMs > 7 * 86_400_000) rmSync(join(root, old), { recursive: true, force: true })
    } catch {
      // another run cleared it first, or can't: no reason to stop this one
    }
  }
  const folder = mkdtempSync(join(root, 'd-'))
  // Named as it will be saved, so what is judged is what will be opened.
  const file = join(folder, basename(dest))
  const clear = () => rmSync(folder, { recursive: true, force: true })
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(signal, () => (stop(), clear(), process.exit(2)))
  let passed
  let held
  let from
  let came
  let sha256
  let most
  let copying = false
  try {
    ({ came, most } = await fetchTo(address, file, dest));
    const record = readRecord()
    const known = Date.now();
    ({ passed, held, from } = await judge(file, most, came, record))
    if (passed) {
      sha256 = await hashOf(from) // a stop that came while Apple was asked is heard in this wait, before anything leaves
      copying = true
      copyFileSync(from, dest, constants.COPYFILE_EXCL)
      // As a browser would mark it, so that macOS looks at it again the first time it is opened.
      if (/\.(dmg|pkg)$/i.test(dest) && tool('xattr', ['-w', 'com.apple.quarantine', '0081;00000000;checked-download;', dest]).status !== 0) throw new Error('it could not be marked for macOS to look at again')
      if (!record.find('file', passOf(dest, sha256))?.fresh) {
        addToRecord([{ at: new Date(known).toISOString(), ecosystem: 'file', ...passOf(dest, sha256), came, from: address.replace(/[?#].*/, ''), why: passed }], record)
      }
    }
  } catch (err) {
    if (copying && err.code !== 'EEXIST') rmSync(dest, { force: true })
    clear()
    throw err
  }
  if (held) return { code: 1, text: `HELD: ${held}.\nIt is at ${file}. Read it there; don't run, unpack or move it. To use it, ask the owner.\nSHA-256 ${came}` }
  clear()
  return { code: 0, text: `PASSED: ${passed}.\n${sha256}  ${dest}${came === sha256 ? '' : `\n${came}  as it came`}` }
}

if (process.argv[1]?.endsWith('checked-download.mjs')) {
  const args = process.argv.slice(2)
  if (args.length !== 2 || args.some((a) => a.startsWith('-'))) {
    console.error('usage: checked-download.mjs <https address> <file>')
    process.exit(2)
  }
  try {
    const { code, text } = await download(args[0], args[1])
    console.log(text)
    process.exit(code)
  } catch (err) {
    console.error(`[checked-download] nothing was kept: ${printable(err.message)}`)
    process.exit(2) // a server's answer that wasn't read would keep this open
  }
}
