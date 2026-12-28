/**
 * The fleet status report: its helpers, the shape of status.json, the rendered
 * STATUS.md, and the workflow that publishes it.
 */
import '../scripts/lib/tempDir.mjs'
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { behindClones, collectLocal, dirtyClones, duplicatePrs, idlePrs, idleSessions, oldWorktrees } from '../scripts/lib/hygiene.mjs'
import { aheadCounts, alertsOverdue, carryMap, ciState, collectRepo, mapLimit, dependabotRed, overdueAlerts, alertsUnreadReason, readAlerts, isPrivateRepo, latestDeploy, nextItem, PLAN_SOURCE, readPlanOfRecord, readFace, recentLines, redactRepo, repoList, dormantRepos, updaterFailures } from '../scripts/fleet-status.mjs'
import { fourCounts } from '../scripts/lib/fourCounts.mjs'
import { workflowTriggers } from '../scripts/lib/workflowTriggers.mjs'
import { digest, etStamp, faceGaps, hygiene, lowerMeridiem, render, renderFace, renderFourCounts, summaryLine, updaterLine } from '../scripts/write-status-md.mjs'
import '../scripts/lib/quietGit.mjs' // row 1.749

// git-net's pause between attempts (row 1.511): the retries are tested in gitNet.test.mjs, not the wait.
process.env.GIT_NET_PAUSE ??= '0'

const fixture = JSON.parse(readFileSync(new URL('./fixtures/status.fixture.json', import.meta.url), 'utf8'))
const schema = JSON.parse(readFileSync(new URL('../scripts/lib/status.schema.json', import.meta.url), 'utf8'))

/** The keywords the schema uses, and nothing else: an unknown keyword throws rather than passing. */
function validate(value, node, path = '$') {
  const errors = []
  const known = new Set(['$schema', '$comment', 'type', 'required', 'enum', 'items', 'properties', 'additionalProperties'])
  for (const key of Object.keys(node)) if (!known.has(key)) throw new Error(`validator does not know "${key}" at ${path}`)
  const kind = value === null ? 'null' : Array.isArray(value) ? 'array' : Number.isInteger(value) ? 'integer' : typeof value
  if (node.type) {
    const types = [].concat(node.type)
    const ok = types.includes(kind) || (kind === 'integer' && types.includes('number'))
    if (!ok) return [`${path}: expected ${types.join('|')}, got ${kind}`]
  }
  if (node.enum && !node.enum.includes(value)) errors.push(`${path}: ${JSON.stringify(value)} not in ${node.enum.join(',')}`)
  if (kind === 'array' && node.items) value.forEach((v, i) => errors.push(...validate(v, node.items, `${path}[${i}]`)))
  if (kind === 'object') {
    for (const key of node.required ?? []) if (!(key in value)) errors.push(`${path}: missing ${key}`)
    for (const [key, v] of Object.entries(value)) {
      if (node.properties?.[key]) errors.push(...validate(v, node.properties[key], `${path}.${key}`))
      else if (node.additionalProperties === false) errors.push(`${path}: unexpected ${key}`)
    }
  }
  return errors
}

describe('status.json schema', () => {
  it('accepts the fixture', () => {
    assert.deepEqual(validate(fixture, schema), [])
  })
  it('rejects a bad review value, a missing field and an extra field', () => {
    const bad = structuredClone(fixture)
    bad.repos[0].openPrs[0].review = 'maybe'
    delete bad.repos[0].openPrs[1].ci
    bad.repos[1].surprise = 1
    const errors = validate(bad, schema)
    assert.equal(errors.length, 3, errors.join('\n'))
  })
})

describe('status.json schema: report issues (plan row 1.441)', () => {
  const issue = { slug: null, number: null, title: null, label: 'kit-drift', problem: null, ageDays: 3 }
  const withIssues = (reportIssues) => ({ generatedAt: 'x', renderedAt: 'x', repos: [], reportIssues })

  it('accepts a measured list and an unmeasured one, and refuses an unknown field', () => {
    assert.deepEqual(validate(withIssues({ measured: true, issues: [issue], gaps: ['g'] }), schema), [])
    assert.deepEqual(validate(withIssues({ measured: false, why: 'the issue search failed', issues: [], gaps: [] }), schema), [])
    assert.equal(validate(withIssues({ measured: true, issues: [{ ...issue, body: 'x' }], gaps: [] }), schema).length, 1)
  })
})

describe('status.json schema: installed tools', () => {
  const withTools = (list) => ({ ...structuredClone(fixture), local: { ...structuredClone(fixture).local, installedTools: list } })
  it('accepts an aggregate finding with items and an ahead finding (plan row 1.18)', () => {
    const behind = { tool: '~/.claude mirror', source: '~/.claude', behind: 1, detail: 'mirror of gorfednet.github/docs/claude-home: 1 files behind', items: ['rules/shipping.md'] }
    const ahead = { tool: '~/.claude mirror', source: '~/.claude', behind: null, ahead: true, detail: 'mirror of gorfednet.github/docs/claude-home: 1 files ahead of main or unmirrored (not behind)', items: ['rules/new.md'] }
    assert.deepEqual(validate(withTools([behind, ahead]), schema), [])
    assert.equal(validate(withTools([{ ...behind, surprise: 1 }]), schema).length, 1, 'an unknown field is still refused')
  })
})

describe('status.json schema: local counts (replan row N7)', async () => {
  const { reduceStatus } = await import('../scripts/lib/localCounts.mjs')
  const { fullStatus } = await import('./fixtures/local-status.mjs')
  const withCounts = (counts) => ({ ...structuredClone(fixture), localCounts: counts })
  it('accepts the counts the publisher writes, with null rows, and refuses an extra key or a string count', () => {
    const { counts } = reduceStatus(fullStatus(), { kept: 1 })
    assert.deepEqual(validate(withCounts(counts), schema), [])
    const partial = structuredClone(counts)
    partial.rows.idleSessions = { count: null, measuredAt: null }
    partial.inventory.job = { total: null, orphans: null, measuredAt: null }
    assert.deepEqual(validate(withCounts(partial), schema), [])
    const extra = structuredClone(counts)
    extra.rows.dirtyClones.surprise = 1
    assert.equal(validate(withCounts(extra), schema).length, 1)
    const text = structuredClone(counts)
    text.rows.dirtyClones.count = 'three'
    assert.equal(validate(withCounts(text), schema).length, 1)
  })
})

describe('helpers', () => {
  it('nextItem reads the first unchecked line under ## Next only', () => {
    const body = '- [ ] not this\n## Done\n- [ ] nor this\n## Next\n- [x] done\n- [ ] the one\n- [ ] later\n## After\n- [ ] no'
    assert.equal(nextItem(body), 'the one')
    assert.equal(nextItem('## Next\n- [x] all done'), null)
    assert.equal(nextItem(null), null)
  })
  it('ciState reads Actions runs and the combined commit status', () => {
    const done = (conclusion, extra = {}) => ({ workflow_id: 1, status: 'completed', conclusion, run_number: 1, ...extra })
    assert.equal(ciState([]), 'none')
    assert.equal(ciState(undefined, { state: 'pending', statuses: [] }), 'none')
    assert.equal(ciState([done('success'), done('skipped', { workflow_id: 2 }), done('neutral', { workflow_id: 3 })]), 'green')
    assert.equal(ciState([done('success'), { workflow_id: 2, status: 'in_progress', conclusion: null }]), 'pending')
    assert.equal(ciState([{ workflow_id: 2, status: 'queued' }, done('failure')]), 'red')
    assert.equal(ciState([done('timed_out')]), 'red')
    assert.equal(ciState([done('cancelled')]), 'red')
    assert.equal(ciState([done('skipped')]), 'green')
    assert.equal(ciState([], { state: 'failure', statuses: [{ state: 'failure' }] }), 'red')
    assert.equal(ciState([], { state: 'success', statuses: [{ state: 'success' }] }), 'green')
    assert.equal(ciState([done('success')], { state: 'pending', statuses: [{ state: 'pending' }] }), 'pending')
    assert.equal(ciState([done('success')], { state: 'pending', statuses: [] }), 'green')
    // A re-run replaces the failed attempt of the same workflow.
    assert.equal(ciState([done('failure'), done('success', { run_number: 2 })]), 'green')
  })
  it('ciState: a newer run that only skipped hides neither a red nor a running run of its workflow (row 1.785)', () => {
    const done = (conclusion, extra = {}) => ({ workflow_id: 1, status: 'completed', conclusion, run_number: 1, ...extra })
    const skipOnly = done('skipped', { run_number: 2 })
    // Both orders: GitHub lists the newest run first.
    for (const list of [(a, b) => [a, b], (a, b) => [b, a]]) {
      assert.equal(ciState(list(done('failure'), skipOnly)), 'red')
      assert.equal(ciState(list(done('cancelled'), skipOnly)), 'red')
      assert.equal(ciState(list({ workflow_id: 1, status: 'in_progress', conclusion: null, run_number: 1 }, skipOnly)), 'pending')
      assert.equal(ciState(list(done('success'), skipOnly)), 'green')
      // Near miss: a newer run that did something still replaces the red one, and another workflow's skip changes nothing.
      assert.equal(ciState(list(done('failure'), done('success', { run_number: 3 }))), 'green')
      assert.equal(ciState(list(done('failure'), done('skipped', { workflow_id: 2, run_number: 2 }))), 'red')
    }
    assert.equal(ciState([skipOnly, done('failure'), done('success', { run_number: 3 })]), 'green')
  })
  it('ciState ignores comment-triggered runs but not push or pull_request runs', () => {
    const done = (conclusion, extra = {}) => ({ workflow_id: 1, status: 'completed', conclusion, run_number: 1, ...extra })
    const cancelledReview = done('cancelled', { workflow_id: 9, event: 'issue_comment', run_number: 5 })
    assert.equal(ciState([done('success', { event: 'push' }), cancelledReview]), 'green')
    assert.equal(ciState([done('failure', { event: 'push' }), cancelledReview]), 'red')
    assert.equal(ciState([done('cancelled', { event: 'pull_request' })]), 'red')
    assert.equal(ciState([done('success'), done('cancelled', { workflow_id: 9 })]), 'red')
    assert.equal(ciState([cancelledReview]), 'none')
  })
  it('ciState ignores workflow_run runs, which record the default branch head', () => {
    const done = (conclusion, extra = {}) => ({ workflow_id: 1, status: 'completed', conclusion, run_number: 1, ...extra })
    const chained = (conclusion) => done(conclusion, { workflow_id: 8, event: 'workflow_run', run_number: 3 })
    assert.equal(ciState([done('success', { event: 'push' }), chained('failure')]), 'green')
    assert.equal(ciState([done('success', { event: 'push' }), chained('cancelled')]), 'green')
    assert.equal(ciState([done('failure', { event: 'push' }), chained('success')]), 'red')
    assert.equal(ciState([chained('failure')]), 'none')
  })
  it('ciState drops foreign runs before picking the latest run of a workflow', () => {
    // One workflow_id firing on push and on a foreign event: a later foreign run must not displace the failed push run.
    const run = (event, conclusion, run_number, status = 'completed') => ({ workflow_id: 4, event, status, conclusion, run_number })
    assert.equal(ciState([run('push', 'failure', 1), run('issue_comment', 'success', 2)]), 'red')
    assert.equal(ciState([run('push', 'failure', 1), run('workflow_run', 'success', 2)]), 'red')
    // An in-progress comment run is ignored, not read as pending.
    assert.equal(ciState([run('push', 'success', 1), run('issue_comment', null, 2, 'in_progress')]), 'green')
    assert.equal(ciState([run('pull_request', 'success', 1), run('issue_comment', null, 2, 'in_progress')]), 'green')
  })
  it('ciState ignores GitHub\'s own Dependabot updater runs and nothing that only looks like one (plan row 1.601)', () => {
    const run = (extra) => ({ workflow_id: 7, status: 'completed', conclusion: 'failure', run_number: 3, ...extra })
    const ci = run({ workflow_id: 1, name: 'CI', event: 'push', path: '.github/workflows/ci.yml', conclusion: 'success' })
    const updater = run({ name: 'npm_and_yarn in /. for left-pad - Update #12', event: 'dynamic', path: 'dynamic/dependabot/dependabot-updates' })
    assert.equal(ciState([ci, updater]), 'green')
    assert.equal(ciState([ci, { ...updater, status: 'in_progress', conclusion: null }]), 'green')
    assert.equal(ciState([{ ...ci, conclusion: 'failure' }, updater]), 'red')
    // Near misses, all still red: a repository workflow of the same name, another run of GitHub's own, and each field alone.
    assert.equal(ciState([ci, run({ name: 'Dependabot Updates', event: 'push', path: '.github/workflows/dependabot-updates.yml' })]), 'red')
    assert.equal(ciState([ci, run({ name: 'CodeQL', event: 'dynamic', path: 'dynamic/github-code-scanning/codeql' })]), 'red')
    assert.equal(ciState([ci, { ...updater, event: 'push' }]), 'red')
    assert.equal(ciState([ci, { ...updater, path: '.github/workflows/dependabot-updates.yml' }]), 'red')
    assert.equal(ciState([ci, { ...updater, path: undefined }]), 'red')
    assert.equal(ciState([ci, { ...updater, path: 'dynamic/dependabot/another-job' }]), 'red')
    assert.equal(ciState([updater]), 'none')
  })
  it('updaterFailures counts each updater job by its latest run', () => {
    const run = (name, conclusion, run_number, extra = {}) => ({ workflow_id: 7, name, status: 'completed', conclusion, run_number, event: 'dynamic', path: 'dynamic/dependabot/dependabot-updates', ...extra })
    assert.equal(updaterFailures(undefined), 0)
    // A later success of another job does not hide a failure; a later success of the same job does replace it.
    assert.equal(updaterFailures([run('npm in /a - Update #1', 'failure', 1), run('npm in /b - Update #2', 'success', 2)]), 1)
    assert.equal(updaterFailures([run('npm in /a - Update #3', 'success', 3), run('npm in /a - Update #1', 'failure', 1)]), 0)
    assert.equal(updaterFailures([run('npm in /a - Update #1', 'failure', 1), run('npm in /a - Update #3', null, 3, { status: 'queued' })]), 1)
    assert.equal(updaterFailures([run('npm in /a - Update #1', 'startup_failure', 1), run('CI', 'failure', 2, { event: 'push', path: '.github/workflows/ci.yml' })]), 1)
  })
  it('recentLines counts only lines dated in the last 7 days', () => {
    const text = '2026-11-06 a\n2026-11-01 b\n2026-10-31 c\nundated\n2026-11-09 future'
    assert.equal(recentLines(text, '2026-11-07'), 2)
  })
  it('dependabotRed counts dependabot pull requests that are red or not clean', () => {
    const prs = [
      { author: 'dependabot[bot]', ci: 'red', review: 'clean' },
      { author: 'dependabot[bot]', ci: 'green', review: 'not-run' },
      { author: 'dependabot[bot]', ci: 'green', review: 'clean' },
      { author: 'gorfednet', ci: 'red', review: 'findings' },
    ]
    assert.equal(dependabotRed(prs), 2)
  })
  it('aheadCounts keeps order and never runs more than 8 at once', async () => {
    let live = 0
    let peak = 0
    const run = async (args) => {
      live += 1
      peak = Math.max(peak, live)
      await new Promise((r) => setTimeout(r, 2))
      live -= 1
      return String(args[1].length) + '\n'
    }
    const names = Array.from({ length: 30 }, (_, i) => 'b'.repeat(i + 1))
    const got = await aheadCounts('o/r', 'main', names, run)
    assert.deepEqual(got, names.map((n) => 'repos/o/r/compare/main...'.length + n.length))
    assert.ok(peak <= 8 && peak > 1, 'peak ' + peak)
  })
  it('aheadCounts records a branch with no common ancestor as null and still fails on other errors', async () => {
    const run = async (args) => {
      if (args[1].endsWith('...orphan')) throw Object.assign(new Error('x'), { stderr: 'gh: No common ancestor between main and orphan. (HTTP 404)' })
      if (args[1].endsWith('...boom')) throw Object.assign(new Error('x'), { stderr: 'gh: Server Error (HTTP 500)' })
      return '3'
    }
    assert.deepEqual(await aheadCounts('o/r', 'main', ['feat', 'orphan'], run), [3, null])
    await assert.rejects(aheadCounts('o/r', 'main', ['boom'], run), /x/)
  })
  it('latestDeploy asks each deploy workflow for its own latest success and takes the newest', () => {
    const asked = []
    const api = (path) => {
      asked.push(path)
      if (path.includes('/workflows?')) {
        return { workflows: [
          { id: 1, name: 'ci', path: '.github/workflows/ci.yml', state: 'active' },
          { id: 2, name: 'Deploy site', path: '.github/workflows/site.yml', state: 'active' },
          { id: 3, name: 'x', path: '.github/workflows/deploy-api.yml', state: 'active' },
          { id: 4, name: 'Deploy old', path: '.github/workflows/old.yml', state: 'disabled_manually' },
        ] }
      }
      const id = path.match(/workflows\/(\d+)\/runs/)[1]
      return { workflow_runs: [{ updated_at: id === '2' ? '2026-11-01T00:00:00Z' : '2026-11-05T00:00:00Z', html_url: 'u' + id }] }
    }
    assert.deepEqual(latestDeploy('o/r', api), { name: 'x', at: '2026-11-05T00:00:00Z', url: 'u3' })
    assert.equal(asked.filter((p) => p.includes('/runs?')).length, 2)
    assert.equal(latestDeploy('o/r', () => ({ workflows: [] })), null)
  })
  it('repoList adds ship-bot repos that fleet.json lacks, once', () => {
    const list = repoList({ projects: [{ slug: 'a/x' }] }, { repos: [{ slug: 'a/x' }, { slug: 'a/y' }] })
    assert.deepEqual(list, ['a/x', 'a/y'])
  })
  it('repoList leaves dormant projects out, even when ship-bot still has a row for them', () => {
    const fleet = { projects: [{ slug: 'a/x' }, { slug: 'a/z', monitorClass: 'dormant' }] }
    assert.deepEqual(repoList(fleet, { repos: [{ slug: 'a/z' }, { slug: 'a/y' }] }), ['a/x', 'a/y'])
    assert.deepEqual(dormantRepos(fleet), ['a/z'])
  })
  it('render names the dormant repositories once, and only when there are some', () => {
    const md = render({ ...fixture, dormant: ['gorfednet/TowIt', 'gorfednet/wychwood'] })
    assert.match(md, /^Dormant, not tracked: TowIt, wychwood\.$/m)
    assert.doesNotMatch(render(fixture), /Dormant/)
  })
})

describe('--from', () => {
  it('keeps the earlier snapshot\'s generatedAt and stamps its own renderedAt', () => {
    const out = join(mkdtempSync(join(tmpdir(), 'fs-from-')), 'status.json')
    const from = new URL('./fixtures/status.fixture.json', import.meta.url).pathname
    const result = spawnSync('node', ['scripts/fleet-status.mjs', '--from', from, '--out', out], { encoding: 'utf8' })
    assert.equal(result.status, 1, result.stderr) // the fixture holds an unavailable row, so exit 1 is the only right answer
    const got = JSON.parse(readFileSync(out, 'utf8'))
    assert.equal(got.generatedAt, fixture.generatedAt)
    assert.ok(got.renderedAt > fixture.generatedAt)
    assert.deepEqual(validate(got, schema), [])
  })
})

describe('STATUS.md', () => {
  it('shows times in Toronto time labelled ET', () => {
    assert.equal(etStamp('2026-11-07T11:30:00Z'), '7 November 2026, 6:30 am ET')
    assert.equal(etStamp('2026-07-07T11:30:00Z'), '7 July 2026, 7:30 am ET')
  })
  it('lowercases the meridiem whether ICU puts a space or a narrow no-break space before it', () => {
    assert.equal(lowerMeridiem('6:30 AM'), '6:30 am')
    assert.equal(lowerMeridiem('6:30\u202fPM'), '6:30 pm')
    assert.doesNotMatch(etStamp('2026-11-07T11:30:00Z'), /\u202f|AM|PM/)
  })
  it('publishes a private repository as slug and counts only', () => {
    const full = fixture.repos[0]
    assert.ok(isPrivateRepo({ private: true, visibility: 'private' }))
    assert.ok(isPrivateRepo({ private: false }), 'unknown visibility counts as private')
    assert.ok(!isPrivateRepo({ private: false, visibility: 'public' }))
    const row = redactRepo(full)
    assert.deepEqual(row, { slug: full.slug, redacted: true, mainRed: false, openPrCount: 2, lapsedBacklogCount: 1, noPrCount: 1, idlePrCount: 1, duplicatePrCount: 0, dependabotRedCount: 1, kitVersion: null, alertsOverdue: 1 })
    const text = JSON.stringify(row)
    for (const leak of ['title', 'branch', 'url', 'next', 'Fix the nav', 'feat/old', 'stale-entry', 'actions/runs']) assert.ok(!text.includes(leak), leak)
    assert.deepEqual(validate({ generatedAt: 'x', renderedAt: 'x', repos: [row] }, schema), [])
    const md = render(fixture)
    assert.match(md, /private-archive.*\n\n\(private, counts only\) main ok · 2 open PRs · 1 lapsed backlog items · 1 dependabot red/)
    assert.ok(!md.includes('private-archive/pull/'))
  })
  it('publishes only "unreadable" when a private repository fails to read', async () => {
    const SECRET = 'secret-backlog-entry'
    const notFound = () => Object.assign(new Error('gh: Not Found (HTTP 404)'), { stderr: 'gh: Not Found (HTTP 404)' })
    const fakeJson = (visibility) => (args) => {
      const path = args[0] === 'pr' ? 'pr list' : args[args.length - 1]
      if (path === 'repos/o/p') return { private: visibility !== 'public', visibility, default_branch: 'main' }
      if (path === 'pr list') return []
      if (path.includes('/branches')) return [[]]
      if (path.endsWith('contents/docs/backlog.json')) return { encoding: 'base64', content: Buffer.from(`{"id": "${SECRET}"`).toString('base64') }
      if (path.includes('/contents/')) throw notFound()
      if (path.endsWith('/workflows?per_page=100')) return { workflows: [] }
      throw new Error(`unexpected call ${args.join(' ')}`)
    }
    const logged = []
    const log = (line) => logged.push(line)
    const row = await collectRepo('o/p', new Date('2026-11-07T12:00:00Z'), { json: fakeJson('private'), log })
    assert.deepEqual(row, { slug: 'o/p', unavailable: 'unreadable' })
    assert.equal(logged.length, 1)
    assert.ok(!logged[0].includes(SECRET) && !logged[0].includes('JSON'), logged[0])
    // The same failure with --include-private, or on a public repository, keeps the detail.
    const local = await collectRepo('o/p', new Date(), { json: fakeJson('private'), log, includePrivate: true })
    assert.match(local.unavailable, /JSON/)
    const pub = await collectRepo('o/p', new Date(), { json: fakeJson('public'), log })
    assert.match(pub.unavailable, /JSON/)
    // A failed privacy read counts as private.
    const dark = await collectRepo('o/p', new Date(), { json: () => { throw new Error('HTTP 500: boom') }, log })
    assert.deepEqual(dark, { slug: 'o/p', unavailable: 'unreadable' })
  })
  it('says a rate limit by name, even for a private repository, because that text names no file', async () => {
    const limited = () => { throw new Error('gh: API rate limit exceeded for user ID 1. (HTTP 403)') }
    const logged = []
    const row = await collectRepo('o/p', new Date(), { json: limited, log: (l) => logged.push(l) })
    assert.deepEqual(row, { slug: 'o/p', unavailable: 'GitHub rate limit exceeded' })
    assert.ok(!logged[0].includes('user ID'), logged[0])
  })
  it('shows when the data was read and when it was rendered', () => {
    const later = { ...fixture, renderedAt: '2026-11-08T14:00:00.000Z' }
    assert.match(render(later), /Data from 7 November 2026, 6:30 am ET, rendered 8 November 2026, 9:00 am ET\./)
  })
  it('summarizes the fixture', () => {
    assert.equal(
      summaryLine(fixture),
      '5 open PRs, oldest 5 days (4thcltr.com #212), 1 red mains, 2 lapsed backlog items, 2 dependabot red, Dependabot alerts past target UNKNOWN (3 counted, 2 repos not read), 1 waiting on the owner, 1 repos unreadable.',
    )
  })
  it('renders every repository, the unavailable row, escaped pipes and the dirty clones', () => {
    const md = render(fixture)
    assert.match(md, /\[#212\]\(https:\/\/github.com\/gorfednet\/4thcltr.com\/pull\/212\)/)
    assert.match(md, /Fix the nav \\\| pipes/)
    assert.match(md, /\[#227\].* draft/)
    assert.match(md, /career-portfolio.*\n\nmain \*\*red\*\*/)
    assert.match(md, /\*\*Unavailable:\*\* HTTP 404/)
    assert.match(md, /Lapsed backlog: stale-entry/)
    assert.match(md, /Branches ahead with no PR: feat\/old \(\+3\)/)
    assert.match(md, /\| MoonMan \| main \| 2 \| 0 \|/)
  })
  it('keeps the digest to 10 lines', () => {
    const many = structuredClone(fixture)
    for (let i = 0; i < 12; i += 1) many.repos.push({ slug: `gorfednet/gone${i}`, unavailable: 'x' })
    assert.ok(digest(fixture).trimEnd().split('\n').length <= 10)
    const lines = digest(many).trimEnd().split('\n')
    assert.equal(lines.length, 10)
    assert.match(lines[9], /more, see STATUS.md/)
  })
})

describe('Dependabot alerts past target (plan row 3.20l)', () => {
  const now = new Date('2026-11-16T12:00:00Z')
  const ago = (hours) => new Date(now - hours * 3_600_000).toISOString()
  /** A planted alert, with the package and advisory a leak would show up in. */
  const alert = (severity, hours, extra = {}) => ({
    number: 1,
    state: 'open',
    created_at: ago(hours),
    dependency: { package: { ecosystem: 'npm', name: 'secret-pkg-name' }, manifest_path: 'private/path/package.json' },
    security_advisory: { ghsa_id: 'GHSA-xxxx-yyyy-zzzz', cve_id: 'CVE-2026-0001', severity, summary: 'secret advisory summary' },
    ...extra,
  })

  it('counts critical and high past 72 hours, the rest past 7 days, and nothing inside its target', () => {
    assert.equal(overdueAlerts([alert('critical', 73)], now), 1)
    assert.equal(overdueAlerts([alert('high', 73)], now), 1)
    assert.equal(overdueAlerts([alert('critical', 71), alert('high', 72)], now), 0)
    assert.equal(overdueAlerts([alert('medium', 7 * 24 + 1), alert('low', 8 * 24)], now), 2)
    assert.equal(overdueAlerts([alert('medium', 80), alert('low', 7 * 24 - 1)], now), 0, 'a medium alert at 80 hours is inside its 7 days')
    assert.equal(overdueAlerts([alert('critical', 73), alert('medium', 80), alert('low', 9 * 24)], now), 2)
    assert.equal(overdueAlerts([], now), 0)
  })
  it('counts an alert it cannot date, because it cannot show it is inside its target', () => {
    assert.equal(overdueAlerts([alert('high', 1, { created_at: undefined })], now), 1)
    assert.equal(overdueAlerts([alert('high', 1, { created_at: 'soon' })], now), 1)
    // An unknown severity gets the shorter 72-hour window: it can't be shown to be inside the longer one.
    assert.equal(overdueAlerts([alert('mystery', 80)], now), 1)
    assert.equal(overdueAlerts([alert('mystery', 60)], now), 0)
    assert.equal(overdueAlerts([alert(undefined, 80, { security_advisory: {} })], now), 1)
  })

  const fakeJson = (visibility, alertsAnswer) => (args) => {
    const path = args[0] === 'pr' ? 'pr list' : args[args.length - 1]
    if (path === 'repos/o/p') return { private: visibility !== 'public', visibility, default_branch: 'main' }
    if (path === 'pr list') return []
    if (path.includes('/branches')) return [[]]
    if (path.includes('/contents/')) throw Object.assign(new Error('gh: Not Found (HTTP 404)'), { stderr: 'gh: Not Found (HTTP 404)' })
    if (path.endsWith('/workflows?per_page=100')) return { workflows: [] }
    if (path.endsWith('/commits/main')) return { sha: 'abc' }
    if (path.includes('/actions/runs?')) return [{ workflow_runs: [] }]
    if (path.endsWith('/status')) return { state: 'pending', statuses: [] }
    if (path.includes('/dependabot/alerts?')) return alertsAnswer()
    throw new Error(`unexpected call ${args.join(' ')}`)
  }

  it('a planted overdue alert counts 1 in a public repository row and in a private one, and neither row names it', async () => {
    const planted = () => [[alert('critical', 100), alert('high', 10)]]
    for (const visibility of ['public', 'private']) {
      const row = await collectRepo('o/p', now, { json: fakeJson(visibility, planted), log: () => {} })
      assert.equal(row.alertsOverdue, 1, visibility)
      const text = JSON.stringify(row)
      for (const leak of ['secret-pkg-name', 'GHSA', 'CVE-', 'secret advisory', 'private/path']) assert.ok(!text.includes(leak), `${visibility} row leaked ${leak}`)
      assert.deepEqual(validate({ generatedAt: 'x', renderedAt: 'x', repos: [row] }, schema), [])
    }
  })
  it('a private archived repository keeps archived: true on its redacted row; a live one carries no flag (plan row 1.200)', async () => {
    const full = fixture.repos[0]
    assert.equal(redactRepo({ ...full, archived: true }).archived, true)
    assert.ok(!('archived' in redactRepo(full)))
    const json = (archived) => (args) => {
      const row = fakeJson('private', () => [[]])(args)
      return args[args.length - 1] === 'repos/o/p' ? { ...row, archived } : row
    }
    const arch = await collectRepo('o/p', now, { json: json(true), log: () => {} })
    assert.equal(arch.archived, true)
    assert.equal(arch.redacted, true)
    assert.deepEqual(validate({ generatedAt: 'x', renderedAt: 'x', repos: [arch] }, schema), [])
    const live = await collectRepo('o/p', now, { json: json(false), log: () => {} })
    assert.ok(!('archived' in live))
  })
  it('reads every page of alerts', async () => {
    const asked = []
    const json = (args) => {
      asked.push(args.join(' '))
      return [[alert('critical', 100)], [alert('critical', 100)]]
    }
    assert.equal(alertsOverdue('o/p', now, json), 2)
    assert.match(asked[0], /--paginate --slurp .*dependabot\/alerts\?state=open&per_page=100/)
  })
  it('a token that cannot read the alerts gives UNKNOWN (null), never 0, and the row still renders', async () => {
    const denied = () => {
      throw Object.assign(new Error('x'), { stderr: 'gh: Resource not accessible by personal access token (HTTP 403)' })
    }
    const logged = []
    const row = await collectRepo('o/p', now, { json: fakeJson('public', denied), log: (l) => logged.push(l) })
    assert.equal(row.unavailable, undefined, 'the repository row survives')
    assert.strictEqual(row.alertsOverdue, null)
    assert.ok(logged.some((l) => /Dependabot alerts for o\/p/.test(l) && /HTTP 403/.test(l)), logged.join('\n'))
    assert.deepEqual(validate({ generatedAt: 'x', renderedAt: 'x', repos: [row] }, schema), [])
    const md = render({ generatedAt: '2026-11-16T12:00:00Z', renderedAt: '2026-11-16T12:00:00Z', repos: [row] })
    assert.match(md, /Dependabot alerts past target UNKNOWN/)
    assert.doesNotMatch(md, /0 Dependabot alerts past target/)
  })
  it('renders the count per repository, UNKNOWN where unread, and the fleet total with its unknowns', () => {
    const md = render(fixture)
    assert.match(md, /· 1 Dependabot alerts past target · vendored kit none/)
    assert.match(md, /career-portfolio.*\n\nmain \*\*red\*\*.*· Dependabot alerts past target UNKNOWN \(token cannot read alerts\) ·/)
    assert.match(md, /\(private, counts only\).* · 2 Dependabot alerts past target/)
    assert.match(summaryLine(fixture), /Dependabot alerts past target UNKNOWN \(3 counted, 2 repos not read\)/)
    assert.match(digest(fixture), /Dependabot alerts past target UNKNOWN \(3 counted, 2 repos not read\)/)
  })
  it('an older snapshot without the field reads UNKNOWN, not 0', () => {
    const old = structuredClone(fixture)
    for (const r of old.repos) delete r.alertsOverdue
    assert.match(summaryLine(old), /dependabot red, Dependabot alerts past target UNKNOWN \(0 counted, \d+ repos not read\), /)
    assert.doesNotMatch(render(old), /\b0 Dependabot alerts past target/)
  })
  it('one repository at 0 and others unread does not lead with 0', () => {
    const mixed = { generatedAt: 'x', renderedAt: 'x', repos: [0, null, null, null].map((n, i) => ({ slug: `o/r${i}`, redacted: true, mainRed: false, openPrCount: 0, lapsedBacklogCount: 0, dependabotRedCount: 0, alertsOverdue: n })) }
    assert.match(summaryLine(mixed), /dependabot red, Dependabot alerts past target UNKNOWN \(0 counted, 3 repos not read\), /)
    assert.doesNotMatch(summaryLine(mixed), /, 0 Dependabot alerts past target/)
  })
  it('an unreadable repository counts as not read, so a fleet with one never leads with 0', () => {
    const fleet = { generatedAt: 'x', renderedAt: 'x', repos: [{ slug: 'o/a', redacted: true, mainRed: false, openPrCount: 0, lapsedBacklogCount: 0, dependabotRedCount: 0, alertsOverdue: 0 }, { slug: 'o/b', unavailable: 'unreadable' }] }
    assert.match(summaryLine(fleet), /Dependabot alerts past target UNKNOWN \(0 counted, 1 repos not read\)/)
  })
  it('tells alerts switched off, an archived repository, a token gap and a other failure apart by fixed words', async () => {
    assert.equal(alertsUnreadReason('gh: Dependabot alerts are disabled for this repository. (HTTP 403)'), 'alerts-off')
    assert.equal(alertsUnreadReason('gh: Repository was archived so is read-only. (HTTP 403)'), 'archived')
    assert.equal(alertsUnreadReason('gh: Resource not accessible by personal access token (HTTP 403)'), 'no-token-access')
    assert.equal(alertsUnreadReason('gh: Not Found (HTTP 404)'), 'no-token-access')
    assert.equal(alertsUnreadReason('gh: connection reset'), 'read-error')
    // Rate limits answer 403 too; each wording is its own case, and none may fall to a token gap.
    assert.equal(alertsUnreadReason('gh: API rate limit exceeded for user ID 12345. (HTTP 403)'), 'rate-limited')
    assert.equal(alertsUnreadReason('gh: You have exceeded a secondary rate limit. Please wait a few minutes before you try again. (HTTP 403)'), 'rate-limited')
    assert.equal(alertsUnreadReason('gh: You have triggered an abuse detection mechanism. (HTTP 403)'), 'rate-limited')
    assert.equal(alertsUnreadReason('gh: Too Many Requests (HTTP 429)'), 'rate-limited')
    const deny = (text) => () => { throw Object.assign(new Error('x'), { stderr: text }) }
    const pub = await collectRepo('o/p', now, { json: fakeJson('public', deny('gh: Dependabot alerts are disabled for this repository. (HTTP 403)')), log: () => {} })
    assert.equal(pub.alertsUnread, 'alerts-off')
    assert.match(render({ generatedAt: '2026-11-16T12:00:00Z', renderedAt: '2026-11-16T12:00:00Z', repos: [pub] }), /Dependabot alerts past target UNKNOWN \(alerts are off\)/)
    const priv = await collectRepo('o/p', now, { json: fakeJson('private', deny('gh: Dependabot alerts are disabled for this repository. (HTTP 403)')), log: () => {} })
    assert.ok(!('alertsUnread' in priv) && priv.alertsOverdue === null, 'a private row says UNKNOWN and nothing about why')
    assert.deepEqual(validate({ generatedAt: 'x', renderedAt: 'x', repos: [pub, priv] }, schema), [])
    assert.deepEqual(readAlerts('o/p', now, () => [[]], () => {}), { count: 0, why: null })
    const limited = await collectRepo('o/p', now, { json: fakeJson('public', deny('gh: API rate limit exceeded for user ID 12345. (HTTP 403)')), log: () => {} })
    assert.equal(limited.alertsUnread, 'rate-limited')
    assert.deepEqual(validate({ generatedAt: 'x', renderedAt: 'x', repos: [limited] }, schema), [])
    assert.match(render({ generatedAt: '2026-11-16T12:00:00Z', renderedAt: '2026-11-16T12:00:00Z', repos: [limited] }), /Dependabot alerts past target UNKNOWN \(rate limit hit\)/)
  })
  it('a private repository failure with no HTTP status logs the fixed words "read failed", never the text', async () => {
    const logs = []
    const json = () => { throw Object.assign(new Error('x'), { stderr: 'gh: secret-repo-detail: connection reset' }) }
    await collectRepo('o/p', now, { json: fakeJson('private', json), log: (l) => logs.push(l) })
    assert.ok(logs.some((l) => /Dependabot alerts for o\/p: read failed$/.test(l)), logs.join('\n'))
    assert.ok(!logs.join('\n').includes('secret-repo-detail'))
  })
  it('a failed alert read on a private repository logs only the HTTP status, never the error text', async () => {
    const SECRET = 'secret-repo-detail'
    const denied = () => {
      throw Object.assign(new Error('x'), { stderr: `gh: ${SECRET}: Dependabot alerts are disabled for this repository. (HTTP 403)` })
    }
    const priv = []
    await collectRepo('o/p', now, { json: fakeJson('private', denied), log: (l) => priv.push(l) })
    assert.ok(priv.some((l) => /Dependabot alerts for o\/p: HTTP 403$/.test(l)), priv.join('\n'))
    assert.ok(!priv.join('\n').includes(SECRET))
    const pub = []
    await collectRepo('o/p', now, { json: fakeJson('public', denied), log: (l) => pub.push(l) })
    assert.ok(pub.join('\n').includes(SECRET), 'a public repository keeps the detail')
    const local = []
    await collectRepo('o/p', now, { json: fakeJson('private', denied), log: (l) => local.push(l), includePrivate: true })
    assert.ok(local.join('\n').includes(SECRET), '--include-private (the local wrapper) keeps the detail')
  })
  it('a fleet with every repository read and none overdue says 0', () => {
    const clean = { generatedAt: 'x', renderedAt: 'x', repos: [{ slug: 'o/a', redacted: true, mainRed: false, openPrCount: 0, lapsedBacklogCount: 0, dependabotRedCount: 0, alertsOverdue: 0 }] }
    assert.match(summaryLine(clean), /0 Dependabot alerts past target, /)
  })
})

describe('fleet-status.yml', () => {
  const text = readFileSync(new URL('../.github/workflows/fleet-status.yml', import.meta.url), 'utf8')
  it('runs every 2 hours at :30 and on demand, never on a pull request', () => {
    const triggers = workflowTriggers(text)
    assert.deepEqual(triggers.events, ['schedule', 'workflow_dispatch'])
    assert.match(text, /cron: '30 \*\/2 \* \* \*'/)
    assert.match(text, /--carry-branches/, 'the 2-hourly run is light')
  })
  it('uses the read token, force-with-lease and the ops-report topic', () => {
    assert.match(text, /secrets\.FLEET_READ_TOKEN/)
    assert.match(text, /git push --force-with-lease origin status/)
    assert.match(text, /https:\/\/ntfy\.gorfed\.net\/ops-report/)
  })
  it('lets no earlier failure switch a step off, except the first two that nothing precedes', () => {
    const steps = text.split(/\n {6}- /).slice(1)
    const names = steps.map((s) => s.split('\n')[0])
    assert.ok(steps.length >= 7, names.join(', '))
    // Everything up to and including the read itself (checkout, setup-node, the token check, the quota note
    // before the read, the read) runs only when everything before it passed. After the read, every step
    // runs even when one failed. The ntfy digest adds one condition: it goes out only on the run that did the full read.
    const read = names.findIndex((n) => n.startsWith('name: Read the fleet'))
    assert.ok(read >= 4, names.join(', '))
    for (const step of steps.slice(read + 1)) assert.match(step, /if: \$\{\{ !cancelled\(\)( && steps\.read\.outputs\.digest != 'no')? \}\}/, step.split('\n')[0])
  })
})

describe('hygiene rows', () => {
  const now = Date.parse('2026-11-13T12:00:00Z')
  it('a hosted run has no local object: the Mac rows say "not measured", never 0', () => {
    const hosted = structuredClone(fixture)
    delete hosted.local
    delete hosted.dirtyLocal
    const rows = Object.fromEntries(hygiene(hosted).map((h) => [h.row, h.count]))
    for (const row of ['Dirty clones', 'Clones behind origin', 'Installed tools behind main', 'Worktrees over 7 days', 'Sessions idle over 24 h']) assert.equal(rows[row], null, row)
    assert.equal(rows['PRs idle over 3 days'], 1)
    assert.match(render(hosted), /\| Dirty clones \| not measured \|/)
  })
  it('an older snapshot without a hosted field is not measured, not 0', () => {
    const old = structuredClone(fixture)
    delete old.repos[1].idlePrs
    assert.equal(hygiene(old).find((h) => h.row === 'PRs idle over 3 days').count, null)
  })
  it('counts the fixture and a null local row stays not measured', () => {
    const rows = Object.fromEntries(hygiene(fixture).map((h) => [h.row, h.count]))
    assert.deepEqual(rows, { 'Dirty clones': 1, 'Clones behind origin': 1, 'Installed tools behind main': 1, 'Branches with no PR': 2, 'Worktrees over 7 days': 1, 'PRs idle over 3 days': 1, 'Sessions idle over 24 h': null, 'Backlog entries past reviewBy': 2, 'Duplicate PRs per backlog id': 1 })
    assert.match(render(fixture), /Sessions idle over 24 h: not measured/)
    assert.match(render(fixture), /Installed tools behind main: capacity check \(~\/\.desk\/capacity-app\/capacity\.mjs: 3 behind, copy of gorfednet\.github\/capacity\/capacity\.mjs\)/)
    assert.match(render(fixture), /\| Installed tools behind main \| 1 \|/)
  })
  it('idlePrs keeps only PRs untouched over 3 days', () => {
    const at = (d) => new Date(now - d * 86_400_000).toISOString()
    assert.equal(idlePrs([{ number: 1, updatedAt: at(3.5) }], now).length, 1, '3.5 days is over 3')
    assert.equal(idlePrs([{ number: 1, updatedAt: at(3) }, { number: 2, updatedAt: at(2.9) }], now).length, 0, 'exactly 3 days is not over 3')
    assert.equal(idlePrs([{ number: 1, updatedAt: at(4) }, { number: 2, updatedAt: at(1) }], now).length, 1)
  })
  it('duplicatePrs needs two PRs naming the same whole backlog id, and ignores short or partial ids', () => {
    const prs = [
      { number: 1, title: 'fix fleet-registry-sync', headRefName: 'a' },
      { number: 2, title: 'x', headRefName: 'claude/fleet-registry-sync' },
      { number: 3, title: 'fleet-registry-sync-v2 docs', headRefName: 'b' },
      { number: 4, title: 'ci pool', headRefName: 'c' },
      { number: 5, title: 'ci pool again', headRefName: 'd' },
    ]
    assert.deepEqual(duplicatePrs(prs, ['fleet-registry-sync', 'ci-pool', 'pool']), [{ id: 'fleet-registry-sync', prs: [1, 2] }])
  })
  it('idleSessions is null for a missing store or no readable file, and skips archived and recent sessions', () => {
    assert.equal(idleSessions(join(tmpdir(), 'no-such-sessions-dir'), now), null)
    const dir = mkdtempSync(join(tmpdir(), 'sessions-'))
    mkdirSync(join(dir, 'a', 'b'), { recursive: true })
    assert.equal(idleSessions(dir, now), null)
    const put = (name, s) => writeFileSync(join(dir, 'a', 'b', name), JSON.stringify(s))
    put('local_old.json', { sessionId: 'local_old', title: 't', lastActivityAt: now - 30 * 3_600_000 })
    put('local_new.json', { sessionId: 'local_new', lastActivityAt: now - 3_600_000 })
    put('local_arch.json', { sessionId: 'local_arch', isArchived: true, lastActivityAt: now - 99 * 3_600_000 })
    assert.deepEqual(idleSessions(dir, now), [{ id: 'local_old', title: 't', idleHours: 30 }])
    symlinkSync('/nonexistent-dir', join(dir, 'a', 'dangling'))
    assert.equal(idleSessions(dir, now), null, 'a dangling entry makes the row not measured, not a throw')
    rmSync(join(dir, 'a', 'dangling'))
    if (process.getuid?.() !== 0) {
      mkdirSync(join(dir, 'a', 'locked'))
      chmodSync(join(dir, 'a', 'locked'), 0o000)
      assert.equal(idleSessions(dir, now), null, 'an unreadable session directory makes the row not measured, not a throw')
      chmodSync(join(dir, 'a', 'locked'), 0o755)
      rmSync(join(dir, 'a', 'locked'), { recursive: true })
    }
    put('local_bad.json', { sessionId: 'local_bad', lastActivityAt: 'yesterday' })
    assert.equal(idleSessions(dir, now), null, 'one session with an unreadable time makes the row not measured')
  })
  it('dirty, behind and old-worktree rows read real git state', () => {
    const root = mkdtempSync(join(tmpdir(), 'clones-'))
    const sh = (cwd, ...a) => spawnSync('git', ['-c', 'user.email=a@b.c', '-c', 'user.name=t', ...a], { cwd, encoding: 'utf8' })
    const origin = join(root, 'origin.git')
    sh(root, 'init', '-q', '--bare', '-b', 'main', origin)
    const clones = join(root, 'clones')
    mkdirSync(clones)
    const c = join(clones, 'c')
    sh(clones, 'clone', '-q', origin, 'c')
    sh(c, 'commit', '-q', '--allow-empty', '-m', 'one')
    sh(c, 'push', '-q', 'origin', 'main')
    assert.deepEqual(dirtyClones(clones).dirty, [])
    assert.deepEqual(behindClones(clones).behind, [])
    // planted: an untracked file, a second clone pushing ahead, and a worktree
    writeFileSync(join(c, 'x'), 'x')
    assert.equal(dirtyClones(clones).dirty[0].uncommitted, 1)
    const other = join(root, 'other')
    sh(root, 'clone', '-q', origin, 'other')
    sh(other, 'commit', '-q', '--allow-empty', '-m', 'two')
    sh(other, 'push', '-q', 'origin', 'main')
    assert.deepEqual(behindClones(clones).behind, [{ dir: 'c', branch: 'main', behind: 1 }])
    const wt = join(root, 'wt')
    sh(c, 'worktree', 'add', '-q', '-b', 'w', wt)
    assert.deepEqual(oldWorktrees(clones, Date.now()).old, [])
    assert.equal(oldWorktrees(clones, Date.now() + 7.5 * 86_400_000).old.length, 1, '7.5 days is over 7')
    assert.deepEqual(oldWorktrees(clones, Date.now() + 6.9 * 86_400_000).old, [])
    const later = oldWorktrees(clones, Date.now() + 8 * 86_400_000).old
    assert.equal(later.length, 1)
    assert.ok(later[0].ageDays >= 8)
    // a clone with no local default branch is skipped, not unreadable
    const nb = join(clones, 'nb')
    sh(clones, 'clone', '-q', origin, 'nb')
    sh(nb, 'checkout', '-q', '-b', 'x')
    sh(nb, 'branch', '-q', '-D', 'main')
    assert.deepEqual(behindClones(clones, { fetch: false }).unread, [])
    assert.deepEqual(behindClones(clones, { fetch: false }).behind.map((b) => b.dir), ['c'])
    rmSync(nb, { recursive: true })
    // a linked worktree that sits beside the clones is one worktree, not another clone to count behind
    sh(c, 'worktree', 'add', '-q', '-b', 'w2', join(clones, 'w2'))
    assert.deepEqual(behindClones(clones, { fetch: false }).behind.map((b) => b.dir), ['c'])
    assert.equal(oldWorktrees(clones, Date.now() + 8 * 86_400_000).old.length, 2)
    // a clone git cannot read is reported unread, not clean
    mkdirSync(join(clones, 'broken', '.git'), { recursive: true })
    assert.deepEqual(behindClones(clones, { fetch: false }).unread, ['broken'])
    assert.deepEqual(oldWorktrees(clones).unread, ['broken'])
    assert.deepEqual(dirtyClones(clones).unread, ['broken'])
  })
  it('collectLocal nulls every row it could not trust: broken clone, failed fetch, no fetch, empty root', () => {
    const root = mkdtempSync(join(tmpdir(), 'collect-'))
    const none = join(root, 'no-sessions')
    assert.deepEqual(Object.values(collectLocal(root, { sessionsDir: none })).slice(1, 3), [null, null], 'an empty clone root is not a clean fleet')
    const sh = (cwd, ...a) => spawnSync('git', ['-c', 'user.email=a@b.c', '-c', 'user.name=t', ...a], { cwd, encoding: 'utf8' })
    const clones = join(root, 'clones')
    mkdirSync(clones)
    sh(clones, 'init', '-q', '-b', 'main', 'c')
    sh(join(clones, 'c'), 'commit', '-q', '--allow-empty', '-m', 'one')
    // no origin: the fetch fails, so behind is not measured; the other rows are
    const failed = collectLocal(clones, { sessionsDir: none })
    assert.equal(failed.behindClones, null)
    assert.deepEqual(failed.behindFetchFailed, ['c'])
    assert.equal(failed.idleSessions, null)
    assert.ok(Array.isArray(failed.dirtyClones))
    assert.equal(collectLocal(clones, { fetch: false, sessionsDir: none }).behindClones, null, 'refs not refreshed is not a measurement')
    mkdirSync(join(clones, 'broken', '.git'), { recursive: true })
    const broke = collectLocal(clones, { sessionsDir: none })
    assert.equal(broke.dirtyClones, null)
    assert.equal(broke.oldWorktrees, null)
    assert.ok(broke.unread.includes('broken'))
  })
  it('the digest line leads with the not-measured count and is not cut', () => {
    const line = digest(fixture).split('\n').find((l) => l.startsWith('Hygiene:'))
    assert.match(line, /^Hygiene: 1 rows not measured; /)
    assert.ok(line.length > 150 && /reviewBy/.test(line), line)
  })
})

describe('a failed Dependabot updater run (plan row 1.601)', () => {
  const RUNS = JSON.parse(readFileSync(new URL('./fixtures/updater-failed-runs.json', import.meta.url), 'utf8'))
  const UPDATER = { id: 12, name: 'Dependabot Updates', path: 'dynamic/dependabot/dependabot-updates', state: 'active' }
  const collect = (visibility, runs = RUNS, { onHead = runs, workflows = [UPDATER], calls = [], updaterError = null } = {}) => collectRepo('gorfednet/sample-app', new Date('2026-12-22T12:00:00Z'), {
    log: () => {},
    json: (args) => {
      const path = args[0] === 'pr' ? 'pr list' : args[args.length - 1]
      calls.push(path)
      if (path === 'repos/gorfednet/sample-app') return { private: visibility !== 'public', visibility, default_branch: 'main' }
      if (path === 'pr list') return []
      if (path.includes('/branches')) return [[{ name: 'main' }]]
      if (path.includes('/contents/') || path.includes('/releases/')) throw Object.assign(new Error('HTTP 404'), { stderr: 'HTTP 404' })
      if (path.endsWith('/workflows?per_page=100')) return { workflows }
      if (updaterError && path.includes('/workflows/12/runs?')) throw new Error(updaterError)
      if (path.includes('/workflows/12/runs?created=%3E%3D2026-12-15&')) return [{ workflow_runs: runs.filter((r) => r.workflow_id === 12) }]
      if (path.includes('/commits/main')) return { sha: 'abc' }
      if (path.includes('/dependabot/alerts')) return [[]]
      if (path.includes('/actions/runs?head_sha=abc')) return [{ workflow_runs: onHead }]
      if (path.endsWith('/status')) return { state: 'pending', statuses: [] }
      throw new Error(`unexpected call ${args.join(' ')}`)
    },
  })
  const statusOf = (row) => ({ generatedAt: '2026-12-22T12:00:00Z', renderedAt: '2026-12-22T12:00:00Z', repos: [row] })
  for (const visibility of ['public', 'private']) {
    it(`with green CI is no red main and one dependency-updates line (${visibility})`, async () => {
      const row = await collect(visibility)
      assert.equal(row.unavailable, undefined)
      assert.equal(row.mainRed, false)
      assert.equal(row.updaterFailed, 1)
      const status = statusOf(row)
      assert.deepEqual(validate(status, schema), [])
      const md = render(status)
      assert.match(summaryLine(status), /, 0 red mains,/)
      assert.doesNotMatch(md, /main \*\*red\*\*/)
      assert.equal(md.match(/^Dependency updates failing: .*$/gm).length, 1)
      assert.match(md, /^Dependency updates failing: 1 in the last 7 days, in 1 repository \(sample-app 1\)\. Not counted as red mains\.$/m)
      assert.doesNotMatch(digest(status), /Red main/)
      assert.ok(!JSON.stringify(row).includes('left-pad'), 'the job title is not published')
    })
    it(`beside a failed push run is still a red main (${visibility})`, async () => {
      const row = await collect(visibility, RUNS.map((r) => (r.event === 'push' ? { ...r, conclusion: 'failure' } : r)))
      assert.equal(row.mainRed, true)
      assert.match(digest(statusOf(row)), /^Red main: sample-app$/m)
    })
  }
  it('stays on the line after main has moved on to a head with no updater run', async () => {
    const row = await collect('public', RUNS, { onHead: RUNS.filter((r) => r.event === 'push') })
    assert.equal(row.mainRed, false)
    assert.equal(row.updaterFailed, 1)
  })
  it('a failed read of the updater runs is "not read" and keeps the red main; a rate limit still fails the row', async () => {
    const red = RUNS.map((r) => (r.event === 'push' ? { ...r, conclusion: 'failure' } : r))
    const row = await collect('private', red, { updaterError: 'gh: secret detail (HTTP 502)' })
    assert.equal(row.mainRed, true)
    assert.ok(!('updaterFailed' in row))
    assert.deepEqual(validate(statusOf(row), schema), [])
    assert.match(render(statusOf(row)), /^Dependency updates failing: not measured\.$/m)
    assert.equal((await collect('private', red, { updaterError: 'API rate limit exceeded (HTTP 403)' })).unavailable, 'GitHub rate limit exceeded')
  })
  it('costs no request in a repository with no updater', async () => {
    const calls = []
    const row = await collect('public', RUNS.slice(0, 1), { workflows: [{ id: 11, name: 'Dependabot Updates', path: '.github/workflows/ci.yml', state: 'active' }], calls })
    assert.equal(row.updaterFailed, 0)
    assert.ok(!calls.some((c) => c.includes('created=')), calls.join('\n'))
  })
  it('updaterLine says none, and names rows it has no count for instead of reading them as 0', () => {
    assert.equal(updaterLine({ repos: [{ slug: 'gorfednet/a', updaterFailed: 0 }] }), 'Dependency updates failing: none in the last 7 days.')
    assert.equal(updaterLine({ repos: [{ slug: 'gorfednet/a', updaterFailed: 0 }, { slug: 'gorfednet/b' }] }), 'Dependency updates failing: none found in the last 7 days. 1 repository not read.')
    assert.equal(updaterLine({ repos: [{ slug: 'gorfednet/b' }] }), 'Dependency updates failing: not measured.')
    assert.equal(updaterLine({ repos: [{ slug: 'gorfednet/a', updaterFailed: 2 }, { slug: 'gorfednet/b', updaterFailed: 1 }, { slug: 'o/c', unavailable: 'x' }] }), 'Dependency updates failing: 3 in the last 7 days, in 2 repositories (a 2, b 1). Not counted as red mains. 1 repository not read.')
  })
})

describe('the 2-hourly light run (plan row 1.14)', () => {
  it('STATUS.md says when the carried branch list was read', () => {
    const light = { ...fixture, carried: true, branchesReadAt: '2026-11-13T11:30:00Z' }
    assert.match(render(light), /Branches with no PR are as of /)
    assert.doesNotMatch(render({ ...fixture, carried: false, branchesReadAt: '2026-11-13T11:30:00Z' }), /Branches with no PR are as of/)
  })
  const notFound = () => Object.assign(new Error('HTTP 404'), { stderr: 'HTTP 404' })
  const fakeJson = (calls) => (args) => {
    calls.push(args.join(' '))
    const path = args[0] === 'pr' ? 'pr list' : args[args.length - 1]
    if (path === 'repos/o/p') return { private: false, visibility: 'public', default_branch: 'main' }
    if (path === 'pr list') return []
    if (path.includes('/branches')) return [[{ name: 'main' }, { name: 'old' }]]
    if (path.includes('/contents/')) throw notFound()
    if (path.endsWith('/workflows?per_page=100')) return { workflows: [] }
    if (path.includes('/commits/main')) return { sha: 'abc' }
    if (path.includes('/actions/runs') ) return [{ workflow_runs: [] }]
    if (path.includes('/status')) return { state: 'success', statuses: [] }
    throw new Error(`unexpected call ${args.join(' ')}`)
  }
  it('keeps the earlier branch list and never lists or compares branches', async () => {
    const calls = []
    const carried = [{ branch: 'old', ahead: 3 }]
    const row = await collectRepo('o/p', new Date('2026-11-13T12:00:00Z'), { json: fakeJson(calls), log: () => {}, carryBranches: carried })
    assert.deepEqual(row.branchesAhead, carried)
    // A branch that has since gained a PR drops out of the carried list.
    const withPr = (args) => (args[0] === 'pr' ? [{ number: 9, title: 't', createdAt: '2026-11-13T00:00:00Z', updatedAt: '2026-11-13T00:00:00Z', labels: [], isDraft: false, headRefName: 'old', headRefOid: 'f'.repeat(40), body: '', author: { login: 'x' } }] : args.includes('--paginate') && String(args.at(-1)).includes('/comments') ? [[]] : fakeJson([])(args))
    const row2 = await collectRepo('o/p', new Date('2026-11-13T12:00:00Z'), { json: withPr, log: () => {}, carryBranches: carried })
    assert.deepEqual(row2.branchesAhead, [])
    assert.ok(!calls.some((c) => c.includes('/branches')), calls.join('\n'))
  })
  it('a prior read older than 23 hours is not carried: the run is full and says so', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fs-carry-'))
    const prior = join(dir, 'prior.json')
    writeFileSync(prior, JSON.stringify({ branchesReadAt: '2020-01-01T00:00:00Z', repos: [] }))
    const r = spawnSync(process.execPath, ['scripts/fleet-status.mjs', '--only', 'nobody/nothing', '--carry-branches', prior, '--out', join(dir, 'o.json')], { encoding: 'utf8', env: { ...process.env, GH_TOKEN: '' } })
    assert.equal(r.status, 0, r.stderr) // zero repos matched: an empty full read
    const out = JSON.parse(readFileSync(join(dir, 'o.json'), 'utf8'))
    assert.equal(out.carried, false)
    assert.ok(Date.now() - Date.parse(out.branchesReadAt) < 60000)
  })
  it('a redacted private row is carried by its count, so private repositories cost no branch calls either', () => {
    const m = carryMap({ repos: [{ slug: 'o/private', redacted: true, noPrCount: 2 }, { slug: 'o/pub', branchesAhead: [{ branch: 'b', ahead: 1 }] }, { slug: 'o/gone', unavailable: 'x' }] })
    assert.equal(m.get('o/private').length, 2)
    assert.deepEqual(redactRepo({ slug: 'o/private', branchesAhead: m.get('o/private'), openPrs: [], lapsedBacklog: [], idlePrs: [], duplicatePrs: [], lastDeploy: null, incidents7d: 0, dependabotRed: [], kitVersion: null, mainRed: false, defaultBranch: 'main' }).noPrCount, 2)
    assert.equal(m.get('o/pub').length, 1)
    assert.equal(m.get('o/gone'), undefined)
  })
  it('a full run (no carry) does list branches', async () => {
    const calls = []
    await collectRepo('o/p', new Date('2026-11-13T12:00:00Z'), { json: fakeJson(calls), log: () => {} }).catch(() => {})
    assert.ok(calls.some((c) => c.includes('/branches')))
  })
  it('mapLimit keeps input order and never runs more than the limit at once', async () => {
    let live = 0
    let peak = 0
    const out = await mapLimit([5, 1, 4, 2, 3, 0], 2, async (n) => {
      live += 1
      peak = Math.max(peak, live)
      await new Promise((r) => setTimeout(r, n))
      live -= 1
      return n * 10
    })
    assert.deepEqual(out, [50, 10, 40, 20, 30, 0])
    assert.equal(peak, 2)
  })
})

describe('the plan of record comes from gorfednet/ops (plan row 1.30)', () => {
  const b64 = (t) => ({ encoding: 'base64', content: Buffer.from(t).toString('base64') })
  const notFound = () => Object.assign(new Error('gh: Not Found (HTTP 404)'), { stderr: 'gh: Not Found (HTTP 404)' })
  const reader = (answers, calls = []) => (args) => {
    calls.push(args[1])
    const a = answers[args[1]]
    if (a instanceof Error) throw a
    if (a === undefined) throw notFound()
    return b64(a)
  }
  const url = (ref) => `repos/${PLAN_SOURCE.slug}/contents/${PLAN_SOURCE.path}?ref=${ref}`

  it('reads desk-log first, where Desk edits it', () => {
    const calls = []
    assert.deepEqual(readPlanOfRecord(reader({ [url('desk-log')]: '| 1.30 | x |', [url('main')]: 'stale' }, calls), () => {}), { text: '| 1.30 | x |', ref: 'desk-log' })
    assert.deepEqual(calls, [url('desk-log')])
  })
  it('falls back to main when desk-log has no copy, and to null when neither does', () => {
    assert.deepEqual(readPlanOfRecord(reader({ [url('main')]: 'main copy' }), () => {}), { text: 'main copy', ref: 'main' })
    assert.equal(readPlanOfRecord(reader({}), () => {}), null)
  })
  it('warns on an error that is not a 404 and still tries the next ref', () => {
    const logs = []
    const r = readPlanOfRecord(reader({ [url('desk-log')]: new Error('gh: Bad credentials (HTTP 401)'), [url('main')]: 'main copy' }), (l) => logs.push(l))
    assert.equal(r.ref, 'main')
    assert.match(logs[0], /::warning::inventory: plan of record unreadable at gorfednet\/ops@desk-log: gh: Bad credentials/)
  })
})

describe('repository faces (first-release rule, plan row 1.66)', () => {
  const now = new Date('2026-11-20T12:00:00Z')
  const repo = { default_branch: 'main', description: 'A tool', homepage: 'https://example.org', topics: ['a'] }
  const notFound = () => Object.assign(new Error('gh: Not Found (HTTP 404)'), { stderr: 'gh: Not Found (HTTP 404)' })
  const answer = (release, cmp) => (args) => {
    const path = args[args.length - 1]
    if (path.endsWith('/releases/latest')) return release === null ? (() => { throw notFound() })() : release
    if (path.includes('/compare/')) return cmp
    throw new Error(`unexpected call ${args.join(' ')}`)
  }
  it('reads the fields as set or not, topics as a count, and a release with no later commits as 0 days', () => {
    const face = readFace('o/p', repo, now, answer({ tag_name: 'v1.0.0' }, { ahead_by: 0, commits: [] }))
    assert.deepEqual(face, { description: true, homepage: true, topics: 1, release: 'v1.0.0', unreleasedDays: 0 })
    assert.deepEqual(readFace('o/p', { default_branch: 'main', description: '  ', homepage: '', topics: [] }, now, answer(null)), { description: false, homepage: false, topics: 0, release: null, unreleasedDays: null })
  })
  it('ages the oldest commit after the release', () => {
    const cmp = { ahead_by: 3, commits: [{ commit: { committer: { date: '2026-11-01T12:00:00Z' } } }] }
    assert.equal(readFace('o/p', repo, now, answer({ tag_name: 'v1.0.0' }, cmp)).unreleasedDays, 19)
  })
  it('ages from the first merge commit, not an older branch commit that came in with it', () => {
    const cmp = { ahead_by: 2, commits: [
      { parents: [{}], commit: { committer: { date: '2026-10-01T12:00:00Z' } } },
      { parents: [{}, {}], commit: { committer: { date: '2026-11-19T12:00:00Z' } } },
    ] }
    assert.equal(readFace('o/p', repo, now, answer({ tag_name: 'v1.0.0', published_at: '2026-10-20T12:00:00Z' }, cmp)).unreleasedDays, 1)
  })
  it('never ages from before the release, even from a merge commit that syncs main into a branch', () => {
    const cmp = { ahead_by: 2, commits: [
      { parents: [{}, {}], commit: { committer: { date: '2026-11-05T12:00:00Z' } } },
      { parents: [{}, {}], commit: { committer: { date: '2026-11-19T12:00:00Z' } } },
    ] }
    assert.equal(readFace('o/p', repo, now, answer({ tag_name: 'v1.0.0', published_at: '2026-11-10T12:00:00Z' }, cmp)).unreleasedDays, 10)
  })
  it('ages from a direct push after the release when a merge commit lands later', () => {
    const cmp = { ahead_by: 2, commits: [
      { parents: [{}], commit: { committer: { date: '2026-11-02T12:00:00Z' } } },
      { parents: [{}, {}], commit: { committer: { date: '2026-11-19T12:00:00Z' } } },
    ] }
    assert.equal(readFace('o/p', repo, now, answer({ tag_name: 'v1.0.0', published_at: '2026-11-01T12:00:00Z' }, cmp)).unreleasedDays, 18)
  })
  it('marks a failed release read unread, and still throws on a rate limit', () => {
    const broken = () => { throw new Error('HTTP 500: boom') }
    assert.equal(readFace('o/p', repo, now, broken).unread, true)
    const limited = () => { throw new Error('gh: API rate limit exceeded (HTTP 403)') }
    assert.throws(() => readFace('o/p', repo, now, limited), /rate limit/)
  })
  const row = (slug, face) => ({ slug, ...(face ? { face } : {}), mainRed: false, openPrs: [], branchesAhead: [], lapsedBacklog: [], dependabotRed: 0 })
  const ok = { description: true, homepage: true, topics: 2, release: 'v1.0.0', unreleasedDays: 3 }
  it('lists each gap, and the near misses are not gaps', () => {
    const status = { repos: [
      row('o/whole', ok),
      row('o/bare', { description: true, homepage: false, topics: 0, release: null, unreleasedDays: null }),
      row('o/stale', { ...ok, unreleasedDays: 15 }),
      row('o/edge', { ...ok, unreleasedDays: 14 }),
      row('o/unread', { ...ok, release: null, unreleasedDays: null, unread: true }),
      row('o/nopf'),
      { slug: 'o/private', redacted: true },
      { slug: 'o/gone', unavailable: 'x' },
    ] }
    const g = faceGaps(status)
    assert.deepEqual(g.gaps, [
      { slug: 'o/bare', missing: ['homepage', 'topics', 'release'] },
      { slug: 'o/stale', missing: ['main ahead of v1.0.0 by 15 days'] },
    ])
    assert.deepEqual({ read: g.read, noFace: g.noFace, unread: g.unread }, { read: 5, noFace: 1, unread: ['o/unread'] })
    const md = renderFace(status)
    assert.match(md, /Read 5 public repositories.*1 other rows carry no face read/)
    assert.match(md, /o\/bare\]\(https:\/\/github.com\/o\/bare\): missing homepage, topics, release/)
    assert.ok(!md.includes('o/private'))
  })
  it('says not measured, never "No gaps", when no row carries a face', () => {
    assert.match(renderFace({ repos: [row('o/a')] }), /Not measured/)
  })
  it('accepts a face in the schema and refuses an unknown field', () => {
    assert.deepEqual(validate({ generatedAt: 'x', renderedAt: 'x', repos: [row('o/a', ok)].map((r) => ({ slug: r.slug, face: r.face })) }, schema), [])
    assert.equal(validate({ generatedAt: 'x', renderedAt: 'x', repos: [{ slug: 'o/a', face: { ...ok, surprise: 1 } }] }, schema).length, 1)
  })
})

describe('the four counts (plan row 1.169)', () => {
  const now = Date.parse('2026-12-01T12:00:00Z')
  const row = (n, extra = {}) => ({ repository: 'o/r', number: n, labels: [], state: 'needs-decision', review: null, checks: null, next: '', reason: 'draft left alone', since: '2026-11-28T12:00:00Z', ...extra })
  const board = (rows) => ({ at: '2026-12-01T11:59:00Z', rows })
  const run = (rows, extra = {}) => fourCounts({ board: board(rows), shipState: { repos: {} }, repos: [], now, ...extra })
  it('says not measured with no board, never four empty lists', () => {
    assert.deepEqual(fourCounts({ board: null, shipState: null, repos: [], now }), { measured: false, why: 'no ship-bot board on this host' })
  })
  it('puts a first Next line that names the owner under Needs owner, and a Desk-first line not', () => {
    const got = run([row(1, { next: 'Owner runs the check on the phone' }), row(2, { next: 'Desk: label it once the owner has read it' }), row(3, { next: 'Michael signs off' })])
    assert.deepEqual(got.needsOwner.map((x) => x.number).sort(), [1, 3])
    assert.equal(got.needsOwner.find((x) => x.number === 1).ageDays, 3)
    assert.equal(got.inReview.some((x) => x.number === 2), true, 'a Desk step is in review, not the owner\'s')
  })
  it('lists labelled or ready rows under Ready with the blocking reason', () => {
    const got = run([row(4, { labels: ['ready-to-merge'], state: 'waiting', reason: 'checks pending' }), row(5, { state: 'ready', reason: '' }), row(6, { labels: ['ready-to-merge', 'hold'], state: 'held', reason: 'labelled hold' })])
    assert.deepEqual(got.ready.map((x) => [x.number, x.reason]).sort((a, b) => a[0] - b[0]), [[4, 'checks pending'], [5, 'gates pass, not merged yet'], [6, 'hold label: labelled hold']])
    assert.equal(got.inReview.length, 0)
  })
  it('lists unlabelled, unclean rows under In review, not held, own-step, ignored, clean or merged ones', () => {
    const got = run([
      row(7, { review: 'not-run', checks: 'passing', reason: 'review not run' }),
      row(8, { review: 'findings', reason: 'threads open' }),
      row(9, { review: 'clean' }),
      row(10, { state: 'held', labels: ['hold'] }),
      row(11, { state: 'in-progress' }),
      row(12, { reason: 'ignored (author someone is not allowlisted)' }),
      row(15, { draft: true, reason: 'draft ignored (author x is not allowlisted)' }),
      row(16, { reason: 'ignored (no ready-to-merge label)' }),
      row(17, { reason: 'ignored (no ready-to-merge label)', labels: ['dependencies', 'javascript'] }),
      row(13, { state: 'merged' }),
    ])
    assert.deepEqual(got.inReview.map((x) => x.number).sort((a, b) => a - b), [7, 8, 16])
    assert.equal(got.inReview.find((x) => x.number === 16).reason, 'ignored (no ready-to-merge label)')
    assert.match(got.inReview.find((x) => x.number === 7).reason, /^review not-run, checks passing: review not run/)
  })
  it('lists a repository whose main is past lastDeployedSha, a tag repository with work since its release, and nothing else', () => {
    const repos = [
      { slug: 'o/past', mainSha: 'bbbbbbb1', face: undefined },
      { slug: 'o/same', mainSha: 'aaaaaaa1' },
      { slug: 'o/tag', mainSha: 'ccccccc1', face: { release: 'v2.0.0', unreleasedDays: 7 } },
      { slug: 'o/tagunread', face: { release: 'v2.0.0', unreleasedDays: null, unread: true } },
      { slug: 'o/new', mainSha: 'ddddddd1' },
      { slug: 'o/handdeploy', mainSha: 'fffffff1', face: { release: 'v1.0.0', unreleasedDays: 3 } },
      { slug: 'o/gone', unavailable: 'x', mainSha: 'eeeeeee1' },
    ]
    const shipState = { repos: { 'o/past': { lastDeployedSha: 'aaaaaaa1', lastReleasedAt: '2026-11-26T12:00:00Z' }, 'o/same': { lastDeployedSha: 'aaaaaaa1' }, 'o/tag': { lastReleasedAt: '2026-11-20T00:00:00Z' }, 'o/tagunread': { lastReleasedAt: '2026-11-20T00:00:00Z' }, 'o/gone': { lastDeployedSha: 'x' }, 'o/handdeploy': { lastDeployedSha: 'fffffff1', lastReleasedAt: '2026-11-20T00:00:00Z' } } }
    const got = fourCounts({ board: board([]), shipState, repos, now })
    assert.deepEqual(got.mergedNotLive.map((x) => [x.repo, x.ageDays]), [['o/tag', 7], ['o/past', null]])
    assert.match(got.mergedNotLive[1].reason, /^main bbbbbbb differs from the last deployed aaaaaaa$/)
  })
  it('names a redacted repository "(private)"', () => {
    const got = run([row(14, { next: 'Owner decides' })], { repos: [{ slug: 'o/r', redacted: true }] })
    assert.equal(got.needsOwner[0].repo, '(private)')
  })
  it('validates against the schema and renders the lists, or "Not measured" when absent', () => {
    const counts = run([row(1, { next: 'Owner decides' })])
    const withCounts = { ...fixture, fourCounts: counts }
    assert.deepEqual(validate(withCounts, schema), [])
    assert.deepEqual(validate({ ...fixture, fourCounts: { ...counts, surprise: 1 } }, schema).length, 1)
    assert.match(renderFourCounts(withCounts), /### Needs owner: 1\n\n- o\/r#1, 3 d: Owner decides/)
    assert.match(renderFourCounts(fixture), /^## Four counts\n\nNot measured: /)
    assert.match(renderFourCounts({ fourCounts: { measured: false, why: 'no ship-bot board on this host' } }), /Not measured: no ship-bot board on this host\./)
  })
})
