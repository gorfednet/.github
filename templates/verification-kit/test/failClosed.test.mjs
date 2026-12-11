/**
 * check-fail-closed: a runner choice must not fall back when its variable is unset.
 *
 * The failing line is BinderCurve's and MoonMan's, verbatim. The near miss is
 * the shared workflows' own form, which names ubuntu-latest on purpose for a
 * public repository and must stay green.
 */
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, describe, it } from 'node:test'

const CHECKER = fileURLToPath(new URL('../bin/check-fail-closed.mjs', import.meta.url))
const workspaces = []

after(() => {
  for (const dir of workspaces) rmSync(dir, { recursive: true, force: true })
})

function tree(files) {
  const dir = mkdtempSync(join(tmpdir(), 'failclosed-'))
  workspaces.push(dir)
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), body)
  }
  return dir
}

const run = (dir, extra = []) => spawnSync('node', [CHECKER, '--root', dir, ...extra], { encoding: 'utf8' })
const job = (runsOn) => `jobs:\n  build:\n    runs-on: ${runsOn}\n    steps:\n      - run: true\n`

describe('check-fail-closed', () => {
  it('fails on a pool variable that falls back to a hosted runner', () => {
    const dir = tree({
      '.github/workflows/ci.yml': job(`\${{ fromJSON(vars.HEAVY_RUNS_ON || '"ubuntu-latest"') }}`),
    })
    const result = run(dir)
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stderr, /\.github\/workflows\/ci\.yml:3 {2}runs-on: .*HEAVY_RUNS_ON \|\|/)
  })

  it('fails on an input fallback in a .yaml workflow, with an actions directory present', () => {
    const dir = tree({
      '.github/workflows/ci.yaml': job(`\${{ inputs.runner || 'ubuntu-latest' }}`),
      '.github/actions/setup/action.yml': `runs:\n  using: composite\n`,
    })
    assert.equal(run(dir).status, 1)
  })

  it('passes the shared workflows’ form, which picks hosted by condition, not fallback', () => {
    const shared =
      `\${{ fromJSON(github.event.repository.visibility == 'public' && '"ubuntu-latest"' || ` +
      `vars.HEAVY_RUNS_ON == '' && 'no pool for this repository - set HEAVY_RUNS_ON' || ` +
      `inputs.runs-on != '' && inputs.runs-on || vars.HEAVY_RUNS_ON) }}`
    const dir = tree({
      '.github/workflows/ci.yml': job(shared),
      '.github/workflows/plain.yml': job('ubuntu-latest'),
      '.github/workflows/note.yml': `# runs-on: \${{ vars.X || 'ubuntu-latest' }} was the bug\n${job('[self-hosted]')}`,
    })
    const result = run(dir)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /3 workflow file/)
  })

  it('fails on a fallback after a guarded read or a parenthesised one', () => {
    for (const runsOn of [
      `\${{ vars.X && fromJSON(vars.X) || 'ubuntu-latest' }}`,
      `\${{ (vars.X) || 'ubuntu-latest' }}`,
    ]) {
      const dir = tree({ '.github/workflows/ci.yml': job(runsOn) })
      assert.equal(run(dir).status, 1, runsOn)
    }
  })

  it('fails on a fallback in the block form of runs-on', () => {
    const group = tree({
      '.github/workflows/ci.yml':
        "jobs:\n  build:\n    runs-on:\n      group: pool\n      labels: ${{ vars.X || 'ubuntu-latest' }}\n    steps: []\n",
    })
    const result = run(group)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /ci\.yml:3 /)
    const list = tree({
      '.github/workflows/ci.yml': "jobs:\n  build:\n    runs-on:\n      - ${{ vars.X || 'ubuntu-latest' }}\n    steps: []\n",
    })
    assert.equal(run(list).status, 1)
  })

  it('does not read a trailing YAML comment', () => {
    const dir = tree({ '.github/workflows/ci.yml': job("ubuntu-latest # was vars.X || 'x'") })
    assert.equal(run(dir).status, 0)
  })

  it('fails closed on an unreadable entry under the workflows directory', () => {
    const dir = tree({ '.github/workflows/ci.yml': job('ubuntu-latest') })
    symlinkSync(join(dir, 'missing.yml'), join(dir, '.github/workflows/broken.yml'))
    const result = run(dir)
    assert.equal(result.status, 2)
    assert.match(result.stderr, /failure to scan/)
  })

  it('fails closed on a repository with no workflows', () => {
    const dir = tree({ 'README.md': 'nothing here\n' })
    const result = run(dir)
    assert.equal(result.status, 2)
    assert.match(result.stderr, /proved nothing/)
  })

  it('refuses an unknown argument', () => {
    const dir = tree({ '.github/workflows/ci.yml': job('ubuntu-latest') })
    const result = run(dir, ['--strict'])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /unknown argument/)
  })
})
