#!/usr/bin/env node
/**
 * The fleet janitor's worktree and branch pruner (janitor/PROMPT.md, step 5).
 *
 *   node scripts/janitor-prune.mjs [--root ~/Developer/gorfednet] [--keep-file <paths.txt>] [--idle-hours 24] [--apply]
 *   node scripts/janitor-prune.mjs sessions <sessions.json>
 *   node scripts/janitor-prune.mjs --remote-sweep <owner/name> --keep-file <paths.txt> --branch-keep <branch-keep.json> [--root ...] [--min-age-hours 24] [--apply]
 *
 * The `--remote-sweep` form is a separate mode (plan row 1.30 e): it deletes origin branches that are
 * already merged into the default branch and that no worktree ever pruned. See `remoteSweep` below.
 *
 * The `sessions` form reads the array `list_sessions` returns (sessionId, cwd, branch) and prints,
 * for each, the state of its folder: `merged` (its tip reached the default branch through a merge
 * commit, so its pull request merged), `fresh` (no commits of its own), `unmerged`, `dirty`
 * (uncommitted or unpushed work), `unreadable` (git status failed), `missing` or `no-repo`. It reads git only, never the GitHub API.
 * That state is the folder's. Whether the session is done is its own pull request's: each line also carries `own`
 * (`ownVerdict` below), from the `prNumber`, `prState`, `isRunning` and pin that `list_sessions` gave for that session.
 *
 * Reads every clone under the root, lists its linked worktrees and prints one JSON
 * line per worktree with a verdict. Without `--apply` it changes nothing.
 *
 * A worktree is pruned only when all of these hold:
 *   - it is not locked
 *   - it is a linked worktree, never a clone's main checkout
 *   - its name is not protected (gates-main and ops' tools-main: installed tools link there, and any detached `<x>-main`, which a row's `toolWorktree` names; desk-log in any clone,
 *     which is Desk's ops worktree since plan row 1.30; janitor-main)
 *   - its path is not in the keep file (the working folders of the app's live sessions), and nothing live uses it:
 *     no Herdr terminal, no running Claude session, no other process, no parked Herdr job (`readLive` below)
 *   - `git status --porcelain` is empty and nothing is ahead of its upstream
 *   - it holds no ignored file except `node_modules`, `.DS_Store` and build output (`BUILD_OUTPUT` below) in which no
 *     name looks like local state (`NOT_OUTPUT`) and no audio is the only copy (git removes ignored files silently),
 *     or a test run's leftovers (`LEFTOVERS` below): a `reports` folder of known report files, an empty `.tmp`
 *   - its HEAD is an ancestor of origin/<default branch>, read after a fetch
 *   - nothing in it changed for `--idle-hours` (default 24), so a session that has
 *     just cut a branch from main is never taken for a merged one
 *   - its reflog holds no commit that is on no branch or tag (removing the worktree deletes the reflog, the
 *     only thing that still names such a commit)
 * Every git command that changes the repository runs from its main checkout, never from a worktree this run may remove.
 * Then `git worktree remove` (no --force: git itself refuses a dirty tree), `git branch -d`
 * (git itself refuses an unmerged branch), and the origin branch is deleted only when
 * it is also an ancestor of origin/<default> and no open pull request has it as its head or its base
 * (deleting a base branch closes the pull requests cut against it). That list is read once per
 * repository per run, and only when a branch is up for deletion; if it cannot be read, no origin branch goes.
 *
 * It never runs `git worktree prune`, which also removes the record of a worktree a session is adding at that moment
 * (plan row 1.751). It clears a stale record by itself, one at a time, and only one that was in the list this run read
 * and that `staleRecord` below passes. An add that is killed leaves a record this can't clear: with no `gitdir` file it is
 * in no list, and git's own clean-up, which other sessions' git commands start, removes it. With a `locked` file nothing
 * does, so its row gives the lock's reason and age.
 *
 * Every other worktree is reported with the reason it was kept. A worktree with
 * uncommitted or unpushed work is reported as `dirty`; the janitor rescues those
 * through a handoff and a draft pull request, never here.
 *
 * Exit codes: 0 done, 1 a removal failed or a repository was stopped part way, 2 a bad argument, 3 a live
 * source could not be read, so nothing was judged or removed.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, join, resolve } from 'node:path'

import { parseGitHubSlug } from './lib/githubSlug.mjs'
import { PUSH_THROUGH_HOOKS, gitSpawn, subcommand } from './lib/gitNet.mjs'
import { keepMap } from './branch-sweep-propose.mjs'
import { isMain } from './lib/isMain.mjs'

export const PROTECTED_NAMES = new Set(['gates-main', 'tools-main', 'desk-log', 'janitor-main'])
export const PROTECTED_BRANCHES = new Set(['main', 'master', 'status', 'desk-log', 'gates-main', 'tools-main', 'janitor-main'])
/** Ignored paths a worktree may hold that are safe to delete with it. Anything else ignored keeps the worktree. */
const DISPOSABLE = new Set(['node_modules', '.DS_Store'])
/**
 * Ignored folders a build or a test run writes and can write again (plan row 1.471h). The prune looks inside each one
 * before it trusts the name (`insideOutput`). A build empties `dist` first, and Playwright its 2 folders, so nothing
 * else lasts there. Left out because a person or a one-off script writes there too, or the only copy of a result can be
 * there: `out`, and `reports` and `.tmp` but for `LEFTOVERS`. `.cache` and `.build` are left out too: any tool may use them, and they free 1 worktree.
 */
const BUILD_OUTPUT = new Set(['dist', 'test-results', 'playwright-report'])
const BUILD_REPORT = /^\.vitest-report-[^/]+\.json$/
/**
 * Ignored folders a test run leaves behind, each with the only files it may hold (plan row 1.718). A person may write in
 * both, so anything else inside keeps the worktree: another name, a folder, a link, even `node_modules` or `.DS_Store`.
 */
const LEFTOVERS = new Map([['reports', new Set(['vitest.json', 'junit.xml'])], ['.tmp', new Set()]])
const isOutput = (path) => BUILD_OUTPUT.has(basename(path)) || LEFTOVERS.has(basename(path)) || BUILD_REPORT.test(basename(path))
/** Names that keep a worktree when found inside build output: settings, keys, databases, a repository, signed app builds, hand-saved copies. */
const NOT_OUTPUT = [
  /^\.env|[._-]env$|\.env\.|^env\.|^\.dev\.vars|\.local(\.|$)|\.tfstate/i,
  /^\.(npmrc|yarnrc\.yml|pypirc|netrc|pgpass|htpasswd|git-credentials|ssh|aws|gnupg)$|\.git$/i,
  /credential|secret|service-?account|^id_(rsa|dsa|ecdsa|ed25519)|^(auth|token)\.json$|^kubeconfig$/i,
  /\.(pem|key|p8|p12|pfx|jks|keystore|ppk|gpg|asc|kdbx|token|keychain(-db)?|mobileprovision|provisionprofile)$/i,
  /\.(sqlite3?|db3?|mdb|sql|dump|rdb)(-wal|-shm|-journal)?$/i,
  /\.(ipa|aab|apk|xcarchive|dsym|dmg|pkg|bak|orig|rej|patch|diff)$/i,
]
const AUDIO = /\.(wav|aiff?|flac|mp3|m4a|aac|ogg|opus)$/i
/** Entries read inside one worktree's build output before it is kept unread. The largest folder seen held about 2,900. */
const MAX_ENTRIES = 20000

// A call that reaches origin runs through git-net (row 1.511): bounded and retried, and one that gives up fails tryGit.
// A push gets the room a repository's own pre-push hook needs.
// Optional locks are off: a plain `git status` may rewrite a worktree's index, and that file's time is part of the idle clock.
// Git's own clean-up is off: a fetch starts it, and its worktree-prune task removes a worktree record still being made (row 1.751).
function git(dir, ...args) {
  const argv = ['--no-optional-locks', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', '-C', dir, ...args]
  return execFileSync(...gitSpawn(argv, { encoding: 'utf8', maxBuffer: 1e8, stdio: ['ignore', 'pipe', 'pipe'] }, subcommand(argv) === 'push' ? PUSH_THROUGH_HOOKS : {})).trim()
}

export function tryGit(dir, ...args) {
  try {
    return { ok: true, out: git(dir, ...args) }
  } catch (error) {
    return { ok: false, out: String(error.stderr ?? error.message).trim() }
  }
}

/** `git worktree list --porcelain` as objects; the first is the main checkout. */
export function parseWorktrees(text) {
  const out = []
  let cur = null
  for (const line of text.split('\n')) {
    if (line.startsWith('worktree ')) {
      cur = { path: line.slice(9), head: null, branch: null, detached: false, bare: false, locked: null, prunable: false }
      out.push(cur)
    } else if (!cur) continue
    else if (line.startsWith('HEAD ')) cur.head = line.slice(5)
    else if (line.startsWith('branch ')) cur.branch = line.slice(7).replace(/^refs\/heads\//, '')
    else if (line === 'detached') cur.detached = true
    else if (line === 'bare') cur.bare = true
    else if (/^locked( |$)/.test(line)) cur.locked = line.slice(7) || 'no reason given'
    else if (line.startsWith('prunable')) cur.prunable = true
  }
  return out
}

/**
 * The main checkout of the repository that `dir` is a checkout of: `{ path }`, or `{ reason }` when there is none.
 * A repository's folders are read in name order, so `dir` is often a linked worktree. Commands must not run from
 * one: on 23 December 2026 a run removed the worktree it was working from, and 383 later removals failed.
 */
function mainCheckout(dir, common) {
  const isMainAt = (path) => {
    const at = tryGit(path, 'rev-parse', '--path-format=absolute', '--is-inside-work-tree', '--git-dir', '--show-toplevel')
    const [inside, gitDir, top] = at.out.split('\n')
    return at.ok && inside === 'true' && canonical(gitDir) === canonical(common) && canonical(top) === canonical(path)
  }
  if (isMainAt(dir)) return { path: dir }
  const list = tryGit(dir, 'worktree', 'list', '--porcelain')
  if (!list.ok) return { reason: `worktree list failed: ${list.out.split('\n')[0]}` }
  const first = parseWorktrees(list.out)[0]
  if (first?.bare) return { reason: 'bare repository: it has no main checkout to run from' }
  if (!first || !isMainAt(first.path)) return { reason: 'main checkout missing or unreadable' }
  return { path: first.path }
}

/**
 * The main checkout of each distinct repository that has a folder under the root. A folder whose repository can't
 * be read, or has no main checkout, goes to `skipped(name, reason)` and is left out: never guessed at.
 */
export function clones(root, skipped = () => {}) {
  const seen = new Map()
  for (const name of readdirSync(root).sort()) {
    const dir = join(root, name)
    if (!existsSync(join(dir, '.git'))) continue
    const common = tryGit(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir')
    if (!common.ok) {
      skipped(name, `unreadable: ${common.out.split('\n')[0]}`)
      continue
    }
    if (seen.has(common.out)) continue
    const main = mainCheckout(dir, common.out)
    seen.set(common.out, main.path ?? null)
    if (!main.path) skipped(name, main.reason)
  }
  return [...seen.values()].filter(Boolean)
}

/**
 * When the last entry of a reflog was written, from the entry itself. The file's own time says nothing: after a fetch
 * git may run `maintenance --auto`, whose reflog-expire task (and `git gc`) rewrites the reflog of every worktree of
 * the repository at once, with no change in any of them. A last line that can't be parsed counts as the file's time.
 */
function reflogTime(file) {
  const last = readFileSync(file, 'utf8').trimEnd().split('\n').pop()
  if (last === '') return 0
  const at = /> (\d+) [+-]\d{4}(?:\t|$)/.exec(last)
  return at ? Number(at[1]) * 1000 : statSync(file).mtimeMs
}

/** A path's change time, or 0 when it is gone. */
function changed(path) {
  try {
    return statSync(path).mtimeMs
  } catch {
    return 0
  }
}

/** Newest change time of a worktree's git record: these files of it, and its reflog's last entry. Null when the reflog can't be read. */
function recordTouched(entry, files) {
  const newest = Math.max(...files.map((f) => changed(join(entry, f))))
  try {
    return Math.max(newest, reflogTime(join(entry, 'logs', 'HEAD')))
  } catch (error) {
    // No reflog is fine. One that is there and can't be read could name commits, and git would say it has none.
    return error.code === 'ENOENT' ? newest : null
  }
}

/** Newest change time in a worktree's own git admin files and its top-level entries. 0 when nothing could be read. */
function lastTouched(path) {
  let newest = 0
  const gitdir = tryGit(path, 'rev-parse', '--path-format=absolute', '--git-dir')
  if (gitdir.ok) {
    // Not `gitdir`: git rewrites it when it reads a worktree, this script's reads included.
    newest = recordTouched(gitdir.out, ['HEAD', 'index'])
    if (newest === null) return 0
  }
  try {
    for (const name of readdirSync(path)) if (name !== 'node_modules') newest = Math.max(newest, changed(join(path, name)))
  } catch {
    /* unreadable */
  }
  return newest
}

/**
 * Ignored paths in a worktree other than disposable ones. `git worktree remove`, and archiving a
 * session, delete ignored files without asking, and they can be local state (.env, settings).
 */
export function ignoredLocal(path) {
  const ignored = tryGit(path, 'status', '--porcelain', '--ignored=matching')
  if (!ignored.ok) return ['(unreadable)']
  return ignored.out.split('\n').filter((l) => l.startsWith('!! ')).map((l) => l.slice(3).replace(/\/$/, '')).filter((p) => !DISPOSABLE.has(p.split('/').pop()))
}

/**
 * What is in a worktree's build output (`paths`, from `ignoredLocal`) that a build didn't write: `kept` names the first
 * such thing, or is null. `touched` is the newest change time in it: the idle clock reads top-level entries only, and
 * `packages/api/dist` isn't one. A nested `node_modules` is as disposable here as anywhere but in `LEFTOVERS`, so it isn't read. Anything unreadable, linked, of the wrong kind or past `maxEntries` keeps.
 */
function insideOutput(root, paths, mainRef, maxEntries) {
  let touched = 0
  let left = maxEntries
  const audio = []
  const keep = (path) => ({ kept: path, touched })
  if (paths.length === 0) return keep(null)
  // A file the default branch tracks at an ignored path: the copy here may be someone's edit of it.
  const onMain = tryGit(root, '--literal-pathspecs', 'ls-tree', '-r', '--name-only', mainRef, '--', ...paths)
  if (!onMain.ok || onMain.out !== '') return keep(`${onMain.out.split('\n')[0]} (tracked on the default branch, or not readable there)`)
  for (const top of paths) {
    const stack = [top]
    while (stack.length > 0) {
      const at = stack.pop()
      let entries
      try {
        const stat = lstatSync(join(root, at))
        touched = Math.max(touched, stat.mtimeMs)
        if (BUILD_REPORT.test(basename(at)) && stat.isFile()) continue
        if (!stat.isDirectory()) return keep(`${at} (not a folder)`)
        entries = readdirSync(join(root, at), { withFileTypes: true })
        // Only the folder git itself listed: one of these names inside `dist` is the build's.
        const known = at === top ? LEFTOVERS.get(basename(at)) : undefined
        const other = known && entries.find((e) => !e.isFile() || !known.has(e.name))
        if (other) return keep(join(at, other.name))
        entries = entries.filter((e) => !DISPOSABLE.has(e.name))
        left -= entries.length
        if (left < 0) return keep(`${top} (over ${maxEntries} entries)`)
        for (const e of entries) if (!e.isDirectory()) touched = Math.max(touched, lstatSync(join(root, at, e.name)).mtimeMs)
      } catch {
        return keep(`${at} (unreadable)`)
      }
      for (const entry of entries) {
        const path = join(at, entry.name)
        if (NOT_OUTPUT.some((re) => re.test(entry.name))) return keep(path)
        if (entry.isDirectory()) stack.push(path)
        else if (AUDIO.test(entry.name)) audio.push(path)
      }
    }
  }
  // Music is copied into a build. A copy with the very content git tracks can go; any other may be the only one.
  if (audio.length > 0) {
    const tracked = new Set(tryGit(root, 'ls-files', '-s').out.split('\n').map((l) => l.split(' ')[1]))
    const hashes = tryGit(root, 'hash-object', '--no-filters', '--', ...audio)
    if (!hashes.ok) return keep('(audio not readable)')
    const at = hashes.out.split('\n').findIndex((h) => !tracked.has(h))
    if (at >= 0) return keep(audio[at])
  }
  return { kept: null, touched }
}

/** How long ago the worktree at `path` was locked, in hours, or null when that can't be read. */
function lockedHours(clone, path, now) {
  try {
    const entries = join(tryGit(clone, 'rev-parse', '--path-format=absolute', '--git-common-dir').out, 'worktrees')
    const entry = readdirSync(entries).map((id) => join(entries, id)).find((dir) => recordNames(dir) === join(path, '.git'))
    return Math.round((now - statSync(join(entry, 'locked')).mtimeMs) / 3600000)
  } catch {
    return null
  }
}

/** Refs that belong to one worktree and go with its record. */
const OWN_REFS = ['refs/worktree', 'refs/bisect', 'refs/rewritten']

/**
 * Commits only this worktree's reflogs still name: `{ commits }`, or `{ error }` when they can't be read. Removing the
 * worktree deletes its HEAD reflog, and deleting its branch deletes that one, so git would later drop these commits.
 * Refs that belong to the worktree itself (`refs/worktree/`, a bisect, a rebase) go with it too: they don't count as
 * naming a commit, and their own commits are looked at like a reflog's.
 */
function reflogOnly(wt) {
  const logged = new Set()
  for (const ref of ['HEAD', ...(wt.branch ? [`refs/heads/${wt.branch}`] : [])]) {
    const log = tryGit(wt.path, 'reflog', 'show', '--format=%H', ref)
    if (!log.ok) return { error: log.out.split('\n')[0] }
    for (const sha of log.out.split('\n').filter(Boolean)) logged.add(sha)
  }
  const own = tryGit(wt.path, 'for-each-ref', '--format=%(objectname)', ...OWN_REFS)
  if (!own.ok) return { error: own.out.split('\n')[0] }
  for (const sha of own.out.split('\n').filter(Boolean)) logged.add(sha)
  if (logged.size === 0) return { commits: [] }
  const only = tryGit(wt.path, 'rev-list', ...logged, '--not', '--exclude=refs/worktree/*', '--exclude=refs/bisect/*', '--exclude=refs/rewritten/*', '--all')
  return only.ok ? { commits: only.out.split('\n').filter(Boolean) } : { error: only.out.split('\n')[0] }
}

/** The words of a path or command that could name a worktree's folder. */
const words = (text) => (text.match(/[\w.@+-]+/g) ?? []).map((w) => w.replace(/^[.-]+|\.+$/g, '')).filter(Boolean)

/** What live thing works in the folder `path`, or null. */
function workingIn(path, live) {
  const at = canonical(path)
  for (const [folder, by] of live.folders) if (folder === at || folder.startsWith(`${at}/`)) return by
  return null
}

/** What live thing uses the worktree at `path`, or null. `live` is what `readLive` returned. */
function usedBy(path, live) {
  const by = workingIn(path, live)
  if (by) return by
  const name = words(basename(path))
  return name.length > 0 && name.every((w) => live.named.has(w)) ? live.named.get(name[0]) : null
}

/**
 * Git's record (`.git/worktrees/<id>`) of the one worktree at `path`, whose `.git` file is gone: `{ entry }` when it can
 * go, else `{ why }`. Its folder is often still there: macOS empties old files out of /private/tmp and leaves the folders,
 * and `git worktree remove` refuses such a worktree. `git worktree repair` can bring one back from its record, so the
 * record stays while a file is left in the folder, while it alone names a commit, staged work or a rebase or merge under
 * way, and until the files of the record are older than the idle time (a command that only reads may not touch them).
 * Only folders count as live use here, not the names in a transcript: these folders are often called after a site.
 */
function staleRecord(clone, path, { live, idleMs, now }) {
  const by = workingIn(path, live)
  if (by) return { why: `in use: ${by}` }
  const common = tryGit(clone, 'rev-parse', '--path-format=absolute', '--git-common-dir')
  if (!common.ok) return { why: `unreadable: ${common.out.split('\n')[0]}` }
  try {
    const entries = join(common.out, 'worktrees')
    const [entry, second] = readdirSync(entries).map((id) => join(entries, id)).filter((dir) => recordNames(dir) === join(path, '.git'))
    if (!entry) return { why: 'no record names it' }
    if (second) return { why: 'more than one record names it' }
    const busy = readdirSync(entry).find((name) => UNDER_WAY.test(name))
    if (busy) return { why: `work under way in its record (${busy})` }
    const touched = recordTouched(entry, ['HEAD', 'index', 'gitdir'])
    if (!touched) return { why: 'idle time unknown' }
    if (now - touched < idleMs) return { why: `touched ${Math.round((now - touched) / 3600000)} h ago` }
    const at = `--git-dir=${entry}`
    const shas = new Set()
    for (const args of [['rev-parse', '--verify', 'HEAD'], ['reflog', 'show', '--format=%H', 'HEAD'], ['for-each-ref', '--format=%(objectname)', ...OWN_REFS]]) {
      const read = tryGit(clone, at, ...args)
      if (!read.ok) return { why: `unreadable: ${read.out.split('\n')[0]}` }
      for (const sha of read.out.split('\n').filter(Boolean)) shas.add(sha)
    }
    // Without --single-worktree, --all counts this record's own HEAD as naming its commits.
    const only = tryGit(clone, 'rev-list', ...shas, '--not', '--single-worktree', '--all')
    if (!only.ok) return { why: `unreadable: ${only.out.split('\n')[0]}` }
    if (only.out !== '') return { why: 'commits only in its record' }
    if (!tryGit(clone, at, 'diff-index', '--cached', '--quiet', 'HEAD').ok) return { why: 'staged work only in its record' }
    const files = holdsFiles(path)
    // These last, and the removal straight after: an add may be using the path, or the record's name, by now. One that
    // starts in the microseconds between the two would lose its record.
    if (lstatSync(join(entry, 'locked'), { throwIfNoEntry: false })) return { why: 'locked since it was listed' }
    if (lstatSync(join(path, '.git'), { throwIfNoEntry: false })) return { why: 'its .git file is back' }
    if (recordNames(entry) !== join(path, '.git')) return { why: 'its record names another worktree now' }
    if (files) return { why: 'files left in its folder' }
    return { entry }
  } catch (error) {
    return { why: `unreadable: ${error.message}` }
  }
}

/** What git keeps in a worktree's record while a merge, rebase, pick, revert or bisect is under way, with any changes it set aside. */
const UNDER_WAY = /^(rebase-merge|rebase-apply|sequencer|BISECT_LOG|(MERGE|CHERRY_PICK|REVERT)_HEAD|\w+_AUTOSTASH)$/
const NOT_CLEARED = 'not cleared: '

/** Whether the folder at `path`, if there is one, holds anything but folders. Throws when one can't be read. */
function holdsFiles(path) {
  const top = lstatSync(path, { throwIfNoEntry: false })
  if (!top) return false
  return !top.isDirectory() || readdirSync(path, { withFileTypes: true }).some((e) => !e.isDirectory() || holdsFiles(join(path, e.name)))
}

/** The `.git` file a record names, or null: a record with no `gitdir` file is one that `git worktree add` has just begun. */
function recordNames(entry) {
  try {
    return resolve(entry, readFileSync(join(entry, 'gitdir'), 'utf8').trimEnd())
  } catch {
    return null
  }
}

/** Removes a record `staleRecord` just passed, and never its worktree's folder: null when done, else why not. */
function clearRecord(entry) {
  try {
    rmSync(entry, { recursive: true })
    return null
  } catch (error) {
    return `${NOT_CLEARED}${error.message}`
  }
}

/**
 * The verdict for one linked worktree: `prune`, or `keep` with a reason.
 * Pure apart from git reads, so the tests drive it with real temporary repositories.
 */
export function judge(wt, { mainRef, keep, live = NOTHING_LIVE, idleMs, now, maxEntries = MAX_ENTRIES }) {
  const name = basename(wt.path)
  // A row's own tool worktree (ship-bot `toolWorktree`) is named `<x>-main` and detached: ship-bot advances it and installed commands run from it. A session worktree on a branch that happens to end in -main (same-as-main) is judged like any other.
  if (PROTECTED_NAMES.has(name) || (name.endsWith('-main') && wt.detached)) return { verdict: 'keep', reason: 'protected' }
  if (keep.has(canonical(wt.path))) return { verdict: 'keep', reason: 'live session' }
  // Still being added, or held on purpose. Git refuses to remove one.
  if (wt.locked) return { verdict: 'keep', reason: 'locked', lock: wt.locked }
  if (wt.prunable || !existsSync(wt.path)) return { verdict: 'keep', reason: STALE }
  if (wt.branch && PROTECTED_BRANCHES.has(wt.branch)) return { verdict: 'keep', reason: 'protected branch' }
  const status = tryGit(wt.path, 'status', '--porcelain')
  if (!status.ok) return { verdict: 'keep', reason: `unreadable: ${status.out.split('\n')[0]}` }
  if (status.out !== '') return { verdict: 'keep', reason: 'dirty', uncommitted: status.out.split('\n').length }
  const ahead = tryGit(wt.path, 'rev-list', '--count', '@{u}..HEAD')
  if (ahead.ok && Number(ahead.out) > 0) return { verdict: 'keep', reason: 'dirty', unpushed: Number(ahead.out) }
  const ignored = ignoredLocal(wt.path)
  const kept = ignored.filter((p) => !isOutput(p))
  if (kept.length > 0) return { verdict: 'keep', reason: 'ignored files', ignored: kept.slice(0, 5) }
  if (!tryGit(wt.path, 'merge-base', '--is-ancestor', 'HEAD', mainRef).ok) return { verdict: 'keep', reason: 'not merged' }
  const by = usedBy(wt.path, live)
  if (by) return { verdict: 'keep', reason: 'in use', by }
  const touched = lastTouched(wt.path)
  if (touched === 0) return { verdict: 'keep', reason: 'idle time unknown' }
  const output = insideOutput(wt.path, ignored, mainRef, maxEntries)
  if (output.kept) return { verdict: 'keep', reason: 'ignored files', ignored: [output.kept] }
  const idle = now - Math.max(touched, output.touched)
  if (idle < idleMs) return { verdict: 'keep', reason: `merged but touched ${Math.round(idle / 3600000)} h ago` }
  const lost = reflogOnly(wt)
  if (lost.error !== undefined) return { verdict: 'keep', reason: 'reflog unreadable', error: lost.error }
  if (lost.commits.length > 0) return { verdict: 'keep', reason: 'commits only in its reflog', commits: lost.commits.length, sample: lost.commits.slice(0, 5) }
  return { verdict: 'prune', reason: 'merged, clean and idle' }
}

const STALE = 'missing folder or .git file'
const NOTHING_LIVE = Object.freeze({ folders: new Map(), named: new Map(), desk: null })
const isClaude = (argv) => basename(String(argv?.[0] ?? '')) === 'claude'

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

/** Every tool call in a transcript entry, wherever the entry holds it. */
function* toolCalls(value) {
  if (!value || typeof value !== 'object') return
  if (value.type === 'tool_use') yield value.input
  else for (const v of Object.values(value)) yield* toolCalls(v)
}

/** Every string inside a tool call's input. */
function* strings(value) {
  if (typeof value === 'string') yield value
  else if (value && typeof value === 'object') for (const v of Object.values(value)) yield* strings(v)
}

/**
 * What is live on this Mac, so no worktree in use is removed: `folders` (path to what uses it), `named` (a word from a
 * running Claude session's tool calls to that session), `desk` (the name of the running Desk terminal, or null) and
 * `noTranscript` (how many running sessions have no transcript).
 *
 * `hc ls` gives the folder a session started in, nearly always the main clone, not the worktree it then made. So each
 * running Claude session (`~/.claude/sessions/<pid>.json`) is followed to its transcript, its subagents' included: the
 * folders it worked from, and the words of its tool calls. A worktree whose folder name is among those words is kept.
 * That keeps some worktrees a session only mentioned. The other error would delete one it is using.
 *
 * Throws when any source can't be read, when a Herdr terminal runs Claude but its session can't be found, and when no
 * running session has a transcript.
 */
export function readLive({ home = homedir() } = {}) {
  const folders = new Map()
  const named = new Map()
  const use = (path, by) => {
    const at = canonical(path)
    if (!folders.has(at)) folders.set(at, by)
  }
  const source = (name, read) => {
    try {
      return read()
    } catch (error) {
      throw new Error(`${name} not read: ${String(error.stderr || error.message).trim().split('\n')[0].slice(0, 200)}`)
    }
  }
  // A scheduled run's PATH may lack both folders.
  const env = { ...process.env, PATH: [process.env.PATH, '/usr/sbin', join(home, '.local', 'bin')].filter(Boolean).join(delimiter) }
  const exec = (cmd, ...args) => execFileSync(cmd, args, { encoding: 'utf8', env, timeout: 60000, maxBuffer: 1e8, stdio: ['ignore', 'pipe', 'pipe'] })

  source('Herdr jobs (~/.herdr-jobs/state.json)', () => {
    const { jobs } = JSON.parse(readFileSync(join(home, '.herdr-jobs', 'state.json'), 'utf8'))
    if (!jobs || typeof jobs !== 'object' || Array.isArray(jobs)) throw new Error('no jobs object')
    for (const [id, job] of Object.entries(jobs)) {
      // A finished job's folder is judged like any other. A parked one waits for a person, and so may one with no flag at all.
      if ((job.done || job.retired || job.lastResult === 'retired') && !job.parked && !job.live && !job.running) continue
      for (const path of [job.wt, job.cwd]) if (typeof path === 'string' && path) use(path, `${job.parked ? 'parked' : 'unfinished'} Herdr job ${id}`)
    }
  })

  const sessions = new Map()
  source('running Claude sessions (~/.claude/sessions)', () => {
    const dir = join(home, '.claude', 'sessions')
    for (const file of readdirSync(dir)) {
      const pid = Number(/^(\d+)\.json$/.exec(file)?.[1])
      if (!pid || !alive(pid)) continue
      const record = JSON.parse(readFileSync(join(dir, file), 'utf8'))
      if (typeof record.sessionId !== 'string' || typeof record.cwd !== 'string') throw new Error(`${file} has no sessionId or cwd`)
      sessions.set(pid, { id: record.sessionId, by: `Claude session ${record.name ?? record.sessionId}` })
      use(record.cwd, `Claude session ${record.name ?? record.sessionId}`)
    }
  })

  let desk = null
  let noTranscript = 0
  source('live Herdr sessions (hc ls)', () => {
    const { terminals } = JSON.parse(exec('hc', 'ls', '--json'))
    if (!Array.isArray(terminals)) throw new Error('no terminals array')
    for (const t of terminals) {
      if (typeof t.address !== 'string') throw new Error('a terminal has no address')
      // machine/terminal: another host's, whose folders are not on this Mac.
      if (t.address.includes('/')) continue
      if (typeof t.cwd !== 'string' || typeof t.state !== 'string') throw new Error(`terminal ${t.address} has no folder or state`)
      const by = `Herdr session ${t.name ?? t.address}`
      use(t.cwd, by)
      if (t.state !== 'live') continue
      let one
      try {
        one = JSON.parse(exec('hc', 'get', t.address, '--json'))
      } catch (error) {
        // It ended since the list was read. Any other failure stops the run.
        if (String(error.stdout).includes('"not_found"') || String(error.stderr).includes('"not_found"')) continue
        throw error
      }
      if (t.agent !== 'claude-code' && !isClaude(one.argv) && !isClaude(one.foreground?.argv)) continue
      if (!sessions.has(one.foreground?.pid) && !sessions.has(one.pid)) throw new Error(`${by} runs Claude, but ~/.claude/sessions has no record of it`)
      if (/^desk-\d{8}-\d{6}/.test(t.name ?? '')) desk = t.name
    }
  })

  source('Claude transcripts (~/.claude/projects)', () => {
    const projects = join(home, '.claude', 'projects')
    const dirs = readdirSync(projects)
    let read = 0
    for (const { id, by } of sessions.values()) {
      const files = dirs.map((d) => join(projects, d, `${id}.jsonl`)).filter((f) => existsSync(f))
      // A session nobody has written to yet has none, and has called no tool: its own folder is held above.
      // It is counted in the summary: a rise would mean transcripts are being missed.
      if (files.length === 0) {
        noTranscript++
        continue
      }
      read++
      for (const d of dirs) {
        const sub = join(projects, d, id, 'subagents')
        if (existsSync(sub)) for (const f of readdirSync(sub, { recursive: true })) if (f.endsWith('.jsonl')) files.push(join(sub, f))
      }
      const seen = new Set()
      for (const file of files) {
        for (const line of readFileSync(file, 'utf8').split('\n')) {
          for (const m of line.matchAll(/"cwd":("(?:[^"\\]|\\.)*")/g)) seen.add(m[1])
          if (!line.includes('"tool_use"')) continue
          let texts
          try {
            texts = [...toolCalls(JSON.parse(line))].flatMap((input) => [...strings(input)])
          } catch {
            // A line still being written: take every word of it, with its escapes read as spaces so they don't join two words.
            texts = [line.replace(/\\[nrt]/g, ' ')]
          }
          for (const text of texts) for (const w of words(text)) if (!named.has(w)) named.set(w, by)
        }
      }
      for (const cwd of seen) use(JSON.parse(cwd), by)
    }
    // One session may have no transcript. When none has, they are kept somewhere else now.
    if (sessions.size > 0 && read === 0) throw new Error('no transcript for any running session')
  })

  source('process folders (lsof)', () => {
    let out
    try {
      out = exec('lsof', '-a', '-d', 'cwd', '-Fn')
    } catch (error) {
      // lsof exits 1 when it could not read some process, and still lists the rest.
      out = error.status === 1 ? error.stdout : ''
      if (!out) throw error
    }
    // p<pid>, then n<folder>. This process has one too: a list without it is not the whole list.
    const paths = new Map()
    let pid = null
    for (const l of out.split('\n')) {
      if (l.startsWith('p')) pid = Number(l.slice(1))
      else if (l.startsWith('n')) paths.set(pid, l.slice(1))
    }
    if (!paths.has(process.pid) || canonical(paths.get(process.pid)) !== canonical(process.cwd())) throw new Error("this process's own folder is not in the list")
    for (const path of paths.values()) use(path, 'a running process')
  })

  return { folders, named, desk, noTranscript }
}

/** Absolute and symlink-free where the path exists, so /var and /private/var compare equal. */
export function canonical(path) {
  try {
    // .native also gives each folder its real letter case, which this Mac's disk ignores.
    return realpathSync.native(path)
  } catch {
    return resolve(path)
  }
}

/**
 * A session folder's state, from git alone. Ship-bot merges with merge commits only, so a branch
 * whose pull request merged has its tip reachable from main but off main's first-parent line;
 * a branch with no commits of its own has its tip on that line.
 */
export function sessionState(cwd, { fetched = new Map(), fetch = true } = {}) {
  if (!cwd || !existsSync(cwd)) return { state: 'missing' }
  const top = tryGit(cwd, 'rev-parse', '--show-toplevel')
  if (!top.ok) return { state: 'no-repo' }
  const common = tryGit(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir').out
  if (fetch && !fetched.has(common)) fetched.set(common, tryGit(cwd, 'fetch', '--quiet', 'origin'))
  const f = fetch ? fetched.get(common) : { ok: true }
  const mainRef = `refs/remotes/origin/${defaultBranch(cwd)}`
  const mainPath = parseWorktrees(tryGit(cwd, 'worktree', 'list', '--porcelain').out)[0]?.path ?? top.out
  const branch = tryGit(cwd, 'branch', '--show-current').out || null
  // A session in a clone's main checkout shares it with every later session: the janitor never rescues or prunes there.
  const base = { repo: basename(mainPath), slug: parseGitHubSlug(tryGit(cwd, 'remote', 'get-url', 'origin').out), defaultBranch: defaultBranch(cwd), branch, worktree: canonical(top.out), mainCheckout: canonical(mainPath) === canonical(top.out) }
  // Fail closed: with a stale origin a branch merged since the last fetch would read as unmerged.
  // The row keeps `worktree`, so step 5 still puts the folder in the keep file.
  if (!f.ok) return { ...base, state: 'unreadable', reason: `fetch failed: ${f.out.split('\n')[0]}` }
  const status = tryGit(cwd, 'status', '--porcelain')
  // Fail closed: a folder git can't read may hold work, so it is never classed clean.
  if (!status.ok) return { ...base, state: 'unreadable', reason: status.out.split('\n')[0] }
  const uncommitted = status.out ? status.out.split('\n').length : 0
  const local = ignoredLocal(cwd)
  if (local.length > 0) base.ignored = local.slice(0, 5)
  const ahead = tryGit(cwd, 'rev-list', '--count', '@{u}..HEAD')
  const unpushed = ahead.ok ? Number(ahead.out) : 0
  const head = tryGit(cwd, 'rev-parse', 'HEAD').out
  const reached = tryGit(cwd, 'merge-base', '--is-ancestor', 'HEAD', mainRef).ok
  const onFirstParent = reached && tryGit(cwd, 'rev-list', '--first-parent', mainRef).out.split('\n').includes(head)
  // An upstream-less branch that never reached main holds commits nowhere else.
  const unpushedNoUpstream = !ahead.ok && !reached ? Number(tryGit(cwd, 'rev-list', '--count', 'HEAD', '--not', '--remotes').out || 0) : 0
  if (uncommitted || unpushed || unpushedNoUpstream) return { ...base, state: 'dirty', uncommitted, unpushed: unpushed || unpushedNoUpstream }
  if (!reached) return { ...base, state: 'unmerged' }
  return { ...base, state: onFirstParent ? 'fresh' : 'merged' }
}

const PR_STATES = new Set(['OPEN', 'MERGED', 'CLOSED'])

/**
 * Whether a session's own pull request lets it be archived, from the row `list_sessions` gave for it.
 * The folder's state cannot answer that: sessions share a clone's main checkout, and a folder's branch
 * can be merged while the session's pull request (often in another repository) is still open.
 *   `keep`    never archive this run: running, pinned, or its own pull request is open or in a state not read
 *   `merged`  its own pull request merged
 *   `closed`  its own pull request closed unmerged
 *   `no-pr`   it has no pull request of its own: only its idle time can retire it
 * Fail closed: a running flag that is not exactly `false`, or a pull request with no known state, keeps the session.
 */
export function ownVerdict(session) {
  const keep = (ownReason) => ({ own: 'keep', ownReason })
  if (session?.isRunning !== false) return keep('running')
  if (session.isPinned === true || session.pinned === true) return keep('pinned')
  const hasNumber = session.prNumber !== null && session.prNumber !== undefined
  const hasState = session.prState !== null && session.prState !== undefined
  if (!hasNumber && !hasState) return { own: 'no-pr' }
  const state = typeof session.prState === 'string' ? session.prState.toUpperCase() : null
  if (!hasNumber || !PR_STATES.has(state)) return keep('own pull request state not known')
  if (state === 'OPEN') return keep('own pull request open')
  return { own: state === 'MERGED' ? 'merged' : 'closed' }
}

function defaultBranch(clone) {
  const head = tryGit(clone, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD')
  return head.ok ? head.out.replace(/^origin\//, '') : 'main'
}

export function run({ root, keep, live, idleMs, apply, maxEntries, now = Date.now(), fetch = true, openBranches = openPullRequestBranches, log = (o) => console.log(JSON.stringify(o)) }) {
  if (apply && !live) throw new Error('a run that removes worktrees needs what readLive returned')
  const results = []
  const emit = (row) => {
    results.push(row)
    log(row)
  }
  for (const clone of clones(root, (name, reason) => emit({ clone: name, verdict: 'skip', reason }))) {
    // The clone's open pull request heads and bases, read at most once, and only when an origin branch is up for deletion.
    let open
    const openPullRequests = () => {
      if (open) return open
      const slug = parseGitHubSlug(tryGit(clone, 'remote', 'get-url', 'origin').out)
      if (!slug) return (open = { error: 'origin is not a GitHub repository: its open pull requests cannot be read' })
      try {
        return (open = { branches: new Set(openBranches(slug)) })
      } catch (error) {
        return (open = { error: `open pull request list failed: ${String(error.stderr ?? error.message).trim().split('\n')[0]}` })
      }
    }
    if (fetch) {
      const f = tryGit(clone, 'fetch', '--quiet', '--prune', 'origin')
      if (!f.ok) {
        emit({ clone: basename(clone), verdict: 'skip', reason: `fetch failed: ${f.out.split('\n')[0]}` })
        continue
      }
    }
    const base = defaultBranch(clone)
    const mainRef = `refs/remotes/origin/${base}`
    if (!tryGit(clone, 'rev-parse', '--verify', '--quiet', mainRef).ok) continue
    const list = tryGit(clone, 'worktree', 'list', '--porcelain')
    if (!list.ok) {
      emit({ clone: basename(clone), verdict: 'skip', reason: `worktree list failed: ${list.out.split('\n')[0]}` })
      continue
    }
    const wts = parseWorktrees(list.out).slice(1).filter((wt) => !wt.bare)
    const label = basename(clone)
    for (const [i, wt] of wts.entries()) {
      // With its base folder gone every later command fails: say so once and leave the rest.
      if (apply && !existsSync(join(clone, '.git'))) {
        emit({ clone: label, verdict: 'stop', reason: `the main checkout ${clone} is gone: this repository was stopped`, notJudged: wts.length - i })
        break
      }
      const row = { clone: label, path: wt.path, branch: wt.branch, ...judge(wt, { mainRef, keep, live, idleMs, now, maxEntries }) }
      if (apply && row.verdict === 'prune') {
        const rm = tryGit(clone, 'worktree', 'remove', wt.path)
        row.removed = rm.ok
        if (!rm.ok) row.error = rm.out.split('\n')[0]
        if (rm.ok && wt.branch) {
          row.localBranchDeleted = tryGit(clone, 'branch', '-d', wt.branch).ok
          const remote = `refs/remotes/origin/${wt.branch}`
          if (tryGit(clone, 'rev-parse', '--verify', '--quiet', remote).ok && tryGit(clone, 'merge-base', '--is-ancestor', remote, mainRef).ok) {
            // Fail closed: deleting the base of an open pull request closes it, so an unread list deletes nothing.
            const prs = openPullRequests()
            if (prs.error) row.remoteBranchKept = prs.error
            else if (prs.branches.has(wt.branch)) row.remoteBranchKept = 'head or base of an open pull request'
            else row.remoteBranchDeleted = tryGit(clone, 'push', 'origin', '--delete', wt.branch).ok
          }
        }
      }
      if (wt.locked) row.lockedHours = lockedHours(clone, wt.path, now)
      // Git called this record stale when it was listed. A dry run says which ones would stay, and why.
      if (wt.prunable) {
        const { entry, why } = row.reason === STALE ? staleRecord(clone, wt.path, { live: live ?? NOTHING_LIVE, idleMs, now }) : { why: row.reason }
        const kept = why ?? (apply ? clearRecord(entry) : null)
        if (kept !== null) row.recordKept = kept
        else row[apply ? 'recordCleared' : 'recordStale'] = true
      }
      emit(row)
    }
  }
  return results
}

/**
 * Origin branches merged into the default branch that no worktree prune will ever reach (plan row 1.30 e).
 * `run` deletes an origin branch only when it prunes that branch's local worktree, so a branch whose
 * worktree is long gone stays on origin for good. This lists them from the clone after a full fetch.
 *
 * A branch is deleted only when none of these keep it:
 *   - protected: the default branch, main, master, status, desk-log, gates-main, tools-main, janitor-main
 *   - it is on the branch keep list (ops `control/branch-keep.json`, copied by step 1b; `keepList` below). A keep
 *     list that was not read, or is not valid, ends the sweep: with no list a kept branch would look deletable
 *   - an open pull request has it as its head or its base (one `gh pr list` call for the repository, never a loop)
 *   - a worktree of the clone has it checked out, or a live session's folder (the keep file) does
 *   - its tip is on the default branch's first-parent line: it has no commits of its own (a branch just cut)
 *   - it was last touched under `minAgeMs` ago (default 24 hours), or under 8 days for a `janitor/train-` branch. Last touched
 *     is the later of its tip commit's date and the date of the commit that merged it into the default branch; a merge
 *     time that cannot be found keeps the branch:
 *     janitor-train.mjs reads that branch on origin as the week's one-train lock, so a merged train stays that long
 * Ship-bot merges with merge commits only, so a branch whose pull request merged is reachable from the
 * default branch off that line. Fail closed: a failed fetch, a shallow clone, a failed or cut-off pull
 * request list, or a missing default branch ends the sweep with one `abort` row and no deletion.
 * Without `apply` nothing changes. Deletes run through `git push origin --delete`, in batches, and each
 * branch's tip is read from origin again just before its batch, so one that moved since the fetch stays.
 * The read is repeated for each branch before a retry. A push that lands between a read and its delete (about one
 * round trip) still loses origin's copy of those commits; the pusher keeps them. No lease guards it: the owner's
 * settings deny force-push patterns, and a lease is a force flag, so adding one is the owner's call.
 */
const DAY_MS = 86400000
export const REMOTE_PREFIX = 'refs/remotes/origin/'
const PR_LIST_LIMIT = 1000
const TRAIN_PREFIX = 'janitor/train-'
const TRAIN_MIN_AGE_MS = 8 * DAY_MS

/** Head and base branch names of the open pull requests in `slug`, from one call. Throws rather than return a cut-off list. */
export function openPullRequestBranches(slug) {
  const out = execFileSync('gh', ['pr', 'list', '--repo', slug, '--state', 'open', '--limit', String(PR_LIST_LIMIT), '--json', 'headRefName,baseRefName'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const rows = JSON.parse(out)
  if (!Array.isArray(rows)) throw new Error('gh pr list did not return an array')
  if (rows.length >= PR_LIST_LIMIT) throw new Error(`gh pr list returned ${rows.length} pull requests, the limit: the list may be cut`)
  return rows.flatMap((r) => [r.headRefName, r.baseRefName]).filter(Boolean)
}

/** Branches checked out in the clone's worktrees (main checkout included), and in the keep file's folders. */
export function checkedOutBranches(clone, keep) {
  const checked = new Map()
  const note = (branch, why) => {
    if (branch && (why === 'live session' || !checked.has(branch))) checked.set(branch, why)
  }
  const list = tryGit(clone, 'worktree', 'list', '--porcelain')
  if (!list.ok) return null
  for (const wt of parseWorktrees(list.out)) note(wt.branch, keep.has(canonical(wt.path)) ? 'live session' : 'checked out in a worktree')
  const slug = parseGitHubSlug(tryGit(clone, 'remote', 'get-url', 'origin').out)
  for (const path of keep) {
    if (!existsSync(path)) continue
    if (parseGitHubSlug(tryGit(path, 'remote', 'get-url', 'origin').out) !== slug) continue
    note(tryGit(path, 'branch', '--show-current').out || null, 'live session')
  }
  return checked
}

/** When `sha` reached the default branch: the committer time of the first commit on its first-parent line that contains it. Null if unknown. */
export function mergedAt(clone, sha, mainRef) {
  const r = tryGit(clone, 'rev-list', '--first-parent', '--ancestry-path', '--reverse', '--format=%ct', '--no-commit-header', `${sha}..${mainRef}`)
  if (!r.ok) return null
  const first = Number(r.out.split('\n')[0])
  return Number.isFinite(first) && first > 0 ? first * 1000 : null
}

/** Origin's tips for these branches: a Map of full ref to SHA, or null when origin could not be read. */
export function originTips(clone, rows) {
  const heads = tryGit(clone, 'ls-remote', '--heads', 'origin', ...rows.map((r) => `refs/heads/${r.branch}`))
  if (!heads.ok) return { tips: null, error: heads.out.split('\n')[0] }
  return { tips: new Map(heads.out.split('\n').filter(Boolean).map((l) => l.split('\t')).map(([sha, ref]) => [ref, sha])) }
}

export function remoteSweep({ clone, slug, keepList, keep = new Set(), minAgeMs = DAY_MS, apply = false, now = Date.now(), fetch = true, openBranches = openPullRequestBranches, batchSize = 20, beforePush = () => {}, log = (o) => console.log(JSON.stringify(o)) }) {
  const rows = []
  const emit = (row) => {
    rows.push(row)
    log(row)
  }
  const abort = (reason) => {
    emit({ remoteSweep: slug, verdict: 'abort', reason })
    return { rows, aborted: true, summary: summarize(rows, slug, apply) }
  }
  if (fetch) {
    const f = tryGit(clone, 'fetch', '--quiet', '--prune', 'origin')
    if (!f.ok) return abort(`fetch failed: ${f.out.split('\n')[0]}`)
  }
  if (tryGit(clone, 'rev-parse', '--is-shallow-repository').out === 'true') return abort('shallow clone: merged cannot be judged')
  const base = defaultBranch(clone)
  const mainRef = `refs/remotes/origin/${base}`
  if (!tryGit(clone, 'rev-parse', '--verify', '--quiet', mainRef).ok) return abort(`no ${mainRef}`)
  const kept = keepMap(keepList)
  if (kept === null) return abort('branch keep list not read (ops control/branch-keep.json): without it a kept branch looks deletable')
  let open
  try {
    open = new Set(openBranches(slug))
  } catch (error) {
    return abort(`open pull request list failed: ${String(error.stderr ?? error.message).trim().split('\n')[0]}`)
  }
  const listed = tryGit(clone, 'for-each-ref', `--merged=${mainRef}`, '--format=%(refname)\t%(objectname)\t%(committerdate:unix)', REMOTE_PREFIX)
  if (!listed.ok) return abort(`for-each-ref failed: ${listed.out.split('\n')[0]}`)
  const line = tryGit(clone, 'rev-list', '--first-parent', mainRef)
  if (!line.ok) return abort(`rev-list failed: ${line.out.split('\n')[0]}`)
  const firstParent = new Set(line.out.split('\n'))
  const checked = checkedOutBranches(clone, keep)
  if (!checked) return abort('worktree list failed')
  const protectedNames = new Set([...PROTECTED_BRANCHES, base])
  const todo = []
  for (const line of listed.out.split('\n').filter(Boolean)) {
    const [ref, sha, stamp] = line.split('\t')
    if (!ref.startsWith(REMOTE_PREFIX)) continue
    const branch = ref.slice(REMOTE_PREFIX.length)
    if (branch === 'HEAD') continue
    const row = { remoteSweep: slug, branch, sha }
    if (protectedNames.has(branch)) emit({ ...row, verdict: 'keep', reason: 'protected' })
    else if (kept.has(`${slug}\u0000${branch}`)) emit({ ...row, verdict: 'keep', reason: `on the keep list: ${String(kept.get(`${slug}\u0000${branch}`).reason ?? 'no reason given')}` })
    else if (open.has(branch)) emit({ ...row, verdict: 'keep', reason: 'open pull request' })
    else if (checked.has(branch)) emit({ ...row, verdict: 'keep', reason: checked.get(branch) })
    else if (firstParent.has(sha)) emit({ ...row, verdict: 'keep', reason: 'no commits of its own (tip is on the default branch)' })
    else {
      const merged = mergedAt(clone, sha, mainRef)
      const touched = Math.max(Number(stamp) * 1000, merged ?? Number.NaN)
      const age = now - touched
      if (merged === null) emit({ ...row, verdict: 'keep', reason: 'merge time unknown' })
      else if (!Number.isFinite(age) || age < (branch.startsWith(TRAIN_PREFIX) ? Math.max(minAgeMs, TRAIN_MIN_AGE_MS) : minAgeMs)) emit({ ...row, verdict: 'keep', reason: `last touched ${Number.isFinite(age) ? Math.round(age / 3600000) : '?'} h ago` })
      else todo.push(row)
    }
  }
  if (!apply) {
    for (const row of todo) emit({ ...row, verdict: 'delete', reason: 'merged into the default branch' })
    return { rows, aborted: false, summary: summarize(rows, slug, apply) }
  }
  for (let i = 0; i < todo.length; i += batchSize) {
    const batch = todo.slice(i, i + batchSize)
    // Read each tip from origin again: a branch pushed to since the fetch is no longer the merged one.
    const first = originTips(clone, batch)
    if (!first.tips) {
      for (const row of batch) emit({ ...row, verdict: 'delete', reason: 'merged into the default branch', deleted: false, error: `could not re-read origin: ${first.error}` })
      continue
    }
    const sure = []
    for (const row of batch) {
      const tip = first.tips.get(`refs/heads/${row.branch}`)
      if (tip === undefined) emit({ ...row, verdict: 'keep', reason: 'already gone from origin', deleted: false })
      else if (tip !== row.sha) emit({ ...row, verdict: 'keep', reason: 'pushed to since the fetch', deleted: false })
      else sure.push(row)
    }
    if (sure.length === 0) continue
    const push = (rowsToDelete) => {
      beforePush(rowsToDelete)
      return tryGit(clone, 'push', '--quiet', 'origin', '--delete', ...rowsToDelete.map((r) => `refs/heads/${r.branch}`))
    }
    const done = (row, extra) => emit({ ...row, verdict: 'delete', reason: 'merged into the default branch', ...extra })
    if (push(sure).ok) {
      for (const row of sure) done(row, { deleted: true })
    } else {
      // A refused ref (a ruleset) fails the push, but git deletes the others. Read origin again: what is gone
      // counts as deleted, what moved stays, and only a branch still at its judged tip is tried alone, after its own re-read.
      const after = originTips(clone, sure)
      if (!after.tips) {
        for (const row of sure) done(row, { deleted: false, error: `could not re-read origin: ${after.error}` })
        continue
      }
      for (const row of sure) {
        const tip = after.tips.get(`refs/heads/${row.branch}`)
        if (tip === undefined) done(row, { deleted: true })
        else if (tip !== row.sha) emit({ ...row, verdict: 'keep', reason: 'pushed to since the fetch', deleted: false })
        else {
          const again = originTips(clone, [row])
          if (!again.tips) done(row, { deleted: false, error: `could not re-read origin: ${again.error}` })
          else if (again.tips.get(`refs/heads/${row.branch}`) !== row.sha) emit({ ...row, verdict: 'keep', reason: 'pushed to since the fetch', deleted: false })
          else {
            const one = push([row])
            done(row, { deleted: one.ok, ...(one.ok ? {} : { error: one.out.split('\n')[0] }) })
          }
        }
      }
    }
  }
  tryGit(clone, 'fetch', '--quiet', '--prune', 'origin')
  return { rows, aborted: false, summary: summarize(rows, slug, apply) }
}

function summarize(rows, slug, apply) {
  const count = (fn) => rows.filter(fn).length
  const reasons = {}
  for (const r of rows) {
    if (r.verdict !== 'keep') continue
    const why = r.reason.replace(/\d+ h ago/, 'N h ago').replace(/^on the keep list: .*/, 'on the keep list')
    reasons[why] = (reasons[why] ?? 0) + 1
  }
  return {
    remoteSweep: slug,
    merged: count((r) => r.branch !== undefined),
    delete: count((r) => r.verdict === 'delete'),
    deleted: count((r) => r.deleted === true),
    failed: count((r) => r.verdict === 'delete' && r.deleted === false),
    keep: count((r) => r.verdict === 'keep'),
    kept: reasons,
    aborted: rows.some((r) => r.verdict === 'abort'),
    applied: apply,
  }
}

function arg(name) {
  const at = process.argv.indexOf(name)
  return at !== -1 ? process.argv[at + 1] : null
}

/** A bad argument: say why on stderr and exit 2, which the prompt reads as "bad argument", never as a failed removal. */
function badArgument(message) {
  console.error(`janitor-prune: ${message}`)
  process.exit(2)
}

if (isMain(import.meta.url) && process.argv.includes('--remote-sweep')) {
  const slug = arg('--remote-sweep')
  if (!slug || !/^[\w.-]+\/[\w.-]+$/.test(slug)) badArgument('--remote-sweep needs owner/name, for example gorfednet/.github')
  const root = arg('--root') ?? join(homedir(), 'Developer', 'gorfednet')
  const keepFile = arg('--keep-file')
  const branchKeepFile = arg('--branch-keep')
  if (!branchKeepFile) badArgument('--remote-sweep needs --branch-keep with the copy of ops control/branch-keep.json (step 1b)')
  if (!keepFile) badArgument('--remote-sweep needs --keep-file with the working folders of live sessions (an empty file if there are none)')
  let keep
  try {
    keep = new Set(readFileSync(keepFile, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean).map(canonical))
  } catch (error) {
    badArgument(`cannot read the keep file ${keepFile}: ${error.message}`)
  }
  if (!existsSync(root) || !statSync(root).isDirectory()) badArgument(`root ${root} is not a folder`)
  const hours = Number(arg('--min-age-hours') ?? 24)
  if (!Number.isFinite(hours) || hours < 1) badArgument('--min-age-hours must be at least 1')
  const clone = clones(root).find((c) => parseGitHubSlug(tryGit(c, 'remote', 'get-url', 'origin').out) === slug)
  if (!clone) badArgument(`no clone of ${slug} under ${root}`)
  // An empty, missing or invalid keep list is passed on as null: the sweep aborts rather than guess that nothing is kept.
  let keepList = null
  try {
    keepList = JSON.parse(readFileSync(branchKeepFile, 'utf8'))
  } catch {
    keepList = null
  }
  const { summary, aborted } = remoteSweep({ clone, slug, keepList, keep, minAgeMs: hours * 3600000, apply: process.argv.includes('--apply') })
  console.log(JSON.stringify({ summary }))
  // 3: the sweep stopped before deleting anything (fetch, shallow clone or pull request list). 1: a delete failed.
  if (aborted) process.exit(3)
  if (summary.failed > 0) process.exit(1)
} else if (isMain(import.meta.url) && process.argv[2] === 'sessions') {
  let sessions
  try {
    sessions = JSON.parse(readFileSync(process.argv[3], 'utf8'))
    if (!Array.isArray(sessions)) throw new Error('not a JSON array')
  } catch (error) {
    badArgument(`cannot read the sessions file ${process.argv[3]}: ${error.message}`)
  }
  const fetched = new Map()
  for (const s of sessions) console.log(JSON.stringify({ sessionId: s.sessionId, title: s.title, ...sessionState(s.cwd, { fetched }), prNumber: s.prNumber ?? null, prState: s.prState ?? null, ...ownVerdict(s) }))
} else if (isMain(import.meta.url)) {
  const root = arg('--root') ?? join(homedir(), 'Developer', 'gorfednet')
  const keepFile = arg('--keep-file')
  // Fail closed: a keep file that was named but cannot be read would let a live session's folder go.
  let keep
  try {
    keep = new Set(keepFile ? readFileSync(keepFile, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean).map(canonical) : [])
  } catch (error) {
    badArgument(`cannot read the keep file ${keepFile}: ${error.message}`)
  }
  if (!existsSync(root) || !statSync(root).isDirectory()) badArgument(`root ${root} is not a folder`)
  if (process.argv.includes('--apply') && !keepFile) {
    badArgument('--apply needs --keep-file with the working folders of live sessions')
  }
  const hours = Number(arg('--idle-hours') ?? 24)
  if (!Number.isFinite(hours) || hours < 1) {
    badArgument('--idle-hours must be at least 1')
  }
  // Fail closed: with one source unread, a worktree in use would look idle.
  let live
  try {
    live = readLive()
  } catch (error) {
    console.log(JSON.stringify({ verdict: 'abort', reason: error.message }))
    console.log(JSON.stringify({ summary: { aborted: true, prune: 0, keep: 0, skip: 0, stop: 0, dirty: 0, failed: 0, recordsCleared: 0, recordsStale: 0, recordsKept: 0, applied: process.argv.includes('--apply') } }))
    process.exit(3)
  }
  const results = run({ root, keep, live, idleMs: hours * 3600000, apply: process.argv.includes('--apply') })
  const count = (v) => results.filter((r) => r.verdict === v).length
  const failed = results.filter((r) => r.removed === false || r.recordKept?.startsWith(NOT_CLEARED)).length
  console.log(JSON.stringify({ summary: { prune: count('prune'), keep: count('keep'), skip: count('skip'), stop: count('stop'), dirty: results.filter((r) => r.reason === 'dirty').length, failed, recordsCleared: results.filter((r) => r.recordCleared).length, recordsStale: results.filter((r) => r.recordStale).length, recordsKept: results.filter((r) => r.recordKept).length, desk: live.desk, noTranscript: live.noTranscript, applied: process.argv.includes('--apply') } }))
  if (failed > 0 || count('stop') > 0) process.exit(1)
}
