#!/usr/bin/env node
// The hosted Actions spend meter's private job (plan row 1.863): a LaunchAgent on the Mac, every 4 hours, one or two GitHub
// calls a run. docs/actions-spend-meter.md has the state table, the files and how to turn it off.
//
//   actions-spend-meter.mjs               one run
//   actions-spend-meter.mjs --test-alert  send one line from invented numbers, marked TEST; the real memo isn't touched
//
// Nothing it reads may reach a public place: the figures go to the box's own ntfy topic and to files only this user can read,
// and the log says what happened, never a figure. install-spend-meter.sh copies it with the folders it imports from.
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { opsPush, stamped } from '../capacity/capacity.mjs'
import { ping, pushOffbox } from '../ship-bot/lib/heartbeat.mjs'
import { applyAlert, ghJson, isBlind, loadCap, readMemo, readMeter, withMemo } from './lib/actionsSpend.mjs'
import { isMain } from './lib/isMain.mjs'

const OWNER = 'gorfednet'
export const JOB = 'actions-spend'
/** The memo is kept twice, so one damaged file stops neither the clock nor the thresholds. */
export const MEMO_FILES = ['memo.json', 'memo.copy.json']
/** What the off-box topic gets, which is on a public service: no figure, no reason, and never which threshold. */
export const OFFBOX = { undelivered: 'spend meter: a line could not be delivered on the box', blind: 'spend meter: no usable reading for 24 hours', save: 'spend meter: it cannot save a file on the Mac' }

/** The newest good copy of the memo; null when there is no copy at all; `{}`, which no memo is, when there is one and none is good. */
export function readCopies(dir) {
  let found = false
  const good = []
  for (const name of MEMO_FILES) {
    try {
      const memo = JSON.parse(readFileSync(join(dir, name), 'utf8'))
      found = true
      if (memo && readMemo(memo, memo.month).readable && Number.isFinite(Date.parse(memo.savedAt))) good.push(memo)
    } catch (e) {
      if (e.code !== 'ENOENT') found = true
    }
  }
  good.sort((a, b) => Date.parse(b.savedAt) - Date.parse(a.savedAt))
  return good[0] ?? (found ? {} : null)
}

/** Replace a private file by rename, so a run never reads half of one. */
function save(file, value) {
  writeFileSync(`${file}.tmp`, `${JSON.stringify(value)}\n`, { mode: 0o600 })
  renameSync(`${file}.tmp`, file)
}

/** The private cap, or null: a missing or bad file is an unknown reading, and its own error text, which can quote it, goes nowhere. */
const capOrNull = (dir) => {
  try { return loadCap(join(dir, 'cap.json')) } catch { return null }
}

/**
 * One run. `read(cap)` gives the meter and `push(text, kind)` resolves true when a line was delivered. `ok` is the exit code
 * (0) and `healthy` is what the dead-man service hears, which is also false while the meter is blind.
 */
export async function run({ dir, now = new Date(), read, push }) {
  const memo = readCopies(dir)
  const meter = withMemo(read(capOrNull(dir)), memo)
  const result = await applyAlert(meter, push)
  if (!result.memo) throw new Error('the reading had no month to date figure and no reason')
  const unsaved = []
  const files = [...MEMO_FILES.map((name) => [name, { ...result.memo, savedAt: now.toISOString() }]), ['reading.json', meter]]
  for (const [name, value] of files) {
    try { mkdirSync(dir, { recursive: true, mode: 0o700 }); save(join(dir, name), value) } catch (e) { unsaved.push(`${name} (${e.code ?? e.name})`) }
  }
  if (unsaved.length) await push(`Hosted Actions spend meter can't save ${unsaved.join(', ')} on the Mac. Until it can save its memo, it may repeat a line or miss that it is blind.`, 'save')
  const ok = result.action !== 'push-failed' && !meter.memoUnreadable && unsaved.length === 0
  return {
    action: result.action,
    ...(meter.unknown === undefined ? {} : { unknown: meter.unknown }),
    ...(meter.memoUnreadable ? { memo: 'unreadable, repaired' } : {}),
    ...(unsaved.length ? { unsaved } : {}),
    ok,
    healthy: ok && !isBlind(meter),
  }
}

/**
 * ntfy `ops-report` on the box. Lines with no figure go to the off-box topic too, and either delivering counts. A threshold
 * line goes to the box alone: when that fails, the off-box topic hears that something waits, which is not a delivery.
 */
export function makePush({ home, fetchImpl = fetch, err = console.error }) {
  const titled = (url, init) => fetchImpl(url, { ...init, headers: { ...init.headers, Title: 'spend meter' } })
  return async (text, kind) => {
    const ops = (await opsPush(text, { tokenFile: join(home, '.ship-bot', 'ntfy.token'), fetchImpl: titled, err: (line) => err(line.replace('capacity: ', 'spend meter: ')) })) !== false
    const offbox = async (line) => (await pushOffbox(line, { home, fetchImpl, log: err })).sent === true
    if (kind in OFFBOX) return (await offbox(OFFBOX[kind])) || ops
    if (!ops) await offbox(OFFBOX.undelivered)
    return ops
  }
}

/** The test alert's numbers, invented: small enough that nobody takes them for the account's. */
const INVENTED = { cap: 10, spent: 7.2, projected: 8 }

/** Two runs on invented numbers in a folder of their own: the first must send one line and the second none. */
export async function testAlert({ push, now = new Date() }) {
  const dir = mkdtempSync(join(tmpdir(), 'spend-test-'))
  const sent = []
  const read = () => ({ month: now.toISOString().slice(0, 7), readAt: now.toISOString(), capUsd: INVENTED.cap, minutes: 1, spendUsd: INVENTED.spent, projectedUsd: INVENTED.projected, usedPct: 72, projectedPct: 80 })
  const once = () => run({ dir, now, read, push: async (text, kind) => { const ok = await push(`TEST, invented numbers: ${text}`, kind); sent.push(ok); return ok } })
  try {
    const first = await once()
    const after = sent.length
    await once()
    return { ok: first.action === 'pushed' && after === 1 && sent.length === 1, first: after, second: sent.length - after }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function main(args) {
  const home = homedir()
  const push = makePush({ home })
  if (args[0] === '--test-alert' && args.length === 1) {
    const r = await testAlert({ push })
    console.log(stamped(`test alert ${r.ok ? 'passed' : 'FAILED'}: ${r.first} line on the first run, ${r.second} on the second`))
    return r.ok ? 0 : 1
  }
  if (args.length) {
    console.error('usage: actions-spend-meter.mjs [--test-alert]')
    return 2
  }
  const dir = join(home, '.desk', JOB)
  const now = new Date()
  const { healthy, ...out } = await run({ dir, now, push, read: (cap) => readMeter({ owner: OWNER, now, cap, json: ghJson() }) })
  const beat = await ping(JOB, { home, ok: healthy })
  console.log(stamped(JSON.stringify({ ...out, ping: beat.sent ? 'sent' : beat.reason })))
  return out.ok ? 0 : 1
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code }, async (e) => {
    console.error(stamped(`spend meter: failed: ${e?.name ?? 'Error'}: ${String(e?.message ?? e).split('\n')[0]}`))
    await ping(JOB, { ok: false })
    process.exitCode = 1
  })
}
