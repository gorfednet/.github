import '../scripts/lib/tempDir.mjs'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { getDefaultAutoSelectFamilyAttemptTimeout } from 'node:net'
import { heartbeatUrl, ping, pushOffbox } from '../ship-bot/lib/heartbeat.mjs'
import { checkUsage } from '../scripts/lib/usageAlert.mjs'

const tmp = () => mkdtempSync(join(tmpdir(), 'hb-'))
const enrol = (home, file, text) => { mkdirSync(join(home, '.heartbeats'), { recursive: true }); writeFileSync(join(home, '.heartbeats', file), text) }

describe('heartbeat', () => {
  it('gives each address 2 s to connect, not Node\'s 250 ms (hc-ping.com IPv6 failed 10 of 15 pings)', () => {
    assert.ok(getDefaultAutoSelectFamilyAttemptTimeout() >= 2000)
  })
  it('is a no-op when unenrolled', async () => {
    const r = await ping('janitor', { home: tmp(), fetchImpl: () => assert.fail('must not fetch') })
    assert.deepEqual(r, { sent: false, reason: 'unconfigured' })
  })
  it('pings the url, and /fail when not ok', async () => {
    const home = tmp(); enrol(home, 'ship-bot.url', 'https://hc-ping.com/abc\n')
    const seen = []
    const f = async (u) => { seen.push(u); return { ok: true } }
    assert.deepEqual(await ping('ship-bot', { home, fetchImpl: f }), { sent: true })
    await ping('ship-bot', { home, fetchImpl: f, ok: false })
    assert.deepEqual(seen, ['https://hc-ping.com/abc', 'https://hc-ping.com/abc/fail'])
  })
  it('never throws on network failure or http error', async () => {
    const home = tmp(); enrol(home, 'x.url', 'https://hc-ping.com/abc')
    assert.equal((await ping('x', { home, fetchImpl: async () => { throw new TypeError('down') } })).sent, false)
    assert.equal((await ping('x', { home, fetchImpl: async () => ({ ok: false, status: 500 }) })).reason, 'HTTP 500')
  })
  it('rejects a non-https url and a bad name', () => {
    const home = tmp(); enrol(home, 'x.url', 'http://insecure')
    assert.equal(heartbeatUrl('x', { home }), null)
    assert.throws(() => heartbeatUrl('../x', { home }))
  })
  it('offbox push needs a long topic and posts to ntfy.sh', async () => {
    const home = tmp(); enrol(home, 'ntfy-topic', 'short')
    assert.equal((await pushOffbox('t', { home, fetchImpl: () => assert.fail() })).sent, false)
    enrol(home, 'ntfy-topic', 'a-long-secret-topic-1234')
    let url
    assert.equal((await pushOffbox('t', { home, fetchImpl: async (u) => { url = u; return { ok: true } } })).sent, true)
    assert.equal(url, 'https://ntfy.sh/a-long-secret-topic-1234')
  })
  it('a failed ping or push logs an ISO time, the cause code and no secret', async () => {
    const home = tmp(); enrol(home, 'x.url', 'https://hc-ping.com/abc-secret-uuid'); enrol(home, 'ntfy-topic', 'a-long-secret-topic-1234')
    const boom = (secret) => async () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(`connect ETIMEDOUT ${secret}`), { code: 'ETIMEDOUT' }) }) }
    const now = () => new Date('2026-12-20T16:00:00.000Z')
    const lines = []; const log = (l) => lines.push(l)
    const push = await pushOffbox('t', { home, fetchImpl: boom('https://ntfy.sh/a-long-secret-topic-1234'), log, now })
    const ping1 = await ping('x', { home, fetchImpl: boom('https://hc-ping.com/abc-secret-uuid'), log, now })
    for (const r of [push, ping1]) {
      assert.equal(r.sent, false); assert.equal(r.reason, 'TypeError'); assert.equal(r.code, 'ETIMEDOUT'); assert.equal(r.at, '2026-12-20T16:00:00.000Z')
    }
    assert.equal(lines.length, 2)
    assert.match(lines[0], /^2026-12-20T16:00:00\.000Z heartbeat: off-box push failed: TypeError \(cause ETIMEDOUT\): /)
    assert.match(lines[1], /^2026-12-20T16:00:00\.000Z heartbeat: ping x failed: TypeError \(cause ETIMEDOUT\)/)
    for (const l of [...lines, JSON.stringify([push, ping1])]) { assert.ok(!l.includes('a-long-secret-topic-1234')); assert.ok(!l.includes('abc-secret-uuid')) }
  })
  it('a malformed url file, an HTTP error and an empty-message cause still return, stamped, and never throw', async () => {
    const home = tmp(); enrol(home, 'x.url', 'https://hc-ping.com:abc/uuid-1')
    const now = () => new Date('2026-12-20T16:00:00.000Z'); const lines = []; const log = (l) => lines.push(l)
    const bad = await ping('x', { home, fetchImpl: async () => { throw new TypeError('Invalid URL') }, log, now })
    assert.equal(bad.sent, false); assert.equal(bad.at, '2026-12-20T16:00:00.000Z')
    enrol(home, 'ntfy-topic', 'a-long-secret-topic-1234')
    const h = await pushOffbox('t', { home, fetchImpl: async () => ({ ok: false, status: 429 }), log, now })
    assert.deepEqual([h.sent, h.reason, h.at], [false, 'HTTP 429', '2026-12-20T16:00:00.000Z'])
    assert.ok(lines.some((l) => l === '2026-12-20T16:00:00.000Z heartbeat: off-box push failed: HTTP 429'))
    const agg = await ping('x', { home, fetchImpl: async () => { throw Object.assign(new Error('fetch failed'), { cause: Object.assign(new AggregateError([], ''), { code: 'ETIMEDOUT' }) }) }, log, now })
    assert.equal(agg.code, 'ETIMEDOUT'); assert.equal(agg.message, 'fetch failed')
  })
  it('a secret that runs across the 300-character cut is still removed', async () => {
    const home = tmp(); enrol(home, 'ntfy-topic', 'a-long-secret-topic-1234'); const lines = []
    const r = await pushOffbox('t', { home, log: (l) => lines.push(l), fetchImpl: async () => { throw new Error('x'.repeat(280) + ' https://ntfy.sh/a-long-secret-topic-1234') } })
    for (const t of [r.message, lines[0]]) { assert.ok(!t.includes('a-l'), t.slice(-40)); assert.ok(t.length < 400) }
  })
})

describe('usage alerts', () => {
  const setup = (pct) => {
    const d = tmp(); const statePath = join(d, 'state.json'); const memoPath = join(d, 'memo.json')
    const set = (p) => writeFileSync(statePath, JSON.stringify({ usage: { pct: p } }))
    set(pct)
    return { statePath, memoPath, set }
  }
  it('a planted 90% pushes exactly once across repeated runs', async () => {
    const s = setup(90); const sent = []
    const push = async (t) => { sent.push(t); return true }
    for (let i = 0; i < 3; i++) await checkUsage({ ...s, push })
    assert.equal(sent.length, 1)
    assert.match(sent[0], /90%/)
  })
  it('70 then 90 push once each; below 70 resets', async () => {
    const s = setup(72); const sent = []
    const push = async (t) => { sent.push(t); return true }
    await checkUsage({ ...s, push }); await checkUsage({ ...s, push })
    s.set(91); await checkUsage({ ...s, push }); await checkUsage({ ...s, push })
    assert.equal(sent.length, 2)
    s.set(5); await checkUsage({ ...s, push })
    s.set(75); await checkUsage({ ...s, push })
    assert.equal(sent.length, 3)
  })
  it('a failed push retries next run', async () => {
    const s = setup(80); let ok = false; let n = 0
    const push = async () => { n++; return ok }
    assert.equal((await checkUsage({ ...s, push })).action, 'push-failed')
    ok = true
    assert.equal((await checkUsage({ ...s, push })).action, 'pushed')
    await checkUsage({ ...s, push })
    assert.equal(n, 2)
  })
  it('missing, empty or non-numeric usage pushes nothing and leaves the memo alone', async () => {
    const s = setup(92); const sent = []
    const push = async (t) => { sent.push(t); return true }
    await checkUsage({ ...s, push })
    const memo = readFileSync(s.memoPath, 'utf8')
    for (const bad of ['{}', '{"usage":{"pct":null}}', '{"usage":{"pct":""}}', '{"usage":{"pct":"90"}}', 'not json']) {
      writeFileSync(s.statePath, bad)
      assert.equal((await checkUsage({ ...s, push })).action, 'unreadable', bad)
      assert.equal(readFileSync(s.memoPath, 'utf8'), memo, bad)
    }
    s.set(92); await checkUsage({ ...s, push })
    assert.equal(sent.length, 1, 'a null reading in between must not re-arm the 90% push')
  })
})
