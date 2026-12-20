import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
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
  assert.equal(r.holdUsagePctSource, 'default: override lapsed at its refill')
  assert.equal(cap.resolveHold(f('{"holdUsagePct":97}'), Date.parse('2027-01-20T00:00:00Z')).holdUsagePct, 90)
  // across a DST change (clocks went back 1 Nov): written Sat 31 Oct, it covers to Fri 6 Nov 05:00 EST = 10:00Z
  const w = Date.parse('2026-10-31T12:00:00Z')
  assert.equal(cap.resolveHold(f('{"holdUsagePct":97}', w), Date.parse('2026-11-06T09:59:59Z')).holdUsagePct, 97)
  assert.equal(cap.resolveHold(f('{"holdUsagePct":97}', w), Date.parse('2026-11-06T10:00:00Z')).holdUsagePct, 90)
  // a future-dated mtime inside the tolerance cannot push the end past this week's refill
  const near = Date.parse('2026-12-25T09:58:00Z')
  assert.equal(cap.resolveHold(f('{"holdUsagePct":97}', near + 3 * 60e3), near).holdUsagePctUntil, RESET)
  const old = cap.resolveHold(f('{"holdUsagePct":97,"until":"2026-12-20T14:00:00Z"}'), NOW)
  assert.equal(old.holdUsagePctSource, 'default: override expired')
  // a copy with an old mtime and a far until is cut at the refill after that mtime
  assert.equal(cap.resolveHold(f('{"holdUsagePct":97,"until":"2027-06-01T00:00:00Z"}', NOW - 20 * 86400e3), NOW).holdUsagePct, 90)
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

test('run: the reading is judged against the effective line (a 93 under a 97 target is valid only for 2 hours; a failed probe then holds, never headroom)', async () => {
  let seen
  const h = harness(() => f('{"holdUsagePct":97}'), null)
  h.deps.usage = (line) => { seen = line; return { pct: null, reason: 'stale' } }
  await cap.run(h.deps)
  assert.equal(seen, 97)
  assert.equal(h.written.state, 'hold')
  assert.match(h.written.reason, /unknown while the target is 97%/)
  const lowered = harness(() => f('{"holdUsagePct":80}'), 85)
  await cap.run(lowered.deps)
  assert.equal(lowered.written.state, 'hold')
  const dflt = harness(undefined, null)
  dflt.deps.usage = () => ({ pct: null, reason: 'stale' })
  await cap.run(dflt.deps)
  assert.equal(dflt.written.state, 'headroom') // today's rule: unknown under the default line is unchanged
})
test('readWeeklyUsage and the kept reading take the effective line', async () => {
  const reading = (pct) => () => JSON.stringify({ usage: { pct, at: NOW - 3 * 3600e3 } })
  assert.equal(cap.readWeeklyUsage('x', reading(93), { now: NOW }).pct, 93) // default 90: valid at any age
  assert.equal(cap.readWeeklyUsage('x', reading(93), { now: NOW, holdPct: 97 }).reason, 'stale') // under a 97 line the 2-hour rule applies
  const h = harness(() => f('{"holdUsagePct":97}'), null)
  h.deps.readPrevious = () => ({ state: 'headroom', weeklyUsage: 93, weeklyUsageAt: NOW - 3 * 3600e3 })
  await cap.run(h.deps)
  assert.equal(h.written.weeklyUsage, null) // not kept: stale under the 97 line
})

test('production wiring: usage(holdPct) judges the reading against the effective line', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-usage-'))
  try {
    fs.mkdirSync(path.join(home, '.herdr-jobs'))
    fs.writeFileSync(path.join(home, '.herdr-jobs', 'state.json'), JSON.stringify({ usage: { pct: 93, at: Date.now() - 3 * 3600e3 } }))
    const d = cap.productionDeps({ home, pushOps: async () => {} })
    // the file's own reading must be after the last refill for the default line to keep it: skip the assertion on a Friday morning before 05:00 ET
    if (cap.lastWeeklyReset(Date.now()) < Date.now() - 3 * 3600e3) assert.equal(d.usage(90).pct, 93)
    assert.equal(d.usage(97).reason, 'stale')
  } finally { fs.rmSync(home, { recursive: true, force: true }) }
})
test('errorRecord carries a reading valid under the lowest allowed target (50), so a lowered line does not lose it', () => {
  const at = NOW - 3 * 3600e3
  const r = cap.errorRecord(null, new Error('x'), NOW, { weeklyUsage: 85, weeklyUsageAt: at })
  assert.equal(r.weeklyUsage, 85)
})
