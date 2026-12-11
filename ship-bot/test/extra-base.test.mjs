// Plan row 1.431: ship-bot merges a pull request into ops `desk-log`, and into no other base but a repository's default branch.
// Same gates as main (label, no hold, every check green, closing keywords), a clean review of the head (every finding answered
// is not enough), the Desk brief's size budget the ops pre-merge-commit hook checks, a merge commit pinned to the head, no deploy.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { EXTRA_BASES, extraBase, ineligibleReason, unmergeableReason } from '../lib/gates.mjs'
import { FakeGitHub, HEAD, MERGE, greenRuns, makePr, makeRunner, repoEntry, scenario } from './fakes.mjs'

const OPS = 'gorfednet/ops'
const BRIEF = 'control/desk/brief.md'
const BUDGET = 'control/claude-home/size-budget.json'
const TEST_MERGE = 'e'.repeat(40)

const opsRow = (overrides = {}) => ({ slug: OPS, dir: 'ops', mode: 'merge-only', reason: 'host configuration', live: true, claudeReview: true, expectedChecks: ['wall-contract'], ...overrides })
const deskPr = (overrides = {}) => makePr({ base: { ref: 'desk-log' }, head: { sha: HEAD, repo: { full_name: OPS } }, merge_commit_sha: TEST_MERGE, ...overrides })
const merges = (gh) => gh.writes.filter((w) => w.name === 'mergePull')
const bodies = (gh) => gh.commentsPosted().map((w) => w.body)
const isStatus = (cmd) => cmd.args?.[0]?.endsWith('/review-status.mjs')
const findings = (cmd) => (isStatus(cmd) ? { code: 1, stdout: '#7  findings  Claude reviewed aaaaaaaaa: 1 Low finding(s)\n' } : undefined)

/** File texts by `path@ref`; a missing key is a missing file. */
const files = (map) => (ref) => map[ref] ?? null
function opsGitHub({ pr = deskPr(), runs = [], changed = ['control/desk/log.md'], texts = {}, threads = [] } = {}) {
  const gh = new FakeGitHub({ pulls: [pr], runs, files: changed, threads })
  gh.getFileText = async function (slug, path, ref) {
    this.log('getFileText', slug, path, ref)
    const t = texts[`${path}@${ref}`]
    if (t instanceof Error) throw t
    return t ?? null
  }
  return gh
}
const budget = (n) => JSON.stringify({ loadedBytes: 51500, deskBriefBytes: n })

describe('extraBase: only ops desk-log', () => {
  it('names ops desk-log and nothing else', () => {
    assert.deepEqual(Object.keys(EXTRA_BASES), [OPS])
    assert.deepEqual(Object.keys(EXTRA_BASES[OPS]), ['desk-log'])
    assert.ok(extraBase(OPS, 'desk-log'))
    assert.ok(extraBase('GorfedNet/Ops', 'desk-log'), 'GitHub slugs are case-blind')
  })
  for (const [slug, ref] of [
    [OPS, 'Desk-log'],
    [OPS, 'desk-log/x'],
    [OPS, 'status'],
    [OPS, 'constructor'],
    [OPS, '__proto__'],
    [OPS, undefined],
    ['gorfednet/site', 'desk-log'],
    ['gorfednet/.github', 'desk-log'],
    [undefined, 'desk-log'],
  ]) {
    it(`refuses ${slug} ${ref}`, () => assert.equal(extraBase(slug, ref), null))
  }
  it('is frozen: no code path can add a base at run time', () => {
    assert.ok(Object.isFrozen(EXTRA_BASES) && Object.isFrozen(EXTRA_BASES[OPS]) && Object.isFrozen(EXTRA_BASES[OPS]['desk-log']))
  })
  it('ineligibleReason passes ops desk-log and still refuses any other non-default base', () => {
    const repo = { slug: OPS }
    assert.equal(ineligibleReason(deskPr(), repo, 'main', ['gorfednet']), null)
    assert.match(ineligibleReason(deskPr({ base: { ref: 'status' } }), repo, 'main', ['gorfednet']), /not the default branch/)
    assert.match(ineligibleReason(makePr({ base: { ref: 'desk-log' } }), { slug: 'gorfednet/site' }, 'main', ['gorfednet']), /not the default branch/)
    assert.match(ineligibleReason(deskPr(), repo, undefined, ['gorfednet']), /default branch/)
  })
  it('unmergeableReason waits on state unknown into desk-log only', () => {
    assert.match(unmergeableReason(deskPr({ mergeable: true, mergeable_state: 'unknown' }), OPS), /not computed/)
    assert.equal(unmergeableReason(makePr({ mergeable: true, mergeable_state: 'unknown' }), OPS), null, 'main keeps its old reading')
  })
})

describe('a pull request into ops desk-log', () => {
  it('merges with a merge commit pinned to the head, expects no check, deploys and advances nothing', async () => {
    const gh = opsGitHub()
    const s = scenario({ repos: [opsRow()], github: gh })
    await s.run()
    assert.deepEqual(merges(gh), [{ name: 'mergePull', slug: OPS, n: 7, sha: HEAD }])
    const started = s.runner.ofKind('gate').find((c) => c.args[0].endsWith('assert-checks-started.mjs'))
    assert.deepEqual(started.args.slice(1), ['--pr', '7', '--repo', OPS, '--min-runs', '0'], 'wall-contract runs on main only, so desk-log expects no check')
    assert.deepEqual(s.runner.ofKind('workspace'), [], 'tools-main follows main, which did not move')
    assert.equal(s.runner.ofKind('deploy').length, 0)
    assert.match(bodies(gh).at(-1), /^Merged into `desk-log` as bbbbbbb; nothing deploys from `desk-log`\.\n/)
    assert.ok(!gh.calls.some((c) => c.name === 'getFileText'), 'no brief change, no budget read')
  })

  it('control: a merge into ops main still advances tools-main (the desk-log test above is not vacuous)', async () => {
    const gh = opsGitHub({ pr: deskPr({ base: { ref: 'main' } }), runs: greenRuns(['wall-contract']) })
    const s = scenario({ repos: [opsRow()], github: gh })
    await s.run()
    assert.equal(merges(gh).length, 1)
    assert.ok(s.runner.ofKind('workspace').length > 0)
  })

  it('is not merged into any other ops branch, nor into desk-log of another repository', async () => {
    for (const [repo, pr] of [
      [opsRow(), deskPr({ base: { ref: 'status' } })],
      [repoEntry({ claudeReview: true }), makePr({ base: { ref: 'desk-log' } })],
    ]) {
      const gh = new FakeGitHub({ pulls: [pr], runs: greenRuns(repo.expectedChecks) })
      const s = scenario({ repos: [repo], github: gh })
      await s.run()
      assert.equal(gh.writes.length, 0)
      assert.equal(s.runner.calls.length, 0)
    }
  })

  for (const [name, runs] of [
    ['a red check', [{ name: 'review / review', status: 'completed', conclusion: 'failure', started_at: '2026-10-09T12:00:00Z' }]],
    ['a pending check', [{ name: 'review / review', status: 'in_progress', conclusion: null, started_at: '2026-10-09T12:00:00Z' }]],
  ]) {
    it(`is not merged with ${name} on the head`, async () => {
      const gh = opsGitHub({ runs })
      const s = scenario({ repos: [opsRow()], github: gh })
      await s.run()
      assert.equal(merges(gh).length, 0)
    })
  }

  it('is not merged on findings even when every thread is answered: triage is not enough', async () => {
    const thread = { isResolved: true, author: 'github-actions', path: 'control/desk/log.md', url: 'u1', comments: [{ author: 'github-actions', createdAt: '2026-10-09T10:00:00Z' }, { author: 'gorfednet', createdAt: '2026-10-09T10:30:00Z' }] }
    const gh = opsGitHub({ threads: [thread] })
    const s = scenario({ repos: [opsRow()], github: gh, runner: makeRunner({ handle: findings }) })
    await s.run()
    assert.equal(merges(gh).length, 0)
    assert.match(bodies(gh)[0], /It merges into desk-log, where only a clean review of the head lets the bot merge/)
    assert.match(bodies(gh)[0], /A reply or resolving a thread does not lift this/)
  })

  it('control: the same answered findings into ops main merge (triage counts there)', async () => {
    const thread = { isResolved: true, author: 'github-actions', path: 'control/desk/log.md', url: 'u1' }
    const gh = opsGitHub({ pr: deskPr({ base: { ref: 'main' } }), runs: greenRuns(['wall-contract']), threads: [thread] })
    const s = scenario({ repos: [opsRow()], github: gh, runner: makeRunner({ handle: findings }) })
    await s.run()
    assert.equal(merges(gh).length, 1)
  })

  it('waits, with no gate and no write, while GitHub reads its merge state as unknown, then merges once it is known', async () => {
    const pr = deskPr({ mergeable: true, mergeable_state: 'unknown' })
    const gh = opsGitHub({ pr })
    const s = scenario({ repos: [opsRow()], github: gh })
    await s.run()
    assert.equal(gh.writes.length, 0)
    assert.equal(s.runner.calls.length, 0)
    pr.mergeable_state = 'clean'
    await s.run()
    assert.equal(merges(gh).length, 1)
  })

  it('is never readied from draft by the bot', async () => {
    const gh = opsGitHub({ pr: deskPr({ draft: true, labels: [] }) })
    const s = scenario({ repos: [opsRow({ draftReady: true })], github: gh })
    await s.run()
    assert.equal(gh.writes.length, 0)
  })
})

describe('the Desk brief size budget on a desk-log merge', () => {
  const run = async (texts, extra = {}) => {
    const gh = opsGitHub({ changed: [BRIEF], texts, ...extra })
    const s = scenario({ repos: [opsRow()], github: gh })
    await s.run()
    return { gh, s }
  }

  it('merges when the brief at the test merge fits the budget read from main', async () => {
    const { gh } = await run({ [`${BRIEF}@${TEST_MERGE}`]: 'x'.repeat(100), [`${BUDGET}@main`]: budget(100), [`${BRIEF}@${MERGE}`]: 'x'.repeat(100) })
    assert.equal(merges(gh).length, 1)
    const reads = gh.calls.filter((c) => c.name === 'getFileText').map((c) => `${c.args[1]}@${c.args[2]}`)
    assert.deepEqual(reads.sort(), [`${BRIEF}@${TEST_MERGE}`, `${BRIEF}@${MERGE}`, `${BUDGET}@main`, `${BUDGET}@main`].sort())
  })

  it('refuses one byte over, and says so on the pull request once per head', async () => {
    const { gh, s } = await run({ [`${BRIEF}@${TEST_MERGE}`]: 'x'.repeat(101), [`${BUDGET}@main`]: budget(100) })
    await s.run()
    assert.equal(merges(gh).length, 0)
    assert.equal(bodies(gh).length, 1)
    assert.match(bodies(gh)[0], /control\/desk\/brief\.md would be 101 bytes after the merge, over its 100-byte budget \(\+1/)
  })

  it('counts bytes, not characters', async () => {
    const { gh } = await run({ [`${BRIEF}@${TEST_MERGE}`]: 'é'.repeat(51), [`${BUDGET}@main`]: budget(100) })
    assert.equal(merges(gh).length, 0)
  })

  it('a rename away from the brief counts as changing it', async () => {
    const gh = opsGitHub({ changed: [{ filename: 'control/desk/old.md', previous_filename: BRIEF }], texts: { [`${BUDGET}@main`]: budget(100) } })
    const s = scenario({ repos: [opsRow()], github: gh })
    await s.run()
    assert.equal(merges(gh).length, 0, 'a brief that is gone at the test merge is unreadable, and refused')
  })

  for (const [name, texts] of [
    ['the budget file is missing', { [`${BRIEF}@${TEST_MERGE}`]: 'x' }],
    ['the budget is not JSON', { [`${BRIEF}@${TEST_MERGE}`]: 'x', [`${BUDGET}@main`]: 'deskBriefBytes: 100' }],
    ['the budget key is missing', { [`${BRIEF}@${TEST_MERGE}`]: 'x', [`${BUDGET}@main`]: JSON.stringify({ loadedBytes: 1 }) }],
    ['the budget is a string', { [`${BRIEF}@${TEST_MERGE}`]: 'x', [`${BUDGET}@main`]: JSON.stringify({ deskBriefBytes: '100' }) }],
    ['the brief is unreadable at the test merge', { [`${BUDGET}@main`]: budget(100) }],
    ['a read fails', { [`${BRIEF}@${TEST_MERGE}`]: new Error('HTTP 502'), [`${BUDGET}@main`]: budget(100) }],
  ]) {
    it(`fails closed when ${name}`, async () => {
      const { gh } = await run(texts)
      assert.equal(merges(gh).length, 0)
    })
  }

  it('fails closed when GitHub has no test merge yet', async () => {
    const { gh } = await run({ [`${BUDGET}@main`]: budget(100) }, { pr: deskPr({ merge_commit_sha: null }) })
    assert.equal(merges(gh).length, 0)
  })

  it('after the merge, rereads the brief on the merge commit and tells the owner when the base moved it over', async () => {
    const { gh, s } = await run({ [`${BRIEF}@${TEST_MERGE}`]: 'x'.repeat(100), [`${BUDGET}@main`]: budget(100), [`${BRIEF}@${MERGE}`]: 'x'.repeat(150) })
    assert.equal(merges(gh).length, 1)
    assert.match(s.runner.ofKind('notify').at(-1).args[1], /size budget check did not pass on the merge commit/)
    assert.match(bodies(gh).at(-1), /would be 150 bytes after the merge, over its 100-byte budget/)
  })
})
