/**
 * Hosted Actions spend meter (replan row N6), as a library: the reading from the billing report, the projection,
 * the unknown (never zero) rule, the 70%, 90% and 100% memo, and the alert, then the private job that runs it. It is wired
 * to nothing public: the last describe pins that. All values are made up for the tests.
 */
import '../scripts/lib/tempDir.mjs'
import { strict as assert } from 'node:assert'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { BLIND_AFTER_MS, GH_TIMEOUT_MS, alertText, applyAlert, billingEnv, blindText, ghJson, loadCap, meterFromReport, readFailure, readMemo, readMeter, withMemo } from '../scripts/lib/actionsSpend.mjs'
import { MEMO_FILES, OFFBOX, makePush, readCopies, run, testAlert } from '../scripts/actions-spend-meter.mjs'
import { COPIES, NODE_RECORDS } from '../scripts/lib/installed-tools.mjs'
import { digest, render } from '../scripts/write-status-md.mjs'

const fixture = JSON.parse(readFileSync(new URL('./fixtures/status.fixture.json', import.meta.url), 'utf8'))

const row = (over = {}) => {
  const r = { date: '2026-11-05', product: 'Actions', sku: 'Actions Linux', quantity: 100, unitType: 'minutes', pricePerUnit: 0.008, discountAmount: 0, netAmount: 0.8, repositoryName: 'owner/repo', ...over }
  // Gross is what was used before the included minutes: net plus the discount, unless a test sets it.
  return { grossAmount: r.netAmount + r.discountAmount, ...r }
}
// Day 15 of a 30-day month at noon UTC: 14.5 days elapsed.
const NOW = new Date('2026-11-15T12:00:00Z')
// A made-up cap for the tests: percent of it equals dollars.
const CAP = 100
/** A report whose Actions net dollars total `net`, split over two rows so summing is exercised. */
const report = (net, extra = []) => ({ usageItems: [row({ quantity: 6000, netAmount: net / 2 }), row({ sku: 'Actions Linux 4-core', quantity: 1500, netAmount: net / 2 }), ...extra] })
const meter = (net, extra) => meterFromReport(report(net, extra), { now: NOW, cap: CAP })
/** The memo file an earlier run wrote. */
const memo = (fired, month = '2026-11') => ({ month, fired })

describe('the cap', () => {
  it('comes from a private file the caller names, with no default in this repository', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cap-'))
    const file = join(dir, 'cap.json')
    writeFileSync(file, '{"capUsd": 80}')
    assert.equal(loadCap(file), 80)
    for (const bad of ['{}', '{"capUsd": 0}', '{"capUsd": "80"}', '{"capUsd": -3}', 'nope']) {
      writeFileSync(file, bad)
      assert.throws(() => loadCap(file), bad)
    }
    assert.throws(() => loadCap(join(dir, 'missing.json')))
  })
})

describe('meterFromReport', () => {
  it('sums net dollars and hosted minutes, and projects the run rate to month end', () => {
    const m = meter(29)
    assert.equal(m.month, '2026-11')
    assert.equal(m.minutes, 7500)
    assert.equal(m.spendUsd, 29)
    assert.equal(m.usedPct, 29)
    // 29 over 14.5 elapsed days, times 30 days.
    assert.equal(m.projectedUsd, 60)
    assert.equal(m.projectedPct, 60)
    assert.equal(m.unknown, undefined)
  })
  it('projects the gross run rate, so usage the included minutes cover still moves it (review round 1)', () => {
    // Day 15 of 30, 14.5 days elapsed. 20 dollars of usage, all covered by the allowance: net 0, but the projection is not 0.
    const covered = meterFromReport({ usageItems: [row({ quantity: 2500, netAmount: 0, discountAmount: 20 })] }, { now: NOW, cap: CAP })
    assert.equal(covered.spendUsd, 0)
    assert.equal(covered.usedPct, 0)
    assert.ok(covered.projectedUsd > 0, 'an early overflow must show in the projection')
    // 20 gross over 14.5 days, times 30, less the 20 already discounted.
    assert.equal(covered.projectedUsd, 21.38)
    // A steady 1.6 a day with a 24 allowance, read at the start of day 20: gross 32, discount 24, billed 8. Truth at month end: 48 - 24 = 24.
    const later = meterFromReport({ usageItems: [row({ quantity: 4000, netAmount: 8, discountAmount: 24 })] }, { now: new Date('2026-11-20T00:00:00Z'), cap: CAP })
    assert.equal(later.spendUsd, 8)
    assert.equal(later.projectedUsd, 26.53) // 19 elapsed days at 00:00 on day 20: 32 / 19 * 30 - 24
    assert.ok(later.projectedUsd >= 24, 'leans high: not under the true month-end bill')
  })
  it('a late spike counts: the last 7 days set the rate for the days left (review round 3)', () => {
    // Start of day 28, 27 days elapsed, 3 left. 1 a day for days 1 to 24, then 40, 20 and 20: gross 104, no allowance left.
    const days = [...Array.from({ length: 24 }, (_, i) => [i + 1, 1]), [25, 40], [26, 20], [27, 20]]
    const usageItems = days.map(([d, g]) => row({ date: `2026-11-${String(d).padStart(2, '0')}`, quantity: g * 100, netAmount: g }))
    const m = meterFromReport({ usageItems }, { now: new Date('2026-11-28T00:00:00Z'), cap: CAP })
    assert.equal(m.spendUsd, 104)
    // The month average (104 / 27 = 3.85 a day) would project 104 + 3 * 3.85 = 115.6. The last 7 days (1 + 1 + 1 + 1 + 40 + 20 + 20 = 84 over 7 days = 12 a day) give 104 + 36 = 140.
    assert.equal(m.projectedUsd, 140)
  })
  it('a report whose net is above its gross never projects below what is already billed', () => {
    const m = meterFromReport({ usageItems: [row({ netAmount: 40, grossAmount: 10, discountAmount: 0 })] }, { now: NOW, cap: CAP })
    assert.equal(m.spendUsd, 40)
    assert.ok(m.projectedUsd >= 40, `${m.projectedUsd} is below the 40 already billed`)
  })
  it('a row with no usable date still counts in the month, just not in the last 7 days', () => {
    const m = meterFromReport({ usageItems: [row({ date: undefined, netAmount: 30 }), row({ date: 'soon', netAmount: 0 })] }, { now: NOW, cap: CAP })
    assert.equal(m.spendUsd, 30)
    assert.equal(m.projectedUsd, 62.07)
  })
  it('never projects below what is already billed, whatever the allowance (property, not a clamp)', () => {
    for (const [net, discount, gross, now] of [[50, 500, undefined, '2026-11-29'], [0, 30, undefined, '2026-11-02'], [10, 0, undefined, '2026-11-30'], [80, 24, undefined, '2026-11-10'], [0, 0, 5, '2026-11-15']]) {
      const m = meterFromReport({ usageItems: [row({ netAmount: net, discountAmount: discount, ...(gross === undefined ? {} : { grossAmount: gross }) })] }, { now: new Date(`${now}T12:00:00Z`), cap: CAP })
      assert.ok(m.projectedUsd >= m.spendUsd, `${net}/${discount}/${now}: ${m.projectedUsd} < ${m.spendUsd}`)
    }
  })
  it('leaves other products, self-hosted minutes and non-minute units out of the minutes', () => {
    const m = meter(10, [
      row({ product: 'Packages', quantity: 999, netAmount: 5 }),
      row({ sku: 'Actions self-hosted', quantity: 4000, netAmount: 0 }),
      row({ sku: 'Actions storage', quantity: 12, unitType: 'gigabyte-hours', netAmount: 0 }),
    ])
    assert.equal(m.minutes, 7500, 'only hosted minutes')
    assert.equal(m.spendUsd, 10, 'another product is not Actions spend; storage counts toward Actions dollars')
  })
  it('counts every Actions dollar toward the cap, storage included', () => {
    assert.equal(meter(10, [row({ sku: 'Actions storage', quantity: 12, unitType: 'gigabyte-hours', netAmount: 2.5 })]).spendUsd, 12.5)
  })
  it('counts the first day as a whole day, so the first hours do not project a month from a sliver', () => {
    const m = meterFromReport(report(1), { now: new Date('2026-11-01T01:00:00Z'), cap: CAP })
    assert.equal(m.projectedUsd, 30)
  })
  it('an empty report in the first day of a month is "not reported yet": unknown, never 0, and not a broken read (review round 2)', () => {
    const first = meterFromReport({ usageItems: [] }, { now: new Date('2026-12-01T00:30:00Z'), cap: CAP })
    assert.match(first.unknown, /no usage has been reported yet/)
    assert.equal(first.early, true)
    assert.equal('spendUsd' in first, false)
    // A day later an empty report is a broken read again.
    const later = meterFromReport({ usageItems: [] }, { now: new Date('2026-12-02T00:30:00Z'), cap: CAP })
    assert.match(later.unknown, /no Actions rows/)
    assert.equal('early' in later, false)
    // A malformed report is never excused as early.
    assert.equal('early' in meterFromReport({}, { now: new Date('2026-12-01T00:30:00Z'), cap: CAP }), false)
  })
  it('is unknown, never 0, when the report cannot be trusted', () => {
    const bad = [
      [null, 'no usageItems'],
      [{}, 'no usageItems'],
      [{ usageItems: 'x' }, 'no usageItems'],
      [{ usageItems: [] }, 'no Actions rows'],
      [{ usageItems: [row({ product: 'Packages' })] }, 'no Actions rows'],
      [{ usageItems: [row({ netAmount: undefined })] }, 'netAmount'],
      [{ usageItems: [row({ netAmount: '3' })] }, 'netAmount'],
      [{ usageItems: [row({ netAmount: NaN })] }, 'netAmount'],
      [{ usageItems: [row({ netAmount: -1 })] }, 'netAmount'],
      [{ usageItems: [row({ quantity: null })] }, 'minutes'],
      [{ usageItems: [row({ grossAmount: undefined, discountAmount: undefined })].map(({ grossAmount, discountAmount, ...r }) => r) }, 'grossAmount'],
      [{ usageItems: [row({ discountAmount: '1' })] }, 'discountAmount'],
      [{ usageItems: [row({ grossAmount: NaN })] }, 'grossAmount'],
    ]
    for (const [input, why] of bad) {
      const m = meterFromReport(input, { now: NOW, cap: CAP })
      assert.match(m.unknown, new RegExp(why), JSON.stringify(input))
      for (const k of ['minutes', 'spendUsd', 'projectedUsd', 'usedPct', 'projectedPct']) assert.equal(k in m, false, `${k} must be absent, not 0`)
    }
  })
})

describe('readMeter', () => {
  const ok = (calls = []) => (args) => {
    calls.push(args)
    return report(12)
  }
  it('reads the user billing report for the current UTC month with the API version header', () => {
    const calls = []
    const m = readMeter({ owner: 'someone', now: NOW, cap: CAP, json: ok(calls) })
    assert.equal(m.spendUsd, 12)
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0], ['api', '-H', 'X-GitHub-Api-Version: 2022-11-28', 'users/someone/settings/billing/usage?year=2026&month=11'])
  })
  it('falls back to the organization path when the user path is refused', () => {
    const json = (args) => {
      if (args[3].startsWith('users/')) throw Object.assign(new Error('x'), { stderr: 'gh: Not Found (HTTP 404)' })
      return report(12)
    }
    assert.equal(readMeter({ owner: 'someone', now: NOW, cap: CAP, json }).spendUsd, 12)
  })
  it('is unknown, naming the permission, when both are refused (GitHub answers 404 to a token without it)', () => {
    const json = () => { throw Object.assign(new Error('x'), { stderr: 'gh: Not Found (HTTP 404)' }) }
    const m = readMeter({ owner: 'someone', now: NOW, cap: CAP, json })
    assert.match(m.unknown, /Plan permission/)
    assert.equal('spendUsd' in m, false)
  })
  it('a failure in the organization fallback is named as that, not blamed on the Plan permission', () => {
    const calls = []
    // The account has moved to an organization: the personal path answers 404, and the organization read is the one at fault.
    const json = (code) => (args) => {
      calls.push(args[3])
      throw Object.assign(new Error('x'), { stderr: `gh: whatever (HTTP ${args[3].startsWith('users/') ? 404 : code})` })
    }
    for (const code of [401, 403, 500]) {
      const { unknown } = readMeter({ owner: 'someone', now: NOW, cap: CAP, json: json(code) })
      assert.match(unknown, new RegExp(`organization.*${code}`))
      assert.doesNotMatch(unknown, /Plan permission/, String(code))
    }
    assert.equal(calls.length, 6)
  })
  it('no usable cap is an unknown reading, with no call made', () => {
    for (const cap of [null, undefined, 0, -5, NaN, '100']) {
      const m = readMeter({ owner: 'someone', now: NOW, cap, json: () => assert.fail('called') })
      assert.match(m.unknown, /no usable cap/)
      assert.equal(m.month, '2026-11')
    }
  })
  it('asks the organization path only after a 404: any other failure is the personal read\'s own, and a stall is not waited out twice', () => {
    for (const [stderr, why] of [['gh: x (HTTP 403)', /Plan permission/], ['gh: x (HTTP 502)', /HTTP 502/], ['spawnSync gh ETIMEDOUT', /timed out/]]) {
      const calls = []
      const m = readMeter({ owner: 'someone', now: NOW, cap: CAP, json: (args) => { calls.push(args[3]); throw Object.assign(new Error('x'), { stderr }) } })
      assert.match(m.unknown, why)
      assert.equal(calls.length, 1, stderr)
    }
  })
  it('is unknown on a server error or malformed output, and never throws', () => {
    assert.match(readMeter({ owner: 'o', now: NOW, cap: CAP, json: () => { throw new Error('gh: Bad Gateway (HTTP 502)') } }).unknown, /failed \(HTTP 502\)/)
    assert.match(readMeter({ owner: 'o', now: NOW, cap: CAP, json: () => ({ nope: 1 }) }).unknown, /usageItems/)
  })
  it('names each failure for what it is, and never repeats the call\'s own text (review round 3)', () => {
    const http = (code) => Object.assign(new Error('x'), { stderr: `gh: whatever (HTTP ${code})` })
    assert.match(readFailure(http(401)), /\(401\): the token is not accepted/)
    assert.match(readFailure(http(403)), /\(403\).*Plan permission.*rate limit/)
    assert.match(readFailure(http(404)), /\(404\).*Plan permission/)
    assert.match(readFailure(http(500)), /HTTP 500/)
    assert.doesNotMatch(readFailure(http(401)), /Plan permission/, 'a rejected token is not a missing permission')
    assert.match(readFailure(Object.assign(new Error('spawnSync gh ENOBUFS'), { code: 'ENOBUFS' })), /larger than the read buffer/)
    // A JSON error quotes the text around the break, which is part of the report: none of it may come out.
    const leak = (() => { try { JSON.parse('{"usageItems":[{"repositoryName":"secret-owner/private-repo", oops') } catch (e) { return e } })()
    assert.ok(leak instanceof SyntaxError)
    assert.equal(readFailure(leak), 'the billing read returned something that was not JSON')
    const stray = readFailure(Object.assign(new Error('boom: token ghp_abc123 at ' + ['', 'Users', 'someone', 'secret'].join('/')), { stderr: 'secret-owner/private-repo exploded' }))
    assert.equal(stray, 'the billing read failed')
    for (const text of [readFailure(leak), stray]) assert.doesNotMatch(text, /secret|ghp_|private-repo|Users/)
  })
})

describe('the threshold memo', () => {
  it('reads back what was pushed this month, and starts empty in a new month or with nothing written', () => {
    for (const fired of [[], [70], [70, 90], [70, 90, 100]]) assert.deepEqual(readMemo(memo(fired), '2026-11'), { fired, unknownSince: undefined, blindSent: false, readable: true })
    assert.deepEqual(readMemo(memo([70, 90], '2026-10'), '2026-11'), { fired: [], unknownSince: undefined, blindSent: false, readable: true })
    assert.deepEqual(readMemo(null, '2026-11'), { fired: [], unknownSince: undefined, blindSent: false, readable: true })
    assert.deepEqual(readMemo(undefined, '2026-11'), { fired: [], unknownSince: undefined, blindSent: false, readable: true })
  })
  it('is unreadable, never "nothing fired", when it is not the shape the meter writes', () => {
    for (const bad of ['text', 7, {}, { month: '2026-11' }, { month: '2026-11', fired: 'x' }, { month: '2026-11', fired: [70, 33] }, { month: 7, fired: [] }]) assert.equal(readMemo(bad, '2026-11').readable, false, JSON.stringify(bad))
  })
  it('drops a threshold the reading is back under, and keeps all of them on an unknown reading', () => {
    assert.deepEqual(withMemo(meter(60), memo([70, 90])).fired, [], 'credits applied: re-armed')
    assert.deepEqual(withMemo(meter(75), memo([70, 90])).fired, [70])
    assert.deepEqual(withMemo(meterFromReport({}, { now: NOW, cap: CAP }), memo([70])).fired, [70], 'a failed read neither fires nor re-arms')
  })
  it('re-arms a threshold only five points under it, so a reading that wavers on the line sends one', () => {
    assert.deepEqual(withMemo(meter(69), memo([70])).fired, [70])
    assert.deepEqual(withMemo(meter(66), memo([70])).fired, [70])
    assert.deepEqual(withMemo(meter(65), memo([70])).fired, [])
  })
  it('an unreadable memo counts as nothing sent, and says it was unreadable', () => {
    const m = withMemo(meter(93), { month: '2026-11' })
    assert.deepEqual(m.fired, [])
    assert.equal(m.memoUnreadable, true)
    assert.equal('memoUnreadable' in withMemo(meter(93), memo([70])), false)
  })
})

describe('applyAlert', () => {
  const reading = (net, fired = []) => withMemo(meter(net), memo(fired))
  const recorder = (ok = true) => {
    const sent = []
    return { sent, push: async (text, t) => { sent.push([text, t]); return ok } }
  }
  it('fires the 70% line once, and returns the memo to write', async () => {
    const r = recorder()
    const first = await applyAlert(reading(72), r.push)
    assert.equal(first.action, 'pushed')
    assert.equal(first.due, 70)
    assert.deepEqual(first.memo, { month: '2026-11', fired: [70] })
    assert.match(r.sent[0][0], /72% of the US\$100\.00 cap for November 2026 \(passed 70%\)/)
    // The next run reads the memo the first one wrote.
    assert.deepEqual(await applyAlert(reading(73, first.memo.fired), r.push), { action: 'none', memo: first.memo }, 'the memo comes back unchanged, to be written again')
    assert.equal(r.sent.length, 1)
  })
  it('then the 90% line, once', async () => {
    const r = recorder()
    const a = await applyAlert(reading(91, [70]), r.push)
    assert.equal(a.due, 90)
    assert.deepEqual(a.memo.fired, [70, 90])
    assert.equal((await applyAlert(reading(95, a.memo.fired), r.push)).action, 'none')
    assert.equal(r.sent.length, 1)
  })
  it('then the 100% line when the cap is reached, once, saying so', async () => {
    const r = recorder()
    const a = await applyAlert(reading(100, [70, 90]), r.push)
    assert.equal(a.due, 100)
    assert.deepEqual(a.memo.fired, [70, 90, 100])
    assert.match(r.sent[0][0], /cap reached/)
    assert.equal((await applyAlert(reading(120, a.memo.fired), r.push)).action, 'none')
    assert.equal(r.sent.length, 1)
  })
  it('a jump past all of them pushes only the highest line and records every one', async () => {
    const r = recorder()
    const a = await applyAlert(reading(93), r.push)
    assert.equal(r.sent.length, 1)
    assert.equal(r.sent[0][1], 90)
    assert.deepEqual(a.memo.fired, [70, 90])
    assert.equal((await applyAlert(reading(101), recorder().push)).due, 100)
  })
  it('a failed push records nothing and retries on the next run', async () => {
    const a = await applyAlert(reading(80), recorder(false).push)
    assert.equal(a.action, 'push-failed')
    assert.deepEqual(a.memo, { month: '2026-11', fired: [] })
    assert.equal((await applyAlert(reading(80), recorder(true).push)).action, 'pushed')
  })
  it('an unreadable memo sends the highest passed line, once, and is repaired: the cap is never passed in silence (row 1.863)', async () => {
    // Nothing had been sent, the file broke, and the next reading is over the cap.
    for (const bad of [{ month: '2026-11' }, {}, 'text', 7]) {
      const r = recorder()
      const a = await applyAlert(withMemo(meter(100), bad), r.push)
      assert.equal(a.due, 100, JSON.stringify(bad))
      assert.deepEqual(a.memo, { month: '2026-11', fired: [70, 90, 100] })
      assert.equal((await applyAlert(withMemo(meter(100), a.memo), r.push)).action, 'none')
      assert.equal(r.sent.length, 1)
    }
    assert.deepEqual((await applyAlert(withMemo(meter(40), {}), recorder().push)).memo, { month: '2026-11', fired: [] })
  })
  it('a dropped threshold is written, so the re-arm survives the next run (review round 7)', async () => {
    const r = recorder()
    // Credits bring the reading to 60% with [70, 90] on file: nothing is due, and the memo is written empty.
    const down = await applyAlert(withMemo(meter(60), memo([70, 90])), r.push)
    assert.equal(down.action, 'none')
    assert.deepEqual(down.memo, { month: '2026-11', fired: [] })
    // Spend climbs back to 75%: the memo on disk is the written one, so the 70% line is pushed again.
    const back = await applyAlert(withMemo(meter(75), down.memo), r.push)
    assert.equal(back.due, 70)
    assert.equal(r.sent.length, 1)
    // A partial drop is written too, and an unchanged reading returns the same memo.
    assert.deepEqual((await applyAlert(withMemo(meter(80), memo([70, 90])), recorder().push)).memo, { month: '2026-11', fired: [70] })
    assert.deepEqual((await applyAlert(withMemo(meter(80), memo([70])), recorder().push)).memo, memo([70]))
    // A drop and a push in one run write the result of both: 90 is dropped at 75%, and 70 is due and pushed (review round 10).
    const dropAndPush = recorder()
    const both2 = await applyAlert(withMemo(meter(75), memo([90])), dropAndPush.push)
    assert.equal(both2.action, 'pushed')
    assert.equal(both2.due, 70)
    assert.equal(dropAndPush.sent.length, 1)
    assert.deepEqual(both2.memo, { month: '2026-11', fired: [70] })
    // A failed push with nothing dropped records nothing, and retries next run.
    const failed = await applyAlert(withMemo(meter(75), memo([])), recorder(false).push)
    assert.equal(failed.action, 'push-failed')
    assert.deepEqual(failed.memo, memo([]))
    // A failed push in the same run as a drop still writes the drop (review round 9): 100 is dropped at 75%, and 70 is due and fails.
    const both = await applyAlert(withMemo(meter(75), memo([100])), recorder(false).push)
    assert.equal(both.action, 'push-failed')
    assert.equal(both.due, 70)
    assert.deepEqual(both.memo, { month: '2026-11', fired: [] })
  })
  it('returns no memo only for something that is not a reading', async () => {
    for (const not of [null, undefined, {}, { usedPct: NaN }]) assert.deepEqual(await applyAlert(not, recorder().push), { action: 'unknown', memo: null })
  })
  it('pushes nothing under 70%, and nothing for an unknown or missing reading', async () => {
    const r = recorder()
    assert.equal((await applyAlert(reading(69), r.push)).action, 'none')
    assert.equal((await applyAlert(withMemo(meterFromReport({}, { now: NOW, cap: CAP }), null), r.push)).action, 'unknown')
    assert.equal((await applyAlert(null, r.push)).action, 'unknown')
    assert.equal(r.sent.length, 0)
  })
  it('the text says what was passed, what is spent and where it is heading', () => {
    const text = alertText(meter(91), 90)
    assert.match(text, /91%/)
    assert.match(text, /US\$91\.00 so far/)
    assert.match(text, /7500 hosted minutes/)
    assert.match(text, /on course for about US\$188\.28/)
  })
})

describe('a blind meter (review round 10)', () => {
  const HOUR = 3600_000
  const at = (hours) => new Date(NOW.getTime() + hours * HOUR)
  const blindRead = (hours, memoFile) => withMemo(meterFromReport({}, { now: at(hours), cap: CAP }), memoFile)
  const goodRead = (hours, net, memoFile) => withMemo(meterFromReport(report(net), { now: at(hours), cap: CAP }), memoFile)
  const recorder = (ok = true) => {
    const sent = []
    return { sent, push: async (text, kind) => { sent.push([text, kind]); return ok } }
  }
  it('starts a clock on the first unknown reading, pushes nothing yet, and writes it', async () => {
    const r = recorder()
    const first = await applyAlert(blindRead(0, null), r.push)
    assert.equal(first.action, 'unknown')
    assert.deepEqual(first.memo, { month: '2026-11', fired: [], unknownSince: NOW.toISOString() })
    assert.equal(r.sent.length, 0)
    // Twelve hours on, still inside the window: nothing pushed, and the clock is as it was.
    const twelve = await applyAlert(blindRead(12, first.memo), r.push)
    assert.equal(twelve.action, 'unknown')
    assert.deepEqual(twelve.memo, first.memo)
    assert.equal(r.sent.length, 0)
  })
  it('pushes one "meter is blind" line after 24 hours, once for a run of unknown readings', async () => {
    const r = recorder()
    const start = (await applyAlert(blindRead(0, null), r.push)).memo
    assert.equal(BLIND_AFTER_MS, 24 * HOUR)
    const late = await applyAlert(blindRead(25, start), r.push)
    assert.equal(late.action, 'blind-sent')
    assert.equal(r.sent.length, 1)
    assert.equal(r.sent[0][1], 'blind')
    assert.match(r.sent[0][0], /meter is blind: no usable reading since 2026-11-15/)
    assert.doesNotMatch(r.sent[0][0], /US\$|%/, 'no figure in the line')
    assert.deepEqual(late.memo, { month: '2026-11', fired: [], unknownSince: NOW.toISOString(), blindSent: true })
    // Still blind two days later: no second line.
    assert.deepEqual(await applyAlert(blindRead(48, late.memo), r.push), { action: 'unknown', memo: late.memo })
    assert.equal(r.sent.length, 1)
    assert.match(blindText(blindRead(25, start)), /no threshold line can fire/i)
  })
  it('a failed push retries on the next run, and the thresholds are left alone', async () => {
    const start = (await applyAlert(blindRead(0, memo([70])), recorder().push)).memo
    assert.deepEqual(start.fired, [70])
    const down = await applyAlert(blindRead(25, start), recorder(false).push)
    assert.equal(down.action, 'push-failed')
    assert.deepEqual(down.memo, start)
    const up = recorder()
    assert.equal((await applyAlert(blindRead(27, start), up.push)).action, 'blind-sent')
    assert.equal(up.sent.length, 1)
  })
  it('a second run of unknown readings in the same month is told too: a reading that works re-arms the line (row 1.863)', async () => {
    const r = recorder()
    const blind = { month: '2026-11', fired: [70], unknownSince: NOW.toISOString(), blindSent: true }
    const back = await applyAlert(goodRead(30, 75, blind), r.push)
    assert.deepEqual(back, { action: 'none', memo: { month: '2026-11', fired: [70] } })
    const again = await applyAlert(blindRead(40, back.memo), r.push)
    assert.deepEqual(again.memo, { month: '2026-11', fired: [70], unknownSince: at(40).toISOString() })
    assert.equal((await applyAlert(blindRead(64, again.memo), r.push)).action, 'blind-sent')
    assert.equal(r.sent.length, 1)
  })
  it('a month that ends does not restart the clock, and a blind line can go out again in the new one', async () => {
    const r = recorder()
    const end = new Date('2026-11-30T20:00:00Z')
    const refused = (now, file) => withMemo({ month: now.toISOString().slice(0, 7), readAt: now.toISOString(), unknown: 'refused' }, file)
    const start = (await applyAlert(refused(end, memo([70])), r.push)).memo
    const next = await applyAlert(refused(new Date('2026-12-01T21:00:00Z'), start), r.push)
    assert.equal(next.action, 'blind-sent', '25 hours after the first unknown reading, not 25 after midnight')
    assert.deepEqual(next.memo, { month: '2026-12', fired: [], unknownSince: end.toISOString(), blindSent: true })
    assert.equal((await applyAlert(refused(new Date('2027-01-02T00:00:00Z'), next.memo), r.push)).action, 'blind-sent')
  })
  it('a clock dated ahead of now starts again, or 24 hours would never come', async () => {
    const ahead = { month: '2026-11', fired: [], unknownSince: '2099-01-01T00:00:00.000Z' }
    assert.equal(blindRead(0, ahead).unknownSince, NOW.toISOString())
  })
  it('the first day of a month is not blind: an empty report there starts no clock', async () => {
    const first = withMemo(meterFromReport({ usageItems: [] }, { now: new Date('2026-12-01T01:00:00Z'), cap: CAP }), null)
    assert.equal(first.early, true)
    assert.equal(first.unknownSince, undefined)
    assert.deepEqual((await applyAlert(first, recorder().push)).memo, { month: '2026-12', fired: [] })
    // A clock that was already running is neither cleared nor fired by it.
    const running = { month: '2026-11', fired: [], unknownSince: '2026-11-29T00:00:00.000Z' }
    const r = recorder()
    const early = await applyAlert(withMemo(meterFromReport({ usageItems: [] }, { now: new Date('2026-12-01T01:00:00Z'), cap: CAP }), running), r.push)
    assert.deepEqual(early, { action: 'unknown', memo: { month: '2026-12', fired: [], unknownSince: '2026-11-29T00:00:00.000Z' } })
    assert.equal(r.sent.length, 0)
  })
  it('an unreadable memo with an unknown reading starts the clock and reaches the blind line (PR 221, round 11)', async () => {
    const r = recorder()
    const first = await applyAlert(blindRead(0, { month: '2026-11' }), r.push)
    assert.deepEqual(first, { action: 'unknown', memo: { month: '2026-11', fired: [], unknownSince: NOW.toISOString() } })
    assert.equal((await applyAlert(blindRead(24, first.memo), r.push)).action, 'blind-sent')
    assert.equal(r.sent.length, 1)
  })
  it('the memo fields are checked: a bad unknownSince or blindSent is unreadable', () => {
    for (const bad of [{ unknownSince: 7 }, { unknownSince: 'soon' }, { blindSent: false }, { blindSent: 'yes' }]) assert.equal(readMemo({ month: '2026-11', fired: [], ...bad }, '2026-11').readable, false, JSON.stringify(bad))
    assert.deepEqual(readMemo({ month: '2026-11', fired: [], unknownSince: NOW.toISOString(), blindSent: true }, '2026-11'), { fired: [], unknownSince: NOW.toISOString(), blindSent: true, readable: true })
  })
})

describe('a stalled gh call', () => {
  const fakeGh = (script) => {
    const dir = mkdtempSync(join(tmpdir(), 'slow-gh-'))
    const gh = join(dir, 'gh')
    writeFileSync(gh, `#!/bin/sh\n${script}\n`)
    chmodSync(gh, 0o755)
    return { ...process.env, PATH: `${dir}:${process.env.PATH}` }
  }
  it('is killed at the ceiling and reads as unknown, so a LaunchAgent job can exit (review round 10)', () => {
    const started = Date.now()
    const m = readMeter({ owner: 'acct', now: NOW, cap: CAP, json: ghJson(fakeGh('sleep 20'), { timeoutMs: 300 }) })
    assert.equal(m.unknown, 'the billing read timed out')
    assert.equal('spendUsd' in m, false)
    assert.ok(Date.now() - started < 10_000, 'it returned at the ceiling, not after the sleep')
  })
  it('the default ceiling is 60 seconds', () => assert.equal(GH_TIMEOUT_MS, 60_000))
  it('readFailure names a timeout and nothing else from the call', () => {
    assert.equal(readFailure(Object.assign(new Error('spawnSync gh ETIMEDOUT secret-owner/private-repo'), { code: 'ETIMEDOUT' })), 'the billing read timed out')
  })
})

describe('the real gh call', () => {
  it('BILLING_READ_TOKEN stands in for the usual token on the billing call only', () => {
    assert.equal(billingEnv({ GH_TOKEN: 'usual', BILLING_READ_TOKEN: 'bill' }).GH_TOKEN, 'bill')
    assert.equal(billingEnv({ GH_TOKEN: 'usual' }).GH_TOKEN, 'usual')
    assert.equal(billingEnv({ GH_TOKEN: 'usual', BILLING_READ_TOKEN: '' }).GH_TOKEN, 'usual')
  })
  it('reads a billing report larger than the default 1 MiB buffer', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fake-gh-'))
    const rows = Array.from({ length: 6000 }, (_, i) => ({ date: '2026-11-05', product: 'Actions', sku: 'Actions Linux', quantity: 1, unitType: 'minutes', pricePerUnit: 0.008, grossAmount: 0.01, discountAmount: 0, netAmount: 0.01, repositoryName: `acct/repo-${i}-${'x'.repeat(150)}` }))
    const body = join(dir, 'report.json')
    writeFileSync(body, JSON.stringify({ usageItems: rows }))
    assert.ok(readFileSync(body).length > 1024 * 1024, 'the fake report must exceed 1 MiB')
    const gh = join(dir, 'gh')
    writeFileSync(gh, `#!/bin/sh\ncat "${body}"\n`)
    chmodSync(gh, 0o755)
    const m = readMeter({ owner: 'acct', now: NOW, cap: CAP, json: ghJson({ ...process.env, PATH: `${dir}:${process.env.PATH}` }) })
    assert.equal(m.unknown, undefined, m.unknown)
    assert.equal(m.minutes, 6000)
  })
})

/** The Mac's private job (plan row 1.863): its two copies of the memo, its save on every run, its pushes and its install. */
describe('the private job', () => {
  const HOUR = 3600_000
  const folder = () => join(mkdtempSync(join(tmpdir(), 'spend-job-')), 'actions-spend')
  const withCap = (dir) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'cap.json'), JSON.stringify({ capUsd: CAP })); return dir }
  const at = (hours) => new Date(NOW.getTime() + hours * HOUR)
  /** One run at `hours` past NOW. `net` null is a refused read. `ok` is whether ntfy takes a line. */
  const job = async (dir, hours, net, { ok = true } = {}) => {
    const now = at(hours)
    const sent = []
    const json = () => { if (net === null) throw Object.assign(new Error('x'), { stderr: 'gh: x (HTTP 401)' }); return report(net) }
    const out = await run({ dir, now, read: (cap) => readMeter({ owner: 'acct', now, cap, json }), push: async (text, kind) => { sent.push([text, kind]); return ok } })
    return { ...out, sent }
  }
  const copies = (dir) => MEMO_FILES.map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')))

  it('writes both copies and the reading on every run, changed or not, for this user only', async () => {
    const dir = withCap(folder())
    for (const [hours, net] of [[0, 12], [4, 12], [8, null]]) {
      assert.equal((await job(dir, hours, net)).ok, true)
      for (const c of copies(dir)) assert.equal(c.savedAt, at(hours).toISOString())
    }
    assert.equal(JSON.parse(readFileSync(join(dir, 'reading.json'), 'utf8')).unknown, 'the billing read was refused (401): the token is not accepted')
    for (const f of [...MEMO_FILES, 'reading.json']) assert.equal(statSync(join(dir, f)).mode & 0o777, 0o600, f)
    assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.tmp')), [])
  })
  it('sends one line for a threshold over several runs, and tries again after a failed push', async () => {
    const dir = withCap(folder())
    const failed = await job(dir, 0, 72, { ok: false })
    assert.deepEqual([failed.action, failed.ok, failed.healthy], ['push-failed', false, false])
    assert.equal((await job(dir, 4, 72)).action, 'pushed')
    for (const h of [8, 12, 16]) assert.deepEqual((await job(dir, h, 72)).sent, [])
  })
  it('with no cap file it is unknown, and says it is blind after 24 hours', async () => {
    const dir = folder()
    const first = await job(dir, 0, 12)
    assert.match(first.unknown, /no usable cap/)
    assert.deepEqual([first.ok, first.healthy, first.sent.length], [true, true, 0])
    const day = await job(dir, 24, 12)
    assert.deepEqual([day.action, day.ok, day.healthy, day.sent.length], ['blind-sent', true, false, 1])
    // Said once, but the dead-man service goes on hearing that it is not well.
    const later = await job(dir, 28, 12)
    assert.deepEqual([later.ok, later.healthy, later.sent.length], [true, false, 0])
  })
  it('a cap file that cannot be read is unknown, and nothing of it is repeated', async () => {
    const dir = withCap(folder())
    writeFileSync(join(dir, 'cap.json'), '{"capUsd": 4321 oops')
    const r = await job(dir, 0, 12)
    assert.match(r.unknown, /no usable cap/)
    assert.doesNotMatch(JSON.stringify(r), /4321|oops/)
  })
  it('one damaged copy stops neither the clock nor the thresholds, and is repaired', async () => {
    for (const broken of MEMO_FILES) {
      const dir = withCap(folder())
      await job(dir, 0, 72)
      await job(dir, 4, null)
      writeFileSync(join(dir, broken), '{"month": "2026-')
      const r = await job(dir, 28, null)
      assert.deepEqual([r.action, r.ok], ['blind-sent', true], broken)
      for (const c of copies(dir)) assert.deepEqual(c, { month: '2026-11', fired: [70], unknownSince: at(4).toISOString(), blindSent: true, savedAt: at(28).toISOString() })
    }
  })
  it('both copies damaged and the reading unknown: repaired, reported as a failure, and blind 24 hours on', async () => {
    const dir = withCap(folder())
    await job(dir, 0, null)
    for (const f of MEMO_FILES) writeFileSync(join(dir, f), 'not json')
    const r = await job(dir, 4, null)
    assert.deepEqual([r.ok, r.memo, r.sent.length], [false, 'unreadable, repaired', 0])
    assert.equal((await job(dir, 24, null)).sent.length, 0)
    assert.equal((await job(dir, 28, null)).action, 'blind-sent')
  })
  it('reads the newest good copy, so one that can no longer be replaced does not win', () => {
    const dir = withCap(folder())
    const put = (i, value) => writeFileSync(join(dir, MEMO_FILES[i]), JSON.stringify(value))
    assert.equal(readCopies(dir), null, 'none at all')
    put(0, { ...memo([]), savedAt: at(0).toISOString() })
    put(1, { ...memo([70]), savedAt: at(4).toISOString() })
    assert.deepEqual(readCopies(dir).fired, [70])
    put(1, memo([70, 90])) // no date: not one this job wrote
    assert.deepEqual(readCopies(dir).fired, [])
    put(0, null)
    assert.deepEqual(readCopies(dir), {}, 'copies, but none good')
  })
  it('says so on every run when a copy cannot be written, and still writes the other', async () => {
    const dir = withCap(folder())
    mkdirSync(join(dir, `${MEMO_FILES[0]}.tmp`)) // a folder in the way: that copy can't be written, whoever runs this
    for (const h of [0, 4]) {
      const r = await job(dir, h, 12)
      assert.deepEqual([r.ok, r.healthy, r.sent.map((x) => x[1])], [false, false, ['save']])
      assert.match(r.sent[0][0], /can't save memo\.json/)
      assert.equal(JSON.parse(readFileSync(join(dir, MEMO_FILES[1]), 'utf8')).savedAt, at(h).toISOString())
    }
  })
  it('something that is not a reading ends the run as a failure, never as a quiet one', async () => {
    await assert.rejects(run({ dir: withCap(folder()), now: NOW, read: () => ({ month: '2026-11', readAt: NOW.toISOString() }), push: async () => true }), /no month to date figure/)
  })
  it('the log line holds no figure', async () => {
    const dir = withCap(folder())
    const { sent, ...out } = await job(dir, 0, 72)
    assert.deepEqual(out, { action: 'pushed', ok: true, healthy: true })
  })

  const ntfy = ({ status = 200, offStatus = 200, topic = true } = {}) => {
    const home = mkdtempSync(join(tmpdir(), 'spend-home-'))
    mkdirSync(join(home, '.heartbeats'))
    if (topic) writeFileSync(join(home, '.heartbeats', 'ntfy-topic'), 'made-up-topic-1')
    const posts = []
    const errors = []
    const fetchImpl = async (url, init) => { posts.push([new URL(url).host, init.body, init.headers.Title]); const s = url.startsWith('https://ntfy.sh/') ? offStatus : status; return { ok: s < 300, status: s } }
    return { posts, errors, push: makePush({ home, fetchImpl, err: (line) => errors.push(line) }) }
  }
  it('through the real opsPush: a 200 is delivered and a 500 is not', async () => {
    const up = ntfy()
    assert.equal(await up.push('over', 70), true)
    assert.deepEqual(up.posts, [['ntfy.gorfed.net', 'over', 'spend meter']])
    const down = ntfy({ status: 500 })
    assert.equal(await down.push('over', 70), false)
    assert.match(down.errors[0], /Z spend meter: ntfy answered HTTP 500$/)
  })
  it('a threshold never goes to the off-box topic, and a line that does carries no figure or reason', async () => {
    const n = ntfy({ status: 500 })
    for (const t of [70, 90, 100]) assert.equal(await n.push('US$72.00', t), false, 'the off-box line is not a delivery')
    assert.deepEqual(n.posts.filter((x) => x[0] === 'ntfy.sh').map((x) => x[1]), Array(3).fill(OFFBOX.undelivered))
    const up = ntfy()
    await up.push('US$72.00', 70)
    assert.deepEqual(up.posts.map((x) => x[0]), ['ntfy.gorfed.net'], 'delivered: nothing off-box')
    assert.equal(await n.push('blind since x (401)', 'blind'), true, 'either one delivering counts')
    assert.deepEqual(n.posts.at(-1), ['ntfy.sh', OFFBOX.blind, 'gorfednet'])
    for (const text of Object.values(OFFBOX)) assert.doesNotMatch(text, /\$|%|cap|40\d/)
    assert.equal(await ntfy({ status: 500, topic: false }).push('x', 'save'), false)
  })
  it('the test alert sends one marked line, says so, and fails when it could not', async () => {
    const lines = []
    assert.deepEqual(await testAlert({ push: async (text) => { lines.push(text); return true } }), { ok: true, first: 1, second: 0 })
    assert.match(lines[0], /^TEST, invented numbers: .*72%/)
    assert.equal((await testAlert({ push: async () => false })).ok, false)
  })

  const installer = readFileSync(new URL('../capacity/install-spend-meter.sh', import.meta.url), 'utf8')
  const files = /^for f in (.+); do$/m.exec(installer)[1].split(' ')
  it('the files the installer copies are the whole job: the copy loads and runs with no cap, token or network', () => {
    const home = mkdtempSync(join(tmpdir(), 'spend-app-'))
    const app = join(home, 'app')
    for (const f of files) { mkdirSync(dirname(join(app, f)), { recursive: true }); cpSync(new URL(`../${f}`, import.meta.url), join(app, f)) }
    // No run here may reach the real ntfy topic or the ping service: each call is written down and fails.
    const OFFLINE = `data:text/javascript,${encodeURIComponent(`import { appendFileSync } from 'node:fs'; globalThis.fetch = async (url) => { appendFileSync(${JSON.stringify(join(home, 'calls'))}, url + '\\n'); throw new Error('offline') }`)}`
    const calls = () => { const f = join(home, 'calls'); const t = existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n') : []; rmSync(f, { force: true }); return t }
    const go = (...args) => spawnSync(process.execPath, ['--import', OFFLINE, join(app, 'scripts/actions-spend-meter.mjs'), ...args], { encoding: 'utf8', env: { HOME: home, PATH: '/nowhere' } })
    const r = go()
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /"action":"unknown".*no usable cap.*"ok":true,"ping":"unconfigured"/)
    assert.deepEqual(calls(), [])
    // Enrolled, a good run pings the plain URL, and the log says when a ping did not go.
    mkdirSync(join(home, '.heartbeats'))
    writeFileSync(join(home, '.heartbeats', 'actions-spend.url'), 'https://ping.invalid/x')
    assert.match(go().stdout, /"ping":"Error"/)
    assert.deepEqual(calls(), ['https://ping.invalid/x'])
    assert.deepEqual(readdirSync(join(home, '.desk', 'actions-spend')).sort(), [...MEMO_FILES, 'reading.json'].sort())
    assert.equal(go('--nope').status, 2)
    // Nowhere to save: exit 1 with a line, never a quiet 0.
    rmSync(join(home, '.desk'), { recursive: true })
    writeFileSync(join(home, '.desk'), 'a file where the folder goes')
    assert.equal(existsSync(join(home, '.desk', 'actions-spend')), false)
    const broken = go()
    assert.equal(broken.status, 1)
    assert.match(broken.stderr, /spend meter: ntfy failed: Error: offline/)
    assert.deepEqual(calls(), ['https://ntfy.gorfed.net/ops-report', 'https://ping.invalid/x/fail'])
  })
  /** The installer in a scratch tree and home, on any system: fake uname, plutil, gh and launchctl, and a stub test file of `tests` tests. */
  const scratch = (tests = 65) => {
    const root = mkdtempSync(join(tmpdir(), 'spend-install-'))
    const put = (rel, text, mode = 0o644) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text, { mode }) }
    for (const f of [...files, 'capacity/install-spend-meter.sh', 'capacity/launchd-path.sh', 'scripts/lib/resolve-node.sh']) { mkdirSync(dirname(join(root, 'tree', f)), { recursive: true }); cpSync(new URL(`../${f}`, import.meta.url), join(root, 'tree', f)) }
    put('tree/test/actionsSpend.test.mjs', `import { test } from 'node:test'\nfor (let i = 0; i < ${tests}; i++) test('t' + i, () => {})\n`)
    put('bin/uname', '#!/bin/sh\necho Darwin\n', 0o755)
    for (const f of ['plutil', 'gh', 'sleep']) put(`bin/${f}`, '#!/bin/sh\nexit 0\n', 0o755)
    // `refuse` makes bootstrap fail and `stuck` makes bootout do nothing.
    put('bin/launchctl', `#!/bin/sh\ncd '${root}'\ncase "$1" in\n  bootstrap) [ -f refuse ] && exit 5; touch loaded ;;\n  bootout) [ -f stuck ] || rm -f loaded ;;\n  print) [ -f loaded ] ;;\nesac\n`, 0o755)
    mkdirSync(join(root, 'home'))
    const go = (...args) => spawnSync('bash', [join(root, 'tree/capacity/install-spend-meter.sh'), ...args], { encoding: 'utf8', env: { HOME: join(root, 'home'), PATH: `${join(root, 'bin')}:/usr/bin:/bin`, NODE_BIN: process.execPath, SPEND_METER_INSTALL_ANY_CHECKOUT: '1' } })
    const has = (rel) => existsSync(join(root, rel))
    return { root, put, go, has }
  }
  const PLIST = 'home/Library/LaunchAgents/net.gorfed.actions-spend.plist'
  it('installs, says what is still missing, and uninstalls without taking the private files', () => {
    const s = scratch()
    const on = s.go()
    assert.equal(on.status, 0, on.stderr)
    assert.match(on.stdout, /No .*cap\.json yet[\s\S]*No .*actions-spend\.url yet/)
    assert.ok(s.has('loaded') && s.has(PLIST))
    for (const f of files) assert.ok(s.has(`home/.desk/actions-spend-app/${f}`), f)
    const plist = readFileSync(join(s.root, PLIST), 'utf8')
    assert.equal(plist.match(/<key>Hour<\/key>/g).length, 6)
    assert.doesNotMatch(plist, /TOKEN|ghp_|gho_/)
    s.put('home/.desk/actions-spend/cap.json', '{}')
    s.put('stuck', '')
    const stuck = s.go('--uninstall')
    assert.deepEqual([stuck.status, /still loaded/.test(stuck.stderr)], [1, true])
    rmSync(join(s.root, 'stuck'))
    assert.equal(s.go('--uninstall').status, 0)
    assert.deepEqual([s.has('loaded'), s.has(PLIST), s.has('home/.desk/actions-spend-app'), s.has('home/.desk/actions-spend/cap.json')], [false, false, false, true])
  })
  it('the installer says so when launchd refuses the job and when too few tests ran', () => {
    const refused = scratch()
    refused.put('refuse', '')
    const r = refused.go()
    assert.deepEqual([r.status, /NOT running/.test(r.stderr)], [1, true])
    const few = scratch(3)
    const f = few.go()
    assert.deepEqual([f.status, /3 passed.*Nothing was installed/.test(f.stderr), few.has(PLIST)], [1, true, false])
  })
  it('the installed-tools check has a row for each of them, and for the Node they run on', () => {
    const rows = COPIES.filter((c) => c.copy?.startsWith('.desk/actions-spend-app/'))
    assert.deepEqual(rows.map((c) => c.source).sort(), [...files].sort())
    for (const c of rows) assert.equal(c.copy, `.desk/actions-spend-app/${c.source}`)
    assert.match(installer, /^for h in 0 4 8 12 16 20; do times\+=/m)
    assert.match(installer, /<key>StartCalendarInterval<\/key>\n  <array>\$\{times\}<\/array>\n  <key>RunAtLoad<\/key><true\/>/)
    assert.match(installer, /^LABEL="net\.gorfed\.actions-spend"$/m)
    assert.match(installer, /^APP_DIR="\$\{HOME_DIR\}\/actions-spend-app"$/m)
    assert.ok(NODE_RECORDS.some((r) => r.agent === 'net.gorfed.actions-spend' && r.record === '.desk/actions-spend-app.node-version'))
  })
})

/**
 * Review rounds 3 to 6: this repository is public, so nothing about the spend may reach a public output. The meter is
 * a library; its read and its ntfy alert run from the Mac's own job, with a private cap file and memo.
 */
describe('nothing about the spend reaches a public output', () => {
  const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')
  const SPEND = 'actions[-_ ]?spend|ci[-_ ]spend|spend.?meter|hosted actions|settings/billing|spend_memo|spend-out|spendUsd|usedPct|BILLING_READ_TOKEN'
  const ROOT = fileURLToPath(new URL('..', import.meta.url))
  // Every tracked file that mentions the meter, each with why it may. None of them runs in a workflow or writes a public file.
  const MAY_MENTION = [
    'scripts/lib/actionsSpend.mjs', // the library
    'docs/actions-spend-meter.md',
    'test/actionsSpend.test.mjs',
    'scripts/actions-spend-meter.mjs', // the private job
    'capacity/install-spend-meter.sh', // its installer
    'test/installersNode.test.mjs', // which reads that installer
    'test/fixtures/argv-guard/cases.json', // a sample command for the argv guard, which runs nothing
    'docs/heartbeats.md', // its dead-man ping
    'scripts/lib/installed-tools.mjs', // its copies, whose being behind STATUS.md reports: the next test holds it to those rows
  ]
  /** Tracked text files under `root` that mention the meter. git grep exits 1 when there are none, and throws on any other fault. */
  const mentions = (root) => {
    try {
      return execFileSync('git', ['-C', root, 'grep', '-lIiE', SPEND], { encoding: 'utf8' }).trim().split('\n')
    } catch (e) {
      if (e.status === 1) return []
      throw e
    }
  }
  it('no tracked file mentions the meter but the ones named here, so a new public file that does is caught', () => {
    // Equal, not "no extras": a search that found nothing would otherwise pass.
    assert.deepEqual(mentions(ROOT).sort(), [...MAY_MENTION].sort(), 'reword the new file, or list it with its reason and hold its own lines to a pattern, as installed-tools.mjs is below')
  })
  it('installed-tools, which a public report prints, names the copies and the Node record and nothing else', () => {
    const lines = read('scripts/lib/installed-tools.mjs').split('\n').filter((l) => new RegExp(SPEND, 'i').test(l))
    const row = /^  \{ (tool: ['"]spend meter.*, copy: '\.desk\/actions-spend-app\/[^']+', clone: 'gorfednet\.github', source: '[^']+'|agent: 'net\.gorfed\.actions-spend', record: '[^']+') \},$/
    assert.ok(lines.length >= 7)
    for (const l of lines.filter((x) => !x.trim().startsWith('//'))) assert.match(l, row)
  })
  it('the search finds a mention anywhere in a repository, in any case, and leaves near misses alone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'spend-guard-'))
    const put = (rel, text) => { mkdirSync(join(dir, rel, '..'), { recursive: true }); writeFileSync(join(dir, rel), text) }
    put('.github/workflows/report.yml', 'run: node scripts/actions-spend-meter.mjs')
    put('scripts/new-report.mjs', "import { readMeter } from './lib/actionsSpend.mjs'")
    put('site/page.html', '<p>Hosted Actions: 12</p>')
    put('a.md', 'Actions spend: 12')
    put('b.json', '{"actions_spend": 12}')
    put('c.md', 'CI spend so far')
    put('d.sh', 'gh api users/x/settings/billing/usage')
    put('e.sh', 'gh api orgs/x/settings/billing/actions')
    put('docs/near.md', 'We spend time on actions. Usage is 40% of the week. A hosted runner.')
    execFileSync('git', ['init', '-q', dir])
    execFileSync('git', ['-C', dir, 'add', '-A'])
    assert.deepEqual(mentions(dir).sort(), ['.github/workflows/report.yml', 'a.md', 'b.json', 'c.md', 'd.sh', 'e.sh', 'scripts/new-report.mjs', 'site/page.html'])
  })
  it('a status.json that carries an `actions` field renders nothing from it, in STATUS.md or the digest', () => {
    const status = { ...structuredClone(fixture), actions: { month: '2026-11', readAt: 'x', state: 'alert', spendUsd: 123.45, usedPct: 77, minutes: 99999 } }
    const out = `${render(status)}\n${digest(status)}`
    assert.doesNotMatch(out, /123\.45|99,?999|Hosted Actions|spend meter/i)
    assert.equal(render(status), render(fixture), 'the file is the same with and without the field')
    assert.equal(digest(status), digest(fixture))
  })
  // Money, minutes or a percentage that is not a threshold. A shell's $1 is not money.
  const FIGURE = /US\$\s?\d|\$\s?\d[\d,.]*\d|\$\s?\d\s+(?:a|per)\s+month|capUsd"?\s*[:=]\s*\d|\d\s+(?:\w+ )?minutes|(?<![\d.])(?!(?:70|90|100)%)\d+(?:\.\d+)?%/i
  it('no cap or account figure is kept in a public file that names the meter', () => {
    const shared = ['docs/heartbeats.md', 'scripts/lib/installed-tools.mjs'] // other tools' files: only the meter's own lines
    for (const rel of MAY_MENTION.filter((f) => !f.startsWith('test/'))) {
      const lines = read(rel).split('\n').filter((l) => !shared.includes(rel) || new RegExp(SPEND, 'i').test(l))
      assert.ok(lines.length > 0, rel)
      assert.deepEqual(lines.filter((l) => FIGURE.test(l)), [], rel)
    }
  })
  it('the figure check knows each form of one, and leaves thresholds and shell arguments alone', () => {
    for (const bad of ['US$1,200', 'US$5', '$50 a month', '$5 a month', '3,000 minutes', '12 hosted minutes', '3,000 Actions minutes', '72% of the cap', 'at 99.5%', '"capUsd": 40', 'capUsd = 40']) assert.match(bad, FIGURE)
    for (const fine of ['70%, 90% and 100% of the cap', 'awk \'{print $3}\'', 'local top; top="$1"', 'after 24 hours', '"capUsd": <number>']) assert.doesNotMatch(fine, FIGURE)
  })
})
