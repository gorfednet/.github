import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { FRESH_SESSION_LINE, threeHeadStop } from '../lib/gates.mjs'
import { FakeGitHub, HEAD, makeRunner, repoEntry, scenario } from './fakes.mjs'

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
const fresh = () => line(`Starting the fresh session from the hand-written brief.\n${FRESH_SESSION_LINE}\n`)

describe('threeHeadStop reads the count from the comments (plan row 1.373)', () => {
  it('under 3 reviewed heads nothing stops', () => {
    assert.equal(threeHeadStop([verdict(H1, 2), verdict(H2, 1)], H2, AUTHORS).state, null)
  })
  it('the third reviewed head is handed back to the gate; a later head stops when the third had findings', () => {
    const c = [verdict(H1, 2), verdict(H2, 1), verdict(H3, 1)]
    assert.equal(threeHeadStop(c, H3, AUTHORS).state, 'atThird')
    assert.equal(threeHeadStop(c, H4, AUTHORS).state, 'stopped', 'a push past the third head (not yet reviewed)')
    assert.equal(threeHeadStop([...c, verdict(H4, 0)], H4, AUTHORS).state, 'stopped', 'a clean fourth head is still held')
  })
  it('a third head whose newest review is clean stops nothing after it', () => {
    const c = [verdict(H1, 2), verdict(H2, 1), verdict(H3, 1), verdict(H3, 0)]
    assert.equal(threeHeadStop(c, HEAD, AUTHORS).state, null)
  })
  it('repeat reviews of one head are one head', () => {
    assert.equal(threeHeadStop([verdict(H1, 2), verdict(H1, 1), verdict(H2, 1), verdict(H2, 1)], H2, AUTHORS).heads, 2)
  })
  it('a fresh-session line restarts the count, but only a head reviewed after it releases the hold', () => {
    const c = [verdict(H1, 2), verdict(H2, 1), verdict(H3, 1), fresh()]
    assert.equal(threeHeadStop(c, H3, AUTHORS).state, 'waiting')
    assert.equal(threeHeadStop(c, HEAD, AUTHORS).state, 'waiting')
    // A forced re-review of an old head after the line is not a fresh head.
    assert.equal(threeHeadStop([...c, verdict(H3, 0)], H3, AUTHORS).state, 'waiting')
    assert.equal(threeHeadStop([...c, verdict(HEAD, 0)], HEAD, AUTHORS).state, null)
  })
  it('only a whole line from an allowlisted login counts as the fresh-session line', () => {
    const base = [verdict(H1, 2), verdict(H2, 1), verdict(H3, 1)]
    for (const c of [line(FRESH_SESSION_LINE, 'someone-else'), line(`note: ${FRESH_SESSION_LINE} soon`), line('3-head stop')]) {
      assert.equal(threeHeadStop([...base, c, verdict(HEAD, 0)], HEAD, AUTHORS).state, 'stopped', c.body)
    }
  })
  it('a verdict marker pasted by a person is not a review', () => {
    const fake = { ...verdict(H3, 1), user: { login: 'gorfednet' } }
    assert.equal(threeHeadStop([verdict(H1, 2), verdict(H2, 1), fake], HEAD, AUTHORS).state, null)
  })
  it('the fresh count stops again at its own third head', () => {
    const c = [verdict(H1, 2), verdict(H2, 1), verdict(H3, 1), fresh(), verdict(H4, 1), verdict('5'.repeat(40), 1), verdict('6'.repeat(40), 1)]
    assert.equal(threeHeadStop(c, HEAD, AUTHORS).state, 'stopped')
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
const run = async ({ comments, stdout, code, threads = [answeredMedium] }) => {
  const gh = new FakeGitHub({ comments, threads, files: ['docs/x.mjs'] })
  const { envFiles, setup, deploy, ...row } = repoEntry({ claudeReview: true, mode: 'merge-only', reason: 'r' })
  const s = scenario({ repos: [row], github: gh, runner: makeRunner({ handle: reviewStatus(stdout, code) }) })
  await s.run()
  return { gh, s }
}
const FINDINGS_R3 = '#7  findings  Claude reviewed aaaaaaaaa (round 3 of 4): 1 finding(s) [blocking=1 verdicts=1 headBlocking=1]\n'

describe('ship-bot holds a PR at the 3-head stop and releases it on a fresh session (plan row 1.373)', () => {
  it('round 2 with an answered Medium still merges by reply: the stop starts at the third head', async () => {
    const { gh, s } = await run({
      comments: [verdict(H1, 2), verdict(HEAD, 1)],
      stdout: '#7  findings  Claude reviewed aaaaaaaaa (round 2 of 4): 1 finding(s) [blocking=1 verdicts=1 headBlocking=1]\n',
      code: 1,
    })
    assert.equal(merges(gh).length, 1, s.logs.join('\n'))
  })
  it('a third reviewed head with a blocking finding is held, labelled or not, and the comment names the stop', async () => {
    const { gh, s } = await run({ comments: [verdict(H1, 2), verdict(H2, 1), verdict(HEAD, 1)], stdout: FINDINGS_R3, code: 1 })
    assert.equal(merges(gh).length, 0, s.logs.join('\n'))
    const posted = gh.commentsPosted().map((c) => c.body).join('\n')
    assert.match(posted, /3-head stop \(rule 1\.350\)/)
    assert.match(posted, /no label lifts it/)
    assert.ok(posted.includes(FRESH_SESSION_LINE), posted)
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
  it('a fourth head reviewed clean in the same count is still held', async () => {
    const { gh, s } = await run({
      comments: [verdict(H1, 2), verdict(H2, 1), verdict(H3, 1), verdict(HEAD, 0)],
      stdout: '#7  clean  Claude reviewed aaaaaaaaa (round 4 of 4): no findings [blocking=0 verdicts=1 headBlocking=0]\n',
      code: 0,
      threads: [],
    })
    assert.equal(merges(gh).length, 0, s.logs.join('\n'))
    assert.match(gh.commentsPosted()[0].body, /3-head stop/)
  })
  it('after the fresh-session line the hold stays until a new head is reviewed, then a clean one merges', async () => {
    const before = [verdict(H1, 2), verdict(H2, 1), verdict(H3, 1), fresh()]
    const waiting = await run({
      comments: before,
      stdout: `#7  not-run  no Claude review of aaaaaaaaa (reviewed earlier heads: ${H1.slice(0, 9)}, ${H2.slice(0, 9)}, ${H3.slice(0, 9)})\n`,
      code: 1,
      threads: [],
    })
    assert.equal(merges(waiting.gh).length, 0, waiting.s.logs.join('\n'))
    assert.match(waiting.gh.commentsPosted()[0].body, /no head has been reviewed since the fresh-session line/)
    const released = await run({
      comments: [...before, verdict(HEAD, 0)],
      stdout: '#7  clean  Claude reviewed aaaaaaaaa (round 4 of 4): no findings [blocking=0 verdicts=1 headBlocking=0]\n',
      code: 0,
      threads: [],
    })
    assert.equal(merges(released.gh).length, 1, released.s.logs.join('\n'))
  })
  it('a clean head on round 1 merges with no stop', async () => {
    const { gh } = await run({
      comments: [verdict(HEAD, 0)],
      stdout: '#7  clean  Claude reviewed aaaaaaaaa (round 1 of 4): no findings [blocking=0 verdicts=1 headBlocking=0]\n',
      code: 0,
      threads: [],
    })
    assert.equal(merges(gh).length, 1)
  })
})
