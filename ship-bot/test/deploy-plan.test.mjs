import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as deployPlan from '../lib/deploy-plan.mjs'

const { planDeploy } = deployPlan

const NOTES = '## Release notes\n\n- The figures page.\n\nLocal gate: gate-run make verify, exit 0, log x\nSmoke: npm run preview, read /\n'
/** Anything the labelled release path once asked GitHub or the state file for throws here: the plan must not read it. */
const ctx = (tags = []) => ({
  tags: async () => tags,
  versionFile: async () => assert.fail('only a version-file row reads the version file'),
  get mainSha() {
    return assert.fail('the plan must not read main')
  },
  get headCovers() {
    return assert.fail('the plan must not compare the head with main')
  },
  get repoState() {
    return assert.fail('the plan must not read the last deploy')
  },
})
const pr = (over = {}) => ({ title: 'Fix the footer', body: 'A fix.', labels: [], ...over })
const labelled = (...names) => names.map((name) => ({ name }))

describe('planDeploy: every merge deploys, and the labelled release path is gone (plan row 1.112)', () => {
  it('the module exports the plan and nothing of the label path', () => {
    assert.deepEqual(Object.keys(deployPlan), ['planDeploy'])
  })

  it('a row with no tag deploys every merge, whatever its labels and whatever its description says', async () => {
    const row = { release: null, deployOn: 'merge' }
    const bodies = ['A fix.', '', NOTES, '## Release notes\n\nJust prose.\n', 'Exemption: outage the site is down', 'Exemption: urgent x\nExemption: security y', `${NOTES}Early release: today\n`]
    for (const body of bodies) {
      for (const labels of [[], labelled('release'), labelled('hotfix'), labelled('Release', 'HOTFIX')]) {
        assert.deepEqual(await planDeploy(row, pr({ body, labels }), ctx()), { deploy: true, kind: 'merge', tag: null }, `${JSON.stringify(labels)}: ${body}`)
      }
    }
  })

  it('a pull request with no body, labels or title still plans on a row with no tag', async () => {
    assert.deepEqual(await planDeploy({ release: null }, {}, ctx()), { deploy: true, kind: 'merge', tag: null })
  })

  it('a tag row plans the same tag with a release label, a hotfix label or none', async () => {
    const row = { release: { tagPrefix: 'v' }, deployOn: 'merge' }
    for (const labels of [[], labelled('release'), labelled('hotfix')]) {
      const auto = await planDeploy(row, pr({ labels, body: `${NOTES}Exemption: outage down\n` }), ctx(['v3.9.6']))
      assert.deepEqual(auto, { deploy: true, kind: 'merge', tag: { kind: 'release', version: '3.9.7', tag: 'v3.9.7', message: 'Fix the footer', auto: true } })
      const line = await planDeploy(row, pr({ labels, body: 'Release: 3.10.0 New figures.' }), ctx(['v3.9.6']))
      assert.deepEqual(line, { deploy: true, kind: 'merge', tag: { kind: 'release', version: '3.10.0', tag: 'v3.10.0', message: 'New figures.' } })
    }
  })

  it('a tag row still refuses a wrong Release line, and a label does not excuse it', async () => {
    const row = { release: { tagPrefix: 'v' }, deployOn: 'merge' }
    for (const labels of [[], labelled('release'), labelled('hotfix')]) {
      const plan = await planDeploy(row, pr({ labels, body: 'Release: 3.9.6 Same as the newest.' }), ctx(['v3.9.6']))
      assert.equal(plan.deploy, false)
      assert.equal(plan.key, 'release-line')
    }
  })
})
