/** Open report issues in STATUS.md (plan row 1.441): one search, sorted by label and age, gaps named. */
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

import { collectRepo, exitCode, redactRepo, withoutIssueCounts } from '../scripts/fleet-status.mjs'
import { collectReportIssues, reportIssues, searchOpenIssues } from '../scripts/lib/reportIssues.mjs'
import { render, renderReportIssues } from '../scripts/write-status-md.mjs'

const pages = JSON.parse(readFileSync(new URL('./fixtures/report-issues.search.json', import.meta.url), 'utf8'))
const now = new Date('2026-12-12T12:00:00Z')
const rows = [
  { slug: 'o/public', openIssueCount: 4 },
  { slug: 'o/secret', redacted: true, openIssueCount: 2 },
]
const read = (answer = pages, over = rows, opts = {}) => reportIssues(searchOpenIssues(() => answer), over, { now, ...opts })

describe('report issues', () => {
  it('asks GitHub once, for every open issue', () => {
    const calls = []
    searchOpenIssues((args) => (calls.push(args), pages))
    assert.equal(calls.length, 1)
    assert.match(decodeURIComponent(calls[0].at(-1)), /^search\/issues\?q=user:gorfednet is:issue is:open archived:false&per_page=100$/)
  })

  it('lists report issues by label, with age, and leaves a person\'s own issue out', () => {
    const got = read()
    assert.deepEqual(got.issues.map((i) => [i.label, i.ageDays, i.problem]), [
      [null, 9, 'unknown label'],
      [null, 1, 'no label'],
      ['brand-new-report', 2, 'unknown label'],
      ['kit-drift', 10, null],
      ['seed-freshness', 12, null],
      ['worker-health', 8, null],
    ])
    assert.deepEqual(got.gaps, [])
  })

  it('names a repository only when its row is public and readable', () => {
    const got = read()
    const text = JSON.stringify(got)
    assert.doesNotMatch(text, /SECRET-TITLE|SECRET-LABEL|SECRET-UNLISTED/)
    assert.equal(got.issues.find((i) => i.label === 'seed-freshness').number, 12)
    assert.doesNotMatch(JSON.stringify(got.issues), /o\/secret/)
    assert.equal(got.issues.find((i) => i.label === 'kit-drift').number, null)
    assert.equal(got.issues.find((i) => i.label === 'worker-health').slug, null)
    const unread = read(pages, [{ slug: 'o/public', unavailable: 'unreadable' }, rows[1]])
    assert.ok(unread.issues.every((i) => i.number === null && i.title === null))
    assert.ok(unread.gaps.some((g) => g.startsWith('o/public: repository unreadable')))
  })

  it('names a search that saw less than there is', () => {
    const cut = [{ ...pages[0], total_count: 9 }, { ...pages[1], total_count: 9 }]
    assert.match(read(cut).gaps[0], /returned 7 of 9 open issues/)
    assert.match(read([{ ...pages[0], incomplete_results: true }, pages[1]]).gaps[0], /incomplete/)
    // A token that cannot see a repository's issues gets an answer with them missing, and no error.
    assert.deepEqual(read(pages, [{ slug: 'o/blind', openIssueCount: 2 }]).gaps, ['o/blind: GitHub counts 2 open issues, the search returned 0'])
    assert.deepEqual(read(pages, [{ slug: 'o/old' }]).gaps, ['o/old: open issue count not read, so the search was not checked against it'])
    assert.deepEqual(read(pages, [{ slug: 'o/gone', archived: true, openIssueCount: 2 }]).gaps, [])
  })

  it('names everything in a run that keeps its output on the Mac', () => {
    const got = read(pages, rows, { includePrivate: true })
    assert.deepEqual(got.issues.find((i) => i.label === 'kit-drift'), { slug: 'o/secret', number: 71, title: 'SECRET-TITLE drift', label: 'kit-drift', problem: null, ageDays: 10 })
    assert.equal(got.issues.find((i) => i.label === 'worker-health').slug, 'o/SECRET-UNLISTED')
  })

  it('publishes no private repository\'s issue count', () => {
    assert.deepEqual(read(pages, [{ slug: 'o/blind', redacted: true, openIssueCount: 7 }]).gaps, ['o/blind: the search returned fewer open issues than GitHub counts'])
    assert.deepEqual(withoutIssueCounts([{ slug: 'o/a', openIssueCount: 7 }]), [{ slug: 'o/a' }])
  })

  it('exits 1 for an unreadable repository and 5 for a failed search alone', () => {
    assert.equal(exitCode(0, { measured: true }), 0)
    assert.equal(exitCode(0, undefined), 0)
    assert.equal(exitCode(0, { measured: false }), 5)
    assert.equal(exitCode(1, { measured: false }), 1)
  })

  it('says "not measured" when the search fails, never "none", and prints no error text', () => {
    const logged = []
    const got = collectReportIssues(rows, { json: () => { throw Object.assign(new Error('x'), { stderr: 'HTTP 403: API rate limit exceeded for SECRET' }) }, now, log: (l) => logged.push(l) })
    assert.deepEqual(got, { measured: false, why: 'GitHub rate limit exceeded', issues: [], gaps: [] })
    assert.doesNotMatch(logged.join(), /SECRET/)
    assert.match(renderReportIssues({ reportIssues: got }), /Not measured: GitHub rate limit exceeded\./)
    assert.match(renderReportIssues({}), /Not measured/)
    assert.equal(collectReportIssues(rows, { json: () => [{ items: [] }], now, log: () => {} }).measured, false, 'an answer with no total is not an empty fleet')
  })

  it('renders the section in STATUS.md', () => {
    const status = { generatedAt: now.toISOString(), repos: [], reportIssues: read() }
    const md = render(status)
    assert.match(md, /## Open report issues/)
    assert.match(md, /\| seed-freshness \| 12 d \| o\/public \| \[#12\]\(https:\/\/github\.com\/o\/public\/issues\/12\) Committed seeds are past the freshness budget \|/)
    assert.match(md, /\| kit-drift \| 10 d \| not named \|  \|/)
    assert.match(md, /`fleet-status` on the Mac names it/)
    assert.match(md, /\| \*\*unknown label\*\* brand-new-report \| 2 d \|/)
    assert.match(md, /\| \*\*no label\*\* \| 1 d \|/)
  })

  it('the repository read counts open issues without pull requests, redacted rows included', async () => {
    const json = (args) => {
      const path = args.at(-1)
      if (args[0] === 'pr') return [{ number: 1, title: 't', createdAt: now.toISOString(), updatedAt: now.toISOString(), labels: [], isDraft: false, headRefName: 'b', headRefOid: 'a', body: '' }]
      if (path === 'repos/o/x') return { default_branch: 'main', private: true, open_issues_count: 3 }
      if (/actions\/runs/.test(path)) return [{ workflow_runs: [] }]
      if (/actions\/workflows/.test(path)) return { workflows: [] }
      if (/\/status$/.test(path)) return { statuses: [] }
      if (/commits\/main$/.test(path)) return { sha: 'a' }
      if (/contents\//.test(path)) throw Object.assign(new Error('gone'), { stderr: 'HTTP 404' })
      return [[]]
    }
    const row = await collectRepo('o/x', now, { json, log: () => {}, carryBranches: [] })
    assert.equal(row.unavailable, undefined)
    assert.equal(row.redacted, true)
    assert.equal(row.openIssueCount, 2)
    assert.ok(!('openIssueCount' in redactRepo({ openPrs: [], lapsedBacklog: [], branchesAhead: [], idlePrs: [], duplicatePrs: [] })))
  })
})
