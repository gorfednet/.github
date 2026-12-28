/**
 * Plan row 1.785: a required check that only the ready label starts, in a workflow of its own (`labelStartedChecks`,
 * lib/gates.mjs labelLayout), beside the layout where the label runs every check again. One case per state, whole passes.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { FakeGitHub, HEAD, SLUG, makePr, repoEntry, scenario } from './fakes.mjs'
import { normalizeConfig, validateConfig } from '../lib/config.mjs'
import { cancelledRunsToRerun, evaluateChecks } from '../lib/gates.mjs'

const T = (hhmm) => `2026-10-09T${hhmm}:00Z`
const LABEL = T('11:00')
const BEFORE = T('10:00')
const AFTER = T('11:30')
const STARTED = { workflow: 'e2e.yml', checks: ['e2e-success'] }
/** Workflow runs by id. 1: deploy-check on the push. 2: deploy-check after the label (today's layout). 3: e2e after the label. */
const flow = (id, file, extra = {}) => ({ id, workflow_id: file === 'e2e.yml' ? 77 : 55, path: `.github/workflows/${file}`, event: 'pull_request', head_sha: HEAD, status: 'completed', conclusion: 'success', run_attempt: 1, created_at: id === 1 ? BEFORE : LABEL, updated_at: T('11:40'), ...extra })
const PUSH = flow(1, 'deploy-check.yml')
const LABELLED = flow(2, 'deploy-check.yml')
const E2E = flow(3, 'e2e.yml')
let nextId = 100
const job = (name, runId, started_at, conclusion = 'success', extra = {}) => {
  nextId += 1
  return { name, id: nextId, status: conclusion === null ? 'in_progress' : 'completed', conclusion, started_at, details_url: `https://actions.example/x/actions/runs/${runId}/job/${nextId}`, ...extra }
}
const events = (...times) => times.map((created_at) => ({ event: 'labeled', label: { name: 'ready-to-merge' }, created_at }))
const row = (over = {}) => repoEntry({ expectedChecks: ['check', 'e2e-success'], requireChecksAfterLabel: true, labelStartedChecks: STARTED, ...over })

async function pass({ runs, workflowRuns, labels = [LABEL], statuses = [], over = {}, pr = {}, passes = 1 }) {
  const gh = new FakeGitHub({ pulls: [makePr(pr)], runs, workflowRuns: workflowRuns ?? [], statuses, events: events(...labels) })
  if (workflowRuns === null) gh.listWorkflowRuns = async () => { throw new Error('502') }
  const s = scenario({ github: gh, repos: [row(over)] })
  for (let i = 0; i < passes; i += 1) await s.run()
  const comments = gh.commentsPosted().map((c) => c.body)
  return { gh, s, comments, merged: gh.writes.some((w) => w.name === 'mergePull'), reruns: gh.writes.filter((w) => w.name === 'rerunFailedJobs').map((w) => w.runId) }
}
const merges = async (x) => assert.equal((await pass(x)).merged, true)
const waits = async (x) => {
  const r = await pass(x)
  assert.equal(r.merged, false)
  assert.deepEqual(r.comments, [])
}
const refuses = async (x, pattern) => {
  const r = await pass(x)
  assert.equal(r.merged, false)
  assert.equal(r.comments.length, 1)
  assert.match(r.comments[0], pattern)
  return r
}
const STUCK = /stuck: no result since ready-to-merge was added for [^\n]*e2e-success[^\n]*Take `ready-to-merge` off and put it back/

describe("today's layout: the label runs every check again", () => {
  const today = (conclusion, extra = {}) => ({ runs: [job('check', 2, AFTER), job('e2e-success', 2, AFTER, conclusion)], workflowRuns: [PUSH, LABELLED], ...extra })
  it('no label: not a candidate', () => waits({ ...today('success'), pr: { labels: [] } }))
  it('running', () => waits(today(null)))
  it('green after the label merges', () => merges(today('success')))
  it('a check from before the label still waits while the label run goes', () =>
    waits({ runs: [job('check', 1, BEFORE), job('e2e-success', 1, BEFORE)], workflowRuns: [PUSH, { ...LABELLED, status: 'in_progress', conclusion: null }] }))
  it('e2e-success after the label does not excuse a check from before it', async () => {
    assert.equal((await pass({ runs: [job('check', 1, BEFORE), job('e2e-success', 2, AFTER)], workflowRuns: [PUSH, LABELLED] })).merged, false)
  })
  it('red', () => refuses(today('failure'), /e2e-success \(failure\)/))
  it('cancelled', () => refuses(today('cancelled', { workflowRuns: [PUSH, { ...LABELLED, conclusion: 'failure' }] }), /e2e-success \(cancelled\)/))
  it('skipped', () => refuses(today('skipped'), /e2e-success \(skipped\)/))
  it('absent while the label run goes: waits', () => waits({ runs: [job('check', 2, AFTER)], workflowRuns: [PUSH, { ...LABELLED, status: 'in_progress', conclusion: null }] }))
  it('absent and nothing running: stuck', () => refuses({ runs: [job('check', 2, AFTER)], workflowRuns: [PUSH, LABELLED] }, STUCK))
})

describe('the new layout: the label starts e2e-success alone', () => {
  const now = (conclusion, extra = {}) => ({ runs: [job('check', 1, BEFORE), job('e2e-success', 3, AFTER, conclusion)], workflowRuns: [PUSH, E2E], ...extra })
  const SKIP_ONLY = flow(4, 'e2e.yml', { conclusion: 'skipped', created_at: T('11:45') })

  it('no label: not a candidate', () => waits({ runs: [job('check', 1, BEFORE)], workflowRuns: [PUSH], pr: { labels: [] } }))
  it('check from before the label and e2e-success green after it merge', () => merges(now('success')))
  it('running', () => waits(now(null)))
  it('red', () => refuses(now('failure'), /e2e-success \(failure\)/))
  it('skipped or neutral', async () => {
    for (const c of ['skipped', 'neutral']) await refuses(now(c), new RegExp(`e2e-success \\(${c}\\)[^\\n]*Take`))
  })
  it('cancelled in a run that did not end cancelled: refused, with the way out', () => refuses(now('cancelled', { workflowRuns: [PUSH, { ...E2E, conclusion: 'failure' }] }), /e2e-success \(cancelled\)\. Take/))
  it('the whole run cancelled: rerun once, though check is from before the label', async () => {
    const r = await pass(now('cancelled', { workflowRuns: [PUSH, { ...E2E, conclusion: 'cancelled' }], passes: 2 }))
    assert.equal(r.merged, false)
    assert.deepEqual(r.reruns, [3])
  })
  it('the same with a newer run that only skipped', async () => {
    const r = await pass(now('cancelled', { workflowRuns: [PUSH, { ...E2E, conclusion: 'cancelled' }, SKIP_ONLY] }))
    assert.equal(r.merged, false)
    assert.deepEqual(r.reruns, [3])
  })
  it('a cancelled e2e-success uncovers no older green one when a later run ends green without posting it', () =>
    refuses({ runs: [job('check', 1, BEFORE), job('e2e-success', 3, T('11:10')), job('e2e-success', 5, AFTER, 'cancelled')], workflowRuns: [PUSH, E2E, flow(5, 'e2e.yml', { conclusion: 'cancelled' }), flow(6, 'e2e.yml')] }, /e2e-success \(cancelled\)/))

  it('absent while the e2e run is queued or running: waits', async () => {
    for (const status of ['queued', 'in_progress', 'pending']) await waits({ runs: [job('check', 1, BEFORE)], workflowRuns: [PUSH, { ...E2E, status, conclusion: null }] })
  })
  it('absent and no live e2e run: stuck, with the way out', () => refuses({ runs: [job('check', 1, BEFORE)], workflowRuns: [PUSH] }, STUCK))
  it('absent and the e2e run was cancelled before it started: stuck', () => refuses({ runs: [job('check', 1, BEFORE)], workflowRuns: [PUSH, { ...E2E, conclusion: 'cancelled' }] }, STUCK))
  it('absent and a run held for approval: stuck, not waiting', () => refuses({ runs: [job('check', 1, BEFORE)], workflowRuns: [PUSH, { ...E2E, status: 'waiting', conclusion: null }] }, STUCK))
  it('absent just after the label: waits for the run to register', () => waits({ runs: [job('check', 1, BEFORE)], workflowRuns: [PUSH], labels: [T('11:59')] }))
  it('absent because only a skip-only run came: stuck', () => refuses({ runs: [job('check', 1, BEFORE), job('e2e-not-requested', 4, AFTER, 'skipped')], workflowRuns: [PUSH, SKIP_ONLY] }, STUCK))

  it('label off and on: the old verdict waits for the new run, and is stuck when none comes', async () => {
    const again = [LABEL, T('11:45')]
    await waits(now('success', { labels: again, workflowRuns: [PUSH, E2E, flow(5, 'e2e.yml', { status: 'queued', conclusion: null })] }))
    await refuses(now('success', { labels: again }), STUCK)
  })
  it('the stuck comment is made once for each time the label was added', async () => {
    const gh = new FakeGitHub({ runs: [job('check', 1, BEFORE)], workflowRuns: [PUSH], events: events(LABEL) })
    const s = scenario({ github: gh, repos: [row()] })
    await s.run()
    await s.run()
    assert.equal(gh.commentsPosted().length, 1)
    gh.events = events(LABEL, T('11:30'))
    await s.run()
    await s.run()
    assert.equal(gh.commentsPosted().length, 2)
  })
  it('a push after the label: nothing from the old head counts', async () => {
    const fresh = 'd'.repeat(40)
    const gh = new FakeGitHub({ pulls: [makePr({ head: { sha: fresh, repo: { full_name: SLUG } } })], runs: [], events: events(LABEL) })
    gh.runsBySha = { [HEAD]: now('success').runs, [fresh]: [job('check', 8, AFTER)] }
    gh.workflowRunsBySha = { [HEAD]: [PUSH, E2E], [fresh]: [flow(8, 'deploy-check.yml', { head_sha: fresh }), flow(9, 'e2e.yml', { head_sha: fresh, status: 'in_progress', conclusion: null })] }
    await scenario({ github: gh, repos: [row()] }).run()
    assert.equal(gh.writes.length, 0)
  })

  it('a newer run that only skips changes nothing: green merges, red is refused', async () => {
    const more = job('e2e-not-requested', 4, T('11:45'), 'skipped')
    const x = (c) => { const n = now(c); return { ...n, runs: [...n.runs, more], workflowRuns: [PUSH, E2E, SKIP_ONLY] } }
    await merges(x('success'))
    await refuses(x('failure'), /e2e-success \(failure\)/)
  })
  it('a newer skipped e2e-success is never a pass', () => {
    const n = now('success')
    return refuses({ ...n, runs: [...n.runs, job('e2e-success', 4, T('11:45'), 'skipped')], workflowRuns: [PUSH, E2E, SKIP_ONLY] }, /e2e-success \(skipped\)/)
  })

  it('check must be green in its own right: red, skipped or absent is refused', async () => {
    const e2e = job('e2e-success', 3, AFTER)
    for (const c of ['failure', 'skipped']) await refuses({ runs: [job('check', 1, BEFORE, c), e2e], workflowRuns: [PUSH, E2E] }, new RegExp(`check \\(${c}\\)`))
    const r = await refuses({ runs: [e2e], workflowRuns: [PUSH, E2E] }, /never appeared on this head: check/)
    assert.doesNotMatch(r.comments[0], /stuck/)
  })
  it('a green dispatch on the branch hides neither a red nor a running check', async () => {
    const dispatch = flow(7, 'deploy-check.yml', { event: 'workflow_dispatch' })
    const x = (c) => ({ runs: [job('check', 1, BEFORE, c), job('check', 7, T('11:20')), job('e2e-success', 3, AFTER)], workflowRuns: [PUSH, E2E, dispatch] })
    await refuses(x('failure'), /check \(failure\)/)
    await waits(x(null))
    await merges(x('success'))
  })
  it('a commit status by the name is no result', () => refuses({ runs: [job('check', 1, BEFORE)], workflowRuns: [PUSH], statuses: [{ context: 'e2e-success', state: 'success', created_at: AFTER }] }, STUCK))
  it('a green commit status named check is no result either', () =>
    refuses({ runs: [job('e2e-success', 3, AFTER)], workflowRuns: [E2E], statuses: [{ context: 'check', state: 'success', created_at: AFTER }] }, /never appeared on this head: check/))
  it('workflow runs that cannot be read, or lack one: waits, though a dispatch after the label is green over a red check', async () => {
    const dispatch = flow(7, 'deploy-check.yml', { event: 'workflow_dispatch' })
    const x = (conclusion, workflowRuns) => ({ runs: [job('check', 2, AFTER, conclusion), job('check', 7, T('11:35')), job('e2e-success', 3, AFTER)], workflowRuns })
    for (const c of ['failure', null, 'success']) {
      await waits(x(c, null))
      await waits(x(c, [LABELLED, dispatch]))
      await waits(x(c, [E2E, dispatch]))
    }
    await merges(x('success', [LABELLED, E2E, dispatch]))
    // With no required check on the head either, an unread list is not proof that nothing is running.
    await waits({ runs: [job('lint', 1, BEFORE)], workflowRuns: null })
  })
  it('waits while another run of the pull request is going, though every required check is green', () =>
    waits(now('success', { workflowRuns: [PUSH, E2E, flow(9, 'deploy-check.yml', { status: 'in_progress', conclusion: null })] })))
  it('a check not listed yet while its run goes is no refusal', () =>
    waits({ runs: [job('e2e-success', 3, AFTER)], workflowRuns: [{ ...PUSH, status: 'in_progress', conclusion: null }, E2E] }))
  it('a cancelled check names its own way out: the label does not start it', () =>
    refuses({ runs: [job('check', 1, BEFORE, 'cancelled'), job('e2e-success', 3, AFTER)], workflowRuns: [{ ...PUSH, conclusion: 'failure' }, E2E] }, /check \(cancelled\)\. For a cancelled check the label does not start, rerun/))
  it('a second skipped e2e-success after the label was put back is said again', async () => {
    const gh = new FakeGitHub({ ...now('skipped'), events: events(LABEL) })
    const s = scenario({ github: gh, repos: [row()] })
    await s.run()
    gh.events = events(LABEL, T('11:45'))
    gh.runs = [job('check', 1, BEFORE), job('e2e-success', 5, T('11:50'), 'skipped')]
    gh.workflowRuns = [PUSH, E2E, flow(5, 'e2e.yml')]
    await s.run()
    assert.equal(gh.commentsPosted().length, 2)
  })
  it('a skipped e2e-success from before the newest label is awaited, not judged', () =>
    waits(now('skipped', { labels: [LABEL, T('11:45')], workflowRuns: [PUSH, E2E, flow(5, 'e2e.yml', { status: 'queued', conclusion: null })] })))
  it('a stuck pull request queues no fix job: only the label brings the run', () => {
    const blocks = evaluateChecks({ runs: [job('check', 1, BEFORE)], statuses: [], expectedChecks: ['check', 'e2e-success'], graceOver: true, labelGraceOver: true, labeledAt: LABEL, requireAfterLabel: true, workflowRuns: [PUSH], sha: HEAD, labelStarted: STARTED })
    assert.deepEqual(blocks.map((b) => [b.kind, b.noStall]), [['fail', true]])
  })
  it('a head younger than the grace is not stuck, however old the label', () => waits({ runs: [job('check', 1, T('11:59'))], workflowRuns: [PUSH] }))
  it('an unread list of runs is said once in the log', async () => {
    const r = await pass(now('success', { workflowRuns: null, passes: 2 }))
    assert.equal(r.s.logs.filter((l) => /^warn .*could not read the workflow run behind every required check/.test(l)).length, 1)
  })
  it('a label time that cannot be read: waits', () => waits(now('success', { labels: [] })))
  it('the bot’s own rerun of a cancelled e2e run is waited for, then merges', async () => {
    const again = { ...E2E, run_attempt: 2, run_started_at: T('11:50') }
    const old = job('e2e-success', 3, AFTER, 'cancelled', { completed_at: T('11:40') })
    await waits({ runs: [job('check', 1, BEFORE), old], workflowRuns: [PUSH, { ...again, status: 'in_progress', conclusion: null }] })
    await merges({ runs: [job('check', 1, BEFORE), old, job('e2e-success', 3, T('11:55'))], workflowRuns: [PUSH, again] })
  })
  it('a cancelled run a dispatch’s check stands beside is not rerun: the head would still be refused', async () => {
    const r = await pass({ runs: [job('check', 7, AFTER), job('e2e-success', 3, AFTER, 'cancelled')], workflowRuns: [flow(7, 'deploy-check.yml', { event: 'workflow_dispatch' }), { ...E2E, conclusion: 'cancelled' }] })
    assert.deepEqual(r.reruns, [])
  })
  it('a superseded cancel of another check is passed over, as anywhere else', () =>
    merges({ runs: [job('check', 6, BEFORE), job('check', 1, T('10:01'), 'cancelled'), job('e2e-success', 3, AFTER)], workflowRuns: [{ ...PUSH, conclusion: 'cancelled' }, flow(6, 'deploy-check.yml'), E2E] }))
  it('a draft with no e2e-success is not marked ready; near miss: one that has it is', async () => {
    const ready = async (runs) => {
      const gh = new FakeGitHub({ pulls: [makePr({ draft: true, node_id: 'N', labels: [], body: '## Next\n- [ ] merge once gates are clean\n' })], runs, workflowRuns: [PUSH, E2E] })
      const { deploy, setup, envFiles, deployOn, deployOnMergeReason, ...rest } = row({ mode: 'merge-only', reason: 'test', claudeReview: true })
      await scenario({ github: gh, repos: [rest] }).run()
      return gh.writes.some((w) => w.name === 'markReady')
    }
    assert.equal(await ready([job('check', 1, BEFORE)]), false)
    assert.equal(await ready([job('check', 1, BEFORE), job('e2e-success', 3, AFTER)]), true)
  })
  it('a run on another head is not this head’s', async () => {
    const other = { head_sha: 'd'.repeat(40) }
    await refuses({ runs: [job('check', 1, BEFORE)], workflowRuns: [PUSH, { ...E2E, ...other, status: 'in_progress', conclusion: null }] }, STUCK)
    assert.equal((await pass(now('success', { workflowRuns: [PUSH, { ...E2E, ...other }] }))).merged, false)
  })
  it('a dispatch that is going does not hold back the stuck comment', () =>
    refuses({ runs: [job('check', 1, BEFORE)], workflowRuns: [PUSH, { ...E2E, event: 'workflow_dispatch', status: 'in_progress', conclusion: null }] }, STUCK))
  it('with two label-started checks, both must have come from that workflow', () => {
    const base = { statuses: [], expectedChecks: ['check', 'a', 'b'], graceOver: true, labelGraceOver: true, labeledAt: LABEL, requireAfterLabel: true, workflowRuns: [PUSH, E2E], sha: HEAD, labelStarted: { workflow: 'e2e.yml', checks: ['a', 'b'] } }
    const one = [job('check', 1, BEFORE), job('a', 3, AFTER)]
    assert.match(evaluateChecks({ ...base, runs: one })[0].reason, /added for b, and nothing is running that would post one\. Also from before the label: check\. Take/)
    assert.deepEqual(evaluateChecks({ ...base, runs: [...one, job('b', 3, AFTER)] }), [])
    assert.equal(evaluateChecks({ ...base, runs: one })[0].noStall, true, 'an absent one does not make the head mixed')
  })
})

describe('a head both layouts checked', () => {
  const old = [job('check', 1, BEFORE), job('e2e-success', 1, BEFORE)]
  it("the old layout's check from before the label does not count beside the new e2e-success: merge main in", () =>
    refuses({ runs: [...old, job('e2e-success', 3, AFTER)], workflowRuns: [PUSH, E2E] }, /stuck: [^\n]*added for check, [^\n]*Merge the default branch into this branch and push/))
  it('a green dispatch hides no red e2e-success, though every check is from after the label', () => {
    const dispatch = flow(7, 'deploy-check.yml', { event: 'workflow_dispatch' })
    const red = [job('check', 2, AFTER), job('e2e-success', 2, AFTER, 'failure')]
    const green = [job('check', 7, T('11:50')), job('e2e-success', 7, T('11:50'))]
    return Promise.all([
      refuses({ runs: [...red, ...green], workflowRuns: [LABELLED, dispatch] }, /e2e-success \(failure\)/),
      refuses({ runs: [...red, job('e2e-success', 3, T('11:40'), 'failure'), ...green], workflowRuns: [LABELLED, E2E, dispatch] }, /e2e-success \(failure\)/),
    ])
  })
  it('a branch older than the change-over is told both ways out', () =>
    refuses({ runs: old, workflowRuns: [PUSH] }, /Take `ready-to-merge` off and put it back[^\n]*If this branch is older/))
  it('waits while the new run goes', () => waits({ runs: old, workflowRuns: [PUSH, { ...E2E, status: 'in_progress', conclusion: null }] }))
})

describe('a repository without labelStartedChecks', () => {
  it('keeps its rule: a check from before the label waits, says nothing, and costs no workflow run read', async () => {
    const r = await pass({ runs: [job('check', 1, BEFORE), job('e2e-success', 3, AFTER)], workflowRuns: [PUSH, E2E], over: { labelStartedChecks: undefined } })
    assert.equal(r.merged, false)
    assert.deepEqual(r.comments, [])
    assert.equal(r.gh.calls.filter((c) => c.name === 'listWorkflowRuns').length, 0)
  })
  it('the switch does nothing without the label rule', () => {
    const base = { runs: [job('check', 1, BEFORE)], statuses: [], expectedChecks: ['check'], graceOver: true, workflowRuns: [PUSH], sha: HEAD }
    assert.deepEqual(evaluateChecks({ ...base, labelStarted: STARTED }), evaluateChecks(base))
  })
  it('its rerun rule is unchanged: a green check from before the label still means no rerun', () => {
    const x = { runs: [job('check', 1, BEFORE), job('e2e-success', 3, AFTER, 'cancelled')], statuses: [], workflowRuns: [PUSH, { ...E2E, conclusion: 'cancelled' }], sha: HEAD, now: new Date(T('12:00')), expectedChecks: ['check', 'e2e-success'], requireAfterLabel: true, labeledAt: LABEL }
    assert.deepEqual(cancelledRunsToRerun(x).ids, [])
    assert.deepEqual(cancelledRunsToRerun({ ...x, labelStarted: STARTED }).ids, [3])
  })
})

describe('labelStartedChecks in the config', () => {
  const example = () => JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'))
  const problems = (over) => {
    const raw = example()
    Object.assign(raw.repos.find((r) => r.labelStartedChecks), over)
    return validateConfig(raw).join('\n')
  }
  it('BinderCurve has it and no other row does', () => {
    const rows = normalizeConfig(example(), { home: '/h' }).repos.filter((r) => r.labelStartedChecks)
    assert.deepEqual(rows.map((r) => [r.name, r.labelStartedChecks]), [['bindercurve.com', STARTED]])
  })
  it('refuses a bad shape, a path, a check that is not required, and a row without the label rule', () => {
    assert.equal(problems({}), '')
    for (const bad of [null, [], 'e2e.yml', {}, { workflow: 'e2e.yml' }, { workflow: 'e2e.yml', checks: [] }, { ...STARTED, workflow: '../e2e.yml' }, { ...STARTED, workflow: 'e2e' }, { ...STARTED, extra: 1 }]) {
      assert.match(problems({ labelStartedChecks: bad }), /labelStartedChecks: must be/, JSON.stringify(bad))
    }
    assert.match(problems({ labelStartedChecks: { ...STARTED, checks: ['e2e'] } }), /every check must also be in expectedChecks/)
    assert.match(problems({ requireChecksAfterLabel: false }), /needs requireChecksAfterLabel true/)
  })
})
