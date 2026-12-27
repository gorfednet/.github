import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { claudeReviewVerdict } from '../../scripts/lib/reviewVerdict.mjs'
import { baseMergesFrom, evaluateReview, FRESH_SESSION_LINE, headsReviewedFrom, parseReviewStatus, threeHeadStop, VERDICT_RE } from '../lib/gates.mjs'
import { FakeGitHub, HEAD, makePr, makeRunner, repoEntry, scenario } from './fakes.mjs'

// Rule 1.350's 3-head stop, enforced by ship-bot (plan row 1.373). Ops 446 reached 14 heads and 449 reached 13 while
// "no round 4" was written and waived (Fable root cause, 6 December 2026, cause 4).
const H1 = '1'.repeat(40)
const H2 = '2'.repeat(40)
const H3 = '3'.repeat(40)
const H4 = '4'.repeat(40)
const AUTHORS = ['gorfednet']
let clock = 0
const at = () => `2026-12-06T${String(10 + Math.floor(clock / 60)).padStart(2, '0')}:${String(clock++ % 60).padStart(2, '0')}:00Z`
const verdict = (head, findings, blocking = findings) => ({
  pr: 7,
  user: { login: 'github-actions[bot]' },
  created_at: at(),
  body: `Review done.\n<!-- claude-review head=${head} findings=${findings} blocking=${blocking} -->`,
})
const line = (body, login = 'gorfednet') => ({ pr: 7, user: { login }, created_at: at(), body })
const fresh = () => line(`${FRESH_SESSION_LINE}\n`)
const stoppedAtThird = () => [verdict(H1, 2), verdict(H2, 1), verdict(H3, 1)]

describe('threeHeadStop reads the count from the comments (plan row 1.373)', () => {
  it('under 3 reviewed heads nothing stops', () => {
    assert.equal(threeHeadStop([verdict(H1, 2), verdict(H2, 1)], H2, AUTHORS).state, null)
  })
  it('the third reviewed head is handed back to the gate; a later head stops when the third had a blocking finding', () => {
    const c = stoppedAtThird()
    assert.equal(threeHeadStop(c, H3, AUTHORS).state, 'atThird')
    assert.equal(threeHeadStop(c, H4, AUTHORS).state, 'stopped', 'a push past the third head (not yet reviewed)')
    assert.equal(threeHeadStop([...c, verdict(H4, 0)], H4, AUTHORS).state, 'stopped', 'a clean fourth head is still held')
  })
  it('the worst verdict on the third head counts: a forced clean re-review does not undo the stop', () => {
    const c = [...stoppedAtThird(), verdict(H3, 0)]
    assert.equal(threeHeadStop(c, H3, AUTHORS).third.worst.blocking, true)
    assert.equal(threeHeadStop([...c, verdict(H4, 0)], H4, AUTHORS).state, 'stopped')
  })
  it('a third head with only Lows stops later heads only on a Low-strict PR', () => {
    const c = [verdict(H1, 2), verdict(H2, 1), verdict(H3, 1, 0)]
    assert.equal(threeHeadStop(c, H4, AUTHORS).state, null, 'a merge of main after an answered Low on an ordinary PR')
    assert.equal(threeHeadStop(c, H4, AUTHORS, { strict: true }).state, 'stopped')
    assert.equal(threeHeadStop([verdict(H1, 2), verdict(H2, 1), verdict(H3, 0)], H4, AUTHORS, { strict: true }).state, null, 'clean third head')
  })
  it('a verdict line with no blocking count counts as blocking', () => {
    const old = { ...verdict(H3, 1), body: `<!-- claude-review head=${H3} findings=1 -->` }
    assert.equal(threeHeadStop([verdict(H1, 2), verdict(H2, 1), old], H4, AUTHORS).state, 'stopped')
  })
  it('a clean verdict with no blocking count is never blocking, alone or beside a Low-only one', () => {
    const bare = (head, findings) => ({ ...verdict(head, findings), body: `<!-- claude-review head=${head} findings=${findings} -->` })
    const c = [verdict(H1, 2), verdict(H2, 1), bare(H3, 0)]
    assert.equal(threeHeadStop(c, H3, AUTHORS).third.worst.blocking, false)
    assert.equal(threeHeadStop(c, H4, AUTHORS).state, null)
    assert.equal(threeHeadStop([...c, verdict(H3, 1, 0)], H4, AUTHORS).state, null, 'clean bare verdict plus a Low-only one')
  })
  it('repeat reviews of one head are one head', () => {
    assert.equal(threeHeadStop([verdict(H1, 2), verdict(H1, 1), verdict(H2, 1), verdict(H2, 1)], H2, AUTHORS).heads, 2)
  })
  it('comments are ordered by time, not by the order GitHub lists them', () => {
    const c = [...stoppedAtThird(), fresh(), verdict(HEAD, 0)]
    assert.equal(threeHeadStop([...c].reverse(), HEAD, AUTHORS).state, null)
    assert.equal(threeHeadStop([c[4], c[0], c[3], c[1], c[2]], HEAD, AUTHORS).state, null)
  })
  it('a fresh-session comment restarts the count, but only a head reviewed after it releases the hold', () => {
    const c = [...stoppedAtThird(), fresh()]
    assert.equal(threeHeadStop(c, H3, AUTHORS).state, 'waiting')
    assert.equal(threeHeadStop(c, HEAD, AUTHORS).state, 'waiting')
    // A forced re-review of an old head after the comment is not a fresh head.
    assert.equal(threeHeadStop([...c, verdict(H3, 0)], H3, AUTHORS).state, 'waiting')
    assert.equal(threeHeadStop([...c, verdict(HEAD, 0)], HEAD, AUTHORS).state, null)
  })
  it('a fresh-session comment posted before the count stopped is ignored', () => {
    const c = [verdict(H1, 2), verdict(H2, 1), fresh(), verdict(H3, 1), fresh(), verdict(H4, 1)]
    assert.equal(threeHeadStop(c.slice(0, 4), H3, AUTHORS).state, 'atThird')
    // The second comment comes after the stop at H3, so H4 starts the new count.
    assert.equal(threeHeadStop(c, H4, AUTHORS).state, null)
    assert.equal(threeHeadStop(c, H4, AUTHORS).heads, 1)
  })
  it('only a whole comment that is the line, from an allowlisted login, counts', () => {
    const base = stoppedAtThird()
    for (const c of [line(FRESH_SESSION_LINE, 'someone-else'), line(`note: ${FRESH_SESSION_LINE} soon`), line('3-head stop'), line(`Desk will comment:\n\n    ${FRESH_SESSION_LINE}\n`), line(`\`\`\`\n${FRESH_SESSION_LINE}\n\`\`\``)]) {
      assert.equal(threeHeadStop([...base, c, verdict(HEAD, 0)], HEAD, AUTHORS).state, 'stopped', c.body)
    }
  })
  it('a verdict marker pasted by a person is not a review', () => {
    const fake = { ...verdict(H3, 1), user: { login: 'gorfednet' } }
    assert.equal(threeHeadStop([verdict(H1, 2), verdict(H2, 1), fake], HEAD, AUTHORS).state, null)
  })
  it('the fresh count stops again at its own third head', () => {
    const c = [...stoppedAtThird(), fresh(), verdict(H4, 1), verdict('5'.repeat(40), 1), verdict('6'.repeat(40), 1)]
    assert.equal(threeHeadStop(c, HEAD, AUTHORS).state, 'stopped')
  })
  it('reads the verdict line exactly as review-status does (the two copies of the marker are pinned together)', () => {
    for (const body of [`<!-- claude-review head=${H3} findings=2 blocking=1 -->`, `<!--claude-review head=${H3} findings=0-->`, `<!-- claude-review head=${H3.slice(0, 39)} findings=1 -->`, `<!-- claude-review head=${H3} findings=x -->`]) {
      const ours = VERDICT_RE.exec(body)
      const theirs = claudeReviewVerdict([{ user: { login: 'github-actions[bot]' }, body, created_at: 'x' }], H3)
      assert.equal(Boolean(ours), theirs.state !== 'not-run', body)
      if (ours) assert.equal(Number(ours[2]), theirs.findings, body)
    }
  })
  it("reads the head count from review-status's line, or null when it doesn't tell", () => {
    assert.equal(headsReviewedFrom({ state: 'findings', detail: 'Claude reviewed aaaaaaaaa (round 3 of 4): 1 finding(s)' }), 3)
    assert.equal(headsReviewedFrom({ state: 'not-run', detail: 'no Claude review of aaaaaaaaa (reviewed earlier heads: 111111111, 222222222)' }), 2)
    assert.equal(headsReviewedFrom({ state: 'not-run', detail: 'no Claude review of aaaaaaaaa' }), 0)
    assert.equal(headsReviewedFrom({ state: 'clean', detail: 'Claude reviewed bbbbbbbbb (clean); 1 later commit(s) up to aaaaaaaaa are clean merges of main' }), null)
  })
})

// Plan row 1.662: a plan pull request was stopped on 23 December 2026 with one real finding, because reviewed merges of its base counted.
const M1 = 'a1'.repeat(20)
const M2 = 'a2'.repeat(20)
describe("a clean merge of the base doesn't count as a head (plan row 1.662)", () => {
  const stop = (comments, sha, merged = [M1, M2], opts = {}) => threeHeadStop(comments, sha, AUTHORS, { baseMerges: new Set(merged), ...opts })
  it('new work, merge, merge, new work is two heads and not stopped; with the merges unnamed it is', () => {
    const c = [verdict(H1, 2), verdict(M1, 1), verdict(M2, 1), verdict(H2, 1)]
    const r = stop(c, H2)
    assert.deepEqual([r.state, r.heads, r.merges, r.distinct], [null, 2, 2, 4])
    assert.equal(stop(c, H2, []).state, 'stopped', 'every head counts when review-status names none')
  })
  it('three heads of new work stop, whatever merges sit between them', () => {
    assert.equal(stop([...stoppedAtThird()], H4).state, 'stopped')
    const c = [verdict(H1, 1), verdict(M1, 0), verdict(H2, 0), verdict(M2, 0), verdict(H3, 1)]
    assert.equal(stop(c, H3).state, 'atThird')
    assert.equal(stop(c, H3).third.head, H3)
    assert.equal(stop([...c, verdict(H4, 0)], H4).state, 'stopped')
  })
  it('a merge review-status does not name (hand-resolved, or can\'t be told) counts, beside one it names', () => {
    const c = [verdict(H1, 1), verdict(M1, 1), verdict(M2, 1), verdict(H2, 1)]
    assert.equal(stop(c, H2, [M1]).heads, 3)
    assert.equal(stop(c, H2, [M1]).state, 'atThird')
  })
  it('a blocking finding on a merge of the third head stops the pull request, on that merge and on any later head', () => {
    const c = [verdict(H1, 1), verdict(H2, 1), verdict(H3, 0), verdict(M1, 1)]
    const r = stop(c, M1)
    assert.equal(r.state, 'stopped')
    assert.equal(r.third.worst.blocking, true)
    assert.equal(stop(c, H3).state, 'stopped', 'back on the third head')
    assert.equal(stop(c, H4).state, 'stopped')
    assert.equal(stop([...c, verdict(M2, 0)], M2).state, 'stopped', 'a clean merge on top does not lift it')
  })
  it("a clean merge doesn't lift the third head's own finding, a Low on a Low-strict PR included", () => {
    assert.equal(stop([...stoppedAtThird(), verdict(M1, 0)], M1).state, 'stopped')
    const low = [verdict(H1, 1), verdict(H2, 1), verdict(H3, 1, 0), verdict(M1, 0)]
    assert.equal(stop(low, M1, [M1], { strict: true }).state, 'stopped')
    assert.equal(stop(low, M1).state, null, 'an ordinary PR: the merge head has its own gate')
  })
  it("a Low on a merge of a clean third head is that merge's own gate's, Low-strict or not: a base that moves again is no stop", () => {
    const c = [verdict(H1, 1), verdict(H2, 1), verdict(H3, 0), verdict(M1, 1, 0)]
    for (const strict of [true, false]) {
      assert.equal(stop(c, M1, [M1], { strict }).state, null)
      assert.equal(stop([...c, verdict(M2, 0)], M2, [M1, M2], { strict }).state, null)
      assert.equal(stop(c, H4, [M1], { strict }).state, null)
    }
  })
  it('says when nobody judged the merges and leaving them out could stop what the full count does not', () => {
    const c = [verdict(H1, 1), verdict(M1, 0), verdict(H2, 0), verdict(H3, 1)]
    assert.equal(stop(c, H3).state, 'atThird')
    const unjudged = threeHeadStop(c, H3, AUTHORS)
    assert.deepEqual([unjudged.state, unjudged.unsure], [null, true])
    assert.equal(stop(c, H3, []).unsure, false, 'judged, none found')
    // The line counts here only because nobody judged M1: with M1 left out it is early, and H3 is the third head.
    const line = [verdict(H1, 1), verdict(M1, 1), verdict(H2, 1), fresh(), verdict(H3, 1)]
    assert.equal(stop(line, H3).state, 'atThird')
    const across = threeHeadStop(line, H3, AUTHORS)
    assert.deepEqual([across.state, across.heads, across.unsure], [null, 1, true])
    // A later verdict on a head from the count before the line still says so.
    const later = [verdict(H1, 1), verdict(M1, 1), verdict(H2, 1), fresh(), verdict(H3, 0)]
    assert.equal(threeHeadStop([verdict(H1, 1), verdict(H2, 0), verdict(H3, 0), verdict(H3, 1)], H4, AUTHORS).unsure, true, 'the worst of all its reviews')
    assert.equal(threeHeadStop(later, H3, AUTHORS).unsure, true)
    assert.equal(threeHeadStop([verdict(H1, 1), verdict(M1, 1), verdict(H2, 0), verdict(H3, 0)], H3, AUTHORS).unsure, false, 'nothing from the third head on holds it')
  })
  it('the first head after a fresh-session line counts even when it only merges the base, so it releases the hold', () => {
    const c = [...stoppedAtThird(), fresh(), verdict(M1, 0), verdict(M2, 0)]
    assert.deepEqual([stop(c, M2).state, stop(c, M2).heads, stop(c, M2).merges], [null, 1, 1])
  })
  it('a fresh-session line posted while only the full count is stopped is early, and ignored', () => {
    const c = [verdict(H1, 1), verdict(M1, 1), verdict(H2, 1), fresh()]
    assert.deepEqual([stop(c, H2).state, stop(c, H2).heads], [null, 2])
    assert.equal(stop([...c, verdict(H3, 1)], H3).state, 'atThird')
  })
  it('a fresh-session line closes a stop that a merge of the third head, or the count without the merges, made', () => {
    assert.equal(stop([verdict(H1, 1), verdict(H2, 1), verdict(H3, 0), verdict(M1, 1), fresh()], M1).state, 'waiting')
    assert.equal(stop([verdict(H1, 1), verdict(M1, 0), verdict(H2, 0), verdict(H3, 1), fresh()], H3).state, 'waiting')
  })
  it('reads the base-merges line whole or not at all', () => {
    const first = '#7  findings  Claude reviewed aaaaaaaaa (round 4 of 4): 1 finding(s) [blocking=1 verdicts=1 headBlocking=1]'
    assert.deepEqual([...baseMergesFrom(`${first}\n  base-merges: ${M1} ${M2}\n  Read the inline\n`)], [M1, M2])
    for (const bad of ['', `  base-merges: ${M1.slice(0, 9)}`, `  base-merges: ${M1} ?`, `  base-merges: ${M1},${M2}`, '  base-merges: ', `x base-merges: ${M1}`, `  base-merges: none ${M1}`, `  base-merges: ${M1}\n  base-merges: ${M2}`]) {
      assert.equal(baseMergesFrom(`${first}\n${bad}\n`), null, bad)
    }
    assert.equal(baseMergesFrom(undefined), null)
    assert.equal(baseMergesFrom(`${first}\n  base-merges: none\n`).size, 0, 'judged, and none')
    // A ship-bot from before the line reads the verdict as before.
    const parse = (out) => parseReviewStatus({ code: 1, stdout: out }, 7)
    assert.deepEqual(parse(`${first}\n  base-merges: ${M1}\n`), parse(`${first}\n`))
  })
})

const merges = (gh) => gh.writes.filter((w) => w.name === 'mergePull')
const reviewStatus = (stdout, code) => (cmd) => (cmd.args?.[0]?.endsWith('/review-status.mjs') ? { code, stdout } : undefined)
// An answered Medium on an ordinary path: before row 1.373 a reply let it merge at any round.
const answeredMedium = {
  isResolved: false,
  author: 'github-actions',
  path: 'docs/x.mjs',
  url: 'u',
  body: 'Medium: the lock is read before it is taken',
  comments: [{ author: 'github-actions', createdAt: '2026-12-06T09:00:00Z', commit: HEAD }, { author: 'gorfednet', createdAt: '2026-12-06T09:30:00Z' }],
}
const run = async ({ comments, stdout, code, threads = [answeredMedium], labels }) => {
  const pulls = labels ? { pulls: [makePr({ labels: labels.map((name) => ({ name })) })] } : {}
  const gh = new FakeGitHub({ comments, threads, files: ['docs/x.mjs'], ...pulls })
  const { envFiles, setup, deploy, ...row } = repoEntry({ claudeReview: true, mode: 'merge-only', reason: 'r' })
  const s = scenario({ repos: [row], github: gh, runner: makeRunner({ handle: reviewStatus(stdout, code) }) })
  await s.run()
  return { gh, s }
}
const FINDINGS_R3 = '#7  findings  Claude reviewed aaaaaaaaa (round 3 of 4): 1 finding(s) [blocking=1 verdicts=1 headBlocking=1]\n'
const CLEAN_R4 = '#7  clean  Claude reviewed aaaaaaaaa (round 4 of 4): no findings [blocking=0 verdicts=1 headBlocking=0]\n'
const commentReads = (gh) => gh.calls.filter((c) => c.name === 'listIssueComments').length

describe('ship-bot holds a PR at the 3-head stop and releases it on a fresh session (plan row 1.373)', () => {
  it('round 2 with an answered Medium still merges by reply, and the comments are not read for the stop', async () => {
    const { gh, s } = await run({
      comments: [verdict(H1, 2), verdict(HEAD, 1)],
      stdout: '#7  findings  Claude reviewed aaaaaaaaa (round 2 of 4): 1 finding(s) [blocking=1 verdicts=1 headBlocking=1]\n',
      code: 1,
    })
    assert.equal(merges(gh).length, 1, s.logs.join('\n'))
    const round3 = await run({ comments: [verdict(H1, 2), verdict(H2, 1), verdict(HEAD, 0)], stdout: '#7  clean  Claude reviewed aaaaaaaaa (round 3 of 4): no findings [blocking=0 verdicts=1 headBlocking=0]\n', code: 0, threads: [] })
    // The same pass at round 3 reads them once more than at round 2: the quota cost is only past 2 heads.
    assert.equal(commentReads(round3.gh), commentReads(gh) + 1)
  })
  it('a third reviewed head with a blocking finding is held, labelled or not, and the comment names the stop', async () => {
    const { gh, s } = await run({ comments: [verdict(H1, 2), verdict(H2, 1), verdict(HEAD, 1)], stdout: FINDINGS_R3, code: 1 })
    assert.equal(merges(gh).length, 0, s.logs.join('\n'))
    const posted = gh.commentsPosted().map((c) => c.body).join('\n')
    assert.match(posted, /3-head stop \(rule 1\.350\)/)
    assert.match(posted, /no label lifts it/)
    assert.ok(posted.includes(FRESH_SESSION_LINE), posted)
  })
  it('the stop takes needs-fix off: no continue-this-PR job keeps pushing', async () => {
    const { gh } = await run({ comments: [verdict(H1, 2), verdict(H2, 1), verdict(HEAD, 1)], stdout: FINDINGS_R3, code: 1, labels: ['ready-to-merge', 'needs-fix'] })
    assert.ok(gh.writes.some((w) => w.name === 'removeLabel' && w.label === 'needs-fix'))
    assert.ok(!gh.writes.some((w) => w.name === 'addLabels' && w.labels.includes('needs-fix')))
  })
  it('a third reviewed head with only Lows answered by reply on an ordinary PR merges', async () => {
    const low = { ...answeredMedium, body: 'Low: a stale comment' }
    const { gh, s } = await run({
      comments: [verdict(H1, 2), verdict(H2, 1), verdict(HEAD, 1, 0)],
      stdout: '#7  findings  Claude reviewed aaaaaaaaa (round 3 of 4): 1 finding(s) [blocking=0 verdicts=1 headBlocking=0]\n',
      code: 1,
      threads: [low],
    })
    assert.equal(merges(gh).length, 1, s.logs.join('\n'))
  })
  it('a forced clean re-review of a blocked third head does not lift the stop', async () => {
    const { gh, s } = await run({
      comments: [verdict(H1, 2), verdict(H2, 1), verdict(HEAD, 1), verdict(HEAD, 0)],
      stdout: '#7  clean  Claude reviewed aaaaaaaaa (round 3 of 4): no findings [blocking=0 verdicts=2 headBlocking=1]\n',
      code: 0,
      threads: [],
    })
    assert.equal(merges(gh).length, 0, s.logs.join('\n'))
    assert.match(gh.commentsPosted()[0].body, /3-head stop/)
  })
  it('a fourth head reviewed clean in the same count is still held', async () => {
    const { gh, s } = await run({ comments: [...stoppedAtThird(), verdict(HEAD, 0)], stdout: CLEAN_R4, code: 0, threads: [] })
    assert.equal(merges(gh).length, 0, s.logs.join('\n'))
    assert.match(gh.commentsPosted()[0].body, /3-head stop/)
  })
  it('a merge of main past a stopped third head (clean line, no round) is still held', async () => {
    const { gh } = await run({ comments: stoppedAtThird(), stdout: `#7  clean  Claude reviewed ${H3.slice(0, 9)} (clean); 1 later commit(s) up to aaaaaaaaa are clean merges of main\n`, code: 0, threads: [] })
    assert.equal(merges(gh).length, 0)
  })
  it('review-status counting 3 heads while the comments show fewer waits (the two readers disagree)', async () => {
    const { gh, s } = await run({ comments: [verdict(H1, 2), verdict(HEAD, 1)], stdout: FINDINGS_R3, code: 1 })
    assert.equal(merges(gh).length, 0)
    assert.match(s.logs.join('\n'), /3-head stop can't be read/)
  })
  it('after the fresh-session comment the hold stays until a new head is reviewed, then a clean one merges', async () => {
    const before = [...stoppedAtThird(), fresh()]
    const waiting = await run({
      comments: before,
      stdout: `#7  not-run  no Claude review of aaaaaaaaa (reviewed earlier heads: ${H1.slice(0, 9)}, ${H2.slice(0, 9)}, ${H3.slice(0, 9)})\n`,
      code: 1,
      threads: [],
    })
    assert.equal(merges(waiting.gh).length, 0, waiting.s.logs.join('\n'))
    assert.match(waiting.gh.commentsPosted()[0].body, /no head has been reviewed since it/)
    const released = await run({ comments: [...before, verdict(HEAD, 0)], stdout: `${CLEAN_R4}  base-merges: none\n`, code: 0, threads: [] })
    assert.equal(merges(released.gh).length, 1, released.s.logs.join('\n'))
  })
})

describe('ship-bot reads the base merges from review-status (plan row 1.662)', () => {
  const pattern = () => [verdict(H1, 2), verdict(M1, 1), verdict(M2, 1), verdict(HEAD, 1)]
  const out = (tail) => `#7  findings  Claude reviewed aaaaaaaaa (round 4 of 4): 1 finding(s) [blocking=1 verdicts=1 headBlocking=1]\n${tail}`
  it('new work, merge, merge, new work merges on its own gate; without the line (an older review-status) it is held', async () => {
    const named = await run({ comments: pattern(), stdout: out(`  base-merges: ${M1} ${M2}\n`), code: 1 })
    assert.equal(merges(named.gh).length, 1, named.s.logs.join('\n'))
    const older = await run({ comments: pattern(), stdout: out(''), code: 1 })
    assert.equal(merges(older.gh).length, 0)
    assert.match(older.gh.commentsPosted()[0].body, /3-head stop/)
  })
  it('a merge head with an unanswered blocking finding is held by its own gate, not the stop', async () => {
    const { gh } = await run({ comments: [verdict(H1, 2), verdict(H2, 1), verdict(HEAD, 1)], stdout: `${FINDINGS_R3}  base-merges: ${HEAD}\n`, code: 1, threads: [{ ...answeredMedium, comments: [answeredMedium.comments[0]] }] })
    assert.equal(merges(gh).length, 0)
    const posted = gh.commentsPosted().map((c) => c.body).join('\n')
    assert.match(posted, /have no answer yet/)
    assert.doesNotMatch(posted, /3-head stop/)
  })
  it('a merge of a clean third head with a blocking finding is stopped, answered or not, and the comment counts both', async () => {
    const { gh } = await run({ comments: [verdict(H1, 2), verdict(H2, 1), verdict(H3, 0), verdict(HEAD, 1)], stdout: out(`  base-merges: ${HEAD}\n`), code: 1 })
    assert.equal(merges(gh).length, 0)
    assert.match(gh.commentsPosted()[0].body, /3-head stop.*3 head\(s\) counted, 1 clean merge\(s\) of the base not counted/s)
  })
})

describe('evaluateReview at the stop, read directly (plan row 1.373)', () => {
  const ctxWith = ({ stdout, code, comments, threads = [] }) => ({
    clock: { now: () => new Date('2026-12-06T21:00:00Z') },
    config: { scripts: { reviewStatus: '/x/review-status.mjs' }, allowedAuthors: AUTHORS, gateTimeoutSeconds: 60, reviewGraceMinutes: 10 },
    github: { listReviewThreads: async () => structuredClone(threads), listIssueComments: async () => structuredClone(comments) },
    redactor: { apply: (x) => x },
    runner: { run: async () => ({ code, stdout }) },
    baseEnv: {},
    nodePath: 'node',
  })
  const keys = (r) => r.blocks.map((b) => b.key)
  it("a draft's unreviewed fresh head keeps the bot's review request while waiting", async () => {
    const ctx = ctxWith({ stdout: `#7  not-run  no Claude review of aaaaaaaaa (reviewed earlier heads: ${H1.slice(0, 9)}, ${H2.slice(0, 9)}, ${H3.slice(0, 9)})\n`, code: 1, comments: [...stoppedAtThird(), fresh()] })
    const r = await evaluateReview(ctx, { slug: 'gorfednet/site' }, { number: 7 }, HEAD, { headSince: new Date(0), memo: null, draft: true })
    assert.deepEqual(keys(r), ['draft-review-request'])
    // Without the fresh-session comment the same draft is stopped.
    const stopped = await evaluateReview(ctxWith({ stdout: `#7  not-run  no Claude review of aaaaaaaaa (reviewed earlier heads: ${H1.slice(0, 9)}, ${H2.slice(0, 9)}, ${H3.slice(0, 9)})\n`, code: 1, comments: stoppedAtThird() }), { slug: 'gorfednet/site' }, { number: 7 }, HEAD, { headSince: new Date(0), memo: null, draft: true })
    assert.deepEqual(keys(stopped), ['three-head-stop'])
  })
  const medium = { isResolved: true, author: 'github-actions', path: 'scripts/x.mjs', url: 'u', body: 'Medium: x', comments: [{ author: 'github-actions', createdAt: '2026-12-06T09:00:00Z', commit: H1 }] }
  const lowOnHead = (path, replied) => ({ isResolved: false, author: 'github-actions', path, url: 'u', body: 'Low: x', comments: [{ author: 'github-actions', createdAt: '2026-12-06T20:00:00Z', commit: HEAD }, ...(replied ? [{ author: 'gorfednet', createdAt: '2026-12-06T20:30:00Z' }] : [])] })
  const atThirdLow = { stdout: '#7  findings  Claude reviewed aaaaaaaaa (round 3 of 4): 1 finding(s) [blocking=0 verdicts=1 headBlocking=0]\n', code: 1, comments: [verdict(H1, 1), verdict(H2, 1), verdict(HEAD, 1, 0)] }
  const cp = { headSince: new Date(0), memo: null, controlPlane: async () => true }
  it('on a Low-strict control-plane PR an unanswered Markdown Low at the third head is not a stop (a reply lifts it); a code Low is', async () => {
    const prose = await evaluateReview(ctxWith({ ...atThirdLow, threads: [medium, lowOnHead('README.md', false)] }), { slug: 'gorfednet/ops' }, { number: 7 }, HEAD, cp)
    assert.deepEqual(keys(prose), ['review-not-clean'])
    const code = await evaluateReview(ctxWith({ ...atThirdLow, threads: [medium, lowOnHead('scripts/x.mjs', true)] }), { slug: 'gorfednet/ops' }, { number: 7 }, HEAD, cp)
    assert.deepEqual(keys(code), ['three-head-stop'])
  })
  it("a merge of the base on a Low-strict third head: its own code Low takes a push, no stop; the third head's own Low is a stop under a clean merge", async () => {
    const onMerge = [verdict(H1, 1), verdict(H2, 1), verdict(H3, 0), verdict(HEAD, 1, 0)]
    const line = `  base-merges: ${HEAD}\n`
    const own = await evaluateReview(ctxWith({ stdout: `#7  findings  Claude reviewed aaaaaaaaa (round 4 of 4): 1 finding(s) [blocking=0 verdicts=1 headBlocking=0]\n${line}`, code: 1, comments: onMerge, threads: [medium, lowOnHead('scripts/x.mjs', true)] }), { slug: 'gorfednet/ops' }, { number: 7 }, HEAD, cp)
    assert.deepEqual(keys(own), ['review-not-clean'])
    const under = await evaluateReview(ctxWith({ stdout: `${CLEAN_R4}${line}`, code: 0, comments: [verdict(H1, 1), verdict(H2, 1), verdict(H3, 1, 0), verdict(HEAD, 0)], threads: [medium] }), { slug: 'gorfednet/ops' }, { number: 7 }, HEAD, cp)
    assert.deepEqual(keys(under), ['three-head-stop'])
    const early = await evaluateReview(ctxWith({ stdout: `${CLEAN_R4}  base-merges: ${M1} ${M2}\n`, code: 0, comments: [verdict(H1, 1), verdict(M1, 1), verdict(M2, 1, 0), verdict(HEAD, 0)], threads: [medium] }), { slug: 'gorfednet/ops' }, { number: 7 }, HEAD, cp)
    assert.deepEqual(keys(early), [], 'the Low-strict count leaves the merges out too')
  })
  it("a clone that goes missing doesn't lift a stop: the pull request waits; with no clone configured every head counts, as before", async () => {
    const comments = [verdict(H1, 1), verdict(M1, 0), verdict(H2, 0), verdict(HEAD, 1)]
    const answered = { ...lowOnHead('docs/x.mjs', true), body: 'Medium: x' }
    const at = (tail, repo) => evaluateReview(ctxWith({ stdout: `#7  findings  Claude reviewed aaaaaaaaa (round 4 of 4): 1 finding(s) [blocking=1 verdicts=1 headBlocking=1]\n${tail}`, code: 1, comments, threads: [answered] }), { slug: 'gorfednet/site', ...repo }, { number: 7 }, HEAD, { headSince: new Date(0), memo: null })
    const cloned = { sourceDir: '/x/site' }
    assert.deepEqual(keys(await at(`  base-merges: ${M1}\n`, cloned)), ['three-head-stop'])
    assert.deepEqual(keys(await at('', cloned)), ['three-head-undetermined'])
    assert.deepEqual(keys(await at('  base-merges: none\n', cloned)), [])
    assert.deepEqual(keys(await at('', {})), [])
  })
  it('on a bot-readied PR in a deploying repo every Low at the third head is a stop', async () => {
    const r = await evaluateReview(ctxWith({ ...atThirdLow, threads: [lowOnHead('README.md', true)] }), { slug: 'gorfednet/site' }, { number: 7 }, HEAD, { headSince: new Date(0), memo: null, requireClean: true })
    assert.deepEqual(keys(r), ['three-head-stop'])
  })
})
