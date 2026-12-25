/** Plan row 1.109: a row whose tag is its version file's X.Y.Z.W, deployed by the tag's own workflow. */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { validateConfig } from '../lib/config.mjs'
import { isImageOrComposeFile, pauseReason, pausingFiles } from '../lib/deploy.mjs'
import { planDeploy } from '../lib/deploy-plan.mjs'
import { RateLimitError, createGitHubClient } from '../lib/github.mjs'
import { planVersionFileTag, readTagDeploy, tagDeployStatus } from '../lib/release.mjs'
import { FakeGitHub, MERGE, SLUG, makePr, makeRunner, repoEntry, scenario } from './fakes.mjs'

const REL = { tagPrefix: 'v', parts: 4, versionFile: 'site-version.txt', workflow: 'milestone-release.yml', smokeJob: 'post-deploy-smoke', rollbackJob: 'rollback' }
const TAGS = ['v0.22.0.0', 'v0.21.1.1', 'v0.22.0.2', 'v0.22.0.10', 'v0.5.0', 'visual-baseline', 'worker-1.2']
const plan = (file, tags = TAGS, title = 'Fix the binder page') => planVersionFileTag(REL, file, tags, title)

describe('planVersionFileTag: the tag is the version', () => {
  it('a file on the newest tag\'s line: the newest tag with its fourth part plus 1, by number and not by text', () => {
    assert.deepEqual(plan('0.22.0.0\n'), { kind: 'release', version: '0.22.0.11', tag: 'v0.22.0.11', message: 'Fix the binder page', auto: true })
    assert.equal(plan('0.22.0.0', ['v0.22.0.0']).tag, 'v0.22.0.1')
  })

  it('a file above the newest tag opens the line: the tag is the file\'s version', () => {
    assert.equal(plan('0.23.0.0').tag, 'v0.23.0.0')
    assert.equal(plan('1.0.0.0').tag, 'v1.0.0.0')
    assert.equal(plan('0.1.0.0', []).tag, 'v0.1.0.0')
  })

  it('a file on a lower line than the newest tag is refused', () => {
    assert.match(plan('0.21.1.0').reason, /site-version\.txt \(0\.21\.1\.0\) is on a lower line than the newest tag v0\.22\.0\.10/)
    assert.match(plan('0.21.9.9').reason, /lower line/)
  })

  it('a malformed tag list is refused, and a legacy X.Y.Z tag reads as X.Y.Z.0', () => {
    for (const bad of ['v0.22.0.x', 'v0.22', 'v0.22.0.3-rc1', 'v0.22.0.3.1', 'v9']) assert.match(plan('0.22.0.0', [...TAGS, bad]).reason, new RegExp(`the tag ${bad.replaceAll('.', '\\.')} is not vX\\.Y\\.Z\\.W`), bad)
    assert.equal(plan('0.5.0.0', ['v0.5.0']).tag, 'v0.5.0.1')
  })

  it('a version file that is missing or not X.Y.Z.W is refused', () => {
    for (const bad of [null, '', '0.22.0', 'v0.22.0.0', '0.22.0.0-rc1', '0.22.0.0\n0.23.0.0']) assert.match(plan(bad).reason, /does not hold a bare X\.Y\.Z\.W version/, JSON.stringify(bad))
  })

  it('the title is the sentence, with a sentence\'s limits', () => {
    assert.match(plan('0.22.0.0', TAGS, '  ').reason, /title is empty/)
    assert.match(plan('0.22.0.0', TAGS, 'x'.repeat(301)).reason, /limit is 300/)
  })
})

describe('isImageOrComposeFile and pausingFiles (plan row 1.178)', () => {
  const v4 = { release: REL, pausedIfChanged: ['api/Dockerfile', 'db/migrations/'] }
  it('names every spelling of an image or compose file, and not a doc or source file that mentions one', () => {
    for (const f of ['Dockerfile', 'api.Dockerfile', 'Dockerfile.dev', 'Dockerfile-api', 'Dockerfile_prod', 'Dockerfile.txt', 'Containerfile', 'docker-compose.yml', 'docker_compose.yml', 'compose.prod.yaml', 'dev.compose.yml', 'stack.yml', 'a/b/Dockerfile-api', 'Dockerfile.prod.arm64', 'Dockerfile.dev.local', 'Dockerfile.base-image', 'api.Dockerfile.dev', 'docker-stack.yml', 'docker-stack.prod.yml', 'deploy/prod-stack.yml', 'deploy/prod.stack.yml', 'compose.prod.override.yaml', 'prod-docker-compose.yml', 'staging-compose.yml', 'prod_compose.yaml', 'docker-compose.override.yml', 'stack.prod.yml', 'stack-prod.yml', 'prod_stack.yml', 'docs/tech-stack.yml', 'compose.yml.j2', 'docker-compose.prod.yml.tmpl', 'stack.yaml.j2', '.dockerignore', 'api/Dockerfile.dockerignore', 'docker-bake.hcl', 'docker-bake.override.hcl', 'docker-bake.json', 'Dockerfile.go', 'Dockerfile.py', 'Dockerfile.js', 'Dockerfile.ts', 'Dockerfile.rb', 'Dockerfile.sh', 'Dockerfile.json']) assert.equal(isImageOrComposeFile(f), true, f)
    for (const f of ['Dockerfile.md', 'docs/compose.md', 'container.ts', 'src/dockerfile-notes.ts', 'composer.yml', 'stack.ts', 'Dockerfiles', 'README.md', 'scripts/build_dockerfile.py', 'test_dockerfile.py', 'src/dockerfile_test.go', 'scripts/dockerfile.sh', '.github/workflows/docker-compose-lint.yml', '.github/workflows/dockerfile-check.yml', 'ci/lint-dockerfile.yml', 'composer.yaml', 'src/compose.ts', 'scripts/compose.py', 'dockerignore.md', 'docs/dockerignore', 'docker-bake.ts', 'stack.yml.bak', 'compose.yml.j2.md', 'dockerfile.sh', 'dockerfile.py', 'haystack.yml', 'stacks.yml', 'docs/haystack.yaml', 'DOCKERFILE.sh', '.containerignore', 'compose.yml.erb', 'compose.yml.gotmpl', 'stack.yml.tftpl']) assert.equal(isImageOrComposeFile(f), false, f)
  })

  it('a listed image file adds no second entry; an unlisted one is added once; a non-version-file row adds nothing', () => {
    assert.deepEqual(pausingFiles(v4, ['api/Dockerfile', 'src/app.ts']), ['api/Dockerfile'])
    assert.deepEqual(pausingFiles(v4, ['api/Dockerfile', 'worker/Dockerfile-worker', 'db/migrations/1.sql']), ['api/Dockerfile', 'db/migrations/1.sql', 'worker/Dockerfile-worker'])
    assert.deepEqual(pausingFiles({ pausedIfChanged: ['api/'] }, ['worker/Dockerfile']), [])
    assert.deepEqual(pausingFiles(v4, ['Dockerfile.md', 'src/container.ts']), [])
  })

  it('notDeployFiles: a flagged non-deploy file stops pausing, a listed one still pauses, a near miss still pauses (plan row 1.182)', () => {
    const known = { ...v4, notDeployFiles: ['docs/tech-stack.yml', 'infra/ci-runner/Dockerfile'] }
    assert.deepEqual(pausingFiles(v4, ['docs/tech-stack.yml', 'infra/ci-runner/Dockerfile']), ['docs/tech-stack.yml', 'infra/ci-runner/Dockerfile'])
    assert.deepEqual(pausingFiles(known, ['docs/tech-stack.yml', 'infra/ci-runner/Dockerfile', 'src/app.ts']), [])
    assert.deepEqual(pausingFiles(known, ['docs/other-stack.yml', 'infra/ci-runner-2/Dockerfile', 'infra/ci-runner/Dockerfile.new']), ['docs/other-stack.yml', 'infra/ci-runner-2/Dockerfile', 'infra/ci-runner/Dockerfile.new'])
    assert.deepEqual(pausingFiles(known, ['api/Dockerfile']), ['api/Dockerfile'])
    // A name without a slash is a file, never a directory: it clears nothing under it (review round 2).
    assert.deepEqual(pausingFiles({ ...v4, notDeployFiles: ['infra', 'infra/ci-runner'] }, ['infra/new/Dockerfile', 'infra/ci-runner/Dockerfile']), ['infra/new/Dockerfile', 'infra/ci-runner/Dockerfile'])
  })

  it('a long name with many separators is matched in linear time (no backtracking blow-up)', () => {
    const long = (head, n) => `${head}${'-a'.repeat(n)}.png`
    const start = Date.now()
    for (const f of [long('compose', 60), long('docker-stack', 60), long('x', 60) + '/compose' + '.a'.repeat(60) + '.png', 'compose' + '-'.repeat(60) + '.png']) assert.equal(isImageOrComposeFile(f), false, f)
    assert.equal(isImageOrComposeFile(`compose${'-a'.repeat(60)}.yml`), true)
    assert.equal(isImageOrComposeFile(`Dockerfile${'-a'.repeat(60)}.x`), true)
    assert.ok(Date.now() - start < 100, `took ${Date.now() - start} ms`)
  })

  it('the pause reason says the list needs an entry for an unlisted file only', () => {
    assert.equal(pauseReason(v4, ['api/Dockerfile']), 'pausedIfChanged')
    assert.match(pauseReason(v4, ['worker/Dockerfile-worker']), /^worker\/Dockerfile-worker not in pausedIfChanged: the list needs an entry, or notDeployFiles if it deploys nothing$/)
    assert.match(pauseReason(v4, ['api/Dockerfile', 'x/Dockerfile']), /^pausedIfChanged; x\/Dockerfile not in pausedIfChanged/)
  })
})

describe('planDeploy on a version-file row', () => {
  const ctx = (file) => ({ tags: async () => TAGS, versionFile: async () => file, mainSha: async () => 'a', headCovers: async () => 'ahead', repoState: {} })
  const row = { release: REL, deployOn: 'merge' }

  it('plans the tag from the file, and refuses before the merge what it cannot plan', async () => {
    assert.equal((await planDeploy(row, { title: 'Fix', body: '' }, ctx('0.22.0.0'))).tag.tag, 'v0.22.0.11')
    assert.deepEqual(await planDeploy(row, { title: 'Fix', body: '' }, ctx('0.21.0.0')), { deploy: false, kind: 'invalid', reason: 'no tag could be planned: site-version.txt (0.21.0.0) is on a lower line than the newest tag v0.22.0.10', key: 'release-file' })
  })

  it('refuses a Release: line: it would state a second version', async () => {
    assert.match((await planDeploy(row, { title: 'Fix', body: 'Release: 0.23.0 A new line.' }, ctx('0.22.0.0'))).reason, /take the `Release:` line out/)
  })
})

describe('tagDeployStatus: how the workflow ended', () => {
  const jobs = (smoke, rollback) => [{ name: 'build-spa', conclusion: 'success' }, { name: 'post-deploy-smoke', conclusion: smoke }, ...(rollback ? [{ name: 'rollback', conclusion: rollback }] : [])]
  it('reads the smoke and the rollback job, and the rollback wins once it ran', () => {
    assert.equal(tagDeployStatus(jobs('success', 'skipped'), REL), 'deployed')
    assert.equal(tagDeployStatus(jobs('success'), REL), 'deployed')
    assert.equal(tagDeployStatus(jobs('failure', 'success'), REL), 'rolled-back')
    assert.equal(tagDeployStatus(jobs('failure', 'failure'), REL), 'rollback-failed')
    assert.equal(tagDeployStatus(jobs('failure', 'cancelled'), REL), 'rollback-failed')
    assert.equal(tagDeployStatus(jobs('success', 'failure'), REL), 'rollback-failed')
    // Staging went red before anything deployed: no smoke, no rollback.
    assert.equal(tagDeployStatus(jobs('skipped', 'skipped'), REL), 'failed-not-rolled-back')
    assert.equal(tagDeployStatus([], REL), 'failed-not-rolled-back')
  })

  // Plan row 1.690. GitHub's own shapes, names and conclusions only. A job that never started has no steps and a null
  // `runner_id`. GitHub also empties `steps` on a run some months old, so an empty list alone proves nothing.
  //   CANCELLED_BEFORE_DEPLOY: the cancel-before-deploy case of bindercurve.com run 51130784386 (the rehearsal behind its
  //     #859), under the release workflow's job names. Release run 30467901782 ended the same way.
  //   CANCELLED_IN_SMOKE: release run 33661741387, from before #859: deployed, then no rollback ever ran.
  const step = (conclusion) => ({ name: 'Set up job', status: 'completed', conclusion })
  const RUNNER = 1000000001
  const job = (name, conclusion, steps, runner_id = RUNNER) => ({ name, status: 'completed', conclusion, runner_id, steps })
  const never = (name) => job(name, 'cancelled', [], null)
  const CANCELLED_BEFORE_DEPLOY = [job('build-spa', 'cancelled', [step('success'), step('cancelled'), step('success')]), never('deploy-canary'), never('post-deploy-smoke'), never('rollback')]
  const CANCELLED_IN_SMOKE = [job('deploy-canary', 'success', [step('success')]), job('post-deploy-smoke', 'cancelled', [step('success')]), never('rollback')]
  const withRollback = (smoke, rollback) => [job('post-deploy-smoke', smoke, [step('success')]), { name: 'rollback', status: 'completed', ...rollback }]

  it('a rollback cancelled before any step ran never started: the smoke job is the answer', () => {
    assert.equal(tagDeployStatus(CANCELLED_BEFORE_DEPLOY, REL), 'failed-not-rolled-back')
    assert.equal(tagDeployStatus(CANCELLED_IN_SMOKE, REL), 'failed-not-rolled-back')
    assert.equal(tagDeployStatus(withRollback('failure', { conclusion: 'cancelled', runner_id: null, steps: [] }), REL), 'failed-not-rolled-back')
    assert.equal(tagDeployStatus(withRollback('success', { conclusion: 'cancelled', runner_id: null, steps: [] }), REL), 'deployed')
  })

  it('the real client hands the steps through, so the two cancels stay apart outside the fakes', async () => {
    const read = (jobs) => createGitHubClient({ token: 't', cache: null, fetchImpl: async () => ({ ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify({ total_count: jobs.length, jobs }) }) }).listRunJobs(SLUG, 91)
    assert.equal(tagDeployStatus(await read(CANCELLED_BEFORE_DEPLOY), REL), 'failed-not-rolled-back')
    assert.equal(tagDeployStatus(await read(withRollback('failure', { conclusion: 'cancelled', runner_id: RUNNER, steps: [step('success'), step('cancelled')] })), REL), 'rollback-failed')
  })

  it('a rollback that ran a step, or whose steps cannot be read, started: cut off is still a failed rollback', () => {
    for (const smoke of ['success', 'failure', 'cancelled', 'skipped']) {
      for (const steps of [[step('success')], [step('success'), step('cancelled')], [step('cancelled')], undefined, null, {}, '', 0]) {
        for (const runner_id of [null, RUNNER]) assert.equal(tagDeployStatus(withRollback(smoke, { conclusion: 'cancelled', runner_id, steps }), REL), 'rollback-failed', `${smoke} ${runner_id} ${JSON.stringify(steps)}`)
      }
      // An old run: the job had a runner and GitHub no longer lists its steps. Or GitHub did not say who ran it.
      for (const runner_id of [RUNNER, undefined, 0, '']) assert.equal(tagDeployStatus(withRollback(smoke, { conclusion: 'cancelled', runner_id, steps: [] }), REL), 'rollback-failed', `${smoke} runner ${runner_id}, no steps`)
      // Only a cancel reads as "never started": any other end with no steps listed is still a rollback that did not pass.
      for (const conclusion of ['failure', 'timed_out', 'startup_failure', 'action_required']) assert.equal(tagDeployStatus(withRollback(smoke, { conclusion, runner_id: null, steps: [] }), REL), 'rollback-failed', `${smoke} ${conclusion}`)
    }
  })

  // Plan row 1.719. A listed job with no conclusion has not ended: the jobs are a newer attempt's than the run read before them.
  const UNENDED = [null, undefined, '', 0, {}]
  it('a listed rollback with no conclusion is not settled, whatever the smoke says', () => {
    for (const conclusion of UNENDED) {
      for (const smoke of ['success', 'failure', 'cancelled', 'skipped', null]) assert.equal(tagDeployStatus(jobs(smoke).concat({ name: 'rollback', conclusion }), REL), 'not-settled', `${JSON.stringify(conclusion)} ${smoke}`)
      assert.equal(tagDeployStatus([{ name: 'rollback', conclusion }], REL), 'not-settled', 'no smoke listed')
    }
  })

  it('the real client hands `run_attempt` through, on the run and on its jobs', async () => {
    const read = (job, after) => {
      const bodyOf = (url) => (url.includes('/jobs') ? { total_count: 1, jobs: [{ name: 'post-deploy-smoke', conclusion: 'success', run_attempt: job }] } : { id: 91, status: 'completed', run_attempt: after })
      const github = createGitHubClient({ token: 't', cache: null, fetchImpl: async (url) => ({ ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify(bodyOf(String(url))) }) })
      return readTagDeploy(github, SLUG, { id: 91, run_attempt: 1 }, REL)
    }
    assert.equal(await read(1, 1), 'deployed')
    assert.equal(await read(2, 1), 'not-settled')
    assert.equal(await read(1, 2), 'not-settled')
  })

  it('a listed smoke with no conclusion is not settled when the smoke is the answer, and a rollback that ended still wins', () => {
    for (const conclusion of UNENDED) {
      const smoke = { name: 'post-deploy-smoke', conclusion }
      assert.equal(tagDeployStatus([smoke], REL), 'not-settled', 'no rollback listed')
      assert.equal(tagDeployStatus([smoke, { name: 'rollback', conclusion: 'skipped' }], REL), 'not-settled')
      assert.equal(tagDeployStatus([smoke, never('rollback')], REL), 'not-settled')
      assert.equal(tagDeployStatus([smoke, { name: 'rollback', conclusion: 'success' }], REL), 'rolled-back')
      assert.equal(tagDeployStatus([smoke, { name: 'rollback', conclusion: 'failure' }], REL), 'rollback-failed')
    }
    // Near miss: another job that has not ended decides nothing.
    assert.equal(tagDeployStatus([...jobs('success', 'skipped'), { name: 'notify', conclusion: null }], REL), 'deployed')
  })
})

describe('config: release.parts 4', () => {
  const config = (repo) => ({ live: false, maxMergesPerPass: 1, stateDir: '~/s', workRoot: '~/w', sourceRoot: '~/src', scripts: { assertChecksStarted: 'a', reviewStatus: 'b', checkClosingKeywords: 'c' }, repos: [repo] })
  const row = (over = {}) => repoEntry({ release: REL, deploy: [], setup: [], envFiles: [], pausedIfChanged: ['db/migrations/'], ...over })
  const problems = (repo) => validateConfig(config(repo)).join('\n')

  it('accepts the row: no deploy steps, pausedIfChanged allowed', () => {
    assert.equal(problems(row()), '')
    assert.equal(problems({ slug: SLUG, dir: 'site', mode: 'merge-only', reason: 'r', claudeReview: false, expectedChecks: ['c'], release: REL, pausedIfChanged: ['db/migrations/'] }), '')
  })

  it('refuses a version-file row with an empty or missing pausedIfChanged list: the unlisted-image-file pause needs the literal list (plan row 1.178)', () => {
    assert.match(problems(row({ pausedIfChanged: [] })), /pausedIfChanged: a version-file row \(release\.parts 4\) needs a non-empty literal list/)
    const missing = { ...row() }
    delete missing.pausedIfChanged
    assert.match(problems(missing), /pausedIfChanged: a version-file row \(release\.parts 4\) needs a non-empty literal list/)
    assert.equal(problems(row({ pausedIfChanged: ['api/Dockerfile'] })), '')
  })

  it('refuses a glob in pausedIfChanged: a pattern is a path or a dir/ prefix, so a glob would match nothing and never pause', () => {
    const mergeOnly = { slug: SLUG, dir: 'site', mode: 'merge-only', reason: 'r', claudeReview: false, expectedChecks: ['c'], release: REL }
    for (const glob of ['infra/docker-compose*.yml', 'infra/**/Dockerfile', 'db/migration?/']) {
      assert.match(problems(row({ pausedIfChanged: ['db/migrations/', glob] })), /pausedIfChanged: "[^"]+" has a \* or \?/, glob)
      assert.match(problems({ ...mergeOnly, pausedIfChanged: [glob] }), /pausedIfChanged: "[^"]+" has a \* or \?/, glob)
    }
    // Near miss: plain paths and prefixes pass, and preserve keeps its git clean -e patterns.
    assert.equal(problems(row({ pausedIfChanged: ['db/migrations/', 'infra/docker-compose.yml', 'infra/api.Dockerfile'], preserve: ['node_modules', '*.cache'] })), '')
    assert.equal(problems({ ...mergeOnly, pausedIfChanged: ['db/migrations/'] }), '')
  })

  it('notDeployFiles: allowed on a version-file row, no globs, no overlap with pausedIfChanged, and only there (plan row 1.182)', () => {
    assert.equal(problems(row({ notDeployFiles: ['docs/tech-stack.yml', 'infra/ci-runner/Dockerfile'] })), '')
    assert.equal(problems({ slug: SLUG, dir: 'site', mode: 'merge-only', reason: 'r', claudeReview: false, expectedChecks: ['c'], release: REL, pausedIfChanged: ['db/migrations/'], notDeployFiles: ['docs/tech-stack.yml'] }), '')
    assert.match(problems(row({ notDeployFiles: ['docs/*.yml'] })), /notDeployFiles: "docs\/\*\.yml" has a \* or \?/)
    assert.match(problems(row({ notDeployFiles: ['db/migrations/'] })), /notDeployFiles: "db\/migrations\/" is also in pausedIfChanged/)
    // A trailing slash is a directory prefix and is refused, so a Dockerfile added under it still pauses (row 1.189).
    assert.match(problems(row({ notDeployFiles: ['infra/ci-runner/'] })), /notDeployFiles: "infra\/ci-runner\/" is a directory prefix: name each non-deploy file exactly/)
    assert.doesNotMatch(problems(row({ notDeployFiles: ['docs/*.yml'] })), /dir\/" prefix/)
    assert.match(problems(row({ notDeployFiles: ['../x'] })), /notDeployFiles: must be an array of relative paths/)
    assert.match(problems(repoEntry({ notDeployFiles: ['docs/tech-stack.yml'] })), /notDeployFiles: only a version-file row/)
    assert.match(problems({ slug: SLUG, dir: 'site', mode: 'merge-only', reason: 'r', claudeReview: false, expectedChecks: ['c'], notDeployFiles: ['a.yml'] }), /unknown key "notDeployFiles"/)
  })

  it('refuses a half-written row, steps of its own, and a three-part row that pauses', () => {
    assert.match(problems(row({ release: { ...REL, workflow: undefined } })), /release\.workflow: required with parts 4/)
    assert.match(problems(row({ release: { ...REL, workflow: '../x.yml' } })), /release\.workflow: must be a workflow file name/)
    assert.match(problems(row({ release: { ...REL, parts: 3 } })), /release\.parts: must be 4/)
    assert.match(problems(row({ release: { tagPrefix: 'v', versionFile: 'site-version.txt' }, deploy: [{ name: 'd', command: ['make'] }] })), /release\.versionFile: only with parts 4[\s\S]*cannot be combined with pausedIfChanged/)
    assert.match(problems(row({ deploy: [{ name: 'd', command: ['make'] }] })), /deploy must be \[\], setup empty/)
    assert.match(problems(row({ rollback: [] })), /setup empty or absent, and rollback absent/)
    assert.match(problems(row({ setup: [{ name: 's', command: ['npm', 'ci'] }] })), /setup empty or absent/)
    assert.match(problems(row({ deployOn: 'release' })), /needs deployOn "merge"/)
    const mergeOnly = { slug: SLUG, dir: 'site', mode: 'merge-only', reason: 'r', claudeReview: false, expectedChecks: ['c'] }
    assert.match(problems({ ...mergeOnly, release: { ...REL, smokeJob: '' } }), /release\.smokeJob: required with parts 4/)
    assert.match(problems({ ...mergeOnly, release: { tagPrefix: 'v' } }), /unknown key "release" \(a merge-only row takes it only with release\.parts 4/)
    assert.match(problems({ ...mergeOnly, pausedIfChanged: ['db/'] }), /unknown key "pausedIfChanged" \(a merge-only row takes it only with release\.parts 4/)
  })
})

describe('a version-file row in a pass', () => {
  const row = (over = {}) => repoEntry({ release: REL, deploy: [], setup: [], envFiles: [], pausedIfChanged: ['db/migrations/'], ...over })
  const start = ({ changed = ['src/app.ts'], pulls = [makePr({ title: 'Fix the binder page' }), makePr({ number: 8, title: 'Second' })], file = '0.22.0.0\n', rows = [row()] } = {}) => {
    const runner = makeRunner({ changed })
    const github = new FakeGitHub({ pulls })
    github.tags = [...TAGS]
    github.versionFile = file
    return scenario({ runner, github, repos: rows })
  }
  const merged = (s) => s.github.writes.filter((w) => w.name === 'mergePull').map((w) => w.n)
  const bodies = (s) => s.github.commentsPosted().map((w) => w.body)
  const tagRun = (over = {}) => ({ id: 91, event: 'push', head_branch: 'v0.22.0.11', path: '.github/workflows/milestone-release.yml', status: 'in_progress', ...over })
  const jobs = (smoke, rollback) => [{ name: 'post-deploy-smoke', conclusion: smoke }, { name: 'rollback', conclusion: rollback }]

  it('merges, pushes the planned tag, runs no step of its own, and holds the repository while the run is out', async () => {
    const s = start()
    await s.run()
    assert.deepEqual(merged(s), [7])
    const ws = s.runner.commandLines('workspace')
    assert.ok(ws.some((l) => l.endsWith('push origin refs/tags/v0.22.0.11')), ws.join('\n'))
    assert.deepEqual([s.runner.ofKind('deploy').length, s.runner.ofKind('rollback').length, s.runner.ofKind('preflight').length], [0, 0, 0])
    assert.deepEqual(s.state().repo(SLUG).tagDeploy, { pr: 7, mergeSha: MERGE, tag: 'v0.22.0.11', pushedAt: '2026-10-09T12:00:00.000Z' })
    assert.equal(s.state().repo(SLUG).lastDeployedSha, undefined)
    assert.match(bodies(s)[0], /tagged v0\.22\.0\.11\. `milestone-release\.yml` deploys the tag/)
    // No run yet, inside the 15 minutes: the second pull request waits.
    s.clock.advance(14)
    await s.run()
    assert.deepEqual(merged(s), [7])
    assert.ok(s.logs.some((l) => /no milestone-release\.yml run for the tag yet; nothing else merges here/.test(l)), s.logs.join('\n'))
    // The run exists and is not finished: still waiting, and its id is on record.
    s.github.workflowRuns = [tagRun({ id: 90, head_branch: 'main' }), tagRun({ id: 92, path: '.github/workflows/other.yml' }), tagRun()]
    s.github.workflowRun = tagRun()
    await s.run()
    assert.deepEqual(merged(s), [7])
    assert.equal(s.state().repo(SLUG).tagDeploy.runId, 91)
  })

  it('deployed: the smoke passed, the commit is recorded as live and the next pull request merges', async () => {
    const s = start()
    await s.run()
    s.github.workflowRuns = [tagRun()]
    s.github.workflowRun = tagRun({ status: 'completed', conclusion: 'success' })
    s.github.runJobs = jobs('success', 'skipped')
    await s.run()
    const rs = s.state().repo(SLUG)
    assert.equal(rs.lastDeployedSha, MERGE)
    assert.equal(rs.blocked, undefined)
    assert.ok(bodies(s).some((b) => /milestone-release\.yml run 91 deployed it: its smoke passed/.test(b)), bodies(s).join('\n'))
    assert.deepEqual(merged(s), [7, 8])
  })

  for (const [status, rollback, said] of [
    ['rolled-back', 'success', /the workflow's rollback passed \(run 91\); the previous build is live/],
    ['rollback-failed', 'failure', /THE WORKFLOW'S ROLLBACK FAILED TOO/],
    ['failed-not-rolled-back', 'skipped', /no passing smoke and no rollback/],
  ]) {
    it(`${status}: blocks and notifies, runs no rollback of its own, and nothing else merges`, async () => {
      const s = start()
      await s.run()
      s.github.workflowRuns = [tagRun()]
      s.github.workflowRun = tagRun({ status: 'completed', conclusion: 'failure' })
      s.github.runJobs = jobs('failure', rollback)
      const notified = s.runner.ofKind('notify').length
      await s.run()
      const rs = s.state().repo(SLUG)
      assert.match(rs.blocked.reason, said)
      assert.equal(rs.blocked.failedSha, MERGE)
      assert.equal(rs.tagDeploy, undefined)
      assert.equal(rs.lastDeployedSha, undefined)
      assert.equal(s.runner.ofKind('notify').length, notified + 1)
      assert.deepEqual([s.runner.ofKind('deploy').length, s.runner.ofKind('rollback').length], [0, 0])
      await s.run()
      assert.deepEqual(merged(s), [7])
    })
  }

  it('a release cancelled before its deploy blocks with "check whether anything was deployed", not a failed rollback (plan row 1.690)', async () => {
    const s = start()
    await s.run()
    s.github.workflowRuns = [tagRun()]
    s.github.workflowRun = tagRun({ status: 'completed', conclusion: 'cancelled' })
    s.github.runJobs = jobs('cancelled', 'cancelled').map((j) => ({ ...j, runner_id: null, steps: [] }))
    await s.run()
    const rs = s.state().repo(SLUG)
    assert.match(rs.blocked.reason, /run 91 for v0\.22\.0\.11 ended with no passing smoke and no rollback; check whether anything was deployed: if its deploy started, the new build may be live, whole or in part/)
    assert.equal(rs.lastDeployedSha, undefined)
    assert.ok(!bodies(s).some((b) => /ROLLBACK FAILED/.test(b)), bodies(s).join('\n'))
    assert.deepEqual(merged(s), [7])
  })

  it('a failure after the tag push began is still watched: the tag may be on GitHub with its workflow running', async () => {
    const runner = makeRunner({ changed: ['src/app.ts'], handle: (cmd) => (cmd.args?.includes('describe') ? { code: 1, stderr: 'fatal: no tag exactly matches' } : undefined) })
    const github = new FakeGitHub({ pulls: [makePr({ title: 'Fix the binder page' }), makePr({ number: 8 })] })
    github.tags = [...TAGS]
    github.versionFile = '0.22.0.0'
    const s = scenario({ runner, github, repos: [row()] })
    await s.run()
    const rs = s.state().repo(SLUG)
    assert.equal(rs.tagDeploy.tag, 'v0.22.0.11')
    assert.equal(rs.blocked, undefined)
    assert.match(bodies(s)[0], /began pushing the tag v0\.22\.0\.11 \(tagging v0\.22\.0\.11 failed/)
    await s.run()
    assert.deepEqual(merged(s), [7])
  })

  it('a dry run with a tag deploy on record reads nothing about it, notifies nobody and changes nothing', async () => {
    const s = start()
    await s.run()
    const before = JSON.stringify(s.state().repo(SLUG))
    // Past the 15 minutes with no run: a live pass would block and notify here.
    s.clock.advance(20)
    const [calls, notified, fetches] = [s.github.calls.length, s.runner.ofKind('notify').length, []]
    const said = (await s.run('dry-run', { fetchImpl: async (url) => (fetches.push(url), { ok: true, status: 200 }) })).map((d) => d.text).join('\n')
    assert.match(said, /a tag deploy is on record \(a dry run does not read its run\); nothing else merges here/)
    assert.deepEqual(s.github.calls.slice(calls).map((c) => c.name).filter((n) => /Workflow|RunJobs|getPull|listOpenPulls/.test(n)), [])
    assert.deepEqual([s.runner.ofKind('notify').length, fetches.length], [notified, 0])
    assert.equal(JSON.stringify(s.state().repo(SLUG)), before)
  })

  it('no run 15 minutes after the tag push: blocks, and says the bot cannot know whether anything was deployed', async () => {
    const s = start()
    await s.run()
    s.clock.advance(15)
    await s.run()
    const reason = s.state().repo(SLUG).blocked.reason
    assert.match(reason, /no milestone-release\.yml run started within 15 minutes of pushing v0\.22\.0\.11/)
    assert.match(reason, /can't tell whether v0\.22\.0\.11 reached GitHub or whether anything was deployed, so check the tag and the site/)
    assert.doesNotMatch(reason, /nothing was deployed/)
    assert.deepEqual(merged(s), [7])
  })

  it('records the planned tag in deployInProgress before the push, and a stop after the push resumes watching that tag', async () => {
    let seen = null
    let sc = null
    const runner = makeRunner({
      changed: ['src/app.ts'],
      handle: (cmd) => {
        if (cmd.args?.includes('push')) seen = JSON.parse(JSON.stringify(sc.state().repo(SLUG).deployInProgress ?? null))
        return undefined
      },
    })
    const github = new FakeGitHub({ pulls: [makePr({ title: 'Fix the binder page' }), makePr({ number: 8 })] })
    github.tags = [...TAGS]
    github.versionFile = '0.22.0.0'
    sc = scenario({ runner, github, repos: [row()] })
    await sc.run()
    assert.equal(seen?.tag, 'v0.22.0.11', 'the tag is on disk when the push starts')
    assert.equal(seen.mergeSha, MERGE)
    // The stop: the record is all a restarted bot finds (the pass died after the push, before tagDeploy was saved).
    const crashed = start()
    const st = crashed.state()
    st.repo(SLUG).deployInProgress = seen
    st.save()
    await crashed.run()
    const rs = crashed.state().repo(SLUG)
    assert.equal(rs.blocked, undefined, 'a recorded tag is watched, not blocked as unknown')
    assert.equal(rs.deployInProgress, undefined)
    assert.deepEqual(Object.keys(rs.tagDeploy).sort(), ['mergeSha', 'pr', 'pushedAt', 'tag'])
    assert.equal(rs.tagDeploy.tag, 'v0.22.0.11')
    assert.deepEqual(merged(crashed), [], 'nothing else merges while the tag is watched')
    // The run exists: it is read like any tag deploy.
    crashed.github.workflowRuns = [tagRun()]
    crashed.github.workflowRun = tagRun({ status: 'completed', conclusion: 'success' })
    crashed.github.runJobs = jobs('success', 'skipped')
    await crashed.run()
    assert.equal(crashed.state().repo(SLUG).lastDeployedSha, MERGE)
    // A stop with no tag on record still blocks, as before.
    const bare = start()
    const bs = bare.state()
    bs.repo(SLUG).deployInProgress = { pr: 7, sha: MERGE, stage: 'deploy', mergeSha: MERGE, startedAt: '2026-10-09T12:00:00.000Z' }
    bs.save()
    await bare.run()
    assert.match(bare.state().repo(SLUG).blocked.reason, /outcome is unknown/)
  })

  it('a run out over 4 hours notifies once, not on every pass, and keeps holding the repository', async () => {
    const s = start()
    await s.run()
    s.github.workflowRuns = [tagRun()]
    s.github.workflowRun = tagRun()
    await s.run()
    const notified = s.runner.ofKind('notify').length
    s.clock.advance(239)
    await s.run()
    assert.equal(s.runner.ofKind('notify').length, notified, 'not yet 4 hours')
    s.clock.advance(2)
    await s.run()
    assert.equal(s.runner.ofKind('notify').length, notified + 1)
    assert.match(s.runner.ofKind('notify').at(-1).args.join(' '), /v0\.22\.0\.11 has been out over 4 hours[\s\S]*ship-bot --unblock site/)
    s.clock.advance(30)
    await s.run()
    await s.run()
    assert.equal(s.runner.ofKind('notify').length, notified + 1, 'once per tag deploy')
    assert.equal(s.state().repo(SLUG).tagDeploy.longNotified, true)
    assert.deepEqual(merged(s), [7])
  })

  it('a recorded tag on a row that names no workflow still blocks as unknown, and a dry run changes nothing', async () => {
    const rec = { pr: 7, sha: MERGE, stage: 'deploy', mergeSha: MERGE, tag: 'v0.22.0.11', startedAt: '2026-10-09T12:00:00.000Z' }
    const seed = (sc) => {
      const st = sc.state()
      st.repo(SLUG).deployInProgress = { ...rec }
      st.save()
    }
    const plain = scenario({ runner: makeRunner({ changed: ['src/app.ts'] }), github: new FakeGitHub({ pulls: [makePr({ number: 9 })] }), repos: [repoEntry()] })
    seed(plain)
    await plain.run()
    assert.match(plain.state().repo(SLUG).blocked.reason, /outcome is unknown/)
    assert.equal(plain.state().repo(SLUG).tagDeploy, undefined)
    // Dry run on the version-file row: says what a live pass would do and writes nothing.
    const dry = start()
    seed(dry)
    const before = JSON.stringify(dry.state().repo(SLUG))
    const said = (await dry.run('dry-run')).map((d) => d.text).join('\n') + dry.logs.join('\n')
    assert.match(said, /stopped around the push of v0\.22\.0\.11 \(#7\); a live run would watch its workflow run/)
    assert.equal(JSON.stringify(dry.state().repo(SLUG)), before)
  })

  it('a stop before the push: the recovered watch finds no run and then blocks with the no-run message', async () => {
    const s = start()
    const st = s.state()
    st.repo(SLUG).deployInProgress = { pr: 7, sha: MERGE, stage: 'deploy', mergeSha: MERGE, tag: 'v0.22.0.11', startedAt: '2026-10-09T12:00:00.000Z' }
    st.save()
    await s.run()
    assert.equal(s.state().repo(SLUG).tagDeploy.tag, 'v0.22.0.11')
    s.clock.advance(14)
    await s.run()
    assert.equal(s.state().repo(SLUG).blocked, undefined, 'inside the grace it only waits')
    s.clock.advance(2)
    await s.run()
    const rs = s.state().repo(SLUG)
    assert.match(rs.blocked.reason, /no milestone-release\.yml run started within 15 minutes of pushing v0\.22\.0\.11; the bot can't tell whether/)
    assert.equal(rs.tagDeploy, undefined)
    assert.deepEqual(merged(s), [])
  })

  it('a run that finished while the bot was away does not raise the 4-hour notice', async () => {
    const s = start()
    await s.run()
    s.github.workflowRuns = [tagRun()]
    s.github.workflowRun = tagRun()
    await s.run()
    const notified = s.runner.ofKind('notify').length
    // The Mac slept 5 hours and the run ended in 20 minutes: the pass settles it and says nothing about a long deploy.
    s.clock.advance(300)
    s.github.workflowRun = tagRun({ status: 'completed', conclusion: 'success' })
    s.github.runJobs = jobs('success', 'skipped')
    await s.run()
    const rs = s.state().repo(SLUG)
    assert.equal(rs.lastDeployedSha, MERGE)
    assert.equal(s.runner.ofKind('notify').filter((n) => /out over 4 hours/.test(n.args.join(' '))).length, 0)
    assert.equal(s.runner.ofKind('notify').length, notified + 1, 'only the deployed notice')
  })

  it('a run that ended after a long sleep right after the merge, with no run id on record yet, raises no 4-hour notice', async () => {
    const s = start()
    await s.run()
    assert.equal(s.state().repo(SLUG).tagDeploy.runId, undefined)
    const notified = s.runner.ofKind('notify').length
    s.clock.advance(300)
    s.github.workflowRuns = [tagRun()]
    s.github.workflowRun = tagRun({ status: 'completed', conclusion: 'success' })
    s.github.runJobs = jobs('success', 'skipped')
    await s.run()
    assert.equal(s.state().repo(SLUG).lastDeployedSha, MERGE)
    assert.equal(s.runner.ofKind('notify').filter((n) => /out over 4 hours/.test(n.args.join(' '))).length, 0)
    assert.equal(s.runner.ofKind('notify').length, notified + 1, 'only the deployed notice')
    // Near miss: the same sleep with the run still going does notify.
    const live = start()
    await live.run()
    live.clock.advance(300)
    live.github.workflowRuns = [tagRun()]
    live.github.workflowRun = tagRun()
    await live.run()
    assert.equal(live.runner.ofKind('notify').filter((n) => /out over 4 hours/.test(n.args.join(' '))).length, 1)
  })

  /** A pass that must wait: the tag deploy stays on record, and nothing is live, blocked or posted. */
  const waits = async (s, label) => {
    const before = bodies(s).length
    await s.run()
    const rs = s.state().repo(SLUG)
    assert.equal(rs.lastDeployedSha, undefined, `${label}: recorded as live`)
    assert.equal(rs.blocked, undefined, `${label}: blocked`)
    assert.equal(rs.tagDeploy?.runId, 91, `${label}: the tag deploy stays on record`)
    assert.equal(bodies(s).length, before, `${label}: posted on the pull request`)
    assert.deepEqual(merged(s), [7], label)
  }
  /** Merged and tagged, its run read as completed, its jobs as given. */
  const ended = async (runJobs, run = {}) => {
    const s = start()
    await s.run()
    s.github.workflowRuns = [tagRun()]
    s.github.workflowRun = tagRun({ status: 'completed', conclusion: 'success', run_attempt: 1, ...run })
    s.github.runJobs = runJobs
    return s
  }

  it('a re-run between the two reads: a rollback with no conclusion yet is a wait, and the next pass settles it (plan row 1.719)', async () => {
    const s = await ended(jobs('success', null))
    const notified = s.runner.ofKind('notify').length
    await waits(s, 'rollback not ended')
    assert.equal(s.runner.ofKind('notify').length, notified, 'a wait inside 4 hours tells nobody')
    assert.ok(s.logs.some((l) => /run 91 .*has not settled.*nothing else merges here/.test(l)), s.logs.join('\n'))
    s.github.runJobs = jobs('failure', 'success')
    await s.run()
    const rs = s.state().repo(SLUG)
    assert.match(rs.blocked.reason, /the workflow's rollback passed \(run 91\)/)
    assert.equal(rs.lastDeployedSha, undefined)
    assert.equal(rs.tagDeploy, undefined)
  })

  it('the same wait with a smoke that did not pass or has not ended, and it settles as deployed once the jobs end', async () => {
    for (const [smoke, rollback] of [['failure', null], ['skipped', null], [null, null], [null, 'skipped']]) {
      const s = await ended(jobs(smoke, rollback))
      await waits(s, `smoke ${smoke}, rollback ${rollback}`)
      s.github.runJobs = jobs('success', 'skipped')
      await s.run()
      assert.equal(s.state().repo(SLUG).lastDeployedSha, MERGE)
      assert.deepEqual(merged(s), [7, 8])
    }
  })

  it('a rollback that waits on another job is not listed at all: the run read again after its jobs shows the re-run', async () => {
    const smokeOnly = [{ name: 'post-deploy-smoke', conclusion: 'success' }]
    for (const [label, list, after] of [
      ['smoke passed, the re-run still going', smokeOnly, { status: 'in_progress', conclusion: null, run_attempt: 2 }],
      ['nothing listed yet, the re-run queued', [], { status: 'queued', conclusion: null, run_attempt: 2 }],
      ['the re-run already ended: these jobs may be either attempt\'s', smokeOnly, { status: 'completed', conclusion: 'failure', run_attempt: 2 }],
      ['the status alone changed', smokeOnly, { status: 'in_progress', conclusion: null }],
      ['the second read has no attempt', smokeOnly, { run_attempt: undefined }],
    ]) {
      const s = await ended(list)
      const listRunJobs = s.github.listRunJobs.bind(s.github)
      s.github.listRunJobs = async (...args) => {
        const read = await listRunJobs(...args)
        s.github.workflowRun = { ...s.github.workflowRun, ...after }
        return read
      }
      await waits(s, label)
    }
    // The jobs name a later attempt while both run reads still say the first.
    await waits(await ended([{ ...smokeOnly[0], run_attempt: 2 }]), 'a job from a later attempt')
    // Near miss: the run unchanged is an answer, with a job kept from an earlier attempt too.
    const kept = await ended([{ ...smokeOnly[0], run_attempt: 1 }], { run_attempt: 2 })
    await kept.run()
    assert.equal(kept.state().repo(SLUG).lastDeployedSha, MERGE)
    const same = await ended(smokeOnly)
    await same.run()
    assert.equal(same.state().repo(SLUG).lastDeployedSha, MERGE)
  })

  it('a completed run whose rollback never ends raises the 4-hour notice once, and so does one whose jobs cannot be read', async () => {
    const long = (s) => s.runner.ofKind('notify').filter((n) => /v0\.22\.0\.11 has been out over 4 hours \(run 91\); if it is stuck, ship-bot --unblock site/.test(n.args.join(' '))).length
    const s = await ended(jobs('success', null))
    await waits(s, 'first pass')
    s.clock.advance(239)
    await waits(s, 'under 4 hours')
    assert.equal(long(s), 0)
    s.clock.advance(2)
    await waits(s, 'past 4 hours')
    assert.equal(long(s), 1)
    s.clock.advance(30)
    await waits(s, 'later')
    assert.equal(long(s), 1, 'once per tag deploy')

    const unread = await ended([])
    unread.github.listRunJobs = async () => {
      throw new Error('GitHub answered 502')
    }
    unread.clock.advance(241)
    await unread.run().catch(() => {})
    assert.equal(long(unread), 0, 'one failed read is not a stuck deploy')
    for (let i = 0; i < 2; i += 1) await unread.run().catch(() => {})
    assert.equal(long(unread), 1)
    assert.equal(unread.state().repo(SLUG).tagDeploy.runId, 91)
    assert.equal(unread.state().repo(SLUG).lastDeployedSha, undefined)
  })

  it('one failed jobs read after a long sleep sends no 4-hour notice, and the next pass settles the release', async () => {
    const s = await ended(jobs('success', 'skipped'))
    const listRunJobs = s.github.listRunJobs.bind(s.github)
    s.github.listRunJobs = async () => {
      throw new Error('GitHub answered 502')
    }
    s.clock.advance(300)
    await s.run().catch(() => {})
    assert.equal(s.state().repo(SLUG).tagDeploy.runId, 91)
    s.github.listRunJobs = listRunJobs
    await s.run()
    assert.equal(s.state().repo(SLUG).lastDeployedSha, MERGE)
    assert.equal(s.runner.ofKind('notify').filter((n) => /out over 4 hours/.test(n.args.join(' '))).length, 0)
  })

  it('failed reads with a good read between them, or a spent quota, are not two failed reads in a row', async () => {
    const s = await ended(jobs('success', null))
    const listRunJobs = s.github.listRunJobs.bind(s.github)
    const failOnce = async (cause) => {
      s.github.listRunJobs = async () => {
        throw cause
      }
      await s.run().catch(() => {})
      s.github.listRunJobs = listRunJobs
    }
    await failOnce(new Error('GitHub answered 502'))
    assert.equal(s.state().repo(SLUG).tagDeploy.readFailed, true)
    await waits(s, 'a good read that is not settled')
    assert.equal(s.state().repo(SLUG).tagDeploy.readFailed, undefined)
    s.clock.advance(300)
    await failOnce(new RateLimitError({ remaining: 0, resetAt: '2026-10-09T17:10:00Z', resource: 'core', status: 403 }))
    assert.equal(s.state().repo(SLUG).tagDeploy.readFailed, undefined, 'a spent quota is no failed read')
    s.clock.advance(30)
    await failOnce(new Error('GitHub answered 502'))
    assert.equal(s.state().repo(SLUG).tagDeploy.readFailed, true)
    s.github.runJobs = jobs('success', 'skipped')
    await s.run()
    assert.equal(s.state().repo(SLUG).lastDeployedSha, MERGE)
    assert.equal(s.runner.ofKind('notify').filter((n) => /out over 4 hours/.test(n.args.join(' '))).length, 0)
  })

  it('a run that reads in progress and then completed but not settled, in one pass past 4 hours, sends one notice', async () => {
    const s = await ended(jobs('success', null))
    const getWorkflowRun = s.github.getWorkflowRun.bind(s.github)
    let reads = 0
    s.github.getWorkflowRun = async (...args) => {
      reads += 1
      return reads === 1 ? tagRun({ run_attempt: 1 }) : getWorkflowRun(...args)
    }
    s.clock.advance(241)
    await waits(s, 'past 4 hours')
    assert.equal(reads, 3)
    assert.equal(s.runner.ofKind('notify').filter((n) => /out over 4 hours/.test(n.args.join(' '))).length, 1)
  })

  it('a tag with no run started 4 hours on is a stuck deploy: the notice says no run started', async () => {
    const s = start()
    await s.run()
    const notified = s.runner.ofKind('notify').length
    s.clock.advance(241)
    await s.run()
    const said = s.runner.ofKind('notify').map((n) => n.args.join(' ')).slice(notified)
    assert.match(said[0], /v0\.22\.0\.11 has been out over 4 hours with no run started; if it is stuck, ship-bot --unblock site/)
    assert.match(s.state().repo(SLUG).blocked.reason, /no milestone-release\.yml run started within 15 minutes/)
  })

  it('the 4-hour notice still fires when the run cannot be read, and when the row lost its workflow', async () => {
    const s = start()
    await s.run()
    s.github.workflowRuns = [tagRun()]
    s.github.workflowRun = tagRun()
    await s.run()
    s.github.getWorkflowRun = async () => {
      throw new Error('GitHub answered 502')
    }
    const notified = s.runner.ofKind('notify').length
    s.clock.advance(241)
    await s.run().catch(() => {})
    assert.equal(s.runner.ofKind('notify').length, notified + 1, 'a run that cannot be read still notifies')
    assert.equal(s.state().repo(SLUG).tagDeploy.longNotified, true)
    // A row that lost release.workflow: nothing reads the run, and the notice still goes out, once.
    const lost = scenario({ runner: makeRunner({ changed: ['src/app.ts'] }), github: new FakeGitHub({ pulls: [makePr({ number: 9 })] }), repos: [repoEntry()] })
    const st = lost.state()
    st.repo(SLUG).tagDeploy = { pr: 7, mergeSha: MERGE, tag: 'v0.22.0.11', pushedAt: '2026-10-09T12:00:00.000Z', runId: 91 }
    st.save()
    lost.clock.advance(241)
    await lost.run()
    assert.equal(lost.runner.ofKind('notify').length, 1)
    assert.ok(lost.logs.some((l) => /no longer names the workflow/.test(l)), lost.logs.join('\n'))
    await lost.run()
    assert.equal(lost.runner.ofKind('notify').length, 1)
  })

  it('pausedIfChanged: merges, pushes no tag, and holds later merges until --unblock --deployed', async () => {
    const s = start({ changed: ['db/migrations/041.sql', 'src/app.ts'] })
    await s.run()
    assert.deepEqual(merged(s), [7])
    assert.equal(s.runner.commandLines('workspace').some((l) => / tag |refs\/tags/.test(l)), false)
    const rs = s.state().repo(SLUG)
    assert.equal(rs.blocked.pausedSha, MERGE)
    assert.equal(rs.tagDeploy, undefined)
    assert.match(bodies(s)[0], /\*\*not deployed\*\*[\s\S]*--unblock site --deployed bbbbbbb/)
    await s.run()
    assert.deepEqual(merged(s), [7])
  })

  it('an unlisted Dockerfile or compose file pauses at merge time too (plan rows 1.175 and 1.178), a listed file pauses as pausedIfChanged and a non-image file adds none', async () => {
    for (const added of ['api/Dockerfile', 'deploy/docker-compose.staging.yml', 'compose.yaml', 'api/Dockerfile-api', 'Dockerfile_prod', 'Containerfile', 'dev.compose.yml', 'docker_compose.yml', 'infra/stack.yml', 'Dockerfile.txt']) {
      const s = start({ changed: [added, 'src/app.ts'] })
      await s.run()
      assert.deepEqual(merged(s), [7], added)
      assert.equal(s.runner.commandLines('workspace').some((l) => / tag |refs\/tags/.test(l)), false, added)
      assert.equal(s.state().repo(SLUG).blocked.pausedSha, MERGE, added)
      assert.match(s.state().repo(SLUG).blocked.reason, new RegExp(added.replace(/[.]/g, '\\.')), added)
      // The text says the list needs an entry, not that the file is "pausedIfChanged" when the list does not name it.
      assert.match(s.state().repo(SLUG).blocked.reason, /not in pausedIfChanged: the list needs an entry/, added)
      assert.match(bodies(s).join('\n'), /not in pausedIfChanged: the list needs an entry/, added)
    }
    // Near misses: docs and source files that only mention one change nothing about the tag. The deploy merged and tagged.
    const ok = start({ changed: ['docs/compose.md', 'src/dockerfile-notes.ts', 'Dockerfile.md', 'src/container.ts', 'composer.yml'] })
    await ok.run()
    assert.equal(ok.state().repo(SLUG).blocked, undefined)
    assert.deepEqual(merged(ok), [7])
    assert.ok(ok.runner.commandLines('workspace').some((l) => l.endsWith('push origin refs/tags/v0.22.0.11')))
    // A Dockerfile the list names pauses through the list itself, not as a missing entry.
    const listed = start({ changed: ['api/Dockerfile', 'src/app.ts'], rows: [row({ pausedIfChanged: ['db/migrations/', 'api/Dockerfile', 'api/Dockerfile-api'] })] })
    await listed.run()
    // A listed file still pauses (it is on the list), and says so as pausedIfChanged, not as a missing entry.
    assert.equal(listed.state().repo(SLUG).blocked.pausedSha, MERGE)
    assert.doesNotMatch(listed.state().repo(SLUG).blocked.reason, /the list needs an entry/)
    assert.match(listed.state().repo(SLUG).blocked.reason, /\(pausedIfChanged\)/)
  })

  it('refuses before the merge when the version file is on a lower line, and blocks when the merge commit\'s file cannot be planned', async () => {
    const low = start({ file: '0.21.0.0' })
    await low.run()
    assert.deepEqual(merged(low), [])
    assert.match(bodies(low)[0], /not merging this: no tag could be planned: site-version\.txt \(0\.21\.0\.0\) is on a lower line/)
    // The test merge read well; the merge commit itself does not.
    const moved = start({ file: (ref) => (ref === MERGE ? '0.21.0.0' : '0.22.0.0') })
    await moved.run()
    assert.deepEqual(merged(moved), [7])
    assert.equal(moved.runner.commandLines('workspace').some((l) => /refs\/tags/.test(l)), false)
    assert.match(moved.state().repo(SLUG).blocked.reason, /did not start: no tag could be planned for the merge commit: .*lower line/)
  })

  it('a dry run prints the planned tag, or "paused", and a merge-only row prints it too', async () => {
    const s = start()
    const said = (await s.run('dry-run')).map((d) => d.text).join('\n')
    assert.match(said, /#7 \(aaaaaaa\): planned tag v0\.22\.0\.11 \("Fix the binder page"\); milestone-release\.yml would deploy it\. Read from this pull request's own files: .* while no deploy is on record/)
    const p = start()
    p.github.files = ['db/migrations/041.sql']
    const paused = (await p.run('dry-run')).map((d) => d.text).join('\n')
    assert.match(paused, /#7 \(aaaaaaa\): paused: would merge and push no tag, because it changes db\/migrations\/041\.sql/)
    assert.doesNotMatch(paused, /planned tag/)
    const u = start()
    u.github.files = ['api/Dockerfile']
    assert.match((await u.run('dry-run')).map((d) => d.text).join('\n'), /paused: would merge and push no tag, because it changes api\/Dockerfile/)
    const github = new FakeGitHub()
    github.tags = [...TAGS]
    github.versionFile = '0.23.0.0'
    const m = scenario({ github, repos: [{ slug: SLUG, dir: 'site', mode: 'merge-only', reason: 'ships by its tag', live: true, claudeReview: false, expectedChecks: ['check / check'], release: REL, pausedIfChanged: ['db/migrations/'] }] })
    assert.match((await m.run('dry-run')).map((d) => d.text).join('\n'), /#7 \(aaaaaaa\): planned tag v0\.23\.0\.0 /)
  })
})
