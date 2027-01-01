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
 *   2. it is a zip or tar that holds data and nothing else, by the name and kind of every file in it. It isn't unpacked.
 *
 * Exit 0: it passed and is at <file>. 1: it is held, and why. 2: nothing was kept. A large file takes longer than a
 * session's command may: run it in the background.
 * Nobody is sent the file. macOS may ask Apple about an app by its hash. Apple's answer says whose a file is and that
 * Apple found no malware in it, not that it is harmless.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, constants, copyFileSync, createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statfsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { printable } from './known-malware-lib.mjs'

const MAX_BYTES = Number(process.env.CHECKED_DOWNLOAD_MAX) || 8e9
const SPARE_BYTES = 5e9 // left free on the disk, whatever is fetched
const ARCHIVE = /\.(zip|tgz|tbz2?|txz|tar|tar\.(gz|bz2|xz))$/i

/**
 * Says what in an archive isn't data, and nothing when all of it is. It only lists: nothing is unpacked, so no size, link
 * or path in it can do anything here. The file has to start as its name says, since unzip also finds an archive at the
 * end of a script; and a tar has to end where the list does, since GNU tar reads on past a damaged entry.
 */
const LIST = String.raw`
import re, stat, sys, tarfile, zipfile
DATA = set('csv tsv txt json geojson ndjson xml kml gpx md pbf shp shx dbf prj cpg sbn sbx gpkg parquet png jpg jpeg webp gif tif ttf otf woff woff2'.split())
# These are data by their ending, and tell a tool or a session what to run once they are in a project.
TELLS = re.compile(r'(package(-lock)?|composer|deno|tsconfig|app|manifest)\.json|(claude|agents|gemini|skill)(\.local)?\.md|cmakelists\.txt|(requirements|constraints).*\.txt|(pom|build)\.xml', re.I)
path, name = sys.argv[1], sys.argv[1].lower()
def entries():
    if name.endswith('.zip'):
        if open(path, 'rb').read(4) != b'PK\x03\x04': raise ValueError('not a zip from its first byte')
        with zipfile.ZipFile(path) as z:
            if min(i.header_offset for i in z.infolist()) != 0: raise ValueError('something stands before the zip')
            for i in z.infolist():
                if '\0' in i.orig_filename: raise ValueError('a name is cut short')
                if not i.flag_bits & 1: z.open(i).close()  # the name beside the file is the one in the list
                kind = stat.S_IFMT(i.external_attr >> 16)
                yield i.filename, i.is_dir(), kind in (0, stat.S_IFREG, stat.S_IFDIR)
        return
    how = 'gz' if name.endswith(('gz',)) else 'bz2' if name.endswith(('bz2', 'tbz')) else 'xz' if name.endswith('xz') else ''
    with tarfile.open(path, 'r:' + how) as t:
        for i in t: yield i.name, i.isdir(), i.isfile() or i.isdir()
        t.fileobj.seek(t.offset)
        if t.fileobj.read(512).strip(b'\0'): raise ValueError('it goes on after a damaged entry')
def main():
    files = 0
    for entry, folder, plain in entries():
        parts = [p for p in re.split(r'[/\\]', entry) if p not in ('', '.')]
        last = parts[-1] if parts else ''
        if re.match(r'[/\\]|[A-Za-z]:', entry) or '..' in parts: return entry, 'has a path that leads out of its folder'
        if not plain: return entry, 'is a link or a device'
        if last == '.DS_Store' or parts[:1] == ['__MACOSX'] and last.startswith('._'): continue
        if any(p.startswith('.') for p in parts): return entry, 'is hidden, as settings are'
        if folder: continue
        if TELLS.fullmatch(last): return entry, 'tells a tool what to run'
        if last.rpartition('.')[2].lower() not in DATA and last.lower() not in ('readme', 'license', 'licence'): return entry, 'is not a kind of data file'
        files += 1
    return None if files else ('no files', 'so there is nothing to vouch for')
try:
    found = main()
except Exception as err:
    found = ('something this cannot read', str(err) or type(err).__name__)
if found: print(ascii(found[0])[1:-1][:120] + ', which ' + found[1] if found[0] not in ('no files', 'something this cannot read') else ': '.join(found))
else: print('DATA')
`

/** Why an archive isn't only data, or null. */
function notOnlyData(file) {
  const r = spawnSync('python3', ['-I', '-c', LIST, file], { encoding: 'utf8', timeout: 120_000, env: { PATH: process.env.PATH } })
  const said = (r.stdout ?? '').trim()
  return r.status === 0 && said === 'DATA' ? null : `it holds ${said && said !== 'DATA' ? printable(said) : 'more than could be listed in two minutes'}`
}

/** Runs one of macOS's own tools on a file it is given by full path. */
const tool = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 120_000 })

/** Does Apple vouch for it? `spctl` reads the signature and the notarization ticket, with no opening. */
function notarized(file) {
  const how = /\.dmg$/i.test(file) ? ['-t', 'open', '--context', 'context:primary-signature'] : ['-t', 'install']
  const r = tool('spctl', ['--assess', ...how, '--verbose=2', file])
  return r.status === 0 && /^source=(Notarized Developer ID|Apple System|Mac App Store)$/m.test(r.stderr + r.stdout)
}

/** Fetches to `file`, and says its hash. Every address on the way has to be https. */
async function fetchTo(address, file) {
  let url = new URL(address)
  let res
  for (let hops = 0; ; hops++) {
    if (url.protocol !== 'https:' || url.username) throw new Error(`${url.protocol}//${url.host} is not a plain https address`)
    res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(1_800_000) })
    if (res.status < 300 || res.status > 399) break
    if (hops === 5 || !res.headers.get('location')) throw new Error('it redirects too often, or to nowhere')
    url = new URL(res.headers.get('location'), url)
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const { bavail, bsize } = statfsSync(dirname(file))
  const most = Math.min(MAX_BYTES, (bavail * bsize - SPARE_BYTES) / 2) // the held copy, and the one that leaves it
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
  return hash.digest('hex')
}

/** Why it passes, or what holds it. */
function judge(file) {
  if (/\.(dmg|pkg)$/i.test(file)) return notarized(file) ? { passed: 'notarized by Apple' } : { held: 'this Mac finds no notarization by Apple on it' }
  if (ARCHIVE.test(file)) {
    const why = notOnlyData(file)
    return why ? { held: why } : { passed: 'an archive with only data in it' }
  }
  return { held: 'nothing vouches for it' }
}

async function download(address, to) {
  if (/(^|\.)(github\.com|githubusercontent\.com|npmjs\.org|pythonhosted\.org)$/.test(new URL(address).hostname)) throw new Error('fetch this one with curl, gh, npm or pip: install-guard checks those as they are typed')
  const dest = resolve(to)
  if (existsSync(dest)) throw new Error(`${dest} is there already`)
  if (!existsSync(dirname(dest))) throw new Error(`there is no folder ${dirname(dest)}`)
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
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(signal, () => (clear(), process.exit(2)))
  let passed
  let held
  let sha256
  let copied = false
  try {
    sha256 = await fetchTo(address, file);
    ({ passed, held } = judge(file))
    if (passed) {
      copyFileSync(file, dest, constants.COPYFILE_EXCL)
      copied = true
      // As a browser would mark it, so that macOS looks at it again the first time it is opened.
      if (/\.(dmg|pkg)$/i.test(dest) && tool('xattr', ['-w', 'com.apple.quarantine', '0081;00000000;checked-download;', dest]).status !== 0) throw new Error('it could not be marked for macOS to look at again')
      appendFileSync(join(root, '../passed.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), sha256, from: address, why: passed })}\n`)
    }
  } catch (err) {
    if (copied) rmSync(dest, { force: true })
    clear()
    throw err
  }
  if (held) return { code: 1, text: `HELD: ${held}.\nIt is at ${file}. Read it there; don't run, unpack or move it. To use it, ask the owner.\nSHA-256 ${sha256}` }
  clear()
  return { code: 0, text: `PASSED: ${passed}.\n${sha256}  ${dest}` }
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
    process.exitCode = code
  } catch (err) {
    console.error(`[checked-download] nothing was kept: ${printable(err.message)}`)
    process.exitCode = 2
  }
}
