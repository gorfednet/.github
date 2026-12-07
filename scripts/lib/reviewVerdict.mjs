/**
 * The Claude reviewer's verdict for one pull request head, read from its final comment
 * (`<!-- claude-review head=<sha> findings=<n> -->`, written by .github/workflows/claude-review.yml).
 *
 * Only a comment GitHub Actions posted counts (the workflow posts with the job's GITHUB_TOKEN), so
 * a person cannot mark a head clean by pasting the line. Only the current head counts: a review of
 * an earlier head says nothing about the code being merged.
 */
export const REVIEW_BOT_LOGIN = 'github-actions[bot]'
const MARKER = /<!--\s*claude-review\s+head=([0-9a-f]{40})\s+findings=(\d+)(?:\s+blocking=(\d+))?\s*-->/

/**
 * Backstop for a PR carried past round 4 (plan row 5.8: .github 148 took 10 rounds, 138 took 4); a
 * builder hands back at a 4th review and a Low never causes a push (shipping.md). From round 5 on, a round whose findings are all Low (`blocking=0`) reads
 * clean and its Lows are triaged by reply. `blocking` counts High and Medium inline comments; a
 * verdict line without it (an older review) never gets the relief.
 */
export const REVIEW_ROUND_CAP = 4

/**
 * @param {Array<{ body?: string | null, user?: { login?: string } | null, html_url?: string, created_at?: string }>} comments
 * @param {string} head
 * @returns {{ state: 'clean' | 'findings' | 'not-run', findings: number, round: number, cap: number, triageOnly: boolean, url: string | null, reviewedHeads: string[], lastReview: { head: string, findings: number, at: string } | null }}
 */
export function claudeReviewVerdict(comments, head) {
  let latest = null
  const reviewedHeads = []
  const stamps = []
  const heads = []
  const all = []
  // `blocking` of every verdict on this head, in order (null where a verdict line had none).
  const onHead = []
  for (const comment of comments) {
    if (comment?.user?.login !== REVIEW_BOT_LOGIN) continue
    const match = MARKER.exec(comment.body ?? '')
    if (!match) continue
    reviewedHeads.push(match[1])
    stamps.push(String(comment.created_at ?? ''))
    heads.push(match[1])
    all.push({ head: match[1], findings: Number(match[2]), at: String(comment.created_at ?? '') })
    if (match[1] !== head) continue
    onHead.push(match[3] === undefined ? null : Number(match[3]))
    if (!latest || String(comment.created_at ?? '') >= String(latest.created_at ?? '')) {
      latest = { ...comment, findings: Number(match[2]), blocking: match[3] === undefined ? null : Number(match[3]) }
    }
  }
  // The newest verdict on the pull request, whatever head it was for: only a clean one can stand in for an unreviewed merge of main.
  // Two verdicts in the same second: the one with findings is the newer.
  const lastReview = all.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : b.findings - a.findings))[0] ?? null
  if (!latest) return { state: 'not-run', findings: 0, round: 0, cap: REVIEW_ROUND_CAP, triageOnly: false, url: null, reviewedHeads, lastReview }
  // The round is the number of distinct heads reviewed up to this verdict, so repeat reviews of one head are one round.
  const at = String(latest.created_at ?? '')
  const round = new Set(heads.filter((_, i) => stamps[i] <= at)).size
  const triageOnly = latest.findings > 0 && latest.blocking === 0 && round > REVIEW_ROUND_CAP
  return {
    state: latest.findings === 0 || triageOnly ? 'clean' : 'findings',
    findings: latest.findings,
    round,
    cap: REVIEW_ROUND_CAP,
    triageOnly,
    url: latest.html_url ?? null,
    reviewedHeads,
    lastReview,
    blocking: latest.blocking,
    headVerdicts: onHead.length,
    headBlocking: onHead.some((b) => b === null) ? null : Math.max(...onHead),
  }
}

/**
 * The tokens review-status prints after a verdict on this head, for ship-bot's prose-Low gate (plan row 1.352):
 * `blocking` of the newest verdict, how many verdicts this head has, and the highest `blocking` across them
 * (`?` when a verdict line carried none). ship-bot reads them with one regex (lib/gates.mjs gateTokensOf); its test pins the two together.
 */
export function gateTokens(verdict) {
  const n = (v) => (v === null || v === undefined ? '?' : String(v))
  return `[blocking=${n(verdict.blocking)} verdicts=${n(verdict.headVerdicts)} headBlocking=${n(verdict.headBlocking)}]`
}
