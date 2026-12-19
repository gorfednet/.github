// Plan row 1.493: a labelled pull request GitHub gives no mergeability answer for. Into ops desk-log, pushed every minute
// or two, GitHub's answer is often `null` / `unknown`, and ops 543 sat on it for 5 days while it conflicted with desk-log.
// The bot reads such a pull request again a bounded number of times in the pass, without the ETag cache, never merges
// without an answer, keeps a head whose last answer was a conflict marked conflicted, and after
// MERGEABILITY_STUCK_MINUTES says why it waits: a warning, one comment per head, and a needs-decision board row.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Board } from '../lib/board.mjs'
import { MERGEABILITY_GAP_MINUTES, MERGEABILITY_REREADS, MERGEABILITY_REREAD_MS, MERGEABILITY_STUCK_MINUTES } from '../lib/bot.mjs'
import { ReadCache } from '../lib/cache.mjs'
import { createGitHubClient } from '../lib/github.mjs'
import { FakeGitHub, HEAD, TOKEN, makePr, makeRunner, scenario } from './fakes.mjs'

const OPS = 'gorfednet/ops'
const opsRow = () => ({ slug: OPS, dir: 'ops', mode: 'merge-only', reason: 'host configuration', live: true, claudeReview: true, expectedChecks: ['test', 'trailers / trailers', 'wall-contract', 'root-suite'] })
const reviewRun = () => [{ name: 'review / review', status: 'completed', conclusion: 'success', started_at: '2026-10-09T11:00:00Z' }]
const deskPr = (overrides = {}) => makePr({ base: { ref: 'desk-log' }, head: { sha: HEAD, repo: { full_name: OPS } }, merge_commit_sha: 'e'.repeat(40), ...overrides })
const UNKNOWN = { mergeable: null, mergeable_state: 'unknown' }
const COMPUTED = { mergeable: true, mergeable_state: 'clean' }
const DIRTY = { mergeable: false, mergeable_state: 'dirty' }
const merges = (gh) => gh.writes.filter((w) => w.name === 'mergePull')
const reads = (gh) => gh.calls.filter((c) => c.name === 'getPull').length
const isStatus = (cmd) => cmd.args?.[0]?.endsWith('/review-status.mjs')
const findings = (cmd) => (isStatus(cmd) ? { code: 1, stdout: '#7  findings  Claude reviewed aaaaaaaaa: 1 Low finding(s)\n' } : undefined)
const unknownComments = (gh) => gh.commentsPosted().filter((w) => w.body.includes('ship-bot:mergeability-unknown:'))
const warnings = (s) => s.logs.filter((l) => /^warn .*no answer on whether it merges/.test(l))
/** A pass every 2 minutes, as launchd runs it. */
const PASS = 2

/** A desk-log pull request whose getPull answers come from `answers` in turn; the last one repeats. Records each read's options. */
function deskGitHub(answers, pr = deskPr(UNKNOWN)) {
  const gh = new FakeGitHub({ pulls: [pr], runs: reviewRun(), files: ['control/desk/log.md'] })
  // The docs-only test (row 1.471 part 6) reads GitHub's compare at the review gate: not docs, so the clean rule stands.
  gh.compareFileLists[`desk-log...${pr.head.sha}`] = ['control/desk/log.md']
  gh.onGetPull = (p, n) => Object.assign(p, answers[Math.min(n, answers.length) - 1])
  gh.readOptions = []
  const getPull = gh.getPull.bind(gh)
  gh.getPull = async (slug, n, opts) => {
    gh.readOptions.push(opts ?? null)
    return getPull(slug, n)
  }
  return gh
}
/** One pass with its own board; returns the pull request's row. */
async function pass(s, mode = 'live') {
  const board = new Board()
  await s.run(mode, { board })
  return board.snapshot([OPS]).rows.find((r) => r.number === 7)
}
/** Passes every PASS minutes until `minutes` have gone by since the first; returns the last row. */
async function passFor(s, minutes, mode = 'live') {
  let row = await pass(s, mode)
  for (let t = PASS; t <= minutes; t += PASS) {
    s.clock.advance(PASS)
    row = await pass(s, mode)
  }
  return row
}

describe('a labelled pull request with no mergeability answer', () => {
  it('is read again in the same pass, past the ETag cache, and merges once GitHub answers', async () => {
    const gh = deskGitHub([UNKNOWN, COMPUTED])
    const s = scenario({ repos: [opsRow()], github: gh })
    await s.run()
    assert.equal(merges(gh).length, 1)
    assert.deepEqual(s.slept, [MERGEABILITY_REREAD_MS])
    assert.deepEqual(gh.readOptions[1], { fresh: true }, 'the re-read skips the ETag cache')
  })

  it('reads at most MERGEABILITY_REREADS more times, then waits quietly: no merge, no gate, no write', async () => {
    const gh = deskGitHub([UNKNOWN])
    const s = scenario({ repos: [opsRow()], github: gh })
    const row = await pass(s)
    assert.equal(merges(gh).length, 0)
    assert.equal(gh.writes.length, 0)
    assert.equal(s.runner.calls.length, 0)
    assert.equal(reads(gh), 1 + MERGEABILITY_REREADS)
    assert.equal(s.slept.length, MERGEABILITY_REREADS)
    assert.equal(row.state, 'waiting')
  })

  it('fails closed on `mergeable: true` with state unknown into desk-log, however often it is read', async () => {
    const gh = deskGitHub([{ mergeable: true, mergeable_state: 'unknown' }])
    const s = scenario({ repos: [opsRow()], github: gh })
    await passFor(s, 10)
    assert.equal(merges(gh).length, 0)
  })

  it('does not re-read a pull request whose full read is ineligible (a hold), nor one with an answer', async () => {
    // Labelled in the list, held on the full read: the near miss of the list-level skip.
    const held = deskGitHub([{ ...UNKNOWN, labels: [{ name: 'ready-to-merge' }, { name: 'hold' }] }])
    const s1 = scenario({ repos: [opsRow()], github: held })
    await s1.run()
    assert.equal(reads(held), 1)
    assert.deepEqual(s1.slept, [])
    const answered = deskGitHub([COMPUTED])
    const s2 = scenario({ repos: [opsRow()], github: answered })
    await s2.run()
    assert.deepEqual(s2.slept, [])
  })

  it('re-reads before merging too: a push to desk-log during the gates no longer costs the pass', async () => {
    // Read 1 answered, gates pass, read 2 (right before the merge, fresh) unknown, read 3 answered.
    const gh = deskGitHub([COMPUTED, UNKNOWN, COMPUTED])
    const s = scenario({ repos: [opsRow()], github: gh })
    await s.run()
    assert.equal(merges(gh).length, 1)
    assert.deepEqual(gh.readOptions[1], { fresh: true }, 'the read before the merge skips the ETag cache')
  })

  it('a failed re-read keeps the last read: no merge, and the pass goes on', async () => {
    const gh = deskGitHub([UNKNOWN])
    const getPull = gh.getPull
    gh.getPull = async (slug, n, opts) => {
      if (opts?.fresh) throw new Error('GET /pulls/7: 502')
      return getPull(slug, n, opts)
    }
    const s = scenario({ repos: [opsRow()], github: gh })
    await s.run()
    assert.equal(merges(gh).length, 0)
    assert.ok(s.logs.some((l) => /a mergeability re-read failed, so the pass keeps the last read/.test(l)), s.logs.join('\n'))
    assert.ok(!s.logs.some((l) => /stopped on an unexpected error/.test(l)), s.logs.join('\n'))
  })

  it('waits quietly under the hour, then says why: a warning, one comment, a needs-decision row on every pass', async () => {
    const gh = deskGitHub([UNKNOWN])
    const s = scenario({ repos: [opsRow()], github: gh })
    let row = await passFor(s, MERGEABILITY_STUCK_MINUTES - PASS)
    assert.equal(gh.writes.length, 0, 'nothing said under the hour')
    assert.equal(row.state, 'waiting')

    s.clock.advance(PASS)
    row = await pass(s)
    assert.equal(merges(gh).length, 0, 'never merges without an answer')
    assert.equal(unknownComments(gh).length, 1)
    assert.match(unknownComments(gh)[0].body, /no answer on whether it merges into desk-log for 60 minutes.*git merge-tree --write-tree origin\/desk-log/s)
    assert.equal(warnings(s).length, 1)
    assert.equal(row.state, 'needs-decision')
    assert.match(row.reason, /no answer on whether it merges into desk-log/)

    s.clock.advance(PASS)
    row = await pass(s)
    assert.equal(unknownComments(gh).length, 1, 'one comment per head')
    assert.equal(warnings(s).length, 1, 'one warning per stuck stretch')
    assert.equal(row.state, 'needs-decision', 'the row keeps saying why on later passes')
  })

  it('counts unanswered re-reads before the merge toward the hour, and keeps that row a decision on later passes', async () => {
    // Every pass: the first read answers, the gates pass, every re-read before the merge is unknown.
    const gh = deskGitHub([COMPUTED])
    let first = 0
    gh.onGetPull = (p, n) => Object.assign(p, n === first + 1 ? COMPUTED : UNKNOWN)
    const s = scenario({ repos: [opsRow()], github: gh })
    let row
    for (let t = 0; t <= MERGEABILITY_STUCK_MINUTES + PASS; t += PASS) {
      if (t > 0) s.clock.advance(PASS)
      first = reads(gh)
      row = await pass(s)
      if (t === MERGEABILITY_STUCK_MINUTES - PASS) assert.equal(unknownComments(gh).length, 0, 'under the hour')
    }
    assert.equal(merges(gh).length, 0)
    assert.equal(unknownComments(gh).length, 1)
    assert.equal(row.state, 'needs-decision', 'not `ready`: the gates passed, the merge cannot happen')
  })

  it('a pass that ends on another gate clears the hour: unknown, then a review with findings, then unknown again', async () => {
    const gh = deskGitHub([UNKNOWN])
    const s = scenario({ repos: [opsRow()], github: gh, runner: makeRunner({ handle: findings }) })
    await passFor(s, 30)
    gh.onGetPull = (p) => Object.assign(p, COMPUTED)
    s.clock.advance(PASS)
    await s.run()
    assert.equal(merges(gh).length, 0)
    gh.onGetPull = (p) => Object.assign(p, UNKNOWN)
    s.clock.advance(PASS)
    await passFor(s, 40)
    assert.equal(unknownComments(gh).length, 0)
  })

  it('a head whose last answer was a conflict stays a conflicted row through unanswered passes (ops 543)', async () => {
    const gh = deskGitHub([DIRTY])
    const s = scenario({ repos: [opsRow()], github: gh, runner: makeRunner({ handle: findings }) })
    let row = await pass(s)
    assert.equal(row.conflicted, true)
    gh.onGetPull = (p) => Object.assign(p, UNKNOWN)
    s.clock.advance(PASS)
    row = await passFor(s, MERGEABILITY_STUCK_MINUTES + 10)
    assert.equal(row.state, 'needs-decision')
    assert.equal(row.conflicted, true, 'still conflicted between answers')
    assert.equal(unknownComments(gh).length, 0, 'the conflict is the reason, not a missing answer')
    // An answer that it merges (the pass then ends on the review's finding) clears the memory: unknown again is a plain wait.
    gh.onGetPull = (p) => Object.assign(p, COMPUTED)
    s.clock.advance(PASS)
    await s.run()
    gh.onGetPull = (p) => Object.assign(p, UNKNOWN)
    s.clock.advance(PASS)
    row = await pass(s)
    assert.equal(row.conflicted, undefined)
    assert.equal(row.state, 'waiting')
  })

  it('a gap longer than MERGEABILITY_GAP_MINUTES (a hold, a quota pause, the bot off) starts the hour again', async () => {
    const gh = deskGitHub([UNKNOWN])
    const s = scenario({ repos: [opsRow()], github: gh })
    await passFor(s, 30)
    s.clock.advance(MERGEABILITY_GAP_MINUTES + 1)
    await passFor(s, MERGEABILITY_STUCK_MINUTES - PASS)
    assert.equal(unknownComments(gh).length, 0, 'no notice with a false duration after the gap')
    s.clock.advance(PASS)
    await s.run()
    assert.equal(unknownComments(gh).length, 1)
    assert.match(unknownComments(gh)[0].body, /for 60 minutes/)
  })

  it('one slow pass (a 15-minute gate or deploy) inside the hour does not restart it', async () => {
    const gh = deskGitHub([UNKNOWN])
    const s = scenario({ repos: [opsRow()], github: gh })
    await passFor(s, 20)
    // The pass after a 16-minute one (passes run every PASS minutes, so the gap is even).
    s.clock.advance(16)
    await passFor(s, MERGEABILITY_STUCK_MINUTES - 20 - 16)
    assert.equal(unknownComments(gh).length, 1)
    assert.match(unknownComments(gh)[0].body, /for 60 minutes/)
  })

  it('a conflict found at the read before the merge is GitHub\'s last answer too', async () => {
    // Every pass: the first read answers clean, the gates pass, the read before the merge says it conflicts; then nothing answers.
    const gh = deskGitHub([COMPUTED])
    let first = 0
    gh.onGetPull = (p, n) => Object.assign(p, n === first + 1 ? COMPUTED : DIRTY)
    const s = scenario({ repos: [opsRow()], github: gh })
    first = reads(gh)
    let row = await pass(s)
    assert.equal(merges(gh).length, 0)
    assert.equal(row.conflicted, true, 'not `ready`: the late read conflicts')
    assert.equal(s.logs.filter((l) => /^warn .*conflicts with its base/.test(l)).length, 1)
    gh.onGetPull = (p) => Object.assign(p, UNKNOWN)
    s.clock.advance(PASS)
    row = await pass(s)
    assert.equal(row.conflicted, true)
  })

  it('near miss: a head once conflicted whose first read now answers clean is not called conflicted when the late read loses the answer', async () => {
    const gh = deskGitHub([DIRTY])
    const s = scenario({ repos: [opsRow()], github: gh })
    await pass(s)
    let first = 0
    gh.onGetPull = (p, n) => Object.assign(p, n === first + 1 ? COMPUTED : UNKNOWN)
    s.clock.advance(PASS)
    first = reads(gh)
    const row = await pass(s)
    assert.equal(row.conflicted, undefined)
    assert.ok(!s.logs.some((l) => /last answer for this head was that it conflicts/.test(l)), s.logs.join('\n'))
  })

  it('stops re-reading on a low quota, and merges nothing', async () => {
    const gh = deskGitHub([UNKNOWN, COMPUTED])
    // Low only once the first read is done: the floor is met between the read and its re-read.
    gh.lowQuota = () => (reads(gh) >= 1 ? { remaining: 150, resetAt: '2026-10-09T13:00:00Z', resource: 'core' } : null)
    const s = scenario({ repos: [opsRow()], github: gh })
    await s.run()
    assert.equal(merges(gh).length, 0)
    assert.equal(reads(gh), 1, 'the first read happened')
    assert.equal(gh.readOptions.filter((o) => o?.fresh).length, 0, 'no re-read past the quota floor')
  })

  it('a new head starts its own hour', async () => {
    const pr = deskPr(UNKNOWN)
    const gh = deskGitHub([UNKNOWN], pr)
    const s = scenario({ repos: [opsRow()], github: gh })
    await passFor(s, MERGEABILITY_STUCK_MINUTES - 10)
    pr.head = { sha: 'f'.repeat(40), repo: { full_name: OPS } }
    s.clock.advance(PASS)
    await passFor(s, 20)
    assert.equal(unknownComments(gh).length, 0)
  })

  it('a dry pass past the hour says it would comment, writes nothing and raises no warning', async () => {
    const gh = deskGitHub([UNKNOWN])
    const s = scenario({ repos: [opsRow()], github: gh })
    await passFor(s, MERGEABILITY_STUCK_MINUTES - PASS)
    s.clock.advance(PASS)
    const row = await pass(s, 'dry')
    assert.equal(gh.writes.length, 0)
    assert.equal(warnings(s).length, 0)
    assert.ok(s.logs.some((l) => /would comment: Ship bot is not merging/.test(l)), s.logs.join('\n'))
    assert.equal(row.state, 'needs-decision')
  })

  it('forgets a merged pull request: answering after the merge makes no state again', async () => {
    const gh = deskGitHub([UNKNOWN, COMPUTED])
    const s = scenario({ repos: [opsRow()], github: gh })
    await s.run()
    assert.equal(merges(gh).length, 1)
    assert.equal(s.state().data.prs[`${OPS}#7`], undefined)
  })
})

describe('the default branch', () => {
  // The fakes' default repository and pull request: main, green checks, a clean review.
  it('waits on `mergeable: null` after the re-reads', async () => {
    const gh = new FakeGitHub({ pulls: [makePr(UNKNOWN)] })
    const s = scenario({ github: gh })
    await s.run()
    assert.equal(merges(gh).length, 0)
    assert.equal(s.slept.length, MERGEABILITY_REREADS)
  })

  it('does not merge when the read right before the merge has no answer or a conflict (it used to go on to the merge call)', async () => {
    for (const late of [UNKNOWN, DIRTY]) {
      const gh = new FakeGitHub({ pulls: [makePr(COMPUTED)] })
      gh.onGetPull = (p, n) => Object.assign(p, n === 1 ? COMPUTED : late)
      const s = scenario({ github: gh })
      await s.run()
      assert.equal(merges(gh).length, 0, JSON.stringify(late))
      assert.ok(s.logs.some((l) => /changed while being checked/.test(l)), s.logs.join('\n'))
    }
  })

  it('control: the same pull request answered on every read merges', async () => {
    const gh = new FakeGitHub({ pulls: [makePr(COMPUTED)] })
    const s = scenario({ github: gh })
    await s.run()
    assert.equal(merges(gh).length, 1)
  })
})

describe('the real client', () => {
  it('sends If-None-Match on a cached pull request read, and not on a fresh one', async () => {
    const seen = []
    const fetchImpl = async (url, init) => {
      seen.push(init.headers['If-None-Match'] ?? null)
      return new Response(JSON.stringify({ number: 7, mergeable: null }), { status: 200, headers: { ETag: '"abc"' } })
    }
    const gh = createGitHubClient({ token: TOKEN, fetchImpl, cache: new ReadCache(null) })
    await gh.getPull(OPS, 7)
    await gh.getPull(OPS, 7)
    await gh.getPull(OPS, 7, { fresh: true })
    assert.deepEqual(seen, [null, '"abc"', null])
  })
})
