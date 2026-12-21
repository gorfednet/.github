// scripts/ci-tool-tests.sh (plan row 1.217): each way it must fail, with the near-miss beside it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const script = new URL('../scripts/ci-tool-tests.sh', import.meta.url).pathname
const example = JSON.parse(readFileSync(new URL('../ship-bot/config.example.json', import.meta.url), 'utf8'))
const workflow = readFileSync(new URL('../.github/workflows/tool-tests.yml', import.meta.url), 'utf8')

/** A suite dir whose tests are `pass` passing, `skip` skipped, `fail` failing. */
function suite({ pass = 0, skip = 0, fail = 0, files = 1 } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tool-tests-')))
  mkdirSync(join(dir, 'test'))
  for (let f = 0; f < files; f++) {
    const body = [`import test from 'node:test'`, `import assert from 'node:assert/strict'`]
    for (let i = 0; i < pass; i++) body.push(`test('p${i}', () => {})`)
    for (let i = 0; i < skip; i++) body.push(`test('s${i}', { skip: 'macOS only' }, () => {})`)
    for (let i = 0; i < fail; i++) body.push(`test('f${i}', () => assert.fail('planted'))`)
    writeFileSync(join(dir, 'test', `t${f}.test.mjs`), body.join('\n'))
  }
  return dir
}
// NODE_TEST_CONTEXT would make the inner `node --test` print no summary, as it does inside this runner.
const env = { ...process.env, NODE_TEST_CONTEXT: undefined }
const run = (dir, floor, skipped) => spawnSync('bash', [script, dir, String(floor), String(skipped)], { encoding: 'utf8', env })

test('passes at exactly the floor and the skip count', () => {
  const r = run(suite({ pass: 5, skip: 2 }), 5, 2)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /5 passed/)
})

test('near-miss: a floor one above the passing count fails', () => {
  const r = run(suite({ pass: 5, skip: 2 }), 6, 2)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /only 5 passed, at least 6 expected/)
})

test('a failing test fails the job (the planted-failure case)', () => {
  const r = run(suite({ pass: 5, fail: 1 }), 1, 0)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /1 tests failed/)
})

test('a skip count that moves either way fails', () => {
  assert.match(run(suite({ pass: 5, skip: 3 }), 5, 2).stderr, /3 skipped, exactly 2 expected/)
  assert.match(run(suite({ pass: 5, skip: 1 }), 5, 2).stderr, /1 skipped, exactly 2 expected/)
})

test('an empty selection fails closed', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tool-tests-')))
  mkdirSync(join(dir, 'test'))
  const r = run(dir, 1, 0)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /No test files match/)
})

test('bad arguments are refused, a floor of 0 included', () => {
  assert.equal(spawnSync('bash', [script, 'x', 'abc', '0'], { encoding: 'utf8', env }).status, 2)
  assert.equal(run(suite({ pass: 5 }), 0, 0).status, 2, 'a floor of 0 proves nothing')
})

test('a todo test fails', () => {
  const dir = suite({ pass: 5 })
  writeFileSync(join(dir, 'test', 'todo.test.mjs'), "import test from 'node:test'\ntest('t', { todo: true }, () => {})\n")
  const r = run(dir, 5, 0)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /1 tests are marked todo/)
})

test('a cancelled test fails', () => {
  const dir = suite({ pass: 5 })
  writeFileSync(join(dir, 'test', 'hang.test.mjs'), "import test from 'node:test'\ntest('h', () => new Promise(() => {}))\n")
  const r = run(dir, 5, 0)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /cancelled|failed/)
})

test('a missing summary fails closed', () => {
  const bin = realpathSync(mkdtempSync(join(tmpdir(), 'tool-tests-bin-')))
  writeFileSync(join(bin, 'node'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(bin, 'node'), 0o755)
  const r = spawnSync('bash', [script, suite({ pass: 5 }), '5', '0'], { encoding: 'utf8', env: { ...env, PATH: `${bin}:${process.env.PATH}` } })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /TAP summary is missing a count/)
})

test('the ship-bot row expects tool-tests (a head whose workflow never starts is blocked) and keeps the trailers gate', () => {
  const job = workflow.match(/^jobs:\n {2}([a-z-]+):/m)[1]
  const row = example.repos.find((r) => r.slug === 'gorfednet/.github')
  assert.ok(row.expectedChecks.includes(job))
  assert.ok(row.expectedChecks.includes('trailers / trailers'))
  const patch = JSON.parse(readFileSync(new URL('../ship-bot/patches/2026-12-11-wall-contract-expected-check.json', import.meta.url), 'utf8'))
  assert.deepEqual(patch.repos['gorfednet/.github'].expectedChecks, row.expectedChecks, 'the newest patch for the row replaces the whole key, so it must equal the example row (the 2026-12-03 patch was the one until row 1.375)')
})

test('the workflow runs both suites, each step with !cancelled(), no paths filter', () => {
  assert.match(workflow, /ci-tool-tests\.sh ship-bot \d+ \d+/)
  assert.match(workflow, /ci-tool-tests\.sh capacity \d+ \d+/)
  const steps = workflow.split('      - name: ').slice(1)
  assert.equal(steps.length, 2)
  for (const s of steps) assert.match(s, /if: \$\{\{ !cancelled\(\) \}\}/)
  assert.doesNotMatch(workflow, /^\s+paths:/m)
})
