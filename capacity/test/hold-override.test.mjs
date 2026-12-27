import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as cap from '../capacity.mjs'

// Row 1.576: the owner's weekly usage target moves the hold for that week only.
const NOW = Date.parse('2026-12-20T15:00:00Z') // Sunday; next reset Fri 25 Dec 05:00 EST = 10:00Z
const RESET = '2026-12-25T10:00:00.000Z'
const base = { cores: 10, freeGb: 8, diskFreeGb: 100, working: 2, load1: 3 }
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
/** A target file with an end far past the refill, so only the refill cap can end it. */
const target = (pct, setAt) => f(`{"holdUsagePct":${pct},"until":"2027-06-01T00:00:00Z"}`, setAt)
test('override applied: moves the hold line and says where it came from', () => {
  const r = cap.resolveHold(target(97), NOW)
  assert.deepEqual(r, { holdUsagePct: 97, holdUsagePctSource: 'override file', holdUsagePctUntil: RESET })
  assert.equal(cap.classify({ ...base, weeklyUsage: 93 }, { ...cap.THRESHOLDS, holdUsagePct: 97 }).state, 'headroom')
  assert.equal(cap.classify({ ...base, weeklyUsage: 97 }, { ...cap.THRESHOLDS, holdUsagePct: 97 }).state, 'hold')
})
test('until: honoured when sooner, capped at the next refill when later', () => {
  const soon = iso(NOW + 3600e3)
  assert.equal(cap.resolveHold(f(`{"holdUsagePct":95,"until":"${soon}"}`), NOW).holdUsagePctUntil, soon)
  assert.equal(cap.resolveHold(f('{"holdUsagePct":95,"until":"2027-06-01T00:00:00Z"}'), NOW).holdUsagePctUntil, RESET)
})
test('lapses on its own at the refill, and a far until does not roll into the next week', () => {
  assert.equal(cap.resolveHold(target(97), Date.parse('2026-12-25T09:59:59Z')).holdUsagePct, 97)
  const r = cap.resolveHold(target(97), Date.parse('2026-12-25T10:00:00Z'))
  assert.equal(r.holdUsagePct, 90)
  assert.equal(r.holdUsagePctSource, 'default: override lapsed at its refill')
  assert.equal(cap.resolveHold(target(97), Date.parse('2027-01-20T00:00:00Z')).holdUsagePct, 90)
  // across a DST change (clocks went back 1 Nov): written Sat 31 Oct, it covers to Fri 6 Nov 05:00 EST = 10:00Z
  const w = Date.parse('2026-10-31T12:00:00Z')
  assert.equal(cap.resolveHold(target(97, w), Date.parse('2026-11-06T09:59:59Z')).holdUsagePct, 97)
  assert.equal(cap.resolveHold(target(97, w), Date.parse('2026-11-06T10:00:00Z')).holdUsagePct, 90)
  // a future-dated mtime inside the tolerance cannot push the end past this week's refill
  const near = Date.parse('2026-12-25T09:58:00Z')
  assert.equal(cap.resolveHold(target(97, near + 3 * 60e3), near).holdUsagePctUntil, RESET)
  const old = cap.resolveHold(f('{"holdUsagePct":97,"until":"2026-12-20T14:00:00Z"}'), NOW)
  assert.equal(old.holdUsagePctSource, 'default: override expired')
  // a copy with an old mtime and a far until is cut at the refill after that mtime
  assert.equal(cap.resolveHold(f('{"holdUsagePct":97,"until":"2027-06-01T00:00:00Z"}', NOW - 20 * 86400e3), NOW).holdUsagePct, 90)
})
test('50 and 100 are accepted: the edges of the range', () => {
  for (const pct of [50, 100]) assert.equal(cap.resolveHold(target(pct), NOW).holdUsagePct, pct)
})
test('malformed, out of range, unreadable, missing: 90 and a reason', () => {
  const cases = [
    [f('{not json'), /not valid JSON/], [f(''), /not valid JSON/], [f('null'), /not a number/], [f('{"holdUsagePct":"97"}'), /not a number/],
    [f('{"holdUsagePct":101}'), /not a number from 50 to 100/], [f('{"holdUsagePct":49}'), /not a number from 50 to 100/], [f('{"holdUsagePct":null}'), /not a number/],
    [f('{"holdUsagePct":97,"until":"soon"}'), /until is not a readable/], [f('{"holdUsagePct":97,"until":5}'), /until is not a readable/],
    [{ text: '{"holdUsagePct":97}', mtimeMs: NaN }, /time unreadable/], [f('{"holdUsagePct":97}', NOW + 3600e3), /future/],
    [f('{"holdUsagePct":97}'), /has no until/], [f('{"holdUsagePct":80}'), /has no until/], [f('{"holdUsagePct":97,"until":null}'), /until is not a readable/],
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
      read: () => ({ load1: 3, cores: 10, freeGb: 8, diskFreeGb: 100, backup: null, idlePct: null }),
      working: () => 2, queue: () => null,
      usage: () => ({ pct, reason: null, at: NOW }),
      readPrevious: () => ({ state: 'headroom' }),
      writeJson: (o) => { written = o }, push: async () => {},
      ...(holdOverride ? { holdOverride } : {}),
    },
  }
}
test('run: the override moves the hold, capacity.json limits carry the value and source', async () => {
  const h = harness(() => target(97), 93)
  await cap.run(h.deps)
  assert.equal(h.written.state, 'headroom')
  assert.equal(h.written.limits.holdUsagePct, 97)
  assert.equal(h.written.limits.holdUsagePctSource, 'override file')
  assert.equal(h.written.limits.holdUsagePctUntil, RESET)
  const over = harness(() => target(97), 97)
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

test('run: the reading is judged against the effective line (a 93 under a 97 target is valid only for 45 minutes; a failed probe then holds, never headroom)', async () => {
  let seen
  const h = harness(() => target(97), null)
  h.deps.usage = (line) => { seen = line; return { pct: null, reason: 'stale' } }
  await cap.run(h.deps)
  assert.equal(seen, 97)
  assert.equal(h.written.state, 'hold')
  assert.match(h.written.reason, /unknown while the target is 97%/)
  const lowered = harness(() => target(80), 85)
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
  assert.equal(cap.readWeeklyUsage('x', reading(93), { now: NOW, holdPct: 97 }).reason, 'stale') // under a 97 line the 45-minute rule applies
  const h = harness(() => target(97), null)
  h.deps.readPrevious = () => ({ state: 'headroom', weeklyUsage: 93, weeklyUsageAt: NOW - 3 * 3600e3 })
  await cap.run(h.deps)
  assert.equal(h.written.weeklyUsage, null) // not kept: stale under the 97 line
})

test('production wiring: usage(holdPct) judges the reading against the effective line', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-usage-'))
  try {
    fs.mkdirSync(path.join(home, '.herdr-jobs'))
    fs.writeFileSync(path.join(home, '.herdr-jobs', 'state.json'), JSON.stringify({ usage: { pct: 93, at: NOW - 3 * 3600e3 } }))
    const d = cap.productionDeps({ home, pushOps: async () => {}, now: NOW })
    assert.equal(d.usage(90).pct, 93)
    assert.equal(d.usage(97).reason, 'stale')
  } finally { fs.rmSync(home, { recursive: true, force: true }) }
})
test('errorRecord carries a reading valid under the lowest allowed target (50), so a lowered line does not lose it', () => {
  const at = NOW - 3 * 3600e3
  const r = cap.errorRecord(null, new Error('x'), NOW, { weeklyUsage: 85, weeklyUsageAt: at })
  assert.equal(r.weeklyUsage, 85)
})

// Row 1.568: the last reading of the week outlives its validity, and a raised line trusts a reading for 45 minutes only.
const MIN = 60e3
const AT99 = () => target(99)
/** One run over the capacity.json the run before it wrote; `usage` is what the state file holds then. */
async function step(file, { at, line, usage, push }) {
  let written
  await cap.run({
    now: at, read: () => ({ load1: 3, cores: 10, freeGb: 8, diskFreeGb: 100, backup: null, idlePct: null }), working: () => 2, queue: () => null,
    holdOverride: () => (line ? line() : null), readPrevious: () => file, writeJson: (o) => { written = JSON.parse(JSON.stringify(o)) },
    usage: (holdPct) => cap.readWeeklyUsage('x', () => JSON.stringify({ usage }), { now: at, holdPct }), push: push ?? (async () => {}),
  })
  return written
}
test('under a raised line a reading counts for 45 minutes: at 45 it is headroom, past it the last reading is judged against 90', async () => {
  // Herdr's own cycle is 32 to 36 minutes: a healthy one must not hold.
  assert.equal((await step(null, { at: NOW, line: AT99, usage: { pct: 96, at: NOW - 36 * MIN } })).state, 'headroom')
  const usage = { pct: 96, at: NOW - 45 * MIN }
  assert.equal((await step(null, { at: NOW, line: AT99, usage })).state, 'headroom')
  const late = await step(null, { at: NOW + 1, line: AT99, usage })
  assert.equal(late.state, 'hold')
  assert.equal(late.freeSlots, 0)
  assert.match(late.reason, /was 96% at the last reading, too old for the 99% target, at or over 90%/)
  assert.deepEqual(late.weeklyUsageLast, usage)
  // the default line keeps its 2 hours
  assert.equal(cap.readWeeklyUsage('x', () => JSON.stringify({ usage: { pct: 80, at: NOW - 2 * 3600e3 } }), { now: NOW }).pct, 80)
})
test('under a raised line, failed probes after a 96 hold once it is over 45 minutes old', async () => {
  let file = await step(null, { at: NOW, line: AT99, usage: { pct: 96, at: NOW } })
  assert.equal(file.state, 'headroom')
  file = await step(file, { at: NOW + 15 * MIN, line: AT99, usage: { pct: null, at: NOW + 15 * MIN } })
  assert.equal(file.state, 'headroom') // still fresh
  file = await step(file, { at: NOW + 60 * MIN, line: AT99, usage: { pct: null, at: NOW + 35 * MIN } })
  assert.equal(file.state, 'hold')
})
test('under a raised line, a reading below 90 leaves the machine rules for 2 hours, then holds as unknown; one at exactly 90 holds', async () => {
  const at = NOW - 2 * 3600e3
  assert.equal((await step(null, { at: NOW, line: AT99, usage: { pct: 89, at } })).state, 'headroom')
  assert.equal((await step(null, { at: NOW, line: AT99, usage: { pct: 90, at } })).state, 'hold')
  // A dead probe: Herdr writes null with a fresh time on every run, and the last reading is days old.
  for (const last of [{ pct: 89, at: at - 1 }, { pct: 89, at: NOW - 30 * 3600e3 }]) {
    const dead = await step({ weeklyUsageLast: last }, { at: NOW, line: AT99, usage: { pct: null, at: NOW } })
    assert.equal(dead.state, 'hold')
    assert.match(dead.reason, /unknown while the target is 99%/)
    assert.deepEqual(dead.weeklyUsageLast, last)
  }
})
test('a 93 that expired under a raised line holds when the line returns to 90, through failed runs and failed probes', async () => {
  const none = (at) => ({ pct: null, at })
  let file = await step(null, { at: NOW, line: AT99, usage: { pct: 93, at: NOW } })
  file = await step(file, { at: NOW + 3 * 3600e3, line: AT99, usage: none(NOW + 3 * 3600e3) })
  assert.equal(file.weeklyUsage, null)
  assert.deepEqual(file.weeklyUsageLast, { pct: 93, at: NOW })
  file = cap.errorRecord(file.lastPushedState, new Error('x'), NOW + 4 * 3600e3, file)
  file = await step(file, { at: NOW + 30 * 3600e3, line: null, usage: none(NOW + 30 * 3600e3) })
  assert.equal(file.state, 'hold')
  assert.equal(file.weeklyUsage, 93)
  assert.match(file.reason, /weekly usage at 93%, at or over 90%/)
  // a lowered line judges it too
  assert.equal((await step({ weeklyUsageLast: { pct: 85, at: NOW } }, { at: NOW + 30 * 3600e3, line: () => target(80), usage: none(0) })).state, 'hold')
})
test('the weekly reset drops the last reading', async () => {
  const at = Date.parse(RESET)
  const file = await step({ weeklyUsageLast: { pct: 95, at: at - 1 } }, { at, line: null, usage: { pct: null, at } })
  assert.equal(file.state, 'headroom')
  assert.equal(file.weeklyUsageLast, null)
  assert.equal(cap.errorRecord(null, new Error('x'), at, { weeklyUsageLast: { pct: 95, at: at - 1 } }).weeklyUsageLast, undefined)
})
test('lastReading: the newest of the week, never a future-dated or malformed one', () => {
  const ok = { pct: 91, at: NOW - 3600e3 }
  assert.deepEqual(cap.lastReading([undefined, null, {}, { pct: 95, at: NOW - 2 * 3600e3 }, ok, { pct: 99, at: NOW + 3600e3 }, { pct: '99', at: NOW }, { pct: 99, at: 'now' }, { pct: 5000, at: NOW }], NOW), ok)
  assert.equal(cap.lastReading([], NOW), null)
})
test('a state file older than what this check last saw does not win over it', async () => {
  const file = await step({ weeklyUsageLast: { pct: 93, at: NOW - 10 * MIN } }, { at: NOW, line: null, usage: { pct: 60, at: NOW - 60 * MIN } })
  assert.equal(file.state, 'hold')
  assert.equal(file.weeklyUsage, 93)
})

test('a moved hold line is pushed once: start, lapse, a failed run between, and a refused push is sent again', async () => {
  const said = []
  let up = true
  const push = async (t) => { if (/usage line/.test(t)) said.push(t); return up ? undefined : false }
  const usage = (at) => ({ pct: 20, at })
  let file = await step(null, { at: NOW, usage: usage(NOW), push })
  assert.deepEqual(said, [], 'the plain default is no news on a first run')
  up = false
  file = await step(file, { at: NOW + MIN, line: AT99, usage: usage(NOW), push })
  up = true
  file = await step(file, { at: NOW + 2 * MIN, line: AT99, usage: usage(NOW), push })
  file = await step(file, { at: NOW + 3 * MIN, line: AT99, usage: usage(NOW), push })
  const on = 'weekly usage line: 99% (override file) until Fri 25 Dec, 05:00 ET'
  assert.deepEqual(said, [on, on])
  file = cap.errorRecord(file.lastPushedState, new Error('x'), NOW + 4 * MIN, file)
  file = await step(file, { at: NOW + 5 * MIN, line: AT99, usage: usage(NOW), push })
  assert.equal(said.length, 2, 'a failed run in between says nothing again')
  file = await step(file, { at: NOW + 6 * MIN, line: () => f('{oops'), usage: usage(NOW), push })
  assert.equal(said.at(-1), 'weekly usage line: 90% (default: override file is not valid JSON)')
  file = await step(file, { at: NOW + 7 * MIN, usage: usage(NOW), push }) // same line, another source
  assert.equal(said.at(-1), 'weekly usage line: 90% (default: no override file)')
  assert.equal(said.length, 4)
  const until = (iso) => () => f(`{"holdUsagePct":99,"until":"${iso}"}`)
  file = await step(file, { at: NOW + 8 * MIN, line: until('2026-12-22T10:00:00Z'), usage: usage(NOW), push })
  file = await step(file, { at: NOW + 9 * MIN, line: until('2026-12-23T10:00:00Z'), usage: usage(NOW), push }) // same line and source, another end
  assert.deepEqual(said.slice(4), ['weekly usage line: 99% (override file) until Tue 22 Dec, 05:00 ET', 'weekly usage line: 99% (override file) until Wed 23 Dec, 05:00 ET'])
})
test('a capacity.json from before the memo: its own limits are what the owner knows', async () => {
  const said = []
  const push = async (t) => { said.push(t) }
  const limits = { holdUsagePct: 99, holdUsagePctSource: 'override file', holdUsagePctUntil: RESET }
  await step({ lastPushedState: 'headroom', limits }, { at: NOW, line: AT99, usage: { pct: 20, at: NOW }, push })
  assert.deepEqual(said, [])
  await step({ lastPushedState: 'headroom', limits }, { at: NOW, usage: { pct: 20, at: NOW }, push })
  assert.deepEqual(said, ['weekly usage line: 90% (default: no override file)'])
  assert.equal(cap.holdMemo({ limits: { holdUsagePct: 90, holdUsagePctSource: 'default: failed run' } }), null)
})
