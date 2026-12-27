import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { evaluateReview, gateTokensOf, isAnsweredProseLow, isProsePath, opensWithLow, parseReviewStatus } from '../lib/gates.mjs'
import { gateTokens } from '../../scripts/lib/reviewVerdict.mjs'
import { FakeGitHub, HEAD, makePr, makeRunner, pastCapVerdicts, repoEntry, scenario } from './fakes.mjs'

const merges = (gh) => gh.writes.filter((w) => w.name === 'mergePull')
const findings = (cmd) => (cmd.args?.[0]?.endsWith('/review-status.mjs') ? { code: 1, stdout: '#7  findings  Claude reviewed aaaaaaaaa: 1 finding(s)\n' } : undefined)
const answered = (body) => ({
  isResolved: false,
  author: 'github-actions',
  path: 'x.mjs',
  url: 'u',
  body,
  comments: [{ author: 'github-actions', createdAt: '2026-10-09T10:00:00Z' }, { author: 'gorfednet', createdAt: '2026-10-09T10:30:00Z' }],
})
/** With a clone and 3 or more reviewed heads (pastCapVerdicts), review-status ends its verdict with the merges it judged (row 1.662). */
const judged = (handle) => (cmd) => {
  const r = handle(cmd)
  return r && { ...r, stdout: `${r.stdout}  base-merges: none\n` }
}
const run = async (files, body, { resolved = false, handle = findings, onHead = false, commit = null, slug } = {}) => {
  const thread = answered(body)
  if (onHead) thread.comments[0].commit = HEAD
  if (commit) thread.comments[0].commit = commit
  // A head in another repository is a fork and never merges, so the pull's head follows the slug.
  const pulls = slug ? { pulls: [makePr({ head: { sha: HEAD, repo: { full_name: slug } } })] } : {}
  const gh = new FakeGitHub({ threads: [{ ...thread, isResolved: resolved }], files, comments: pastCapVerdicts(), ...pulls })
  const s = scenario({ repos: [repoEntry({ ...(slug ? { slug } : {}), claudeReview: true, mode: 'merge-only', reason: 'r', envFiles: undefined, setup: undefined, deploy: undefined })].map(({ envFiles, setup, deploy, ...r }) => r), github: gh, runner: makeRunner({ handle: judged(handle) }) })
  await s.run()
  return { gh, s }
}

describe('control-plane PRs need a clean review for Medium and High threads (row 1.14)', () => {
  it('a High or Medium thread, answered, on a control-plane path: no merge, and the comment says why', async () => {
    for (const body of ['High: x', 'Medium: x', '**High**: x', '[Medium] x', '🔴 High x']) {
      const { gh } = await run(['ship-bot/lib/bot.mjs'], body)
      assert.equal(merges(gh).length, 0, body)
      assert.match(gh.commentsPosted()[0].body, /control-plane paths and a Medium or High thread was raised/)
    }
  })
  // Changed 14 November 2026: this test used to assert that a Low-only relief round merged a replied High.
  // The rule says a reply never lifts a Medium or High on a control-plane change, in any round.
  const relief = (cmd) => (cmd.args?.[0]?.endsWith('/review-status.mjs') ? { code: 0, stdout: '#7  clean  Claude reviewed aaaaaaaaa (round 5 of 4): 1 Low finding(s), triage by reply\n' } : undefined)
  // Changed 5 December 2026 (row 1.305): a resolved High used to merge when the head's findings were answered. shipping.md's
  // Low-strict rule says a control-plane PR that ever had a Medium or High merges only on a clean review, so a resolved one holds too.
  it('a High thread that was fixed and resolved holds findings on the head, in a relief round too', async () => {
    assert.equal(merges((await run(['ship-bot/lib/bot.mjs'], 'High: x', { resolved: true })).gh).length, 0)
    assert.equal(merges((await run(['ship-bot/lib/bot.mjs'], 'High: x', { resolved: true, handle: relief })).gh).length, 0)
  })
  it('a Low-only relief round past the cap lifts a replied Low, never a replied Medium or High', async () => {
    assert.equal(merges((await run(['ship-bot/lib/bot.mjs'], 'Low: x', { handle: relief })).gh).length, 1)
    for (const body of ['High: x', 'Medium: x']) assert.equal(merges((await run(['ship-bot/lib/bot.mjs'], body, { handle: relief })).gh).length, 0, body)
  })
  it('severity is read fail closed: a thread that does not open with Low counts as Medium', async () => {
    for (const body of ['**Medium** x', 'Severity: High. x', 'This loop never ends.', '', 'Lowering the timeout hides it', 'Low-risk, but it drops the check', 'Low/Medium: x', 'Low to Medium: x', 'Low (High if the lock is held): x', '[Low] x', '🟡 Low x']) {
      assert.equal(opensWithLow(body), false, body)
      assert.equal(merges((await run(['ship-bot/lib/bot.mjs'], body)).gh).length, 0, body)
    }
    for (const body of ['Low: x', '**Low**: x', '**Low:** x', 'Low. x', 'Low - x', 'Low — x', '🟡 Low: x', 'Severity: Low. x']) {
      assert.equal(opensWithLow(body), true, body)
      assert.equal(merges((await run(['ship-bot/lib/bot.mjs'], body)).gh).length, 1, body)
    }
    assert.equal(merges((await run(['docs/readme.md'], 'This loop never ends.')).gh).length, 1, 'ordinary paths keep triage by reply')
  })
  it('ops 94 as it stood: scripts/lib/ in ops, a replied Medium from an earlier commit, head review blocking=0 with one Low, round 3 (read here as round 2: the 3-head stop, row 1.373, is tested in threeHeadStop.test.mjs)', async () => {
    const EARLIER = 'd'.repeat(40)
    const at = (commit, body) => ({ ...answered(body), path: 'scripts/lib/x.mjs', comments: [{ author: 'github-actions', createdAt: '2026-11-14T20:00:00Z', commit }, { author: 'gorfednet', createdAt: '2026-11-14T20:30:00Z', commit }] })
    const round3 = (cmd) => (cmd.args?.[0]?.endsWith('/review-status.mjs') ? { code: 1, stdout: '#7  findings  Claude reviewed aaaaaaaaa (round 2 of 4): 1 finding(s), blocking=0\n' } : undefined)
    const ops = (threads) => {
      const gh = new FakeGitHub({ threads, files: ['scripts/lib/x.mjs'], pulls: [makePr({ head: { sha: HEAD, repo: { full_name: 'gorfednet/ops' } } })] })
      const { envFiles, setup, deploy, ...row } = repoEntry({ slug: 'gorfednet/ops', dir: 'ops', claudeReview: true, mode: 'merge-only', reason: 'r' })
      return { gh, s: scenario({ repos: [row], github: gh, runner: makeRunner({ handle: round3 }) }) }
    }
    const planted = ops([at(EARLIER, 'Medium: the lock is read before it is taken'), at(HEAD, 'Low: a stale comment')])
    await planted.s.run()
    assert.equal(merges(planted.gh).length, 0, planted.s.logs.join('\n'))
    assert.match(planted.gh.commentsPosted()[0].body, /control-plane paths and a Medium or High thread was raised/)
    // Row 1.305: resolving the earlier Medium doesn't lift it. The replied Low still holds; every Low on it is fixed with a push.
    // (Before 5 December 2026 this merged, against shipping.md's Low-strict rule.)
    const fixed = ops([{ ...at(EARLIER, 'Medium: the lock is read before it is taken'), isResolved: true }, at(HEAD, 'Low: a stale comment')])
    await fixed.s.run()
    assert.equal(merges(fixed.gh).length, 0, fixed.s.logs.join('\n'))
    assert.match(fixed.gh.commentsPosted()[0].body, /control-plane paths and a Medium or High thread was raised/)
    // A clean review of a new head merges despite the resolved earlier Medium: no deadlock.
    const clean = (cmd) => (cmd.args?.[0]?.endsWith('/review-status.mjs') ? { code: 0, stdout: '#7  clean  Claude reviewed aaaaaaaaa: no findings\n' } : undefined)
    const gh2 = new FakeGitHub({ threads: [{ ...at(EARLIER, 'Medium: x'), isResolved: true }], files: ['scripts/lib/x.mjs'], pulls: [makePr({ head: { sha: HEAD, repo: { full_name: 'gorfednet/ops' } } })] })
    const { envFiles: e2, setup: u2, deploy: d2, ...row2 } = repoEntry({ slug: 'gorfednet/ops', dir: 'ops', claudeReview: true, mode: 'merge-only', reason: 'r' })
    await scenario({ repos: [row2], github: gh2, runner: makeRunner({ handle: clean }) }).run()
    assert.equal(merges(gh2).length, 1)
    // Near miss: the same pull request that never had a Medium or High merges on the replied Low.
    const never = ops([at(HEAD, 'Low: a stale comment')])
    await never.s.run()
    assert.equal(merges(never.gh).length, 1, never.s.logs.join('\n'))
  })
  it('a clean verdict does not lift a thread raised on this same commit (forced re-review), but a thread on an earlier commit passes', async () => {
    const clean = (cmd) => (cmd.args?.[0]?.endsWith('/review-status.mjs') ? { code: 0, stdout: '#7  clean  Claude reviewed aaaaaaaaa: no findings\n' } : undefined)
    for (const body of ['Medium: x', 'High: x']) {
      const { gh } = await run(['ship-bot/lib/bot.mjs'], body, { handle: clean, onHead: true })
      assert.equal(merges(gh).length, 0, body)
      assert.match(gh.commentsPosted()[0].body, /raised on the commit it reviewed/)
    }
    // Medium on an earlier commit, clean head (merge of main or a fixed push): merges.
    assert.equal(merges((await run(['ship-bot/lib/bot.mjs'], 'Medium: x', { handle: clean })).gh).length, 1)
    // Near miss: a Low on this commit on a control-plane PR that never had a Medium or High still merges.
    assert.equal(merges((await run(['ship-bot/lib/bot.mjs'], 'Low: x', { handle: clean, onHead: true })).gh).length, 1)
  })
  it('a merge of main on top of a forced-clean head keeps that head\'s threads (reviewed commit, not the PR head)', async () => {
    const H1 = 'd'.repeat(40)
    const E = 'e'.repeat(40)
    const inherited = (cmd) => (cmd.args?.[0]?.endsWith('/review-status.mjs') ? { code: 0, stdout: '#7  clean  Claude reviewed ddddddddd (clean); 1 later commit(s) up to aaaaaaaaa are clean merges of main\n' } : undefined)
    // Medium on H1, forced clean on H1, merge of main H2: still no merge.
    const held = await run(['ship-bot/lib/bot.mjs'], 'Medium: x', { handle: inherited, commit: H1 })
    assert.equal(merges(held.gh).length, 0)
    assert.match(held.gh.commentsPosted()[0].body, /raised on the commit it reviewed \(ddddddd\)/)
    // Medium on an earlier commit than the reviewed one: merges.
    assert.equal(merges((await run(['ship-bot/lib/bot.mjs'], 'Medium: x', { handle: inherited, commit: E })).gh).length, 1)
  })
  it('resolving a High thread this head\'s review opened is a reply, not a triage: still no merge', async () => {
    assert.equal(merges((await run(['ship-bot/lib/bot.mjs'], 'High: x', { resolved: true, onHead: true })).gh).length, 0)
  })
  it('a Low thread answered, or any thread on an ordinary path, still merges on the reply', async () => {
    assert.equal(merges((await run(['ship-bot/lib/bot.mjs'], 'Low: x')).gh).length, 1)
    assert.equal(merges((await run(['docs/readme.md'], 'High: x')).gh).length, 1)
  })
  it('in gorfednet/.github docs/claude-home/ is such a path; in another repo it is ordinary docs', async () => {
    assert.equal(merges((await run(['docs/claude-home/rules/x.md'], 'High: x', { slug: 'gorfednet/.github' })).gh).length, 0)
    assert.equal(merges((await run(['docs/claude-home/rules/x.md'], 'High: x')).gh).length, 1)
    assert.equal(merges((await run(['docs/readme.md'], 'High: x', { slug: 'gorfednet/.github' })).gh).length, 1, 'the .github fixture itself can merge')
  })
  it('in gorfednet/ops control/claude-home/ is such a path; a handoff beside it is ordinary docs', async () => {
    assert.equal(merges((await run(['control/claude-home/rules/x.md'], 'High: x', { slug: 'gorfednet/ops' })).gh).length, 0)
    assert.equal(merges((await run(['control/handoff/x.md'], 'High: x', { slug: 'gorfednet/ops' })).gh).length, 1)
  })
  it('in gorfednet/ops everything an install puts on a host is such a path (plan row 3.20f); the plan, docs and tests are ordinary', async () => {
    for (const file of ['hosts/installs.json', 'infra/expiry-watch/install.sh', 'hosts/house-common/update-ops.sh', 'hosts/pool-host/ops-drift/ops-drift.service', 'scripts/expiry-watch.mjs', 'scripts/ops-drift.mjs', 'scripts/lib/opsInstalls.mjs', 'credentials.json', 'rotations.json', 'crawler-policy.json', 'cta-sites.json', 'inventory-patches/x.json', 'control/ship-bot-patches/x.json', 'control/phases.json', 'control/branch-deletes.json', 'control/approved-addresses.txt']) {
      assert.equal(merges((await run([file], 'High: x', { slug: 'gorfednet/ops' })).gh).length, 0, file)
    }
    for (const file of ['docs/maintenance.md', 'test/opsInstalls.test.mjs', 'README.md', 'docs/credentials.json', 'control/branch-keep.json', 'hostsx/a.md']) {
      assert.equal(merges((await run([file], 'High: x', { slug: 'gorfednet/ops' })).gh).length, 1, file)
    }
    assert.equal(merges((await run(['hosts/installs.json'], 'High: x')).gh).length, 1, 'only in ops')
  })
})

describe('a Low on a Markdown file is answered in its thread on a Low-strict control-plane PR (rule 1.350 (e), plan row 1.352)', () => {
  const EARLIER = 'd'.repeat(40)
  const thread = (commit, body, path, { replied = true, resolved = false } = {}) => ({
    isResolved: resolved,
    author: 'github-actions',
    path,
    line: 3,
    url: 'u',
    body,
    comments: [{ author: 'github-actions', createdAt: '2026-12-06T20:00:00Z', commit }, ...(replied ? [{ author: 'gorfednet', createdAt: '2026-12-06T20:30:00Z', commit }] : [])],
  })
  // The earlier Medium makes the PR Low-strict; it was fixed with a push and replied to.
  const medium = () => thread(EARLIER, 'Medium: the lock is read before it is taken', 'scripts/lib/x.mjs')
  const verdict = (stdout, code = 1) => (cmd) => (cmd.args?.[0]?.endsWith('/review-status.mjs') ? { code, stdout } : undefined)
  const T = ' [blocking=0 verdicts=1 headBlocking=0]'
  const oneFinding = verdict('#7  findings  Claude reviewed aaaaaaaaa (round 2 of 4): 1 finding(s) [blocking=0 verdicts=1 headBlocking=0]\n')
  const ops = async (threads, handle = oneFinding) => {
    const gh = new FakeGitHub({ threads, files: ['scripts/lib/x.mjs', 'README.md'], comments: pastCapVerdicts(), pulls: [makePr({ head: { sha: HEAD, repo: { full_name: 'gorfednet/ops' } } })] })
    const { envFiles, setup, deploy, ...row } = repoEntry({ slug: 'gorfednet/ops', dir: 'ops', claudeReview: true, mode: 'merge-only', reason: 'r' })
    const s = scenario({ repos: [row], github: gh, runner: makeRunner({ handle: judged(handle) }) })
    await s.run()
    return { gh, s, merged: merges(gh).length }
  }

  it('a replied Low on a README merges: the reply answers it', async () => {
    for (const path of ['README.md', 'control/claude-home/rules/shipping.md', 'docs/x.MARKDOWN']) {
      const r = await ops([medium(), thread(HEAD, 'Low: the README names the old flag', path)])
      assert.equal(r.merged, 1, `${path}\n${r.s.logs.join('\n')}`)
    }
  })
  it('a replied Low on code still holds: Low-strict covers code', async () => {
    for (const path of ['scripts/lib/x.mjs', 'install.sh', 'x.md.mjs', 'config.json', null]) {
      const r = await ops([medium(), thread(HEAD, 'Low: a stale comment', path)])
      assert.equal(r.merged, 0, String(path))
      assert.match(r.gh.commentsPosted()[0].body, /control-plane paths and a Medium or High thread was raised/)
    }
  })
  it('a replied Medium or High on a README still holds', async () => {
    for (const body of ['Medium: the README tells the owner to run the wrong command', 'High: x', 'Low/Medium: x']) {
      assert.equal((await ops([medium(), thread(HEAD, body, 'README.md')])).merged, 0, body)
    }
  })
  it('a prose Low with no reply, a reply before the reviewer\'s latest comment, or only a resolve, still holds', async () => {
    assert.equal((await ops([medium(), thread(HEAD, 'Low: x', 'README.md', { replied: false })])).merged, 0, 'no reply')
    assert.equal((await ops([medium(), thread(HEAD, 'Low: x', 'README.md', { replied: false, resolved: true })])).merged, 0, 'resolved only')
    const stale = thread(HEAD, 'Low: x', 'README.md')
    stale.comments.push({ author: 'github-actions', createdAt: '2026-12-06T20:45:00Z', commit: HEAD })
    assert.equal((await ops([medium(), stale])).merged, 0, 'reviewer spoke last')
  })
  it('fails closed on the count: a finding with no thread on the reviewed commit holds', async () => {
    const two = verdict('#7  findings  Claude reviewed aaaaaaaaa (round 2 of 4): 2 finding(s) [blocking=0 verdicts=1 headBlocking=0]\n')
    assert.equal((await ops([medium(), thread(HEAD, 'Low: x', 'README.md')], two)).merged, 0, 'verdict counts 2, one thread')
    const unread = verdict('#7  findings  Claude reviewed aaaaaaaaa (round 2 of 4) [blocking=0 verdicts=1 headBlocking=0]\n')
    assert.equal((await ops([medium(), thread(HEAD, 'Low: x', 'README.md')], unread)).merged, 0, 'count unreadable')
    // A prose Low raised on an earlier commit is not this head's finding: the head's finding has no thread to judge.
    assert.equal((await ops([medium(), thread(EARLIER, 'Low: x', 'README.md')])).merged, 0, 'Low on an earlier commit only')
  })
  it('an earlier thread left unanswered still holds', async () => {
    const r = await ops([thread(EARLIER, 'Medium: x', 'scripts/lib/x.mjs', { replied: false }), thread(HEAD, 'Low: x', 'README.md')])
    assert.equal(r.merged, 0)
  })
  it('two prose Lows and one code Low on the same head: the code Low holds', async () => {
    const three = verdict('#7  findings  Claude reviewed aaaaaaaaa (round 2 of 4): 3 finding(s) [blocking=0 verdicts=1 headBlocking=0]\n')
    const lows = [thread(HEAD, 'Low: a', 'README.md'), thread(HEAD, 'Low: b', 'docs/x.md')]
    assert.equal((await ops([medium(), ...lows, thread(HEAD, 'Low: c', 'scripts/lib/x.mjs')], three)).merged, 0)
    const two = verdict('#7  findings  Claude reviewed aaaaaaaaa (round 2 of 4): 2 finding(s) [blocking=0 verdicts=1 headBlocking=0]\n')
    assert.equal((await ops([medium(), ...lows], two)).merged, 1)
  })
  it('a relief round past the cap reads the same way', async () => {
    const relief = verdict('#7  clean  Claude reviewed aaaaaaaaa (round 5 of 4): 1 Low finding(s), triage by reply [blocking=0 verdicts=1 headBlocking=0]\n', 0)
    assert.equal((await ops([medium(), thread(HEAD, 'Low: x', 'README.md')], relief)).merged, 1)
    assert.equal((await ops([medium(), thread(HEAD, 'Low: x', 'scripts/lib/x.mjs')], relief)).merged, 0)
  })
  it('a forced clean re-review of the same head: answered prose Lows on it pass, a code Low or a Medium on it holds', async () => {
    const clean = verdict('#7  clean  Claude reviewed aaaaaaaaa: no findings [blocking=0 verdicts=2 headBlocking=0]\n', 0)
    assert.equal((await ops([medium(), thread(HEAD, 'Low: x', 'README.md')], clean)).merged, 1)
    const code = await ops([medium(), thread(HEAD, 'Low: x', 'scripts/lib/x.mjs')], clean)
    assert.equal(code.merged, 0)
    assert.match(code.gh.commentsPosted()[0].body, /raised on the commit it reviewed/)
    assert.equal((await ops([medium(), thread(HEAD, 'Medium: x', 'README.md')], clean)).merged, 0)
    assert.equal((await ops([medium(), thread(HEAD, 'Low: x', 'README.md', { replied: false })], clean)).merged, 0, 'unanswered prose Low')
  })
  it('fails closed on the verdict tokens: a second verdict on this head, blocking above 0, or no tokens holds', async () => {
    const low = () => [medium(), thread(HEAD, 'Low: x', 'README.md')]
    const at = (tokens) => verdict(`#7  findings  Claude reviewed aaaaaaaaa (round 2 of 4): 1 finding(s)${tokens}\n`)
    // Review 1 raised the README Low; a forced review 2 of the same head kept a Medium only in its verdict comment.
    const second = await ops(low(), at(' [blocking=1 verdicts=2 headBlocking=1]'))
    assert.equal(second.merged, 0)
    assert.match(second.gh.commentsPosted()[0].body, /but not here: the verdict must be this head's only one and read blocking=0/)
    assert.equal((await ops(low(), at(' [blocking=0 verdicts=2 headBlocking=0]'))).merged, 0, 'two verdicts on one head, both blocking=0')
    assert.equal((await ops(low(), at(' [blocking=1 verdicts=1 headBlocking=1]'))).merged, 0, 'blocking=1')
    assert.equal((await ops(low(), at(' [blocking=? verdicts=1 headBlocking=?]'))).merged, 0, 'a verdict line with no blocking')
    assert.equal((await ops(low(), at(''))).merged, 0, 'no tokens (an older review-status)')
  })
  it('a forced clean of the same head holds the answered prose Low when an earlier verdict on it had blocking above 0, or no tokens', async () => {
    const clean = (tokens) => verdict(`#7  clean  Claude reviewed aaaaaaaaa: no findings${tokens}\n`, 0)
    assert.equal((await ops([medium(), thread(HEAD, 'Low: x', 'README.md')], clean(' [blocking=0 verdicts=2 headBlocking=1]'))).merged, 0)
    assert.equal((await ops([medium(), thread(HEAD, 'Low: x', 'README.md')], clean(''))).merged, 0)
    // A clean inherited through merges of main prints no tokens: an answered prose Low on the reviewed commit holds, as before.
    const inherited = verdict('#7  clean  Claude reviewed aaaaaaaaa (clean); 1 later commit(s) up to bbbbbbbbb are clean merges of main\n', 0)
    assert.equal((await ops([medium(), thread(HEAD, 'Low: x', 'README.md')], inherited)).merged, 0)
  })
  it('the gate reads what review-status prints (gateTokens and gateTokensOf change together)', () => {
    const v = { blocking: 0, headVerdicts: 1, headBlocking: 0 }
    assert.deepEqual(gateTokensOf(`Claude reviewed aaaaaaaaa (round 2 of 4): 1 finding(s) ${gateTokens(v)}  https://x/1`), { blocking: 0, verdicts: 1, headBlocking: 0 })
    assert.deepEqual(gateTokensOf(gateTokens({ blocking: null, headVerdicts: 2, headBlocking: null })), { blocking: null, verdicts: 2, headBlocking: null })
    assert.deepEqual(gateTokensOf('no tokens'), { blocking: null, verdicts: null, headBlocking: null })
    const parsed = parseReviewStatus({ code: 1, stdout: `#7  findings  Claude reviewed aaaaaaaaa (round 2 of 4): 1 finding(s) ${gateTokens(v)}  https://x/1\n` }, 7)
    assert.equal(parsed.state, 'findings')
    assert.equal(gateTokensOf(parsed.detail).blocking, 0)
  })
  it('a PR the bot readied in a deploying repo stays strict: an answered prose Low on its head holds under findings, relief and a forced clean', async () => {
    const t = { ...thread(HEAD, 'Low: x', 'README.md') }
    const lines = {
      findings: { code: 1, stdout: `#7  findings  Claude reviewed aaaaaaaaa (round 2 of 4): 1 finding(s)${T}\n` },
      relief: { code: 0, stdout: `#7  clean  Claude reviewed aaaaaaaaa (round 5 of 4): 1 Low finding(s), triage by reply${T}\n` },
      clean: { code: 0, stdout: '#7  clean  Claude reviewed aaaaaaaaa: no findings [blocking=0 verdicts=2 headBlocking=0]\n' },
    }
    for (const [name, result] of Object.entries(lines)) {
      const ctx = {
        clock: { now: () => new Date('2026-12-06T21:00:00Z') },
        config: { scripts: { reviewStatus: '/x/review-status.mjs' }, allowedAuthors: ['gorfednet'], gateTimeoutSeconds: 60, reviewGraceMinutes: 10 },
        // Past the cap with a clean third head, so the 3-head stop (row 1.373) doesn't apply here.
        github: { listReviewThreads: async () => [structuredClone(t)], listIssueComments: async () => pastCapVerdicts() },
        redactor: { apply: (x) => x },
        runner: { run: async () => result },
        baseEnv: {},
        nodePath: 'node',
      }
      const strict = await evaluateReview(ctx, { slug: 'gorfednet/site' }, { number: 7 }, HEAD, { headSince: new Date(0), memo: null, requireClean: true, controlPlane: async () => true })
      assert.equal(strict.blocks.length, 1, name)
      // Near miss: the same verdict on a control-plane PR that is not bot-readied, with an earlier Medium, merges.
      ctx.github.listReviewThreads = async () => [medium(), structuredClone(t)]
      const cp = await evaluateReview(ctx, { slug: 'gorfednet/ops' }, { number: 7 }, HEAD, { headSince: new Date(0), memo: null, requireClean: false, controlPlane: async () => true })
      assert.equal(cp.blocks.length, 0, `${name}: ${JSON.stringify(cp.blocks)}`)
    }
  })
  it('isProsePath and isAnsweredProseLow read fail closed', () => {
    for (const p of ['README.md', 'a/b.MD', 'x.markdown']) assert.equal(isProsePath(p), true, p)
    for (const p of ['x.mjs', 'x.md.sh', 'md', '', null, undefined, 'x.mdx']) assert.equal(isProsePath(p), false, String(p))
    assert.equal(isAnsweredProseLow(thread(HEAD, 'Low: x', 'README.md'), ['gorfednet']), true)
    assert.equal(isAnsweredProseLow(thread(HEAD, 'Low: x', 'README.md'), ['someone-else']), false)
  })
})
