import '../../scripts/lib/tempDir.mjs'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { Redactor, parseEnvValues, tail } from '../lib/redact.mjs'
import { guardCommands, run } from '../lib/runner.mjs'
import { StateStore, acquireLock } from '../lib/state.mjs'
import { evaluateChecks, parseReviewStatus } from '../lib/gates.mjs'
import { pagesSecrets, pathMatches, selectSteps } from '../lib/deploy.mjs'

const tmp = () => mkdtempSync(join(tmpdir(), 'ship-bot-support-'))

describe('the Cloudflare Pages secrets', () => {
  it('returns the token without whitespace and every config value, the host with and without its scheme', () => {
    const dir = tmp()
    writeFileSync(join(dir, 'cloudflare-pages.token'), '  pages-token-value-1234\n')
    writeFileSync(join(dir, 'cloudflare-pages.env'), '# config\nCLOUDFLARE_ACCOUNT_ID=0123456789abcdef0123456789abcdef\nPLAUSIBLE_ORIGIN="https://stats.example.test"\n')
    const values = pagesSecrets(dir)
    assert.deepEqual(values, [
      'pages-token-value-1234',
      '0123456789abcdef0123456789abcdef',
      'https://stats.example.test',
      'stats.example.test',
    ])
    const out = new Redactor(values).apply('token pages-token-value-1234 to stats.example.test for 0123456789abcdef0123456789abcdef')
    assert.equal(out, 'token [REDACTED] to [REDACTED] for [REDACTED]')
  })

  it('returns nothing when the files are absent, and survives one it cannot read', () => {
    const dir = tmp()
    assert.deepEqual(pagesSecrets(dir), [])
    mkdirSync(join(dir, 'cloudflare-pages.token'))
    writeFileSync(join(dir, 'cloudflare-pages.env'), 'PLAUSIBLE_ORIGIN=https://stats.example.test\n')
    assert.deepEqual(pagesSecrets(dir), ['https://stats.example.test', 'stats.example.test'])
  })

  it('reads the paths it is given in place of the state directory', () => {
    const dir = tmp()
    writeFileSync(join(dir, 'other.token'), 'another-token-value')
    assert.deepEqual(pagesSecrets(join(dir, 'nowhere'), undefined, { token: join(dir, 'other.token') }), ['another-token-value'])
  })
})

describe('redaction', () => {
  it('masks known secrets, token shapes, auth headers, secret assignments and LAN addresses', () => {
    // Token-shaped strings and private addresses are assembled at run time so
    // this public repository never contains one literally (and no secret
    // scanner mistakes a fixture for a leak).
    const ghp = ['gh', 'p_', 'abcdefghijklmnopqrstuvwxyz0123'].join('')
    const pat = ['github', '_pat_', '11ABCDEFG0123456789_abcdefghij'].join('')
    const stripe = ['sk', '_live_', 'abcdefghijk'].join('')
    const lan = [
      [10, 0, 0, 5],
      [192, 168, 1, 9],
      [172, 20, 1, 1],
    ].map((parts) => parts.join('.'))
    const r = new Redactor(['s3cret-value-123', 'dev'])
    const out = r.apply(
      [
        'value s3cret-value-123 here',
        'user dev stays',
        ghp,
        pat,
        stripe,
        'Authorization: Bearer abc.def',
        'WEB3FORMS_ACCESS_KEY=1234-5678',
        `ssh to ${lan.join(' and ')}`,
        'commit 0123456789abcdef0123456789abcdef01234567 stays',
      ].join('\n'),
    )
    assert.ok(!out.includes('s3cret-value-123'))
    assert.match(out, /user dev stays/, 'values shorter than six characters are not masked')
    for (const leak of [ghp, pat, stripe, 'abc.def', '1234-5678', ...lan]) {
      assert.ok(!out.includes(leak), `${leak} leaked:\n${out}`)
    }
    assert.match(out, /0123456789abcdef0123456789abcdef01234567 stays/, 'commit SHAs are not secrets')
  })

  it('parses dotenv values, with quotes, export and comments', () => {
    assert.deepEqual(parseEnvValues('# c\nA=1\nexport B="two words"\nC=\'x\' \nD=plain # trailing\n\nnot a line'), ['1', 'two words', 'x', 'plain'])
  })

  it('bounds a log tail by lines and characters', () => {
    const text = Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n')
    assert.equal(tail(text, { lines: 3 }), 'line 97\nline 98\nline 99')
    assert.ok(tail('x'.repeat(5000), { chars: 100 }).length <= 101)
  })
})

describe('state and lock', () => {
  it('the lock is exclusive while its holder lives, and released by its holder', () => {
    const path = join(tmp(), 'run.lock')
    const first = acquireLock(path, { pid: process.pid })
    assert.equal(first.ok, true)
    const second = acquireLock(path, { pid: process.pid + 1 })
    assert.equal(second.ok, false)
    assert.match(second.holder, new RegExp(`pid ${process.pid}`))
    first.release()
    assert.equal(existsSync(path), false)
    assert.equal(acquireLock(path).ok, true)
  })

  it('a lock left by a dead process is taken over', () => {
    const path = join(tmp(), 'run.lock')
    writeFileSync(path, JSON.stringify({ pid: 999999, startedAt: 'earlier' }))
    const lock = acquireLock(path, { isAlive: () => false })
    assert.equal(lock.ok, true)
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).pid, process.pid)
  })

  it('refuses a state file it does not understand rather than starting empty', () => {
    const path = join(tmp(), 'state.json')
    writeFileSync(path, '{"something":"else"}')
    assert.throws(() => new StateStore(path).load(), /not a ship-bot state file/)
  })

  it('a dry-run store never writes', () => {
    const path = join(tmp(), 'state.json')
    const store = new StateStore(path, { persist: false }).load()
    store.repo('a/b').blocked = { reason: 'x' }
    store.save()
    assert.equal(existsSync(path), false)
  })
})

describe('command runner', () => {
  it('kills a command that runs past its timeout, children included', async () => {
    const started = Date.now()
    const result = await run({
      cmd: process.execPath,
      args: ['-e', "require('child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 60000)'], {stdio:'inherit'}); setTimeout(()=>{}, 60000)"],
      timeoutMs: 300,
      kind: 'deploy',
    })
    assert.equal(result.timedOut, true)
    assert.equal(result.code, null)
    assert.ok(Date.now() - started < 15000)
  })

  it('a multibyte character split across two chunks comes out whole, on stdout and stderr', async () => {
    // \u00e9 is 0xC3 0xA9: write the halves 50 ms apart so they arrive as separate chunks.
    const script = "const s=(w,b)=>w.write(Buffer.from(b));s(process.stdout,[0x61,0xc3]);s(process.stderr,[0xe2,0x82]);setTimeout(()=>{s(process.stdout,[0xa9,0x62]);s(process.stderr,[0xac])},50)"
    const result = await run({ cmd: process.execPath, args: ['-e', script], kind: 'gate' })
    assert.equal(result.stdout, 'a\u00e9b')
    assert.equal(result.stderr, '\u20ac')
  })

  it('reports a command that cannot start', async () => {
    const result = await run({ cmd: '/nonexistent/ship-bot-test-binary', kind: 'deploy' })
    assert.ok(result.error)
    assert.equal(result.code, null)
  })

  it('the dry-run guard passes gate and auth commands and refuses everything else', async () => {
    const seen = []
    const guarded = guardCommands({ run: async (c) => (seen.push(c.kind), { code: 0 }) })
    await guarded.run({ kind: 'gate', cmd: 'node' })
    await guarded.run({ kind: 'auth', cmd: 'gh' })
    for (const kind of ['workspace', 'setup', 'deploy', 'rollback', 'notify']) {
      await assert.rejects(guarded.run({ kind, cmd: 'x' }))
    }
    assert.deepEqual(seen, ['gate', 'auth'])
  })
})

describe('gate helpers', () => {
  it('parses review-status and fails closed on anything unexpected', () => {
    // The lines review-status.mjs prints (bindercurve.com scripts/review-status.mjs).
    const clean = '#5  clean  Claude reviewed abcdef123: no findings  https://github.com/x/pull/5#c1\n'
    const findings = '#5  findings  Claude reviewed abcdef123: 2 finding(s)\n  Read the inline review comments and triage each on the pull request before merging.\n'
    const notRun = '#5  not-run  no Claude review of abcdef123\n  Comment "claude review" on the pull request and wait for its verdict comment.\n'
    assert.equal(parseReviewStatus({ code: 0, stdout: clean }, 5).state, 'clean')
    assert.equal(parseReviewStatus({ code: 1, stdout: findings }, 5).state, 'findings')
    // Past the round cap a Low-only round prints clean, triage by reply: the bot must still read findings.
    const triage = '#5  clean  Claude reviewed abcdef123 (round 5 of 4): 2 Low finding(s), triage by reply\n'
    assert.equal(parseReviewStatus({ code: 0, stdout: triage }, 5).state, 'findings', 'triage-only is findings to the bot')
    assert.equal(parseReviewStatus({ code: 1, stdout: triage }, 5).state, 'undetermined', 'triage that exited 1')
    assert.equal(parseReviewStatus({ code: 1, stdout: notRun }, 5).state, 'not-run')
    assert.equal(parseReviewStatus({ code: 0, stdout: clean.replace('#5', '#6') }, 5).state, 'undetermined', 'another PR')
    assert.equal(parseReviewStatus({ code: 1, stdout: clean }, 5).state, 'undetermined', 'exit disagrees')
    assert.equal(parseReviewStatus({ code: 0, stdout: notRun }, 5).state, 'undetermined', 'not-run that exited 0')
    assert.equal(parseReviewStatus({ code: 2, stdout: findings }, 5).state, 'undetermined', 'exit 2 is "GitHub could not be read"')
    assert.equal(parseReviewStatus({ code: 0, stdout: clean, timedOut: true }, 5).state, 'undetermined', 'timed out')
    assert.equal(parseReviewStatus({ code: 0, stdout: '' }, 5).state, 'undetermined')
    assert.equal(parseReviewStatus({ code: 1, stdout: '#5  undetermined  x\n' }, 5).state, 'undetermined', 'a state review-status never prints')
  })

  it('an expected check satisfied only by a commit status still counts', () => {
    const blocks = evaluateChecks({ runs: [], statuses: [{ context: 'ci/build', state: 'success' }], expectedChecks: ['ci/build'], graceOver: true })
    assert.deepEqual(blocks, [])
  })

  it('a check whose workflow cannot re-run on the label does not wait for a post-label run (row 1.187)', () => {
    const label = '2026-12-01T12:00:00Z'
    const run = (name, started_at) => ({ name, status: 'completed', conclusion: 'success', started_at, id: 1 })
    const base = { statuses: [], graceOver: true, requireAfterLabel: true, labeledAt: label }
    // The stuck case: trailers ran before the label and never again.
    assert.deepEqual(evaluateChecks({ ...base, runs: [run('trailers / trailers', '2026-12-01T11:00:00Z')], expectedChecks: ['trailers / trailers'] }), [])
    // A failed one still fails.
    const red = { ...run('trailers / trailers', '2026-12-01T11:00:00Z'), conclusion: 'failure' }
    assert.ok(evaluateChecks({ ...base, runs: [red], expectedChecks: ['trailers / trailers'] }).some((b) => b.kind === 'fail'))
    // Near miss: any other check from before the label still waits.
    const blocks = evaluateChecks({ ...base, runs: [run('test', '2026-12-01T11:00:00Z')], expectedChecks: ['test'] })
    assert.equal(blocks[0].key, 'checks-before-label')
  })

  it('unreadable check data is not a pass', () => {
    assert.equal(evaluateChecks({ runs: undefined, statuses: [], expectedChecks: ['x'], graceOver: true }).length, 1)
  })

  it('path patterns: a trailing slash is a directory prefix, otherwise an exact path or directory', () => {
    assert.equal(pathMatches('server/a.ts', 'server/'), true)
    assert.equal(pathMatches('serverless.md', 'server/'), false)
    assert.equal(pathMatches('scripts/deploy-api.sh', 'scripts/deploy-api.sh'), true)
    assert.equal(pathMatches('public/x.png', 'public'), true)
    assert.equal(pathMatches('publication.md', 'public'), false)
    assert.deepEqual(
      selectSteps([{ name: 'a', onlyIfChanged: ['infra/'] }, { name: 'b' }], ['src/x']).map((s) => s.name),
      ['b'],
    )
  })
})

describe('branch protection plan', () => {
  it('protects every repo that is not off, with its expectedChecks, not strict, no reviews, admins free', async () => {
    const { protectionPlan } = await import('../lib/protection.mjs')
    const { normalizeConfig } = await import('../lib/config.mjs')
    const raw = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'))
    const plan = protectionPlan(normalizeConfig(raw, { home: tmpdir() }))
    const slugs = plan.map((p) => p.slug)
    assert.ok(!slugs.includes('gorfednet/TowIt') && !slugs.includes('gorfednet/wychwood'))
    assert.equal(slugs.length, 22)
    assert.deepEqual(plan.find((p) => p.slug === 'gorfednet/ops').body.required_status_checks, { strict: false, contexts: ['test', 'trailers / trailers', 'wall-contract', 'root-suite'] })
    const moon = plan.find((p) => p.slug === 'gorfednet/MoonMan').body
    assert.deepEqual(moon, {
      required_status_checks: { strict: false, contexts: ['quality', 'test', 'server', 'build', 'e2e', 'e2e-webkit', 'visual'] },
      enforce_admins: false,
      required_pull_request_reviews: null,
      restrictions: null,
      allow_force_pushes: false,
      allow_deletions: false,
    })
  })

  it('an unmatched --repo, or only "off" repos, is an error rather than an empty run', async () => {
    const { protectionPlan } = await import('../lib/protection.mjs')
    const { normalizeConfig } = await import('../lib/config.mjs')
    const raw = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'))
    const config = normalizeConfig(raw, { home: tmpdir() })
    assert.throws(() => protectionPlan(config, ['nope']), /no configured repository/)
    assert.throws(() => protectionPlan(config, ['TowIt']), /no repositories to protect/)
  })
})

describe('log rotation', () => {
  it('moves a log over the limit to .1, replacing an older .1', async () => {
    const { rotateLog } = await import('../lib/logs.mjs')
    const dir = tmp()
    const log = join(dir, 'ship-bot.log')
    writeFileSync(log, Buffer.alloc(101, 'x'))
    writeFileSync(`${log}.1`, 'older')
    assert.equal(rotateLog(log, 100), true)
    assert.equal(existsSync(log), false)
    assert.equal(readFileSync(`${log}.1`, 'utf8').length, 101)
  })

  it('leaves a log at or under the limit alone, and a missing log is not an error', async () => {
    const { rotateLog, MAX_LOG_BYTES } = await import('../lib/logs.mjs')
    const dir = tmp()
    const log = join(dir, 'ship-bot.log')
    writeFileSync(log, Buffer.alloc(100, 'x'))
    assert.equal(rotateLog(log, 100), false)
    assert.equal(readFileSync(log, 'utf8').length, 100)
    assert.equal(rotateLog(join(dir, 'missing.log')), false)
    assert.equal(MAX_LOG_BYTES, 5 * 1024 * 1024)
  })
})
