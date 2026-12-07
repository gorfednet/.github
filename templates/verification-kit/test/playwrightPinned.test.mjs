/**
 * The footer job installs Playwright. A floating install changes under a pull
 * request that touched nothing (rule 5), so the pin is checked. Each near-miss
 * is a workflow the check must fail; the pinned forms must pass.
 */
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, describe, it } from 'node:test'
import { findFloating } from '../lib/playwrightPinned.mjs'

const CHECKER = fileURLToPath(new URL('../bin/check-playwright-pinned.mjs', import.meta.url))
const dirs = []
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }) })

function repo(workflow) {
  const dir = mkdtempSync(join(tmpdir(), 'pwpin-'))
  dirs.push(dir)
  if (workflow !== null) {
    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true })
    writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), workflow)
  }
  return dir
}
const run = (dir) => spawnSync(process.execPath, [CHECKER, '--root', dir], { encoding: 'utf8' })
const step = (command) => `jobs:\n  footer:\n    steps:\n      - run: ${command}\n`

describe('findFloating', () => {
  const floating = [
    'npm install --no-save playwright-core',
    'npm i playwright-core',
    'npm install --no-save --no-package-lock --prefix "$RUNNER_TEMP/pw" playwright-core@latest',
    'npm install playwright-core@^1.64.0',
    'npm install playwright-core@1.64',
    'npm install -D @playwright/test',
    'pnpm add playwright',
    'npx playwright-core@latest install chromium',
    'npm --prefix "$RUNNER_TEMP/pw" install playwright-core',
    '(cd "$RUNNER_TEMP/pw" && npm install --no-save playwright-core)',
    'npm install --no-save playwright-core@$PW_VERSION',
    'npm install --no-save playwright-core@1.50.0-alpha-1',
    'npm exec playwright-core@latest install chromium',
    'npx --package=playwright-core@latest playwright-core install chromium',
    'npm exec --package=playwright@latest -- playwright install chromium',
    'npm install && npm install --no-save playwright-core',
  ]
  for (const command of floating) {
    it(`flags: ${command}`, () => assert.equal(findFloating(step(command)).length, 1))
  }

  const pinned = [
    'npm install --no-save --no-package-lock --prefix "$RUNNER_TEMP/pw" playwright-core@1.64.0',
    'npm install -D @playwright/test@1.64.1',
    'npx playwright install chromium',
    'npx playwright-core install chromium',
    'npm ci',
    'npm install some-playwright-core-helper',
    'npm install # playwright-core',
    'npm install && npx playwright install --with-deps chromium',
    'yarn install && yarn playwright install',
    '(cd "$RUNNER_TEMP/pw" && npm install --no-save playwright-core@1.64.0)',
  ]
  for (const command of pinned) {
    it(`passes: ${command}`, () => assert.equal(findFloating(step(command)).length, 0))
  }

  it('reads a folded scalar as one command', () => {
    const text = 'jobs:\n  footer:\n    steps:\n      - run: >\n          npm install --no-save\n          playwright-core\n'
    assert.equal(findFloating(text).length, 1)
    const pinned = 'jobs:\n  footer:\n    steps:\n      - run: >-\n          npm install --no-save\n          playwright-core@1.64.0\n'
    assert.equal(findFloating(pinned).length, 0)
  })

  it('reads a continued line as one command', () => {
    const text = 'jobs:\n  footer:\n    steps:\n      - run: |\n          npm install --no-save \\\n            playwright-core\n'
    const found = findFloating(text)
    assert.equal(found.length, 1)
    assert.equal(found[0].line, 5)
  })
})

describe('check-playwright-pinned', () => {
  it('fails on the floating install near-miss', () => {
    const result = run(repo(step('npm install --no-save playwright-core')))
    assert.equal(result.status, 1)
    assert.match(result.stderr, /playwright-core \(no version\) is not pinned/)
  })

  it('passes the pinned install', () => {
    const result = run(repo(step('npm install --no-save playwright-core@1.64.0')))
    assert.equal(result.status, 0, result.stderr)
  })

  it('reads an action.yml under .github/actions', () => {
    const dir = repo(null)
    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true })
    writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), step('npm ci'))
    mkdirSync(join(dir, '.github', 'actions', 'setup'), { recursive: true })
    writeFileSync(join(dir, '.github', 'actions', 'setup', 'action.yml'), 'runs:\n  using: composite\n  steps:\n    - run: npm install playwright-core\n      shell: bash\n')
    assert.equal(run(dir).status, 1)
  })

  it('reads a .yaml workflow', () => {
    const dir = repo(null)
    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true })
    writeFileSync(join(dir, '.github', 'workflows', 'ci.yaml'), step('npm install playwright-core'))
    assert.equal(run(dir).status, 1)
  })

  it('refuses an unknown argument and an empty --root', () => {
    const dir = repo(step('npm ci'))
    const call = (...args) => spawnSync(process.execPath, [CHECKER, ...args], { encoding: 'utf8' })
    assert.equal(call('--rot', dir).status, 2)
    assert.equal(call('--root').status, 2)
    assert.equal(call('--root=').status, 2)
    assert.equal(call(`--root=${dir}`).status, 0)
  })

  it('fails closed when there are no workflow files', () => {
    assert.equal(run(repo(null)).status, 2)
  })
})
