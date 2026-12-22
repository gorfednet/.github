import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { THRESHOLDS, LIMIT_KEYS, errorRecord, limits, classify, parseTmutil, parseTopIdle, parseHerdrWorking, addWorking, detectBackup, parseVmStat, countWorking, run, message, afterRun, loadHelpers, opsPush, ntfyErrorText } from '../capacity.mjs'

const base = { cores: 10, freeGb: 8, working: 2, load1: 3 }

// Compared with THRESHOLDS, never with literals: install.sh runs these first, so a pinned number would make lowering a limit more than 1 line (row 1.587).
const { maxWorking, maxBuilders } = THRESHOLDS
test('headroom: low load, memory, few sessions; slots capped at maxBuilders', () => {
  assert.ok(maxWorking - base.working > maxBuilders, 'the builder cap is what binds here')
  assert.deepEqual(classify(base), { state: 'headroom', freeSlots: maxBuilders })
  assert.equal(classify({ ...base, working: maxWorking - 2 }).freeSlots, Math.min(2, maxBuilders))
  assert.equal(classify({ ...base, working: maxWorking - 1 }).freeSlots, 1)
})
test('steady between thresholds', () => {
  assert.equal(classify({ ...base, load1: 8 }).state, 'steady')
  assert.equal(classify({ ...base, working: maxWorking }).state, 'steady')
  assert.equal(classify({ ...base, load1: 7 }).state, 'steady') // 0.7 x cores is not headroom
})
test('Desk ceiling of maxWorking sessions (row 1.291): one under still has headroom, at it has none, 5 is no longer a limit', () => {
  assert.equal(classify({ ...base, working: 5 }).state, 'headroom')
  assert.equal(classify({ ...base, working: maxWorking - 1 }).state, 'headroom')
  assert.equal(classify({ ...base, working: maxWorking }).state, 'steady')
})
test('hold on load over cores or under 4 GB', () => {
  assert.equal(classify({ ...base, load1: 10.5 }).state, 'hold')
  assert.equal(classify({ ...base, freeGb: 3.9 }).state, 'hold')
  assert.equal(classify({ ...base, load1: 10 }).state, 'steady')
})
test('vm_stat: free plus inactive pages', () => {
  const t = 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:   131072.\nPages inactive:   131072.\n'
  assert.equal(parseVmStat(t), 4)
  assert.throws(() => parseVmStat('nonsense'))
})
test('countWorking skips archived and idle sessions', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-'))
  fs.mkdirSync(path.join(d, 'a', 'b'), { recursive: true })
  const now = 1_000_000_000
  const w = (n, o) => fs.writeFileSync(path.join(d, 'a', 'b', `local_${n}.json`), JSON.stringify(o))
  w(1, { isArchived: false, lastActivityAt: now - 1000 })
  w(2, { isArchived: true, lastActivityAt: now - 1000 })
  w(3, { isArchived: false, lastActivityAt: now - 3_600_000 })
  assert.equal(countWorking(d, now), 1)
  assert.equal(countWorking(path.join(d, 'missing'), now), null)
  w(6, { isArchived: true, lastActivityAt: 'garbage' })
  assert.equal(countWorking(d, now), 1) // an archived file's bad timestamp is irrelevant
})
function harness(prevState, inputs) {
  const pushes = []
  let written
  return {
    pushes,
    get written() { return written },
    deps: {
      now: 0,
      read: () => ({ load1: inputs.load1, cores: inputs.cores, freeGb: inputs.freeGb, backup: inputs.backup, idlePct: inputs.idlePct }),
      working: () => inputs.working,
      queue: () => 3,
      readPrevious: () => (prevState ? { state: prevState } : null),
      writeJson: (o) => { written = o },
      push: async (t) => { pushes.push(t) },
    },
  }
}
test('pushes on a state change only', async () => {
  const h = harness('steady', base)
  await run(h.deps)
  assert.deepEqual(h.pushes, [`headroom for ${maxBuilders}, 3 queued`])
  assert.equal(h.written.state, 'headroom')
  const same = harness('headroom', base)
  await run(same.deps)
  assert.deepEqual(same.pushes, [])
  const hold = harness('headroom', { ...base, load1: 12 })
  await run(hold.deps)
  assert.deepEqual(hold.pushes, ['overloaded, hold'])
})
test('a live session with an unreadable timestamp makes the count unknown', () => {
  const mk = (extra) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-'))
    fs.writeFileSync(path.join(d, 'local_1.json'), JSON.stringify({ isArchived: false, lastActivityAt: 1_000_000_000 - 1000 }))
    extra(d)
    return d
  }
  const now = 1_000_000_000
  const put = (name, body) => (d) => fs.writeFileSync(path.join(d, name), body)
  assert.equal(countWorking(mk(put('local_2.json', JSON.stringify({ isArchived: false, lastActivityAt: '2026-11-13T10:00:00Z' }))), now), null)
  assert.equal(countWorking(mk(put('local_2.json', JSON.stringify({ isArchived: false }))), now), null)
  assert.equal(countWorking(mk(put('local_2.json', '{broken')), now), null)
  assert.equal(countWorking(mk(() => {}), now), 1) // near miss: all readable stays a real count
})
test('a store whose files carry no usable timestamp is unknown, not zero', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-'))
  fs.writeFileSync(path.join(d, 'local_1.json'), JSON.stringify({ isArchived: true, lastActivityAt: '2026-11-13T10:00:00Z' }))
  assert.equal(countWorking(d, 1_000_000_000), null)
})
test('an unlistable subdirectory makes the count unknown', { skip: process.getuid?.() === 0 }, () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-'))
  fs.mkdirSync(path.join(d, 'ok')); fs.mkdirSync(path.join(d, 'locked'))
  fs.writeFileSync(path.join(d, 'ok', 'local_1.json'), JSON.stringify({ isArchived: false, lastActivityAt: 1_000_000_000 }))
  fs.writeFileSync(path.join(d, 'locked', 'local_2.json'), JSON.stringify({ isArchived: false, lastActivityAt: 1_000_000_000 }))
  fs.chmodSync(path.join(d, 'locked'), 0)
  try { assert.equal(countWorking(d, 1_000_000_000), null) } finally { fs.chmodSync(path.join(d, 'locked'), 0o755) }
})
test('a failed first push (lastPushedState null) is retried', async () => {
  const h = harness(null, base)
  h.deps.push = async (t) => { h.pushes.push(t); return false }
  const first = await run(h.deps)
  assert.equal(first.lastPushedState, null)
  h.deps.readPrevious = () => first
  await run(h.deps)
  assert.equal(h.pushes.length, 2)
})
test('unknown session count never reports headroom', () => {
  assert.equal(classify({ ...base, working: null }).state, 'steady')
  assert.equal(classify({ ...base, working: null, load1: 11 }).state, 'hold')
})
// A backup's disk waits inflate the load average (16 November 2026: load 25 to 38 on 10 cores, CPU 56% idle).
const backingUp = { ...base, load1: 30, backup: 'Time Machine', idlePct: 56, freeGb: 35 }
test('backup, high load, idle CPU: headroom (load is ignored)', () => {
  assert.deepEqual(classify(backingUp), { state: 'headroom', freeSlots: maxBuilders })
  assert.equal(classify({ ...backingUp, backup: 'Backblaze' }).state, 'headroom')
  assert.equal(classify({ ...backingUp, idlePct: 40 }).state, 'headroom') // 40% is the floor, as in builder-ok
  assert.equal(classify({ ...backingUp, working: maxWorking }).state, 'steady') // slots still cap it
  assert.equal(classify({ ...backingUp, working: null }).state, 'steady')
})
test('backup, busy CPU or low memory: hold', () => {
  assert.equal(classify({ ...backingUp, idlePct: 39.9 }).state, 'hold')
  assert.equal(classify({ ...backingUp, backup: 'Backblaze', idlePct: 10 }).state, 'hold')
  assert.equal(classify({ ...backingUp, load1: 1, idlePct: 10 }).state, 'hold') // low load does not rescue a busy CPU
  assert.equal(classify({ ...backingUp, freeGb: 3.9 }).state, 'hold')
})
test('no backup, high load: hold, whatever the idle figure says', () => {
  assert.equal(classify({ ...base, load1: 30, idlePct: 56 }).state, 'hold')
  assert.equal(classify({ ...base, load1: 30, backup: null, idlePct: 56 }).state, 'hold')
})
test('backup running but idle unreadable: the load rule applies', () => {
  assert.equal(classify({ ...backingUp, idlePct: null }).state, 'hold')
  assert.equal(classify({ ...backingUp, idlePct: undefined }).state, 'hold')
  assert.equal(classify({ ...backingUp, idlePct: NaN }).state, 'hold')
  assert.equal(classify({ ...backingUp, idlePct: '56' }).state, 'hold') // not a number
  assert.equal(classify({ ...backingUp, load1: 3, idlePct: null }).state, 'headroom') // and a low load still passes it
})
test('tmutil status: Running = 1 only', () => {
  assert.equal(parseTmutil('Backup session status:\n{\n    ClientID = "com.apple.backupd";\n    Running = 1;\n}'), true)
  assert.equal(parseTmutil('{\n    Running = 0;\n}'), false)
  assert.equal(parseTmutil('{\n    Running = 10;\n}'), false)
  assert.equal(parseTmutil(''), false)
  assert.equal(parseTmutil(undefined), false)
})
const cpu = (...idle) => idle.map((i) => `Processes: 1\nCPU usage: ${100 - i}% user, 0.0% sys, ${i}% idle\nPhysMem: 1G\n`).join('')
test('top: median of the samples after the first (the since-boot one)', () => {
  assert.equal(parseTopIdle(cpu(10, 70, 80, 75)), 75)
  assert.equal(parseTopIdle(cpu(10, 70, 80, 75, 90)), 77.5)
  assert.equal(parseTopIdle('nothing here'), null)
  assert.equal(parseTopIdle(''), null)
})
test('top: one spike among calm samples reads calm (2 December 2026: 9.4 then 71 to 83)', () => {
  assert.equal(parseTopIdle(cpu(50, 78, 9.4, 83, 71, 80)), 78)
  assert.equal(parseTopIdle(cpu(50, 9.4, 78, 83, 71, 80)), 78) // wherever the spike falls
  assert.equal(classify({ ...backingUp, idlePct: parseTopIdle(cpu(50, 78, 83, 71, 80, 9.4)) }).state, 'headroom')
})
test('top: a comma-decimal sample is unknown, never its fraction (9,71% idle is not 71)', () => {
  const comma = 'CPU usage: 1,0% user, 0,0% sys, 9,71% idle\n'
  assert.equal(parseTopIdle(cpu(50, 80, 80, 80) + comma), null)
  assert.equal(parseTopIdle(cpu(50, 80, 80) + comma), null) // would read 80 (3 usable) on the old regex
})
test('top: a sustained load still holds', () => {
  assert.equal(parseTopIdle(cpu(50, 20, 15, 9, 30, 25)), 20)
  assert.equal(classify({ ...backingUp, idlePct: parseTopIdle(cpu(50, 20, 15, 9, 30, 25)) }).state, 'hold')
  assert.equal(classify({ ...backingUp, idlePct: parseTopIdle(cpu(50, 78, 20, 15, 30, 25)) }).state, 'hold') // 3 of 5 low: median low
})
test('top: too few or garbled samples are unknown, so the load rule holds a high load', () => {
  assert.equal(parseTopIdle(cpu(50, 80, 80)), null) // 2 usable
  assert.equal(parseTopIdle(cpu(50)), null)
  assert.equal(parseTopIdle(cpu(50, 80, 80, 80) + 'CPU usage: garbled\n'), null)
  assert.equal(classify({ ...backingUp, load1: 41, idlePct: parseTopIdle(cpu(50, 80)) }).state, 'hold')
})
test('Herdr working: Claude Code terminals with status working; unreadable is unknown', () => {
  const hc = JSON.stringify({ terminals: [
    { agent: 'zsh', state: 'live', status: 'working' },
    { agent: 'claude-code', state: 'live', status: 'working' }, { agent: 'claude-code', state: 'live', status: 'working' },
    { agent: 'claude-code', state: 'live', status: 'done' }, { agent: 'claude-code', state: 'live' },
  ] })
  assert.equal(parseHerdrWorking(hc), 2)
  assert.equal(parseHerdrWorking('{"terminals":[]}'), 0)
  assert.equal(parseHerdrWorking(''), null)
  assert.equal(parseHerdrWorking('{"nope":1}'), null)
  assert.equal(parseHerdrWorking('not json'), null)
})
test('working total adds Herdr to the app count; either unknown is unknown', () => {
  assert.equal(addWorking(1, 7), 8)
  assert.equal(classify({ ...base, working: addWorking(1, maxWorking - 2) }).state, 'headroom') // one under the ceiling
  assert.equal(addWorking(0, 0), 0)
  assert.equal(addWorking(null, 3), null)
  assert.equal(addWorking(3, null), null)
  assert.equal(classify({ ...base, working: addWorking(1, maxWorking - 1) }).state, 'steady') // at the ceiling: no slots
})
test('detectBackup: Time Machine, then Backblaze; any failed probe is not a backup', () => {
  const run = (tm, bz) => detectBackup((cmd) => {
    const v = cmd === 'tmutil' ? tm : bz
    if (v instanceof Error) throw v
    return v
  })
  assert.equal(run('Running = 1;', new Error('none')), 'Time Machine')
  assert.equal(run('Running = 0;', '4242\n'), 'Backblaze')
  assert.equal(run(new Error('tmutil failed'), '4242\n'), 'Backblaze')
  assert.equal(run('Running = 0;', new Error('exit 1')), null)
  assert.equal(run(new Error('tmutil failed'), new Error('pgrep failed')), null)
  assert.equal(run('Running = 0;', ''), null)
})
test('run reports the backup and idle figure, and the backup lifts the hold', async () => {
  const h = harness('hold', backingUp)
  const out = await run(h.deps)
  assert.equal(out.state, 'headroom')
  assert.equal(out.backup, 'Time Machine')
  assert.equal(out.idlePct, 56)
  assert.equal((await run(harness('hold', base).deps)).backup, null)
})
test('a failed push is retried next run; a successful one is not repeated', async () => {
  const h = harness('steady', base)
  h.deps.push = async (t) => { h.pushes.push(t); return false }
  const first = await run(h.deps)
  assert.equal(first.lastPushedState, 'steady')
  h.deps.readPrevious = () => first
  await run(h.deps)
  assert.equal(h.pushes.length, 2)
  h.deps.push = async (t) => { h.pushes.push(t) }
  const ok = await run(h.deps)
  assert.equal(ok.lastPushedState, 'headroom')
  h.deps.readPrevious = () => ok
  await run(h.deps)
  assert.equal(h.pushes.length, 3)
})
test('a first run with no previous file into headroom pushes', async () => {
  const h = harness(null, base)
  await run(h.deps)
  assert.equal(h.pushes.length, 1)
})
test('steady has no message, so a change into steady pushes nothing', async () => {
  const h = harness('headroom', { ...base, load1: 8 })
  await run(h.deps)
  assert.deepEqual(h.pushes, [])
  assert.equal(message({ state: 'steady' }), null)
})

test('after a failed run, recovery into an already-announced state does not push again', async () => {
  const err = errorRecord('hold', new Error('vm_stat odd'), 0)
  assert.equal(err.state, 'unknown')
  const h = harness(null, { ...base, load1: 12 })
  h.deps.readPrevious = () => err
  await run(h.deps)
  assert.deepEqual(h.pushes, [])
})

// Plan row 1.13: the heartbeat ping and the 70%/90% weekly-usage pushes ride on each run.
const homeWith = (pct) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-home-'))
  fs.mkdirSync(path.join(home, '.herdr-jobs'))
  fs.writeFileSync(path.join(home, '.herdr-jobs', 'state.json'), JSON.stringify({ usage: { pct } }))
  return home
}
const fakeHelpers = async (calls) => {
  const real = await loadHelpers()
  return {
    usage: real.usage,
    heartbeat: {
      ping: async (name, o) => (calls.push(['ping', name, o?.ok ?? true]), { sent: true }),
      pushOffbox: async (text) => (calls.push(['offbox', text]), { sent: true }),
    },
  }
}

test('afterRun: planted 90% usage pushes once on both paths, records it, then pings capacity', async () => {
  const home = homeWith(90)
  const calls = []
  const helpers = await fakeHelpers(calls)
  const ops = []
  const r = await afterRun({ helpers, home, pushOps: async (t) => { ops.push(t) } })
  assert.equal(r.usage.action, 'pushed')
  assert.deepEqual(ops, ['weekly usage at 90% (passed 90%)'])
  assert.deepEqual(calls.map((c) => c[0]), ['offbox', 'ping'])
  assert.deepEqual(calls[1], ['ping', 'capacity', true])
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, '.desk', 'usage-alerts.json'), 'utf8')).fired, [70, 90])
  const again = await afterRun({ helpers, home, pushOps: async (t) => { ops.push(t) } })
  assert.equal(again.usage.action, 'none')
  assert.equal(ops.length, 1, 'no second push for the same week')
})

test('afterRun: under 70% pushes nothing and still pings', async () => {
  const calls = []
  const r = await afterRun({ helpers: await fakeHelpers(calls), home: homeWith(27), pushOps: async () => assert.fail('no push under 70%') })
  assert.equal(r.usage.action, 'none')
  assert.deepEqual(calls.map((c) => c[0]), ['ping'])
})

test('afterRun: a stale installed tool pushes once on both paths, a throwing check still pings', async () => {
  const home = homeWith(27)
  const calls = []
  const base = await fakeHelpers(calls)
  const drift = { checkInstalledDrift: async ({ push }) => ((await push('installed tools behind main: x')) ? { action: 'pushed' } : { action: 'push-failed' }) }
  const ops = []
  const r = await afterRun({ helpers: { ...base, drift }, home, pushOps: async (t) => { ops.push(t) } })
  assert.equal(r.drift.action, 'pushed')
  assert.deepEqual(ops, ['installed tools behind main: x'])
  assert.deepEqual(calls.map((c) => c[0]), ['ping', 'offbox'], 'the ping goes before the check')
  const calls2 = []
  const boom = { checkInstalledDrift: async () => { throw new Error('git exploded\nsecond line') } }
  const bare = { checkInstalledDrift: async () => { throw 'a bare string' } }
  assert.deepEqual((await afterRun({ helpers: { ...(await fakeHelpers([])), drift: bare }, home, pushOps: async () => {} })).drift, { action: 'error', reason: 'a bare string' })
  const r2 = await afterRun({ helpers: { ...(await fakeHelpers(calls2)), drift: boom }, home, pushOps: async () => {} })
  assert.deepEqual(r2.drift, { action: 'error', reason: 'git exploded' })
  assert.deepEqual(calls2.map((c) => c[0]), ['ping'], 'the dead-man ping is not held back by the check')
})

test('loadHelpers: a drift helper that fails to import is null and the run still pings', async (t) => {
  const importer = async (p) => { if (p.includes('installedDrift')) throw new SyntaxError('broken helper\nat line 2'); return {} }
  const stderr = t.mock.method(console, 'error', () => {})
  const h = await loadHelpers(path.join(import.meta.dirname, '..'), importer)
  assert.equal(stderr.mock.calls.length, 1)
  assert.match(stderr.mock.calls[0].arguments[0], /^\d{4}-\d\d-\d\dT[\d:.]+Z capacity: lib\/installedDrift\.mjs failed to load: broken helper$/)
  assert.equal(h.drift, null)
  assert.ok(h.heartbeat && h.usage, 'the other helpers still load')
  const calls = []
  const r = await afterRun({ helpers: { ...(await fakeHelpers(calls)), drift: h.drift }, home: homeWith(27), pushOps: async () => {}, log: () => {} })
  assert.equal(r.drift, null)
  assert.deepEqual(calls.map((c) => c[0]), ['ping'])
})

test('loadHelpers: the installed lib/ copy first, the repository path otherwise, null when neither', async () => {
  const seen = []
  const importer = async (p) => (seen.push(p), {})
  const repo = await loadHelpers(path.join(import.meta.dirname, '..'), importer)
  assert.ok(repo.heartbeat && repo.usage && repo.drift)
  assert.ok(seen.some((p) => p.endsWith(path.join('ship-bot', 'lib', 'heartbeat.mjs'))), seen.join(' '))
  const app = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-app-'))
  fs.mkdirSync(path.join(app, 'lib'))
  fs.writeFileSync(path.join(app, 'lib', 'heartbeat.mjs'), '')
  seen.length = 0
  const installed = await loadHelpers(app, importer)
  assert.ok(installed.heartbeat)
  assert.equal(installed.usage, null, 'a missing helper is null, never a throw')
  assert.deepEqual(seen, [path.join(app, 'lib', 'heartbeat.mjs')])
  const logs = []
  const r = await afterRun({ helpers: installed.usage ? installed : { heartbeat: null, usage: null }, home: homeWith(95), pushOps: async () => {}, log: (l) => logs.push(l) })
  assert.deepEqual(r, { usage: null, drift: null, ping: null })
  assert.equal(logs.length, 3)
})

// Production wiring (row 1.232): the real command path, with a stub in place of hc (the HC env override) and a recording exec for top.
import fsMod from 'node:fs'
import osMod from 'node:os'
import pathMod from 'node:path'
import { spawnSync } from 'node:child_process'
import { productionDeps, backupInputs } from '../capacity.mjs'
function stubHome(script) {
  const home = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'capacity-hc-'))
  const hc = pathMod.join(home, 'hc-stub')
  fsMod.writeFileSync(hc, `#!/bin/sh\n${script}\n`, { mode: 0o755 })
  return { home, hc }
}
const sessionsJson = JSON.stringify({ terminals: [
  { agent: 'claude-code', state: 'live', status: 'working' }, { agent: 'claude-code', state: 'live', status: 'working' },
  { agent: 'claude-code', state: 'live', status: 'done' }, { agent: 'claude-code', state: 'dead', status: 'working' }, { agent: 'zsh', state: 'live' },
] })
test('Herdr working: every entry needs a string agent, and only live terminals count', () => {
  assert.equal(parseHerdrWorking(sessionsJson), 2) // the dead one is not counted
  assert.equal(parseHerdrWorking('{"terminals":[{"agent":"claude-code","state":"live","status":"working"},null]}'), null)
  assert.equal(parseHerdrWorking('{"terminals":[{"agent":"claude-code","state":"live","status":"working"},"t3"]}'), null)
  assert.equal(parseHerdrWorking('{"terminals":[{"agent":"claude-code","state":"live","status":"working"},{"state":"live"}]}'), null) // no agent
  assert.equal(parseHerdrWorking('{"terminals":[{"agent":7,"state":"live"}]}'), null)
})
test('production wiring: workingHerdr runs the HC command and parses its JSON', () => {
  const { home, hc } = stubHome(`[ "$1" = ls ] || exit 2\ncat <<'EOF2'\n${sessionsJson}\nEOF2`)
  try {
    const d = productionDeps({ home, pushOps: async () => {}, env: { HC: hc } })
    assert.equal(d.workingHerdr(), 2)
  } finally { fsMod.rmSync(home, { recursive: true, force: true }) }
})
test('production wiring: an HC stub that prints a non-JSON table, fails, or is missing reads unknown', () => {
  for (const script of ['echo "ADDRESS AGENT STATUS"; echo "t1 claude-code working"', 'exit 3']) {
    const { home, hc } = stubHome(script)
    try { assert.equal(productionDeps({ home, pushOps: async () => {}, env: { HC: hc } }).workingHerdr(), null) } finally { fsMod.rmSync(home, { recursive: true, force: true }) }
  }
  assert.equal(productionDeps({ home: '/nonexistent-home', pushOps: async () => {}, env: { HC: '/nonexistent/hc' } }).workingHerdr(), null)
})
test('production wiring: a non-JSON hc makes working unknown, so the state is at most steady', async () => {
  const { home, hc } = stubHome('echo "t1 claude-code working"')
  try {
    const d = productionDeps({ home, pushOps: async () => {}, env: { HC: hc } })
    d.workingApp = () => 1
    assert.equal(d.workingHerdr(), null)
    const h = harness(null, { ...base, working: 0 })
    h.deps.workingApp = d.workingApp
    h.deps.workingHerdr = d.workingHerdr
    const out = await run(h.deps)
    assert.equal(out.working, null)
    assert.equal(out.sessionsKnown, false)
    assert.equal(out.state, 'steady')
    assert.equal(out.workingApp, 1)
    assert.equal(out.workingHerdr, null)
  } finally { fsMod.rmSync(home, { recursive: true, force: true }) }
})
test('run records workingApp and workingHerdr beside working', async () => {
  const h = harness(null, base)
  h.deps.workingApp = () => 1
  h.deps.workingHerdr = () => 7
  const out = await run(h.deps)
  assert.equal(out.working, 8)
  assert.equal(out.workingApp, 1)
  assert.equal(out.workingHerdr, 7)
})
test('production wiring: the top call is 6 samples 5 seconds apart with a timeout that covers them', () => {
  const calls = []
  const exec = (cmd, args, timeout) => {
    calls.push({ cmd, args, timeout })
    if (cmd === 'tmutil') return 'Running = 1;'
    return cpu(50, 78, 9.4, 83, 71, 80)
  }
  const out = backupInputs(exec)
  const top = calls.find((c) => c.cmd === 'top')
  assert.deepEqual(top.args, ['-l', '6', '-n', '0', '-s', '5'])
  assert.ok(top.timeout >= 6 * 5 * 1000, 'timeout must cover the 25 s the samples take')
  assert.deepEqual(out, { backup: 'Time Machine', idlePct: 78 })
})

test('the default exec runs every probe under LC_ALL=C, so a comma-decimal locale cannot print 9,71% idle', () => {
  const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'capacity-path-'))
  const stub = (name, body) => fsMod.writeFileSync(pathMod.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  stub('tmutil', 'echo "Running = 1;"')
  stub('top', 'if [ "$LC_ALL" = C ]; then v=5.71; else v=5,71; fi\nfor i in 1 2 3 4 5 6; do echo "CPU usage: 20% user, 5% sys, $v% idle"; done')
  const saved = { PATH: process.env.PATH, LC_ALL: process.env.LC_ALL }
  process.env.PATH = `${dir}:${saved.PATH}`; process.env.LC_ALL = 'de_DE.UTF-8'
  try { assert.deepEqual(backupInputs(), { backup: 'Time Machine', idlePct: 5.71 }) } finally {
    process.env.PATH = saved.PATH
    if (saved.LC_ALL === undefined) delete process.env.LC_ALL; else process.env.LC_ALL = saved.LC_ALL
  }
})

test('limits (rows 1.300 and 1.355): the ceilings and Desk token points come from THRESHOLDS and nowhere else', () => {
  // Compared with THRESHOLDS, never with literals, so changing a number is a 1-line change to THRESHOLDS (row 1.355).
  assert.deepEqual(Object.keys(limits()), LIMIT_KEYS)
  for (const k of LIMIT_KEYS) assert.ok(Number.isInteger(limits()[k]) && limits()[k] > 0 && limits()[k] === THRESHOLDS[k], k)
  assert.deepEqual(limits({ ...THRESHOLDS, maxWorking: 7 }).maxWorking, 7)
  assert.deepEqual(limits({ ...THRESHOLDS, deskRotateTokens: 180_000 }).deskRotateTokens, 180_000)
  assert.ok(limits().atMacCeiling < limits().maxWorking)
  // Desk rotates before it's held, and a "leaving the Mac" turn rotates no later than any turn.
  assert.ok(limits().deskLeavingTokens <= limits().deskRotateTokens)
  assert.ok(limits().deskRotateTokens < limits().deskHoldTokens)
  // context-cap.py reads a hold under its 200,000 chat cap as unread; and no context window here is 1,000,000 deep,
  // so a hold past that is a typo that would never hold Desk at all.
  assert.ok(limits().deskHoldTokens >= 200_000 && limits().deskHoldTokens <= 1_000_000, 'deskHoldTokens in 200,000 to 1,000,000')
  assert.ok(limits().deskLeavingTokens >= 100_000, 'a leaving point under 100,000 is under a fresh Desk')
})

test('errorRecord keeps limits (row 1.300): a failed run must not make every ceiling unknown', () => {
  const r = errorRecord('headroom', new Error('boom'), Date.now())
  assert.equal(r.state, 'unknown')
  assert.deepEqual(r.limits, { ...limits(), holdUsagePctSource: 'default: failed run', holdUsagePctUntil: null })
})

test('ntfy failure line names the cause code and carries an ISO time (row 1.572), never the token', async () => {
  const lines = []
  const now = () => new Date('2026-12-20T15:04:05.000Z')
  const cause = Object.assign(new Error('connect ECONNREFUSED 192.0.2.1:443'), { code: 'ECONNREFUSED' })
  const fetchImpl = async () => { throw Object.assign(new TypeError('fetch failed Bearer tk_secret123'), { cause }) }
  const r = await opsPush('hi', { tokenFile: 'x', fetchImpl, readFile: () => 'tk_secret123\n', err: (l) => lines.push(l), now })
  assert.equal(r, false)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /^2026-12-20T15:04:05\.000Z capacity: ntfy failed: TypeError: fetch failed Bearer \[REDACTED\]: cause ECONNREFUSED/)
  assert.ok(!lines[0].includes('tk_secret123'))
  assert.match(ntfyErrorText(new DOMException('timed out', 'TimeoutError')), /TimeoutError: timed out/)
})
test('ntfy HTTP refusal line is timed too; success logs nothing', async () => {
  const lines = []
  const now = () => new Date('2026-12-20T15:04:05.000Z')
  const mk = (res) => opsPush('hi', { tokenFile: 'x', fetchImpl: async () => res, readFile: () => { throw new Error('none') }, err: (l) => lines.push(l), now })
  assert.equal(await mk({ ok: false, status: 503 }), false)
  assert.equal(lines[0], '2026-12-20T15:04:05.000Z capacity: ntfy answered HTTP 503')
  assert.equal(await mk({ ok: true, status: 200 }), undefined)
  assert.equal(lines.length, 1)
})
test('ntfyErrorText removes the token value even without a Bearer prefix', () => {
  assert.ok(!ntfyErrorText(new Error('bad header "tk_abc"'), ['tk_abc']).includes('tk_abc'))
})
test('ntfyErrorText removes a token holding a CR or a newline whole, in the message and in the cause', () => {
  for (const token of ['tk_abc\rtk_def', 'tk_abc\ntk_def', 'tk_abc tk_def']) {
    for (const text of [`invalid header value "Bearer ${token}"`, `bad value ${token}`]) {
      const out = ntfyErrorText(new TypeError('fetch failed', { cause: new Error(text) }), [token]) + ntfyErrorText(new TypeError(text), [token])
      assert.ok(!/tk_/.test(out), JSON.stringify(out))
      assert.match(out, /\[REDACTED\]/)
    }
  }
})

test('production wiring (row 1.576): holdOverride reads ~/.desk/limits.json with its mtime; missing is null, a directory is unreadable', () => {
  const home = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'capacity-limits-'))
  try {
    const d = productionDeps({ home, pushOps: async () => {} })
    assert.equal(d.holdOverride(), null)
    fsMod.mkdirSync(pathMod.join(home, '.desk'))
    assert.equal(d.holdOverride(), null)
    fsMod.writeFileSync(pathMod.join(home, '.desk', 'limits.json'), '{"holdUsagePct":97}')
    const got = d.holdOverride()
    assert.equal(got.text, '{"holdUsagePct":97}')
    assert.ok(Math.abs(got.mtimeMs - Date.now()) < 60000)
    fsMod.rmSync(pathMod.join(home, '.desk', 'limits.json'))
    fsMod.mkdirSync(pathMod.join(home, '.desk', 'limits.json'))
    assert.equal(d.holdOverride(), undefined)
  } finally { fsMod.rmSync(home, { recursive: true, force: true }) }
})

test('a run that throws exits 1 with a timed stderr line and leaves an unknown capacity.json', () => {
  const home = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'capacity-fail-'))
  try {
    // An empty PATH: the first probe (sysctl) can't start. The home has no heartbeat URL, so nothing is sent.
    const r = spawnSync(process.execPath, [pathMod.join(import.meta.dirname, '..', 'capacity.mjs')], { env: { HOME: home, PATH: pathMod.join(home, 'none') }, encoding: 'utf8' })
    assert.equal(r.status, 1, r.stderr)
    assert.match(r.stderr, /^\d{4}-\d\d-\d\dT[\d:.]+Z capacity: failed /m)
    assert.equal(JSON.parse(fsMod.readFileSync(pathMod.join(home, '.desk', 'capacity.json'), 'utf8')).state, 'unknown')
  } finally { fsMod.rmSync(home, { recursive: true, force: true }) }
})
