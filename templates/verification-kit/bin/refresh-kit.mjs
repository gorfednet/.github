#!/usr/bin/env node
/**
 * Pull the canonical kit down over this project's copy.
 *
 * A drift check that names no remedy is a check people learn to ignore, so
 * this is the command every drift failure prints. It overwrites; that is the
 * point. Local edits to kit files are the thing being prevented, and anything
 * worth keeping belongs upstream or in a project-local script.
 *
 * Usage:
 *   node verification-kit/bin/refresh-kit.mjs [--kit verification-kit] [--dry-run]
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, statSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/*
 * REFRESH_KIT_ORIGIN exists so the self-supersede handoff below can be tested
 * against a fixture canonical instead of the real one. A test that cannot point
 * this script at a canonical it controls can only assert that the handoff code
 * is present, never that it runs — and a guard nobody has watched fail is
 * decoration. Production never sets it.
 */
const RAW_ROOT = process.env.REFRESH_KIT_ORIGIN ?? 'https://raw.githubusercontent.com/gorfednet/.github/main'
const RAW = `${RAW_ROOT}/templates/verification-kit`

/*
 * A refresh runs the copy of this script the project already vendors, and one
 * of the files it overwrites is that copy. So the logic choosing what to write
 * is always the *old* logic, and it cannot know about artifacts a later version
 * learned to fetch. Refreshing a kit from before `companions` existed wrote
 * every kit file but no shared document, left `check-kit-drift` red, and
 * printed this command as the remedy — the command that had just run.
 *
 * Two agents refreshing two different repositories both found this the same
 * way, by guessing that a second run might help. That is the remedy being
 * decoration, which the comments further down already forbid. So when a
 * refresh replaces this script, hand off to the replacement exactly once and
 * let it finish the job. The env guard bounds it: the superseding run cannot
 * itself re-exec, so a refresh is at most two processes, never a loop.
 *
 * V68. Note the handoff only helps a consumer whose vendored copy already has
 * it, so every project pinned below this version still needs two passes.
 */
const SELF_PATH = fileURLToPath(import.meta.url)
const SELF_AT_START = readFileSync(SELF_PATH, 'utf8')
const SUPERSEDED = 'REFRESH_KIT_SUPERSEDED'

/** Every file in the vendored kit except the manifest and the starters. */
function kitFiles(root) {
  const found = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir).sort()) {
      const path = join(dir, entry)
      const rel = relative(root, path).split(sep).join('/')
      if (rel === 'MANIFEST.json' || rel === 'templates') continue
      if (statSync(path).isDirectory()) walk(path)
      else found.push(rel)
    }
  }
  walk(root)
  return found
}

function parseArgs(argv) {
  const args = { kit: 'verification-kit', dryRun: false }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--kit') { args.kit = argv[i + 1]; i += 1 }
    else if (argv[i] === '--dry-run') args.dryRun = true
  }
  return args
}

function fetchText(url) {
  return execFileSync('curl', ['-fsSL', '--max-time', '30', url], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

const { kit, dryRun } = parseArgs(process.argv.slice(2))

/*
 * Served copies (plan row 1.216a) live in lib/kitCopies.mjs. It is loaded only when the project
 * has a kit-copies.json: a refresh from a kit that predates the module can't have it yet, and a
 * project with no list needs nothing. A list with no module is an error, never a skip.
 */
async function loadKitCopies(manifestFiles) {
  const ships = Object.keys(manifestFiles ?? {}).some((f) => f.startsWith('assets/ai-use-item/'))
  if (!existsSync(join(kit, '..', 'kit-copies.json')) && !ships) return null
  try {
    return await import(new URL('../lib/kitCopies.mjs', import.meta.url).href)
  } catch (cause) {
    console.error(`\n✗ refresh-kit: kit-copies.json is present but lib/kitCopies.mjs could not load (${cause.message}).\n`)
    process.exit(1)
  }
}

let manifest
try {
  manifest = JSON.parse(fetchText(`${RAW}/MANIFEST.json`))
} catch (cause) {
  console.error(
    `\n✗ refresh-kit: cannot read the canonical manifest (${cause.message}).\n` +
      `  ${RAW}/MANIFEST.json\n`,
  )
  process.exit(1)
}

const files = Object.keys(manifest.files ?? {})
if (files.length === 0) {
  console.error('\n✗ refresh-kit: the canonical manifest lists no files. Refusing to wipe the kit.\n')
  process.exit(1)
}

/**
 * The local manifest is read for one thing: printing which version is being
 * replaced. An unreadable one is precisely the case `check-kit-drift` prints
 * this command for, so letting a parse error throw here made the named remedy
 * unable to repair the failure it was named for. Cosmetic input, cosmetic
 * failure.
 */
let before = 'none'
try {
  const local = join(kit, 'MANIFEST.json')
  if (existsSync(local)) before = JSON.parse(readFileSync(local, 'utf8')).version ?? 'unreadable'
} catch {
  before = 'unreadable'
}

if (dryRun) {
  // A preview that omits the deletions is worse than no preview: it reads as
  // "this only adds things" immediately before a run that removes a file. The
  // whole reason to offer --dry-run is the destructive half.
  const wouldRemove = kitFiles(kit).filter((rel) => !(rel in (manifest.files ?? {})))

  console.log(
    `refresh-kit --dry-run: v${before} → v${manifest.version}, ` +
      `${files.length} file(s) written, ${wouldRemove.length} removed`,
  )
  for (const rel of files) console.log(`  write   ${kit}/${rel}`)
  for (const rel of Object.keys(manifest.companions ?? {})) console.log(`  write   ${rel}`)
  for (const rel of wouldRemove) console.log(`  REMOVE  ${kit}/${rel}`)
  try {
    if (!existsSync(join(kit, '..', 'kit-copies.json')) && files.some((f) => f.startsWith('assets/ai-use-item/'))) console.log('  write   kit-copies.json (explicit opt-out)')
    for (const { from, to } of (await loadKitCopies(manifest.files))?.readKitCopies(kit, manifest.files) ?? []) console.log(`  copy    ${kit}/${from} -> ${to}`)
  } catch (cause) {
    console.error(`\n✗ refresh-kit: ${cause.message}\n`)
    process.exit(1)
  }
  process.exit(0)
}

for (const rel of files) {
  const target = join(kit, rel)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, fetchText(`${RAW}/${rel}`), 'utf8')
}

/*
 * Shared documents the kit distributes from outside its own directory — the
 * rules document being the one. They come from the repository root upstream, not
 * from the kit path, and they land at the same path here. `check-kit-drift` now
 * compares them, so a refresh that skipped them would leave the printed remedy
 * unable to reach green, which makes the remedy decoration.
 */
const companions = Object.keys(manifest.companions ?? {})
for (const rel of companions) {
  const target = join(kit, '..', rel)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, fetchText(`${RAW_ROOT}/${rel}`), 'utf8')
}

writeFileSync(join(kit, 'MANIFEST.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

/**
 * Writing the new files is only half a refresh. A file upstream has deleted
 * stays on disk, and `check-kit-drift` then reports it as `not upstream` — and
 * prints this command as the fix, which has already run. Following the printed
 * remedy has to be able to reach green, or the remedy is decoration.
 */
const removed = []
for (const rel of kitFiles(kit)) {
  if (rel in (manifest.files ?? {})) continue
  rmSync(join(kit, rel), { force: true })
  removed.push(rel)
}

/*
 * See SUPERSEDED above. Compare this script's source as it was when the process
 * started against what now sits at the same path: if the refresh rewrote it,
 * the run that just finished used superseded logic and has to defer.
 */
if (!process.env[SUPERSEDED] && readFileSync(SELF_PATH, 'utf8') !== SELF_AT_START) {
  console.log(
    `  refresh-kit: this script was itself replaced (v${before} → v${manifest.version}).\n` +
      '  Re-running the new copy so one refresh is enough to reach green.',
  )
  const again = spawnSync(process.execPath, [SELF_PATH, ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: { ...process.env, [SUPERSEDED]: '1' },
  })
  process.exit(again.status ?? 1)
}

/*
 * Served copies (plan row 1.216a): a project that lists kit files in kit-copies.json gets each one
 * written to its served path. `check-kit-drift` compares them, so a refresh that skipped this would
 * leave the printed remedy unable to reach green. An invalid list is an error, never a skip.
 * It runs after the self-supersede handoff, so the logic that writes copies is the new script's.
 */
let copied = []
let optedOut = false
try {
  const copies = await loadKitCopies(manifest.files)
  // A kit that ships the item must not leave a consumer red that has no list: write the explicit opt-out once.
  if (copies && Object.keys(manifest.files).some((f) => f.startsWith('assets/ai-use-item/'))) optedOut = copies.writeDefaultOptOut(kit)
  copied = copies?.writeKitCopies(kit, manifest.files) ?? []
} catch (cause) {
  console.error(`\n✗ refresh-kit: ${cause.message}\n`)
  process.exit(1)
}

console.log(
  `✓ refresh-kit: ${files.length} file(s) written to ${kit}/` +
    (companions.length > 0 ? ` and ${companions.length} shared document(s)` : '') +
    (copied.length > 0 ? `, ${copied.length} served copy(ies)` : '') +
    (optedOut ? '\n  wrote kit-copies.json with an explicit opt-out; replace it with your copies when this site adopts the AI Use item.' : '') +
    `, v${before} → v${manifest.version}` +
    (removed.length > 0 ? `\n  removed ${removed.length} file(s) upstream no longer ships:` : '') +
    removed.map((rel) => `\n    ${kit}/${rel}`).join('') +
    '\n  Read the diff before committing. A kit change usually means a new class of bug\n' +
    '  was found elsewhere in the fleet.',
)
