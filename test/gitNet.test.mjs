/**
 * scripts/lib/git-net (plan row 1.511) against a local server that accepts the connection and never answers, as two
 * github.com front ends did from 18 Dec 2026 (ops row 1.506). The cases show the bound, the retry, what is not
 * retried, the signals it passes on and the failure it reports. The same file is in gorfednet/ops (test/gitNet.test.mjs)
 * for its copy of the wrapper.
 */
import { strict as assert } from 'node:assert'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
/** git processes still holding a connection to the stall server (git-remote-https names the URL in its arguments). */
const helpers = () => spawnSync('pgrep', ['-f', `127.0.0.1:${server.address().port}/stalled`], { encoding: 'utf8' }).stdout.trim()

/** Start git-net asynchronously (the stall server lives in this process, so a sync spawn would block it). */
function start(args, env = {}, shell = null) {
  const started = Date.now()
  const [cmd, argv] = shell ? [shell, [GIT_NET, ...args]] : [GIT_NET, args]
  const child = spawn(cmd, argv, { env: { ...process.env, GIT_NET_PAUSE: '0', ...env } })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (d) => { stdout += d })
  child.stderr.on('data', (d) => { stderr += d })
  const done = new Promise((ok) => child.on('close', (code, signal) => ok({ code, signal, stdout, stderr, secs: (Date.now() - started) / 1000 })))
  return { child, done }
}
const gitNet = (args, env, shell) => start(args, env, shell).done

/** A fake git first on PATH: exits `code` while its counter is under `failures`, then runs the real git. */
function flakyGit(name, failures, code = 128) {
  const dir = join(work, name)
  mkdirSync(dir, { recursive: true })
  const count = join(dir, 'count')
  writeFileSync(count, '0')
  writeFileSync(join(dir, 'git'), `#!/bin/bash
for a in "$@"; do [ "$a" = config ] && exec '${realGit}' "$@"; done # git-net's core.sshCommand read is not an attempt
n=$(cat '${count}'); echo $((n + 1)) > '${count}'
if [ "$n" -lt ${failures} ]; then echo "simulated failure $((n + 1))" >&2; exit ${code}; fi
exec '${realGit}' "$@"
`)
  chmodSync(join(dir, 'git'), 0o755)
  return { PATH: `${dir}:${process.env.PATH}`, count }
}
const calls = (env) => Number(readFileSync(env.count, 'utf8').trim())

describe('git-net', () => {
  it('shows why it exists: git with lowSpeedLimit set waits on a stalled handshake (a diagnostic, never a failure)', async (t) => {
    // Upstream behaviour, not this repository's: a git or libcurl that starts bounding the handshake is news, not red.
    const child = spawn('git', ['ls-remote', url], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_HTTP_LOW_SPEED_LIMIT: '1000', GIT_HTTP_LOW_SPEED_TIME: '1' },
      detached: true,
      stdio: 'ignore',
    })
    let exited = false
    child.on('exit', () => { exited = true })
    await sleep(3000)
    try { process.kill(-child.pid, 'SIGKILL') } catch { /* already gone */ }
    t.diagnostic(exited ? 'git gave up on its own within 3 s: lowSpeedTime now covers the handshake here' : 'git was still waiting after 3 s, as on 18 Dec 2026')
  })

  it('cuts each stalled attempt at the bound, helpers included, retries, then fails with 124 and says why first', { timeout: 15_000 }, async () => {
    const run = start(['ls-remote', url], { GIT_NET_BOUND: '2', GIT_NET_TRIES: '2' })
    await sleep(1000)
    assert.notEqual(helpers(), '', 'control: during the stall a git process holds the connection, so the check below can see one')
    const r = await run.done
    assert.equal(r.code, 124, r.stderr)
    assert.equal(r.stdout, '')
    assert.ok(r.secs >= 4 && r.secs < 12, `took ${r.secs} s, expected about 4`)
    assert.equal(r.stderr.split('\n')[0], 'git-net: ls-remote gave up after 2 attempt(s), the last stalled past 2s')
    assert.match(r.stderr, /attempt 1 of 2 stalled past 2s/)
    await sleep(300)
    assert.equal(helpers(), '', 'a git process outlived the bound')
  })

  it('runs under macOS bash 3.2 too', { timeout: 15_000, skip: !existsSync('/bin/bash') }, async () => {
    const r = await gitNet(['ls-remote', url], { GIT_NET_BOUND: '1', GIT_NET_TRIES: '1' }, '/bin/bash')
    assert.equal(r.code, 124, r.stderr)
    assert.equal(r.stderr.split('\n')[0], 'git-net: ls-remote gave up after 1 attempt(s), the last stalled past 1s')
  })

  it('passes a TERM on to git and stops: nothing is left holding the connection', { timeout: 15_000 }, async () => {
    const run = start(['ls-remote', url], { GIT_NET_BOUND: '30', GIT_NET_TRIES: '3' })
    await sleep(1000)
    assert.notEqual(helpers(), '')
    run.child.kill('SIGTERM')
    const r = await run.done
    assert.ok(r.secs < 6, `took ${r.secs} s to stop`)
    assert.ok(r.code === 143 || r.signal === 'SIGTERM', `exit ${r.code} ${r.signal}`)
    await sleep(300)
    assert.equal(helpers(), '', 'git outlived the TERM sent to git-net')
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
    assert.equal(calls(env), 3)
  })

  it('does not retry git refusing (an exit under 128: a rejected push, a hook that said no)', async () => {
    const env = flakyGit('refused', 99, 1)
    const r = await gitNet(['-C', work, 'push', 'origin', 'HEAD'], env)
    assert.equal(r.code, 1)
    assert.equal(r.stderr.split('\n')[0], 'git-net: push gave up after 1 attempt(s), the last exited 1 (git refused, so it was not retried): simulated failure 1')
    assert.equal(calls(env), 1)
  })

  it('takes the defaults for values that are not whole numbers, and gives a push 2 attempts', async () => {
    const env = flakyGit('defaults', 99)
    const r = await gitNet(['ls-remote', 'origin'], { ...env, GIT_NET_TRIES: 'many', GIT_NET_BOUND: '-1' })
    assert.match(r.stderr.split('\n')[0], /gave up after 3 attempt\(s\)/)
    const push = flakyGit('push', 99)
    const p = await gitNet(['-C', work, 'push', 'origin', 'HEAD'], push)
    assert.match(p.stderr.split('\n')[0], /^git-net: push gave up after 2 attempt\(s\)/)
  })
})

describe('gitSpawn', () => {
  it('finds the subcommand after global options', () => {
    assert.equal(subcommand(['-C', '/x', '-c', 'a=b', '--no-replace-objects', 'fetch', '-q']), 'fetch')
    assert.equal(subcommand(['-C', 'push', 'status']), 'status')
    assert.equal(subcommand(['--exec-path=/x', 'push']), 'push')
    assert.equal(subcommand(['-q']), '')
  })

  it('leaves a local command on git with its own options', () => {
    const opts = { timeout: 5000 }
    assert.deepEqual(gitSpawn(['-C', '/x', 'rev-parse', 'HEAD'], opts), ['git', ['-C', '/x', 'rev-parse', 'HEAD'], opts])
  })

  it('sends a remote command through git-net with a timeout that covers every attempt and pause', () => {
    const [cmd, args, o] = gitSpawn(['-C', '/x', 'ls-remote', 'origin'], { timeout: 20_000, env: { A: '1', GIT_NET_PAUSE: '30' } }, { bound: 20, tries: 2 })
    assert.equal(cmd, LIB_GIT_NET)
    assert.equal(cmd, GIT_NET)
    assert.deepEqual(args, ['-C', '/x', 'ls-remote', 'origin'])
    assert.deepEqual([o.env.A, o.env.GIT_NET_BOUND, o.env.GIT_NET_TRIES], ['1', '20', '2'])
    assert.ok(o.timeout >= 2 * 20_000 + 45_000, `timeout ${o.timeout} would cut a retry short`)
  })
})
