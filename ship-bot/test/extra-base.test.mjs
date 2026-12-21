// Plan row 1.431: ship-bot merges a pull request into ops `desk-log`, and into no other base but a repository's default branch.
// Same gates as main (label, no hold, every check green, closing keywords), a clean review of the head (every finding answered
// is not enough, except on a docs-only head: row 1.471 part 6, at the end), the Desk brief's size budget the ops
// pre-merge-commit hook checks, a merge commit pinned to the head, no deploy.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { reviewRule } from '../lib/bot.mjs'
import { DOCS_KEY, EXTRA_BASES, docsOnlyChange, extraBase, ineligibleReason, notDocsReason, unmergeableReason } from '../lib/gates.mjs'
import { RateLimitError, createGitHubClient } from '../lib/github.mjs'
import { validateExpectedChecks } from '../lib/validate.mjs'
import { FakeGitHub, HEAD, MERGE, TOKEN, greenRuns, makePr, makeRunner, repoEntry, scenario } from './fakes.mjs'

const OPS = 'gorfednet/ops'
const BRIEF = 'control/desk/brief.md'
const BUDGET = 'control/claude-home/size-budget.json'
const TEST_MERGE = 'e'.repeat(40)

const opsRow = (overrides = {}) => ({ slug: OPS, dir: 'ops', mode: 'merge-only', reason: 'host configuration', live: true, claudeReview: true, expectedChecks: ['test', 'trailers / trailers', 'wall-contract', 'root-suite'], ...overrides })
const deskPr = (overrides = {}) => makePr({ base: { ref: 'desk-log' }, head: { sha: HEAD, repo: { full_name: OPS } }, merge_commit_sha: TEST_MERGE, ...overrides })
const merges = (gh) => gh.writes.filter((w) => w.name === 'mergePull')
const bodies = (gh) => gh.commentsPosted().map((w) => w.body)
const isStatus = (cmd) => cmd.args?.[0]?.endsWith('/review-status.mjs')
const findings = (cmd) => (isStatus(cmd) ? { code: 1, stdout: '#7  findings  Claude reviewed aaaaaaaaa: 1 Low finding(s)\n' } : undefined)

/** The reviewer caller's own check, green and an hour old: past the zero-run grace. */
const reviewRun = () => [{ name: 'review / review', status: 'completed', conclusion: 'success', started_at: '2026-10-09T11:00:00Z' }]
/** File texts by `path@ref`; a missing key is a missing file. The brief's size is its text's byte length (the API's `size`). */
function opsGitHub({ pr = deskPr(), runs = reviewRun(), changed = ['control/desk/log.md'], texts = {}, threads = [], compared, comments = [] } = {}) {
  const gh = new FakeGitHub({ pulls: [pr], runs, files: changed, threads, comments })
  // The docs-only test (row 1.471 part 6) reads GitHub's compare of the base with the head: the same paths, a rename's old name too.
  gh.compareFileLists[`${pr.base.ref}...${pr.head.sha}`] = compared !== undefined ? compared : changed.flatMap((f) => (typeof f === 'string' ? [f] : [f.filename, ...(f.previous_filename ? [f.previous_filename] : [])]))
  const at = (path, ref) => {
    const t = texts[`${path}@${ref}`]
    if (t instanceof Error) throw t
    return t ?? null
  }
  gh.getFileText = async function (slug, path, ref) {
    this.log('getFileText', slug, path, ref)
    const t = at(path, ref)
    // A number is a file too large for the contents API to send: its content comes back empty, as the API does over 1 MiB.
    return typeof t === 'number' ? '' : t
  }
  gh.getFileSize = async function (slug, path, ref) {
    this.log('getFileSize', slug, path, ref)
    const t = at(path, ref)
    return typeof t === 'number' ? t : typeof t === 'string' ? Buffer.byteLength(t, 'utf8') : null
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
    ['constructor', 'name'],
    ['__proto__', 'constructor'],
    ['hasOwnProperty', 'length'],
    ['gorfednet/site', 'desk-log'],
    ['gorfednet/.github', 'desk-log'],
    [undefined, 'desk-log'],
  ]) {
    it(`refuses ${slug} ${ref}`, () => assert.equal(extraBase(slug, ref), null))
  }
  it('is frozen: no code path can add a base at run time', () => {
    assert.ok(Object.isFrozen(EXTRA_BASES) && Object.isFrozen(EXTRA_BASES[OPS]) && Object.isFrozen(EXTRA_BASES[OPS]['desk-log']))
    assert.ok(Object.isFrozen(EXTRA_BASES[OPS]['desk-log'].docsTriage))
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
    assert.deepEqual(started.args.slice(1), ['--pr', '7', '--repo', OPS, '--min-runs', '0'], 'the per-PR checks run on main only, so desk-log expects none')
    assert.deepEqual(s.runner.ofKind('workspace'), [], 'tools-main follows main, which did not move')
    assert.equal(s.runner.ofKind('deploy').length, 0)
    assert.match(bodies(gh).at(-1), /^Merged into `desk-log` as bbbbbbb; nothing deploys from `desk-log`\.\n/)
    assert.ok(!gh.calls.some((c) => c.name === 'getFileText' || c.name === 'getFileSize'), 'no brief change, no budget read')
  })

  it('control: a merge into ops main still advances tools-main (the desk-log test above is not vacuous)', async () => {
    const gh = opsGitHub({ pr: deskPr({ base: { ref: 'main' } }), runs: greenRuns(['test', 'trailers / trailers', 'wall-contract', 'root-suite']) })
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
    const gh = opsGitHub({ pr: deskPr({ base: { ref: 'main' } }), runs: greenRuns(['test', 'trailers / trailers', 'wall-contract', 'root-suite']), threads: [thread] })
    const s = scenario({ repos: [opsRow()], github: gh, runner: makeRunner({ handle: findings }) })
    await s.run()
    assert.equal(merges(gh).length, 1)
  })

  it('waits out the checks grace on a head with no check yet, then merges', async () => {
    const gh = opsGitHub({ runs: [] })
    const s = scenario({ repos: [opsRow()], github: gh })
    await s.run()
    assert.equal(merges(gh).length, 0)
    assert.equal(s.runner.ofKind('gate').length, 0, 'no gate script reads a head inside the grace')
    s.clock.advance(s.config.checksGraceMinutes)
    await s.run()
    assert.equal(merges(gh).length, 1)
  })

  it('does not merge when the base is changed while the gates run, either way', async () => {
    for (const [from, to, runs] of [
      ['desk-log', 'main', reviewRun()],
      ['main', 'desk-log', greenRuns(['test', 'trailers / trailers', 'wall-contract', 'root-suite'])],
    ]) {
      const pr = deskPr({ base: { ref: from } })
      const gh = opsGitHub({ pr, runs })
      gh.onGetPull = (p, n) => {
        if (n === 2) p.base = { ref: to }
      }
      const s = scenario({ repos: [opsRow()], github: gh })
      await s.run()
      assert.equal(merges(gh).length, 0, `${from} to ${to}`)
      assert.ok(s.logs.some((l) => l.includes(`the base changed from ${from} to ${to}`)), s.logs.join('\n'))
    }
  })

  it('does not merge when a push to desk-log during the gates leaves its mergeability uncomputed', async () => {
    const gh = opsGitHub()
    gh.onGetPull = (p, n) => {
      if (n === 2) Object.assign(p, { mergeable: null, mergeable_state: 'unknown' })
    }
    const s = scenario({ repos: [opsRow()], github: gh })
    await s.run()
    assert.equal(merges(gh).length, 0)
    assert.equal(gh.writes.length, 0, 'no merge-refused comment: it is read again next pass')
  })

  it('a dry pass ends the zero-run grace from the pull request\'s last change, with no state kept', async () => {
    const gh = opsGitHub({ runs: [], pr: deskPr({ updated_at: '2026-10-09T11:00:00Z' }) })
    const s = scenario({ repos: [opsRow()], github: gh })
    await s.run('dry')
    assert.ok(s.logs.some((l) => /would merge into desk-log/.test(l)), s.logs.join('\n'))
  })

  it('a dry pass says it would merge into desk-log and writes nothing', async () => {
    const gh = opsGitHub()
    const s = scenario({ repos: [opsRow()], github: gh })
    await s.run('dry')
    assert.equal(gh.writes.length, 0)
    assert.ok(s.logs.some((l) => /would merge into desk-log .*nothing deploys from desk-log/.test(l)), s.logs.join('\n'))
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
    const reads = (name) => gh.calls.filter((c) => c.name === name).map((c) => `${c.args[1]}@${c.args[2]}`).sort()
    assert.deepEqual(reads('getFileSize'), [`${BRIEF}@${MERGE}`, `${BRIEF}@${TEST_MERGE}`].sort(), 'the brief is measured by its size field')
    assert.deepEqual(reads('getFileText'), [`${BUDGET}@main`, `${BUDGET}@main`], 'the brief text is never read')
  })

  it('refuses one byte over, and says so on the pull request once per head', async () => {
    const { gh, s } = await run({ [`${BRIEF}@${TEST_MERGE}`]: 'x'.repeat(101), [`${BUDGET}@main`]: budget(100) })
    await s.run()
    assert.equal(merges(gh).length, 0)
    assert.equal(bodies(gh).length, 1)
    assert.match(bodies(gh)[0], /control\/desk\/brief\.md would be 101 bytes after the merge, over its 100-byte budget \(\+1/)
  })

  it('reads the size GitHub reports, so a brief too large for the API to send still counts', async () => {
    const { gh } = await run({ [`${BRIEF}@${TEST_MERGE}`]: 2_000_000, [`${BUDGET}@main`]: budget(100) })
    assert.equal(merges(gh).length, 0)
  })

  it('posts one refusal per head however often desk-log moves the test merge', async () => {
    const texts = { [`${BUDGET}@main`]: budget(100) }
    const gh = opsGitHub({ changed: [{ filename: 'control/desk/old.md', previous_filename: BRIEF }], texts })
    const s = scenario({ repos: [opsRow()], github: gh })
    await s.run()
    gh.pulls[0].merge_commit_sha = 'f'.repeat(40)
    await s.run()
    assert.equal(bodies(gh).length, 1)
  })

  it('posts one over-budget refusal per head while Desk edits the brief on desk-log', async () => {
    const texts = { [`${BRIEF}@${TEST_MERGE}`]: 'x'.repeat(101), [`${BUDGET}@main`]: budget(100) }
    const { gh, s } = await run(texts)
    texts[`${BRIEF}@${TEST_MERGE}`] = 'x'.repeat(130)
    await s.run()
    assert.equal(merges(gh).length, 0)
    assert.equal(bodies(gh).length, 1)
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

  it('after the merge, a failed reread says the budget could not be checked, not that it is over', async () => {
    const { gh, s } = await run({ [`${BRIEF}@${TEST_MERGE}`]: 'x'.repeat(100), [`${BUDGET}@main`]: budget(100), [`${BRIEF}@${MERGE}`]: new Error('HTTP 502') })
    assert.equal(merges(gh).length, 1)
    assert.match(s.runner.ofKind('notify').at(-1).args[1], /size budget could not be checked on the merge commit/)
    assert.match(bodies(gh).at(-1), /could not be checked on the merge commit, so check it by hand/)
  })

  it('after the merge, a rate-limited reread says the budget could not be checked', async () => {
    const { gh, s } = await run({ [`${BRIEF}@${TEST_MERGE}`]: 'x'.repeat(100), [`${BUDGET}@main`]: budget(100), [`${BRIEF}@${MERGE}`]: new RateLimitError('rate limited') })
    assert.equal(merges(gh).length, 1)
    assert.match(s.runner.ofKind('notify').at(-1).args[1], /size budget could not be checked on the merge commit/)
  })

  it('after the merge, a budget file gone from main says could not be checked, not over', async () => {
    const texts = { [`${BRIEF}@${TEST_MERGE}`]: 'x'.repeat(100), [`${BUDGET}@main`]: budget(100), [`${BRIEF}@${MERGE}`]: 'x'.repeat(100) }
    const gh = opsGitHub({ changed: [BRIEF], texts })
    const merge = gh.mergePull.bind(gh)
    gh.mergePull = async (...a) => {
      const r = await merge(...a)
      delete texts[`${BUDGET}@main`]
      return r
    }
    const s = scenario({ repos: [opsRow()], github: gh })
    await s.run()
    assert.equal(merges(gh).length, 1)
    assert.match(s.runner.ofKind('notify').at(-1).args[1], /size budget could not be checked on the merge commit/)
  })

  it('after the merge, rereads the brief on the merge commit and tells the owner when the base moved it over', async () => {
    const { gh, s } = await run({ [`${BRIEF}@${TEST_MERGE}`]: 'x'.repeat(100), [`${BUDGET}@main`]: budget(100), [`${BRIEF}@${MERGE}`]: 'x'.repeat(150) })
    assert.equal(merges(gh).length, 1)
    assert.match(s.runner.ofKind('notify').at(-1).args[1], /size budget check did not pass on the merge commit/)
    assert.match(bodies(gh).at(-1), /would be 150 bytes after the merge, over its 100-byte budget/)
  })
})

describe('the real client reads a file size from the contents API', () => {
  const client = (body, status = 200) =>
    createGitHubClient({ token: TOKEN, fetchImpl: async () => ({ ok: status < 400, status, headers: new Map(), text: async () => JSON.stringify(body) }) })
  it('takes `size`, even when the content is too large to send', async () => {
    assert.equal(await client({ type: 'file', encoding: 'none', content: '', size: 2_000_000 }).getFileSize(OPS, BRIEF, 'main'), 2_000_000)
  })
  it('is null for a directory, a symlink or a missing size', async () => {
    assert.equal(await client([{ type: 'file', size: 1 }]).getFileSize(OPS, 'control/desk', 'main'), null)
    assert.equal(await client({ type: 'symlink', size: 10 }).getFileSize(OPS, BRIEF, 'main'), null)
    assert.equal(await client({ type: 'file' }).getFileSize(OPS, BRIEF, 'main'), null)
  })
  it('is null on a 404', async () => {
    assert.equal(await client({ message: 'Not Found' }, 404).getFileSize(OPS, BRIEF, 'main'), null)
  })
})

describe('--validate samples ops on its default branch only', () => {
  it('asks for merged pull requests into main, so desk-log merges do not read as missing wall-contract', async () => {
    const gh = new FakeGitHub({ runs: greenRuns(['test', 'trailers / trailers', 'wall-contract', 'root-suite']) })
    const asked = []
    gh.listMergedPulls = async (slug, limit, label, base) => {
      asked.push({ slug, base })
      return [makePr({ merged_at: '2026-10-09T10:00:00Z', base: { ref: 'main' } })]
    }
    const s = scenario({ repos: [opsRow(), repoEntry({ claudeReview: true })], github: gh })
    await validateExpectedChecks({ config: s.config, github: gh, repoNames: [], selectRepos: (repos) => repos })
    assert.deepEqual(asked, [{ slug: OPS, base: 'main' }, { slug: 'gorfednet/site', base: undefined }])
  })
})

// Row 1.471 part 6 (decision 10): a desk-log pull request whose every file is Markdown under control/reviews/, plans/, handoff/ or
// briefs/, and no rules file, merges on a triaged review: the head's one verdict reads blocking=0 and every finding is a Low
// answered in its thread. Anything else in the diff keeps the clean review, and so do the Desk brief and the plan. The bypass
// this guards: a change that isn't docs hidden in a docs pull request, so that its Lows are answered instead of fixed.
describe('docs only into desk-log: answered Lows merge', () => {
  const DOCS = ['control/reviews/2026-12-19-x.md', 'control/briefs/ops-1-1-x.md']
  const FOLDERS = EXTRA_BASES[OPS]['desk-log'].docsTriage
  const T = ' [blocking=0 verdicts=1 headBlocking=0]'
  const OLD = 'f'.repeat(40)
  const verdict = (stdout, code = 1) => makeRunner({ handle: (cmd) => (isStatus(cmd) ? { code, stdout } : undefined) })
  const oneLow = (tokens = T, round = '(round 1 of 4)') => verdict(`#7  findings  Claude reviewed aaaaaaaaa ${round}: 1 finding(s)${tokens}\n`)
  const clean = (tokens = T) => verdict(`#7  clean  Claude reviewed aaaaaaaaa: no findings${tokens}\n`, 0)
  const thread = (body, path = DOCS[0], { replied = true, resolved = false, commit = HEAD } = {}) => ({
    isResolved: resolved,
    author: 'github-actions',
    path,
    url: 'u1',
    body,
    comments: [{ author: 'github-actions', createdAt: '2026-10-09T10:00:00Z', commit }, ...(replied ? [{ author: 'gorfednet', createdAt: '2026-10-09T10:30:00Z', commit }] : [])],
  })
  const run = async ({ changed = DOCS, threads = [thread('Low: the date is in UTC')], runner = oneLow(), compared, texts = {}, row = {}, pr, runs, comments } = {}) => {
    const gh = opsGitHub({ changed, threads, compared, texts, pr, runs, comments })
    const s = scenario({ repos: [opsRow(row)], github: gh, runner })
    await s.run()
    return { gh, s, merged: merges(gh).length, body: bodies(gh)[0] ?? '' }
  }
  const needsFix = (gh) => gh.writes.some((w) => w.name === 'addLabels' && w.labels.includes('needs-fix'))

  it('a docs-only pull request with an answered Low merges, with a merge commit pinned to the head', async () => {
    const r = await run()
    assert.equal(r.merged, 1, r.s.logs.join('\n'))
    assert.deepEqual(merges(r.gh), [{ name: 'mergePull', slug: OPS, n: 7, sha: HEAD }])
    assert.ok(r.gh.calls.some((c) => c.name === 'compareFiles' && c.args[1] === 'desk-log' && c.args[2] === HEAD), 'the file list is pinned to the head sha')
  })

  it('each of the 4 folders, a nested file and a deletion count as docs', async () => {
    for (const path of ['control/reviews/a.md', 'control/plans/a.md', 'control/handoff/a.md', 'control/briefs/a.md', 'control/reviews/2026/a.md']) {
      assert.equal((await run({ changed: [path], threads: [thread('Low: x', path)] })).merged, 1, path)
    }
    assert.equal((await run({ changed: [{ filename: 'control/handoff/old.md', status: 'removed' }] })).merged, 1)
  })

  it('a clean review merges a docs-only pull request too', async () => {
    assert.equal((await run({ threads: [], runner: clean() })).merged, 1)
  })

  it('near miss: one file outside the 4 folders keeps the clean review, and the refusal names it', async () => {
    for (const extra of ['control/desk/log.md', 'control/queue.json', 'control/reviews/x.json', 'control/reviews/x.md.sh', 'hosts/x/install.sh', 'control/reviewsx/a.md', 'README.md']) {
      const r = await run({ changed: [...DOCS, extra] })
      assert.equal(r.merged, 0, extra)
      assert.match(r.body, /only a clean review of the head lets the bot merge/, extra)
      assert.ok(r.body.includes(`merges on answered Lows instead, but it changes \`${extra}\``), `${extra}: ${r.body}`)
    }
  })

  it('a rules file in a docs folder is control plane, not docs, and keeps the clean review', async () => {
    for (const path of ['control/briefs/CLAUDE.md', 'control/reviews/AGENTS.md', 'control/handoff/x/SKILL.md', 'control/plans/REVIEW.md', 'control/briefs/claude.md']) {
      const r = await run({ changed: [path], threads: [thread('Low: x', path)] })
      assert.equal(r.merged, 0, path)
      assert.ok(r.body.includes(`but it changes \`${path}\``), r.body)
      assert.equal(docsOnlyChange([path], FOLDERS, OPS), false, path)
    }
    // Near miss: a name that only contains a rules file's name is docs.
    for (const path of ['control/briefs/CLAUDE.md.notes.md', 'control/briefs/my-SKILL.md', 'control/reviews/skills/x.md']) {
      assert.equal(docsOnlyChange([path], FOLDERS, OPS), true, path)
    }
  })

  it('the Desk brief and the plan keep the clean review, with the brief inside its size budget so the review rule is what refuses', async () => {
    const texts = { [`${BRIEF}@${TEST_MERGE}`]: 'x'.repeat(100), [`${BUDGET}@main`]: budget(100) }
    for (const extra of ['control/desk/brief.md', 'control/plan/rows.md', 'control/plan-of-record.md']) {
      for (const changed of [[...DOCS, extra], [extra]]) {
        const r = await run({ changed, threads: [thread('Low: x', extra)], texts })
        assert.equal(r.merged, 0, extra)
        assert.match(r.body, /only a clean review of the head lets the bot merge/, extra)
        assert.ok(r.body.includes(`but it changes \`${extra}\``), r.body)
      }
    }
    // Control: the same brief change with a clean review passes the budget and merges, so the refusal above was the review rule.
    assert.equal((await run({ changed: [BRIEF], threads: [], runner: clean(), texts })).merged, 1)
  })

  it('a rename from outside the folders counts its old name and keeps the clean review', async () => {
    const r = await run({ changed: [{ filename: 'control/reviews/log.md', previous_filename: 'control/desk/log.md', status: 'renamed' }] })
    assert.equal(r.merged, 0)
    assert.match(r.body, /only a clean review of the head lets the bot merge/)
    assert.match(r.body, /it changes `control\/desk\/log\.md`/)
  })

  it('a path that only looks like one in the folders is not docs', async () => {
    for (const path of ['control/reviews/../desk/brief.md', 'control/reviews/./a.md', 'control/reviews//a.md', 'control/reviews/a\\..\\b.md', 'control/reviews/a\n.md', 'Control/reviews/a.md', 'control/reviews/a.MD', '/control/reviews/a.md']) {
      assert.equal(docsOnlyChange([path], FOLDERS, OPS), false, JSON.stringify(path))
    }
    assert.equal(docsOnlyChange(['control/reviews/a.md'], FOLDERS, OPS), true)
    assert.match(notDocsReason(['control/reviews/a`b.json'], FOLDERS, OPS), /it changes "control\/reviews\/a`b\.json"/, 'an odd name is quoted, not set in backticks')
  })

  it('a file list GitHub may have cut short or that names no file keeps the clean review and says why', async () => {
    const partial = await run({ compared: null })
    assert.equal(partial.merged, 0, 'compareFiles returns null at 300 files')
    assert.match(partial.body, /could not be read in full/)
    const none = await run({ compared: [] })
    assert.equal(none.merged, 0, 'no file')
    assert.match(none.body, /its file list is empty/)
    assert.equal(docsOnlyChange(undefined, FOLDERS), false)
    assert.equal(docsOnlyChange(['control/reviews/a.md'], []), false, 'no folders')
  })

  it('a compare that fails is a wait: no comment, no needs-fix, no stall, and the next pass reads again', async () => {
    const r = await run({ compared: new Error('502 Bad Gateway') })
    assert.equal(r.merged, 0)
    assert.deepEqual(bodies(r.gh), [], 'no refusal under the wrong rule')
    assert.equal(needsFix(r.gh), false)
    assert.ok(r.s.logs.some((l) => /could not list the files this head changes/.test(l) && /info/i.test(l)), r.s.logs.join('\n'))
    assert.equal(r.s.state().head(OPS, 7, HEAD, 'x').stall, undefined)
  })

  it('a rate limit on the compare ends the pass: nothing merges and nothing is said on the pull request', async () => {
    const r = await run({ compared: new RateLimitError({ remaining: 10, resetAt: '2026-10-09T13:00:00Z' }) })
    assert.equal(r.merged, 0)
    assert.deepEqual(bodies(r.gh), [])
  })

  it('the compare is read only for a head that reaches the review gate, into an extra base with docsTriage', async () => {
    const red = await run({ runs: [{ name: 'review / review', status: 'completed', conclusion: 'failure', started_at: '2026-10-09T11:00:00Z' }] })
    assert.equal(red.merged, 0)
    assert.ok(!red.gh.calls.some((c) => c.name === 'compareFiles'), 'red checks: no compare')
    const main = await run({ pr: deskPr({ base: { ref: 'main' } }), runs: greenRuns(['test', 'trailers / trailers', 'wall-contract', 'root-suite']) })
    assert.ok(!main.gh.calls.some((c) => c.name === 'compareFiles'), 'the default branch: no compare')
    const gh = new FakeGitHub({ pulls: [makePr({ base: { ref: 'desk-log' } })], runs: greenRuns(['check / check']) })
    await scenario({ repos: [repoEntry({ claudeReview: true })], github: gh }).run()
    assert.ok(!gh.calls.some((c) => c.name === 'compareFiles'), 'another repository: no compare')
  })

  it('a docs-only head in a repo with no Claude reviewer is refused, not merged unreviewed', async () => {
    const r = await run({ row: { claudeReview: false } })
    assert.equal(r.merged, 0)
    assert.match(r.body, /Markdown under its base's docs folders, so it merges on a Claude review whose findings are answered Lows, but this repo has no Claude reviewer configured/)
  })

  it('a bump the bot labelled keeps the clean rule even when it is docs only, and the docs read is skipped where no base asks', async () => {
    const target = EXTRA_BASES[OPS]['desk-log']
    const docs = async () => ({ docs: true })
    assert.deepEqual(await reviewRule({ deployByBot: false, bump: true, bumpWhy: true, target, baseRef: 'desk-log', docs }), { requireClean: true, cleanWhy: 'The bot labelled this Dependabot bump itself, so nobody read its findings', lowTriage: false })
    assert.equal((await reviewRule({ deployByBot: true, bump: false, bumpWhy: false, target, baseRef: 'desk-log', docs })).lowTriage, false, 'a bot-readied pull request in a deploying repo')
    assert.deepEqual(await reviewRule({ deployByBot: false, bump: false, bumpWhy: false, target, baseRef: 'desk-log', docs }), { requireClean: false, cleanWhy: null, lowTriage: true })
    const never = async () => assert.fail('no docs read without docsTriage')
    assert.deepEqual(await reviewRule({ deployByBot: false, bump: false, bumpWhy: false, target: null, baseRef: 'main', docs: never }), { requireClean: false, cleanWhy: null, lowTriage: false })
  })

  it('a Medium or High never merges, answered or resolved, and the refusal says a push is the fix', async () => {
    for (const body of ['Medium: the brief names the wrong model', 'High: x', 'Low/Medium: x']) {
      const r = await run({ threads: [thread(body)] })
      assert.equal(r.merged, 0, body)
      assert.match(r.body, /A Medium or High takes a push and a clean review of the new commit/, body)
      assert.equal((await run({ threads: [thread(body, DOCS[0], { resolved: true })] })).merged, 0, `${body}, resolved`)
    }
    // A Medium only in the verdict comment: blocking above 0, an unreadable count or a second verdict on the head holds the answered Low.
    for (const [tokens, fix] of [
      [' [blocking=1 verdicts=1 headBlocking=1]', /a verdict ship-bot cannot read\) takes a push/],
      [' [blocking=? verdicts=1 headBlocking=?]', /takes a push/],
      ['', /takes a push/],
      [' [blocking=0 verdicts=2 headBlocking=0]', /more than one verdict, so a reply lifts nothing: push a new commit/],
    ]) {
      const r = await run({ runner: oneLow(tokens) })
      assert.equal(r.merged, 0, JSON.stringify(tokens))
      assert.match(r.body, fix, r.body)
      assert.doesNotMatch(r.body, /Reply in each Low's thread/, 'a reply would not lift it')
    }
  })

  it('an unanswered Low never merges, a resolve of it is not an answer, and the refusal has its own comment key', async () => {
    const r = await run({ threads: [thread('Low: x', DOCS[0], { replied: false })] })
    assert.equal(r.merged, 0)
    assert.match(r.body, /Markdown under its base's docs folders/)
    assert.match(r.body, /Reply in each Low's thread after the reviewer's latest comment; resolving a thread raised on this head does not answer it/)
    assert.ok(needsFix(r.gh), 'needs-fix, as for any review refusal')
    assert.ok(r.s.state().head(OPS, 7, HEAD, 'x').stall?.key === DOCS_KEY, JSON.stringify(r.s.state().head(OPS, 7, HEAD, 'x')))
    assert.equal((await run({ threads: [thread('Low: x', DOCS[0], { replied: false, resolved: true })] })).merged, 0)
  })

  it('a head refused under the clean rule still gets the docs refusal when a later pass reads it docs only (its own comment key)', async () => {
    const gh = opsGitHub({ changed: DOCS, threads: [thread('Low: x', DOCS[0], { replied: false })], compared: [...DOCS, 'control/desk/log.md'] })
    const s = scenario({ repos: [opsRow()], github: gh, runner: oneLow() })
    await s.run()
    assert.match(bodies(gh).at(-1), /only a clean review of the head lets the bot merge/)
    gh.compareFileLists[`desk-log...${HEAD}`] = DOCS
    await s.run()
    assert.equal(bodies(gh).length, 2, 'the docs text is posted on the same head')
    assert.match(bodies(gh).at(-1), /Markdown under its base's docs folders/)
  })

  it('a finding with no thread on the reviewed head holds, and a reply is not named as the fix', async () => {
    const r = await run({ runner: verdict(`#7  findings  Claude reviewed aaaaaaaaa (round 1 of 4): 2 finding(s)${T}\n`) })
    assert.equal(r.merged, 0)
    assert.match(r.body, /cannot be answered by a reply: fix it and push, or, for a pull request body Low .* `claude review force`/)
  })

  it('a thread from an earlier commit: unanswered holds, resolved or answered passes', async () => {
    const onHead = thread('Low: x')
    const r = await run({ threads: [onHead, thread('Low: y', DOCS[1], { replied: false, commit: OLD })] })
    assert.equal(r.merged, 0)
    assert.match(r.body, /Reply in that thread or resolve it: a thread from an earlier commit takes either/)
    assert.equal((await run({ threads: [onHead, thread('Medium: y', DOCS[1], { replied: false, resolved: true, commit: OLD })] })).merged, 1, 'resolved')
    assert.equal((await run({ threads: [onHead, thread('Low: y', DOCS[1], { commit: OLD })] })).merged, 1, 'answered')
  })

  it('a forced clean re-review of the same head: answered Lows on it pass, an unanswered Low or a Medium on it holds', async () => {
    const forced = clean(' [blocking=0 verdicts=2 headBlocking=0]')
    assert.equal((await run({ runner: forced })).merged, 1)
    const low = await run({ runner: forced, threads: [thread('Low: x', DOCS[0], { replied: false })] })
    assert.equal(low.merged, 0)
    assert.match(low.body, /Reply in each Low's thread/)
    assert.equal((await run({ runner: forced, threads: [thread('Medium: x')] })).merged, 0)
  })

  it('a clean verdict whose head count is unreadable or blocking holds an answered Low, and names a push', async () => {
    for (const tokens of [' [blocking=0 verdicts=2 headBlocking=?]', ' [blocking=0 verdicts=2 headBlocking=1]']) {
      const r = await run({ runner: clean(tokens) })
      assert.equal(r.merged, 0, tokens)
      assert.match(r.body, /so a reply lifts nothing: push a fix and get a clean review of the new commit/, r.body)
      assert.doesNotMatch(r.body, /Reply in each Low's thread/)
    }
  })

  it('control: the decision reads the compare pinned to the head, not the pull request file list', async () => {
    const r = await run({ changed: DOCS, compared: [...DOCS, 'control/desk/log.md'] })
    assert.equal(r.merged, 0)
    assert.match(r.body, /A reply or resolving a thread does not lift this/)
  })

  describe('the 3-head stop: a docs-only pull request is never Low-strict (decided, row 1.471 part 6)', () => {
    let tick = 0
    const at = () => `2026-10-09T10:${String(tick++).padStart(2, '0')}:00Z`
    const v = (head, findings, blocking) => ({ pr: 7, user: { login: 'github-actions[bot]' }, created_at: at(), body: `<!-- claude-review head=${head} findings=${findings} blocking=${blocking} -->` })
    const H1 = '1'.repeat(40)
    const H2 = '2'.repeat(40)
    const H3 = '3'.repeat(40)

    it('round 3 of 4: an unanswered Low on the third head is no stop (a reply lifts it), and answered it merges', async () => {
      const comments = () => [v(H1, 1, 1), v(H2, 1, 1), v(HEAD, 1, 0)]
      const r = await run({ comments: comments(), runner: oneLow(T, '(round 3 of 4)'), threads: [thread('Low: x', DOCS[0], { replied: false })] })
      assert.equal(r.merged, 0)
      assert.ok(!r.body.includes('3-head stop'), r.body)
      assert.match(r.body, /Reply in each Low's thread/)
      assert.equal((await run({ comments: comments(), runner: oneLow(T, '(round 3 of 4)') })).merged, 1)
    })

    it('round 3 of 4: a blocking third head stops it', async () => {
      const r = await run({ comments: [v(H1, 1, 1), v(H2, 1, 1), v(HEAD, 1, 1)], runner: oneLow(' [blocking=1 verdicts=1 headBlocking=1]', '(round 3 of 4)'), threads: [thread('Medium: x')] })
      assert.equal(r.merged, 0)
      assert.match(r.body, /3-head stop/)
    })

    it('round 4 of 4: a third head held only for a Low under the clean rule is released by a docs-only fourth head; a blocking one is not', async () => {
      const low = await run({ comments: [v(H1, 1, 1), v(H2, 1, 1), v(H3, 1, 0), v(HEAD, 1, 0)], runner: oneLow(T, '(round 4 of 4)') })
      assert.equal(low.merged, 1, low.s.logs.join('\n'))
      const blocking = await run({ comments: [v(H1, 1, 1), v(H2, 1, 1), v(H3, 1, 1), v(HEAD, 1, 0)], runner: oneLow(T, '(round 4 of 4)') })
      assert.equal(blocking.merged, 0)
      assert.match(blocking.body, /3-head stop/)
    })
  })
})
