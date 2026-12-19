import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { describe, it } from 'node:test'
import { BUMP_GAVE_UP_COMMENT, BUMP_LABEL_COMMENT } from '../lib/bot.mjs'
import { BUMP_REVIEW_ASKS, BUMP_REVIEW_RETRY_MINUTES, bumpContentProblem, bumpIneligibleReason, nextBumpReviewAsk } from '../lib/drafts.mjs'
import { FakeGitHub, HEAD, PARENT, SLUG, makePr, makeRunner, repoEntry, scenario } from './fakes.mjs'

// Plan row 1.492: a green Dependabot bump gets its Claude review asked for, and a label on a clean one, with no person.
const DEPENDABOT = 'dependabot[bot]'
const APP = { appId: 1, privateKeyFile: '/tmp/x.pem', slug: 'ship' }
const BOT = { login: 'ship[bot]', type: 'Bot' }
const PERSON = { login: 'gorfednet', type: 'User' }
const bump = (overrides = {}) => makePr({ title: 'Bump vite from 7.1.0 to 7.1.2', user: { login: DEPENDABOT }, labels: [], body: 'Bumps vite.', changed_files: 2, ...overrides })
const LOCKS = ['package.json', 'package-lock.json']
/** A fake whose label writes are recorded as the App's events, as GitHub records the bot's. */
const fake = (opts = {}) => Object.assign(new FakeGitHub({ pulls: [bump()], files: LOCKS, ...opts }), { labelActor: BOT })
const reviewed = (overrides = {}) => [repoEntry({ claudeReview: true, ...overrides })]
const mergeOnly = () => [{ slug: SLUG, dir: 'site', mode: 'merge-only', reason: 'r', live: true, claudeReview: true, expectedChecks: ['check / check'] }]
const withBot = { allowedAuthors: ['gorfednet', DEPENDABOT], githubApp: APP }
const isStatus = (cmd) => cmd.args?.[0]?.endsWith('/review-status.mjs')
const writes = (gh, name) => gh.writes.filter((w) => w.name === name && !(name === 'addLabels' && w.labels?.[0] === 'needs-fix'))
const asks = (gh) => gh.commentsPosted().filter((c) => /^claude review\n/.test(c.body))
const commit = (sha, overrides = {}) => ({ sha, author: { login: DEPENDABOT }, committer: { login: 'web-flow' }, parents: [{ sha: PARENT }], commit: { verification: { verified: true } }, ...overrides })
const notRun = (when = () => true) => makeRunner({ handle: (cmd) => (isStatus(cmd) && when() ? { code: 1, stdout: '#7  not-run  no Claude review of aaaaaaaaa\n' } : undefined) })
const findings = () => makeRunner({ handle: (cmd) => (isStatus(cmd) ? { code: 1, stdout: '#7  findings  Claude reviewed aaaaaaaaa: 1 finding(s)\n' } : undefined) })
const ev = (event, actor, name = 'ready-to-merge') => ({ event, label: { name }, actor })
/** A reviewer thread on the head, answered by an allowlisted login after the reviewer. */
const answeredThread = { isResolved: false, author: 'github-actions[bot]', path: 'package.json', body: 'Medium: x', comments: [{ author: 'github-actions[bot]', createdAt: '2026-10-09T12:00:00Z', commit: HEAD }, { author: 'gorfednet', createdAt: '2026-10-09T12:05:00Z' }] }

describe('plan row 1.492: what a bump the bot may label is made of', () => {
  const ok = { files: LOCKS.map((filename) => ({ filename })), commits: [commit(HEAD)], sha: HEAD, slug: SLUG, changedFiles: 2 }

  it('manifests and lockfiles, all Dependabot verified commits ending at the head: nothing in the way', () => {
    assert.equal(bumpContentProblem(ok), null)
    assert.equal(bumpContentProblem({ ...ok, files: [{ filename: 'web/yarn.lock' }, { filename: 'api/go.sum' }], changedFiles: 2 }), null)
    assert.equal(bumpContentProblem({ ...ok, files: [{ filename: 'requirements-dev.txt' }, { filename: 'bun.lock' }], changedFiles: 2 }), null)
  })

  it('refuses any other file, a renamed one by its old name, and a control-plane manifest', () => {
    assert.match(bumpContentProblem({ ...ok, files: [{ filename: 'package.json' }, { filename: 'src/index.js' }] }), /src\/index\.js, which is not a dependency manifest/)
    assert.match(bumpContentProblem({ ...ok, files: [{ filename: 'package.json', previous_filename: 'build.js' }], changedFiles: 1 }), /build\.js/)
    assert.match(bumpContentProblem({ ...ok, files: [{ filename: '.github/workflows/ci.yml' }], changedFiles: 1 }), /control-plane path \(\.github\/workflows\/ci\.yml\)/)
    assert.match(bumpContentProblem({ ...ok, slug: 'gorfednet/.github', files: [{ filename: 'ship-bot/package.json' }], changedFiles: 1 }), /control-plane path \(ship-bot\/package\.json\)/)
    assert.match(bumpContentProblem({ ...ok, files: [{ filename: 'Package.json' }], changedFiles: 1 }), /not a dependency manifest/, 'exact case only')
  })

  it('fails closed on a list it cannot trust', () => {
    assert.match(bumpContentProblem({ ...ok, files: null }), /file list could not be read/)
    assert.match(bumpContentProblem({ ...ok, files: [] }), /file list is empty/)
    assert.match(bumpContentProblem({ ...ok, changedFiles: 3 }), /listed 2 of 3 changed files/)
    assert.match(bumpContentProblem({ ...ok, changedFiles: undefined }), /no changed-file count/)
    assert.match(bumpContentProblem({ ...ok, files: [{}], changedFiles: 1 }), /has no name/)
    assert.match(bumpContentProblem({ ...ok, commits: null }), /commit list could not be read/)
    assert.match(bumpContentProblem({ ...ok, commits: [] }), /commit list is empty/)
  })

  it('refuses a commit someone else wrote, an unsigned one, a merge, and a list that ends short of the head', () => {
    assert.match(bumpContentProblem({ ...ok, commits: [commit(PARENT), commit(HEAD, { author: { login: 'gorfednet' } })] }), /commit aaaaaaa is by gorfednet, not Dependabot/)
    assert.match(bumpContentProblem({ ...ok, commits: [commit(HEAD, { author: null })] }), /an unknown author/)
    assert.match(bumpContentProblem({ ...ok, commits: [commit(HEAD, { commit: { verification: { verified: false } } })] }), /no verified signature/)
    // The near miss: Dependabot's author and a verified signature, but a person amended and signed it.
    assert.match(bumpContentProblem({ ...ok, commits: [commit(HEAD, { committer: { login: 'gorfednet' } })] }), /committed by gorfednet, not by GitHub/)
    assert.match(bumpContentProblem({ ...ok, commits: [commit(HEAD, { committer: null })] }), /an unknown committer/)
    assert.match(bumpContentProblem({ ...ok, commits: [commit(HEAD, { parents: [{ sha: PARENT }, { sha: 'd'.repeat(40) }] })] }), /is a merge commit/)
    assert.match(bumpContentProblem({ ...ok, commits: [commit(PARENT)] }), /does not end at the head/)
  })
})

describe('plan row 1.492: which bumps are the bot\'s', () => {
  const repo = { slug: SLUG, claudeReview: true }
  const allowed = ['gorfednet', DEPENDABOT]
  const reason = (pr, r = repo, authors = allowed) => bumpIneligibleReason(pr, r, 'main', 'ready-to-merge', authors)
  it('an open, unlabelled Dependabot pull request into main in a repo with the reviewer', () => {
    assert.equal(reason(bump()), null)
  })
  it('nothing else', () => {
    assert.equal(reason(bump({ user: { login: 'gorfednet' } })), 'not opened by Dependabot')
    assert.equal(reason(bump({ user: { login: 'dependabot' } })), 'not opened by Dependabot', 'the GraphQL spelling is not the REST login')
    assert.equal(reason(bump({ draft: true })), 'a draft')
    assert.match(reason(bump(), { ...repo, claudeReview: false }), /no Claude reviewer/)
    assert.equal(reason(bump(), { ...repo, dependabotReady: false }), 'dependabotReady is off for this repo')
    assert.equal(reason(bump(), repo, ['gorfednet']), 'dependabot[bot] is not in allowedAuthors')
    assert.equal(reason(bump(), repo, null), 'dependabot[bot] is not in allowedAuthors')
    assert.match(reason(bump(), { ...repo, release: { tagPrefix: 'v' } }), /tags a release on merge/)
    assert.equal(reason(bump({ labels: [{ name: 'hold' }] })), 'labelled hold')
    assert.equal(reason(bump({ labels: [{ name: 'ready-to-merge' }] })), 'already labelled ready-to-merge')
    assert.match(reason(bump({ base: { ref: 'dev' } })), /not the default branch/)
    assert.match(reason(bump({ head: { sha: HEAD, repo: { full_name: 'someone/fork' } } })), /fork/)
  })
})

describe('plan row 1.492: asking again when no review lands', () => {
  const t0 = Date.parse('2026-12-18T19:00:00Z')
  const at = (min) => new Date(t0 + min * 60000).toISOString()
  it('asks at once, then an hour after each ask, then gives up an hour after the last', () => {
    assert.deepEqual(nextBumpReviewAsk({}, t0), { key: 'bump-review-request-1' })
    assert.deepEqual(nextBumpReviewAsk({ 'bump-review-request-1': at(0) }, t0 + 59 * 60000), { wait: 1 })
    assert.deepEqual(nextBumpReviewAsk({ 'bump-review-request-1': at(0) }, t0 + BUMP_REVIEW_RETRY_MINUTES * 60000), { key: 'bump-review-request-2' })
    const all = Object.fromEntries(Array.from({ length: BUMP_REVIEW_ASKS }, (_, i) => [`bump-review-request-${i + 1}`, at(i * 60)]))
    assert.deepEqual(nextBumpReviewAsk(all, t0 + (BUMP_REVIEW_ASKS - 1) * 3600000 + 1000), { wait: 60 })
    assert.deepEqual(nextBumpReviewAsk(all, t0 + BUMP_REVIEW_ASKS * 3600000), { exhausted: true })
  })
  it('a time it cannot read counts as now', () => {
    assert.deepEqual(nextBumpReviewAsk({ 'bump-review-request-1': 'dry-run' }, t0), { wait: 60 })
  })
})

describe('plan row 1.492: a green Dependabot bump, end to end', () => {
  it('not reviewed: asks once per hour, three times, then says once that none landed; never labels', async () => {
    const gh = fake()
    const s = scenario({ repos: reviewed(), github: gh, runner: notRun(), configOverrides: withBot })
    await s.run()
    await s.run()
    assert.equal(asks(gh).length, 1, 'once for this hour')
    s.clock.advance(BUMP_REVIEW_RETRY_MINUTES)
    await s.run()
    s.clock.advance(BUMP_REVIEW_RETRY_MINUTES)
    await s.run()
    assert.equal(asks(gh).length, BUMP_REVIEW_ASKS)
    s.clock.advance(BUMP_REVIEW_RETRY_MINUTES)
    await s.run()
    await s.run()
    assert.equal(asks(gh).length, BUMP_REVIEW_ASKS, 'no fourth ask')
    assert.equal(gh.commentsPosted().filter((c) => c.body.startsWith(BUMP_GAVE_UP_COMMENT)).length, 1)
    assert.equal(writes(gh, 'addLabels').length, 0)
    assert.equal(writes(gh, 'mergePull').length, 0)
  })

  it('a new head is asked for afresh', async () => {
    const gh = fake()
    const s = scenario({ repos: reviewed(), github: gh, runner: notRun(), configOverrides: withBot })
    await s.run()
    gh.pulls[0].head.sha = 'd'.repeat(40)
    await s.run()
    assert.equal(asks(gh).length, 2)
  })

  it('clean: labels it with its own marker, then the merge path merges it', async () => {
    let state = 'not-run'
    const gh = fake()
    const s = scenario({ repos: reviewed(), github: gh, runner: notRun(() => state === 'not-run'), configOverrides: withBot })
    await s.run()
    assert.equal(asks(gh).length, 1)
    state = 'clean'
    await s.run()
    assert.deepEqual(writes(gh, 'addLabels'), [{ name: 'addLabels', slug: SLUG, n: 7, labels: ['ready-to-merge'] }])
    const posted = gh.commentsPosted().filter((c) => c.body.startsWith(BUMP_LABEL_COMMENT))
    assert.equal(posted.length, 1)
    assert.match(posted[0].body, new RegExp(`<!-- ship-bot:labelled:${HEAD} -->`))
    assert.deepEqual({ ...s.state().pr(SLUG, 7).botLabelled, at: 'x' }, { sha: HEAD, at: 'x', bump: true })
    assert.equal(writes(gh, 'mergePull').length, 0, 'the merge waits for the next pass')
    await s.run()
    assert.deepEqual(writes(gh, 'mergePull').map((w) => w.sha), [HEAD])
  })

  it('findings: no label and no request', async () => {
    const gh = fake()
    const s = scenario({ repos: mergeOnly(), github: gh, runner: findings(), configOverrides: withBot })
    await s.run()
    assert.equal(writes(gh, 'addLabels').length, 0)
    assert.equal(asks(gh).length, 0)
  })

  it('red checks: no request and no label', async () => {
    const gh = fake({ runs: [{ name: 'check / check', status: 'completed', conclusion: 'failure', started_at: '2026-10-09T12:00:00Z' }] })
    const s = scenario({ repos: reviewed(), github: gh, runner: notRun(), configOverrides: withBot })
    await s.run()
    assert.equal(asks(gh).length, 0)
    assert.equal(writes(gh, 'addLabels').length, 0)
  })

  it('a file beyond manifests and lockfiles, or a commit by someone else: no request, no label, said in the log', async () => {
    for (const [files, commits, re] of [
      [['package.json', 'src/app.js'], undefined, /src\/app\.js, which is not a dependency manifest/],
      [LOCKS, [commit(HEAD, { author: { login: 'gorfednet' } })], /is by gorfednet, not Dependabot/],
    ]) {
      const gh = fake({ files, commits })
      const s = scenario({ repos: reviewed(), github: gh, runner: notRun(), configOverrides: withBot })
      await s.run()
      assert.equal(asks(gh).length, 0)
      assert.equal(writes(gh, 'addLabels').length, 0)
      assert.ok(s.logs.some((l) => re.test(l)), s.logs.join('\n'))
    }
  })

  it('observed (live false): says what it would do and writes nothing', async () => {
    const gh = fake()
    const s = scenario({ repos: reviewed({ live: false }), github: gh, configOverrides: withBot })
    await s.run()
    assert.equal(gh.writes.length, 0)
    assert.ok(s.logs.some((l) => /would add ready-to-merge/.test(l)), s.logs.join('\n'))
  })

  it('a Dependabot rebase after the bot labelled it: the label comes off, and the new head is reviewed and labelled afresh', async () => {
    const gh = fake()
    const s = scenario({ repos: reviewed(), github: gh, configOverrides: withBot })
    await s.run()
    assert.equal(writes(gh, 'addLabels').length, 1)
    gh.pulls[0].head.sha = 'd'.repeat(40)
    await s.run()
    assert.equal(writes(gh, 'mergePull').length, 0)
    assert.equal(writes(gh, 'removeLabel').length, 1)
    assert.equal(s.state().pr(SLUG, 7).takenBack, undefined, "the bot's own unlabel is no take-back")
    await s.run()
    assert.equal(writes(gh, 'addLabels').length, 2, 'labelled again on the new head')
    assert.equal(s.state().pr(SLUG, 7).botLabelled.sha, 'd'.repeat(40))
  })

  it('a take-back is a person\'s unlabel of ready-to-merge after the App labelled; nothing else', async () => {
    const other = { login: 'other-app[bot]', type: 'Bot' }
    for (const [what, events, githubApp, labelled] of [
      ['the App\'s own unlabel', [ev('labeled', BOT), ev('unlabeled', BOT)], APP, 1],
      ['a person\'s unlabel after the App labelled', [ev('labeled', BOT), ev('unlabeled', PERSON)], APP, 0],
      ['another App\'s unlabel after the App labelled', [ev('labeled', BOT), ev('unlabeled', other)], APP, 0],
      ['a person removing their own label before the App ever labelled', [ev('labeled', PERSON), ev('unlabeled', PERSON)], APP, 1],
      ['a person removing hold, not ready-to-merge', [ev('labeled', BOT), ev('unlabeled', PERSON, 'hold')], APP, 1],
      ['an App with no slug: its own unlabel, by type Bot', [ev('labeled', BOT), ev('unlabeled', BOT)], { appId: 1, privateKeyFile: '/tmp/x.pem' }, 1],
      ['an App with no slug: a person\'s unlabel', [ev('labeled', BOT), ev('unlabeled', PERSON)], { appId: 1, privateKeyFile: '/tmp/x.pem' }, 0],
      ['a user token: every unlabel counts', [ev('labeled', PERSON), ev('unlabeled', PERSON)], null, 0],
      ['a user token with no unlabel', [], null, 1],
    ]) {
      const gh = fake({ events })
      const s = scenario({ repos: reviewed(), github: gh, configOverrides: githubApp ? { ...withBot, githubApp } : { allowedAuthors: withBot.allowedAuthors } })
      await s.run()
      assert.equal(writes(gh, 'addLabels').length, labelled, what)
    }
  })

  it('a person who takes the bot\'s label off keeps it off, even with the state file lost', async () => {
    const gh = fake()
    const s = scenario({ repos: reviewed(), github: gh, configOverrides: withBot })
    await s.run()
    assert.equal(writes(gh, 'addLabels').length, 1)
    gh.pulls[0].labels = []
    gh.events.push(ev('unlabeled', PERSON))
    await s.run()
    await s.run()
    assert.equal(writes(gh, 'addLabels').length, 1, 'not labelled again')
    rmSync(s.statePath)
    await s.run()
    assert.equal(writes(gh, 'addLabels').length, 1, 'not labelled again from a lost state file')
    assert.ok(s.logs.some((l) => /bump left alone \(a person took ready-to-merge off/.test(l)), s.logs.join('\n'))
  })

  it('H1: after the bot unlabels a moved head, a label a person puts on the new head is theirs and stays', async () => {
    let state = 'clean'
    const gh = fake()
    const s = scenario({ repos: reviewed(), github: gh, runner: notRun(() => state === 'not-run'), configOverrides: withBot })
    await s.run()
    assert.equal(writes(gh, 'addLabels').length, 1)
    gh.pulls[0].head.sha = 'd'.repeat(40)
    state = 'not-run'
    await s.run()
    assert.equal(writes(gh, 'removeLabel').length, 1, 'the bot\'s label comes off the moved head')
    await s.run()
    assert.equal(writes(gh, 'addLabels').length, 1, 'no review yet, so the bot has not relabelled')
    gh.pulls[0].labels = [{ name: 'ready-to-merge' }]
    gh.events.push(ev('labeled', PERSON))
    state = 'clean'
    await s.run()
    assert.equal(writes(gh, 'removeLabel').length, 1, 'the person\'s label is not stripped')
    assert.deepEqual(writes(gh, 'mergePull').map((w) => w.sha), ['d'.repeat(40)])
  })

  it('the bot\'s bump label comes off if the author is no longer Dependabot', async () => {
    const gh = fake()
    const s = scenario({ repos: reviewed(), github: gh, configOverrides: withBot })
    await s.run()
    gh.pulls[0].user = { login: 'gorfednet' }
    await s.run()
    assert.equal(writes(gh, 'mergePull').length, 0)
    assert.equal(writes(gh, 'removeLabel').length, 1)
    assert.ok(s.logs.some((l) => /labelled it as a Dependabot bump and its author is gorfednet/.test(l)), s.logs.join('\n'))
  })

  it('at label time a clean review is required: findings with every thread answered get no label', async () => {
    const gh = fake({ threads: [answeredThread] })
    const s = scenario({ repos: mergeOnly(), github: gh, runner: findings(), configOverrides: withBot })
    await s.run()
    assert.equal(writes(gh, 'addLabels').length, 0)
  })

  it('a clean verdict with a reviewer thread raised on the head gets no label', async () => {
    const gh = fake({ threads: [answeredThread] })
    const s = scenario({ repos: mergeOnly(), github: gh, configOverrides: withBot })
    await s.run()
    assert.equal(writes(gh, 'addLabels').length, 0)
  })

  it('without dependabot[bot] in allowedAuthors nothing is asked or labelled', async () => {
    const gh = fake()
    const s = scenario({ repos: reviewed(), github: gh, runner: notRun(), configOverrides: { githubApp: APP } })
    await s.run()
    assert.equal(gh.writes.length, 0)
  })

  it('a stale needs-fix label on an unlabelled bump is dropped', async () => {
    const gh = fake({ pulls: [bump({ labels: [{ name: 'needs-fix' }] })] })
    const s = scenario({ repos: reviewed(), github: gh, runner: notRun(), configOverrides: withBot })
    await s.run()
    assert.deepEqual(writes(gh, 'removeLabel').map((w) => w.label), ['needs-fix'])
  })

  it('a hidden marker someone else pasted does not stop the bot asking', async () => {
    const gh = fake({ comments: [{ pr: 7, body: `<!-- ship-bot:bump-review-request-1:${HEAD} -->`, user: { login: 'stranger' } }] })
    const s = scenario({ repos: reviewed(), github: gh, runner: notRun(), configOverrides: withBot })
    await s.run()
    assert.equal(asks(gh).length, 1)
  })

  it('a bump the bot labelled merges only on a clean review, even in a merge-only repo with every thread answered', async () => {
    let state = 'clean'
    const runner = makeRunner({ handle: (cmd) => (isStatus(cmd) && state === 'findings' ? { code: 1, stdout: '#7  findings  Claude reviewed aaaaaaaaa: 1 finding(s)\n' } : undefined) })
    const gh = fake()
    const s = scenario({ repos: mergeOnly(), github: gh, runner, configOverrides: withBot })
    await s.run()
    assert.equal(writes(gh, 'addLabels').length, 1)
    // A forced re-review of the same head finds something, and a session answers its thread.
    state = 'findings'
    gh.threads = [answeredThread]
    await s.run()
    assert.equal(writes(gh, 'mergePull').length, 0)
    assert.ok(s.logs.some((l) => /labelled this Dependabot bump itself, so nobody read its findings/.test(l)), s.logs.join('\n'))
  })

  it('with the state file lost after labelling, the bump marker still makes the label the bot\'s and a moved head takes it off', async () => {
    const gh = fake()
    const s = scenario({ repos: reviewed(), github: gh, configOverrides: withBot })
    await s.run()
    rmSync(s.statePath)
    gh.pulls[0].head.sha = 'd'.repeat(40)
    await s.run()
    assert.equal(writes(gh, 'removeLabel').length, 1)
    assert.equal(writes(gh, 'mergePull').length, 0)
    assert.ok(s.logs.some((l) => /rebuilt from its comment marker on aaaaaaa/.test(l)), s.logs.join('\n'))
  })

  it('a bump a person labelled is theirs: the bump path does not touch it', async () => {
    const gh = fake({ pulls: [bump({ labels: [{ name: 'ready-to-merge' }] })], files: ['src/app.js'] })
    const s = scenario({ repos: reviewed(), github: gh, configOverrides: withBot })
    await s.run()
    assert.equal(gh.calls.filter((c) => c.name === 'listPullCommits').length, 0)
    assert.deepEqual(writes(gh, 'mergePull').map((w) => w.sha), [HEAD])
  })

  it('a bump that changes a pausedIfChanged path is a person\'s: no request, no label', async () => {
    const gh = fake({ files: ['server/package.json', 'server/package-lock.json'] })
    const s = scenario({ repos: reviewed({ pausedIfChanged: ['server/'] }), github: gh, runner: notRun(), configOverrides: withBot })
    await s.run()
    assert.equal(gh.writes.length, 0)
    assert.ok(s.logs.some((l) => /changes paused paths \(server\/package\.json, server\/package-lock\.json\), whose merge is the owner's/.test(l)), s.logs.join('\n'))
    // The near miss: a root lockfile in the same repo is not paused.
    const gh2 = fake()
    const s2 = scenario({ repos: reviewed({ pausedIfChanged: ['server/'] }), github: gh2, runner: notRun(), configOverrides: withBot })
    await s2.run()
    assert.equal(asks(gh2).length, 1)
  })

  it('an App with no slug is said once a pass, at warn', async () => {
    const gh = fake()
    const s = scenario({ repos: reviewed(), github: gh, runner: notRun(), configOverrides: { ...withBot, githubApp: { appId: 1, privateKeyFile: '/tmp/x.pem' } } })
    await s.run()
    assert.equal(s.logs.filter((l) => /githubApp\.slug is not set/.test(l)).length, 1, s.logs.join('\n'))
  })

  it('with a user token and a lost state file, the bot\'s bump label on a moved head comes off once', async () => {
    const gh = fake()
    gh.labelActor = null
    const s = scenario({ repos: reviewed(), github: gh, configOverrides: { allowedAuthors: withBot.allowedAuthors } })
    await s.run()
    assert.equal(writes(gh, 'addLabels').length, 1)
    rmSync(s.statePath)
    gh.pulls[0].head.sha = 'd'.repeat(40)
    await s.run()
    assert.equal(writes(gh, 'removeLabel').length, 1)
    assert.equal(writes(gh, 'mergePull').length, 0)
  })

  it('dependabotReady false keeps the repo out', async () => {
    const gh = fake()
    const s = scenario({ repos: reviewed({ dependabotReady: false }), github: gh, runner: notRun(), configOverrides: withBot })
    await s.run()
    assert.equal(gh.writes.length, 0)
  })
})
