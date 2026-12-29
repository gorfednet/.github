#!/usr/bin/env node
/**
 * What would this install put on the Mac, and is all of it checked? (plan row 1.790)
 *
 * Read by scripts/claude-hooks/install-guard.py, which works out what a command installs and hands it over as JSON
 * on stdin: { requests: [...], securityFix: "GHSA-..." | null }. A request is one of
 *   { kind: 'npm', specs: ['x@1'], before: '2026-12-22' | null }   resolved to every version it would bring
 *   { kind: 'lockfile', dir, ref?, path? }                         what the lockfile adds to origin's default branch
 *                                                                  (at a ref, for a worktree not made yet)
 *   { kind: 'pip', args: [...], dir }                              resolved the same way, by pip's own dry run
 *
 * Every version is held to two tests: it is not known malware, and it was published at least 7 days ago, since
 * most malware is found and pulled within days and has no advisory before that. A lockfile that is already
 * committed is held to the first only. Exit 0 passes; 1 is malware, 2 could not be checked, 3 is too young.
 *
 * Resolving runs no package code: npm writes a lockfile in an empty folder with scripts off, and pip's dry run is
 * held to wheels, because an sdist runs its own setup.py to say what it needs.
 *
 * `securityFix` waives the age, never the malware test, and only when that advisory names a package that is too
 * young. The hook logs each use.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkPip, lockedPackages } from './check-new-packages.mjs'
import { askGitHub, checkVersions, printable, sameName } from './known-malware-lib.mjs'

export const MIN_AGE_DAYS = 7
const DAY = 86_400_000

function run(cmd, args, cwd, timeout = 30_000) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], timeout })
    let [out, err] = ['', '']
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    child.on('error', (e) => resolve({ status: -1, out, err: e.message }))
    child.on('close', (status) => resolve({ status, out, err }))
  })
}

async function inTempDir(work) {
  const dir = mkdtempSync(join(tmpdir(), 'check-install-'))
  try {
    return await work(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const lastLine = (text) => printable(text.trim().split('\n').filter((l) => /error|ERR/i.test(l))[0] ?? 'no reason given')

/** Every version `npm install <specs>` would bring, dependencies included. */
const resolveNpm = ({ specs, before }) => inTempDir(async (dir) => {
  writeFileSync(join(dir, 'package.json'), '{}')
  const args = ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund', ...(before ? [`--before=${before}`] : []), '--', ...specs]
  const r = await run('npm', args, dir)
  if (r.status !== 0) throw new Error(`npm could not resolve ${specs.map(printable).join(' ')}: ${lastLine(r.err)}`)
  return [...lockedPackages(readFileSync(join(dir, 'package-lock.json'), 'utf8')).values()]
})

/** The versions a folder's lockfile adds to origin's default branch, and whether that lockfile is committed. */
async function readLockfile({ dir, ref = null, path = '.' }) {
  const git = (...args) => run('git', args, dir)
  // Relative to the repository's top: a worktree is a whole checkout, wherever the command that makes it stands.
  const at = (commit, file) => git('show', ref ? `${commit}:${join(path, file)}` : `${commit}:./${file}`)
  let file
  let text
  for (const name of ['npm-shrinkwrap.json', 'package-lock.json']) {
    if (text !== undefined) break
    const there = ref ? await at(ref, name) : null
    if (ref ? there.status !== 0 : !existsSync(join(dir, name))) continue
    file = name
    text = ref ? there.out : readFileSync(join(dir, name), 'utf8')
  }
  if (text === undefined) throw new Error(`${printable(join(ref ?? dir, path))} has no package-lock.json to read`)
  const now = lockedPackages(text)
  if ((await git('rev-parse', '--git-dir')).status !== 0) return { items: [...now.values()], committed: false }
  const committed = ref !== null ||
    ((await git('ls-files', '--error-unmatch', file)).status === 0 && (await git('diff', '--quiet', 'HEAD', '--', file)).status === 0)
  let base = null
  for (const main of ['refs/remotes/origin/HEAD', 'refs/remotes/origin/main']) {
    const fork = base ? null : await git('merge-base', ref ?? 'HEAD', main)
    if (fork?.status === 0) base = fork.out.trim()
  }
  if (!base && !committed) base = 'HEAD'
  const before = base ? await at(base, file) : { status: 1 }
  const had = before.status === 0 ? lockedPackages(before.out) : new Map()
  return { items: [...now].filter(([key]) => !had.has(key)).map(([, item]) => item), committed }
}

/** Every version `pip install <args>` would bring. */
const resolvePip = ({ args, dir }) => inTempDir(async (tmp) => {
  const report = join(tmp, 'report.json')
  const r = await run('python3', ['-m', 'pip', 'install', '--dry-run', '--ignore-installed', '--only-binary=:all:', '--quiet',
    '--disable-pip-version-check', '--report', report, ...args], dir)
  if (r.status !== 0) throw new Error(`pip could not resolve ${args.map(printable).join(' ')} from wheels alone: ${lastLine(r.err)}`)
  return JSON.parse(readFileSync(report, 'utf8')).install.map(({ metadata, download_info: from }) => {
    const item = { name: metadata.name, version: metadata.version }
    if (from.dir_info) return null // the project in this folder
    return from.url.startsWith('https://files.pythonhosted.org/') ? item : { ...item, why: `not from PyPI: ${printable(from.url)}` }
  }).filter(Boolean)
})

async function getJson(url) {
  for (let left = 1; ; left--) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10_000) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return await res.json()
    } catch (err) {
      if (left === 0) throw err
    }
  }
}

/** When a version was published, in ms. */
async function publishedAt(ecosystem, { name, version }) {
  if (ecosystem === 'npm') {
    const { time } = await getJson(`https://registry.npmjs.org/${name.replace('/', '%2f')}`)
    return Date.parse(time?.[version])
  }
  const { urls } = await getJson(`https://pypi.org/pypi/${encodeURIComponent(name)}/${encodeURIComponent(version)}/json`)
  // The newest file: a wheel added to an old release today is as unread as a new release.
  return Math.max(...urls.map((u) => Date.parse(u.upload_time_iso_8601)))
}

/** Splits versions into too young and undated. */
export async function checkAge(ecosystem, items, { published = publishedAt, now = Date.now() } = {}) {
  const [young, unknown, queue] = [[], [], [...items]]
  const worker = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      try {
        const at = await published(ecosystem, item)
        if (!Number.isFinite(at)) throw new Error('the registry gives no publish time')
        const days = (now - at) / DAY
        if (days < MIN_AGE_DAYS) young.push({ ...item, days: Math.max(0, Math.floor(days)) })
      } catch (err) {
        unknown.push({ ...item, why: `its age could not be read: ${printable(err.message)}` })
      }
    }
  }
  await Promise.all(Array.from({ length: 12 }, worker))
  return { young, unknown }
}

/** Whether an advisory names a package in the list, so the fix it asks for is what is being installed. */
async function advisoryNames(id, young, ask = askGitHub) {
  if (!/^GHSA(-[a-z0-9]{4}){3}$/.test(id)) return false
  const advisory = await ask(`advisories/${id}`)
  if (advisory.type === 'malware' || advisory.withdrawn_at) return false
  return (advisory.vulnerabilities ?? []).some((v) =>
    young.some((y) => v.package?.ecosystem === y.ecosystem && sameName(y.ecosystem, v.package.name) === sameName(y.ecosystem, y.name)))
}

export async function checkInstall({ requests, securityFix = null }) {
  const [malware, unknown, young] = [[], [], []]
  let count = 0
  for (const request of requests) {
    const ecosystem = request.kind === 'pip' ? 'pip' : 'npm'
    let items
    let committed = false
    try {
      if (request.kind === 'npm') items = await resolveNpm(request)
      else if (request.kind === 'pip') items = await resolvePip(request)
      else if (request.kind === 'lockfile') ({ items, committed } = await readLockfile(request))
      else throw new Error(`no such request: ${printable(request.kind)}`)
    } catch (err) {
      unknown.push({ name: request.kind, version: '', why: printable(err.message) })
      // A registry pulls known malware, so it no longer resolves. Asked for by exact version, it is still named.
      const exact = (request.specs ?? request.args ?? []).map((s) => /^(@?[^@=]+)(?:@|==)(\d[^@=]*)$/.exec(s)).filter(Boolean)
      malware.push(...(await checkVersions(ecosystem, exact.map(([, name, version]) => ({ name, version })))).malware)
      continue
    }
    unknown.push(...items.filter((i) => i.why))
    const good = items.filter((i) => !i.why)
    count += good.length
    const [known, age] = await Promise.all([
      ecosystem === 'pip' ? checkPip(good) : checkVersions('npm', good),
      committed ? { young: [], unknown: [] } : checkAge(ecosystem, good),
    ])
    malware.push(...known.malware)
    unknown.push(...known.unknown, ...age.unknown)
    young.push(...age.young.map((y) => ({ ...y, ecosystem })))
  }
  let waived = []
  if (securityFix && young.length > 0) {
    try {
      if (await advisoryNames(securityFix, young)) waived = young.splice(0)
      else unknown.push({ name: securityFix, version: '', why: 'this advisory names none of the packages that are too young' })
    } catch (err) {
      unknown.push({ name: securityFix, version: '', why: `the advisory could not be read: ${printable(err.message)}` })
    }
  }
  const lines = [
    ...malware.map((m) => `${printable(m.name)}@${printable(m.version)} is known malware (${m.id})`),
    ...unknown.map((u) => `${printable(u.name)}${u.version ? `@${printable(u.version)}` : ''} could not be checked: ${u.why}`),
    ...young.map((y) => `${printable(y.name)}@${printable(y.version)} was published ${y.days} day(s) ago, under ${MIN_AGE_DAYS}`),
  ]
  const code = malware.length > 0 ? 1 : unknown.length > 0 ? 2 : young.length > 0 ? 3 : 0
  return { code, count, lines, waived: waived.map((w) => `${w.name}@${w.version}`) }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  let result
  try {
    result = await checkInstall(JSON.parse(readFileSync(0, 'utf8')))
  } catch (err) {
    result = { code: 2, count: 0, lines: [`the check failed: ${printable(err.message)}`], waived: [] }
  }
  console.log(JSON.stringify(result))
  process.exitCode = result.code
}
