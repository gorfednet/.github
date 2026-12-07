#!/usr/bin/env node
/**
 * Refuse to build a release train over a head the Claude reviewer has not read.
 *
 *   node scripts/train-heads-clean.mjs --repo gorfednet/<repository> --prs 11:<sha>,12:<sha> [--clone <dir>] [--request]
 *
 * The train's own review reads only merges.diff and own.diff and trusts that each carried branch
 * was reviewed on its own pull request (.github/actions/review-input). Dependabot pull requests
 * get no review job (no secrets), so on 2026-11-17 the Dependabot trains said "reviewed on their
 * own pull requests" about heads no one had read. This script checks each carried pull request's
 * current head with the same verdict the merge gate uses. With --request it comments
 * `claude review` on every head that has none, which does run the reviewer on a Dependabot head.
 *
 * `--prs` takes one comma-separated value, each entry a number, or `number:sha` to name the head the
 * train will carry (a head that moved since is blocked). Any stray, repeated or unknown argument is exit 2.
 * With --clone (a clone of the repository), a head with no review of its own reads clean when the last
 * clean-reviewed head is followed only by clean merges of main, as review-status.mjs does. A review
 * comment that opens "Reviewed this release train" read no code and never counts. A closed or merged
 * pull request is blocked and never commented on. Findings that were triaged by reply are not accepted
 * here: get a new clean review of the head.
 *
 * Exit 0: every carried head is clean. Exit 1: a head has findings or no review (build no train
 * yet; with --request, wait for the verdicts and run it again). Exit 2: GitHub cannot be read.
 */
import { execFileSync } from 'node:child_process'
import { isMain } from './lib/isMain.mjs'
import { onlyCleanMergesOfMain } from './lib/mergeOfMain.mjs'
import { claudeReviewVerdict } from './lib/reviewVerdict.mjs'

/**
 * @param {Array<{ pr: number, state: string, findings: number }>} heads
 * @returns {{ ok: boolean, blocked: Array<{ pr: number, state: string, findings: number }> }}
 */
export function trainHeadsVerdict(heads) {
  const blocked = heads.filter((h) => h.state !== 'clean')
  return { ok: heads.length > 0 && blocked.length === 0, blocked }
}

/** The review job's own limit is 30 minutes; with queue time, a request older than this has died. */
export const REQUEST_LIVES_MS = 45 * 60 * 1000

/**
 * When GitHub saw the head, not when it was committed. A commit made earlier and pushed later (or
 * cherry-picked or rebased) keeps its old committer date, which would make a `claude review`
 * comment on the previous head look like a request for this one. The earliest check suite GitHub
 * created for the head is the push time; never earlier than the commit; the committer date when
 * there is no suite.
 * @param {string} committedAt ISO committer date of the head commit
 * @param {string[] | undefined} suiteTimes `created_at` of each check suite on the head
 * @returns {string}
 */
export function headPushedAt(committedAt, suiteTimes) {
  const times = (suiteTimes ?? []).filter((t) => Number.isFinite(Date.parse(t))).sort()
  return times.length > 0 && times[0] > committedAt ? times[0] : committedAt
}

/**
 * Has someone already asked the reviewer to read the head pushed at `headAt`, recently enough that
 * the verdict may still arrive? Mirrors `claude-review.yml`'s trigger: a line that, trimmed and
 * lowercased, is exactly `claude review`, from a human OWNER, MEMBER or COLLABORATOR (or the
 * ship-bot login). A comment from anyone else starts no review, so it does not count. A request
 * older than REQUEST_LIVES_MS no longer counts either: its run failed, was cancelled or was
 * replaced, and asking again is the only way forward.
 * @param {Array<{ body?: string | null, created_at?: string, author_association?: string, user?: { login?: string, type?: string } | null }>} comments
 * @param {string} headAt ISO time the head was pushed (see headPushedAt)
 * @param {{ now?: number, shipBotLogin?: string }} [opts]
 * @returns {boolean}
 */
export function reviewAlreadyRequested(comments, headAt, opts = {}) {
  const now = opts.now ?? Date.now()
  const shipBot = opts.shipBotLogin ?? ''
  const allowed = (c) =>
    (c?.user?.type !== 'Bot' && ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(c?.author_association)) ||
    (shipBot !== '' && c?.user?.login === shipBot)
  return comments.some((c) => {
    const at = String(c?.created_at ?? '')
    if (at <= headAt || now - Date.parse(at) > REQUEST_LIVES_MS || !allowed(c)) return false
    return String(c?.body ?? '').split(/\r?\n/).some((line) => line.trim().toLowerCase() === 'claude review')
  })
}

/** A train-mode review reads only merge commits and the diff of main into the branch, never the carried code. */
export function withoutTrainModeReviews(comments) {
  return comments.filter((c) => !/^\s*Reviewed this release train/i.test(String(c?.body ?? '')))
}

const VALUE_FLAGS = ['repo', 'prs', 'clone']

/**
 * Strict argument parse. A flag that takes a value takes exactly one, once; a stray token, an
 * unknown flag or a repeat is an error, so `--prs 11 12` can never check #11 alone and exit 0.
 * @param {string[]} argv
 * @returns {{ ok: true, repo: string, prs: Array<{ pr: number, sha: string | null }>, clone: string | null, request: boolean } | { ok: false, why: string }}
 */
export function parseArgs(argv) {
  const seen = {}
  let request = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--request') {
      if (request) return { ok: false, why: '--request given twice' }
      request = true
    } else if (a.startsWith('--') && VALUE_FLAGS.includes(a.slice(2))) {
      const name = a.slice(2)
      if (name in seen) return { ok: false, why: `${a} given twice` }
      const v = argv[i + 1]
      if (v === undefined || v.startsWith('--')) return { ok: false, why: `${a} needs a value` }
      seen[name] = v
      i++
    } else {
      return { ok: false, why: `unexpected argument ${JSON.stringify(a)} (--prs takes one comma-separated value: 11,12)` }
    }
  }
  if (!seen.repo || !/^[\w.-]+\/[\w.-]+$/.test(seen.repo)) return { ok: false, why: '--repo <owner/name> is required' }
  if (!seen.prs) return { ok: false, why: '--prs <n,n,...> is required' }
  const byPr = new Map()
  for (const entry of seen.prs.split(',')) {
    const m = /^(\d+)(?::([0-9a-f]{7,40}))?$/i.exec(entry)
    if (!m) return { ok: false, why: `bad --prs entry ${JSON.stringify(entry)} (want 12 or 12:<sha>)` }
    const pr = Number(m[1])
    const sha = m[2] ? m[2].toLowerCase() : null
    if (byPr.has(pr)) {
      if (byPr.get(pr) !== sha) return { ok: false, why: `#${pr} is listed twice with different heads` }
      continue
    }
    byPr.set(pr, sha)
  }
  return { ok: true, repo: seen.repo, prs: [...byPr].map(([pr, sha]) => ({ pr, sha })), clone: seen.clone ?? null, request }
}

/**
 * The CLI body. `deps.gh(args)` and `deps.git(args)` return stdout and throw on failure.
 * @returns {number} the exit code
 */
export function main(argv, deps) {
  const log = deps.log ?? console.log
  const err = deps.err ?? console.error
  const parsed = parseArgs(argv)
  if (!parsed.ok) {
    err(`train-heads-clean: ${parsed.why}`)
    return 2
  }
  const { repo, request, clone } = parsed
  const now = deps.now ?? Date.now()
  try {
    const heads = parsed.prs.map(({ pr, sha }) => {
      const info = JSON.parse(deps.gh(['api', `repos/${repo}/pulls/${pr}`, '--jq', '{sha: .head.sha, state: .state, base: .base.ref}']))
      const head = String(info.sha)
      const base = { pr, head, findings: 0, pending: false }
      if (info.state !== 'open') return { ...base, state: 'closed' }
      if (sha && !head.toLowerCase().startsWith(sha)) return { ...base, state: 'moved', expected: sha }
      const comments = JSON.parse(deps.gh(['api', '--paginate', '--slurp', `repos/${repo}/issues/${pr}/comments?per_page=100`])).flat()
      const own = withoutTrainModeReviews(comments)
      const v = claudeReviewVerdict(own, head)
      let state = v.state
      let viaMain = ''
      if (state === 'not-run' && clone && v.lastReview?.findings === 0) {
        const git = (a) => deps.git(['--no-replace-objects', '-C', clone, ...a])
        const mainTip = deps.gh(['api', `repos/${repo}/branches/${info.base}`, '--jq', '.commit.sha']).trim()
        git(['fetch', '-q', '--no-write-fetch-head', 'origin', mainTip, `refs/pull/${pr}/head`])
        git(['cat-file', '-e', `${mainTip}^{commit}`])
        const merged = onlyCleanMergesOfMain({ git, base: v.lastReview.head, head, main: mainTip })
        if (merged.ok) { state = 'clean'; viaMain = `  (clean merges of main after ${v.lastReview.head.slice(0, 9)})` }
      }
      let pending = false
      if (state === 'not-run' && request) {
        const committedAt = deps.gh(['api', `repos/${repo}/commits/${head}`, '--jq', '.commit.committer.date']).trim()
        const suites = JSON.parse(deps.gh(['api', `repos/${repo}/commits/${head}/check-suites`, '--jq', '[.check_suites[].created_at]']))
        const login = deps.env?.SHIP_BOT_LOGIN || deps.gh(['api', 'user', '--jq', '.login']).trim()
        pending = reviewAlreadyRequested(own, headPushedAt(committedAt, suites), { now, shipBotLogin: login })
      }
      return { ...base, state, findings: v.findings, pending, viaMain }
    })
    for (const h of heads) log(`#${h.pr}  ${h.state}  ${h.head.slice(0, 9)}${h.state === 'findings' ? `  ${h.findings} finding(s)` : ''}${h.state === 'moved' ? `  (the train expects ${h.expected})` : ''}${h.state === 'closed' ? '  (not open, cannot be carried)' : ''}${h.viaMain ?? ''}`)
    const { ok, blocked } = trainHeadsVerdict(heads)
    if (ok) return 0
    if (request) {
      for (const h of blocked.filter((b) => b.state === 'not-run')) {
        if (h.pending) {
          log(`#${h.pr}: a review was asked for on this head in the last 45 minutes and has no verdict yet. Not asking again; run this again after that if it still has none.`)
          continue
        }
        deps.gh(['pr', 'comment', String(h.pr), '--repo', repo, '--body', 'claude review'])
      }
      log('Reviews are asked for on every head with none. Wait for the verdicts, then run this again before building the train.')
    } else {
      log('Build no train yet: each carried head needs a clean review. Run again with --request to ask for the missing ones.')
    }
    return 1
  } catch (error) {
    err(`train-heads-clean: ${error instanceof Error ? error.message : error}`)
    return 2
  }
}

if (isMain(import.meta.url)) {
  const run = (cmd) => (args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  process.exit(main(process.argv.slice(2), { gh: run('gh'), git: run('git'), env: process.env }))
}
