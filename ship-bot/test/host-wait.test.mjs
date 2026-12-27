/** Plan row 3.32: a merge whose deploy host is down waits for it instead of blocking the repository. */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { FakeGitHub, HEAD, MERGE, SLUG, makePr, makeRunner, repoEntry, scenario } from './fakes.mjs'

const HOST = 'deploy@site-host'
const REFUSED = { code: 255, stderr: 'ssh: connect to host 192.0.2.1 port 22: Connection refused' }
const isProbe = (cmd) => cmd.kind === 'preflight' && cmd.args.includes(HOST)

/** One deploy row with a host the test switches (`host.up`), and a second ready pull request that must not merge during a wait. */
function waitScenario({ row = {}, handle, body, tags, ...rest } = {}) {
  const host = { up: false }
  const runner = makeRunner({ handle: (cmd) => handle?.(cmd, host) ?? (isProbe(cmd) && !host.up ? REFUSED : undefined) })
  const github = new FakeGitHub({ pulls: [makePr({ number: 7, body }), makePr({ number: 8, body, head: { sha: 'd'.repeat(40), repo: { full_name: SLUG } } })] })
  if (tags) github.tags = tags
  const s = scenario({ runner, github, repos: [repoEntry({ deployHost: HOST, ...row })], ...rest })
  return Object.assign(s, {
    host,
    rs: () => s.state().repo(SLUG),
    merged: () => github.writes.filter((w) => w.name === 'mergePull').map((w) => w.n),
    deploys: () => runner.commandLines('deploy'),
    /** One pass `minutes` after the last. Each run reads its state from disk, so every pass is also a restart. */
    async pass(minutes = 2) {
      s.clock.advance(minutes)
      return s.run()
    },
  })
}

describe('a deploy host that is down (plan row 3.32)', () => {
  it('refused for 3 minutes: deploys once it answers, leaves the repository unblocked, and merges nothing else meanwhile', async () => {
    const s = waitScenario()
    await s.run()
    assert.deepEqual([s.merged(), s.deploys(), s.rs().blocked, s.rs().deployInProgress], [[7], [], undefined, undefined])
    assert.equal(s.rs().hostWait.mergeSha, MERGE)
    assert.equal(s.runner.ofKind('setup').length, 0, 'the host is asked before the first setup step')
    await s.pass(1.5)
    assert.deepEqual([s.merged(), s.deploys()], [[7], []])
    assert.equal(s.github.commentsPosted().length, 0, 'a wait posts nothing')
    s.host.up = true
    await s.pass(1.5)
    assert.deepEqual(s.deploys(), ['make deploy'])
    assert.deepEqual([s.rs().blocked, s.rs().hostWait, s.rs().deployInProgress, s.rs().lastDeployedSha], [undefined, undefined, undefined, MERGE])
    assert.match(s.github.commentsPosted()[0].body, /and deployed: site/)
    assert.deepEqual(s.merged(), [7])
    await s.pass()
    assert.deepEqual(s.merged(), [7, 8], 'the next merge goes ahead')
  })

  it('refused past 15 minutes: blocks with a reason that names the wait, and no address reaches the comment', async () => {
    const s = waitScenario()
    await s.run()
    for (let i = 0; i < 5; i++) await s.pass(3)
    assert.equal(s.rs().blocked, undefined, 'exactly 15 minutes still waits')
    await s.pass(1)
    assert.match(s.rs().blocked.reason, /did not start: the bot waited 16 minutes for the deploy host since 2026-10-09 08:00 ET/)
    assert.equal(s.rs().blocked.failedSha, MERGE)
    assert.equal(s.rs().hostWait, undefined)
    const [comment] = s.github.commentsPosted()
    assert.match(comment.body, /Nothing live was changed/)
    assert.doesNotMatch(comment.body, /192\.0\.2|site-host/)
    assert.deepEqual([s.merged(), s.deploys()], [[7], []])
    s.host.up = true
    await s.pass()
    assert.deepEqual(s.deploys(), [], 'a blocked repository stays blocked')
  })

  it('down only once setup has run: waits, then runs setup again and deploys', async () => {
    let downAt = 1
    const s = waitScenario({ handle: (cmd, host) => void (cmd.kind === 'setup' && (host.up = downAt-- <= 0)) })
    s.host.up = true
    await s.run()
    assert.equal(s.runner.ofKind('setup').length, 1)
    assert.deepEqual([s.deploys(), s.rs().blocked, s.rs().hostWait.pr], [[], undefined, 7])
    s.host.up = true
    await s.pass()
    assert.equal(s.runner.ofKind('setup').length, 2)
    assert.deepEqual([s.deploys(), s.rs().blocked], [['make deploy'], undefined])
  })

  it('a host that answers each pass and drops during setup ends in a block', async () => {
    const s = waitScenario({ handle: (cmd, host) => void (cmd.kind === 'setup' && (host.up = false)) })
    for (let i = 0; i < 12 && !s.rs().blocked; i++) {
      s.host.up = true
      await s.pass()
    }
    assert.match(s.rs().blocked?.reason ?? '', /started again 3 of 3 times/)
    assert.equal(s.runner.ofKind('setup').length, 4)
    assert.deepEqual(s.deploys(), [])
  })

  it('a deploy step that started and failed is never retried, even with the host down: rollback, then block', async () => {
    const s = waitScenario({ row: { rollback: [{ name: 'restore', command: ['make', 'rollback'] }] }, handle: (cmd, host) => (cmd.kind === 'deploy' ? ((host.up = false), { code: 255 }) : undefined) })
    s.host.up = true
    await s.run()
    await s.pass()
    assert.deepEqual([s.deploys(), s.runner.commandLines('rollback')], [['make deploy'], ['make rollback']])
    assert.match(s.rs().blocked.reason, /failed .*rolled back/)
    assert.equal(s.rs().hostWait, undefined)
  })

  it('this Mac off the network: a failed fetch with no host is a wait, and a pass that cannot read GitHub adds nothing', async () => {
    const s = waitScenario({ handle: (cmd, host) => (!host.up && cmd.args?.includes('fetch') ? { code: 128, stderr: 'Could not resolve host' } : undefined) })
    await s.run()
    assert.deepEqual([s.rs().blocked, s.rs().hostWait.downMs], [undefined, 0])
    const getRepo = s.github.getRepo
    s.github.getRepo = async () => { throw new Error('fetch failed') }
    for (let i = 0; i < 30; i++) await s.pass()
    assert.equal(s.rs().hostWait.downMs, 0)
    s.github.getRepo = getRepo
    await s.pass()
    assert.equal(s.rs().hostWait.downMs, 60_000, 'an hour away counts as one minute')
    s.host.up = true
    await s.pass()
    assert.deepEqual([s.deploys(), s.rs().blocked], [['make deploy'], undefined])
  })

  it('a setup that fails with the host up still blocks at once', async () => {
    const s = waitScenario({ handle: (cmd) => (cmd.kind === 'setup' ? { code: 1 } : undefined) })
    s.host.up = true
    await s.run()
    assert.match(s.rs().blocked.reason, /setup failed/)
  })

  it('stopped while the resumed deploy ran: blocks as interrupted, never deploys twice', async () => {
    let seen
    const s = waitScenario({ handle: (cmd) => { if (cmd.kind === 'deploy') seen = s.rs() } })
    await s.run()
    s.host.up = true
    await s.pass()
    assert.equal(seen.hostWait, undefined, 'the wait is gone from disk before a deploy step runs')
    // The bot dies there: what was on disk at that moment is what the next pass reads.
    const st = s.state()
    st.data.repos[SLUG] = seen
    st.save()
    await s.pass()
    assert.match(s.rs().blocked.reason, /stopped during deploy of #7/)
    assert.deepEqual([s.deploys(), s.rs().blocked.failedSha], [['make deploy'], MERGE])
  })

  it('a tag pushed before the wait is read back, not pushed again, and is released once deployed', async () => {
    const s = waitScenario({ row: { release: { tagPrefix: 'v' } }, body: 'Release: 1.0.1 Fix it.', tags: ['v1.0.0'], handle: (cmd, host) => void (cmd.kind === 'setup' && s.runner.ofKind('setup').length === 1 && (host.up = false)) })
    s.host.up = true
    await s.run()
    assert.equal(s.rs().hostWait.tagged, 'yes')
    s.host.up = true
    await s.pass()
    const ws = s.runner.commandLines('workspace')
    assert.equal(ws.filter((l) => l.endsWith('push origin refs/tags/v1.0.1')).length, 1)
    assert.ok(ws.some((l) => l.endsWith('fetch --no-tags origin +refs/tags/v1.0.1:refs/tags/v1.0.1')))
    assert.deepEqual(s.deploys(), ['make deploy'])
    assert.deepEqual(s.github.writes.filter((w) => w.name === 'createRelease').map((w) => w.release.tag), ['v1.0.1'])
  })

  it('a tag pushed before the wait stays on record when the host drops again before setup', async () => {
    const s = waitScenario({ row: { release: { tagPrefix: 'v' } }, body: 'Release: 1.0.1 Fix it.', tags: ['v1.0.0'], handle: (cmd, host) => void ((cmd.kind === 'setup' && s.runner.ofKind('setup').length === 1) || (cmd.args?.includes('checkout') && s.drop) ? (host.up = false) : 0) })
    s.host.up = true
    await s.run()
    s.host.up = s.drop = true
    await s.pass()
    assert.deepEqual([s.rs().hostWait.tagged, s.rs().hostWait.tries], ['yes', 1])
    s.drop = false
    s.host.up = true
    await s.pass()
    assert.equal(s.runner.commandLines('workspace').filter((l) => l.includes(' push ')).length, 1)
    assert.deepEqual([s.deploys(), s.rs().blocked], [['make deploy'], undefined])
  })

  it('a tag push of unknown outcome blocks at once, host down or not', async () => {
    const s = waitScenario({ row: { release: { tagPrefix: 'v' } }, body: 'Release: 1.0.1 Fix it.', tags: ['v1.0.0'], handle: (cmd, host) => (cmd.args?.includes('push') ? ((host.up = false), { code: 1 }) : undefined) })
    s.host.up = true
    await s.run()
    assert.match(s.rs().blocked.reason, /tagging v1\.0\.1 failed/)
    assert.equal(s.rs().hostWait, undefined)
  })

  it('the internet link alone down: a setup that fails while GitHub does not answer waits, and the reason keeps what failed', async () => {
    let offline = true
    const s = waitScenario({ handle: (cmd) => (offline && (cmd.kind === 'setup' || cmd.args?.[0] === 'ls-remote') ? { code: 1 } : undefined) })
    s.host.up = true
    await s.run()
    assert.deepEqual([s.rs().blocked, s.rs().hostWait.error], [undefined, 'setup failed: step "install" exited 1'])
    offline = false
    await s.pass()
    assert.deepEqual([s.deploys(), s.rs().blocked], [['make deploy'], undefined])
  })

  it('one lost probe after setup is asked again, not a wait', async () => {
    let lost = 0
    const s = waitScenario({ handle: (cmd) => (cmd.kind === 'setup' ? void (lost = 1) : isProbe(cmd) && lost-- === 1 ? REFUSED : undefined) })
    s.host.up = true
    await s.run()
    assert.deepEqual([s.deploys(), s.rs().hostWait], [['make deploy'], undefined])
  })

  it('a resumed deploy needs the config preflight, as a fresh merge does', async () => {
    let nas = true
    const s = waitScenario({ configOverrides: { preflight: [{ name: 'nas', command: ['ssh', 'nas', 'true'] }] }, handle: (cmd) => (!nas && cmd.args?.[0] === 'nas' ? { code: 255 } : undefined) })
    await s.run()
    s.host.up = true
    nas = false
    await s.pass()
    assert.deepEqual([s.deploys(), s.rs().hostWait.downMs], [[], 2 * 60_000])
    nas = true
    const said = await s.pass()
    assert.deepEqual(s.deploys(), ['make deploy'])
    assert.ok(said.some((d) => /deploying bbbbbbb/.test(d.text)))
  })

  it('a release that waited is still recorded as a release', async () => {
    const body = '## Release notes\n\n- A thing\n\nLocal gate: passed, log a\nSmoke: read the home page\n'
    const s = waitScenario({ row: { deployOn: 'release' }, body })
    for (const p of s.github.pulls) p.labels.push({ name: 'release' })
    await s.run()
    s.host.up = true
    await s.pass()
    assert.deepEqual([s.deploys(), s.rs().lastReleasedAt], [['make deploy'], '2026-10-09T12:02:00.000Z'])
    assert.match(s.github.commentsPosted()[0].body, /deployed as a release/)
  })

  it('a host down before the tag leaves no tag, and the resumed deploy pushes it', async () => {
    const s = waitScenario({ row: { release: { tagPrefix: 'v' } }, body: 'Release: 1.0.1 Fix it.', tags: ['v1.0.0'] })
    const pushes = () => s.runner.commandLines('workspace').filter((l) => l.includes(' push ')).length
    await s.run()
    assert.deepEqual([pushes(), s.rs().hostWait.tagged], [0, 'no'])
    s.host.up = true
    await s.pass()
    assert.deepEqual([pushes(), s.deploys()], [1, ['make deploy']])
  })

  it('needsHeadroom still holds a resumed deploy, without using up the wait', async () => {
    const s = waitScenario({ row: { needsHeadroom: true } })
    await s.run()
    s.host.up = true
    s.machine.load = 99
    for (let i = 0; i < 12; i++) await s.pass()
    assert.deepEqual([s.deploys(), s.rs().blocked, s.rs().hostWait.downMs], [[], undefined, 0])
    s.machine.load = 1
    await s.pass()
    assert.deepEqual(s.deploys(), ['make deploy'])
  })

  it('a dry run asks no host and changes nothing; a row that stopped deploying blocks', async () => {
    const wait = { pr: 7, sha: HEAD, mergeSha: MERGE, plan: { kind: 'merge' }, release: null, tagged: 'no', error: null, since: '2026-10-09T11:58:00Z', lookedAt: '2026-10-09T11:58:00Z', downMs: 0, tries: 0 }
    const seeded = (s) => {
      const st = s.state()
      st.repo(SLUG).hostWait = wait
      st.save()
      return s
    }
    const dry = seeded(waitScenario())
    await dry.run('dry-run')
    assert.equal(dry.runner.calls.length, 0)
    assert.deepEqual(dry.rs().hostWait, wait)
    const off = seeded(scenario({ repos: [{ slug: SLUG, dir: 'site', mode: 'merge-only', reason: 'by hand', live: true, claudeReview: false, expectedChecks: ['check / check'] }] }))
    await off.run()
    assert.match(off.state().repo(SLUG).blocked.reason, /stopped being a deploy row/)
  })

  it('a row with no deployHost asks nothing and blocks as before', async () => {
    const s = waitScenario({ row: { deployHost: undefined }, handle: (cmd) => (cmd.kind === 'setup' ? REFUSED : undefined) })
    await s.run()
    assert.equal(s.runner.ofKind('preflight').length, 0)
    assert.match(s.rs().blocked.reason, /setup failed/)
  })
})
