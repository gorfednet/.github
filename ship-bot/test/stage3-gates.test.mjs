/** Plan row 1.173: the gates that stand between the BinderCurve stage 2 patch and its flip (gorfednet/.github PR 326). */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { main, parseArgs } from '../ship-bot.mjs'
import { createGitHubClient } from '../lib/github.mjs'
import { normalizeConfig } from '../lib/config.mjs'
import { rollBack, settleProbation, versionRefusesConfig, writeMarker } from '../lib/install.mjs'
import { isTagRunOf } from '../lib/release.mjs'
import { StateStore } from '../lib/state.mjs'
import { FakeGitHub, TOKEN, makeRunner, repoEntry } from './fakes.mjs'

const REL = { tagPrefix: 'v', parts: 4, versionFile: 'site-version.txt', workflow: 'milestone-release.yml', smokeJob: 'post-deploy-smoke', rollbackJob: 'rollback' }
const SLUG = 'gorfednet/site'
const SHA = 'a'.repeat(40)
const WORKFLOW = '.github/workflows/milestone-release.yml'

describe('--seed-deployed (gate 1: the first record on a tag-deploy row)', () => {
  const harness = ({ repoState, row = {}, runs, jobs, compares } = {}) => {
    const home = mkdtempSync(join(tmpdir(), 'ship-bot-seed-'))
    const config = normalizeConfig(
      { live: true, stateDir: join(home, 'state'), sourceRoot: join(home, 'src'), scripts: { assertChecksStarted: 'a.mjs', reviewStatus: 'b.mjs', checkClosingKeywords: 'c.mjs' }, repos: [repoEntry({ release: REL, deploy: [], setup: [], envFiles: [], pausedIfChanged: ['db/migrations/'], ...row })] },
      { home },
    )
    const github = new FakeGitHub({})
    github.compares = { [`main...${SHA}`]: 'behind', ...compares }
    github.workflowRunsBySha = { [SHA]: runs ?? [{ id: 5, event: 'push', head_branch: 'v0.22.0.1', head_sha: SHA, path: `${WORKFLOW}@refs/tags/v0.22.0.1`, status: 'completed' }] }
    github.runJobs = jobs ?? [{ name: 'post-deploy-smoke', conclusion: 'success' }, { name: 'rollback', conclusion: 'skipped' }]
    const statePath = join(config.stateDir, 'state.json')
    if (repoState) {
      const store = new StateStore(statePath)
      Object.assign(store.repo(SLUG), repoState)
      store.save()
    }
    const out = []
    const deps = {
      loadConfig: () => config,
      gateScripts: (c) => ({ scripts: c.scripts, source: 'test' }),
      makeGithub: () => github,
      runner: makeRunner({ handle: (cmd) => (cmd.kind === 'auth' ? { stdout: `${TOKEN}\n` } : undefined) }),
      heartbeat: async () => {},
      clock: { now: () => new Date('2026-10-09T12:00:00Z') },
      out: (line) => out.push(line),
      sleep: async () => {},
      baseEnv: {},
    }
    const read = () => (existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')).repos[SLUG] : undefined)
    return { deps, github, read, text: () => out.join('\n') }
  }

  it('seeds from a run cancelled after its smoke passed: its rollback never started (plan row 1.690)', async () => {
    const h = harness({ jobs: [{ name: 'post-deploy-smoke', conclusion: 'success' }, { name: 'rollback', conclusion: 'cancelled', runner_id: null, steps: [] }] })
    assert.equal(await main(['--seed-deployed', 'site', SHA], h.deps), 0, h.text())
    assert.equal(h.read().lastDeployedSha, SHA)
  })

  it('seeds an empty record from a finished tag run whose smoke passed, and writes nothing to GitHub', async () => {
    const h = harness()
    assert.equal(await main(['--seed-deployed', 'site', SHA], h.deps), 0, h.text())
    assert.equal(h.read().lastDeployedSha, SHA)
    assert.match(h.text(), /v0\.22\.0\.1 \(run 5\) deployed aaaaaaa/)
    assert.equal(h.github.writes.length, 0)
    // The seeded record is what makes a later --record-deployed on a pausedIfChanged row possible.
    assert.equal(await main(['--seed-deployed', 'site', SHA], h.deps), 0)
    assert.match(h.text(), /already the recorded deploy/)
  })

  it('--record-deployed on that row with no record points here instead of leaving the owner stuck', async () => {
    const h = harness()
    assert.equal(await main(['--record-deployed', 'site', SHA, '--live-id', '20261121T150000Z-aaaaaaa'], h.deps), 2, h.text())
    assert.match(h.text(), /--seed-deployed site <sha of the last tagged deploy>/)
    assert.equal(h.read(), undefined)
  })

  it('refuses each case that is not a deploy it can prove', async () => {
    const refused = async (label, opts, args, pattern) => {
      const h = harness(opts)
      assert.equal(await main(['--seed-deployed', 'site', ...args], h.deps), 2, `${label}: ${h.text()}`)
      assert.match(h.text(), pattern, label)
      assert.match(h.text(), /Nothing was changed/, label)
      assert.equal(h.read()?.lastDeployedSha, opts?.repoState?.lastDeployedSha, `${label}: record unchanged`)
    }
    await refused('a branch run, not a tag', { runs: [{ id: 5, event: 'push', head_branch: 'main', head_sha: SHA, path: `${WORKFLOW}@refs/heads/main`, status: 'completed' }] }, [SHA], /no milestone-release\.yml run was pushed on a vX\.Y\.Z\.W tag/)
    await refused('another workflow', { runs: [{ id: 5, event: 'push', head_branch: 'v0.22.0.1', head_sha: SHA, path: '.github/workflows/other.yml@refs/tags/v0.22.0.1', status: 'completed' }] }, [SHA], /no milestone-release\.yml run/)
    await refused('a three-part tag', { runs: [{ id: 5, event: 'push', head_branch: 'v0.22.0', head_sha: SHA, path: `${WORKFLOW}@refs/tags/v0.22.0`, status: 'completed' }] }, [SHA], /no milestone-release\.yml run/)
    await refused('a run at another commit', { runs: [{ id: 5, event: 'push', head_branch: 'v0.22.0.1', head_sha: 'b'.repeat(40), path: `${WORKFLOW}@refs/tags/v0.22.0.1`, status: 'completed' }] }, [SHA], /no milestone-release\.yml run/)
    await refused('a run still going', { runs: [{ id: 5, event: 'push', head_branch: 'v0.22.0.1', head_sha: SHA, path: `${WORKFLOW}@refs/tags/v0.22.0.1`, status: 'in_progress' }] }, [SHA], /has not finished/)
    await refused('smoke failed', { jobs: [{ name: 'post-deploy-smoke', conclusion: 'failure' }] }, [SHA], /did not end deployed/)
    await refused('rolled back', { jobs: [{ name: 'post-deploy-smoke', conclusion: 'success' }, { name: 'rollback', conclusion: 'success' }] }, [SHA], /did not end deployed/)
    // Row 1.690: a rollback cut off part way, and one on a run so old that GitHub no longer lists its steps.
    for (const steps of [[{ name: 'Set up job', conclusion: 'success' }], []]) await refused(`rollback cut off, ${steps.length} steps listed`, { jobs: [{ name: 'post-deploy-smoke', conclusion: 'success' }, { name: 'rollback', conclusion: 'cancelled', runner_id: 1000000001, steps }] }, [SHA], /did not end deployed/)
    await refused('not on main', { compares: { [`main...${SHA}`]: 'diverged' } }, [SHA], /is not on main/)
    await refused('a short sha', {}, ['aaaaaaa'], /not a full 40-character commit sha/)
    await refused('a record already there', { repoState: { lastDeployedSha: 'c'.repeat(40) } }, [SHA], /already on record \(ccccccc\)/)
    await refused('blocked', { repoState: { blocked: { reason: 'paused', at: 'x' } } }, [SHA], /blocked \(paused\)/)
    await refused('a tag deploy out', { repoState: { tagDeploy: { pr: 7, mergeSha: SHA, tag: 'v0.22.0.1', pushedAt: '2026-10-09T11:50:00.000Z' } } }, [SHA], /still out with its workflow/)
    await refused('a row that is not a tag-deploy row', { row: { release: undefined, pausedIfChanged: undefined, deploy: repoEntry().deploy, setup: repoEntry().setup } }, [SHA], /--record-deployed with --live-id/)
  })

  it('refuses a run that has not settled: a job with no conclusion, or a re-run started while its jobs were read (plan row 1.719)', async () => {
    const refused = async (h, label) => {
      assert.equal(await main(['--seed-deployed', 'site', SHA], h.deps), 2, `${label}: ${h.text()}`)
      assert.match(h.text(), /the milestone-release\.yml run for v0\.22\.0\.1 \(run 5\) has not settled[\s\S]*Nothing was changed/, label)
      assert.equal(h.read()?.lastDeployedSha, undefined, label)
    }
    const smoke = (conclusion) => ({ name: 'post-deploy-smoke', conclusion })
    await refused(harness({ jobs: [smoke('success'), { name: 'rollback', conclusion: null }] }), 'rollback')
    await refused(harness({ jobs: [smoke(null), { name: 'rollback', conclusion: 'skipped' }] }), 'smoke')
    const rerun = harness({ jobs: [smoke('success')] })
    rerun.github.workflowRun = { id: 5, status: 'in_progress', run_attempt: 2 }
    await refused(rerun, 're-run')
    const run = { id: 5, event: 'push', head_branch: 'v0.22.0.1', head_sha: SHA, path: `${WORKFLOW}@refs/tags/v0.22.0.1`, status: 'completed', run_attempt: 1 }
    await refused(harness({ runs: [run], jobs: [{ ...smoke('success'), run_attempt: 2 }] }), 'a job from a later attempt')
  })

  it('takes no companion flag that would write state a second way', () => {
    assert.deepEqual(parseArgs(['--seed-deployed', 'site', SHA]).seedDeployed, { name: 'site', sha: SHA })
    for (const extra of [['--unblock', 'site'], ['--dry-run'], ['--deployed', 'x'], ['--plan-tag', 'site', '3']]) assert.throws(() => parseArgs(['--seed-deployed', 'site', SHA, ...extra]), /--seed-deployed writes the state file on its own/, extra.join(' '))
  })
})

describe('annotated tags (gate 4: the run lookup)', () => {
  // Real values read on 30 November 2026 from public gorfednet/ai-use-levels: the annotated tag v1.3.0 is the tag object
  // ec2631b0… and peels to commit 5b16d551…. Its push run (44803030228) has head_branch v1.3.0 and head_sha = the
  // COMMIT, never the tag object. The bot looks runs up by the merge commit, which is the peeled commit.
  const TAG_OBJECT = 'ec2631b0ddb12147fb6805dc815aa60e6dc62b3d'
  const COMMIT = '5b16d551d5e2da5f937632f1294298942e5c1f81'
  // The shas and run id are the real ones. The tag name is padded to four parts (v1.3.0.0), the shape this row's tags have.
  const run = { id: 44803030228, event: 'push', head_branch: 'v1.3.0.0', head_sha: COMMIT, path: '.github/workflows/milestone-release.yml@refs/tags/v1.3.0.0', status: 'completed' }

  it('isTagRunOf reads the workflow from a tag ref path, and only a push', () => {
    assert.equal(isTagRunOf(run, 'milestone-release.yml'), true)
    assert.equal(isTagRunOf({ ...run, event: 'workflow_dispatch' }, 'milestone-release.yml'), false)
    assert.equal(isTagRunOf(run, 'release.yml'), false, 'a suffix of the name is not the name')
    assert.equal(isTagRunOf({ ...run, path: '.github/workflows/x-milestone-release.yml@refs/tags/v1.3.0' }, 'milestone-release.yml'), false)
  })

  it('--seed-deployed accepts the real annotated tag run by the commit, and finds nothing by the tag object', async () => {
    const make = (sha) => {
      const home = mkdtempSync(join(tmpdir(), 'ship-bot-ann-'))
      const config = normalizeConfig(
        { live: true, stateDir: join(home, 'state'), sourceRoot: join(home, 'src'), scripts: { assertChecksStarted: 'a.mjs', reviewStatus: 'b.mjs', checkClosingKeywords: 'c.mjs' }, repos: [repoEntry({ release: REL, deploy: [], setup: [], envFiles: [], pausedIfChanged: ['db/migrations/'] })] },
        { home },
      )
      const github = new FakeGitHub({})
      github.compares = { [`main...${COMMIT}`]: 'behind', [`main...${TAG_OBJECT}`]: 'behind' }
      github.workflowRunsBySha = { [COMMIT]: [run] } // GitHub lists the run under the commit's sha only
      github.runJobs = [{ name: 'post-deploy-smoke', conclusion: 'success' }]
      const out = []
      const deps = { loadConfig: () => config, gateScripts: (c) => ({ scripts: c.scripts, source: 'test' }), makeGithub: () => github, runner: makeRunner({ handle: (cmd) => (cmd.kind === 'auth' ? { stdout: `${TOKEN}\n` } : undefined) }), heartbeat: async () => {}, clock: { now: () => new Date('2026-10-09T12:00:00Z') }, out: (l) => out.push(l), sleep: async () => {}, baseEnv: {} }
      return { deps, out, sha }
    }
    const byCommit = make(COMMIT)
    assert.equal(await main(['--seed-deployed', 'site', COMMIT], byCommit.deps), 0, byCommit.out.join('\n'))
    assert.match(byCommit.out.join('\n'), /v1\.3\.0\.0 \(run 44803030228\) deployed 5b16d55/)
    const byObject = make(TAG_OBJECT)
    assert.equal(await main(['--seed-deployed', 'site', TAG_OBJECT], byObject.deps), 2)
    assert.match(byObject.out.join('\n'), /no milestone-release\.yml run was pushed on a vX\.Y\.Z\.W tag/)
  })
})

describe('rolling back to an older build (gate 5: it must accept the live config)', () => {
  const setup = ({ fromConfig }) => {
    const home = mkdtempSync(join(tmpdir(), 'ship-bot-rb-'))
    const FROM = 'f'.repeat(40)
    const TO = 'e'.repeat(40)
    for (const [sha, body] of [[FROM, fromConfig], [TO, 'export const loadConfig = () => ({})']]) {
      mkdirSync(join(home, 'versions', sha, 'lib'), { recursive: true })
      writeFileSync(join(home, 'versions', sha, 'ship-bot.mjs'), '// stub\n')
      writeFileSync(join(home, 'versions', sha, 'lib', 'config.mjs'), body)
    }
    writeFileSync(join(home, 'config.json'), '{"repos":[{"release":{}}]}')
    return { home, FROM, TO }
  }
  const OLD_BUILD = 'export const loadConfig = (p) => { if (JSON.parse(await_read(p)).repos[0].release) throw new Error(\'gorfednet/site: unknown key "release"\') }\nimport { readFileSync } from "node:fs"\nconst await_read = (p) => readFileSync(p, "utf8")'
  const NEW_BUILD = 'export const loadConfig = () => ({})'

  it('versionRefusesConfig: an old build that rejects the row is refused, a tolerant one passes, no config means nothing to check', () => {
    const old = setup({ fromConfig: OLD_BUILD })
    assert.match(versionRefusesConfig({ home: old.home, sha: old.FROM }), /does not accept .*unknown key "release"/)
    assert.equal(versionRefusesConfig({ home: old.home, sha: old.TO }), null)
    const fine = setup({ fromConfig: NEW_BUILD })
    assert.equal(versionRefusesConfig({ home: fine.home, sha: fine.FROM }), null)
    assert.match(versionRefusesConfig({ home: fine.home, sha: 'd'.repeat(40) }), /has no lib\/config\.mjs/)
    const bare = mkdtempSync(join(tmpdir(), 'ship-bot-rb-'))
    assert.equal(versionRefusesConfig({ home: bare, sha: 'x' }), null)
  })

  const probation = ({ home, FROM, TO }) => {
    writeMarker(home, { phase: 'probation', sha: TO, from: FROM, latest: TO })
    mkdirSync(join(home, 'versions'), { recursive: true })
  }

  it('rollBack keeps the running version when the one to go back to refuses the live config', async () => {
    const s = setup({ fromConfig: OLD_BUILD })
    probation(s)
    const { symlinkSync, readlinkSync } = await import('node:fs')
    symlinkSync(join('versions', s.TO), join(s.home, 'app'))
    const r = rollBack({ home: s.home, reason: 'x', now: new Date('2026-10-09T12:00:00Z') })
    assert.equal(r.ok, false)
    assert.match(r.reason, /cannot run on the live config/)
    assert.equal(readlinkSync(join(s.home, 'app')), join('versions', s.TO), 'the link did not move')
  })

  it('rollBack checks the config path it is given, not <home>/config.json', async () => {
    const s = setup({ fromConfig: OLD_BUILD })
    probation(s)
    const { symlinkSync, readlinkSync } = await import('node:fs')
    symlinkSync(join('versions', s.TO), join(s.home, 'app'))
    const elsewhere = mkdtempSync(join(tmpdir(), 'ship-bot-cfg-'))
    writeFileSync(join(elsewhere, 'config.json'), '{"repos":[{"release":{}}]}')
    rmSync(join(s.home, 'config.json'))
    const r = rollBack({ home: s.home, reason: 'x', now: new Date('2026-10-09T12:00:00Z'), configPath: join(elsewhere, 'config.json') })
    assert.equal(r.ok, false, 'the default path is gone, and the guard still read the real config')
    assert.equal(readlinkSync(join(s.home, 'app')), join('versions', s.TO))
  })

  it('an unhealthy probation verdict rolls back through the same check, with the config path of the pass', async () => {
    const s = setup({ fromConfig: OLD_BUILD })
    probation(s)
    const { symlinkSync, readlinkSync } = await import('node:fs')
    symlinkSync(join('versions', s.TO), join(s.home, 'app'))
    const cfg = join(s.home, 'other.json')
    writeFileSync(cfg, '{"repos":[{"release":{}}]}')
    rmSync(join(s.home, 'config.json'))
    const r = settleProbation({ home: s.home, sha: s.TO, verdict: 'unhealthy', reason: 'x', now: new Date('2026-10-09T12:00:00Z'), configPath: cfg })
    assert.equal(r.outcome, 'rollback-failed', JSON.stringify(r))
    assert.match(r.reason, /cannot run on the live config/)
    assert.equal(readlinkSync(join(s.home, 'app')), join('versions', s.TO))
  })

  it('rollBack still goes back when the older build accepts the config', async () => {
    const s = setup({ fromConfig: NEW_BUILD })
    probation(s)
    const { symlinkSync, readlinkSync } = await import('node:fs')
    symlinkSync(join('versions', s.TO), join(s.home, 'app'))
    const r = rollBack({ home: s.home, reason: 'x', now: new Date('2026-10-09T12:00:00Z') })
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.equal(readlinkSync(join(s.home, 'app')), join('versions', s.FROM))
  })

  it('--check-rollback names a refusing version, passes a tolerant one, and refuses an unknown name', async () => {
    const out = []
    const deps = { out: (l) => out.push(l), clock: { now: () => new Date() } }
    const old = setup({ fromConfig: OLD_BUILD })
    const cfg = join(old.home, 'config.json')
    assert.equal(await main(['--check-rollback', old.FROM, '--config', cfg], deps), 2)
    assert.match(out.join('\n'), /Do not move the app link back to it/)
    assert.equal(await main(['--check-rollback', old.TO, '--config', cfg], deps), 0)
    assert.equal(await main(['--check-rollback', 'nothere', '--config', cfg], deps), 2)
    assert.match(out.join('\n'), /no installed version nothere/)
    out.length = 0
    assert.equal(await main(['--check-rollback', old.TO, '--config', join(old.home, 'confg.json')], deps), 1, 'a mistyped config path is not a pass')
    assert.match(out.join('\n'), /no config file at .*confg\.json/)
  })
})

describe('--check-paused-paths (gate 3: the literal Dockerfile and compose list matches the repository)', () => {
  const PAUSED = ['.dockerignore', 'db/migrations/', 'infra/nginx/', 'infra/docker-compose.yml', 'infra/api.Dockerfile', 'infra/worker.Dockerfile', 'infra/ci-runner/Dockerfile', 'infra/llm/docker-compose.model-service.yml']
  // The shape of the BinderCurve repository's tree on 30 November 2026, plus files that look close but are not deploy files.
  const TREE = ['.dockerignore', 'db/migrations/001.sql', 'infra/nginx/templates/x.template', 'infra/docker-compose.yml', 'infra/api.Dockerfile', 'infra/worker.Dockerfile', 'infra/ci-runner/Dockerfile', 'infra/llm/docker-compose.model-service.yml', 'src/lib/testing/composeLoggingContract.test.ts', 'docs/compose-notes.md', 'src/components/Dockerfile.md']
  const run = async ({ tree = TREE, paused = PAUSED, row = {} } = {}) => {
    const home = mkdtempSync(join(tmpdir(), 'ship-bot-paths-'))
    const config = normalizeConfig(
      { live: true, stateDir: join(home, 'state'), sourceRoot: join(home, 'src'), scripts: { assertChecksStarted: 'a.mjs', reviewStatus: 'b.mjs', checkClosingKeywords: 'c.mjs' }, repos: [repoEntry({ release: REL, deploy: [], setup: [], envFiles: [], pausedIfChanged: paused, ...row })] },
      { home },
    )
    const github = new FakeGitHub({})
    github.treePaths = tree
    const out = []
    const deps = {
      loadConfig: () => config, gateScripts: (c) => ({ scripts: c.scripts, source: 'test' }), makeGithub: () => github,
      runner: makeRunner({ handle: (cmd) => (cmd.kind === 'auth' ? { stdout: `${TOKEN}\n` } : undefined) }),
      heartbeat: async () => {}, clock: { now: () => new Date('2026-10-09T12:00:00Z') }, out: (l) => out.push(l), sleep: async () => {}, baseEnv: {},
    }
    return { code: await main(['--check-paused-paths', 'site'], deps), text: out.join('\n'), github }
  }

  it('passes when every Dockerfile and compose file is listed and every entry names something', async () => {
    const r = await run()
    assert.equal(r.code, 0, r.text)
    assert.match(r.text, /matches the repository \(8 entries, 11 files read\)/)
    assert.equal(r.github.writes.length, 0)
  })

  it('fails on a new Dockerfile or compose file the list does not name, however deep', async () => {
    for (const added of ['infra/web.Dockerfile', 'Dockerfile', 'infra/staging/compose.yaml', 'infra/docker-compose.override.yml', 'infra/Dockerfile.dev']) {
      const r = await run({ tree: [...TREE, added] })
      assert.equal(r.code, 2, `${added}: ${r.text}`)
      assert.match(r.text, new RegExp(`${added.replaceAll('.', '\\.')} is a Dockerfile or compose file that neither pausedIfChanged nor notDeployFiles lists`), added)
    }
  })

  it('fails on an entry that matches no file: a renamed or mistyped path never pauses', async () => {
    const r = await run({ paused: [...PAUSED.slice(0, 2), 'infra/docker-compse.yml', ...PAUSED.slice(2)] })
    assert.equal(r.code, 2, r.text)
    assert.match(r.text, /lists infra\/docker-compse\.yml, which matches no file/)
  })

  it('notDeployFiles clears a flagged non-deploy file, and a dead entry in it fails (plan row 1.182)', async () => {
    const tree = [...TREE, 'docs/tech-stack.yml']
    assert.equal((await run({ tree })).code, 2)
    const ok = await run({ tree, row: { notDeployFiles: ['docs/tech-stack.yml'] } })
    assert.equal(ok.code, 0, ok.text)
    assert.match(ok.text, /notDeployFiles clears 1: docs\/tech-stack\.yml/)
    assert.doesNotMatch((await run({})).text, /notDeployFiles clears/)
    // A directory name clears nothing, and is dead: exact files only.
    assert.equal((await run({ tree: [...tree, 'infra/new/Dockerfile'], row: { notDeployFiles: ['docs/tech-stack.yml', 'infra'] } })).code, 2)
    const dead = await run({ tree, row: { notDeployFiles: ['docs/tech-stack.yml', 'docs/gone.yml'] } })
    assert.equal(dead.code, 2)
    assert.match(dead.text, /notDeployFiles lists docs\/gone\.yml, which matches no file/)
  })

  it('never passes on a list it could not read: cut short, empty, or an error is exit 1', async () => {
    assert.equal((await run({ tree: null })).code, 1)
    assert.equal((await run({ tree: [] })).code, 1)
    assert.equal((await run({ tree: new Error('boom') })).code, 1)
  })

  it('refuses a row with no version-file list, and only reads', async () => {
    const r = await run({ row: { release: undefined, pausedIfChanged: undefined, deploy: repoEntry().deploy, setup: repoEntry().setup } })
    assert.equal(r.code, 2)
    assert.match(r.text, /no version-file pausedIfChanged list/)
    assert.throws(() => parseArgs(['--check-paused-paths', 'site', '--live']), /only reads/)
  })
})

describe('a read-only check is never skipped by a flag that runs first (review round 2)', () => {
  it('--check-* with --set-live, --set-repo-live or --self-test is refused, so exit 0 always means the check ran', () => {
    for (const check of [['--check-tag-ruleset', 'site'], ['--check-paused-paths', 'site'], ['--check-rollback', 'abc1234']]) {
      for (const other of [['--set-live', 'false'], ['--set-repo-live', 'gorfednet/site', 'false'], ['--self-test']]) {
        assert.throws(() => parseArgs([...check, ...other]), /only reads/, [...check, ...other].join(' '))
      }
    }
  })
})

describe('--check-tag-ruleset (gate 2: only an app and the admins may push a release tag)', () => {
  const GOOD = { id: 9, name: 'release-tags', target: 'tag', enforcement: 'active', conditions: { ref_name: { include: ['refs/tags/v*.*.*.*'], exclude: [] } }, rules: [{ type: 'creation' }, { type: 'update' }, { type: 'deletion' }], bypass_actors: [{ actor_id: 123, actor_type: 'Integration', bypass_mode: 'always' }, { actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }] }
  const run = async (rulesets) => {
    const home = mkdtempSync(join(tmpdir(), 'ship-bot-rs-'))
    const config = normalizeConfig(
      { live: true, githubApp: { appId: 123, privateKeyFile: '~/k.pem' }, stateDir: join(home, 'state'), sourceRoot: join(home, 'src'), scripts: { assertChecksStarted: 'a.mjs', reviewStatus: 'b.mjs', checkClosingKeywords: 'c.mjs' }, repos: [repoEntry({ release: REL, deploy: [], setup: [], envFiles: [], pausedIfChanged: ['db/migrations/'] })] },
      { home },
    )
    const github = new FakeGitHub({})
    github.rulesets = rulesets
    const out = []
    const deps = {
      loadConfig: () => config, gateScripts: (c) => ({ scripts: c.scripts, source: 'test' }), makeGithub: () => github,
      runner: makeRunner({ handle: (cmd) => (cmd.kind === 'auth' ? { stdout: `${TOKEN}\n` } : undefined) }),
      heartbeat: async () => {}, clock: { now: () => new Date('2026-10-09T12:00:00Z') }, out: (l) => out.push(l), sleep: async () => {}, baseEnv: {},
    }
    return { code: await main(['--check-tag-ruleset', 'site'], deps), text: out.join('\n'), github }
  }
  const variant = (over) => [{ ...GOOD, ...over }]

  it('passes the ruleset the owner steps create', async () => {
    const r = await run([GOOD])
    assert.equal(r.code, 0, r.text)
    assert.equal(r.github.writes.length, 0)
  })

  it('refuses when another ruleset with exclusions would block the App\'s tag push', async () => {
    const org = { id: 10, name: 'org-tags', target: 'tag', enforcement: 'active', conditions: { ref_name: { include: ['~ALL'], exclude: ['refs/tags/nightly-*'] } }, rules: [{ type: 'creation' }], bypass_actors: [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }] }
    const r = await run([GOOD, org])
    assert.equal(r.code, 2, r.text)
    assert.match(r.text, /not allowed to bypass ruleset "org-tags"/)
    const ok = await run([GOOD, { ...org, bypass_actors: [{ actor_id: 123, actor_type: 'Integration', bypass_mode: 'always' }] }])
    assert.equal(ok.code, 0, ok.text)
    const unrelated = await run([GOOD, { ...org, conditions: { ref_name: { include: ['refs/tags/nightly-*'], exclude: [] } } }])
    assert.equal(unrelated.code, 0, unrelated.text)
  })

  it('a ruleset whose bypass list GitHub hid is exit 1, never a pass or a false failure', async () => {
    const { bypass_actors, ...hiddenGood } = GOOD
    const one = await run([hiddenGood])
    assert.equal(one.code, 1, one.text)
    assert.match(one.text, /hid the bypass list of "release-tags"/)
    const second = await run([GOOD, { ...hiddenGood, id: 11, name: 'second' }])
    assert.equal(second.code, 1, 'a hidden list on a second covering ruleset is not tight')
    const inactive = await run([GOOD, { ...hiddenGood, id: 12, enforcement: 'disabled' }])
    assert.equal(inactive.code, 0, inactive.text)
  })

  it('fails closed on no ruleset, a branch ruleset, an evaluate-only one, and a pattern that misses the tags', async () => {
    for (const [label, rulesets, pattern] of [
      ['none', [], /no active tag ruleset covers/],
      ['a branch ruleset', variant({ target: 'branch' }), /no active tag ruleset covers/],
      ['evaluate only', variant({ enforcement: 'evaluate' }), /no active tag ruleset covers/],
      ['disabled', variant({ enforcement: 'disabled' }), /no active tag ruleset covers/],
      ['another pattern', variant({ conditions: { ref_name: { include: ['refs/tags/release-*'], exclude: [] } } }), /no active tag ruleset covers/],
      ['v tags excluded', variant({ conditions: { ref_name: { include: ['refs/tags/v*.*.*.*'], exclude: ['refs/tags/v0.*'] } } }), /no active tag ruleset covers/],
    ]) {
      const r = await run(rulesets)
      assert.equal(r.code, 2, `${label}: ${r.text}`)
      assert.match(r.text, pattern, label)
    }
  })

  it('fails when a rule is missing, a writer may bypass, or no app may (ship-bot pushes as its App)', async () => {
    const without = (type) => variant({ rules: GOOD.rules.filter((x) => x.type !== type) })
    for (const type of ['creation', 'update', 'deletion']) assert.match((await run(without(type))).text, new RegExp(`no covering tag ruleset has the "${type}" rule`))
    const writer = await run(variant({ bypass_actors: [...GOOD.bypass_actors, { actor_id: 4, actor_type: 'RepositoryRole', bypass_mode: 'always' }] }))
    assert.equal(writer.code, 2)
    assert.match(writer.text, /lets RepositoryRole 4 bypass it/)
    const team = await run(variant({ bypass_actors: [...GOOD.bypass_actors, { actor_id: 7, actor_type: 'Team', bypass_mode: 'always' }] }))
    assert.match(team.text, /lets Team 7 bypass it/)
    const noApp = await run(variant({ bypass_actors: [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }] }))
    assert.equal(noApp.code, 2)
    assert.match(noApp.text, /ship-bot's App \(123\) is not allowed to bypass ruleset/)
    const other = await run(variant({ bypass_actors: [{ actor_id: 999, actor_type: 'Integration', bypass_mode: 'always' }, { actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }] }))
    assert.equal(other.code, 2)
    assert.match(other.text, /lets Integration 999 bypass it/)
    assert.match(other.text, /ship-bot's App \(123\) is not allowed to bypass ruleset/)
    const second = await run([GOOD, { ...GOOD, id: 10, name: 'org-tags', conditions: { ref_name: { include: ['refs/tags/*'], exclude: [] } }, bypass_actors: [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }] }])
    assert.equal(second.code, 2, 'the App bypasses one covering ruleset but not the other')
    assert.match(second.text, /not allowed to bypass ruleset "org-tags"/)
    const pr = await run(variant({ bypass_actors: [{ actor_id: 123, actor_type: 'Integration', bypass_mode: 'pull_request' }] }))
    assert.match(pr.text, /is "pull_request", so it cannot create the tag by itself/)
  })

  it('a ruleset GitHub would not list is exit 1, never a pass', async () => {
    const r = await run(new Error('403 Resource not accessible'))
    assert.equal(r.code, 1)
    assert.match(r.text, /an unread ruleset is not a pass/)
  })
})

describe('the GitHub client reads rulesets and the tree whole', () => {
  const resp = (body) => ({ status: 200, ok: true, headers: { get: () => null }, text: async () => JSON.stringify(body), json: async () => body })
  const client = (routes, seen = []) => createGitHubClient({ token: 't', cache: null, fetchImpl: async (url) => { const u = String(url).replace(/^https:\/\/api\.github\.com/, ''); seen.push(u); return resp(routes(u)) } })

  it('listRulesets fetches each ruleset singly, since the list leaves out rules and bypass actors', async () => {
    const seen = []
    const c = client((u) => (u.includes('/rulesets/7') ? { id: 7, rules: [{ type: 'creation' }], bypass_actors: [] } : [{ id: 7 }]), seen)
    const got = await c.listRulesets('o/r')
    assert.deepEqual(got, [{ id: 7, rules: [{ type: 'creation' }], bypass_actors: [] }])
    assert.ok(seen.some((u) => u.startsWith('/repos/o/r/rulesets/7')), seen.join(' '))
  })

  it('listTreePaths gives the blobs of a whole tree and null for a truncated one', async () => {
    const tree = [{ type: 'blob', path: 'Dockerfile' }, { type: 'tree', path: 'db' }]
    assert.deepEqual(await client(() => ({ tree, truncated: false })).listTreePaths('o/r', 'main'), ['Dockerfile'])
    assert.equal(await client(() => ({ tree, truncated: true })).listTreePaths('o/r', 'main'), null)
  })
})
