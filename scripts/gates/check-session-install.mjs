#!/usr/bin/env node
/**
 * What would this install put on the Mac, and is all of it checked? (plan row 1.790)
 *
 * Read by scripts/claude-hooks/install-guard.py, which works out what a command installs and hands it over as JSON
 * on stdin: { requests: [...], securityFix: "GHSA-..." | null, seconds: 47 }. A request is one of
 *   { kind: 'npm', specs: ['x@1'], before: '2026-12-22' | null, flags: ['--tag=next'], project, overrides }
 *                                                                  resolved to every version it would bring, as that
 *                                                                  project's .npmrc and (overrides: true) overrides pick
 *   { kind: 'lockfile', dir, ref?, path? }                         what the lockfile adds to origin's default branch
 *                                                                  (at a ref, for a worktree not made yet)
 *   { kind: 'pip', args: [...], python }                           resolved by pip's own dry run, for that Python
 *   { kind: 'release', repo | dir, tag | null }                    a GitHub release, null for the latest (plan row 1.795)
 *   { kind: 'repository', repo }                                   a clone, an archive or a file of a GitHub repository
 *   { kind: 'publisher', url }                                     a file on a server the hook lists as its project's own
 *
 * Every version is held to two tests: it is not known malware, and it was published at least 7 days ago, since
 * most malware is found and pulled within days and has no advisory before that. Only our own repositories have a
 * base to measure from: in any other, a clone's own origin included, every version in the lockfile is new. A
 * lockfile commit of ours that is pushed is held to the first test only; one that is only local gets both. Exit 0 passes; 1 is malware, 2 could not be checked, 3 is too young.
 *
 * Resolving runs no package code: npm writes a lockfile in an empty folder with scripts off. pip's dry run is held
 * to wheels, because an sdist runs its own setup.py to say what it needs, and starts in an empty folder. That option
 * doesn't reach a git address, a URL or a folder, so the hook refuses those and a requirements file is read for them
 * before pip sees it.
 *
 * What passed both tests is written to the record in known-malware-lib.mjs, by name, version and hash, and isn't asked
 * about again. The answer says how many were found there (`recorded`) and how many were asked about (`asked`).
 *
 * `securityFix` waives the age, never the malware test. For an install by name: the packages that advisory names, with
 * what they bring. For a lockfile: the packages it names and no other. The hook logs each use.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkPip, lockedPackages } from './check-new-packages.mjs'
import { addToRecord, askGitHub, checkVersions, printable, readRecord, sameName } from './known-malware-lib.mjs'

export const MIN_AGE_DAYS = 7
const DAY = 86_400_000
const PIP_VALUES = new Set(['-r', '-c', '--platform', '--python-version', '--implementation', '--abi', '--uploaded-prior-to']) // the hook passes these on with their value

const ON_GITHUB = /^(?:https:\/\/(?:[^@/?#]+@)?|(?:ssh:\/\/)?git@)github\.com[:/]([\w-]+\/[\w.-]+?)(?:\.git)?\/?$/i
const OURS = /^(https:\/\/([^@/?#]+@)?github\.com\/|(ssh:\/\/)?git@github\.com[:/])gorfednet\/[\w.-]+?(\.git)?\/?$/i

const open = { children: new Set(), dirs: new Set() } // what to clear away when the time is up

/** Ends a program and all it started: pip's `--python` runs a second pip. */
function end(child) {
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    child.kill('SIGKILL') // it never started, or is gone
  }
}

function run(cmd, args, cwd, timeout = 30_000) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } })
    open.children.add(child)
    const late = setTimeout(end, timeout, child)
    let [out, err] = ['', '']
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    child.on('error', (e) => {
      clearTimeout(late)
      resolve({ status: -1, out, err: e.message })
    })
    child.on('close', (status) => {
      clearTimeout(late)
      open.children.delete(child)
      resolve({ status, out, err })
    })
  })
}

async function inTempDir(work) {
  const dir = mkdtempSync(join(tmpdir(), 'check-install-'))
  open.dirs.add(dir)
  try {
    return await work(dir)
  } finally {
    open.dirs.delete(dir)
    rmSync(dir, { recursive: true, force: true })
  }
}

/** The error that says why: pip lists what it ignored first, and npm a bare code. */
export function reason(text) {
  const errors = text.trim().split('\n').filter((l) => /error/i.test(l) && !/Ignored the following|npm error code|A complete log/.test(l))
  return printable((errors[0] ?? 'no reason given').replace(/ \(from versions:.*/, ''))
}

/** What a project's own files make npm pick: its overrides, `$name` written out, and these lines of its .npmrc. No other line is copied: some hold tokens. */
export function projectPicks(project, withOverrides) {
  const read = (file) => {
    try {
      return readFileSync(join(project, file), 'utf8')
    } catch {
      return null
    }
  }
  if (!project) return { manifest: {}, npmrc: '' }
  const npmrc = (read('.npmrc') ?? '').split(/\r?\n/)
    .filter((l) => /^\s*(tag|before|legacy-peer-deps|strict-peer-deps|force|omit(\[\])?|include(\[\])?|optional|min-release-age|engine-strict|prefer-dedupe|install-strategy)\s*(=|$)/.test(l)).join('\n')
  const own = withOverrides ? JSON.parse(read('package.json') ?? '{}') : {}
  const asks = { ...own.peerDependencies, ...own.optionalDependencies, ...own.devDependencies, ...own.dependencies }
  const overrides = JSON.parse(JSON.stringify(own.overrides ?? {}), (_, v) => (typeof v === 'string' && v.startsWith('$') ? asks[v.slice(1)] ?? v : v))
  return { manifest: { overrides }, npmrc: `${npmrc}\n` }
}

/** Every version `npm install <specs>` would bring, dependencies included. */
const resolveNpm = ({ specs, before, flags = [], project = null, overrides = false }) => inTempDir(async (dir) => {
  const picks = projectPicks(project, overrides)
  writeFileSync(join(dir, 'package.json'), JSON.stringify(picks.manifest))
  writeFileSync(join(dir, '.npmrc'), picks.npmrc)
  // npm 12.2.3 takes a part bundled in a package for a download from elsewhere, and resolves nothing (npm/cli 9800). This run only
  // writes a lockfile, and lockedPackages names every address in it that isn't the registry's.
  const args = ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund', '--allow-remote=all', ...flags, ...(before ? [`--before=${before}`] : []), '--', ...specs]
  const r = await run('npm', args, dir)
  if (r.status !== 0) throw Object.assign(new Error(`npm could not resolve ${specs.map(printable).join(' ')}: ${reason(r.err)}`), { late: /with a date before/.test(r.err) })
  return [...lockedPackages(readFileSync(join(dir, 'package-lock.json'), 'utf8')).values()]
})

/** The versions a folder's lockfile adds to origin's default branch, and whether that lockfile is a commit of ours on the remote. */
async function readLockfile({ dir, ref = null, path = '.' }) {
  const git = (...args) => run('git', ['-c', 'core.fsmonitor=false', ...args], dir) // a clone's own config could name a program there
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
  // A clone of someone else's repository has their lockfile at its own origin: measured from there, nothing is ever added.
  if (!OURS.test((await git('remote', 'get-url', 'origin')).out.trim())) return { items: [...now.values()], committed: false }
  const clean = ref !== null ||
    ((await git('ls-files', '--error-unmatch', file)).status === 0 && (await git('diff', '--no-ext-diff', '--quiet', 'HEAD', '--', file)).status === 0)
  const last = clean ? (await git('log', '-1', '--format=%H', ref ?? 'HEAD', '--', ref ? `:/${join(path, file)}` : file)).out.trim() : ''
  const committed = last !== '' && (await git('for-each-ref', '--count=1', `--contains=${last}`, 'refs/remotes/origin')).out.trim() !== ''
  let base = null
  for (const main of ['refs/remotes/origin/HEAD', 'refs/remotes/origin/main']) {
    const fork = base ? null : await git('merge-base', ref ?? 'HEAD', main)
    if (fork?.status === 0) base = fork.out.trim()
  }
  const before = base ? await at(base, file) : { status: 1 }
  const had = before.status === 0 ? lockedPackages(before.out) : new Map()
  return { items: [...now].filter(([key]) => !had.has(key)).map(([, item]) => item), committed }
}

/** Refuses a requirements file that names anything but releases on PyPI: pip would run its setup.py to see what it needs. */
export function readRequirements(file, seen = new Set()) {
  if (seen.has(file)) return
  seen.add(file)
  for (const raw of readFileSync(file, 'utf8').replace(/\\\r?\n/g, ' ').split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, '').trim()
    const nested = /^(?:-r|--requirement|-c|--constraint)[\s=]*(\S+)$/.exec(line)
    if (nested) readRequirements(join(dirname(file), nested[1]), seen)
    else if (line && !/^(--only-binary[\s=]:all:|--prefer-binary|--require-hashes|--pre)$/.test(line) &&
      (!/^[A-Za-z0-9][\w.-]*\s*(\[[^\]]*\])?\s*([<>=!~(;]|--hash=|$)/.test(line) || /^\S+\.(whl|zip|tar|tgz|tbz|tar\.\w+)$/i.test(line))) {
      throw new Error(`${printable(file)} asks for something that is not a release on PyPI: ${printable(line)}`)
    }
  }
}

/** Every version `pip install <args>` would bring to that Python. This pip does the asking, since a venv's own may be too old to. */
const resolvePip = ({ args, python }) => inTempDir(async (tmp) => {
  args.forEach((a, i) => (a === '-r' || a === '-c') && readRequirements(args[i + 1]))
  const report = join(tmp, 'report.json')
  const r = await run('python3', ['-m', 'pip', '--python', python, 'install', '--dry-run', '--ignore-installed', '--only-binary=:all:', '--quiet',
    '--disable-pip-version-check', '--report', report, ...args], tmp)
  if (r.status !== 0) {
    const why = reason(r.err)
    throw new Error(`${/no matching distribution|could not find a version/i.test(why) ? 'pip finds no wheels for this Python' : 'pip could not resolve it'}: ${why}`)
  }
  return JSON.parse(readFileSync(report, 'utf8')).install.map(({ metadata, download_info: from }) => {
    const item = { name: metadata.name, version: metadata.version, hash: `sha256:${from.archive_info?.hashes?.sha256}` }
    return from.url.startsWith('https://files.pythonhosted.org/') ? item : { ...item, why: `not from PyPI: ${printable(from.url)}` }
  })
})

/** The day a publisher's server gives a file, before it is downloaded. */
async function readPublisher({ url }) {
  const res = await fetch(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(15_000) })
  if (!res.ok) throw new Error(res.status < 400 ? 'it is sent on to another address. Use that one' : `HTTP ${res.status}`)
  const days = (Date.now() - Date.parse(res.headers.get('last-modified'))) / DAY
  if (!Number.isFinite(days)) throw new Error('its server gives it no date')
  return days < MIN_AGE_DAYS ? [{ name: url, version: '', days: Math.max(0, Math.floor(days)) }] : []
}

/**
 * What GitHub says of someone else's repository, and of one release in it, before any of it is downloaded: that it is
 * there under this name, and that it and the release's newest file are 7 days old. It can't say the code is harmless.
 */
async function readGitHub({ kind, repo, dir, tag }, ask = askGitHub) {
  if (!repo) {
    // gh prefers a remote named `upstream`, which it adds to a fork, so each one on GitHub counts and not only origin.
    const urls = (await run('git', ['remote', '-v'], dir)).out.split('\n').map((line) => line.split(/\s/)[1] ?? '')
    const named = new Set(urls.map((url) => ON_GITHUB.exec(url)?.[1].toLowerCase()).filter(Boolean))
    if (named.size > 0 && [...named].every((name) => name.startsWith('gorfednet/'))) return []
    if (named.size !== 1) throw new Error(`the folder names ${named.size ? 'more than one' : 'no'} GitHub repository. Name it with -R <owner>/<name>`)
    ;[repo] = named
  }
  const about = await ask(`repos/${repo}`)
  // A name its owner gave up can be taken by anyone, and GitHub follows a move without a word.
  if (about.full_name?.toLowerCase() !== repo.toLowerCase()) throw new Error(`${repo} is now ${about.full_name}. Use that name if it is the one you mean`)
  const dates = [{ name: repo, version: '', at: about.created_at }]
  if (kind === 'release') {
    const release = await ask(`repos/${repo}/releases/${tag ? `tags/${encodeURIComponent(decodeURIComponent(tag))}` : 'latest'}`)
    if (!Array.isArray(release.assets)) throw new Error(`GitHub lists no files for that release of ${repo}`)
    if (tag && release.tag_name !== decodeURIComponent(tag)) throw new Error(`GitHub answered with another release of ${repo}`)
    for (const at of [release.published_at, ...release.assets.map((a) => a.updated_at)]) dates.push({ name: repo, version: release.tag_name, at })
  }
  return dates.map(({ name, version, at }) => {
    const days = (Date.now() - Date.parse(at)) / DAY
    if (!Number.isFinite(days)) throw new Error(`GitHub gives no date for ${repo}`)
    return { name, version, days: Math.max(0, Math.floor(days)) }
  }).filter((d) => d.days < MIN_AGE_DAYS).sort((a, b) => a.days - b.days).slice(0, 1)
}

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

/** Splits versions into too young and undated, and adds the others to `old` as it goes. */
export async function checkAge(ecosystem, items, { published = publishedAt, now = Date.now(), old = new Set() } = {}) {
  const [young, unknown, queue] = [[], [], [...items]]
  const worker = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      try {
        const at = await published(ecosystem, item)
        if (!Number.isFinite(at)) throw new Error('the registry gives no publish time')
        const days = (now - at) / DAY
        if (days < MIN_AGE_DAYS) young.push({ ...item, days: Math.max(0, Math.floor(days)) })
        else old.add(item)
      } catch (err) {
        unknown.push({ ...item, why: `its age could not be read: ${printable(err.message)}` })
      }
    }
  }
  await Promise.all(Array.from({ length: 12 }, worker))
  return { young, unknown }
}

/**
 * What an advisory lets through: `{ why }` when it doesn't cover this install, else the young packages it waives. By name,
 * it must name every package asked for, and what they bring comes along. In a lockfile it waives what it names.
 */
async function waivedBy(id, young, { kind, specs, args }, ecosystem, ask = askGitHub) {
  const none = { why: 'this advisory names none of the packages that are too young' }
  if (!/^GHSA(-[a-z0-9]{4}){3}$/.test(id)) return none
  const advisory = await ask(`advisories/${id}`)
  if (advisory.type === 'malware' || advisory.withdrawn_at) return none
  const plain = (name) => sameName(ecosystem, name)
  const named = new Set((advisory.vulnerabilities ?? []).filter((v) => v.package?.ecosystem === ecosystem).map((v) => plain(v.package.name)))
  const fixes = young.filter((y) => named.has(plain(y.name)))
  if (fixes.length === 0) return none
  if (kind === 'lockfile') return { waives: fixes }
  // Anything else on the command could bring young packages of its own, and they'd look the same as the fix's.
  const rest = (specs ?? args ?? []).filter((a, i, all) => !a.startsWith('-') && !PIP_VALUES.has(all[i - 1]))
  const other = args?.includes('-r') ? 'what the requirements file asks for'
    : rest.map((s) => /^(@[^/]+\/)?[\w.-]*/.exec(s)[0]).find((name) => !named.has(plain(name)))
  return other ? { why: `this advisory doesn't name ${printable(other)}. Install the fix by itself` } : { waives: young }
}

const DATED_IN = 1_000 // how much longer a pushed lockfile of ours waits for ages, which decide only what is written down

/** Takes every pass of a package an advisory names back, whatever its version. Stamped now: a pass from before this answer is older. */
const takeBack = (ecosystem, malware) =>
  malware.map(({ name }) => ({ at: new Date().toISOString(), ecosystem, name: String(name), removed: true }))

/** Adds to the record if it can. What isn't written down is asked about again next time. */
function note(record, lines) {
  try {
    if (addToRecord(lines, record)) record.broken = false // started again: what the next request adds goes after it
  } catch {
    // The install was checked all the same.
  }
}

/** What passed both tests: `old` holds those whose age is known and enough. One bad or unread version of a package keeps its others out. */
function passes(ecosystem, began, old, known) {
  const not = new Set([...known.malware, ...known.unknown].map((i) => sameName(ecosystem, i.name)))
  return old.filter((i) => !not.has(sameName(ecosystem, i.name)))
    .map(({ name, version, hash }) => ({ at: new Date(began).toISOString(), ecosystem, name, version, hash }))
}

/**
 * For the daily read of every locked version (plan row 1.791), in place of `checkVersions`, called once a day for each
 * ecosystem with all its versions, since each call reads the whole record again: asks about the versions it
 * is given and every one with a pass here, each once, and answers for each item it was given, so a version locked in
 * two places is named twice. A hit takes the pass away, so the next install is asked about and refused. When every pass
 * was read, they count for another FRESH_DAYS. A record that can't be written is one more `unknown`, beside the hits.
 */
export async function readAgain(ecosystem, items, options = {}) {
  const at = new Date().toISOString()
  const record = readRecord()
  const passed = record.versions(ecosystem)
  const key = (i) => `${sameName(ecosystem, i.name)}@${i.version}`
  const all = [...new Map([...passed, ...items].map((i) => [key(i), i])).values()]
  const read = await (ecosystem === 'pip' ? checkPip : (list, o) => checkVersions(ecosystem, list, o))(all, options)
  const unread = new Set(read.unknown.map((u) => sameName(ecosystem, u.name)))
  const each = (found) => {
    const given = items.filter((i) => key(i) === key(found))
    return given.length > 0 ? given.map((i) => ({ ...found, ...i })) : [found]
  }
  const [malware, unknown] = [read.malware.flatMap(each), read.unknown.flatMap(each)]
  try {
    const renewed = !passed.some((p) => unread.has(sameName(ecosystem, p.name)))
    addToRecord([...takeBack(ecosystem, read.malware), ...(renewed ? [{ at, ecosystem, reread: true }] : [])], record)
  } catch (err) {
    unknown.push({ name: 'the record of what passed', version: '', why: `it could not be written, so a pass may outlive a hit: ${printable(err.message)}` })
  }
  return { ...read, malware, unknown }
}

export async function checkInstall({ requests, securityFix = null }) {
  const [malware, unknown, young, waived] = [[], [], [], []]
  const [began, record, asked] = [Date.now(), readRecord(), { malware: 0, age: 0 }]
  let [count, recorded] = [0, 0]
  const late = [] // the date of each request npm found no version old enough for, '' where only its own age limit sets one
  for (const request of requests) {
    if (['release', 'repository', 'publisher'].includes(request.kind)) {
      try {
        young.push(...(await (request.kind === 'publisher' ? readPublisher(request) : readGitHub(request))))
      } catch (err) {
        unknown.push({ name: request.url ?? request.repo ?? 'the release', version: '', why: printable(err.message) })
      }
      continue
    }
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
      if (err.late) late.push(request.before ?? '')
      // A registry pulls known malware, so it no longer resolves. Asked for by exact version, it is still named.
      const exact = (request.specs ?? request.args ?? []).map((s) => /^(@?[^@=]+)(?:@|==)(\d[^@=]*)$/.exec(s)).filter(Boolean)
      const gone = (await checkVersions(ecosystem, exact.map(([, name, version]) => ({ name, version })))).malware
      note(record, takeBack(ecosystem, gone))
      malware.push(...gone)
      continue
    }
    unknown.push(...items.filter((i) => i.why))
    const good = items.filter((i) => !i.why)
    count += good.length
    const found = new Map(good.map((i) => [i, record.find(ecosystem, i)]))
    const [toAsk, toDate] = [good.filter((i) => !found.get(i)?.fresh), good.filter((i) => !found.get(i))]
    recorded += good.length - toAsk.length
    asked.malware += toAsk.length
    asked.age += toDate.length
    // A pushed commit of ours isn't held to the age test. Its age is read all the same, for the record: what comes in time is saved.
    const old = new Set(good.filter((i) => found.get(i)))
    const ages = checkAge(ecosystem, toDate, { old })
    const known = await (ecosystem === 'pip' ? checkPip(toAsk) : checkVersions('npm', toAsk))
    const dated = await (committed ? Promise.race([ages, new Promise((done) => setTimeout(done, DATED_IN, null))]) : ages)
    note(record, [...takeBack(ecosystem, known.malware), ...passes(ecosystem, began, toAsk.filter((i) => old.has(i)), known)])
    const age = committed ? { young: [], unknown: [] } : dated
    malware.push(...known.malware)
    unknown.push(...known.unknown, ...age.unknown)
    if (!securityFix || age.young.length === 0) {
      young.push(...age.young)
      continue
    }
    const { why, waives = [] } = await waivedBy(securityFix, age.young, request, ecosystem)
      .catch((err) => ({ why: `the advisory could not be read: ${printable(err.message)}` }))
    if (why) unknown.push({ name: securityFix, version: '', why })
    waived.push(...waives)
    if (!why) young.push(...age.young.filter((y) => !waives.includes(y)).map((y) => ({ ...y, but: `, and ${securityFix} doesn't name it` })))
  }
  const lines = [
    ...malware.map((m) => `${printable(m.name)}@${printable(m.version)} is known malware (${m.id})`),
    ...unknown.map((u) => `${printable(u.name)}${u.version ? `@${printable(u.version)}` : ''} could not be checked: ${u.why}`),
    ...young.map((y) => `${printable(y.name)}${y.version ? `@${printable(y.version)}` : ''} was published ${y.days} day(s) ago, under ${MIN_AGE_DAYS}${y.but ?? ''}`),
  ]
  const code = malware.length > 0 ? 1 : unknown.length > 0 ? 2 : young.length > 0 ? 3 : 0
  return { code, count, recorded, asked, late, lines, waived: waived.map((w) => `${w.name}@${w.version}`) }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  let result
  try {
    const asked = JSON.parse(readFileSync(0, 'utf8'))
    setTimeout(() => {
      for (const child of open.children) end(child)
      for (const dir of open.dirs) rmSync(dir, { recursive: true, force: true })
      console.log(JSON.stringify({ code: 2, count: 0, lines: [`the check took over ${Math.round(asked.seconds)} seconds. Install fewer packages at once, or try again`], waived: [] }))
      process.exit(2)
    }, (asked.seconds ?? 45) * 1000).unref()
    result = await checkInstall(asked)
  } catch (err) {
    result = { code: 2, count: 0, lines: [`the check failed: ${printable(err.message)}`], waived: [] }
  }
  // Out at once: a program that never started leaves its 30-second timer behind.
  process.stdout.write(`${JSON.stringify(result)}\n`, () => process.exit(result.code))
}
