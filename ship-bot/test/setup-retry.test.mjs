/** Plan row 1.738: a needsHeadroom row whose setup fails gets one second try, alone on this Mac's test lock. */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { claimPath, holdCommand, turnName } from '../lib/gate-turn.mjs'
import { FakeGitHub, HEAD, MERGE, SLUG, TOKEN, makePr, makeRunner, repoEntry, scenario } from './fakes.mjs'

const HOST = 'deploy@site-host'
const VERIFY = { setup: [{ name: 'verify', command: ['make', 'verify'] }] }
const json = (value, code = 0) => ({ code, stdout: `${JSON.stringify(value)}\n` })
const MISSING = json({ error: { kind: 'not_found' } }, 3)

const TURN = 'turn-site'

/**
 * hc as the bot sees it. `line`: other sessions ahead of the turn. `beside`: another gate runs until the bot joins the line. `setupFails(n)`: does the nth setup fail? By default it
 * fails whenever the bot doesn't hold the lock, as a suite beside another suite does.
 */
function retryScenario({ row = {}, line = 1, beside = true, setupFails, handle, ...rest } = {}) {
  let s
  const mac = { turn: null, wonAt: null, beside, foreign: [], claimed: [], line, takes: 0, kills: 0, setups: 0, heldAtSetup: [], answers: true, joins: true, installed: true }
  // The lock is won when the bot next looks and nobody is ahead, unless a test sets `wonAt` itself.
  const held = () => {
    if (mac.turn === null || mac.line > 0) return false
    mac.wonAt ??= s.clock.now().getTime()
    return true
  }
  const runner = makeRunner({
    handle: (cmd) => {
      const custom = handle?.(cmd, mac)
      if (custom) return custom
      if (cmd.kind === 'turn') {
        if (!mac.installed) return { code: null, error: 'spawn hc ENOENT' }
        if (!mac.answers) return { code: 1, stderr: 'no answer' }
        const [verb] = cmd.args
        const name = verb === 'run' ? cmd.args[cmd.args.indexOf('--name') + 1] : cmd.args[1]
        // Only `get gate` may name a terminal that isn't this repository's.
        if (name !== TURN && !(verb === 'get' && name === 'gate')) {
          mac.foreign.push(cmd.args.join(' '))
          return MISSING
        }
        if (verb === 'run') {
          mac.takes += 1
          if (!mac.joins) return { code: 1 }
          mac.turn = 't9'
          mac.wonAt = null
        }
        if (verb === 'kill') {
          if (!mac.turn) return MISSING
          mac.kills += 1
          mac.turn = null
        }
        if (verb === 'get' && name === 'gate') return mac.line > 0 || (mac.beside && !mac.turn) ? json({ address: 't5', parent: 't4', state: 'live', created_ms: s.clock.now().getTime() }) : held() ? json({ address: 't10', parent: 't9', state: 'live', created_ms: mac.wonAt }) : MISSING
        if (verb === 'get') return mac.turn ? json({ address: mac.turn, state: 'live' }) : MISSING
        return undefined
      }
      if (cmd.kind === 'setup') {
        mac.setups += 1
        mac.heldAtSetup.push(held())
        mac.claimed.push(existsSync(s.claim()))
        if (setupFails ? setupFails(mac.setups) : !held()) return { code: 2 }
      }
      return undefined
    },
  })
  const other = makePr({ number: 8, head: { sha: 'd'.repeat(40), repo: { full_name: SLUG } } })
  const github = new FakeGitHub({ pulls: [makePr({ number: 7 }), other] })
  s = scenario({ runner, github, repos: [repoEntry({ needsHeadroom: true, ...VERIFY, ...row })], ...rest })
  return Object.assign(s, {
    mac,
    claim: () => claimPath({ config: s.config }, s.config.repos[0]),
    rs: () => s.state().repo(SLUG),
    merged: () => github.writes.filter((w) => w.name === 'mergePull').map((w) => w.n),
    deploys: () => runner.commandLines('deploy'),
    async pass(minutes = 2) {
      s.clock.advance(minutes)
      return s.run()
    },
  })
}

describe('a setup that fails beside another suite (plan row 1.738)', () => {
  it('is tried once more when its turn on the test lock comes, deploys, and gives the lock back', async () => {
    const s = retryScenario()
    await s.run()
    assert.deepEqual([s.merged(), s.deploys(), s.rs().blocked, s.rs().deployInProgress], [[7], [], undefined, undefined])
    assert.equal(s.rs().hostWait.mergeSha, MERGE)
    await s.pass()
    const [take] = s.runner.ofKind('turn').filter((c) => c.args[0] === 'run')
    const work = s.config.repos[0].workDir
    assert.deepEqual(take.args.slice(take.args.indexOf('--') + 1), ['/usr/bin/env', 'GATE_RUN_WAIT=1', 'GATE_RUN_QUIET=1', 'gate-run', work, holdCommand({ config: s.config }, s.config.repos[0])])
    assert.ok(take.args.includes('--bg'), 'a pass never waits in the line itself')
    await s.pass()
    await s.pass()
    assert.deepEqual([s.mac.setups, s.mac.takes, s.merged()], [1, 1, [7]], 'in line: nothing runs, nothing else merges, one place only')
    assert.equal(s.github.commentsPosted().length, 1, 'the first failure is said once')
    assert.match(s.github.commentsPosted()[0].body, /not deployed yet: setup failed: step "verify" exited 2 while another session's full suite was running.*Nothing live was changed/s)
    s.mac.line = 0
    await s.pass()
    assert.deepEqual(s.mac.heldAtSetup, [false, true])
    assert.deepEqual(s.deploys(), ['make deploy'])
    assert.deepEqual([s.rs().blocked, s.rs().hostWait, s.rs().turn, s.rs().lastDeployedSha], [undefined, undefined, undefined, MERGE])
    assert.deepEqual([s.mac.turn, s.mac.kills, s.mac.foreign], [null, 1, []])
    assert.deepEqual([s.mac.claimed, existsSync(s.claim())], [[false, true], false], 'the claim lasts as long as the second try')
    assert.match(s.github.commentsPosted()[1].body, /and deployed: site\. The first try stopped before anything was uploaded \(setup failed: step "verify" exited 2\)/)
  })

  it('leaves the pass free for another repository while it waits', async () => {
    const other = 'gorfednet/other'
    const github = new FakeGitHub({ pullsBySlug: { [SLUG]: [makePr()], [other]: [] } })
    const s = retryScenario({ github, repos: [repoEntry({ needsHeadroom: true, ...VERIFY }), repoEntry({ slug: other, dir: 'other' })] })
    await s.run()
    await s.pass()
    github.pullsBySlug[other].push(makePr({ number: 3, head: { sha: HEAD, repo: { full_name: other } } }))
    await s.pass()
    assert.deepEqual(github.writes.filter((w) => w.name === 'mergePull').map((w) => w.slug), [SLUG, other])
    assert.equal(s.rs().hostWait.retry.turns, 1)
  })

  it('a second failure blocks, names both, and gives the lock back', async () => {
    const s = retryScenario({ line: 0, setupFails: () => true })
    await s.run()
    await s.pass()
    await s.pass()
    assert.equal(s.mac.setups, 2)
    assert.match(s.rs().blocked.reason, /did not start: setup failed: step "verify" exited 2 on the second try, with the test lock held \(the first: setup failed: step "verify" exited 2\)/)
    assert.equal(s.rs().blocked.failedSha, MERGE)
    assert.deepEqual([s.deploys(), s.mac.turn, s.rs().hostWait, s.rs().turn], [[], null, undefined, undefined])
    await s.pass()
    assert.equal(s.mac.setups, 2, 'never a third')
  })

  it('a row without needsHeadroom blocks at once, as before', async () => {
    const s = retryScenario({ row: { needsHeadroom: false }, setupFails: () => true })
    await s.run()
    assert.match(s.rs().blocked.reason, /setup failed/)
    assert.equal(s.runner.ofKind('turn').length, 0)
  })

  it('a setup that fails with no other suite running is really broken and blocks at once, even when its own work raised the load', async () => {
    const s = retryScenario({ line: 0, beside: false, setupFails: () => true, handle: (cmd) => void (cmd.kind === 'setup' && (s.machine.load = 18)) })
    await s.run()
    assert.match(s.rs().blocked.reason, /did not start: setup failed: step "verify" exited 2$/)
    assert.deepEqual([s.mac.setups, s.mac.takes], [1, 0])
  })

  it('a gate seen only before the setup and a gate seen only after it each earn the second try', async () => {
    const cases = {
      before: (mac) => (mac.beside = false),
      after: (mac) => (mac.beside = true),
    }
    for (const [name, during] of Object.entries(cases)) {
      const s = retryScenario({ line: 0, beside: name === 'before', handle: (cmd, mac) => void (cmd.kind === 'setup' && mac.setups === 0 && during(mac)) })
      await s.run()
      assert.equal(s.rs().blocked, undefined, name)
      assert.ok(s.rs().hostWait.retry, name)
    }
  })

  it('a failed deploy step is never tried again', async () => {
    const s = retryScenario({ row: { rollback: [] }, setupFails: () => false, handle: (cmd) => (cmd.kind === 'deploy' ? { code: 1 } : undefined) })
    await s.run()
    await s.pass()
    assert.deepEqual([s.deploys().length, s.mac.takes], [1, 0])
    assert.match(s.rs().blocked.reason, /failed and nothing was rolled back/)
  })

  it('blocks after 3 hours in line, and leaves the line', async () => {
    const s = retryScenario()
    await s.run()
    for (let i = 0; i < 36; i++) await s.pass(5)
    assert.equal(s.rs().blocked, undefined, 'exactly 3 hours still waits')
    await s.pass()
    assert.match(s.rs().blocked.reason, /exited 2, and no turn on the test lock came in 3 hours/)
    assert.deepEqual([s.mac.setups, s.mac.turn, s.rs().hostWait, s.rs().turn], [1, null, undefined, undefined])
  })

  it('a Mac asleep for the night uses up a minute of the 3 hours, and a lock already held is used', async () => {
    const s = retryScenario()
    await s.run()
    await s.pass()
    await s.pass(9 * 60)
    assert.deepEqual([s.rs().blocked, s.rs().hostWait.retry.waitedMs], [undefined, 3 * 60_000])
    s.mac.line = 0
    await s.pass()
    assert.deepEqual([s.deploys(), s.rs().blocked], [['make deploy'], undefined])
  })

  it('a lock won more than 5 minutes ago is given back and the line joined again', async () => {
    const s = retryScenario({ line: 0 })
    await s.run()
    await s.pass()
    s.mac.wonAt = s.clock.now().getTime()
    await s.pass(5.5)
    assert.deepEqual([s.mac.setups, s.mac.kills, s.mac.takes], [1, 1, 2])
    await s.pass()
    assert.deepEqual([s.deploys(), s.rs().blocked], [['make deploy'], undefined])
  })

  it('takes a lost place again, 3 places in all, then blocks', async () => {
    const s = retryScenario()
    await s.run()
    for (let i = 0; i < 3; i++) {
      s.mac.turn = null
      await s.pass()
    }
    assert.deepEqual([s.mac.takes, s.rs().blocked], [3, undefined])
    s.mac.turn = null
    await s.pass()
    assert.match(s.rs().blocked.reason, /its place in line for the test lock was lost 3 times/)
  })

  it('no hc on this Mac blocks at once, as before', async () => {
    const s = retryScenario()
    s.mac.installed = false
    await s.run()
    assert.match(s.rs().blocked.reason, /setup failed: step "verify" exited 2$/)
  })

  it('an hc that goes away or refuses the terminal ends in a block within 5 passes', async () => {
    for (const broken of [{ installed: false }, { joins: false }]) {
      const s = retryScenario()
      await s.run()
      Object.assign(s.mac, broken)
      for (let i = 0; i < 4; i++) await s.pass()
      assert.match(s.rs().blocked?.reason ?? '', /setup failed: step "verify" exited 2, and its place/, JSON.stringify(broken))
      Object.assign(s.mac, { installed: true, joins: true })
      await s.pass()
      assert.equal(s.rs().turn, undefined, 'cleared once hc can say there is none')
    }
  })

  it('an hc that cannot start for one pass while a turn is live: the turn stays on record and is given back after the try', async () => {
    const s = retryScenario()
    await s.run()
    await s.pass()
    s.mac.installed = false
    await s.pass()
    assert.equal(s.rs().turn, true)
    Object.assign(s.mac, { installed: true, line: 0 })
    await s.pass()
    assert.deepEqual([s.deploys(), s.mac.turn, s.rs().turn, existsSync(s.claim())], [['make deploy'], null, undefined, false])
  })

  it('a turn hc started after saying it had not is still given back', async () => {
    const s = retryScenario({ line: 0 })
    s.mac.joins = false
    await s.run()
    await s.pass()
    assert.equal(s.rs().turn, undefined)
    s.mac.turn = 't9'
    await s.pass()
    assert.deepEqual([s.deploys(), s.mac.turn], [['make deploy'], null])
  })

  it('an hc that does not answer is a wait, never a turn', async () => {
    const s = retryScenario({ line: 0 })
    await s.run()
    await s.pass()
    s.mac.answers = false
    await s.pass()
    assert.deepEqual([s.mac.setups, s.mac.takes, s.rs().blocked], [1, 1, undefined])
  })

  it("another session's gate is not this repository's turn", async () => {
    const s = retryScenario({ line: 1 })
    await s.run()
    await s.pass()
    await s.pass()
    assert.equal(s.mac.setups, 1)
  })

  it('the host down while the lock is held: gives it back, counts no lost place, and joins again once the host answers', async () => {
    const host = { up: true }
    const s = retryScenario({ line: 0, row: { deployHost: HOST }, handle: (cmd) => (cmd.kind === 'preflight' && cmd.args.includes(HOST) && !host.up ? { code: 255 } : undefined) })
    await s.run()
    await s.pass()
    host.up = false
    await s.pass()
    assert.deepEqual([s.mac.turn, s.rs().hostWait.retry.turns, s.rs().turn, s.mac.setups], [null, 0, undefined, 1])
    host.up = true
    await s.pass()
    await s.pass()
    assert.deepEqual([s.deploys(), s.rs().blocked], [['make deploy'], undefined])
  })

  it('stopped after the second try and before its outcome is saved: the disk still says a deploy is in progress', async () => {
    for (const fails of [true, false]) {
      const s = retryScenario({ line: 0, setupFails: (n) => n === 1 || fails })
      await s.run()
      await s.pass()
      const seen = []
      const post = s.github.createComment.bind(s.github)
      s.github.createComment = async (...args) => {
        seen.push(s.rs())
        return post(...args)
      }
      await s.pass()
      assert.equal(seen.length, 1, 'the second try alone: the first comment came before the spy')
      assert.equal(seen[0].deployInProgress?.mergeSha, MERGE, `second setup ${fails ? 'failed' : 'passed'}`)
    }
  })

  it('an unconfirmed end of the turn stays on record and is asked again', async () => {
    const s = retryScenario({ line: 0, handle: (cmd, mac) => (cmd.kind === 'turn' && cmd.args[0] === 'kill' && mac.deaf ? { code: 1 } : undefined) })
    await s.run()
    await s.pass()
    s.mac.deaf = true
    await s.pass()
    assert.deepEqual([s.deploys(), s.rs().turn, s.mac.turn], [['make deploy'], true, 't9'])
    s.mac.deaf = false
    await s.pass()
    assert.deepEqual([s.rs().turn, s.mac.turn], [undefined, null])
  })

  it('the host going down in the second try keeps the wait and gives the lock back; the restart is the last', async () => {
    const host = { up: true }
    const s = retryScenario({
      line: 0,
      row: { deployHost: HOST },
      setupFails: () => true,
      handle: (cmd, mac) => {
        if (cmd.kind === 'setup' && mac.setups === 1) host.up = false
        return cmd.kind === 'preflight' && cmd.args.includes(HOST) && !host.up ? { code: 255 } : undefined
      },
    })
    await s.run()
    await s.pass()
    await s.pass()
    assert.deepEqual([s.mac.setups, s.mac.turn, s.rs().blocked, s.rs().hostWait.retry.spent], [2, null, undefined, true])
    host.up = true
    await s.pass()
    assert.equal(s.mac.setups, 3, 'the host wait starts the deploy again, as it did before')
    assert.match(s.rs().blocked.reason, /exited 2 again, after a second try that the deploy host cut short/)
  })

  it('stopped during the second try: blocks as interrupted and the next pass gives the lock back', async () => {
    let seen
    const s = retryScenario({ line: 0, handle: (cmd, mac) => void (cmd.kind === 'setup' && mac.setups === 1 && (seen = s.rs())) })
    await s.run()
    await s.pass()
    await s.pass()
    assert.deepEqual([seen.hostWait, seen.turn], [undefined, true])
    const st = s.state()
    st.data.repos[SLUG] = seen
    st.save()
    s.mac.turn = 't9'
    await s.pass()
    assert.match(s.rs().blocked.reason, /stopped during deploy of #7/)
    assert.deepEqual([s.mac.turn, s.rs().turn], [null, undefined])
  })

  it('a dry run takes no turn and starts nothing', async () => {
    const s = retryScenario()
    await s.run()
    await s.run('dry')
    assert.equal(s.mac.takes, 0)
    assert.match(s.logs.join('\n'), /waits for a second try \(a dry run does not start it\)/)
  })

  it('passes no token to the terminal that waits', async () => {
    const s = retryScenario()
    await s.run()
    await s.pass()
    for (const c of s.runner.ofKind('turn')) assert.ok(!JSON.stringify(c).includes(TOKEN))
  })

  it('the hold ends after 6 minutes with no claim, lasts while there is one, and stops at the steps\' own limits', () => {
    const s = retryScenario({ row: { setup: [{ name: 'verify', command: ['make', 'verify'], timeoutMinutes: 1 }], deploy: [{ name: 'site', command: ['make', 'deploy'], timeoutMinutes: 1 }] } })
    const hold = holdCommand({ config: s.config }, s.config.repos[0])
    // `sleep` is replaced by a shell function that prints its seconds, so the real loop runs in no time.
    const slept = (before, eachSleep) => execFileSync('/bin/bash', ['-c', `mkdir -p "$(dirname '${s.claim()}')"; ${before}; sleep() { echo "$1"; ${eachSleep}; }; ${hold}`], { encoding: 'utf8', timeout: 10_000 }).trim().split('\n').map(Number)
    assert.deepEqual(slept(':', ':'), [360])
    assert.deepEqual(slept(`touch '${s.claim()}'`, `i=$((i+1)); [ $i -lt 3 ] || rm -f '${s.claim()}'`), [360, 5, 5])
    assert.equal(slept(`touch '${s.claim()}'`, ':').length, 1 + 120 / 5)
  })

  it('names the turn within what hc accepts', () => {
    assert.equal(turnName({ dir: 'papers.4thcltr.com' }), 'turn-papers-4thcltr-com')
    assert.match(turnName({ dir: `A_very.long${'x'.repeat(40)}` }), /^[a-z0-9_-]{1,32}$/)
  })
})
