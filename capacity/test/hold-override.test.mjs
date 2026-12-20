import test from 'node:test'
import assert from 'node:assert/strict'
import * as cap from '../capacity.mjs'

// Row 1.576: the owner's weekly usage target moves the hold for that week only.
const NOW = Date.parse('2026-12-20T15:00:00Z') // Sunday; next reset Fri 25 Dec 05:00 EST = 10:00Z
const RESET = '2026-12-25T10:00:00.000Z'
const base = { cores: 10, freeGb: 8, working: 2, load1: 3 }
const iso = (ms) => new Date(ms).toISOString()

test('nextWeeklyReset: Friday 05:00 Toronto across both DST changes, and exactly at the boundary', () => {
  assert.equal(iso(cap.nextWeeklyReset(NOW)), RESET)
  assert.equal(iso(cap.nextWeeklyReset(Date.parse('2026-10-28T12:00:00Z'))), '2026-10-30T09:00:00.000Z') // EDT, UTC-4
  assert.equal(iso(cap.nextWeeklyReset(Date.parse('2026-10-30T10:00:00Z'))), '2026-11-06T10:00:00.000Z') // after the reset, clocks went back on 1 Nov: EST
  assert.equal(iso(cap.nextWeeklyReset(Date.parse('2026-03-06T11:00:00Z'))), '2026-03-13T09:00:00.000Z') // clocks go forward on 8 Mar: EDT
  assert.equal(iso(cap.nextWeeklyReset(Date.parse('2026-12-25T09:59:59Z'))), RESET)
  assert.equal(iso(cap.nextWeeklyReset(Date.parse('2026-12-25T10:00:00Z'))), '2027-01-01T10:00:00.000Z') // at the reset: the next one
})
const f = (text, setAt = NOW - 3600e3) => ({ text, mtimeMs: setAt })
test('override applied: moves the hold line and says where it came from', () => {
  const r = cap.resolveHold(f('{"holdUsagePct":97}'), NOW)
  assert.deepEqual(r, { holdUsagePct: 97, holdUsagePctSource: 'override file', holdUsagePctUntil: RESET })
  assert.equal(cap.classify({ ...base, weeklyUsage: 93 }, { ...cap.THRESHOLDS, holdUsagePct: 97 }).state, 'headroom')
  assert.equal(cap.classify({ ...base, weeklyUsage: 97 }, { ...cap.THRESHOLDS, holdUsagePct: 97 }).state, 'hold')
})
test('until: honoured when sooner, capped at the next refill when later', () => {
  const soon = iso(NOW + 3600e3)
  assert.equal(cap.resolveHold(f(`{"holdUsagePct":95,"until":"${soon}"}`), NOW).holdUsagePctUntil, soon)
  assert.equal(cap.resolveHold(f('{"holdUsagePct":95,"until":"2027-06-01T00:00:00Z"}'), NOW).holdUsagePctUntil, RESET)
})
test('lapses on its own at the refill, and a file with no until does not roll into the next week', () => {
  assert.equal(cap.resolveHold(f('{"holdUsagePct":97}'), Date.parse('2026-12-25T09:59:59Z')).holdUsagePct, 97)
  const r = cap.resolveHold(f('{"holdUsagePct":97}'), Date.parse('2026-12-25T10:00:00Z'))
  assert.equal(r.holdUsagePct, 90)
  assert.equal(r.holdUsagePctSource, 'default: override expired')
  assert.equal(cap.resolveHold(f('{"holdUsagePct":97}'), Date.parse('2027-01-20T00:00:00Z')).holdUsagePct, 90)
  const old = cap.resolveHold(f('{"holdUsagePct":97,"until":"2026-12-20T14:00:00Z"}'), NOW)
  assert.equal(old.holdUsagePctSource, 'default: override expired')
})
test('malformed, out of range, unreadable, missing: 90 and a reason', () => {
  const cases = [
    [f('{not json'), /not valid JSON/], [f(''), /not valid JSON/], [f('null'), /not a number/], [f('{"holdUsagePct":"97"}'), /not a number/],
    [f('{"holdUsagePct":101}'), /not a number from 50 to 100/], [f('{"holdUsagePct":49}'), /not a number from 50 to 100/], [f('{"holdUsagePct":null}'), /not a number/],
    [f('{"holdUsagePct":97,"until":"soon"}'), /until is not a readable/], [f('{"holdUsagePct":97,"until":5}'), /until is not a readable/],
    [{ text: '{"holdUsagePct":97}', mtimeMs: NaN }, /time unreadable/], [f('{"holdUsagePct":97}', NOW + 3600e3), /future/],
    [undefined, /unreadable/], [null, /no override file/],
  ]
  for (const [file, why] of cases) {
    const r = cap.resolveHold(file, NOW)
    assert.equal(r.holdUsagePct, 90, JSON.stringify(file))
    assert.equal(r.holdUsagePctUntil, null)
    assert.match(r.holdUsagePctSource, why, JSON.stringify(file))
  }
})
function harness(holdOverride, pct) {
  let written
  return {
    get written() { return written },
    deps: {
      now: NOW,
      read: () => ({ load1: 3, cores: 10, freeGb: 8, backup: null, idlePct: null }),
      working: () => 2, queue: () => null,
      usage: () => ({ pct, reason: null, at: NOW }),
      readPrevious: () => ({ state: 'headroom' }),
      writeJson: (o) => { written = o }, push: async () => {},
      ...(holdOverride ? { holdOverride } : {}),
    },
  }
}
test('run: the override moves the hold, capacity.json limits carry the value and source', async () => {
  const h = harness(() => f('{"holdUsagePct":97}'), 93)
  await cap.run(h.deps)
  assert.equal(h.written.state, 'headroom')
  assert.equal(h.written.limits.holdUsagePct, 97)
  assert.equal(h.written.limits.holdUsagePctSource, 'override file')
  assert.equal(h.written.limits.holdUsagePctUntil, RESET)
  const over = harness(() => f('{"holdUsagePct":97}'), 97)
  await cap.run(over.deps)
  assert.equal(over.written.state, 'hold')
  assert.match(over.written.reason, /at or over 97%/)
})
test('run: no file, a bad file or a throwing read keeps 90 (fail closed)', async () => {
  for (const ov of [undefined, () => null, () => f('{oops'), () => { throw new Error('EACCES') }]) {
    const h = harness(ov, 93)
    await cap.run(h.deps)
    assert.equal(h.written.state, 'hold')
    assert.equal(h.written.limits.holdUsagePct, 90)
    assert.match(h.written.limits.holdUsagePctSource, /^default: /)
  }
})
