/**
 * A runner choice that goes hosted because nobody set the variable (plan row 1.488). Each case is one spelling: the
 * ones that must fail, and the near misses that look the same and must pass.
 */
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, describe, it } from 'node:test'
import { fallsBackToHosted, runnerChoices } from '../bin/check-fail-closed.mjs'

const CHECKER = fileURLToPath(new URL('../bin/check-fail-closed.mjs', import.meta.url))
const dirs = []
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }) })

function run(workflow, args) {
  const dir = mkdtempSync(join(tmpdir(), 'failclosed-'))
  dirs.push(dir)
  if (workflow !== null) {
    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true })
    writeFileSync(join(dir, '.github', 'workflows', 'ci.yaml'), workflow)
  }
  return spawnSync(process.execPath, [CHECKER, ...(args ?? ['--root', dir])], { encoding: 'utf8' })
}
const job = (runsOn) => `jobs:\n  test:\n    runs-on: ${runsOn}\n    steps: []\n`
// The form MoonMan's ci.yml carried on 6 October 2026, on five jobs.
const INCIDENT = `\${{ fromJSON(vars.HEAVY_RUNS_ON || '"ubuntu-latest"') }}`

describe('fallsBackToHosted', () => {
  const falls = [
    `fromJSON(vars.HEAVY_RUNS_ON || '"ubuntu-latest"')`,
    `vars.HEAVY_RUNS_ON != '' && fromJSON(vars.HEAVY_RUNS_ON) || 'ubuntu-latest'`,
    `fromJSON(vars.HEAVY_RUNS_ON == '' && '"ubuntu-latest"' || vars.HEAVY_RUNS_ON)`,
    `!vars.HEAVY_RUNS_ON && 'macos-14' || vars.HEAVY_RUNS_ON`,
    `vars.USE_POOL == 'true' && 'pool' || 'ubuntu-latest'`,
    `inputs['runs-on'] || vars.HEAVY_RUNS_ON || 'windows-latest'`,
    `github.event_name == 'push' && vars.HEAVY_RUNS_ON || github.event_name != 'push' && 'pool' || 'ubuntu-latest'`,
    `github.event.inputs.runner || 'ubuntu-24.04-arm'`,
    `VARS.heavy_runs_on || 'Ubuntu-Latest'`,
    `format('{0}', vars.POOL || 'ubuntu-latest')`,
    `inputs.pool == true && 'pool' || 'ubuntu-latest'`,
    `vars.TIER == 0 && 'ubuntu-latest' || 'pool'`,
    `inputs.os || format('ubuntu-{0}', matrix.version)`,
    `contains(vars.RUNNER, 'arm') && vars.RUNNER || 'ubuntu-latest'`,
    `fromJSON(vars.USE_POOL || 'false') && 'pool' || 'ubuntu-latest'`,
  ]
  for (const source of falls) it(`flags: ${source}`, () => assert.equal(fallsBackToHosted(source), true))

  const stands = [
    `fromJSON(vars.HEAVY_RUNS_ON)`,
    `fromJSON(vars.HEAVY_RUNS_ON || 'no pool for this repository - set HEAVY_RUNS_ON')`,
    `format('ubuntu-{0}', vars.VERSION || '24.04')`,
    `vars.HEAVY_RUNS_ON || '["self-hosted","ubuntu-24.04"]'`,
    `github.event.repository.visibility == 'public' && '"ubuntu-latest"' || vars.HEAVY_RUNS_ON`,
    `inputs.hosted == 'true' && 'ubuntu-latest' || vars.HEAVY_RUNS_ON`,
    `fromJSON((contains(vars.HEAVY_RUNS_ON, 'ubuntu-') || contains(vars.HEAVY_RUNS_ON, 'macos-')) && 'hosted runner refused' || vars.HEAVY_RUNS_ON)`,
    `matrix.runner || 'ubuntu-latest'`,
    `inputs.use-hosted == false && 'pool' || 'ubuntu-latest'`,
  ]
  for (const source of stands) it(`passes: ${source}`, () => assert.equal(fallsBackToHosted(source), false))
})

describe('runnerChoices', () => {
  const read = (yaml) => runnerChoices(yaml).map((c) => c.value)

  it('reads a folded block, a list level with its key and a quoted value', () => {
    assert.deepEqual(read('  a:\n    runs-on: >-\n      ${{ vars.A\n      || 1 }}\n    steps: []\n'), ['>- ${{ vars.A || 1 }}'])
    assert.deepEqual(read('    runs-on:\n    - ${{ vars.A }}\n    steps: []\n'), ['- ${{ vars.A }}'])
    assert.deepEqual(read(`    runs-on: '\${{ vars.A || ''x'' }}'\n`), [`'\${{ vars.A || 'x' }}'`])
    assert.deepEqual(read(`    runs-on:\r\n      - '\${{ vars.A || ''x'' }}'\r\n`), [`- '\${{ vars.A || 'x' }}'`])
  })

  it('leaves out comments, a commented-out line and the next key of a list item', () => {
    assert.deepEqual(read('    # runs-on: ${{ vars.A }}\n    runs-on: pool # was ${{ vars.A }}\n'), ['pool'])
    assert.deepEqual(read('    runs-on: "pool" # was ${{ vars.A }}\n'), ['"pool"'])
    assert.deepEqual(read('      - runs-on: pool\n        note: ${{ vars.A }}\n'), ['pool'])
  })
})

describe('check-fail-closed', () => {
  it('fails on the 6 October 2026 line and names the file and line', () => {
    const result = run(job(INCIDENT))
    assert.equal(result.status, 1)
    assert.match(result.stderr, /\.github\/workflows\/ci\.yaml:3 goes to a hosted runner/)
  })

  it('fails on the same line in a CRLF file', () => assert.equal(run(job(INCIDENT).replaceAll('\n', '\r\n')).status, 1))

  it('passes a plain hosted runner, one a condition picks and a self-hosted list', () => {
    const picked = `\${{ github.event.repository.visibility == 'public' && 'ubuntu-latest' || vars.HEAVY_RUNS_ON }}`
    for (const ok of ['ubuntu-latest', picked, `[self-hosted, "\${{ inputs.os || 'ubuntu-22.04' }}"]`]) assert.equal(run(job(ok)).status, 0, ok)
  })

  it('fails closed on an expression it cannot read, no workflows and a wrong argument', () => {
    assert.equal(run(job(`\${{ vars.A || hashFiles('x') || 'ubuntu-latest' }}`)).status, 2)
    assert.equal(run(job(`\${{ vars.A || 'ubuntu-latest' ) }}`)).status, 2)
    assert.equal(run(job(`\${{ contains(vars.A, github.repository) && 'pool' || 'ubuntu-latest' }}`)).status, 2)
    assert.equal(run(job(`\n      group: owner's\n      labels: \${{ vars.X != '' && vars.X || 'ubuntu-latest' }}`)).status, 2)
    assert.equal(run(null).status, 2)
    assert.equal(run(null, ['--rot', '.']).status, 2)
    assert.equal(run(null, ['--root']).status, 2)
  })
})
