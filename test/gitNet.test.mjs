/**
 * scripts/lib/git-net (plan row 1.511) against a local server that accepts the connection and never answers, as two
 * github.com front ends did from 18 Dec 2026 (ops row 1.506). The first case shows why the wrapper exists: git with
 * http.lowSpeedLimit/lowSpeedTime set still waits on a stalled TLS handshake. The rest show the bound, the retry and
 * the failure it reports. The same file is in gorfednet/ops (test/gitNet.test.mjs) for its copy of the wrapper.
 */
import { strict as assert } from 'node:assert'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { GIT_NET as LIB_GIT_NET, gitSpawn, subcommand } from '../scripts/lib/gitNet.mjs'

const GIT_NET = resolve(import.meta.dirname, '../scripts/lib/git-net')
const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
const work = mkdtempSync(join(tmpdir(), 'git-net-test-'))
const held = []
let server
let url

before(async () => {
  server = net.createServer((s) => { held.push(s); s.on('error', () => {}) })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  url = `https://127.0.0.1:${server.address().port}/stalled.git`
})
after(() => {
  for (const s of held) s.destroy()
  server?.close()
  rmSync(work, { recursive: true, force: true })
})

/** Run git-net asynchronously (the stall server lives in this process, so a sync spawn would block it). */
function gitNet(args, env = {}) {
  return new Promise((done) => {
    const started = Date.now()
    const child = spawn(GIT_NET, args, { env: { ...process.env, GIT_NET_PAUSE: '0', ...env } })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    child.on('close', (code) => done({ code, stdout, stderr, secs: (Date.now() - started) / 1000 }))
  })
}

/** A fake git first on PATH: fails (exit 128) while the counter file is under `failures`, then runs the real git. */
function flakyGit(name, failures) {
  const dir = join(work, name)
  spawnSync('mkdir', ['-p', dir])
  const count = join(dir, 'count')
  writeFileSync(count, '0')
  writeFileSync(join(dir, 'git'), `#!/bin/bash
n=$(cat '${count}'); echo $((n + 1)) > '${count}'
if [ "$n" -lt ${failures} ]; then echo "simulated failure $((n + 1))" >&2; exit 128; fi
exec '${realGit}' "$@"
`)
  chmodSync(join(dir, 'git'), 0o755)
  return { PATH: `${dir}:${process.env.PATH}`, count }
}

describe('git-net', () => {
  it('needs a wall-clock bound: git with lowSpeedLimit set still waits on a stalled handshake', async () => {
    const child = spawn('git', ['ls-remote', url], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_HTTP_LOW_SPEED_LIMIT: '1000', GIT_HTTP_LOW_SPEED_TIME: '1' },
      detached: true,
      stdio: 'ignore',
    })
    let exited = false
    child.on('exit', () => { exited = true })
    await new Promise((done) => setTimeout(done, 4000))
    try { process.kill(-child.pid, 'SIGKILL') } catch { /* already gone */ }
    assert.equal(exited, false, 'git gave up on its own within 4 s, so lowSpeedTime does cover the handshake here')
  })

  it('cuts each stalled attempt at the bound, retries, then fails with 124 and says why first', { timeout: 15_000 }, async () => {
    const r = await gitNet(['ls-remote', url], { GIT_NET_BOUND: '2', GIT_NET_TRIES: '2' })
    assert.equal(r.code, 124, r.stderr)
    assert.equal(r.stdout, '')
    assert.ok(r.secs >= 4 && r.secs < 10, `took ${r.secs} s, expected about 4`)
    const lines = r.stderr.split('\n')
    assert.equal(lines[0], 'git-net: ls-remote gave up after 2 attempt(s), the last stalled past 2s')
    assert.match(r.stderr, /attempt 1 of 2 stalled past 2s/)
    assert.match(r.stderr, /attempt 2 of 2 stalled past 2s/)
    // The whole process group went: no git-remote-https is left holding the stalled connection.
    await new Promise((done) => setTimeout(done, 300))
    const left = spawnSync('pgrep', ['-f', `remote-https.*${server.address().port}`], { encoding: 'utf8' }).stdout.trim()
    assert.equal(left, '', `helpers left running: ${left}`)
  })

  it('passes on a retry, prints only that attempt\'s stdout and keeps a trace of the failure', async () => {
    const env = flakyGit('once', 1)
    const r = await gitNet(['--version'], env)
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /^git version /)
    assert.doesNotMatch(r.stdout, /simulated/)
    assert.match(r.stderr, /^git-net: git: attempt 1 of 3 exited 128: simulated failure 1$/m)
  })

  it('fails closed after the last attempt with git\'s own exit code and error', async () => {
    const env = flakyGit('always', 99)
    const r = await gitNet(['-C', work, 'fetch', '-q', 'origin'], { ...env, GIT_NET_TRIES: '3' })
    assert.equal(r.code, 128)
    assert.equal(r.stderr.split('\n')[0], 'git-net: fetch gave up after 3 attempt(s), the last exited 128: simulated failure 3')
    assert.equal(spawnSync('cat', [env.count], { encoding: 'utf8' }).stdout.trim(), '3')
  })

  it('takes the defaults for values that are not whole numbers', async () => {
    const env = flakyGit('defaults', 99)
    const r = await gitNet(['ls-remote', 'origin'], { ...env, GIT_NET_TRIES: 'many', GIT_NET_BOUND: '-1' })
    assert.equal(r.code, 128)
    assert.match(r.stderr.split('\n')[0], /gave up after 3 attempt\(s\)/)
  })

  it('gives a push 2 attempts by default: its pre-push hooks run again on each', async () => {
    const env = flakyGit('push', 99)
    const r = await gitNet(['-C', work, 'push', 'origin', 'HEAD'], env)
    assert.equal(r.code, 128)
    assert.match(r.stderr.split('\n')[0], /^git-net: push gave up after 2 attempt\(s\)/)
  })
})

describe('gitSpawn', () => {
  it('finds the subcommand after global options', () => {
    assert.equal(subcommand(['-C', '/x', '-c', 'a=b', '--no-replace-objects', 'fetch', '-q']), 'fetch')
    assert.equal(subcommand(['-C', 'push', 'status']), 'status')
    assert.equal(subcommand(['-q']), '')
  })

  it('leaves a local command on git with its own options', () => {
    const opts = { timeout: 5000 }
    assert.deepEqual(gitSpawn(['-C', '/x', 'rev-parse', 'HEAD'], opts), ['git', ['-C', '/x', 'rev-parse', 'HEAD'], opts])
  })

  it('sends a remote command through git-net with a timeout that covers every attempt', () => {
    const [cmd, args, o] = gitSpawn(['-C', '/x', 'ls-remote', 'origin'], { timeout: 20_000, env: { A: '1' } }, { bound: 20, tries: 2 })
    assert.equal(cmd, LIB_GIT_NET)
    assert.equal(cmd, GIT_NET)
    assert.deepEqual(args, ['-C', '/x', 'ls-remote', 'origin'])
    assert.deepEqual([o.env.A, o.env.GIT_NET_BOUND, o.env.GIT_NET_TRIES], ['1', '20', '2'])
    assert.ok(o.timeout >= 2 * 20_000 + 2 * 7_500, `timeout ${o.timeout} would cut a retry short`)
  })
})
