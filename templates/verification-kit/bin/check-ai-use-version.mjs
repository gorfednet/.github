#!/usr/bin/env node
/**
 * Fails when a vendored copy of the AI Use Levels spec is older than the
 * version this kit pins, or is the pinned version with different content.
 *
 * Plan row 2.18 (owner, 20 Nov 2026): every repository carries the current
 * AI Use Levels once it is published, and a later version rolls the same way.
 * Three fleet repositories were still vendoring 1.2 after 1.3 shipped, and
 * nothing said so.
 *
 * What it reads. Every tracked `spec.json` outside a `fixtures` directory whose JSON says
 * `"name": "AI Use Levels"`, found by content and not by path, because the
 * fleet vendors it under six different directories. A file merely called
 * spec.json, or a Playwright spec, is not one.
 *
 * What it compares to. `lib/ai-use-levels-pin.json` in this kit, never the
 * network. A pull request cannot change what upstream published, so a per-PR
 * gate that asked would go red for reasons its author cannot fix (rule 5). The
 * pin moves in the PR that rolls a release; the scheduled fleet report is where
 * a pin nobody moved gets noticed.
 *
 * Rolling the pin (the gate rides @main, so a pin move reaches every open pull
 * request at once; this is the order that never turns one red):
 *   A new minor or patch (1.3 to 1.4, or 1.3 to 1.3.1): consumers first, pin
 *     last. A copy whose hash the pin does not list and whose version, patch
 *     included, is above the pin's is `ahead`, a warning that exits 0, so every
 *     repository can move to the release while the pin still says 1.3. An `ahead` copy gets no content
 *     check, so a mis-vendored newer copy only shows once the pin moves, and
 *     then it reads `edited` on every open pull request. Move the pin only
 *     after every vendored copy hashes to the new release: run this checker in
 *     each repository with `--pin <candidate pin file>` before the move. No
 *     scheduled report runs this checker yet (plan row 2.18e is that report),
 *     so the check is by hand until it lands.
 *   A corrected release with the same version string (new content): pin
 *     first, and keep both hashes. `sha256` is one hash or a list, and a copy
 *     matching any listed hash is `current`, so the repository that moves
 *     first and the one that has not moved both read current. Drop the old
 *     hash from the list once no copy carries it. A patch release with a new
 *     version string (1.3.1) can also go pin-first if the pin lists both hashes,
 *     since a listed hash is current whatever its version says; with only the
 *     new hash, roll it consumers first, as for a minor.
 * Both orders need no coordination beyond that, and neither needs a pinned gate
 * ref.
 *
 * Results, per copy:
 *   current   the canonical-JSON sha256 is one the pin lists, whatever the
 *             version string says.
 *   stale     not a listed hash, and a version older than the pin's. Fails.
 *   edited    not a listed hash, at exactly the pinned version (patch
 *             included; 1.3 means 1.3.0). Fails. Formatting does
 *             not count: the hash is of the parsed JSON, because a copy
 *             re-indented by a formatter is still the published spec.
 *   ahead     not a listed hash, and a version newer than the pin's, a patch
 *             above it included. Warns, exits 0: the kit's pin is behind,
 *             which is the kit's to fix and not this repository's.
 *   unreadable  invalid JSON or no version string. Fails: could not tell is
 *             never current.
 *
 * Older editions kept on purpose, as papers.4thcltr.com publishes each version,
 * are recognised by their layout and need no setting: a stale copy at
 * `<dir>/<its own version>/spec.json` is an archived edition when `<dir>` also
 * holds `<pinned version>/spec.json`. A current edition has to be there (the pinned version's folder, or any folder beside it whose copy reads current), so an
 * archive cannot hide the lack of a current copy, and a stale copy outside
 * such a directory still fails.
 *
 * No copy at all is `none`: exit 0, because a repository that carries no spec
 * has nothing to be stale. `--require` makes it fail, for a repository that
 * must carry one. A copy renamed, turned into a module or put under a
 * fixtures directory reads `none` too (one moved to another directory but still
 * called spec.json is found), so a repository known to carry one sets the
 * gate's `require-ai-use-spec` input and a lost copy fails instead of passing.
 *
 * Usage:
 *   node verification-kit/bin/check-ai-use-version.mjs
 *     [--root .] [--require] [--pin <file>]
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMain } from '../lib/isMain.mjs'

const DEFAULT_PIN = fileURLToPath(new URL('../lib/ai-use-levels-pin.json', import.meta.url))

export function parseArgs(argv) {
  const args = { root: '.', require: false, pin: DEFAULT_PIN }
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]
    const value = () => {
      i += 1
      if (argv[i] === undefined || argv[i].startsWith('--')) throw new Error(`${flag} needs a value`)
      return argv[i]
    }
    if (flag === '--root') args.root = value()
    else if (flag === '--pin') args.pin = value()
    else if (flag === '--require') args.require = true
    else throw new Error(`unknown argument ${flag}`)
  }
  return args
}

/** "1.3" is [1, 3, 0]; "1.3.1" is [1, 3, 1]. Anything else is null: could not tell. */
export function versionParts(v) {
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?$/.exec(String(v ?? ''))
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null
}

export function compareVersions(a, b) {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
}

/** The pin's accepted hashes: `sha256` is one 64-hex string or a non-empty list of them. */
export function pinHashes(pin) {
  const list = Array.isArray(pin.sha256) ? pin.sha256 : [pin.sha256]
  return list.length > 0 && list.every((h) => /^[0-9a-f]{64}$/.test(h ?? '')) ? list : null
}

export function canonicalHash(parsed) {
  return createHash('sha256').update(JSON.stringify(parsed)).digest('hex')
}

/** Classify one file's text against the pin. Returns null when it is not an AI Use Levels spec. */
export function classify(text, pin) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    // Not strict JSON. Only a file that names the spec is ours to fail; a JSONC
    // config, an empty file or an LFS pointer called spec.json is not.
    return text.includes('"AI Use Levels"') ? { status: 'unreadable', detail: 'not valid JSON' } : null
  }
  if (parsed?.name !== 'AI Use Levels') return null
  const have = versionParts(parsed.version)
  const want = versionParts(pin.version)
  if (!have) return { status: 'unreadable', detail: `no readable version (${JSON.stringify(parsed.version)})` }
  if (!want) throw new Error(`pin has no readable version (${JSON.stringify(pin.version)})`)
  // The content check comes first. A copy whose hash the pin lists is the published
  // spec whatever its version string says, so a pin that lists the hashes of 1.3 and
  // 1.3.1 reads either copy as current. Only a copy the pin does not list is compared
  // by version, patch included.
  if (pinHashes(pin)?.includes(canonicalHash(parsed))) return { status: 'current', version: parsed.version }
  const order = compareVersions(have, want)
  if (order < 0) return { status: 'stale', version: parsed.version }
  if (order > 0) return { status: 'ahead', version: parsed.version }
  return { status: 'edited', version: parsed.version }
}

function trackedSpecs(root) {
  const out = execFileSync('git', ['-C', root, 'ls-files', '-z', '--', '*spec.json'], {
    encoding: 'utf8',
    maxBuffer: 1 << 26,
  })
  // A directory called fixtures holds a deliberately pinned old or new copy for a
  // test (this repository's test/fixtures/ai-use-levels-1.3.0); it is not vendored.
  return out
    .split('\0')
    .filter((f) => (f === 'spec.json' || f.endsWith('/spec.json')) && !f.split('/').includes('fixtures'))
}

export function run(argv, log = console) {
  const args = parseArgs(argv)
  const pin = JSON.parse(readFileSync(args.pin, 'utf8'))
  if (!versionParts(pin.version) || !pinHashes(pin)) {
    log.error(`check-ai-use-version: pin ${args.pin} has no readable version and sha256`)
    return 1
  }
  const files = trackedSpecs(args.root)
  if (files.length === 0) {
    log.log('check-ai-use-version: no tracked spec.json files')
  }
  const rows = []
  for (const file of files) {
    const result = classify(readFileSync(join(args.root, file), 'utf8'), pin)
    if (result) rows.push({ file, ...result })
  }
  const present = new Set(rows.map((r) => r.file))
  const currentFiles = new Set(rows.filter((r) => r.status === 'current').map((r) => r.file))
  for (const r of rows) {
    // <dir>/<its own version>/spec.json, with a current edition beside it: the pinned
    // version's own folder, or any other folder in <dir> whose copy is current (a pin
    // at 1.3.1 listing the 1.3 hash too, before a 1.3.1 folder exists).
    const m = /^(.*\/)?([^/]+)\/spec\.json$/.exec(r.file)
    const dir = m?.[1] ?? ''
    const beside = (f) => f.startsWith(dir) && /^[^/]+\/spec\.json$/.test(f.slice(dir.length))
    r.archived =
      r.status === 'stale' &&
      !!m &&
      m[2] === r.version &&
      (present.has(`${dir}${pin.version}/spec.json`) || [...currentFiles].some(beside))
  }
  let failed = false
  for (const r of rows) {
    const archivedOld = r.archived && r.status === 'stale'
    const mark = archivedOld ? 'archive' : r.status
    log.log(`check-ai-use-version: ${mark.padEnd(10)} ${r.file}${r.version ? ` (${r.version})` : ''}${r.detail ? ` ${r.detail}` : ''}`)
    if (archivedOld) continue
    if (['stale', 'edited', 'unreadable'].includes(r.status)) failed = true
    if (r.status === 'ahead') log.log(`::warning title=AI Use Levels ahead of the kit pin::${r.file} is ${r.version}, newer than the pinned ${pin.version}. Move the pin in gorfednet/.github.`)
  }
  const current = rows.some((r) => r.status === 'current' || r.status === 'ahead')
  if (rows.length === 0) {
    log.log('check-ai-use-version: none, no vendored AI Use Levels spec in this repository')
    if (args.require) {
      log.error('check-ai-use-version: --require, and no vendored spec found')
      return 1
    }
    return 0
  }
  if (!current && !failed) {
    log.error(`check-ai-use-version: only archived copies, none at ${pin.version}`)
    return 1
  }
  if (failed) {
    log.error(`check-ai-use-version: a vendored copy is not the published ${pin.version} (${pin.release}). Copy spec.json and the marks from ai-use-levels at that release.`)
    return 1
  }
  log.log(`check-ai-use-version: every vendored copy is ${pin.version} or newer`)
  return 0
}

if (isMain(import.meta.url)) {
  try {
    process.exit(run(process.argv.slice(2)))
  } catch (error) {
    console.error(`check-ai-use-version: ${error.message}`)
    process.exit(1)
  }
}
