/** The weekly schedule for the mutation run (plan row 1.784), with a fake launchctl and a local remote. */
import '../../scripts/lib/tempDir.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const SCRIPT = resolve(fileURLToPath(import.meta.url), '../../mutation/install.sh')

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.org', ...args], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
}

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'mutation-install-'))
  const remote = join(dir, 'remote')
  mkdirSync(join(remote, 'ship-bot/mutation'), { recursive: true })
  writeFileSync(join(remote, 'ship-bot/mutation/nightly.mjs'), '// stub\n')
  git(remote, 'init', '-q', '-b', 'main')
  git(remote, 'add', '.')
  git(remote, 'commit', '-q', '-m', 'stub')
  // `print` answers "loaded" only between a bootstrap and a bootout.
  const launchctl = join(dir, 'launchctl')
  writeFileSync(launchctl, `#!/bin/sh\necho "$@" >> "${dir}/calls"\ncase "$1" in bootstrap) touch "${dir}/loaded";; bootout) rm -f "${dir}/loaded";; print) test -f "${dir}/loaded";; esac\n`)
  chmodSync(launchctl, 0o755)
  const home = join(dir, 'home')
  mkdirSync(home)
  const run = (...args) => spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, LAUNCHCTL: launchctl, MUTATION_REPO_URL: `file://${remote}`, LOAD_WAIT_SECONDS: '0' } })
  return { home, dir, run, plist: join(home, 'Library/LaunchAgents/net.gorfed.ship-bot-mutation.plist') }
}

describe('mutation run schedule', () => {
  it('clones main, writes a weekly job that sends the digest, and loads it, twice over', () => {
    const s = sandbox()
    for (const _ of [1, 2]) {
      const r = s.run()
      assert.equal(r.status, 0, r.stderr)
    }
    const plist = readFileSync(s.plist, 'utf8')
    assert.match(plist, /<key>Weekday<\/key>\s*<integer>6<\/integer>\s*<key>Hour<\/key>\s*<integer>23<\/integer>/)
    assert.match(plist, /\.ship-bot\/mutation\/src\/ship-bot\/mutation\/nightly\.mjs<\/string>\s*<string>--notify<\/string>/)
    assert.ok(existsSync(join(s.home, '.ship-bot/mutation/src/ship-bot/mutation/nightly.mjs')))
    assert.ok(existsSync(join(s.dir, 'loaded')))
  })

  it('--uninstall unloads the job and removes its file', () => {
    const s = sandbox()
    assert.equal(s.run().status, 0)
    assert.equal(s.run('--uninstall').status, 0)
    assert.equal(existsSync(s.plist), false)
    assert.equal(existsSync(join(s.dir, 'loaded')), false)
  })
})
