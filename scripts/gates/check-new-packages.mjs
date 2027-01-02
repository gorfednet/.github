#!/usr/bin/env node
/**
 * Known malware never reaches `npm ci` (plan row 1.790).
 *
 *   check-new-packages.mjs --lockfile <path>    the versions this pull request adds to one lockfile
 *   check-new-packages.mjs --all-lockfiles      the same for every lockfile git tracks here
 *   check-new-packages.mjs --npm a@1.2.3 --pip b@4.5   these versions, from a session
 *
 * Exit 0: nothing added, or every added version was checked and none is known malware.
 * Exit 1: known malware, in production or dev alike.
 * Exit 2: could not be checked. Never printed as clean, and it fails the job.
 *
 * Why a network fault may fail a pull request here, when a check should fail only on what the pull request can
 * change: advisories are asked for only when the pull request adds a version, which it is about to download, and "we
 * could not tell" must not run it. One that adds none needs only the base's lockfile, which git has when the checkout
 * is 2 commits deep, as every shared workflow's is. A job with a 1-deep checkout of its own fetches the base first.
 *
 * "Added" is name, version, tarball address and integrity, against the base: the merge commit's first parent when
 * the merge ref is checked out, else where the branch left it if the history says, else the base's tip. A version already on the base is not this pull
 * request's doing and isn't read here; `npm-audit-gate` fails on it, in the repositories that run that gate.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkVersions, printable, sameName } from './known-malware-lib.mjs'

const NPM_LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json']
const OTHER_LOCKFILES = ['yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb', 'uv.lock', 'poetry.lock', 'Pipfile.lock']

/** Every package a lockfile would install, keyed by all that decides what is downloaded. */
export function lockedPackages(text) {
  const lock = JSON.parse(text)
  if (!lock || typeof lock.packages !== 'object' || lock.packages === null) {
    throw new Error(`lockfile version ${printable(lock?.lockfileVersion)} has no "packages" list to read`)
  }
  const out = new Map()
  for (const [path, entry] of Object.entries(lock.packages)) {
    const at = path.lastIndexOf('node_modules/')
    if (at < 0 || entry.link) continue // the project itself, or a workspace folder of it
    const declared = { name: entry.name ?? path.slice(at + 'node_modules/'.length), version: String(entry.version) }
    const item = { ...declared, hash: entry.integrity, ...(entry.resolved ? readTarball(entry.resolved, declared) : {}) }
    out.set([declared.name, declared.version, entry.resolved, entry.integrity].join(' '), item)
  }
  return out
}

/** npm installs the tarball a lockfile points to, whatever name sits beside it. So the address is what is checked. */
function readTarball(resolved, declared) {
  const m = /^https:\/\/registry\.npmjs\.org\/((?:@[^/]+\/)?([^/@]+))\/-\/(?:@[^/]+\/)?([^/]+)\.tgz$/.exec(resolved)
  if (!m) return { why: `not from the npm registry: ${printable(resolved)}` }
  const [, name, base, file] = m
  if (name !== declared.name || file !== `${base}-${declared.version.split('+')[0]}`) {
    return { why: `the lockfile says ${printable(`${declared.name}@${declared.version}`)} but downloads ${printable(resolved)}` }
  }
  return {}
}

const git = (args, cwd, timeout) => {
  const r = spawnSync('git', args, { cwd, timeout, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
  return r.status === 0 ? r.stdout : null
}

/** The commit this pull request is measured against. */
export function baseOf(event, cwd) {
  const pr = event?.pull_request
  if (!pr?.base?.sha || !pr?.head?.sha) throw new Error('the event names no pull request base and head')
  // Read from the commit itself: a shallow clone hides the parents from `git log`, not from here.
  const header = (git(['cat-file', 'commit', 'HEAD'], cwd) ?? '').split('\n\n')[0]
  const parents = [...header.matchAll(/^parent ([0-9a-f]{40})$/gm)].map((m) => m[1])
  if (parents.length === 2 && parents[1] === pr.head.sha) return parents[0]
  return git(['merge-base', 'HEAD', pr.base.sha], cwd)?.trim() || pr.base.sha
}

/** The base's copy of a file, or null when the base has none. Any other failure throws. */
async function baseCopy(sha, path, cwd) {
  const here = () => git(['cat-file', '-e', `${sha}^{commit}`], cwd) !== null
  // Only in a clone that is already shallow: a 1-deep fetch would cut the history of a full one.
  if (!here() && git(['rev-parse', '--is-shallow-repository'], cwd)?.trim() === 'true') {
    git(['fetch', '-q', '--no-tags', '--depth=1', 'origin', sha], cwd, 60_000)
  }
  if (here()) {
    const listed = git(['ls-tree', '--full-tree', sha, '--', path], cwd)
    if (listed === null) throw new Error(`could not list ${path} at the base commit`)
    if (listed === '') return null
    const text = git(['show', `${sha}:${path}`], cwd)
    if (text === null) throw new Error(`could not read ${path} at the base commit`)
    return text
  }
  const { GITHUB_REPOSITORY: repo, GITHUB_TOKEN: token } = process.env
  if (!repo || !token) throw new Error('the base commit is not in this clone, and there is no token to fetch it with')
  const url = `https://api.github.com/repos/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${sha}`
  for (let left = 2; ; left--) {
    try {
      const res = await fetch(url, {
        headers: { accept: 'application/vnd.github.raw', authorization: `Bearer ${token}`, 'user-agent': 'known-malware-check' },
        signal: AbortSignal.timeout(20_000),
      })
      // No such file at the base, or a token that can't see it: either way every version counts as added.
      if (res.status === 404) {
        console.log(`[new-packages] the base has no ${printable(path)} this token can see, so every version in it counts as added`)
        return null
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return await res.text()
    } catch (err) {
      if (left === 0) throw new Error(`could not read ${path} at the base commit: ${printable(err.message)}`)
      await new Promise((resolve) => setTimeout(resolve, 3_000))
    }
  }
}

/** The added versions of every lockfile named, and what stopped a lockfile being read. */
async function addedVersions(lockfiles, base) {
  const items = new Map()
  const unknown = []
  for (const file of lockfiles) {
    const cwd = dirname(file) || '.'
    const prefix = git(['rev-parse', '--show-prefix'], cwd)
    if (prefix === null) throw new Error(`${file} is not in a git checkout`)
    const path = prefix.trim() + basename(file)
    const before = await baseCopy(base, path, cwd)
    const now = readFileSync(file, 'utf8')
    if (before === now) continue
    if (OTHER_LOCKFILES.includes(basename(file))) {
      unknown.push({ name: path, version: '', why: 'this kind of lockfile is not read yet' })
      continue
    }
    let had = new Map()
    try {
      if (before !== null) had = lockedPackages(before)
    } catch {
      console.log(`[new-packages] the base's ${printable(path)} can't be read, so every version counts as added`)
    }
    for (const [key, item] of lockedPackages(now)) {
      if (had.has(key)) continue
      if (item.why) unknown.push(item)
      else items.set(`${item.name}@${item.version}`, item)
    }
  }
  return { items: [...items.values()], unknown }
}

/** PyPI's own spelling of a pip name and version: the advisory database matches a name's case exactly. */
async function pypiSpelling({ name, version }) {
  const res = await fetch(`https://pypi.org/pypi/${encodeURIComponent(name)}/${encodeURIComponent(version)}/json`, {
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) throw new Error(`PyPI has no ${printable(name)} ${printable(version)} to confirm its spelling (HTTP ${res.status})`)
  const { info } = await res.json()
  return { name: info.name, version: info.version }
}

export async function checkPip(items, { spelling = pypiSpelling, ...options } = {}) {
  const asked = []
  const unknown = []
  for (const item of items) {
    asked.push(item)
    try {
      const own = await spelling(item)
      if (own.name !== item.name || own.version !== item.version) asked.push(own)
    } catch (err) {
      unknown.push({ ...item, why: printable(err.message) })
    }
  }
  const read = await checkVersions('pip', asked, options)
  const key = (i) => sameName('pip', i.name)
  const bad = new Set(read.malware.map(key))
  const unread = [...read.unknown, ...unknown.filter((u) => !bad.has(key(u)))]
  const names = new Set(unread.map(key))
  return { ...read, unknown: unread, checked: items.filter((i) => !names.has(key(i))).length }
}

function report({ malware, unknown, checked, requests }, what) {
  const annotate = process.env.GITHUB_ACTIONS === 'true'
  for (const m of malware) {
    const line = `${printable(m.name)}@${printable(m.version)} has a malicious-code advisory: https://github.com/advisories/${m.id}`
    console.log(annotate ? `::error title=Known malware::${line}` : `MALWARE ${line}`)
  }
  for (const u of unknown) {
    const line = `${printable(u.name)}${u.version ? `@${printable(u.version)}` : ''} could not be checked: ${u.why}`
    console.log(annotate ? `::error title=Package not checked::${line}` : `UNKNOWN ${line}`)
  }
  const tally = `${checked} checked, ${malware.length} known malware, ${unknown.length} not checked`
  if (malware.length > 0) console.log(`[new-packages] REFUSED: ${what}: ${tally}. Do not install.`)
  else if (unknown.length > 0) console.log(`[new-packages] UNKNOWN: ${what}: ${tally}. Rerun if a site was down; for anything else the line above says what to change.`)
  else if (checked === 0) console.log(`[new-packages] ${what}: no version added, nothing to check`)
  else console.log(`[new-packages] ${what}: ${tally}. The control came back in all ${requests} request(s).`)
  return malware.length > 0 ? 1 : unknown.length > 0 ? 2 : 0
}

async function main(argv) {
  const named = { npm: [], pip: [] }
  const lockfiles = []
  let all = false
  for (let i = 0; i < argv.length; i++) {
    const [flag, value] = [argv[i], argv[i + 1]]
    if (flag === '--all-lockfiles') all = true
    else if ((flag === '--npm' || flag === '--pip') && value) {
      const at = value.lastIndexOf('@')
      if (at < 1) throw new Error(`${flag} takes name@version, not ${printable(value)}`)
      named[flag.slice(2)].push({ name: value.slice(0, at), version: value.slice(at + 1) })
      i++
    } else if (flag === '--lockfile' && value) {
      lockfiles.push(value)
      i++
    } else throw new Error(`unknown or incomplete option: ${printable(flag)}`)
  }
  if (named.npm.length + named.pip.length > 0) {
    if (all || lockfiles.length > 0) throw new Error('name versions or lockfiles, not both')
    const reads = [
      ...(named.npm.length ? [await checkVersions('npm', named.npm)] : []),
      ...(named.pip.length ? [await checkPip(named.pip)] : []),
    ]
    const sum = (k) => reads.reduce((n, r) => n + r[k], 0)
    return report({
      malware: reads.flatMap((r) => r.malware), unknown: reads.flatMap((r) => r.unknown), checked: sum('checked'), requests: sum('requests'),
    }, 'named versions')
  }

  const eventName = process.env.GITHUB_EVENT_NAME
  if (!eventName) throw new Error('GITHUB_EVENT_NAME is not set: outside CI, name the versions with --npm or --pip')
  if (all) {
    const tracked = git(['ls-files', '-z'], '.')
    if (tracked === null) throw new Error('could not list the tracked files')
    const known = [...NPM_LOCKFILES, ...OTHER_LOCKFILES]
    lockfiles.push(...tracked.split('\0').filter((f) => f && known.includes(basename(f)) && existsSync(f)))
    if (lockfiles.length === 0) {
      console.log('[new-packages] NOT CHECKED: git tracks no lockfile here. Packages installed by name, and pip requirements, are not read.')
      return 0
    }
  } else if (lockfiles.length === 0) throw new Error('name a lockfile, or pass --all-lockfiles')
  if (!eventName.startsWith('pull_request')) {
    console.log(`[new-packages] NOT CHECKED: a ${printable(eventName)} run adds nothing to a base. Versions are checked on the pull request that adds them.`)
    return 0
  }
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'))
  const added = await addedVersions(lockfiles, baseOf(event, dirname(lockfiles[0]) || '.'))
  const read = await checkVersions('npm', added.items)
  return report({ ...read, unknown: [...added.unknown, ...read.unknown] }, lockfiles.map(printable).join(', '))
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    process.exitCode = await main(process.argv.slice(2))
  } catch (err) {
    console.log(`${process.env.GITHUB_ACTIONS === 'true' ? '::error title=Packages not checked::' : 'UNKNOWN '}${printable(err.message)}`)
    process.exitCode = 2
  }
}
