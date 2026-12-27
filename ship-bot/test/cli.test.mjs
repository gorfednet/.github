import '../../scripts/lib/tempDir.mjs'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { childEnv, main, parseArgs } from '../ship-bot.mjs'
import { ConfigError, normalizeConfig } from '../lib/config.mjs'
import { StateStore } from '../lib/state.mjs'
import { createGitHubClient } from '../lib/github.mjs'
import { checkPatchedNames } from '../lib/validate.mjs'
import { FakeGitHub, TOKEN, greenRuns, makePr, makeRunner, repoEntry } from './fakes.mjs'

function harness({ live = true, lock, pulls = [], github = new FakeGitHub({ pulls }), configOverrides = {}, handle } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ship-bot-cli-'))
  const config = normalizeConfig(
    {
      live,
      stateDir: join(home, 'state'),
      sourceRoot: join(home, 'src'),
      scripts: { assertChecksStarted: 'a.mjs', reviewStatus: 'b.mjs', checkClosingKeywords: 'c.mjs' },
      repos: [repoEntry({ envFiles: [] })],
      ...configOverrides,
    },
    { home },
  )
  if (lock) {
    mkdirSync(config.stateDir, { recursive: true })
    writeFileSync(join(config.stateDir, 'run.lock'), JSON.stringify(lock))
  }
  const out = []
  const runner = makeRunner({ handle: (cmd) => (cmd.kind === 'auth' ? { stdout: `${TOKEN}\n` } : handle?.(cmd)) })
  let constructed = 0
  const deps = {
    loadConfig: () => config,
    gateScripts: (c) => ({ scripts: c.scripts, source: 'test' }),
    makeGithub: (token) => {
      constructed += 1
      assert.equal(token, TOKEN)
      return github
    },
    runner,
    heartbeat: async () => {}, // never the real dead-man check from a test
    clock: { now: () => new Date('2026-10-09T12:00:00Z') },
    out: (line) => out.push(line),
    sleep: async () => {},
    baseEnv: {},
  }
  return { config, out, github, runner, deps, constructed: () => constructed }
}

describe('command line', () => {
  it('pings its heartbeat after a live pass, and /fail when the pass throws; a hand dry run does not ping', async () => {
    const calls = []
    const h = harness({ live: true, pulls: [makePr()] })
    h.deps.heartbeat = async (name, opts = {}) => { calls.push([name, opts.ok ?? true]) }
    assert.equal(await main(['--live', '--once'], h.deps), 0)
    assert.deepEqual(calls, [['ship-bot', true]])
    const d = harness({ live: true, pulls: [makePr()] })
    d.deps.heartbeat = async () => { calls.push('dry') }
    await main(['--once'], d.deps)
    assert.equal(calls.length, 1, 'dry run must not ping')
    const bad = harness({ live: true })
    bad.deps.heartbeat = async (name, opts = {}) => { calls.push([name, opts.ok ?? true]) }
    bad.deps.makeGithub = () => { throw new Error('boom') }
    assert.equal(await main(['--live', '--once'], bad.deps), 1)
    assert.deepEqual(calls.at(-1), ['ship-bot', false])
    const noAuth = harness({ live: true })
    const authCalls = []
    noAuth.deps.heartbeat = async (name, opts = {}) => { authCalls.push([name, opts.ok ?? true]) }
    noAuth.deps.runner = makeRunner({ handle: () => ({ code: 1, stderr: 'no auth' }) })
    assert.equal(await main(['--live', '--once'], noAuth.deps), 1)
    assert.deepEqual(authCalls, [['ship-bot', false]], 'auth failure sends /fail at once')
  })

  it('defaults to a dry run', () => {
    assert.equal(parseArgs([]).mode, 'dry-run')
  })

  it('rejects --dry-run with --live, and unknown flags', () => {
    assert.throws(() => parseArgs(['--dry-run', '--live']), /cannot be used together/)
    assert.throws(() => parseArgs(['--yes']), /unknown argument --yes/)
    assert.throws(() => parseArgs(['--repo']), /--repo needs a value/)
  })

  it('--live with "live": false observes: decisions logged as OBSERVE, zero writes, only gate and auth commands', async () => {
    const h = harness({ live: false, pulls: [makePr()] })
    const code = await main(['--live', '--once'], h.deps)
    const out = h.out.join('\n')
    assert.equal(code, 0, out)
    assert.equal(h.github.writes.length, 0)
    assert.deepEqual([...new Set(h.runner.calls.map((c) => c.kind))].sort(), ['auth', 'gate'])
    assert.match(out, /OBSERVE \(config says "live": false: no writes, no deploys\) pass/)
    assert.match(out, /info  OBSERVE gorfednet\/site#7 \(aaaaaaa\): would merge/)
    assert.match(out, /info  OBSERVE gorfednet\/site#7 \(aaaaaaa\): would deploy/)
    assert.equal(existsSync(join(h.config.stateDir, 'state.json')), false, 'observe writes no state')
    assert.equal(existsSync(join(h.config.stateDir, 'run.lock')), false)
  })

  it('--live with a missing or invalid config still refuses, before any token or GitHub client', async () => {
    const h = harness()
    h.deps.loadConfig = () => {
      throw new ConfigError(['cannot read ~/.ship-bot/config.json: ENOENT'])
    }
    const code = await main(['--live', '--once'], h.deps)
    assert.equal(code, 2)
    assert.equal(h.runner.calls.length, 0)
    assert.equal(h.constructed(), 0)
  })

  it('a live pass with live: true takes a token, runs, and releases the lock', async () => {
    const h = harness({ live: true })
    const code = await main(['--live', '--once'], h.deps)
    assert.equal(code, 0, h.out.join('\n'))
    assert.equal(h.constructed(), 1)
    assert.deepEqual(h.runner.ofKind('auth').map((c) => c.args), [['auth', 'token']])
    assert.ok(!h.out.join('\n').includes(TOKEN))
  })

  it('the lock prevents two live runs overlapping', async () => {
    const h = harness({ live: true, lock: { pid: process.pid, startedAt: 'now' } })
    const code = await main(['--live', '--once'], h.deps)
    assert.equal(code, 0)
    assert.match(h.out.join('\n'), /another run is in progress/)
    assert.equal(h.runner.calls.length, 0)
    assert.equal(h.constructed(), 0)
  })

  it('an unknown --repo fails closed before anything runs', async () => {
    const h = harness()
    const code = await main(['--once', '--repo', 'nope'], h.deps)
    assert.equal(code, 2)
    assert.equal(h.runner.calls.length, 0)
  })

  it('--unblock clears a block and touches nothing else', async () => {
    const h = harness()
    const store = new StateStore(join(h.config.stateDir, 'state.json'))
    store.repo('gorfednet/site').blocked = { reason: 'deploy failed', at: 'x' }
    store.save()
    const code = await main(['--unblock', 'site'], h.deps)
    assert.equal(code, 0)
    assert.equal(JSON.parse(readFileSync(join(h.config.stateDir, 'state.json'), 'utf8')).repos['gorfednet/site'].blocked, undefined)
    assert.equal(h.runner.calls.length, 0)
  })

  it('--unblock on a merge waiting for its deploy host says so and keeps the wait, with or without a pass running (plan row 3.32)', async () => {
    for (const lock of [undefined, { pid: process.pid, startedAt: 'now' }]) {
      const h = harness(lock ? { lock } : {})
      const path = join(h.config.stateDir, 'state.json')
      const store = new StateStore(path)
      store.repo('gorfednet/site').hostWait = { pr: 7, mergeSha: 'e'.repeat(40) }
      store.save()
      const before = readFileSync(path, 'utf8')
      assert.equal(await main(['--unblock', 'site'], h.deps), 0)
      assert.match(h.out.join('\n'), /not blocked: #7 is merged and waits for its deploy host.*Nothing was changed/)
      assert.equal(readFileSync(path, 'utf8'), before)
      assert.equal(existsSync(join(h.config.stateDir, 'unblock')), false)
      // Deployed by hand: only between passes, and only naming the waiting commit.
      assert.equal(await main(['--unblock', 'site', '--deployed', 'fffffff'], h.deps), 2)
      assert.equal(readFileSync(path, 'utf8'), before)
      assert.equal(await main(['--unblock', 'site', '--deployed', 'eeeeeee'], h.deps), lock ? 2 : 0)
      if (!lock) assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).repos['gorfednet/site'], { lastDeployedSha: 'e'.repeat(40) })
    }
  })

  it('a paused deploy unblocks only with --deployed naming its commit, which it records as live (plan row 1.25)', async () => {
    const h = harness()
    const statePath = join(h.config.stateDir, 'state.json')
    const sha = 'e'.repeat(40)
    const store = new StateStore(statePath)
    Object.assign(store.repo('gorfednet/site'), { blocked: { reason: 'paused', at: 'x', pausedSha: sha, pausedKind: 'release' }, lastDeployedSha: 'd'.repeat(40) })
    store.save()
    const read = () => JSON.parse(readFileSync(statePath, 'utf8')).repos['gorfednet/site']
    assert.equal(await main(['--unblock', 'site'], h.deps), 2)
    assert.match(h.out.join('\n'), /--deployed eeeeeee/)
    assert.ok(read().blocked, 'a plain unblock leaves a paused block')
    assert.equal(await main(['--unblock', 'site', '--deployed', 'ffffffff'], h.deps), 2)
    assert.ok(read().blocked, 'the wrong commit is refused')
    assert.equal(await main(['--unblock', 'site', '--deployed', 'eeeeeee'], h.deps), 0)
    assert.equal(read().blocked, undefined)
    assert.equal(read().lastDeployedSha, sha)
    assert.ok(read().lastReleasedAt, 'a release deployed by hand records the release time')
  })

  it('--unblock --deployed records the commit on a failed block too, and refuses one the block cannot vouch for', async () => {
    const h = harness()
    const statePath = join(h.config.stateDir, 'state.json')
    const failed = 'e'.repeat(40)
    const stale = 'd'.repeat(40)
    const read = () => JSON.parse(readFileSync(statePath, 'utf8')).repos['gorfednet/site']
    const seed = (blocked) => {
      const store = new StateStore(statePath)
      Object.assign(store.repo('gorfednet/site'), { blocked, lastDeployedSha: stale })
      store.save()
    }
    // A failed block that kept its merge commit: a short prefix names it.
    seed({ reason: 'deploy failed', at: 'x', failedSha: failed })
    assert.equal(await main(['--unblock', 'site', '--deployed', 'ffffffff'], h.deps), 2)
    assert.ok(read().blocked, 'a sha that is not the failed deploy is refused')
    assert.equal(read().lastDeployedSha, stale)
    assert.equal(await main(['--unblock', 'site', '--deployed', 'not-a-sha'], h.deps), 2)
    assert.equal(await main(['--unblock', 'site', '--deployed', 'eeeeeee'], h.deps), 0)
    assert.equal(read().blocked, undefined)
    assert.equal(read().lastDeployedSha, failed)
    // An older failed block with no recorded commit: only a full sha is accepted.
    seed({ reason: 'deploy failed', at: 'x' })
    assert.equal(await main(['--unblock', 'site', '--deployed', 'fffffff'], h.deps), 2)
    assert.ok(read().blocked, 'a short sha cannot be checked, so it is refused')
    assert.equal(await main(['--unblock', 'site', '--deployed', 'f'.repeat(40)], h.deps), 0)
    assert.equal(read().lastDeployedSha, 'f'.repeat(40))
    // Without --deployed a failed block clears and leaves lastDeployedSha alone.
    seed({ reason: 'deploy failed', at: 'x', failedSha: failed })
    assert.equal(await main(['--unblock', 'site'], h.deps), 0)
    assert.equal(read().lastDeployedSha, stale)
  })

  describe('--record-deployed (plan row 1.34)', () => {
    const NEW = 'e'.repeat(40)
    const OLD = 'd'.repeat(40)
    const SLUG = 'gorfednet/site'
    const LIVE = ['--live-id', '20261121T150000Z-eeeeeee']
    /** A harness whose repo has `repoState` on disk, and GitHub answering `compares`; main...NEW is 'behind' (on main) unless overridden. */
    const recordHarness = ({ repoState, compares = {}, lock, configOverrides } = {}) => {
      const h = harness({ lock, configOverrides })
      h.github.compares = { [`main...${NEW}`]: 'behind', ...compares }
      const statePath = join(h.config.stateDir, 'state.json')
      if (repoState) {
        const store = new StateStore(statePath)
        Object.assign(store.repo(SLUG), repoState)
        store.save()
      }
      const read = () => (existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')).repos[SLUG] : undefined)
      return { ...h, read, text: () => h.out.join('\n') }
    }

    it('is refused while a tag deploy is out with its workflow: the bot records that one when the run ends', async () => {
      const tagDeploy = { pr: 7, mergeSha: OLD, tag: 'v0.22.0.1', pushedAt: '2026-10-09T11:50:00.000Z' }
      const h = recordHarness({ repoState: { tagDeploy } })
      assert.equal(await main(['--record-deployed', 'site', NEW, ...LIVE], h.deps), 2, h.text())
      assert.match(h.text(), /the deploy of v0\.22\.0\.1 is still out with its workflow/)
      assert.deepEqual(h.read(), { tagDeploy })
    })

    it('records a commit on main for a repo with no deploy on record, and writes nothing to GitHub', async () => {
      const h = recordHarness()
      assert.equal(await main(['--record-deployed', 'site', NEW, ...LIVE], h.deps), 0, h.text())
      assert.equal(h.read().lastDeployedSha, NEW)
      assert.equal(h.read().lastReleasedAt, undefined, 'a hand record is not a release time')
      assert.match(h.text(), /recorded eeeeeee as deployed \(no deploy was on record\)/)
      assert.equal(h.github.writes.length, 0)
      assert.deepEqual(h.github.calls.filter((c) => c.name === 'compareStatus').map((c) => c.args), [[SLUG, 'main', NEW]])
      assert.equal(existsSync(join(h.config.stateDir, 'run.lock')), false, 'the lock is released')
    })

    it('moves a recorded deploy forward, and accepts the same commit again without a GitHub call', async () => {
      const h = recordHarness({ repoState: { lastDeployedSha: OLD }, compares: { [`${OLD}...${NEW}`]: 'ahead' } })
      assert.equal(await main(['--record-deployed', 'site', NEW.toUpperCase(), ...LIVE], h.deps), 0, h.text())
      assert.equal(h.read().lastDeployedSha, NEW)
      assert.match(h.text(), /was ddddddd/)
      const calls = h.github.calls.length
      assert.equal(await main(['--record-deployed', 'site', NEW, ...LIVE], h.deps), 0)
      assert.match(h.text(), /already the recorded deploy/)
      assert.equal(h.github.calls.length, calls)
    })

    it('refuses a sha behind the recorded deploy, or one that does not follow it', async () => {
      for (const status of ['behind', 'diverged', null]) {
        const h = recordHarness({ repoState: { lastDeployedSha: OLD }, compares: { [`${OLD}...${NEW}`]: status } })
        assert.equal(await main(['--record-deployed', 'site', NEW, ...LIVE], h.deps), 2, `${status}: ${h.text()}`)
        assert.equal(h.read().lastDeployedSha, OLD, `${status}: the record stays`)
        assert.match(h.text(), status === 'behind' ? /eeeeeee is behind the recorded deploy ddddddd\. Nothing was changed/ : /does not follow the recorded deploy ddddddd/)
      }
    })

    it('refuses a sha that is not on main, and one GitHub cannot compare', async () => {
      for (const status of ['ahead', 'diverged', null]) {
        const h = recordHarness({ compares: { [`main...${NEW}`]: status } })
        assert.equal(await main(['--record-deployed', 'site', NEW, ...LIVE], h.deps), 2, `${status}: ${h.text()}`)
        assert.match(h.text(), /eeeeeee is not on main/)
        assert.equal(h.read()?.lastDeployedSha, undefined, `${status}: nothing recorded`)
      }
      const gone = recordHarness({ compares: { [`main...${NEW}`]: new Error(`GET /compare -> 404 ${TOKEN}`) } })
      assert.equal(await main(['--record-deployed', 'site', NEW, ...LIVE], gone.deps), 1)
      assert.match(gone.text(), /GitHub could not compare eeeeeee/)
      assert.ok(!gone.text().includes(TOKEN))
      assert.equal(gone.read()?.lastDeployedSha, undefined)
    })

    it('refuses a blocked repo, names --unblock, and makes no GitHub call', async () => {
      const blocked = { reason: 'deploy failed', at: 'x', failedSha: NEW }
      const h = recordHarness({ repoState: { blocked, lastDeployedSha: OLD } })
      assert.equal(await main(['--record-deployed', 'site', NEW, ...LIVE], h.deps), 2)
      assert.match(h.text(), /blocked \(deploy failed\).*ship-bot --unblock site --deployed <sha>.*Nothing was changed/)
      assert.deepEqual(h.read(), { blocked, lastDeployedSha: OLD })
      assert.equal(h.constructed(), 0)
    })

    it('refuses an unknown repo and a short or malformed sha before anything runs', async () => {
      const h = recordHarness()
      assert.equal(await main(['--record-deployed', 'nope', NEW, ...LIVE], h.deps), 2)
      assert.equal(await main(['--record-deployed', 'site', 'eeeeeee', ...LIVE], h.deps), 2)
      assert.equal(await main(['--record-deployed', 'site', 'not-a-sha', ...LIVE], h.deps), 2)
      assert.match(h.text(), /not a full 40-character commit sha/)
      assert.equal(h.read(), undefined)
      assert.equal(h.constructed(), 0)
      assert.equal(h.runner.calls.length, 0)
    })

    it('--live-id is required and must end in the sha: without it, or on a mismatch, nothing is recorded', async () => {
      const h = recordHarness()
      assert.equal(await main(['--record-deployed', 'site', NEW], h.deps), 2)
      assert.match(h.text(), /--live-id is required\. `site-deploy\.sh list` marks the current release; pass its id, which must end in eeeeeee\. Nothing was changed/)
      assert.equal(h.read(), undefined)
      for (const id of ['20261121T150000Z-ddddddd', '20261121T150000Z', 'eeeeeee-20261121T150000Z', '20261121T150000Z-eee', 'eeeeeee', NEW, '-eeeeeee']) {
        assert.equal(await main(['--record-deployed', 'site', NEW, '--live-id', id], h.deps), 2, id)
      }
      assert.match(h.text(), /--live-id 20261121T150000Z-ddddddd does not end in eeeeeee/)
      assert.equal(h.read(), undefined)
      assert.equal(h.constructed(), 0)
      h.out.length = 0
      assert.equal(await main(['--record-deployed', 'site', NEW, '--live-id', '20261121T150000Z-eeeeeee'], h.deps), 0, h.text())
      assert.equal(h.read().lastDeployedSha, NEW)
    })

    it('records the tip of main, which GitHub compares as identical', async () => {
      const h = recordHarness({ repoState: { lastDeployedSha: OLD }, compares: { [`main...${NEW}`]: 'identical', [`${OLD}...${NEW}`]: 'ahead' } })
      assert.equal(await main(['--record-deployed', 'site', NEW, ...LIVE], h.deps), 0, h.text())
      assert.equal(h.read().lastDeployedSha, NEW)
    })

    it('refuses a repo whose merge is waiting for its deploy host (plan row 3.32)', async () => {
      const h = recordHarness({ repoState: { hostWait: { pr: 7, mergeSha: 'e'.repeat(40) } } })
      assert.equal(await main(['--record-deployed', 'site', NEW, ...LIVE], h.deps), 2, h.text())
      assert.match(h.text(), /the deploy of eeeeeee is waiting for its deploy host.*--unblock site --deployed eeeeeee.*Nothing was changed/)
    })

    it('refuses a repo with a deploy on record as in progress', async () => {
      const deployInProgress = { pr: 7, sha: NEW, stage: 'deploy', startedAt: 'x' }
      const h = recordHarness({ repoState: { deployInProgress } })
      assert.equal(await main(['--record-deployed', 'site', NEW, ...LIVE], h.deps), 2)
      assert.match(h.text(), /a deploy of eeeeeee is on record as in progress/)
      assert.deepEqual(h.read(), { deployInProgress })
      assert.equal(h.constructed(), 0)
    })

    it('refuses a repo whose row has onlyIfChanged steps: a site release id cannot vouch for them', async () => {
      const row = repoEntry({ envFiles: [], deploy: [{ name: 'site', command: ['make', 'deploy'] }, { name: 'api', command: ['make', 'api'], onlyIfChanged: ['api/'] }] })
      const h = recordHarness({ configOverrides: { repos: [row] } })
      assert.equal(await main(['--record-deployed', 'site', NEW, ...LIVE], h.deps), 2, h.text())
      assert.match(h.text(), /onlyIfChanged deploy steps.*Nothing was changed/)
      assert.equal(h.read(), undefined)
      assert.equal(h.constructed(), 0)
    })

    describe('a row with pausedIfChanged paths (plan row 1.113)', () => {
      const paused = { configOverrides: { repos: [repoEntry({ envFiles: [], pausedIfChanged: ['server/', 'deploy/'] })] } }
      const pausedHarness = (extra = {}) => recordHarness({ ...paused, repoState: { lastDeployedSha: OLD }, compares: { [`${OLD}...${NEW}`]: 'ahead' }, ...extra })

      it('records when no paused path changed since the recorded deploy (a rename out of one counts)', async () => {
        const h = pausedHarness()
        h.github.compareFileLists[`${OLD}...${NEW}`] = ['src/app.js', 'README.md']
        assert.equal(await main(['--record-deployed', 'site', NEW, ...LIVE], h.deps), 0, h.text())
        assert.equal(h.read().lastDeployedSha, NEW)
        assert.deepEqual(h.github.calls.filter((c) => c.name === 'compareFiles').map((c) => c.args), [[SLUG, OLD, NEW]])
        assert.equal(h.github.writes.length, 0)
      })

      it('refuses, changing nothing, when a paused path changed since the recorded deploy', async () => {
        const h = pausedHarness()
        h.github.compareFileLists[`${OLD}...${NEW}`] = ['src/app.js', 'server/test/x.test.mjs']
        assert.equal(await main(['--record-deployed', 'site', NEW, ...LIVE], h.deps), 2, h.text())
        assert.match(h.text(), /server\/test\/x\.test\.mjs \(pausedIfChanged\) changed since the recorded deploy ddddddd.*--unblock --deployed.*Nothing was changed/)
        assert.equal(h.read().lastDeployedSha, OLD)
      })

      it('refuses when the file list may be partial, and exits 1 when GitHub cannot give it', async () => {
        const partial = pausedHarness()
        partial.github.compareFileLists[`${OLD}...${NEW}`] = null
        assert.equal(await main(['--record-deployed', 'site', NEW, ...LIVE], partial.deps), 2, partial.text())
        assert.match(partial.text(), /may be partial.*Nothing was changed/)
        assert.equal(partial.read().lastDeployedSha, OLD)
        const failing = pausedHarness()
        failing.github.compareFileLists[`${OLD}...${NEW}`] = new Error('boom')
        assert.equal(await main(['--record-deployed', 'site', NEW, ...LIVE], failing.deps), 1, failing.text())
        assert.equal(failing.read().lastDeployedSha, OLD)
      })

      it('refuses when no full-sha deploy is on record: every path counts as changed', async () => {
        for (const repoState of [undefined, { lastDeployedSha: 'not-a-sha' }]) {
          const h = recordHarness({ ...paused, repoState })
          assert.equal(await main(['--record-deployed', 'site', NEW, ...LIVE], h.deps), 2, h.text())
          assert.equal(h.github.calls.filter((c) => c.name === 'compareFiles').length, 0)
        }
      })
    })

    describe('a version-file row (release.parts 4, plan row 1.178): an unlisted Dockerfile or compose file counts as paused too', () => {
      const REL = { tagPrefix: 'v', parts: 4, versionFile: 'site-version.txt', workflow: 'milestone-release.yml', smokeJob: 'post-deploy-smoke', rollbackJob: 'rollback' }
      const v4 = { configOverrides: { repos: [repoEntry({ envFiles: [], release: REL, deploy: [], setup: [], pausedIfChanged: ['db/migrations/', 'api/Dockerfile'] })] } }
      // A deploy on record, and a diff from that base: the fixture's own default has none.
      const v4Harness = () => recordHarness({ ...v4, repoState: { lastDeployedSha: OLD }, compares: { [`${OLD}...${NEW}`]: 'ahead' } })

      it('refuses when a Dockerfile the list does not name changed since the recorded deploy, and says the list needs an entry', async () => {
        const h = v4Harness()
        h.github.compareFileLists[`${OLD}...${NEW}`] = ['src/app.js', 'worker/Dockerfile-worker']
        assert.equal(await main(['--record-deployed', 'site', NEW, ...LIVE], h.deps), 2, h.text())
        assert.match(h.text(), /worker\/Dockerfile-worker not in pausedIfChanged: the list needs an entry, or notDeployFiles if it deploys nothing\) changed since the recorded deploy ddddddd/)
        assert.equal(h.read().lastDeployedSha, OLD)
      })

      it('records when only docs and source files that mention one changed, and refuses a listed one as pausedIfChanged', async () => {
        const ok = v4Harness()
        ok.github.compareFileLists[`${OLD}...${NEW}`] = ['docs/compose.md', 'src/container.ts', 'Dockerfile.md']
        assert.equal(await main(['--record-deployed', 'site', NEW, ...LIVE], ok.deps), 0, ok.text())
        assert.equal(ok.read().lastDeployedSha, NEW)
        const listed = v4Harness()
        listed.github.compareFileLists[`${OLD}...${NEW}`] = ['api/Dockerfile']
        assert.equal(await main(['--record-deployed', 'site', NEW, ...LIVE], listed.deps), 2, listed.text())
        assert.match(listed.text(), /api\/Dockerfile \(pausedIfChanged\) changed since/)
      })
    })

    describe('a pausedIfChanged row through the real GitHub client (a stub answers the compare endpoints)', () => {
      const paused = { configOverrides: { repos: [repoEntry({ envFiles: [], pausedIfChanged: ['server/'] })] } }
      /** The real client over a stub fetch: `files` is what GitHub's compare returns for OLD...NEW. */
      const viaClient = (files) => {
        const h = recordHarness({ ...paused, repoState: { lastDeployedSha: OLD } })
        const fetchImpl = async (url) => {
          const body = url.includes(`${OLD}...${NEW}`) ? { status: 'ahead', files } : url.includes(`main...${NEW}`) ? { status: 'behind' } : { default_branch: 'main' }
          return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify(body) }
        }
        h.deps.makeGithub = (token) => createGitHubClient({ token, fetchImpl })
        return h
      }

      it('refuses a file renamed out of a paused path: GitHub gives the old name as previous_filename', async () => {
        const h = viaClient([{ filename: 'src/db.sql', previous_filename: 'server/db.sql', status: 'renamed' }])
        assert.equal(await main(['--record-deployed', 'site', NEW, ...LIVE], h.deps), 2, h.text())
        assert.match(h.text(), /server\/db\.sql \(pausedIfChanged\) changed since the recorded deploy ddddddd.*Nothing was changed/)
        assert.equal(h.read().lastDeployedSha, OLD)
      })

      it('records when no paused path changed, including a rename that stays outside them', async () => {
        const h = viaClient([{ filename: 'src/b.js', previous_filename: 'src/a.js', status: 'renamed' }, { filename: 'README.md', status: 'modified' }])
        assert.equal(await main(['--record-deployed', 'site', NEW, ...LIVE], h.deps), 0, h.text())
        assert.equal(h.read().lastDeployedSha, NEW)
      })

      it('refuses a plain edit inside a paused path', async () => {
        const h = viaClient([{ filename: 'server/x.js', status: 'modified' }])
        assert.equal(await main(['--record-deployed', 'site', NEW, ...LIVE], h.deps), 2, h.text())
        assert.match(h.text(), /server\/x\.js \(pausedIfChanged\)/)
        assert.equal(h.read().lastDeployedSha, OLD)
      })
    })

    it('fails closed, exit 1 or 2, with the record intact: no token, no default branch, a GitHub error, a recorded value that is no sha', async () => {
      const seeded = (extra = {}) => recordHarness({ repoState: { lastDeployedSha: OLD }, compares: { [`${OLD}...${NEW}`]: 'ahead' }, ...extra })
      const noToken = seeded()
      noToken.deps.runner = makeRunner({ handle: () => ({ code: 1, stderr: 'no auth' }) })
      assert.equal(await main(['--record-deployed', 'site', NEW, ...LIVE], noToken.deps), 1)
      assert.match(noToken.text(), /no GitHub token/)
      assert.equal(noToken.read().lastDeployedSha, OLD)
      const noBranch = seeded()
      noBranch.github.getRepo = async () => ({})
      assert.equal(await main(['--record-deployed', 'site', NEW, ...LIVE], noBranch.deps), 2)
      assert.match(noBranch.text(), /did not report a default branch/)
      assert.equal(noBranch.read().lastDeployedSha, OLD)
      const failing = seeded({ compares: { [`${OLD}...${NEW}`]: new Error('boom') } })
      assert.equal(await main(['--record-deployed', 'site', NEW, ...LIVE], failing.deps), 1)
      assert.equal(failing.read().lastDeployedSha, OLD)
      const odd = recordHarness({ repoState: { lastDeployedSha: 'ddddddd' } })
      assert.equal(await main(['--record-deployed', 'site', NEW, ...LIVE], odd.deps), 2)
      assert.match(odd.text(), /recorded lastDeployedSha is not a commit sha/)
      assert.equal(odd.read().lastDeployedSha, 'ddddddd')
    })

    it('writes nothing while a pass holds the lock, and says to run it again', async () => {
      const h = recordHarness({ repoState: { lastDeployedSha: OLD }, compares: { [`${OLD}...${NEW}`]: 'ahead' }, lock: { pid: process.pid, startedAt: 'now' } })
      assert.equal(await main(['--record-deployed', 'site', NEW, ...LIVE], h.deps), 1)
      assert.match(h.text(), /a pass is running/)
      assert.equal(h.read().lastDeployedSha, OLD)
      assert.equal(h.constructed(), 0)
    })

    it('its arguments: two values, never with --unblock or --deployed, and --live-id only with it', () => {
      assert.deepEqual(parseArgs(['--record-deployed', 'site', NEW]).recordDeployed, { name: 'site', sha: NEW })
      assert.throws(() => parseArgs(['--record-deployed', 'site']), /--record-deployed needs a value/)
      assert.throws(() => parseArgs(['--record-deployed', 'site', NEW, '--unblock', 'site']), /cannot be used with --unblock/)
      assert.throws(() => parseArgs(['--record-deployed', 'site', NEW, '--deployed', NEW]), /--deployed belongs to --unblock/)
      assert.throws(() => parseArgs(['--live-id', 'x']), /--live-id is only for --record-deployed/)
      assert.throws(() => parseArgs(['--record-deployed', 'site', NEW, '--dry-run']), /has no dry run/)
      assert.throws(() => parseArgs(['--record-deployed', 'site', NEW, '--record-deployed', 'site', NEW]), /can be given once/)
      assert.throws(() => parseArgs(['--record-deployed', 'site', NEW, '--live-id', 'a-eeeeeee', '--live-id', 'b-eeeeeee']), /can be given once/)
      for (const other of [['--set-live', 'true'], ['--set-repo-live', 'gorfednet/site', 'true'], ['--self-test']]) {
        assert.throws(() => parseArgs(['--record-deployed', 'site', NEW, ...other]), /cannot be combined/)
      }
    })
  })

  it('a queued unblock of a failed block records --deployed when the next pass applies it', async () => {
    const h = harness({ lock: { pid: process.pid, startedAt: 'now' } })
    const statePath = join(h.config.stateDir, 'state.json')
    const failed = 'e'.repeat(40)
    const store = new StateStore(statePath)
    Object.assign(store.repo('gorfednet/site'), { blocked: { reason: 'deploy failed', at: '2026-10-09T11:00:00.000Z', failedSha: failed }, lastDeployedSha: 'd'.repeat(40) })
    store.save()
    assert.equal(await main(['--unblock', 'site', '--deployed', 'ffffffff'], h.deps), 2)
    assert.match(h.out.join('\n'), /does not name the failed deploy's commit eeeeeee/)
    assert.equal(existsSync(join(h.config.stateDir, 'unblock')), false)
    assert.equal(await main(['--unblock', 'site', '--deployed', 'eeeeeee'], h.deps), 0)
    rmSync(join(h.config.stateDir, 'run.lock'))
    assert.equal(await main(['--live', '--once'], h.deps), 0, h.out.join('\n'))
    const after = JSON.parse(readFileSync(statePath, 'utf8')).repos['gorfednet/site']
    assert.equal(after.blocked, undefined)
    assert.equal(after.lastDeployedSha, failed)
  })

  it('a queued unblock of a paused deploy needs --deployed too; without it the block stays', async () => {
    const h = harness({ lock: { pid: process.pid, startedAt: 'now' } })
    const statePath = join(h.config.stateDir, 'state.json')
    const sha = 'e'.repeat(40)
    const store = new StateStore(statePath)
    store.repo('gorfednet/site').blocked = { reason: 'paused', at: '2026-10-09T11:00:00.000Z', pausedSha: sha }
    store.save()
    assert.equal(await main(['--unblock', 'site'], h.deps), 2)
    assert.equal(existsSync(join(h.config.stateDir, 'unblock')), false)
    assert.equal(await main(['--unblock', 'site', '--deployed', sha], h.deps), 0)
    rmSync(join(h.config.stateDir, 'run.lock'))
    assert.equal(await main(['--live', '--once'], h.deps), 0, h.out.join('\n'))
    const after = JSON.parse(readFileSync(statePath, 'utf8')).repos['gorfednet/site']
    assert.equal(after.blocked, undefined)
    assert.equal(after.lastDeployedSha, sha)
  })

  it('--unblock while a pass holds the lock writes no state, and the next pass applies it', async () => {
    const h = harness({ lock: { pid: process.pid, startedAt: 'now' } })
    const statePath = join(h.config.stateDir, 'state.json')
    const store = new StateStore(statePath)
    store.repo('gorfednet/site').blocked = { reason: 'deploy failed', at: '2026-10-09T11:00:00.000Z' }
    store.save()
    const before = readFileSync(statePath, 'utf8')
    assert.equal(await main(['--unblock', 'site'], h.deps), 0)
    assert.match(h.out.join('\n'), /queued/)
    assert.equal(readFileSync(statePath, 'utf8'), before, 'a running pass would save over a write made now')
    rmSync(join(h.config.stateDir, 'run.lock'))
    assert.equal(await main(['--live', '--once'], h.deps), 0, h.out.join('\n'))
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).repos['gorfednet/site'].blocked, undefined)
    assert.deepEqual(readdirSync(join(h.config.stateDir, 'unblock')), [])
  })

  it('a queued unblock never lifts a block set after it was written, and an unblocked repo is not queued', async () => {
    const h = harness({ lock: { pid: process.pid, startedAt: 'now' } })
    const statePath = join(h.config.stateDir, 'state.json')
    new StateStore(statePath).save()
    assert.equal(await main(['--unblock', 'site'], h.deps), 0)
    assert.match(h.out.join('\n'), /is not blocked/)
    assert.equal(existsSync(join(h.config.stateDir, 'unblock')), false)
    const store = new StateStore(statePath)
    store.repo('gorfednet/site').blocked = { reason: 'old', at: '2026-10-09T11:00:00.000Z' }
    store.save()
    assert.equal(await main(['--unblock', 'site'], h.deps), 0)
    assert.match(h.out.join('\n'), /queued/)
    const newer = new StateStore(statePath).load()
    newer.repo('gorfednet/site').blocked = { reason: 'new: merge outcome unknown', at: '2026-10-09T13:00:00.000Z' }
    newer.save()
    rmSync(join(h.config.stateDir, 'run.lock'))
    await main(['--live', '--once'], h.deps)
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).repos['gorfednet/site'].blocked.reason, 'new: merge outcome unknown')
  })

  it('--rotate-log rotates a log past 5 MB before the pass', async () => {
    const h = harness()
    const log = join(h.config.stateDir, 'ship-bot.log')
    mkdirSync(h.config.stateDir, { recursive: true })
    writeFileSync(log, Buffer.alloc(5 * 1024 * 1024 + 1, 'x'))
    const code = await main(['--once', '--rotate-log', log], h.deps)
    assert.equal(code, 0, h.out.join('\n'))
    assert.equal(readFileSync(`${log}.1`).length, 5 * 1024 * 1024 + 1)
    assert.match(h.out.join('\n'), /rotated/)
  })

  it('children never inherit a GitHub token from the environment', () => {
    const env = childEnv({ PATH: '/bin', GH_TOKEN: 'x', GITHUB_TOKEN: 'y', GITHUB_EVENT_PATH: '/e' })
    assert.deepEqual(env, { PATH: '/bin' })
  })
})

describe('reading the GitHub token', () => {
  /** Auth results, one per attempt; the last one repeats. */
  const withAuth = (h, results) => {
    let n = 0
    h.runner = makeRunner({ handle: (cmd) => (cmd.kind === 'auth' ? results[Math.min(n++, results.length - 1)] : undefined) })
    h.deps.runner = h.runner
    h.sleeps = []
    h.deps.sleep = async (ms) => h.sleeps.push(ms)
  }
  const good = { stdout: `${TOKEN}\n` }
  // The shape seen in the live log: the command ran, said nothing, and did not succeed.
  const silentFailure = { code: 1, stdout: '', stderr: '' }

  it('retries a failed read and carries on when the second attempt works, with one warning', async () => {
    const h = harness({ live: false, pulls: [makePr()] })
    withAuth(h, [silentFailure, good])
    const code = await main(['--once'], h.deps)
    const out = h.out.join('\n')
    assert.equal(code, 0, out)
    assert.equal(h.runner.ofKind('auth').length, 2)
    assert.deepEqual(h.sleeps, [2000], 'waits about two seconds between attempts')
    assert.equal(h.out.filter((l) => / warn /.test(l)).length, 1, out)
    assert.match(out, /warn {2}GitHub token read worked on attempt 2 of 3 \(attempt 1: exit 1, stderr "", stdout 0 chars\)/)
    assert.equal(h.constructed(), 1, 'the pass went ahead')
    assert.ok(!out.includes(TOKEN))
  })

  it('a clean first read logs no warning and never sleeps', async () => {
    const h = harness({ live: false })
    withAuth(h, [good])
    assert.equal(await main(['--once'], h.deps), 0)
    assert.equal(h.runner.ofKind('auth').length, 1)
    assert.deepEqual(h.sleeps, [])
    assert.ok(!h.out.some((l) => / warn /.test(l)))
  })

  it('three failures: the pass does nothing and the log says exit code, stderr and stdout length', async () => {
    const h = harness({ live: true, pulls: [makePr()] })
    withAuth(h, [
      { code: 1, stdout: '', stderr: 'keychain locked' },
      { code: 44, stdout: 'x', stderr: '' },
      { code: null, stdout: '', stderr: '', timedOut: true },
    ])
    const code = await main(['--live', '--once'], h.deps)
    const out = h.out.join('\n')
    assert.equal(code, 1)
    assert.equal(h.runner.ofKind('auth').length, 3)
    assert.deepEqual(h.sleeps, [2000, 2000], 'no sleep after the last attempt')
    assert.equal(h.constructed(), 0, 'fail closed: no GitHub client, nothing looked at')
    assert.equal(h.github.writes.length, 0)
    assert.equal(h.runner.calls.filter((c) => c.kind !== 'auth').length, 0)
    assert.match(out, /error could not get a GitHub token from `.*auth token` after 3 attempts/)
    assert.match(out, /attempt 1: exit 1, stderr "keychain locked", stdout 0 chars/)
    assert.match(out, /attempt 2: exit 44, stderr "", stdout 1 chars/)
    assert.match(out, /attempt 3: timed out, stderr "", stdout 0 chars/)
  })

  it('an empty token on a zero exit counts as a failed read and is retried', async () => {
    const h = harness({ live: false })
    withAuth(h, [{ code: 0, stdout: '\n' }, good])
    assert.equal(await main(['--once'], h.deps), 0)
    assert.equal(h.runner.ofKind('auth').length, 2)
    assert.match(h.out.join('\n'), /attempt 1: exit 0, stderr "", stdout 1 chars/)
  })

  it('the token never appears in a log line, even when the command echoes it on stderr or fails with it on stdout', async () => {
    const h = harness({ live: true })
    withAuth(h, [
      { code: 1, stdout: `${TOKEN} extra words`, stderr: `denied for ${TOKEN}` },
      { code: 1, stdout: TOKEN, stderr: `Authorization: Bearer ${TOKEN}` },
      { code: 1, stdout: '', stderr: `GH_TOKEN=${TOKEN}` },
    ])
    assert.equal(await main(['--live', '--once'], h.deps), 1)
    assert.ok(h.out.join('\n').includes('attempt 3'), 'the failure was logged')
    for (const line of h.out) assert.ok(!line.includes(TOKEN), line)
    for (const part of ['FAKEtoken1234567890', 'abcdefghijkl']) assert.ok(!h.out.join('\n').includes(part))
  })

  it('a success on the final attempt also proceeds', async () => {
    const h = harness({ live: false })
    withAuth(h, [silentFailure, silentFailure, good])
    assert.equal(await main(['--once'], h.deps), 0)
    assert.equal(h.runner.ofKind('auth').length, 3)
    assert.match(h.out.join('\n'), /worked on attempt 3 of 3/)
  })

  it('attempts and spacing can be set through the dependencies', async () => {
    const h = harness({ live: false })
    withAuth(h, [silentFailure])
    h.deps.tokenAttempts = 2
    h.deps.tokenRetryMs = 50
    assert.equal(await main(['--once'], h.deps), 1)
    assert.equal(h.runner.ofKind('auth').length, 2)
    assert.deepEqual(h.sleeps, [50])
  })
})

describe('--set-live', () => {
  const example = readFileSync(new URL('../config.example.json', import.meta.url), 'utf8')
  const file = (text = example) => {
    const path = join(mkdtempSync(join(tmpdir(), 'ship-bot-setlive-')), 'config.json')
    writeFileSync(path, text, { mode: 0o600 })
    return path
  }
  const set = async (path, value) => {
    const out = []
    const code = await main(['--set-live', value, '--config', path], { out: (l) => out.push(l), runner: { run: () => assert.fail('no command may run') } })
    return { code, out: out.join('\n') }
  }

  it('flips live both ways, changing only that line and keeping the file mode', async () => {
    const path = file()
    assert.match(example, /"live": false/)
    const on = await set(path, 'true')
    assert.equal(on.code, 0)
    assert.match(on.out, /live is now true/)
    const after = readFileSync(path, 'utf8')
    const changed = after.split('\n').filter((line, i) => line !== example.split('\n')[i])
    assert.deepEqual(changed, ['  "live": true,'])
    assert.equal(statSync(path).mode & 0o777, 0o600)
    const off = await set(path, 'false')
    assert.equal(off.code, 0)
    assert.match(off.out, /live is now false/)
    assert.equal(readFileSync(path, 'utf8'), example)
  })

  it('refuses an invalid config without writing', async () => {
    const broken = example.replace('"notify": true,', '"notify": true,\n  "notfy": true,')
    const path = file(broken)
    const r = await set(path, 'true')
    assert.equal(r.code, 2)
    assert.match(r.out, /unknown key "notfy"[\s\S]*Nothing was changed/)
    assert.equal(readFileSync(path, 'utf8'), broken)
    const notJson = file('{ not json')
    assert.equal((await set(notJson, 'true')).code, 2)
    assert.equal(readFileSync(notJson, 'utf8'), '{ not json')
  })

  it('takes only true or false', () => {
    assert.throws(() => parseArgs(['--set-live', 'yes']), /takes true or false/)
  })

  it('leaves every per-repo live flag as it was, and says which repos will merge', async () => {
    // The example with assess's own flag flipped: the first "live": false after its slug line.
    const row = example.indexOf('"slug": "gorfednet/assess"')
    const flag = example.indexOf('"live": false', row)
    assert.ok(row !== -1 && flag !== -1, 'the example has an assess row with a live flag')
    const withOne = `${example.slice(0, flag)}"live": true${example.slice(flag + '"live": false'.length)}`
    const path = file(withOne)
    const on = await set(path, 'true')
    assert.equal(on.code, 0, on.out)
    assert.match(on.out, /The next pass acts: the 1 repo\(s\) with their own "live": true merge: gorfednet\/assess\./)
    const after = readFileSync(path, 'utf8')
    const changed = after.split('\n').filter((line, i) => line !== withOne.split('\n')[i])
    assert.deepEqual(changed, ['  "live": true,'], 'only the global line moved')
    const noneYet = await set(file(), 'true')
    assert.match(noneYet.out, /no repo has its own "live": true yet, so nothing merges until --set-repo-live/)
  })
})

describe('--set-repo-live', () => {
  const example = readFileSync(new URL('../config.example.json', import.meta.url), 'utf8')
  const file = (text = example) => {
    const path = join(mkdtempSync(join(tmpdir(), 'ship-bot-repolive-')), 'config.json')
    writeFileSync(path, text, { mode: 0o600 })
    return path
  }
  const set = async (path, name, value) => {
    const out = []
    const code = await main(['--set-repo-live', name, value, '--config', path], { out: (l) => out.push(l), runner: { run: () => assert.fail('no command may run') } })
    return { code, out: out.join('\n') }
  }

  it('flips one repo by slug, name or dir, changing only its line, and says whether the global switch lets it merge', async () => {
    const path = file()
    const on = await set(path, 'assess', 'true')
    assert.equal(on.code, 0, on.out)
    assert.match(on.out, /gorfednet\/assess live is now true .*but the global live is false, so it still only observes \(--set-live true\)/)
    const after = readFileSync(path, 'utf8')
    const lines = example.split('\n')
    const changed = after.split('\n').map((line, i) => [i, line]).filter(([i, line]) => line !== lines[i])
    assert.equal(changed.length, 1)
    assert.equal(changed[0][1], '      "live": true,')
    assert.match(lines.slice(changed[0][0] - 6, changed[0][0]).join('\n'), /"slug": "gorfednet\/assess"/, 'the changed line is inside the assess row')
    assert.equal(statSync(path).mode & 0o777, 0o600)
    const off = await set(path, 'gorfednet/assess', 'false')
    assert.equal(off.code, 0)
    assert.match(off.out, /gorfednet\/assess live is now false .*The next pass only observes it\./)
    assert.equal(readFileSync(path, 'utf8'), example)
    const globalOn = file(example.replace('"live": false,\n  "maxMergesPerPass"', '"live": true,\n  "maxMergesPerPass"'))
    const both = await set(globalOn, 'papers.4thcltr.com', 'true')
    assert.match(both.out, /and the global live is true, so it merges from the next pass/)
  })

  it('refuses an unknown repo or an "off" repo, and writes nothing', async () => {
    const path = file()
    const unknown = await set(path, 'nope', 'true')
    assert.equal(unknown.code, 2)
    assert.match(unknown.out, /no configured repository by that name.*Nothing was changed/)
    const off = await set(path, 'wychwood', 'true')
    assert.equal(off.code, 2)
    assert.match(off.out, /mode "off".*Nothing was changed/)
    assert.equal(readFileSync(path, 'utf8'), example)
    assert.throws(() => parseArgs(['--set-repo-live', 'assess', 'yes']), /takes true or false/)
    assert.throws(() => parseArgs(['--set-repo-live', 'assess']), /needs a value/)
  })
})

describe('--validate', () => {
  const merged = (number, sha) => ({ number, merged_at: '2026-11-07T12:00:00Z', head: { sha } })
  const validate = async (github, extra = []) => {
    const h = harness({ live: false, github })
    const code = await main(['--validate', ...extra], h.deps)
    return { h, code, out: h.out.join('\n') }
  }

  it('reads the checks on the last 3 merged pull requests and reports what differs from expectedChecks, exit 1', async () => {
    const gh = new FakeGitHub({
      mergedPulls: [merged(5, 's1'), merged(4, 's2'), merged(3, 's3'), merged(2, 's4')],
      runsBySha: {
        s1: greenRuns(['check / check', 'heavy-runner-preflight', 'review / trigger']),
        s2: greenRuns(['check / check', 'extra-job']),
        s3: greenRuns(['heavy-runner-preflight']),
      },
    })
    const { h, code, out } = await validate(gh)
    assert.equal(code, 1, out)
    assert.match(out, /gorfednet\/site: differs \(last 3 merged: #5, #4, #3\)/)
    assert.match(out, /  missing    check \/ check \(on 2 of 3\)/)
    assert.match(out, /  unexpected extra-job \(on 1 of 3\)/)
    assert.doesNotMatch(out, /heavy-runner-preflight|review \/ trigger/, 'the agreed exclusions are not noise')
    assert.match(out, /validate: 1 of 1 repo\(s\) differ/)
    assert.deepEqual(gh.calls.filter((c) => c.name === 'listMergedPulls').map((c) => c.args), [['gorfednet/site', 3]])
    assert.equal(gh.writes.length, 0)
    assert.equal(existsSync(join(h.config.stateDir, 'run.lock')), false, 'read-only: no lock, no state')
    assert.ok(!out.includes(TOKEN))
  })

  it('is quiet and exits 0 when every sampled pull request carried exactly the expected checks', async () => {
    const gh = new FakeGitHub({ mergedPulls: [merged(5, 's1'), merged(4, 's2'), merged(3, 's3')], runs: greenRuns(['check / check', 'heavy-runner-preflight']) })
    const { code, out } = await validate(gh)
    assert.equal(code, 0, out)
    assert.match(out, /gorfednet\/site: ok \(last 3 merged: #5, #4, #3\)/)
    assert.match(out, /validate: 1 repo\(s\) match their expectedChecks/)
  })

  const run = (name, conclusion) => ({ name, status: 'completed', conclusion, started_at: '2026-10-09T12:00:00Z' })
  const threeMerged = [merged(5, 's1'), merged(4, 's2'), merged(3, 's3')]

  it('a check that was skipped or neutral on every sampled pull request gated nothing, so it is not unexpected', async () => {
    const same = [run('check / check', 'success'), run('heal-drift', 'skipped'), run('info', 'neutral')]
    const { code, out } = await validate(new FakeGitHub({ mergedPulls: threeMerged, runs: same }))
    assert.equal(code, 0, out)
    assert.doesNotMatch(out, /heal-drift|info/)
  })

  it('near miss: an unlisted check that succeeded on 1 of 3 (skipped on the others) is still unexpected', async () => {
    const skipped = [run('check / check', 'success'), run('regenerate', 'skipped')]
    const gh = new FakeGitHub({
      mergedPulls: threeMerged,
      runsBySha: { s1: [run('check / check', 'success'), run('regenerate', 'success')], s2: skipped, s3: skipped },
    })
    const { code, out } = await validate(gh)
    assert.equal(code, 1, out)
    assert.match(out, /  unexpected regenerate \(on 3 of 3\)/)
  })

  it('an expected check that was skipped on a sampled pull request is missing, since it gated nothing there', async () => {
    const gh = new FakeGitHub({
      mergedPulls: threeMerged,
      runsBySha: { s1: [run('check / check', 'success')], s2: [run('check / check', 'skipped')], s3: [run('check / check', 'success')] },
    })
    const { code, out } = await validate(gh)
    assert.equal(code, 1, out)
    assert.match(out, /  missing    check \/ check \(on 2 of 3, skipped or neutral on 1\)/)
  })

  it('a failed unlisted check is still unexpected', async () => {
    const gh = new FakeGitHub({ mergedPulls: threeMerged, runs: [run('check / check', 'success'), run('extra-job', 'failure')] })
    const { code, out } = await validate(gh)
    assert.equal(code, 1)
    assert.match(out, /  unexpected extra-job \(on 3 of 3\)/)
  })

  it('a commit status has no skipped state and still counts as unexpected', async () => {
    const gh = new FakeGitHub({ mergedPulls: threeMerged, runs: greenRuns(['check / check']), statuses: [{ context: 'ci/legacy', state: 'success', created_at: '2026-10-09T12:00:00Z', id: 1 }] })
    const { out } = await validate(gh)
    assert.match(out, /  unexpected ci\/legacy \(on 3 of 3\)/)
  })

  it('coveredChecks drops matched children behind an aggregate; a name that only contains the prefix elsewhere is still reported', async () => {
    const runs = greenRuns(['check / check', 'browser-compat / compat-success', 'browser-compat / compat (chromium)', 'browser-compat / compat (firefox)', 'other / browser-compat / compat (x)', 'compat ('])
    const go = async (covered) => {
      const x = harness({
        live: false,
        github: new FakeGitHub({ mergedPulls: threeMerged, runs }),
        configOverrides: { repos: [repoEntry({ envFiles: [], expectedChecks: ['check / check', 'browser-compat / compat-success'], coveredChecks: covered })] },
      })
      const code = await main(['--validate'], x.deps)
      return { code, out: x.out.join('\n') }
    }
    const withCovered = await go(['browser-compat / compat ('])
    assert.equal(withCovered.code, 1)
    assert.doesNotMatch(withCovered.out, /unexpected browser-compat \/ compat \(/)
    assert.match(withCovered.out, /  unexpected compat \( \(on 3 of 3\)/)
    assert.match(withCovered.out, /  unexpected other \/ browser-compat \/ compat \(x\) \(on 3 of 3\)/)
    const without = await go([])
    assert.match(without.out, /unexpected browser-compat \/ compat \(chromium\)/)
  })

  it('requireChecksAfterLabel samples labelled merges only: an unlabelled merge never ran the full tier', async () => {
    const lab = (number, sha) => ({ ...merged(number, sha), labels: [{ name: 'ready-to-merge' }] })
    const full = [run('check / check', 'success'), run('axe-webkit', 'success')]
    const gh = new FakeGitHub({
      mergedPulls: [merged(9, 'u1'), lab(8, 's1'), lab(7, 's2'), lab(6, 's3')],
      runsBySha: { u1: [run('check / check', 'success')], s1: full, s2: full, s3: full },
    })
    const x = harness({ live: false, github: gh, configOverrides: { repos: [repoEntry({ envFiles: [], expectedChecks: ['check / check', 'axe-webkit'], requireChecksAfterLabel: true })] } })
    const code = await main(['--validate'], x.deps)
    assert.equal(code, 0, x.out.join('\n'))
    assert.match(x.out.join('\n'), /last 3 merged: #8, #7, #6/)
    // near miss: without the flag the unlabelled merge is sampled and axe-webkit reads as missing
    const y = harness({ live: false, github: gh, configOverrides: { repos: [repoEntry({ envFiles: [], expectedChecks: ['check / check', 'axe-webkit'] })] } })
    assert.equal(await main(['--validate'], y.deps), 1)
  })

  it('a repo with no merged pull request, or an API error, is a failure to validate, not a pass', async () => {
    const { code, out } = await validate(new FakeGitHub({ mergedPulls: [] }))
    assert.equal(code, 1)
    assert.match(out, /gorfednet\/site: could not validate: no merged pull request to sample/)
    const broken = new FakeGitHub({ mergedPulls: [merged(5, 's1')] })
    broken.listCheckRuns = async () => {
      throw new Error('HTTP 502')
    }
    const r = await validate(broken)
    assert.equal(r.code, 1)
    assert.match(r.out, /could not validate: HTTP 502/)
  })

  it('a commit status counts as a check, and an unknown --repo fails closed', async () => {
    const gh = new FakeGitHub({ mergedPulls: [merged(5, 's1')], runs: [], statuses: [{ context: 'check / check', state: 'success', created_at: '2026-11-07T12:00:00Z' }] })
    assert.equal((await validate(gh)).code, 0)
    assert.equal((await validate(gh, ['--repo', 'nope'])).code, 2)
  })
})

describe('--check-preflight', () => {
  const preflight = [
    { name: 'nas', command: ['ssh', '-o', 'BatchMode=yes', 'gorfednas', 'true'] },
    { name: 'docker host', command: ['ssh', '-o', 'BatchMode=yes', 'dapyllil', 'true'], timeoutMinutes: 2 },
  ]

  it('runs every preflight step with the real runner kind and prints pass or fail per step', async () => {
    const h = harness({
      live: false,
      configOverrides: { preflight },
      handle: (cmd) => (cmd.kind === 'preflight' && cmd.args.includes('dapyllil') ? { code: 255, stderr: 'Warning: no agent\nPermission denied (publickey).\n' } : undefined),
    })
    const code = await main(['--check-preflight'], h.deps)
    const out = h.out.join('\n')
    assert.equal(code, 1, out)
    assert.deepEqual(h.runner.commandLines('preflight'), ['ssh -o BatchMode=yes gorfednas true', 'ssh -o BatchMode=yes dapyllil true'])
    assert.equal(h.runner.ofKind('preflight')[1].timeoutMs, 120_000)
    assert.match(out, /^preflight nas: pass \(ssh -o BatchMode=yes gorfednas true\)$/m)
    assert.match(out, /^preflight docker host: FAIL exit 255: Permission denied \(publickey\)\. \(ssh -o BatchMode=yes dapyllil true\)$/m)
    assert.match(out, /^preflight: 1 of 2 step\(s\) failed$/m)
    assert.equal(h.constructed(), 0, 'no GitHub client, no token read')
    assert.equal(h.runner.ofKind('auth').length, 0)
  })

  it('exits 0 when every step passes, and says so when there are none', async () => {
    const ok = harness({ live: false, configOverrides: { preflight } })
    assert.equal(await main(['--check-preflight'], ok.deps), 0)
    assert.match(ok.out.join('\n'), /preflight: 2 step\(s\) passed/)
    const none = harness({ live: false })
    assert.equal(await main(['--check-preflight'], none.deps), 0)
    assert.match(none.out.join('\n'), /no steps configured/)
  })

  it('--unblock is the exit for a tag deploy that never settles: it names the tag and run, and frees the repository', async () => {
    const MERGED = 'e'.repeat(40)
    const tagDeploy = { pr: 7, mergeSha: MERGED, tag: 'v0.22.0.1', pushedAt: '2026-10-09T09:00:00.000Z', runId: 91 }
    const start = (lock) => {
      const h = harness({ lock })
      const statePath = join(h.config.stateDir, 'state.json')
      const store = new StateStore(statePath)
      store.repo('gorfednet/site').tagDeploy = { ...tagDeploy }
      store.save()
      return { ...h, read: () => JSON.parse(readFileSync(statePath, 'utf8')).repos['gorfednet/site'], text: () => h.out.join('\n') }
    }
    // The run never completes (or was deleted): nothing else would ever clear the record.
    const h = start()
    assert.equal(await main(['--unblock', 'site'], h.deps), 0, h.text())
    assert.match(h.text(), /gave up watching the deploy of v0\.22\.0\.1 \(#7, run 91\)/)
    assert.deepEqual(h.read(), {})
    // --deployed records the tagged commit and no other; a wrong one changes nothing.
    const d = start()
    assert.equal(await main(['--unblock', 'site', '--deployed', 'f'.repeat(40)], d.deps), 2)
    assert.deepEqual(d.read(), { tagDeploy })
    assert.equal(await main(['--unblock', 'site', '--deployed', MERGED], d.deps), 0, d.text())
    assert.equal(d.read().tagDeploy, undefined)
    assert.equal(d.read().blocked, undefined)
    assert.equal(d.read().lastDeployedSha, MERGED)
    // While a pass holds the lock nothing is written, and it says so instead of "is not blocked".
    const busy = start({ pid: process.pid, startedAt: 'now' })
    assert.equal(await main(['--unblock', 'site'], busy.deps), 2)
    assert.match(busy.text(), /v0\.22\.0\.1 is on record; nothing was changed\. Run it again/)
    assert.deepEqual(busy.read(), { tagDeploy })
  })

  it('--plan-tag prints the planned tag, or "paused", for one pull request of a version-file row, and writes nothing', async () => {
    const release = { tagPrefix: 'v', parts: 4, versionFile: 'site-version.txt', workflow: 'milestone-release.yml', smokeJob: 'post-deploy-smoke', rollbackJob: 'rollback' }
    const start = (files) => {
      const github = new FakeGitHub({ pulls: [makePr({ labels: [], draft: true, title: 'Fix the binder page' })], files })
      github.tags = ['v0.22.0.0', 'v0.22.0.1']
      github.versionFile = '0.22.0.0'
      return harness({ github, configOverrides: { repos: [{ slug: 'gorfednet/site', dir: 'site', mode: 'merge-only', reason: 'r', claudeReview: false, expectedChecks: ['c'], release, pausedIfChanged: ['db/migrations/'] }] } })
    }
    const h = start(['src/app.ts'])
    assert.equal(await main(['--plan-tag', 'site', '7'], h.deps), 0)
    assert.deepEqual(h.out, ['gorfednet/site#7: planned tag v0.22.0.2 ("Fix the binder page"); milestone-release.yml would deploy it. Read from this pull request\'s own files: the merge also pauses on a paused path merged since the last recorded deploy, and on any tracked paused path while no deploy is on record'])
    assert.deepEqual(h.github.writes, [])
    const p = start(['db/migrations/041.sql'])
    assert.equal(await main(['--dry-run', '--plan-tag', 'site', '7'], p.deps), 0)
    assert.match(p.out.join('\n'), /#7: paused: would merge and push no tag, because it changes db\/migrations\/041\.sql/)
    assert.throws(() => parseArgs(['--live', '--plan-tag', 'site', '7']), /only reads/)
    assert.throws(() => parseArgs(['--plan-tag', 'site', 'seven']), /pull request number/)
    const plain = harness()
    assert.equal(await main(['--plan-tag', 'site', '7'], plain.deps), 2)
    assert.match(plain.out.join('\n'), /not a version-file row/)
  })
})

// Row 1.181: 28 November 2026 a patch set expectedChecks to "ci-runner / test"; the check run is "test".
describe('--check-patch', () => {
  const merged = (number, sha) => ({ number, merged_at: '2026-11-07T12:00:00Z', head: { sha } })
  const three = [merged(5, 's1'), merged(4, 's2'), merged(3, 's3')]
  const check = async (patch, github) => {
    const h = harness({ live: false, github })
    const file = join(h.config.stateDir, '..', 'patch.json')
    writeFileSync(file, JSON.stringify({ label: 'p', ...patch }))
    const code = await main(['--check-patch', file], h.deps)
    return { code, out: h.out.join('\n'), gh: github }
  }
  const slug = 'gorfednet/site'

  it('passes a name that a merged pull request carried', async () => {
    const gh = new FakeGitHub({ mergedPulls: three, runs: greenRuns(['test', 'check / check']) })
    const { code, out } = await check({ repos: { [slug]: { expectedChecks: ['test', 'check / check'] } } }, gh)
    assert.equal(code, 0, out)
    assert.match(out, /check-patch: 1 repo\(s\) name only checks that ran/)
    assert.equal(gh.writes.length, 0)
  })

  it('refuses the 28 November value: the job is "test", no check run is "ci-runner / test"', async () => {
    const gh = new FakeGitHub({ mergedPulls: three, runs: greenRuns(['test']) })
    const { code, out } = await check({ repos: { [slug]: { expectedChecks: ['ci-runner / test'] } } }, gh)
    assert.equal(code, 1, out)
    assert.match(out, /no merged pull request carried "ci-runner \/ test"/)
  })

  it('near miss: a prefix or the job name alone is refused', async () => {
    const gh = new FakeGitHub({ mergedPulls: three, runs: greenRuns(['ci-runner / test']) })
    const { code, out } = await check({ repos: { [slug]: { expectedChecks: ['ci-runner', 'test', 'ci-runner / tes'] } } }, gh)
    assert.equal(code, 1, out)
    for (const n of ['ci-runner', 'test', 'ci-runner / tes']) assert.ok(out.includes(`carried "${n}"`), n)
  })

  it('accepts a name that ran on the newest merged PR only', async () => {
    const gh = new FakeGitHub({ mergedPulls: three, runsBySha: { s1: greenRuns(['trailers / trailers']), s2: greenRuns(['a']), s3: greenRuns(['a']) } })
    const { code } = await check({ repos: { [slug]: { expectedChecks: ['trailers / trailers'] } } }, gh)
    assert.equal(code, 0)
  })

  it('row 1.184: refuses a name renamed away on the newest PR, though 2 older ones carried it', async () => {
    const gh = new FakeGitHub({ mergedPulls: three, runsBySha: { s1: greenRuns(['new']), s2: greenRuns(['old']), s3: greenRuns(['old']) } })
    const { code, out } = await check({ repos: { [slug]: { expectedChecks: ['old'] } } }, gh)
    assert.equal(code, 1, out)
    assert.match(out, /"old" ran on an older sampled PR but not on the newest, #5/)
    const allowed = await check({ repos: { [slug]: { expectedChecks: ['old'] } }, allowUnseen: { [slug]: ['old'] } }, gh)
    assert.equal(allowed.code, 0, allowed.out)
  })

  it('row 1.184: the newest is the latest merge, not the most recently touched PR', async () => {
    const at = (number, sha, merged_at) => ({ number, merged_at, head: { sha } })
    // #3 merged first and carries "old", but was touched last, so it is listed first.
    const pulls = [at(3, 's3', '2026-11-01T12:00:00Z'), at(5, 's1', '2026-11-07T12:00:00Z'), at(4, 's2', '2026-11-05T12:00:00Z')]
    const gh = new FakeGitHub({ mergedPulls: pulls, runsBySha: { s1: greenRuns(['new']), s2: greenRuns(['old']), s3: greenRuns(['old']) } })
    const { code, out } = await check({ repos: { [slug]: { expectedChecks: ['old'] } } }, gh)
    assert.equal(code, 1, out)
    assert.match(out, /not on the newest, #5/)
    const ok = await check({ repos: { [slug]: { expectedChecks: ['new'] } } }, gh)
    assert.equal(ok.code, 0, ok.out)
  })

  it('row 1.184: the latest merge is found though 3 older PRs were touched after it', async () => {
    const at = (number, sha, merged_at) => ({ number, merged_at, head: { sha } })
    const pulls = [at(1, 'a', '2026-11-01T12:00:00Z'), at(2, 'b', '2026-11-02T12:00:00Z'), at(3, 'c', '2026-11-03T12:00:00Z'), at(9, 'n', '2026-11-09T12:00:00Z')]
    const gh = new FakeGitHub({ mergedPulls: pulls, runsBySha: { a: greenRuns(['old']), b: greenRuns(['old']), c: greenRuns(['old']), n: greenRuns(['new']) } })
    const r = await check({ repos: { [slug]: { expectedChecks: ['old'] } } }, gh)
    assert.equal(r.code, 1, r.out)
    assert.match(r.out, /not on the newest, #9/)
  })

  it('row 1.184: a low quota stops the check before it reads, as an error', async () => {
    const gh = new FakeGitHub({ mergedPulls: three, runs: greenRuns(['x']) })
    gh.lowQuota = () => ({ remaining: 100, resetAt: '2026-10-09T13:00:00Z', resource: 'core' })
    const { code, out } = await check({ repos: { [slug]: { expectedChecks: ['x'] } } }, gh)
    assert.equal(code, 1, out)
    assert.match(out, /could not check: GitHub quota low/)
    assert.equal(gh.calls.filter((c) => c.name === 'listCheckRuns').length, 0)
  })

  it('row 1.184: it cannot be combined with --validate, --board, --plan-tag or --check-preflight', () => {
    for (const other of [['--validate'], ['--board'], ['--plan-tag', 'site', '7'], ['--check-preflight']]) {
      assert.throws(() => parseArgs(['--check-patch', 'p.json', ...other]), /--check-patch cannot be combined/, other.join(' '))
    }
  })

  it('a repository with no merged pull request fails closed, and passes only with an explicit allowance', async () => {
    const none = () => new FakeGitHub({ mergedPulls: [] })
    const refused = await check({ repos: { [slug]: { expectedChecks: ['check / check'] } } }, none())
    assert.equal(refused.code, 1, refused.out)
    const allowed = await check({ repos: { [slug]: { expectedChecks: ['check / check'] } }, allowUnseen: { [slug]: ['check / check'] } }, none())
    assert.equal(allowed.code, 0, allowed.out)
    const other = await check({ repos: { [slug]: { expectedChecks: ['check / check'] } }, allowUnseen: { [slug]: ['other'] } }, none())
    assert.equal(other.code, 1, other.out)
  })

  it('checks rows a patch adds, and ignores a patch that sets no expectedChecks', async () => {
    const gh = new FakeGitHub({ mergedPulls: three, runs: greenRuns(['x']) })
    const bad = await check({ add: [{ slug: 'gorfednet/new', expectedChecks: ['y'] }] }, gh)
    assert.equal(bad.code, 1, bad.out)
    const none = await check({ repos: { [slug]: { live: true } } }, new FakeGitHub({ mergedPulls: [] }))
    assert.equal(none.code, 0, none.out)
  })

  it('a patch that removes requireChecksAfterLabel samples every merged PR, not the labelled ones', async () => {
    const gh = new FakeGitHub({ mergedPulls: three, runs: greenRuns(['x']) })
    const h = harness({ live: false, github: gh, configOverrides: { repos: [repoEntry({ requireChecksAfterLabel: true })] } })
    const file = join(h.config.stateDir, '..', 'patch.json')
    writeFileSync(file, JSON.stringify({ label: 'p', repos: { [slug]: { requireChecksAfterLabel: null, expectedChecks: ['x'] } } }))
    assert.equal(await main(['--check-patch', file], h.deps), 0, h.out.join('\n'))
    assert.deepEqual(gh.calls.filter((c) => c.name === 'listMergedPulls').map((c) => c.args), [[slug, 30]])
  })

  it('only reads: it cannot be combined with another action', () => {
    assert.throws(() => parseArgs(['--check-patch', 'p.json', '--live']), /only reads/)
  })
})

describe('--check-patch, round 4 (row 1.181)', () => {
  const merged = (number, sha) => ({ number, merged_at: '2026-11-07T12:00:00Z', head: { sha } })
  const three = [merged(5, 's1'), merged(4, 's2'), merged(3, 's3')]
  const slug = 'gorfednet/site'
  const run = (name, conclusion) => ({ name, status: 'completed', conclusion, started_at: '2026-10-09T12:00:00Z' })
  const check = async (patch, github) => {
    const h = harness({ live: false, github })
    const file = join(h.config.stateDir, '..', 'patch.json')
    writeFileSync(file, JSON.stringify({ label: 'p', ...patch }))
    return { code: await main(['--check-patch', file], h.deps), out: h.out.join('\n') }
  }

  it('a name carried only by skipped or neutral runs is refused, a success run is accepted', async () => {
    const skipped = new FakeGitHub({ mergedPulls: three, runs: [run('caller', 'skipped'), run('other', 'neutral')] })
    const a = await check({ repos: { [slug]: { expectedChecks: ['caller', 'other'] } } }, skipped)
    assert.equal(a.code, 1, a.out)
    assert.match(a.out, /carried "caller"/)
    assert.match(a.out, /carried "other"/)
    const ok = await check({ repos: { [slug]: { expectedChecks: ['caller'] } } }, new FakeGitHub({ mergedPulls: three, runsBySha: { s1: [run('caller', 'success')], s2: [run('caller', 'skipped')], s3: [run('caller', 'skipped')] } }))
    assert.equal(ok.code, 0, ok.out)
    assert.match(ok.out, /"caller" on 1 of 3 sampled PRs/)
  })

  it('the refusal names allowUnseen and the sample', async () => {
    const { out } = await check({ repos: { [slug]: { expectedChecks: ['nope'] } } }, new FakeGitHub({ mergedPulls: three, runs: greenRuns(['x']) }))
    assert.match(out, /"nope" on 0 of 3 sampled PRs/)
    assert.match(out, /3 most recently merged PRs/)
    assert.match(out, /allowUnseen/)
  })

  it('a non-array allowUnseen is refused cleanly, never thrown', async () => {
    for (const bad of [{ [slug]: 5 }, { [slug]: 'check' }, { [slug]: [1] }, 'x', null, []]) {
      const r = await check({ repos: { [slug]: { expectedChecks: ['x'] } }, allowUnseen: bad }, new FakeGitHub({ mergedPulls: three, runs: greenRuns(['x']) }))
      assert.equal(r.code, 1, JSON.stringify(bad) + r.out)
      assert.match(r.out, /could not check: allowUnseen must be/)
    }
  })
})

describe('--check-patch, row 1.192', () => {
  const slug = 'gorfednet/site'
  const at = (number, sha, merged_at, base = 'main') => ({ number, merged_at, head: { sha }, base: { ref: base } })
  const check = async (patch, github) => {
    const h = harness({ live: false, github })
    const file = join(h.config.stateDir, '..', 'patch.json')
    writeFileSync(file, JSON.stringify({ label: 'p', ...patch }))
    return { code: await main(['--check-patch', file], h.deps), out: h.out.join('\n') }
  }
  const want = (n) => ({ repos: { [slug]: { expectedChecks: [n] } } })

  it('reads the PR behind the default branch head, though 30 older ones were touched after it', async () => {
    const old = Array.from({ length: 30 }, (_, i) => at(i + 1, `o${i}`, `2026-11-${String((i % 28) + 1).padStart(2, '0')}T12:00:00Z`))
    const gh = new FakeGitHub({ mergedPulls: old, runs: greenRuns(['old']) })
    gh.headPull = at(99, 'n', '2026-11-30T12:00:00Z')
    gh.runsBySha = { n: greenRuns(['new']) }
    const r = await check(want('new'), gh)
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /#99/)
  })

  it('ignores a merge into a non-default branch', async () => {
    const gh = new FakeGitHub({
      mergedPulls: [at(9, 'rel', '2026-11-09T12:00:00Z', 'release'), at(5, 'm', '2026-11-05T12:00:00Z')],
      runsBySha: { rel: greenRuns(['rel-only']), m: greenRuns(['main-check']) },
    })
    const r = await check(want('main-check'), gh)
    assert.equal(r.code, 0, r.out)
    assert.doesNotMatch(r.out, /#9\b/)
  })

  it('a merged-date tie goes to the higher number, not the list order', async () => {
    const t = '2026-11-07T12:00:00Z'
    const gh = new FakeGitHub({ mergedPulls: [at(3, 's3', t), at(4, 's4', t)], runsBySha: { s3: greenRuns(['old']), s4: greenRuns(['new']) } })
    const r = await check(want('new'), gh)
    assert.equal(r.code, 0, r.out)
  })

  it('the stale line points to the name the newest PR carried, not to allowUnseen', async () => {
    const t = (n) => at(n, `s${n}`, `2026-11-0${n}T12:00:00Z`)
    const gh = new FakeGitHub({ mergedPulls: [t(5), t(4)], runsBySha: { s5: greenRuns(['renamed']), s4: greenRuns(['old']) } })
    const r = await check(want('old'), gh)
    assert.equal(r.code, 1, r.out)
    assert.match(r.out, /use the name the newest carried \("renamed"\)/)
    assert.doesNotMatch(r.out.split('\n').find((l) => l.includes('older sampled PR')) ?? '', /allowUnseen/)
  })

  it('a low quota stops right after the first call: a fresh client reads low only after a response', async () => {
    const gh = new FakeGitHub({ mergedPulls: [at(5, 's5', '2026-11-05T12:00:00Z')], runs: greenRuns(['x']) })
    gh.lowQuota = () => (gh.calls.length > 0 ? { remaining: 10, resetAt: 'soon' } : null)
    const r = await check(want('x'), gh)
    assert.match(r.out, /quota low.*stopped after the first call/)
    assert.deepEqual(gh.calls.map((c) => c.name), ['getRepo'])
  })

  it('a missing default branch or a client without getMergedPullAtHead is an error, not a silent fallback', async () => {
    const noBranch = new FakeGitHub({ mergedPulls: [at(5, 's5', '2026-11-05T12:00:00Z')], runs: greenRuns(['x']) })
    noBranch.getRepo = async () => ({})
    assert.match((await check(want('x'), noBranch)).out, /could not check: GitHub did not report a default branch/)
    const old = new FakeGitHub({ mergedPulls: [at(5, 's5', '2026-11-05T12:00:00Z')], runs: greenRuns(['x']) })
    old.getMergedPullAtHead = undefined
    assert.match((await check(want('x'), old)).out, /could not check: the GitHub client cannot read the pull request behind the head commit/)
  })

  it('the head PR that is also in the pool is sampled once', async () => {
    const head = at(9, 'n', '2026-11-09T12:00:00Z')
    const gh = new FakeGitHub({ mergedPulls: [at(4, 'a', '2026-11-04T12:00:00Z'), head, at(3, 'b', '2026-11-03T12:00:00Z')], runs: greenRuns(['x']) })
    gh.headPull = head
    const r = await check(want('x'), gh)
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /last 3 merged: #9, #4, #3/)
  })

  it('a label row whose head PR lacks the ready label starts from the newest labelled merge', async () => {
    const lab = (pr) => ({ ...pr, labels: [{ name: 'ready-to-merge' }] })
    const gh = new FakeGitHub({ mergedPulls: [lab(at(4, 'a', '2026-11-04T12:00:00Z'))], runsBySha: { n: greenRuns(['unlabelled-only']), a: greenRuns(['gate']) } })
    gh.headPull = at(9, 'n', '2026-11-09T12:00:00Z')
    const r = await check({ repos: { [slug]: { expectedChecks: ['gate'], requireChecksAfterLabel: true } } }, gh)
    assert.equal(r.code, 0, r.out)
    assert.doesNotMatch(r.out, /#9\b/)
  })
})

describe('github client: row 1.192 reads against a stubbed fetch', () => {
  const slug = 'gorfednet/site'
  const stub = (routes) => {
    const urls = []
    const fetchImpl = async (url) => {
      urls.push(url.replace('https://api.github.com', ''))
      const hit = routes.find(([m]) => url.includes(m))
      return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify(hit ? hit[1] : []) }
    }
    return { gh: createGitHubClient({ token: TOKEN, fetchImpl }), urls }
  }
  const pr = (number, merged_at, base = 'main', extra = {}) => ({ number, merged_at, base: { ref: base }, ...extra })

  it('getMergedPullAtHead asks for the branch, keeps merged PRs into that branch and takes the newest', async () => {
    const { gh, urls } = stub([['/commits/main/pulls', [pr(7, null), pr(8, '2026-11-08T00:00:00Z', 'release'), pr(5, '2026-11-05T00:00:00Z'), pr(6, '2026-11-06T00:00:00Z')]]])
    assert.equal((await gh.getMergedPullAtHead(slug, 'main')).number, 6)
    assert.deepEqual(urls, [`/repos/${slug}/commits/main/pulls?per_page=10`])
  })

  it('getMergedPullAtHead gives null when the head is no PR merge, and refuses a non-array', async () => {
    assert.equal(await stub([['/commits/main/pulls', []]]).gh.getMergedPullAtHead(slug, 'main'), null)
    await assert.rejects(stub([['/commits/main/pulls', { message: 'x' }]]).gh.getMergedPullAtHead(slug, 'main'), /expected an array/)
  })

  it('listMergedPulls keeps only the base branch, and with a label only labelled ones', async () => {
    const lab = { labels: [{ name: 'ready-to-merge' }] }
    const page = [pr(9, '2026-11-09T00:00:00Z', 'release', lab), pr(8, '2026-11-08T00:00:00Z', 'main'), pr(7, '2026-11-07T00:00:00Z', 'main', lab), pr(6, null, 'main', lab)]
    const all = await stub([['/pulls?state=closed', page]]).gh.listMergedPulls(slug, 30, undefined, 'main')
    assert.deepEqual(all.map((p) => p.number), [8, 7])
    const labelled = await stub([['/pulls?state=closed', page]]).gh.listMergedPulls(slug, 30, 'ready-to-merge', 'main')
    assert.deepEqual(labelled.map((p) => p.number), [7])
    assert.deepEqual((await stub([['/pulls?state=closed', page]]).gh.listMergedPulls(slug, 30)).map((p) => p.number), [9, 8, 7])
  })

  it('a real client end to end: the first sampled PR is the one behind the head', async () => {
    const head = pr(99, '2026-11-30T00:00:00Z', 'main', { head: { sha: 'n' } })
    const old = pr(1, '2026-11-01T00:00:00Z', 'main', { head: { sha: 'o' } })
    const runs = (name) => ({ check_runs: [{ name, status: 'completed', conclusion: 'success', started_at: '2026-11-01T00:00:00Z' }] })
    const { gh } = stub([
      [`/repos/${slug}/commits/main/pulls`, [head]],
      [`/repos/${slug}/pulls?state=closed`, [old]],
      ['/commits/n/check-runs', runs('new')],
      ['/commits/o/check-runs', runs('old')],
      ['/commits/n/status', { statuses: [] }],
      ['/commits/o/status', { statuses: [] }],
      [`/repos/${slug}`, { default_branch: 'main' }],
    ])
    const [r] = await checkPatchedNames({ patch: { repos: { [slug]: { expectedChecks: ['new'] } } }, config: {}, github: gh })
    assert.deepEqual(r.sampled, [99, 1])
    assert.equal(r.ok, true, JSON.stringify(r))
  })
})
