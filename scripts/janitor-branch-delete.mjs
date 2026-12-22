#!/usr/bin/env node
/**
 * The janitor's route for an origin branch delete the owner authorised (plan row 1.476, janitor/PROMPT.md step 5c).
 *
 *   node scripts/janitor-branch-delete.mjs --keep-file <paths.txt> [--apply | --only <owner/name> <branch>]
 *
 * It acts only on `control/branch-deletes.json` on gorfednet/ops `main`: `{ "entries": [{ repo, branch, sha, quote,
 * date, unmerged? }] }`. The list is read from origin at run time and no flag names another. It is private: this
 * repository is public and names no private repository or branch. `judge` below holds every condition, and anything
 * not read refuses the entry. `unmerged` is "<YYYY-MM-DD>: <the owner's words>" for losing commits saved nowhere else.
 *
 * Branches go one at a time, each judged on a fresh read of origin. One already deleted in this run never counts as
 * where another's commits are saved, so two listed branches can't vouch for each other. The delete is janitor-prune's
 * own plain push, the tip read again just before it, with the gap `remoteSweep` describes there.
 *
 * `--only` asks what would happen to one branch and never deletes. One JSON line per branch, then a summary.
 * Exit 0: every row deleted, would be, or already gone. 1: a refusal or a failed delete. 2: bad argument.
 * 3: a list was not read, so nothing was judged or deleted.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { keepMap } from './branch-sweep-propose.mjs'
import { PROTECTED_BRANCHES, canonical, checkedOutBranches, clones, openPullRequestBranches, originTips, tryGit } from './janitor-prune.mjs'
import { parseGitHubSlug } from './lib/githubSlug.mjs'
import { isMain } from './lib/isMain.mjs'

const OPS = 'gorfednet/ops'
const firstLine = (error) => String(error.stderr || error.message || error).trim().split('\n')[0]
const cloneOf = (root, slug) => clones(root).find((c) => parseGitHubSlug(tryGit(c, 'remote', 'get-url', 'origin').out) === slug)

/** A list from ops `origin/main`, never its working tree. Throws when it was not read or has no `entries`. */
export function readOpsList(root, path) {
  const ops = cloneOf(root, OPS)
  if (!ops) throw new Error(`no clone of ${OPS} under ${root}`)
  const f = tryGit(ops, 'fetch', '--quiet', 'origin', 'main')
  if (!f.ok) throw new Error(`fetch of ${OPS} failed: ${firstLine(f.out)}`)
  const shown = tryGit(ops, 'show', `refs/remotes/origin/main:${path}`)
  if (!shown.ok) throw new Error(`${path} is not on ${OPS} main: ${firstLine(shown.out)}`)
  const list = JSON.parse(shown.out)
  if (!Array.isArray(list?.entries)) throw new Error(`${path} on ${OPS} main has no "entries" array`)
  return list
}

/** Merged pull requests whose head was `branch`: GitHub keeps each one's head commits at refs/pull/<n>/head. */
export function mergedPullHeads(slug, branch) {
  const out = execFileSync('gh', ['pr', 'list', '--repo', slug, '--state', 'merged', `--head=${branch}`, '--limit', '100', '--json', 'number,headRefOid'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  return JSON.parse(out).map((p) => ({ name: `merged pull request #${p.number}`, sha: p.headRefOid }))
}

const text = (v) => typeof v === 'string' && v.trim() !== ''

function realDate(value, now) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value ?? '')) return false
  const at = Date.parse(`${value}T00:00:00Z`)
  return Number.isFinite(at) && new Date(at).toISOString().startsWith(value) && at <= now + 86400000
}

/** Why an entry authorises nothing, or null. */
export function entryProblem(e, now = Date.now()) {
  if (!/^[0-9a-f]{40}$/.test(e.sha ?? '')) return 'the entry has no full head sha'
  if (!text(e.quote)) return "the entry has no quote of the owner's words"
  if (!realDate(e.date, now)) return 'the entry has no valid date (YYYY-MM-DD, not in the future)'
  if (e.unmerged !== undefined) {
    const words = /^(\d{4}-\d{2}-\d{2}):\s*\S/.exec(typeof e.unmerged === 'string' ? e.unmerged : '')
    if (!words || !realDate(words[1], now)) return '"unmerged" is not "<YYYY-MM-DD>: <the owner\'s words>"'
  }
  return null
}

/** Origin as it is now: default branch, branch tips and tag commits, from one call. */
function readOrigin(clone) {
  const r = tryGit(clone, 'ls-remote', '--symref', 'origin', 'HEAD', 'refs/heads/*', 'refs/tags/*')
  if (!r.ok) return { error: `could not read origin: ${firstLine(r.out)}` }
  const heads = new Map()
  const tags = []
  let base = null
  for (const [left, ref] of r.out.split('\n').map((l) => l.split('\t'))) {
    if (ref === 'HEAD' && left.startsWith('ref: refs/heads/')) base = left.slice(16)
    else if (ref?.startsWith('refs/heads/')) heads.set(ref.slice(11), left)
    else if (ref?.startsWith('refs/tags/')) tags.push({ name: `tag ${ref.slice(10).replace(/\^\{\}$/, '')}`, sha: left })
  }
  if (!base || !heads.has(base)) return { error: 'the default branch of origin was not read' }
  return { heads, tags, base }
}

export function deleteListed({ list, keepList, root, keep = new Set(), apply = false, only = null, now = Date.now(), openBranches = openPullRequestBranches, mergedHeads = mergedPullHeads, beforePush = () => {}, log = (o) => console.log(JSON.stringify(o)) }) {
  const kept = keepMap(keepList)
  if (!Array.isArray(list?.entries) || kept === null) throw new Error('a list was not read')
  const rows = []
  const repos = new Map()
  const gone = new Set()
  /** Clone, open pull requests and live folders of a repository. */
  const readRepo = (slug) => {
    const clone = cloneOf(root, slug)
    if (!clone) return { error: `no clone of it under ${root}` }
    const f = tryGit(clone, 'fetch', '--quiet', '--prune', 'origin')
    if (!f.ok) return { error: `fetch failed: ${firstLine(f.out)}` }
    const checked = checkedOutBranches(clone, keep)
    if (!checked) return { error: 'worktree list failed' }
    try {
      return { clone, checked, open: new Set(openBranches(slug)) }
    } catch (error) {
      return { error: `open pull request list failed: ${firstLine(error)}` }
    }
  }

  const judge = ({ repo, branch }) => {
    const refused = (reason) => ({ verdict: 'refused', reason })
    if (!text(repo) || !text(branch) || !tryGit('.', 'check-ref-format', `refs/heads/${branch}`).ok) return refused('not a repository and branch name')
    const found = list.entries.filter((e) => e?.repo === repo && e?.branch === branch)
    if (found.length === 0) return refused('not on the list')
    if (found.length > 1) return refused(`listed ${found.length} times: keep one entry`)
    const [entry] = found
    const problem = entryProblem(entry, now)
    if (problem) return refused(problem)
    if (kept.has(`${repo}\u0000${branch}`)) return refused('on the keep list')
    if (!repos.has(repo)) repos.set(repo, readRepo(repo))
    const state = repos.get(repo)
    if (state.error) return refused(state.error)
    const origin = readOrigin(state.clone)
    if (origin.error) return refused(origin.error)
    if (branch === origin.base || PROTECTED_BRANCHES.has(branch)) return refused('protected branch')
    const tip = origin.heads.get(branch)
    if (tip === undefined) return { verdict: 'skipped', reason: 'already gone from origin' }
    if (tip !== entry.sha) return refused(`moved: origin has ${tip}, the entry names ${entry.sha}`)
    if (state.open.has(branch)) return refused('head or base of an open pull request')
    if (state.checked.get(branch) === 'live session') return refused('checked out by a live session')
    const holds = (at) => tryGit(state.clone, 'merge-base', '--is-ancestor', entry.sha, at.sha).ok
    const yes = (reason) => ({ verdict: 'delete', reason, entry, clone: state.clone })
    if (holds({ sha: origin.heads.get(origin.base) })) return yes(`merged into ${origin.base}`)
    const others = [...origin.heads].filter(([name]) => name !== branch && !gone.has(`${repo}\u0000${name}`)).map(([name, sha]) => ({ name: `branch ${name}`, sha }))
    const saved = [...origin.tags, ...others].find(holds)
    if (saved) return yes(`saved in ${saved.name}`)
    if (entry.unmerged) return yes("unmerged, with the owner's words for that")
    let pull
    try {
      pull = mergedHeads(repo, branch).find((p) => p.sha === entry.sha || holds(p))
    } catch (error) {
      return refused(`merged pull request list failed: ${firstLine(error)}`)
    }
    return pull ? yes(`saved in ${pull.name}`) : refused('its commits are nowhere else on origin and the entry has no "unmerged" words')
  }

  /** The janitor's delete: read the tip again, push, and on a failure let origin say whether it went. */
  const remove = (clone, { branch, sha }) => {
    const before = originTips(clone, [{ branch }])
    if (!before.tips) return { verdict: 'failed', error: `could not re-read origin: ${before.error}` }
    const tip = before.tips.get(`refs/heads/${branch}`)
    if (tip === undefined) return { verdict: 'skipped', reason: 'already gone from origin' }
    if (tip !== sha) return { verdict: 'refused', reason: `moved: origin has ${tip}, the entry names ${sha}` }
    const push = tryGit(clone, 'push', '--quiet', 'origin', '--delete', `refs/heads/${branch}`)
    const after = push.ok ? null : originTips(clone, [{ branch }]).tips
    if (push.ok || (after && !after.has(`refs/heads/${branch}`))) return { verdict: 'deleted' }
    return { verdict: 'failed', error: firstLine(push.out) }
  }

  for (const target of only ? [only] : list.entries) {
    const { entry, clone, ...judged } = judge(target ?? {})
    const row = { branchDelete: target?.repo ?? null, branch: target?.branch ?? null, ...judged }
    if (entry) {
      Object.assign(row, { sha: entry.sha, quote: entry.quote, date: entry.date, ...(entry.unmerged ? { unmerged: entry.unmerged } : {}) })
      if (apply && !only) {
        beforePush(entry)
        Object.assign(row, remove(clone, entry))
      } else row.verdict = 'would delete'
      if (row.verdict === 'deleted' || row.verdict === 'would delete') gone.add(`${entry.repo}\u0000${entry.branch}`)
    }
    rows.push(row)
    log(row)
  }
  const count = (v) => rows.filter((r) => r.verdict === v).length
  const summary = { listed: list.entries.length, deleted: count('deleted'), wouldDelete: count('would delete'), skipped: count('skipped'), refused: count('refused'), failed: count('failed'), applied: apply && !only }
  if (list.entries.length === 0) summary.note = 'the list is empty: nothing to delete'
  return { rows, summary }
}

function parseArgs(argv) {
  const args = { keepFile: null, apply: false, only: null }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--apply') args.apply = true
    else if (argv[i] === '--keep-file' && argv[i + 1]) args.keepFile = argv[++i]
    else if (argv[i] === '--only' && argv[i + 2]) args.only = { repo: argv[++i], branch: argv[++i] }
    else throw new Error(`unknown or incomplete argument ${argv[i].slice(0, 40)}`)
  }
  if (!args.keepFile) throw new Error('--keep-file with the working folders of live sessions is required')
  if (args.only && args.apply) throw new Error('--only never deletes: leave --apply off')
  args.keep = new Set(readFileSync(args.keepFile, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean).map(canonical))
  return args
}

function main() {
  const root = join(homedir(), 'Developer', 'gorfednet')
  let args
  let lists
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`janitor-branch-delete: ${error.message}`)
    return 2
  }
  try {
    lists = { list: readOpsList(root, 'control/branch-deletes.json'), keepList: readOpsList(root, 'control/branch-keep.json') }
  } catch (error) {
    console.log(JSON.stringify({ summary: { aborted: true, reason: `list not read, nothing deleted: ${firstLine(error)}` } }))
    return 3
  }
  const { summary } = deleteListed({ ...lists, root, keep: args.keep, apply: args.apply, only: args.only })
  console.log(JSON.stringify({ summary }))
  return summary.refused + summary.failed > 0 ? 1 : 0
}

if (isMain(import.meta.url)) process.exitCode = main()
