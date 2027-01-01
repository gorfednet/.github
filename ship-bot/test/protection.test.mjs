import '../../scripts/lib/tempDir.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { normalizeConfig } from '../lib/config.mjs'
import { looser, parseArgs, parseResponse, parseRule, protectionPlan, protectRepo, putBody, ruleAfter, sameRule } from '../lib/protection.mjs'

const script = fileURLToPath(new URL('../protect-branches.sh', import.meta.url))
const example = () => JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'))
const ACTIONS = 15368
const SWITCHES = ['enforce_admins', 'required_linear_history', 'allow_force_pushes', 'allow_deletions', 'block_creations', 'required_conversation_resolution', 'lock_branch', 'allow_fork_syncing']

/** A rule as GitHub's GET returns it: read live on 1 January 2027, with the links cut. */
function getShape(over = {}) {
  return {
    url: 'https://api.github.com/x',
    ...Object.fromEntries([...SWITCHES, 'required_signatures'].map((k) => [k, { enabled: false }])),
    ...over,
  }
}
const checksShape = (names, { strict = false, app = ACTIONS } = {}) => ({ url: 'x', strict, contexts: names, contexts_url: 'x', checks: names.map((context) => ({ context, app_id: app })) })
const REVIEWS = { url: 'x', dismiss_stale_reviews: false, require_code_owner_reviews: false, require_last_push_approval: false, required_approving_review_count: 0 }
/** ops on 1 January 2027: a pull request required and admins held, no checks. */
const opsShape = () => getShape({ required_pull_request_reviews: { ...REVIEWS }, enforce_admins: { url: 'x', enabled: true } })

/** GitHub's side of the PUT: the whole rule is replaced, whatever it was. */
function applyPut(body) {
  const list = (people) => ({ users: people.users.map((login) => ({ login })), teams: people.teams.map((slug) => ({ slug })), apps: people.apps.map((slug) => ({ slug })) })
  const rule = getShape(Object.fromEntries(SWITCHES.map((k) => [k, { enabled: body[k] === true }])))
  if (body.required_status_checks) {
    const checks = body.required_status_checks.checks.map(({ context, app_id: app = ACTIONS }) => ({ context, app_id: app === -1 ? null : app }))
    rule.required_status_checks = { url: 'x', strict: body.required_status_checks.strict, contexts: checks.map((c) => c.context), contexts_url: 'x', checks }
  }
  if (body.required_pull_request_reviews) {
    rule.required_pull_request_reviews = { url: 'x', ...body.required_pull_request_reviews }
    for (const key of ['dismissal_restrictions', 'bypass_pull_request_allowances']) {
      if (body.required_pull_request_reviews[key]) rule.required_pull_request_reviews[key] = list(body.required_pull_request_reviews[key])
    }
  }
  if (body.restrictions) rule.restrictions = list(body.restrictions)
  return rule
}

const REPO = { slug: 'gorfednet/ops', expectedChecks: ['test', 'root-suite'] }

/** A GitHub that holds one repository. `rule` is its GET body, null for none, or a ready answer {status, body}. */
function fakeGitHub({ rule = null, reported = ['test', 'root-suite'], runs, statuses = [], pulls, deleteBranch = true, afterPut = (r) => r, putStatus = 200, patchStatus = 200, branch = 'main', shortBy = 0, onRead = () => {} } = {}) {
  const state = { rule, writes: [] }
  const ok = (body) => ({ status: 200, body })
  const merged = pulls ?? [
    { number: 7, merged_at: '2027-01-01T10:00:00Z', head: { sha: 'old' } },
    { number: 9, merged_at: '2027-01-01T12:00:00Z', head: { sha: 'new' } },
    { number: 11, merged_at: null, head: { sha: 'closed' } },
  ]
  const api = (args, input) => {
    if (args[0] === '--method') {
      state.writes.push({ method: args[1], path: args[2], body: input ? JSON.parse(input) : undefined })
      if (args[1] === 'PATCH') return { status: patchStatus, body: {} }
      if (putStatus !== 200) return { status: putStatus, body: { message: 'Validation Failed' } }
      const sent = JSON.parse(input)
      // GitHub's own answer to a body with both lists of checks.
      if (sent.required_status_checks?.contexts && sent.required_status_checks.checks) return { status: 422, body: { message: 'Invalid request' } }
      state.rule = afterPut(applyPut(sent))
      return ok(state.rule)
    }
    const [path] = args
    if (path.endsWith('/protection')) {
      onRead(state)
      if (state.rule === null) return { status: 404, body: { message: 'Branch not protected' } }
      return 'status' in state.rule ? state.rule : ok(state.rule)
    }
    if (path.includes('/pulls?')) return ok(merged)
    if (path.includes('/check-runs')) {
      const all = path.includes('/new/') ? (runs ?? reported.map((name) => ({ name, app: { id: ACTIONS } }))) : []
      const page = Number(/[?&]page=(\d+)/.exec(path)[1])
      return ok({ total_count: all.length + shortBy, check_runs: all.slice((page - 1) * 100, page * 100) })
    }
    if (path.includes('/status')) return ok({ total_count: statuses.length, statuses })
    return ok({ default_branch: branch, delete_branch_on_merge: deleteBranch })
  }
  return { api, state }
}

function run(github, { repo = REPO, write = true, drop = [], build } = {}) {
  let text = ''
  const done = protectRepo({ repo, api: github.api, write, drop, build, out: (s) => { text += s } })
  return { done, text, writes: github.state.writes }
}

describe('branch protection plan', () => {
  it('takes every repo that is not off, with its expectedChecks', () => {
    const plan = protectionPlan(normalizeConfig(example(), { home: tmpdir() }))
    const slugs = plan.map((p) => p.slug)
    const off = example().repos.filter((r) => r.mode === 'off').map((r) => r.slug)
    assert.ok(off.length > 0)
    assert.deepEqual(slugs.filter((s) => off.includes(s)), [])
    assert.equal(slugs.length, 22)
    assert.deepEqual(plan.find((p) => p.slug === 'gorfednet/ops').expectedChecks, ['test', 'trailers / trailers', 'wall-contract', 'root-suite'])
  })

  it('an unmatched --repo, or only "off" repos, is an error rather than an empty run', () => {
    const config = normalizeConfig(example(), { home: tmpdir() })
    assert.throws(() => protectionPlan(config, ['nope']), /no configured repository/)
    assert.throws(() => protectionPlan(config, ['TowIt']), /no repositories to protect/)
  })
})

describe('the rule that is sent', () => {
  it('a pull request required and admins held, no checks: both stay and the checks are added', () => {
    const { done, writes } = run(fakeGitHub({ rule: opsShape() }))
    assert.equal(done, true)
    assert.equal(writes.length, 1)
    assert.deepEqual(writes[0].body, {
      required_status_checks: { strict: false, checks: [{ context: 'test' }, { context: 'root-suite' }] },
      required_pull_request_reviews: { required_approving_review_count: 0, dismiss_stale_reviews: false, require_code_owner_reviews: false, require_last_push_approval: false },
      restrictions: null,
      enforce_admins: true,
      required_linear_history: false,
      allow_force_pushes: false,
      allow_deletions: false,
      block_creations: false,
      required_conversation_resolution: false,
      lock_branch: false,
      allow_fork_syncing: false,
    })
  })

  it('checks only: the missing ones are added, and a check already there keeps its app', () => {
    const { done, writes } = run(fakeGitHub({ rule: getShape({ required_status_checks: checksShape(['test']) }) }))
    assert.equal(done, true)
    assert.deepEqual(writes[0].body.required_status_checks.checks, [{ context: 'test', app_id: ACTIONS }, { context: 'root-suite' }])
    assert.equal(writes[0].body.required_pull_request_reviews, null)
    assert.equal(writes[0].body.enforce_admins, false)
  })

  it('no rule: one is made, with the checks, no pull request required and admins free', () => {
    const { done, text, writes } = run(fakeGitHub({ rule: null }))
    assert.equal(done, true)
    assert.match(text, /before \(main\):\n {5}no branch rule/)
    assert.deepEqual(writes[0].body.required_status_checks, { strict: false, checks: [{ context: 'test' }, { context: 'root-suite' }] })
    assert.equal(writes[0].body.required_pull_request_reviews, null)
    assert.equal(writes[0].body.enforce_admins, false)
    assert.equal(writes[0].body.allow_force_pushes, false)
    assert.equal(writes[0].body.allow_deletions, false)
  })

  it('every setting the GET can show survives the round trip', () => {
    const people = { users: [{ login: 'u', id: 1 }], teams: [{ slug: 't', name: 'T' }], apps: [{ slug: 'a', name: 'A' }], url: 'x', users_url: 'x', teams_url: 'x', apps_url: 'x' }
    const strict = getShape({
      ...Object.fromEntries(SWITCHES.filter((k) => !/force|deletions/.test(k)).map((k) => [k, { enabled: true }])),
      required_status_checks: checksShape(['test', 'root-suite', 'extra'], { strict: true, app: null }),
      required_pull_request_reviews: { url: 'x', dismiss_stale_reviews: true, require_code_owner_reviews: true, require_last_push_approval: true, required_approving_review_count: 2, dismissal_restrictions: people, bypass_pull_request_allowances: people },
      restrictions: people,
    })
    const before = parseRule(strict)
    const body = putBody(ruleAfter(REPO, before))
    const plain = { users: ['u'], teams: ['t'], apps: ['a'] }
    assert.deepEqual(body.restrictions, plain)
    assert.deepEqual(body.required_pull_request_reviews, { required_approving_review_count: 2, dismiss_stale_reviews: true, require_code_owner_reviews: true, require_last_push_approval: true, dismissal_restrictions: plain, bypass_pull_request_allowances: plain })
    assert.deepEqual(body.required_status_checks, { strict: true, checks: ['test', 'root-suite', 'extra'].map((context) => ({ context, app_id: -1 })) })
    assert.deepEqual(parseRule(applyPut(body)), before)
  })

  it('force pushes and deletion go off when the rule allowed them', () => {
    const rule = getShape({ allow_force_pushes: { enabled: true }, allow_deletions: { enabled: true }, required_status_checks: checksShape(REPO.expectedChecks) })
    const { done, writes } = run(fakeGitHub({ rule }))
    assert.equal(done, true)
    assert.equal(writes[0].body.allow_force_pushes, false)
    assert.equal(writes[0].body.allow_deletions, false)
  })

  it('signed commits required: refused, as GitHub does not say a write keeps them', () => {
    const { done, text, writes } = run(fakeGitHub({ rule: { ...opsShape(), required_signatures: { enabled: true } } }))
    assert.equal(done, false)
    assert.deepEqual(writes, [])
    assert.match(text, /REFUSED, nothing sent: the rule requires signed commits/)
  })

  it('a rule someone changes between the read and the write is not put back', () => {
    let reads = 0
    const onRead = (state) => {
      reads += 1
      if (reads === 2) state.rule = { ...opsShape(), required_linear_history: { enabled: true } }
    }
    const { done, text, writes } = run(fakeGitHub({ rule: opsShape(), onRead }))
    assert.equal(done, false)
    assert.deepEqual(writes, [])
    assert.match(text, /the rule changed while this was running/)
  })

  it('a rule that already has every check is not written again', () => {
    const { done, text, writes } = run(fakeGitHub({ rule: getShape({ required_status_checks: checksShape(REPO.expectedChecks) }) }))
    assert.equal(done, true)
    assert.match(text, /no change to the rule/)
    assert.deepEqual(writes, [])
  })

  it('a dry run sends nothing and prints what it would send and the way back', () => {
    const { done, text, writes } = run(fakeGitHub({ rule: opsShape(), deleteBranch: false }), { write: false })
    assert.equal(done, true)
    assert.deepEqual(writes, [])
    const after = text.slice(text.indexOf('after:'))
    assert.match(after, /checks required: test, root-suite/)
    assert.match(after, /pull request required: yes, 0 approvals/)
    assert.match(after, /admins held: yes/)
    assert.match(text, /would send: PUT repos\/gorfednet\/ops\/branches\/main\/protection/)
    assert.match(text, /way back: PUT the same path with\n {5}\{"required_status_checks":null,/)
  })

  it('delete-branch-on-merge is turned on only where it is off', () => {
    const rule = () => getShape({ required_status_checks: checksShape(REPO.expectedChecks) })
    assert.deepEqual(run(fakeGitHub({ rule: rule(), deleteBranch: false })).writes, [{ method: 'PATCH', path: 'repos/gorfednet/ops', body: undefined }])
    assert.deepEqual(run(fakeGitHub({ rule: rule() })).writes, [])
  })

  it('a refused delete-branch-on-merge is a failure that does not blame the rule', () => {
    for (const rule of [opsShape(), getShape({ required_status_checks: checksShape(REPO.expectedChecks) })]) {
      const { done, text } = run(fakeGitHub({ rule, deleteBranch: false, patchStatus: 403 }))
      assert.equal(done, false)
      assert.match(text, /FAILED: the rule is as printed, but GitHub did not take delete_branch_on_merge: HTTP 403/)
      assert.doesNotMatch(text, /nothing sent|after sending/)
    }
  })

  it('a check the config names twice is sent once', () => {
    const { writes } = run(fakeGitHub({ rule: opsShape() }), { repo: { ...REPO, expectedChecks: ['test', 'test'] } })
    assert.deepEqual(writes[0].body.required_status_checks.checks, [{ context: 'test' }])
  })

  it('a repository with no checks needs no merged pull request', () => {
    const { done, writes } = run(fakeGitHub({ rule: null, pulls: [] }), { repo: { ...REPO, expectedChecks: [] } })
    assert.equal(done, true)
    assert.equal(writes[0].body.required_status_checks, null)
  })

  it('an unreadable default branch sends nothing', () => {
    const { done, writes } = run(fakeGitHub({ rule: opsShape(), branch: null }))
    assert.equal(done, false)
    assert.deepEqual(writes, [])
  })
})

describe('an unreadable rule sends nothing', () => {
  const half = (cut) => {
    const shape = opsShape()
    cut(shape)
    return shape
  }
  const cases = {
    'no admin on the repository (403)': { status: 403, body: { message: 'Resource not accessible' } },
    'GitHub down (502)': { status: 502, body: undefined },
    'no answer at all': { status: null, body: undefined },
    'a 200 with a body that is not JSON': { status: 200, body: undefined },
    'a missing branch (404)': { status: 404, body: { message: 'Branch not found' } },
    'a missing repository or a token that may not look (404)': { status: 404, body: { message: 'Not Found' } },
    'a 404 with no body': { status: 404, body: undefined },
    'an empty object': half((s) => { for (const k of Object.keys(s)) delete s[k] }),
    'a rule that reads not enabled': half((s) => { s.enabled = false }),
    'checks that do not say whether they are strict': half((s) => { s.required_status_checks = { ...checksShape(['test']), strict: undefined } }),
    'admins missing': half((s) => { delete s.enforce_admins }),
    'signed commits missing': half((s) => { delete s.required_signatures }),
    'a pull request rule with no approval count': half((s) => { delete s.required_pull_request_reviews.required_approving_review_count }),
    'a pull request rule that reads null': half((s) => { s.required_pull_request_reviews = null }),
    'a setting this script does not know': half((s) => { s.required_deployments = { enabled: true } }),
    'an unknown setting inside the pull request rule': half((s) => { s.required_pull_request_reviews.new_thing = true }),
    'two lists of checks that differ': half((s) => { s.required_status_checks = { ...checksShape(['test']), contexts: ['test', 'other'] } }),
    'a check with no app field': half((s) => { s.required_status_checks = { ...checksShape(['test']), checks: [{ context: 'test' }] } }),
    'an unknown setting beside a switch': half((s) => { s.enforce_admins = { enabled: true, except: ['x'] } }),
    'an unknown setting on a check': half((s) => { s.required_status_checks = { ...checksShape(['test']), checks: [{ context: 'test', app_id: 1, on: 'x' }] } }),
    'people with no login': half((s) => { s.restrictions = { users: [{}], teams: [], apps: [] } }),
  }
  for (const [name, rule] of Object.entries(cases)) {
    it(name, () => {
      const { done, text, writes } = run(fakeGitHub({ rule, deleteBranch: false }))
      assert.equal(done, false)
      assert.deepEqual(writes, [])
      assert.match(text, /REFUSED, nothing sent: the rule is unreadable/)
    })
  }
})

describe('a check no workflow reports', () => {
  const refused = (over, names) => {
    const { done, text, writes } = run(fakeGitHub({ rule: opsShape(), ...over }))
    assert.equal(done, false)
    assert.deepEqual(writes, [])
    assert.match(text, names)
  }

  it('is refused by name, and a dry run refuses it too', () => {
    refused({ reported: ['test'] }, /newest merged pull request \(#9\).*: root-suite\./)
    assert.equal(run(fakeGitHub({ rule: opsShape(), reported: ['test'] }), { write: false }).done, false)
  })

  it('is refused when it is already in a rule that would be written, and the message names the way out', () => {
    refused({ rule: getShape({ required_status_checks: checksShape(['gone', 'test']) }) }, /: gone\..*gone is already required: .*--drop-check/)
  })

  it('that the config itself expects is never sent to --drop-check, which would refuse it', () => {
    const { text } = run(fakeGitHub({ rule: getShape({ required_status_checks: checksShape(['test']) }), reported: ['root-suite'] }))
    assert.match(text, /: test\..*test is already required and the config expects it: .*correct expectedChecks first/)
    assert.doesNotMatch(text, /--drop-check/)
  })

  it('is a warning when the rule would not be written at all', () => {
    const rule = getShape({ required_status_checks: checksShape(['gone', ...REPO.expectedChecks]) })
    for (const over of [{}, { pulls: [] }]) {
      const { done, text, writes } = run(fakeGitHub({ rule, ...over }))
      assert.equal(done, true)
      assert.deepEqual(writes, [])
      assert.match(text, /no change to the rule\n {3}WARNING, about the rule in force: (not reported .*: gone\.|no merged pull request)/)
    }
  })

  it('where the full gate runs after the label, only a labelled merge is read', () => {
    const repo = { ...REPO, requireChecksAfterLabel: true }
    const pull = (number, sha, labels) => ({ number, merged_at: `2027-01-01T${number}:00:00Z`, head: { sha }, labels: labels.map((name) => ({ name })) })
    const pulls = [pull(12, 'byhand', ['other']), pull(11, 'new', ['ready-to-merge'])]
    assert.equal(run(fakeGitHub({ rule: opsShape(), pulls }), { repo }).done, true)
    assert.equal(run(fakeGitHub({ rule: opsShape(), pulls })).done, false)
    assert.match(run(fakeGitHub({ rule: opsShape(), pulls, reported: ['test'] }), { repo }).text, /newest merged pull request labelled ready-to-merge \(#11\)/)
    assert.match(run(fakeGitHub({ rule: opsShape(), pulls: pulls.slice(0, 1) }), { repo }).text, /no labelled merged pull request/)
  })

  it('a longer name that contains it does not count', () => {
    refused({ reported: ['test', 'root-suite-shard (1)'] }, /: root-suite\./)
  })

  it('a check tied to an app is not met by another app, and an untied one is met by any', () => {
    const runs = REPO.expectedChecks.map((name) => ({ name, app: { id: 1 } }))
    refused({ rule: getShape({ required_status_checks: checksShape(['test']) }), runs }, /: test\./)
    assert.equal(run(fakeGitHub({ rule: getShape({ required_status_checks: checksShape(['test'], { app: null }) }), runs })).done, true)
  })

  it('a commit status does not vouch for a check tied to an app', () => {
    refused({ rule: getShape({ required_status_checks: checksShape(['test']) }), reported: ['root-suite'], statuses: [{ context: 'test' }] }, /: test\./)
  })

  it('a short list of check runs is a refusal, not a missing name', () => {
    refused({ shortBy: 1 }, /could not read every entry of .*check-runs/)
  })

  it('a commit status counts, and so does a check run past the first page', () => {
    assert.equal(run(fakeGitHub({ rule: opsShape(), reported: ['test'], statuses: [{ context: 'root-suite' }] })).done, true)
    const many = [...Array.from({ length: 150 }, (_, i) => `job ${i}`), ...REPO.expectedChecks]
    assert.equal(run(fakeGitHub({ rule: opsShape(), reported: many })).done, true)
  })

  it('no merged pull request to compare with is a refusal', () => {
    refused({ pulls: [{ number: 1, merged_at: null, head: { sha: 'new' } }] }, /no merged pull request/)
  })
})

describe('a looser rule', () => {
  const strictRule = () => parseRule(getShape({
    enforce_admins: { enabled: true },
    required_signatures: { enabled: true },
    required_status_checks: checksShape(['test', 'old'], { strict: true }),
    required_pull_request_reviews: { ...REVIEWS, dismiss_stale_reviews: true, required_approving_review_count: 1, dismissal_restrictions: { users: [], teams: [], apps: [] } },
    restrictions: { users: [{ login: 'u' }], teams: [], apps: [] },
  }))
  const edits = {
    'admins set free': (r) => { r.enforce_admins = false },
    'signed commits off': (r) => { r.required_signatures = false },
    'force pushes allowed': (r) => { r.allow_force_pushes = true },
    'no pull request': (r) => { r.required_pull_request_reviews = null },
    'fewer approvals': (r) => { r.required_pull_request_reviews.required_approving_review_count = 0 },
    'stale reviews kept': (r) => { r.required_pull_request_reviews.dismiss_stale_reviews = false },
    'anyone may dismiss a review': (r) => { delete r.required_pull_request_reviews.dismissal_restrictions },
    'someone may bypass the pull request': (r) => { r.required_pull_request_reviews.bypass_pull_request_allowances = { users: ['u'], teams: [], apps: [] } },
    'anyone may push': (r) => { r.restrictions = null },
    'not up to date': (r) => { r.required_status_checks.strict = false },
    'a check gone': (r) => { r.required_status_checks.checks.pop() },
    'a check from any app': (r) => { r.required_status_checks.checks[0].app_id = null },
    'no checks': (r) => { r.required_status_checks = null },
  }
  for (const [name, edit] of Object.entries(edits)) {
    it(`is seen: ${name}`, () => {
      const after = strictRule()
      assert.deepEqual(looser(strictRule(), after), [])
      edit(after)
      assert.ok(looser(strictRule(), after).length > 0)
    })
  }

  it('the way from a loose rule to a strict one is not looser', () => {
    assert.deepEqual(looser(parseRule(getShape({ allow_force_pushes: { enabled: true } })), { ...strictRule() }), [])
  })

  it('is refused before anything is sent, whatever built it', () => {
    const build = (...args) => ({ ...ruleAfter(...args), enforce_admins: false })
    const { done, text, writes } = run(fakeGitHub({ rule: opsShape(), deleteBranch: false }), { build })
    assert.equal(done, false)
    assert.deepEqual(writes, [])
    assert.match(text, /LOOSER: enforce_admins goes from true to false/)
    assert.match(text, /REFUSED, nothing sent: the result would be looser/)
  })

  it('a check leaves the rule only with --drop-check, is printed, and nothing else moves', () => {
    const rule = () => ({ ...opsShape(), required_status_checks: checksShape(['gone', 'test']) })
    const { done, text, writes } = run(fakeGitHub({ rule: rule() }), { drop: ['gone'] })
    assert.equal(done, true)
    assert.match(text, /LOOSER: "gone" is no longer required/)
    assert.deepEqual(writes[0].body.required_status_checks.checks, [{ context: 'test', app_id: ACTIONS }, { context: 'root-suite' }])
    assert.equal(writes[0].body.enforce_admins, true)
    assert.equal(writes[0].body.required_pull_request_reviews.required_approving_review_count, 0)
  })

  it('--drop-check of a check the rule does not have is refused', () => {
    const { done, writes } = run(fakeGitHub({ rule: opsShape() }), { drop: ['typo'] })
    assert.equal(done, false)
    assert.deepEqual(writes, [])
  })
})

describe('after a write', () => {
  it('a rule that reads back different is a failure', () => {
    for (const afterPut of [
      (r) => ({ ...r, enforce_admins: { enabled: false } }),
      (r) => ({ ...r, required_status_checks: checksShape(['test']) }),
      () => null,
      () => ({ status: 502, body: undefined }),
    ]) {
      const { done, text } = run(fakeGitHub({ rule: opsShape(), afterPut }))
      assert.equal(done, false)
      assert.match(text, /FAILED after sending/)
    }
  })

  it('a PUT with no clear answer sends the reader to the rule', () => {
    for (const putStatus of [null, 502]) {
      const { done, text } = run(fakeGitHub({ rule: opsShape(), putStatus }))
      assert.equal(done, false)
      assert.match(text, /FAILED after sending: GitHub did not confirm the rule/)
    }
  })

  it('a PUT GitHub refuses is a failure that says the rule is unchanged, and nothing more is sent', () => {
    const { done, text, writes } = run(fakeGitHub({ rule: opsShape(), putStatus: 422, deleteBranch: false }))
    assert.equal(done, false)
    assert.match(text, /GitHub refused the rule, so nothing was changed: HTTP 422 Validation Failed/)
    assert.equal(writes.length, 1)
  })

  it('a new check may come back tied to an app, and one already there may not change', () => {
    const sent = ruleAfter(REPO, parseRule(getShape({ required_status_checks: checksShape(['test']) })))
    assert.equal(sameRule(sent, parseRule(getShape({ required_status_checks: checksShape(['root-suite', 'test']) }))), true)
    assert.equal(sameRule(sent, parseRule(getShape({ required_status_checks: checksShape(['root-suite', 'test'], { app: 1 }) }))), false)
  })
})

describe('the command', () => {
  it('reads the status line, and no status line is no answer', () => {
    assert.deepEqual(parseResponse('HTTP/2.0 404 Not Found\r\nA: b\r\n\r\n{"message":"x"}'), { status: 404, body: { message: 'x' } })
    assert.deepEqual(parseResponse('HTTP/2.0 200 OK\nA: b\n\n{"cut'), { status: 200, body: undefined })
    assert.deepEqual(parseResponse(''), { status: null, body: undefined })
  })

  it('refuses arguments that do not fit together', () => {
    assert.throws(() => parseArgs(['--writ']), /unknown argument/)
    assert.throws(() => parseArgs(['--write', '--dry-run']), /contradict/)
    assert.throws(() => parseArgs(['--repo', '--write']), /needs a value/)
    assert.throws(() => parseArgs(['--drop-check', 'x']), /exactly one --repo/)
    assert.equal(parseArgs([]).write, false)
  })

  it('end to end: a dry run unless --write, exit 1 on one bad repository, exit 2 on bad arguments', () => {
    const dir = mkdtempSync(join(tmpdir(), 'protect-'))
    const raw = example()
    // loadConfig wants the gate scripts to exist; the rule needs none of them.
    for (const key of Object.keys(raw.scripts)) raw.scripts[key] = script
    const config = join(dir, 'config.json')
    writeFileSync(config, JSON.stringify(raw))
    const calls = join(dir, 'calls.txt')
    // ops has its live shape; .github is unreadable. Every call is written down, one line each.
    writeFileSync(join(dir, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(calls)}, args.join(' ') + '\\n')
const put = args.includes('PUT')
const path = args.find((a) => a.startsWith('repos/'))
const names = ['test', 'trailers / trailers', 'wall-contract', 'root-suite']
const rule = ${JSON.stringify(opsShape())}
if (put || fs.existsSync(${JSON.stringify(join(dir, 'put'))})) {
  if (put) fs.writeFileSync(${JSON.stringify(join(dir, 'put'))}, fs.readFileSync(0))
  rule.required_status_checks = { strict: false, contexts: names, checks: names.map((context) => ({ context, app_id: 15368 })) }
}
const send = (status, body) => { process.stdout.write('HTTP/2.0 ' + status + ' X\\r\\nA: b\\r\\n\\r\\n' + JSON.stringify(body)); process.exit(status === 200 ? 0 : 1) }
if (path.endsWith('/protection')) path.includes('/ops/') ? send(200, rule) : send(502, {})
else if (path.includes('/pulls?')) send(200, [{ number: 1, merged_at: '2027-01-01T00:00:00Z', head: { sha: 's' } }])
else if (path.includes('/check-runs')) send(200, { total_count: 4, check_runs: names.map((name) => ({ name, app: { id: 15368 } })) })
else if (path.includes('/status')) send(200, { total_count: 0, statuses: [] })
else send(200, { default_branch: 'main', delete_branch_on_merge: true })
`)
    chmodSync(join(dir, 'gh'), 0o755)
    const env = { ...process.env, PATH: `${dir}:${dirname(process.execPath)}:/usr/bin:/bin` }
    const cli = (...args) => spawnSync(script, ['--config', config, ...args], { encoding: 'utf8', env })

    const dry = cli('--repo', 'ops')
    assert.equal(dry.status, 0, dry.stderr)
    assert.match(dry.stdout, /Dry run: nothing was changed/)
    assert.doesNotMatch(readFileSync(calls, 'utf8'), /--method/)

    const both = cli('--repo', '.github', '--repo', 'ops', '--write')
    assert.equal(both.status, 1)
    assert.match(both.stderr, /not done: gorfednet\/\.github\n/)
    assert.equal(readFileSync(calls, 'utf8').match(/--method PUT/g).length, 1)
    const sent = JSON.parse(readFileSync(join(dir, 'put'), 'utf8'))
    assert.equal(sent.enforce_admins, true)
    assert.ok(sent.required_pull_request_reviews)
    assert.equal(sent.required_status_checks.checks.length, 4)

    assert.equal(cli('--repo', 'nope').status, 2)
    assert.equal(cli('--repo', 'ops', '--drop-check', 'test').status, 2)
  })
})
