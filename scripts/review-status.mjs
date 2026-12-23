#!/usr/bin/env node
/**
 * Has the Claude reviewer reviewed this pull request's current head, and what did it find?
 *
 *   node scripts/review-status.mjs --pr 449 [--repo gorfednet/<repository>] [--clone <dir>]
 *
 * One copy for every repository, here in gorfednet/.github. Pass --repo, or run it with the
 * target repository's clone as the working directory and it reads the repository from there.
 *
 * With --clone (a local clone of the target repository), a head with no review of its own reads `clean`
 * when the last clean-reviewed head is followed only by clean merges of main (scripts/lib/mergeOfMain.mjs).
 * With --clone and 3 or more reviewed heads, a second line names each reviewed head that only adds clean merges of the pull
 * request's base to the head reviewed before it: `  base-merges: <sha> <sha>` (whole shas), or `  base-merges: none`. ship-bot's
 * 3-head stop doesn't count those (plan row 1.662). No line means nobody judged them (no clone, or one that can't be used).
 *
 * Exit 0 only for `clean` (reviewed this head, no findings). Exit 1 for `findings` (read the
 * inline comments and triage them on the pull request) or `not-run` (comment "claude review" on
 * the pull request and wait). Exit 2 when GitHub cannot be read, or
 * when --clone is needed and a fetch into it or a git command there fails, even if this head has its own verdict. This is the merge gate's review
 * check. A builder never goes past round 3; as a backstop for a PR carried further
 * (scripts/lib/reviewVerdict.mjs), from round 5 a Low-only round reads `clean` and the Lows are triaged by reply.
 * A Low-strict PR still fixes every Low on code (shipping.md); this script can't tell one. Each verdict line on this head ends in
 * `[blocking=<m> verdicts=<k> headBlocking=<x>]` (gateTokens), which ship-bot reads to answer a Markdown Low by reply (plan row 1.352). Cursor Bugbot and its gate were retired on 2026-10-16.
 */
import { execFileSync } from 'node:child_process'
import { GIT_NET, gitNetEnv } from './lib/gitNet.mjs'
import { onlyCleanMergesOfMain } from './lib/mergeOfMain.mjs'
import { claudeReviewVerdict, gateTokens } from './lib/reviewVerdict.mjs'

function arg(name) {
  const at = process.argv.indexOf(`--${name}`)
  return at !== -1 ? process.argv[at + 1] : undefined
}

const pr = arg('pr')
if (!pr || !/^\d+$/.test(pr)) {
  console.error('review-status: --pr <number> is required')
  process.exit(2)
}
const repoFlag = arg('repo')

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

/**
 * The clone, holding the pull request's head and the tip of its base. Read and fetched at most once a run.
 * The tip comes from GitHub, never from the clone's own refs, and the clone must contain it. Replace refs are off.
 * `{ why }` for a clone that is missing, not a repository or without an origin: it never clears anything, and that is no wait.
 * A read or fetch that fails (a network blip, a git lock) from a usable clone ends the run with exit 2, so the bot waits and
 * no half-judged answer is cached. So does a git command killed at its timeout, and a merge-tree
 * that fails for anything but a conflict: each would otherwise read as "not a clean merge".
 */
let opened
function openClone(repo, clone) {
  if (opened) return opened
  const git = (args) => {
    try {
      return execFileSync('git', ['--no-replace-objects', '-C', clone, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 })
    } catch (e) {
      // merge-tree exits 1 on a conflict, the one failure of its own that answers the question.
      if (typeof e.status === 'number' && (args[0] !== 'merge-tree' || e.status === 1)) throw e
      console.error(`review-status: git ${args[0]} failed in the clone: ${String(e.message).split('\n')[0]}`)
      process.exit(2)
    }
  }
  try { git(['remote', 'get-url', 'origin']) } catch (e) { return (opened = { why: `the clone cannot be used (${String(e.message).split('\n')[0]})` }) }
  try {
    const baseRef = gh(['api', `repos/${repo}/pulls/${pr}`, '--jq', '.base.ref']).trim()
    const tip = gh(['api', `repos/${repo}/branches/${baseRef}`, '--jq', '.commit.sha']).trim()
    // Bounded and retried (row 1.511): 2 attempts of 40 s stay inside ship-bot's 180 s gate timeout.
    execFileSync(GIT_NET, ['--no-replace-objects', '-C', clone, 'fetch', '-q', '--no-write-fetch-head', 'origin', tip, `refs/pull/${pr}/head`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: gitNetEnv({ bound: 40, tries: 2 }) })
    git(['cat-file', '-e', `${tip}^{commit}`])
    return (opened = { git, tip })
  } catch (e) {
    console.error(`review-status: could not read the base or fetch it into the clone: ${String(e.stderr || e.message).split('\n')[0]}`)
    process.exit(2)
  }
}

try {
  const repo = repoFlag ?? gh(['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner']).trim()
  const head = gh(['api', `repos/${repo}/pulls/${pr}`, '--jq', '.head.sha']).trim()
  const comments = JSON.parse(gh(['api', '--paginate', '--slurp', `repos/${repo}/issues/${pr}/comments?per_page=100`])).flat()
  const verdict = claudeReviewVerdict(comments, head)
  const short = head.slice(0, 9)
  const rounds = `round ${verdict.round} of ${verdict.cap}`
  const clone = arg('clone')
  // Reviewed heads in the order of their first verdict. Under 3 the stop can't apply, so nothing is read or fetched for it.
  const heads = [...new Set(verdict.reviewedHeads)]
  const at = clone && heads.length >= 3 ? openClone(repo, clone) : {}
  const baseMerges = at.git ? heads.filter((h, i) => i > 0 && onlyCleanMergesOfMain({ git: at.git, base: heads[i - 1], head: h, main: at.tip }).ok) : []
  if (at.why) console.error(`review-status: base merges not judged: ${at.why}`)
  /** The verdict line, and under it, when they were judged, the heads the 3-head stop doesn't count. */
  const say = (line) => console.log(at.git ? `${line}\n  base-merges: ${baseMerges.join(' ') || 'none'}` : line)
  if (verdict.state === 'clean') {
    if (verdict.triageOnly) {
      say(`#${pr}  clean  Claude reviewed ${short} (${rounds}): ${verdict.findings} Low finding(s), triage by reply ${gateTokens(verdict)}  ${verdict.url ?? ''}`.trimEnd())
      console.log(`  Past the round cap only High or Medium forces a fix. Reply to each Low on the pull request with defer or decline (a Low-strict PR fixes every Low on code; a Low on a Markdown file is answered by a reply).`)
      process.exit(0)
    }
    say(`#${pr}  clean  Claude reviewed ${short} (${rounds}): no findings ${gateTokens(verdict)}  ${verdict.url ?? ''}`.trimEnd())
    process.exit(0)
  }
  if (verdict.state === 'findings') {
    say(`#${pr}  findings  Claude reviewed ${short} (${rounds}): ${verdict.findings} finding(s) ${gateTokens(verdict)}  ${verdict.url ?? ''}`.trimEnd())
    console.log('  Read the inline review comments and triage each on the pull request before merging.')
    process.exit(1)
  }
  // Only when the newest review on the pull request is a clean one: a later findings review (even of the same head) wins.
  const base = verdict.lastReview?.findings === 0 ? verdict.lastReview.head : undefined
  if (clone && base) {
    const { git, tip, why } = openClone(repo, clone)
    const merged = git ? onlyCleanMergesOfMain({ git, base, head, main: tip }) : { ok: false, merges: 0, why }
    if (!merged.ok) console.error(`review-status: not accepted as clean merges of main: ${merged.why}`)
    if (merged.ok) {
      say(`#${pr}  clean  Claude reviewed ${base.slice(0, 9)} (clean); ${merged.merges} later commit(s) up to ${short} are clean merges of main`)
      process.exit(0)
    }
  }
  const earlier = verdict.reviewedHeads.length > 0 ? ` (reviewed earlier heads: ${[...new Set(verdict.reviewedHeads)].map((h) => h.slice(0, 9)).join(', ')})` : ''
  say(`#${pr}  not-run  no Claude review of ${short}${earlier}`)
  console.log('  Comment "claude review" on the pull request and wait for its verdict comment.')
  process.exit(1)
} catch (error) {
  console.error(`review-status: could not read the pull request: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`)
  process.exit(2)
}
