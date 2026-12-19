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
 *
 * Exit 0 only for `clean` (reviewed this head, no findings). Exit 1 for `findings` (read the
 * inline comments and triage them on the pull request) or `not-run` (comment "claude review" on
 * the pull request and wait). Exit 2 when GitHub cannot be read. This is the merge gate's review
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

try {
  const repo = repoFlag ?? gh(['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner']).trim()
  const head = gh(['api', `repos/${repo}/pulls/${pr}`, '--jq', '.head.sha']).trim()
  const comments = JSON.parse(gh(['api', '--paginate', '--slurp', `repos/${repo}/issues/${pr}/comments?per_page=100`])).flat()
  const verdict = claudeReviewVerdict(comments, head)
  const short = head.slice(0, 9)
  const rounds = `round ${verdict.round} of ${verdict.cap}`
  if (verdict.state === 'clean') {
    if (verdict.triageOnly) {
      console.log(`#${pr}  clean  Claude reviewed ${short} (${rounds}): ${verdict.findings} Low finding(s), triage by reply ${gateTokens(verdict)}  ${verdict.url ?? ''}`.trimEnd())
      console.log(`  Past the round cap only High or Medium forces a fix. Reply to each Low on the pull request with defer or decline (a Low-strict PR fixes every Low on code; a Low on a Markdown file is answered by a reply).`)
      process.exit(0)
    }
    console.log(`#${pr}  clean  Claude reviewed ${short} (${rounds}): no findings ${gateTokens(verdict)}  ${verdict.url ?? ''}`.trimEnd())
    process.exit(0)
  }
  if (verdict.state === 'findings') {
    console.log(`#${pr}  findings  Claude reviewed ${short} (${rounds}): ${verdict.findings} finding(s) ${gateTokens(verdict)}  ${verdict.url ?? ''}`.trimEnd())
    console.log('  Read the inline review comments and triage each on the pull request before merging.')
    process.exit(1)
  }
  const clone = arg('clone')
  // Only when the newest review on the pull request is a clean one: a later findings review (even of the same head) wins.
  const base = verdict.lastReview?.findings === 0 ? verdict.lastReview.head : undefined
  if (clone && base) {
    // main's tip comes from GitHub, never from the clone's own refs, and the clone must contain it.
    // Replace refs are off. A clone that lacks the tip or cannot be used reads not-run; a fetch or API read that fails reads exit 2 (retry).
    const git = (args) => execFileSync('git', ['--no-replace-objects', '-C', clone, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 })
    let merged = { ok: false, merges: 0, why: 'not judged' }
    let usable = true
    // A clone that is missing, not a repository or without an origin never clears: that is not-run, not a wait.
    try { git(['remote', 'get-url', 'origin']) } catch (e) { usable = false; merged.why = `the clone cannot be used (${String(e.message).split('\n')[0]})` }
    if (usable) try {
      const baseRef = gh(['api', `repos/${repo}/pulls/${pr}`, '--jq', '.base.ref']).trim()
      const mainTip = gh(['api', `repos/${repo}/branches/${baseRef}`, '--jq', '.commit.sha']).trim()
      // Bounded and retried (row 1.511): 2 attempts of 40 s stay inside ship-bot's 180 s gate timeout.
      execFileSync(GIT_NET, ['--no-replace-objects', '-C', clone, 'fetch', '-q', '--no-write-fetch-head', 'origin', mainTip, `refs/pull/${pr}/head`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: gitNetEnv({ bound: 40, tries: 2 }) })
      git(['cat-file', '-e', `${mainTip}^{commit}`])
      merged = onlyCleanMergesOfMain({ git, base, head, main: mainTip })
    } catch (e) {
      // Could not read or fetch (a network blip, a git lock) from a usable clone: exit 2, so the bot waits and a not-run is not cached for 10 minutes.
      console.error(`review-status: could not read main or fetch it into the clone: ${String(e.stderr || e.message).split('\n')[0]}`)
      process.exit(2)
    }
    if (!merged.ok) console.error(`review-status: not accepted as clean merges of main: ${merged.why}`)
    if (merged.ok) {
      console.log(`#${pr}  clean  Claude reviewed ${base.slice(0, 9)} (clean); ${merged.merges} later commit(s) up to ${short} are clean merges of main`)
      process.exit(0)
    }
  }
  const earlier = verdict.reviewedHeads.length > 0 ? ` (reviewed earlier heads: ${[...new Set(verdict.reviewedHeads)].map((h) => h.slice(0, 9)).join(', ')})` : ''
  console.log(`#${pr}  not-run  no Claude review of ${short}${earlier}`)
  console.log('  Comment "claude review" on the pull request and wait for its verdict comment.')
  process.exit(1)
} catch (error) {
  console.error(`review-status: could not read the pull request: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`)
  process.exit(2)
}
