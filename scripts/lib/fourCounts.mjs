/**
 * The four counts (plan row 1.169): what needs the owner, what is in review, what is ready but not merging, and
 * what is merged but not live. Each is a list of `{ repo, number, ageDays, reason }`.
 *
 * Derived only from ship-bot's `board.json` (open pull requests, as its last pass saw them), its `state.json`
 * (`lastDeployedSha`, `lastReleasedAt`) and the repository rows a status run already read (`mainSha`, `face`).
 * It makes no GitHub read. The board lives on the Mac, so only a `--local` run calls this; a run without a board
 * reports "not measured", never four empty lists.
 *
 * Owner-only plan rows are not read here: the plan of record is in a private repository and the board does not
 * carry it, so `planRowsRead` is false and the section says so.
 */

/** A first `## Next` line that names the owner. A line addressed to Desk first ("Desk: ...") is Desk's move. */
const OWNER = /\b(owner|michael)\b/i
const DESK_FIRST = /^\W*desk\b/i
/**
 * Reasons ship-bot logs for a pull request that is not its to merge: a draft it ignores, or an author, base or fork it refuses.
 * An unlabelled non-draft PR is logged `ignored (no ready-to-merge label)` first of all, whatever its review: that is the
 * ordinary state of a PR waiting for review, so it stays in the count. Dependency-bot PRs carry the `dependencies` label and are left out.
 */
const NOT_OURS = /^draft ignored\b|^ignored \((?!no ready-to-merge label)/i
const DAY = 86400000
const firstLine = (s) => String(s ?? '').split('\n')[0].trim().slice(0, 200)

const age = (iso, now) => {
  const t = Date.parse(iso)
  return Number.isFinite(t) ? Math.max(0, Math.floor((now - t) / DAY)) : null
}

/**
 * @param {{board: object|null, shipState: object|null, repos?: object[], now?: number}} input
 * @returns {{measured: false, why: string} | {measured: true, at: string, planRowsRead: false, needsOwner: object[], inReview: object[], ready: object[], mergedNotLive: object[]}}
 */
export function fourCounts({ board, shipState, repos = [], now = Date.now() }) {
  if (!board || !Array.isArray(board.rows)) return { measured: false, why: 'no ship-bot board on this host' }
  const name = (slug) => (repos.find((r) => r.slug === slug)?.redacted ? '(private)' : slug)
  const out = { measured: true, at: board.at ?? null, planRowsRead: false, needsOwner: [], inReview: [], ready: [], mergedNotLive: [] }
  const entry = (r, reason) => ({ repo: name(r.repository), number: r.number, ageDays: age(r.since, now), reason })
  for (const r of board.rows) {
    if (r.state === 'merged') continue
    const labels = r.labels ?? []
    const next = String(r.next ?? '')
    const why = firstLine(r.reason)
    if (OWNER.test(next) && !DESK_FIRST.test(next)) {
      out.needsOwner.push(entry(r, firstLine(next)))
    } else if (labels.includes('ready-to-merge') || r.state === 'ready') {
      // Labelled, or every gate passed, and it has not merged: the reason says what it waits on.
      out.ready.push(entry(r, labels.includes('hold') ? `hold label: ${why}` : why || 'gates pass, not merged yet'))
    } else if (r.state !== 'held' && r.state !== 'in-progress' && !NOT_OURS.test(why) && !labels.includes('dependencies')) {
      // Unlabelled, not held, not a session's own draft, and not a pull request the bot ignores: no review yet, or findings open.
      if (r.review !== 'clean') out.inReview.push(entry(r, r.review === null && r.checks === null ? why : `review ${r.review ?? 'not read'}, checks ${r.checks ?? 'not read'}: ${why}`))
    }
  }
  const ageSort = (a, b) => (b.ageDays ?? -1) - (a.ageDays ?? -1)
  for (const k of ['needsOwner', 'inReview', 'ready']) out[k].sort(ageSort)
  const state = shipState?.repos ?? {}
  for (const row of repos) {
    if (row.unavailable) continue
    const s = state[row.slug]
    const deployed = s?.lastDeployedSha
    if (deployed && typeof row.mainSha === 'string' && row.mainSha !== deployed) {
      out.mergedNotLive.push({ repo: name(row.slug), number: null, ageDays: null, reason: `main ${row.mainSha.slice(0, 7)} differs from the last deployed ${deployed.slice(0, 7)}` })
    } else if (!deployed && s?.lastReleasedAt && !row.face?.unread && Number.isInteger(row.face?.unreleasedDays) && row.face.unreleasedDays > 0) {
      // A tag repository with no deploy on record: merged work since its last release. A recorded deploy decides it above, so a hand deploy that made no release is never listed.
      out.mergedNotLive.push({ repo: name(row.slug), number: null, ageDays: row.face.unreleasedDays, reason: `merged work since ${row.face.release}` })
    }
  }
  out.mergedNotLive.sort(ageSort)
  return out
}
