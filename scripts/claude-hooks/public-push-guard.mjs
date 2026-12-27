#!/usr/bin/env node
/**
 * Git pre-push hook: refuse a push that would publish private detail to a PUBLIC repository
 * (plan row 1.30g; replaces the shell-text parser of .github 216).
 *
 * Git hands the hook the remote name, its URL and one line per ref it is about to send:
 * `<local ref> <local sha> <remote ref> <remote sha>`. Whatever the shell spelling of the
 * push, those lines are what goes out, so nothing here reads a command.
 *
 * - A repository on the local private list is read for one thing only, a mail address on the private address list
 *   (below). Nothing else about it is checked. Nothing at all is read for a remote that is a path on
 *   this machine. Any other remote counts as public. For a gorfednet repository not on the list, gh is
 *   asked for the list once more first (a repository made since the list was cut); other owners are
 *   never looked up.
 * - The list is a local file (private-repos.txt, one owner/name per line), refreshed from gh
 *   at install, at most once a day by the first push after it goes stale (a failure is ignored), and
 *   by that one extra ask. gh is only ever asked for the whole list, never about one repository.
 * - The target's allowlist is read from the remote's default branch tip, as the remote reports it now,
 *   never from the push boundary, the working tree or any commit the pusher sent: a change can't clear
 *   itself (one new `site` line counts for its own push), and a branch cut before an exemption landed still sees it.
 * - Outgoing commits are those reachable from the sent shas and not from anything the remote
 *   holds now (`git ls-remote`, not tracking refs, which go stale). scripts/privacy-guard.mjs
 *   reads them (messages, every commit's diff, the net diff). Ref names, and an annotated tag's
 *   own name, tagger line and message, are read here.
 * - private-addresses.txt beside this file lists mail addresses that may appear in no repository, as salted hashes
 *   (plan row 1.502). install-git-hooks.sh makes it, --add-address adds to it (never the address that signs commits, row 1.633),
 *   --none-listed says none belongs on it, --reset empties it. Installed, a missing or unreadable list refuses every push, and so
 *   does one that has lost its entries; one never filled prints a notice until --none-listed. Run from a checkout, a missing one is a notice.
 * - It fails closed once the remote is public: any error ends in a refusal (exit 1).
 *
 * Installed by install-git-hooks.sh into ~/.claude/git-hooks, with privacy-guard.mjs beside it.
 * `git push --no-verify` skips every git hook; the deny entry for it lives in ops control/claude-home.
 */
import { spawnSync } from 'node:child_process'
import { accessSync, closeSync, constants, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const LIST = process.env.PUBLIC_PUSH_GUARD_LIST || join(HERE, 'private-repos.txt')
const GUARD = process.env.PUBLIC_PUSH_GUARD_SCRIPT || join(HERE, 'privacy-guard.mjs')
// The fleet's plan of record, copied in by install-git-hooks.sh: its public sites count as said in every repository.
const FLEET = process.env.PUBLIC_PUSH_GUARD_FLEET || join(HERE, 'fleet.json')
const ADDRESSES = join(HERE, 'private-addresses.txt')
const FILLED = join(HERE, 'private-addresses.filled') // written by the first --add-address: an empty list is then a lost one
// The line --none-listed leaves in the list. It lives in the file, so a lost file still refuses every push.
const NONE_LISTED = '# none-listed: no address belongs on this list'
const LIST_HEADER = '# Mail addresses that may appear in no repository, as salted hashes. Never the address that signs commits.'
const LIST_IS_FOR = 'The list is for an address that may appear in no repository, never the one that signs commits.'
const COMMAND = `node ${join(HERE, 'public-push-guard.mjs')}`
const INSTALLED = existsSync(join(HERE, 'node-path')) // install-git-hooks.sh writes it
const REFRESH_AFTER_MS = 24 * 60 * 60 * 1000
const ZERO = /^0+$/
const NAME_RULES = ['private-ip', 'session-id', 'tailnet-name', 'internal-host', 'private-repo', 'private-address']
const TAGGER_RULES = ['private-ip', 'session-id', 'tailnet-name', 'internal-host', 'private-address']

class Refuse extends Error {}
const refuse = (message) => {
  throw new Refuse(message)
}

const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 40_000, ...opts })
export const git = (args, opts) => run('git', ['-c', 'core.quotepath=false', ...args], opts)
// Calls that reach the remote go through git-net (row 1.511): each attempt bounded, then retried, so one stalled TLS
// handshake doesn't refuse the push. install-git-hooks.sh copies it beside this file; in the repository it is ../lib/git-net.
// Without it a call keeps its one attempt under `timeout`, as before. Either way a call that gives up exits non-zero.
const runnable = (p) => { try { accessSync(p, constants.X_OK); return true } catch { return false } }
const GIT_NET = [join(HERE, 'git-net'), join(HERE, '..', 'lib', 'git-net')].find(runnable)
const PAUSE = /^[0-9]+$/.test(process.env.GIT_NET_PAUSE ?? '') ? Number(process.env.GIT_NET_PAUSE) : 5
const gitRemote = (args, { bound, timeout }) => GIT_NET
  ? run(GIT_NET, ['-c', 'core.quotepath=false', ...args], { env: { ...process.env, GIT_NET_BOUND: String(bound), GIT_NET_TRIES: '2' }, timeout: (2 * (bound + 4 + 1.5 * PAUSE) + 5) * 1000 })
  : git(args, { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, timeout })
/** A git call that must work: a failure reads as "can't tell", never as "nothing there". */
const must = (args, what) => {
  const r = git(args)
  if (r.status !== 0) refuse(`git could not ${what}.`)
  return r.stdout
}

// The host is matched whole, straight after the scheme and any userinfo (or at the start of an scp-style URL).
// Userinfo holds no `?`, `#` or backslash: an https URL with a `#` before the at sign has its host before the `#`, and the rest is a fragment.
const GITHUB_URL = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#\\\s]+@)?(?:ssh\.)?github\.com(?::\d+)?\/+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i
const GITHUB_SCP = /^(?:[^@/:\s]+@)?(?:ssh\.)?github\.com:\/*([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i

/**
 * owner/name from a GitHub URL, lowercase; null for anything else: ssh://, https:// (with userinfo or a port) or
 * scp-style on github.com. A github.com that only appears inside another host's name or in a path is not GitHub.
 */
export const slugOf = (url) => {
  const u = String(url ?? '').trim()
  const m = GITHUB_URL.exec(u) ?? GITHUB_SCP.exec(u)
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null
}

/** Refresh the private list from gh. False when gh can't answer or the write fails; the list on disk then stands. */
export function refresh() {
  try {
    const r = run('gh', ['repo', 'list', 'gorfednet', '--visibility', 'private', '--limit', '1000', '--json', 'nameWithOwner', '--jq', '.[].nameWithOwner'], { timeout: 20_000 })
    if (r.status !== 0 || !r.stdout.trim()) return false
    const tmp = `${LIST}.${process.pid}.tmp`
    writeFileSync(tmp, r.stdout.toLowerCase(), { mode: 0o600 })
    renameSync(tmp, LIST)
    return true
  } catch {
    return false
  }
}

/** The private repositories, as owner/name. A missing list is an error, never an empty one. */
export function privateList() {
  if (existsSync(LIST) && Date.now() - statSync(LIST).mtimeMs > REFRESH_AFTER_MS && !refresh()) {
    // The one place a push may call gh, at most once a day. If gh can't answer, the list stands and the next try is in an hour.
    try {
      const retry = new Date(Date.now() - REFRESH_AFTER_MS + 60 * 60 * 1000)
      utimesSync(LIST, retry, retry)
    } catch {
      // a list we can't touch is still a list
    }
  }
  if (!existsSync(LIST)) refuse(`the private repository list (${LIST}) is missing, so this push can't be classified. Run install-git-hooks.sh.`)
  const lines = readFileSync(LIST, 'utf8').split('\n').map((l) => l.trim().toLowerCase()).filter((l) => l && !l.startsWith('#'))
  if (lines.length === 0) refuse(`the private repository list (${LIST}) is empty, so this push can't be classified. Run install-git-hooks.sh.`)
  return new Set(lines)
}

/** A remote that is a path on this machine (or file://), not a host: nothing is published by pushing to it. */
export const isLocalPath = (url) => /^(?:\/|\.\.?\/|file:\/\/)/.test(String(url ?? ''))

/**
 * The slug a push goes to. An insteadOf rewrite hides it from the URL git passes, so a configured URL
 * counts only when its rewritten form is the very URL this push goes to (git runs the hook once per push URL).
 */
export function remoteSlug(name, url, cwd) {
  // A path on this machine is never a GitHub repository, even when it ends in github.com/<owner>/<name>.git.
  const slugOfRemote = (u) => (isLocalPath(u) ? null : slugOf(u))
  const direct = slugOfRemote(url)
  if (direct) return direct
  const configured = ['url', 'pushurl'].flatMap((k) => git(['config', '--get-all', `remote.${name}.${k}`], { cwd }).stdout.split('\n')).filter(Boolean)
  if (!url) return slugOfRemote(configured[0]) // no push in hand (the gh text hook): the remote's own URL
  const same = configured.find((raw) => raw === url || git(['ls-remote', '--get-url', raw], { cwd }).stdout.trim() === url)
  return same ? slugOfRemote(same) : null
}

const ALLOW_PATH = '.github/privacy-guard-allow.txt'

/**
 * The target repository's allowlist as the remote's default branch holds it right now. That commit is
 * fetched, when this clone lacks it, while the remote is asked what it holds. A change in the push can't clear itself, and a stale clone still sees
 * an exemption main gained since. Nothing readable (no HEAD, no file, a failed fetch) is no exemptions.
 */
export function allowTextAtRemote(headSha) {
  if (!headSha) return ''
  const r = git(['show', `${headSha}:${ALLOW_PATH}`])
  return r.status === 0 ? r.stdout : ''
}

const guardModule = () => (existsSync(GUARD) ? import(pathToFileURL(GUARD).href) : refuse(`${GUARD} is missing, so the guard can't run.`))

/** The private address list: its text, and its entries. Never an error that repeats a line of it. */
export async function addressList({ quiet = false } = {}) {
  if (!existsSync(ADDRESSES)) {
    if (INSTALLED) refuse(`the private address list (${ADDRESSES}) is missing. Add its addresses again with --add-address, or, if its owner says none belongs on it, run ${COMMAND} --none-listed.`)
    console.error('public-push-guard: note: no private address list beside this script, so no push is checked for one.')
    return { text: '', entries: [] }
  }
  const { parseAddressList } = await guardModule()
  let text
  let entries
  try {
    text = readFileSync(ADDRESSES, 'utf8')
    entries = parseAddressList(text)
  } catch (error) {
    refuse(`the private address list (${ADDRESSES}) can't be read (${error.code ?? error.message}). Mend it, or empty it with ${COMMAND} --reset and add its addresses again.`)
  }
  if (entries.length === 0 && !quiet && existsSync(FILLED)) refuse(`the private address list (${ADDRESSES}) has lost its addresses. Add them again with --add-address, or, if its owner says none belongs on it, run ${COMMAND} --none-listed.`)
  const none = text.split('\n').some((l) => l.trim() === NONE_LISTED)
  if (entries.length === 0 && !quiet && !none) console.error(`public-push-guard: note: the private address list (${ADDRESSES}) holds no address, so no push is checked for one. If none belongs on it: ${COMMAND} --none-listed`)
  return { text, entries }
}

/** Replace a file whole, readable by its owner only: a write that fails leaves the old one. */
function replaceFile(path, text) {
  const next = `${path}.${process.pid}.tmp`
  rmSync(next, { force: true }) // `mode` counts only for a file this write creates
  writeFileSync(next, text, { mode: 0o600 })
  renameSync(next, path)
}

// In a checkout the list would sit in a repository's own tree, one `git add` from being published.
const installedOnly = () => {
  if (!INSTALLED) refuse('run the installed copy (~/.claude/git-hooks) to change the address list. Nothing was changed.')
}

/**
 * Who signs commits on this machine: the addresses in the environment and the global git config, and for each clone under
 * the installer's AUDIT_ROOT its own config and every author and committer on origin's default branch. Worktrees share a
 * clone, so each common git directory is read once. What can't be read is said, never taken for one that holds nothing.
 */
function commitIdentities() {
  const recorded = join(HERE, 'audit-root') // the root the installer ran with
  const root = process.env.AUDIT_ROOT || (existsSync(recorded) && readFileSync(recorded, 'utf8').trim()) || join(homedir(), 'Developer', 'gorfednet')
  const env = { ...process.env }
  for (const k of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE']) delete env[k] // they would answer for every clone
  const ask = (...args) => git(args, { env })
  const lines = new Set()
  const keep = (text) => text.split('\n').filter(Boolean).forEach((l) => lines.add(l))
  for (const k of ['GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_EMAIL']) keep(process.env[k] ?? '')
  /** False when git can't say. Exit 1 is "no such key". */
  const config = (...scope) => {
    const r = ask(...scope, '--get-regexp', '^(user|author|committer)\\.email$')
    if (r.status === 0) keep(r.stdout)
    return r.status === 0 || r.status === 1
  }
  if (!config('config', '--global', '--includes')) refuse('git could not read the global git config, so the address can\'t be told from the one that signs commits. Nothing was added.')
  const seen = new Set()
  let broken = 0
  let unread = 0
  let names
  try {
    names = readdirSync(root)
  } catch (error) {
    return { text: [...lines].join('\n'), checked: `Compared with the global git config only: ${root} can't be read (${error.code}), so no clone was.` }
  }
  for (const name of names) {
    const dir = join(root, name)
    const at = ask('-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir')
    if (at.status !== 0) {
      if (existsSync(join(dir, '.git'))) broken += 1
      continue
    }
    const common = at.stdout.trim()
    if (seen.has(common)) continue
    seen.add(common)
    const configured = config('--git-dir', common, 'config')
    // All three: origin/HEAD can be missing, or name a branch the remote has since replaced.
    const tips = ['HEAD', 'main', 'master'].map((b) => ask('--git-dir', common, 'rev-parse', '--verify', '-q', `refs/remotes/origin/${b}^{commit}`)).filter((r) => r.status === 0).map((r) => r.stdout.trim())
    const log = tips.length > 0 && ask('--git-dir', common, '-c', 'log.showSignature=false', 'log', '--format=%an <%ae>%n%cn <%ce>', ...tips, '--')
    if (log && log.status === 0) keep(log.stdout)
    if (!configured || !log || log.status !== 0) unread += 1
  }
  const total = seen.size + broken
  const missed = unread + broken > 0 ? ` ${unread + broken} of them could not be read in full (git failed, or there is no default branch of origin here), so an address that signs commits only there would not be caught.` : ''
  return { text: [...lines].join('\n'), checked: `Compared with the global git config and ${total} clone${total === 1 ? '' : 's'} under ${root}.${missed}` }
}

/** `--add-address`: one address on standard input goes on the list as a salted hash. Neither is printed. */
async function addAddress() {
  installedOnly()
  const { addressEntry, listedAddresses, parseAddressList } = await guardModule()
  const address = readFileSync(0, 'utf8').trim().toLowerCase()
  const entry = addressEntry(address)
  const alone = parseAddressList(entry)
  // It must be one address, and one the guard can find again.
  if (!/^[^\s@]+@[^\s@]+$/.test(address) || !listedAddresses(address, alone).includes(address)) refuse('standard input does not hold one mail address the guard can match. Nothing was added.')
  const { text, entries } = existsSync(ADDRESSES) ? await addressList({ quiet: true }) : { text: `${LIST_HEADER}\n`, entries: [] }
  const known = listedAddresses(address, entries).length > 0
  // Asked of the matcher a push is read with, so what passes here can't refuse a push for its author line (a `+tag` counts).
  const signs = commitIdentities()
  if (listedAddresses(signs.text, alone).length > 0) refuse(`that address signs commits here, or has on a default branch, so listing it can refuse every push. Nothing was added.${known ? ` It is on the list already: ${COMMAND} --reset empties the list, then add the others again.` : ''}\n${LIST_IS_FOR}\n${signs.checked}`)
  replaceFile(FILLED, '') // first: stopped after this, an empty list refuses instead of passing for one never filled
  if (!known) {
    const kept = text.split('\n').filter((l) => l.trim() !== NONE_LISTED).join('\n')
    replaceFile(ADDRESSES, `${kept}${kept && !kept.endsWith('\n') ? '\n' : ''}${entry}\n`)
  }
  console.log(`${known ? 'Already listed' : 'Added'}. The list holds ${entries.length + (known ? 0 : 1)}.\n${LIST_IS_FOR}\n${signs.checked}`)
  return 0
}

/** `--none-listed` and `--reset`: an empty list, with the line that says none belongs on it or without. The old one need not be readable. */
function emptyList({ none }) {
  installedOnly()
  let held = existsSync(FILLED)
  let was
  try {
    const dropped = readFileSync(ADDRESSES, 'utf8').split('\n').filter((l) => l.trim() && !l.trim().startsWith('#')).length
    was = `${dropped} dropped`
    held ||= dropped > 0
  } catch (error) {
    was = error.code === 'ENOENT' ? '0 dropped, there was no list' : `the old one could not be read (${error.code}), so what it held is not counted`
  }
  replaceFile(ADDRESSES, `${LIST_HEADER}\n${none ? `${NONE_LISTED}\n` : ''}`)
  rmSync(FILLED, { force: true }) // last: stopped before this, an empty list still refuses
  console.log(`The list is empty: ${was}. ${none ? 'No push prints a notice about it.' : `Each push prints a notice until an address is added, or ${COMMAND} --none-listed says none belongs on it.`}${held ? '\nIt held addresses before. No push is checked for them now: add back any that still belong.' : ''}\n${LIST_IS_FOR}`)
  return 0
}

/** A git log's lines, through a file: a first push can carry more history than one string holds. */
function* logLines(args) {
  const scratch = mkdtempSync(join(tmpdir(), 'ppg-'))
  const fd = openSync(join(scratch, 'log'), 'w+')
  try {
    const r = git(['log', ...args], { stdio: ['ignore', fd, 'pipe'], timeout: 600_000 })
    if (r.status !== 0) refuse(`git could not read the outgoing commits${r.error ? ` (${r.error.code})` : ''}, so they can't be checked for a listed address. Reading a merge needs git 2.36 or later.`)
    const chunk = Buffer.alloc(1 << 24)
    let rest = ''
    for (let at = 0, n; (n = readSync(fd, chunk, 0, chunk.length, at)) > 0; at += n) {
      const lines = (rest + chunk.latin1Slice(0, n).replaceAll('\0', '')).split('\n') // a UTF-16 file has a NUL between letters
      rest = lines.pop()
      yield* lines
    }
    yield rest
  } finally {
    closeSync(fd)
    rmSync(scratch, { recursive: true, force: true })
  }
}

/** A push to a private repository, read for listed addresses and nothing else, in what the remote says it lacks. */
async function checkAddresses(slug, url, updates, { entries }) {
  if (entries.length === 0) return
  const { listedAddresses } = await guardModule()
  const check = (text, what) => {
    if (listedAddresses(text, entries).length > 0) refuse(`${what} in this push to ${slug} holds a mail address on the private list, which may appear in no repository, a private one included.\nNothing was sent. Take it out of the commit that adds it (a later commit that removes it isn't enough), then push again.\n${LIST_IS_FOR}`)
  }
  for (const u of updates) {
    check(u.rref, 'a branch or tag name')
    let obj = u.sha
    for (let depth = 0; must(['cat-file', '-t', obj], 'read the type of a sent object').trim() === 'tag'; depth += 1) {
      if (depth === 20) refuse('a chain of more than 20 tags can\'t be read to its end.')
      const body = must(['cat-file', 'tag', obj], 'read a tag')
      check(body, 'a tag')
      obj = /^object (\S+)/.exec(body)?.[1] ?? refuse('a tag object has no target, so it can\'t be read.')
    }
  }
  // Asked of the remote, as on the public path: a tracking ref goes stale, or belongs to a remote nothing checked.
  const range = [...updates.map((u) => u.sha), '--not', ...remoteState(url, updates).holds, '--']
  let sha = ''
  for (const line of logLines(['--format=%x01%h%n%an <%ae>%n%cn <%ce>%n%B', ...range])) {
    if (line.startsWith('\u0001')) sha = line.slice(1)
    else check(line, `the message, author or committer of commit ${sha}`)
  }
  // Only what a commit adds: a line or a path it takes out passes. A merge gives what it wrote itself.
  let header = ''
  for (const line of logLines(['-p', '--remerge-diff', '--text', '--no-renames', '--unified=0', '--no-color', '--no-ext-diff', '--no-textconv', '--format=commit %h', ...range])) {
    if (line.startsWith('commit ')) sha = line.slice(7)
    else if (line.startsWith('diff --git ')) header = line
    else if (line.startsWith('+') || line.startsWith('new file mode')) check(line.startsWith('+') ? line : header, `a line or path that commit ${sha} adds`)
  }
}

/** privacy-guard's own functions, plus the scanning context for names and messages. A name the allowlist's `repo` lines clear is not scanned for. */
export async function loadGuard(list, allowText = '', head = '', addresses = []) {
  const mod = await guardModule()
  const names = [...list].map((s) => s.split('/').pop()).join(',')
  const allow = mod.parseAllowlist(allowText)
  // No installed fleet.json (an older install) adds no sites; a broken one stops the push rather than reading as none.
  if (existsSync(FLEET)) {
    try {
      allow.sites.push(...mod.fleetSites(readFileSync(FLEET, 'utf8')).filter((x) => !allow.sites.includes(x)))
    } catch (error) {
      refuse(`${FLEET} can't be read (${error.message}), so the fleet's public sites are unknown. Reinstall the hooks with install-git-hooks.sh.`)
    }
  }
  const open = mod.parsePrivateRepos(names).filter((n) => !allow.repos.includes(n))
  // As privacy-guard reads a bare name: watched while the remote's default branch has never said it, and on a line that says private once it has.
  // Without that commit here nothing counts as said, which watches every name.
  const known = /^[0-9a-f]{40,64}$/.test(head) && git(['cat-file', '-e', `${head}^{commit}`]).status === 0
  const unsaid = open.filter((n) => !known || (!allow.sites.includes(n.toLowerCase()) && !mod.namedAtBase('.', head, n)))
  const said = open.filter((n) => !unsaid.includes(n))
  const ctx = { privateRepo: mod.privateRepoPattern(open), bareNames: mod.bareNamePatterns(unsaid), saidNames: mod.bareNamePatterns(said).word, allow, addresses }
  return { mod, ctx, names }
}

/** What the remote holds right now, asked of the remote itself (a tracking ref goes stale, or points at another repository after a set-url): the commits this clone has, and the default branch tip. */
function remoteState(url, updates) {
  const r = gitRemote(['ls-remote', url], { bound: 20, timeout: 30_000 })
  if (r.status !== 0) refuse('git could not read what the remote already holds (git ls-remote failed), so the outgoing commits can\'t be told from published ones. Check the network and credentials, then push again.')
  const lines = r.stdout.split('\n').map((l) => l.split(/\s/))
  const head = lines.find((l) => l[1] === 'HEAD')?.[0] ?? ''
  // The default branch tip is fetched when this clone lacks it (the clone is behind): its history is what a branch cut earlier is measured against, and its allowlist is read.
  if (/^[0-9a-f]{40,64}$/.test(head) && git(['cat-file', '-e', `${head}^{commit}`]).status !== 0) gitRemote(['fetch', '-q', '--no-tags', '--no-write-fetch-head', url, head], { bound: 45, timeout: 60_000 })
  const shas = [...lines.map((l) => l[0]), ...updates.map((u) => u.rsha)]
  const asked = [...new Set(shas)].filter((s) => /^[0-9a-f]{40,64}$/.test(s) && !ZERO.test(s))
  // One git run for them all: GitHub lists two refs for every pull request there has been.
  const r2 = git(['cat-file', '--batch-check=%(objectname) %(objecttype)'], { input: asked.map((s) => `${s}^{commit}\n`).join('') })
  if (r2.status !== 0) refuse('git could not tell which of the remote\'s commits this clone holds.')
  const holds = [...new Set(r2.stdout.split('\n').filter((l) => l.endsWith(' commit')).map((l) => l.split(' ')[0]))]
  return { holds, head }
}

/** Sent refs to the commits the remote lacks, per tip, with the published commit nearest them. */
function outgoing(holds, updates) {
  const rest = ['--not', ...holds]
  const out = []
  for (const tip of new Set(updates.map((u) => must(['rev-parse', '--verify', `${u.sha}^{commit}`], 'resolve a sent ref').trim()))) {
    const commits = must(['rev-list', tip, ...rest], 'list the outgoing commits').split('\n').filter(Boolean)
    if (commits.length === 0) continue
    const bounds = must(['rev-list', '--boundary', tip, ...rest], 'list the published boundary').split('\n').filter((l) => l.startsWith('-')).map((l) => l.slice(1))
    if (bounds.length === 0) refuse(`${tip.slice(0, 7)} has no published ancestor on the remote to diff against (a root commit, or none of its history is here). Create the repository with its first commit by hand.`)
    const independent = must(['merge-base', '--independent', ...bounds], 'find the published base').split('\n').filter(Boolean)
    // Several published bases: one commit that has them all as parents, so none of their history is read again.
    const base = independent.length === 1 ? independent[0] : must(['-c', 'user.name=guard', '-c', 'user.email=guard@example.invalid', '-c', 'commit.gpgsign=false', 'commit-tree', `${independent[0]}^{tree}`, ...independent.flatMap((b) => ['-p', b]), '-m', 'bases'], 'join the published bases').trim()
    out.push({ tip, base, count: commits.length })
  }
  return out
}

export async function checkPush(remote, url, updates) {
  const slug = remoteSlug(remote, url)
  if (!slug && isLocalPath(url)) return // a path on this machine publishes nothing, whatever the list holds
  let list = privateList()
  const addresses = await addressList()
  if (slug && list.has(slug)) return checkAddresses(slug, url, updates, addresses) // private: refused for a listed address only
  if (slug && slug.startsWith('gorfednet/') && refresh()) {
    // A repository made since the list was cut (`gh repo create --private --push`) is not on it yet: ask once before calling it public.
    list = privateList()
    if (list.has(slug)) return checkAddresses(slug, url, updates, addresses)
  }
  const { holds, head } = remoteState(url, updates)
  const sets = outgoing(holds, updates)
  const allowText = allowTextAtRemote(head)
  const { mod, ctx, names } = await loadGuard(list, allowText, head, addresses.entries)
  const scratch = mkdtempSync(join(tmpdir(), 'ppg-'))
  try {
    await scan({ sets, mod, ctx, names, where: slug ?? url, updates, allowText, scratch, addressText: addresses.text })
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

const HELD = '\u0001' // stands in for a dotted private name's own dots while every other dot is read as a slash (scanText drops NUL, not this)

/**
 * Which readings find a private repository name in a ref or tag name: [] when none does.
 *   path  path parts with any extension (`notes/<name>.bak`); a dotted name is read whole
 *   word  words, which also split on `_`, `@`, `+`, `=` and `,` (`notes/<name>_v2`); a said name counts beside `private`
 *   dots  words again, with every dot read as a slash except a dotted private name's own (`v2.<name>`, `<site>.migration`,
 *         `v2.<name>_x`, `private.<name>`), since the other two take a dot join for a host
 * A hyphen joins a longer name in every reading, as in the CI guard, so `<name>-v2` is not the name.
 */
export function nameReadings(mod, ctx, names, text) {
  const dotted = String(names).split(',').filter((n) => n.includes('.')).sort((a, b) => b.length - a.length)
  let held = text
  for (const n of dotted) held = held.replace(new RegExp(n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), (m) => m.replaceAll('.', HELD))
  const split = held.replace(/\./g, '/').replaceAll(HELD, '.')
  const out = []
  if (mod.scanText(text, ctx, NAME_RULES, 'path').length > 0) out.push('path')
  if (mod.scanText(text, ctx, NAME_RULES, 'word').length > 0) out.push('word')
  if (mod.scanText(split, ctx, NAME_RULES, 'word').length > 0) out.push('dots')
  return out
}

async function scan({ sets, mod, ctx, names, where, updates, allowText, scratch, addressText }) {
  const allowFile = join(scratch, 'allow.txt')
  writeFileSync(allowFile, allowText)
  // Always handed over: without --fleet the guard reads fleet.json from the pushed repository's own base. No installed copy is an empty file (no sites).
  const fleetFile = existsSync(FLEET) ? FLEET : join(scratch, 'fleet.json')
  if (fleetFile !== FLEET) writeFileSync(fleetFile, '')
  const fail = (what) => refuse(`${what} would publish private detail to ${where}, which is public (or not known to be private).\nNothing was sent.`)
  const nameHolds = (text) => nameReadings(mod, ctx, names, text).length > 0
  for (const u of updates) {
    // Branch and tag names are public too, and so is an annotated tag's message.
    if (nameHolds(u.rref)) fail('a branch or tag name in this push')
    // Read the objects being sent, not the local ref: a push of `<sha>:refs/tags/v1` has no local ref name. A tag can point at a tag.
    let obj = u.sha
    let depth = 0
    // A failed type read is "can't tell", never "not a tag": it would end the chain unread.
    for (; must(['cat-file', '-t', obj], 'read the type of a sent object').trim() === 'tag'; depth += 1) {
      if (depth === 20) refuse('a chain of more than 20 tags can\'t be read to its end.')
      const [header, ...message] = must(['cat-file', 'tag', obj], 'read a tag').split('\n\n')
      const shown = u.rref.replace(/^refs\/tags\//, '').slice(0, 40)
      // The tag object carries its own name, which a push under another ref name (`<tag>:refs/tags/v1`) still publishes.
      const own = /^tag (.*)$/m.exec(header)?.[1] ?? refuse('a tag object has no name line, so it can\'t be read.')
      if (nameHolds(own)) fail(`the name inside tag ${shown}`)
      // The tagger line is published too. A default identity is built from the machine's host name. Private repository names are not
      // read here: the owner's own address is at a domain that is one.
      if (mod.scanText(/^tagger (.*)$/m.exec(header)?.[1] ?? '', ctx, TAGGER_RULES).length > 0) fail(`the tagger line of tag ${shown}`)
      if (mod.scanText(message.join('\n\n'), ctx, [...NAME_RULES, 'owner-quote'], 'word').length > 0) fail(`the message of tag ${shown}`)
      obj = /^object (\S+)/.exec(header)?.[1] ?? refuse('a tag object has no target, so it can\'t be read.')
    }
  }
  for (const { tip, base, count } of sets) {
    const r = run(process.execPath, [realpathSync(GUARD), '--base', base, '--head', tip, '--dir', '.', '--allow', allowFile, '--fleet', fleetFile], { timeout: 300_000, env: { ...process.env, PRIVATE_REPOS: names, PRIVATE_ADDRESSES: addressText, GITHUB_ACTIONS: '' } })
    const out = `${r.stdout}${r.stderr}`.trim()
    if (r.status === 0 && /^privacy-guard: OK/m.test(out)) continue
    refuse(`${count} outgoing commit${count === 1 ? '' : 's'} to ${where}, which is public (or not known to be private), would publish private detail (guard exit ${r.status}).\n${out}\nNothing was sent.${out.includes('[private-address]') ? `\n${LIST_IS_FOR}` : ''}`)
  }
}

async function main(argv) {
  // Git always hands the hook a remote and a URL, so a flag is a command only on its own: a remote named `--reset` is a push.
  const command = argv.length === 1 ? argv[0] : ''
  const COMMANDS = ['--add-address', '--none-listed', '--reset', '--refresh']
  if (command.startsWith('--') && !COMMANDS.includes(command)) refuse(`no such command. There are ${COMMANDS.join(', ')}. Nothing was changed.`)
  if (command === '--refresh') return refresh() ? 0 : 1
  if (command === '--add-address') return addAddress()
  if (command === '--none-listed') return emptyList({ none: true })
  if (command === '--reset') return emptyList({ none: false })
  const [remote = '', url = ''] = argv
  const updates = readFileSync(0, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [ref, sha, rref, rsha] = line.split(' ')
      return { ref, sha, rref, rsha }
    })
    .filter((u) => !ZERO.test(u.sha)) // a delete carries no commits
  if (updates.length === 0 && COMMANDS.includes(remote)) refuse(`${remote} takes no argument. Nothing was changed.`) // typed by hand: a push names a ref
  if (updates.length > 0) await checkPush(remote, url, updates)
  return 0
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(e instanceof Refuse ? `public-push-guard refused: ${e.message}` : `public-push-guard refused: it crashed (${e.message}), so nothing was sent.`)
      process.exit(1)
    },
  )
}
