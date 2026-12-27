#!/usr/bin/env node
// Capacity check: writes ~/.desk/capacity.json and pushes ntfy only on a change (the state, the usage line, the low-disk page, the pool).
// Reads are local, plus the pool check's GitHub reads (a few hundred an hour, mostly 304s). See README.md for thresholds.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { productionPool, poolKey, poolMessage, queuePushAllowed } from './pool.mjs'

/** A reading under the hold line older than this is stale: it reads as unknown. */
export const USAGE_MAX_AGE_MS = 2 * 60 * 60 * 1000
/**
 * The same, while the line is above the default: usage can climb past the room a raised line leaves in 2 hours. Herdr probes again only once
 * its reading is over 30 minutes old, on a 5-minute reconcile, so readings come 32 to 36 minutes apart: a limit of 30 would hold and push in
 * every cycle. 45 covers one cycle, and a failed probe (kept 30 minutes more) still runs past it.
 */
export const RAISED_USAGE_MAX_AGE_MS = 45 * 60 * 1000
/** A reading dated further ahead than this is a bad clock or file: unknown. */
export const USAGE_MAX_FUTURE_MS = 5 * 60 * 1000

const tzOffsetMs = (utcMs, zone) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(new Date(utcMs)).map((x) => [x.type, x.value]))
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(utcMs / 1000) * 1000
}

/**
 * The most recent weekly usage reset at or before `now`: Friday 05:00 in America/Toronto, from the time-zone database (no fixed offset), as epoch ms.
 */
export function lastWeeklyReset(now, zone = 'America/Toronto') {
  const local = new Date(now + tzOffsetMs(now, zone)) // wall-clock fields read through the UTC getters
  let back = (local.getUTCDay() - 5 + 7) % 7
  const at = (b) => {
    const wall = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - b, 5)
    let utc = wall - tzOffsetMs(wall, zone)
    utc = wall - tzOffsetMs(utc, zone)
    return utc
  }
  if (at(back) > now) back += 7
  return at(back)
}

/** The first weekly reset strictly after `now`: the next Friday 05:00 America/Toronto, from the time-zone database. */
export function nextWeeklyReset(now, zone = 'America/Toronto') {
  // A week after the last reset, plus 12 hours: far enough past any DST shift to land on the next Friday and read back its 05:00.
  return lastWeeklyReset(lastWeeklyReset(now, zone) + 7 * 24 * 3600 * 1000 + 12 * 3600 * 1000, zone)
}

/**
 * Row 1.576: the owner's weekly usage target. `text` is the content of the one override file (`~/.desk/limits.json`, `{ "holdUsagePct": 97, "until": "<ISO>" }`),
 * `file` is { text, mtimeMs }, null when missing, undefined when unreadable. It moves the hold line, up or down, only while now < until; `until` is required, and is capped at
 * the first Friday 05:00 America/Toronto reset after the file was written. Anything else (expired, unparseable, not a number in 50..100, no until or an unreadable one) keeps the default and says why. Never raises the hold on an error.
 */
export function resolveHold(file, now, base = THRESHOLDS.holdUsagePct) {
  // `file` is { text, mtimeMs } or null (missing) or undefined (unreadable). The file's mtime is when the owner set it: the week it covers is that one, so a far `until` is cut at the first refill after it was written, never rolling on.
  const text = file === null || file === undefined ? file : file.text
  const setAt = file?.mtimeMs
  const dflt = (why) => ({ holdUsagePct: base, holdUsagePctSource: `default: ${why}`, holdUsagePctUntil: null })
  if (text === null) return dflt('no override file')
  if (text === undefined) return dflt('override file unreadable')
  let o
  try { o = JSON.parse(text) } catch { return dflt('override file is not valid JSON') }
  const pct = o?.holdUsagePct
  if (typeof pct !== 'number' || !Number.isFinite(pct) || pct < 50 || pct > 100) return dflt('override holdUsagePct is not a number from 50 to 100')
  if (!Number.isFinite(setAt)) return dflt('override file time unreadable')
  if (setAt > now + USAGE_MAX_FUTURE_MS) return dflt('override file is dated in the future')
  const reset = nextWeeklyReset(Math.min(setAt, now))
  // Required: any touch of the file moves its mtime, so without an end it wrote down, a forgotten target would start a new week.
  if (o.until === undefined) return dflt('override has no until')
  const u = typeof o.until === 'string' ? Date.parse(o.until) : NaN
  if (!Number.isFinite(u)) return dflt('override until is not a readable time')
  const until = Math.min(u, reset)
  if (now >= until) return dflt(until === reset ? 'override lapsed at its refill' : 'override expired')
  return { holdUsagePct: pct, holdUsagePctSource: 'override file', holdUsagePctUntil: new Date(until).toISOString() }
}

/**
 * Whether a reading still counts. Usage only rises within a week, so a reading at or over the hold line taken after the last reset stays
 * valid at any age (Herdr skips refreshes while its hold file exists). A reading under the line is good for 2 hours, or 45 minutes while the
 * line is above the default. Future-dated: unknown.
 */
export function usageReadingState(pct, at, now, holdPct = THRESHOLDS.holdUsagePct) {
  if (!Number.isFinite(at)) return 'no-timestamp'
  if (at - now > USAGE_MAX_FUTURE_MS) return 'future-dated'
  if (pct >= holdPct) return at >= lastWeeklyReset(now) ? null : 'stale'
  return now - at > (holdPct > THRESHOLDS.holdUsagePct ? RAISED_USAGE_MAX_AGE_MS : USAGE_MAX_AGE_MS) ? 'stale' : null
}

const isPct = (pct) => typeof pct === 'number' && Number.isFinite(pct) && pct >= 0 && pct <= 1000

/**
 * The newest reading taken since the last weekly reset, as { pct, at }, or null. It is kept apart from whether the reading still counts
 * (`usageReadingState`), so one that expired under a raised line is still there to hold when the line drops. A reset drops it.
 */
export function lastReading(candidates, now) {
  return candidates
    .filter((c) => isPct(c?.pct) && Number.isFinite(c.at) && c.at - now <= USAGE_MAX_FUTURE_MS && c.at >= lastWeeklyReset(now))
    .reduce((best, c) => (best === null || c.at > best.at ? { pct: c.pct, at: c.at } : best), null)
}
/** What capacity.json remembers: its last reading, or the plain pair a file from before that field holds. */
const rememberedReadings = (prev) => [prev?.weeklyUsageLast, { pct: prev?.weeklyUsage, at: prev?.weeklyUsageAt }]

// Row 1.291 (5 December 2026): maxWorking 5 to 12 matches Desk's ceiling of 12 (brief.md); in 48 h of readings it never passed 4, so 5 was never the limit.
// maxBuilders 2 to 3 matches Desk's 3 starts a pass: it was the limit that bound (freeSlots 2 in 109 of 189 samples).
// Row 1.587 (21 December 2026), to get more done while nobody is at the Mac: maxBuilders and perPassStarts 3 to 6, maxWorking 12 to 16.
// Evidence, 18:35 ET with 7 working: load 4.8 on 10 cores, CPU 83% idle, no swap, 44 Claude processes
// using 13.6 GB of 64 GB; maxBuilders was the limit that bound. atMacCeiling stays 10: the dispatcher and Desk stop there while he is at the Mac.
// Bring them back down (this one line) on repeated `hold` readings, swap in use, or sessions queueing for the local gate lock; nothing here reads the last 2.
// Row 1.355: Desk's token points live here too. deskRotateTokens is where Desk rotates on a turn of any kind, deskLeavingTokens where it
// rotates on a "leaving the Mac" turn, deskHoldTokens where context-cap.py holds its new work. A change to any of them is this one line.
// Row 1.660 (23 December 2026): free disk fell from 8.8 GB to 0.1 GB in 9 minutes and no hold fired. minDiskGb holds starts, pageDiskGb pages the owner.
// That fall used 8.7 GB: 15 leaves room for one like it, and under 8 one like it fills the disk.
export const THRESHOLDS = { headroomLoadFactor: 0.7, minFreeGb: 4, minDiskGb: 15, pageDiskGb: 8, minIdlePct: 40, maxWorking: 16, maxBuilders: 6, atMacCeiling: 10, perPassStarts: 6, deskRotateTokens: 220_000, deskLeavingTokens: 210_000, deskHoldTokens: 300_000, workingWindowMs: 10 * 60 * 1000, holdUsagePct: 90 }

/**
 * Row 1.300: Desk's ceilings live here once and ship in capacity.json as `limits`. maxWorking is the ceiling with the owner away,
 * atMacCeiling the one while he is at the Mac, maxBuilders the free slots one reading offers, perPassStarts the starts one Desk pass makes.
 * Row 1.355 adds Desk's token points: deskRotateTokens, deskLeavingTokens and deskHoldTokens (THRESHOLDS above).
 * Row 1.660 adds minDiskGb, for a reader that checks the disk live between 2 runs.
 * brief.md, the dispatcher, desk-pass, the rules, the skills and context-cap.py name this file and never a number. A reader that finds no
 * `limits`, or not the key it needs, treats the limit as unknown.
 */
export const LIMIT_KEYS = ['holdUsagePct', 'minDiskGb', 'maxWorking', 'maxBuilders', 'atMacCeiling', 'perPassStarts', 'deskRotateTokens', 'deskLeavingTokens', 'deskHoldTokens']
export function limits(t = THRESHOLDS) {
  return Object.fromEntries(LIMIT_KEYS.map((k) => [k, t[k]]))
}

const isGb = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0
/** Cut down, never rounded up: 14.96 GB must not print as "15.0 GB, under 15 GB". */
const cutGb = (v, digits = 1) => Math.floor(v * 10 ** digits) / 10 ** digits
const gb = (v) => cutGb(v).toFixed(1)

/** Free space of the volume that holds `dir`, in GB as `df` counts it for a user (`bavail`), or null when it can't be read. */
export function readDiskFreeGb(dir, statfs = fs.statfsSync) {
  try {
    const { bavail, blocks, bsize } = statfs(dir)
    // More free than the volume holds is no reading (a negative count read as unsigned, for one).
    return isGb(bavail) && bavail <= blocks && bsize > 0 ? (bavail * bsize) / 1024 ** 3 : null
  } catch { return null }
}

/** Why the disk holds starts, or null when it doesn't. Unread is a hold: it must never look like room. */
export function diskHold(diskFreeGb, t = THRESHOLDS) {
  if (!isGb(diskFreeGb)) return 'free disk could not be read'
  return diskFreeGb < t.minDiskGb ? `${gb(diskFreeGb)} GB of disk free, under ${t.minDiskGb} GB` : null
}

/**
 * The low-disk page: the line to send now, or null. `told` is whether the owner has been told the disk is low and not yet that it is back.
 * It is apart from the state push, which says nothing on a Mac that already holds for another reason. Between the 2 floors, or unread: no news.
 */
export function diskPage(diskFreeGb, told, t = THRESHOLDS) {
  if (!isGb(diskFreeGb)) return null
  if (!told && diskFreeGb < t.pageDiskGb) return `disk low: ${gb(diskFreeGb)} GB free, under ${t.pageDiskGb} GB; starts are held`
  if (told && diskFreeGb >= t.minDiskGb) return `disk back: ${gb(diskFreeGb)} GB free`
  return null
}

/**
 * Pure: inputs in, state out. Free disk comes first (row 1.660): of the holds it is the one that gets worse while nobody looks.
 *
 * While a backup runs (`backup` names it: Time Machine or Backblaze) the load average counts the backup's disk waits, so it says
 * nothing about the CPU (16 November 2026: load 25 to 38, CPU 56% idle, `hold`, 4 of 5 slots left empty). The same rule as
 * ops `builder-ok` then applies: hold on CPU idle under 40% or free memory under 4 GB, and ignore load. If the backup or the idle
 * figure could not be read (`backup` falsy, `idlePct` not a finite number), the load rule applies: fail closed.
 */
export function classify({ load1, cores, freeGb, diskFreeGb, working, backup = null, idlePct = null, weeklyUsage = null }, t = THRESHOLDS) {
  const disk = diskHold(diskFreeGb, t)
  if (disk) return { state: 'hold', freeSlots: 0, reason: disk }
  // Weekly usage at the limit stops new starts whatever the machine load. Not a finite number (unknown): today's rules apply here; run() decides first while the target is raised.
  if (typeof weeklyUsage === 'number' && Number.isFinite(weeklyUsage) && weeklyUsage >= t.holdUsagePct) {
    return { state: 'hold', freeSlots: 0, reason: `weekly usage at ${weeklyUsage}%, at or over ${t.holdUsagePct}%` }
  }
  const byIdle = Boolean(backup) && typeof idlePct === 'number' && Number.isFinite(idlePct)
  if (freeGb < t.minFreeGb) return { state: 'hold', freeSlots: 0, reason: `${gb(freeGb)} GB of memory free, under ${t.minFreeGb} GB` }
  if (byIdle ? idlePct < t.minIdlePct : load1 > cores) return { state: 'hold', freeSlots: 0 }
  if (working === null) return { state: 'steady', freeSlots: 0 } // session count unknown: never claim headroom
  // The 0.7 x cores margin is a load rule too; during a backup the idle floor above is the whole CPU test, as in builder-ok.
  if ((byIdle || load1 < t.headroomLoadFactor * cores) && working < t.maxWorking) {
    return { state: 'headroom', freeSlots: Math.min(t.maxWorking - working, t.maxBuilders) }
  }
  return { state: 'steady', freeSlots: 0 }
}

/**
 * Weekly usage percent from the Herdr state file (`usage.pct`, the source scripts/lib/usageAlert.mjs reads), or null with a reason.
 * Only a finite number from 0 to 1000 with a usable `usage.at` counts (see usageReadingState: a reading at or over the hold line stays valid after the last Friday 05:00 ET reset, a lower one for 2 hours, or 45 minutes under a raised line); a missing file, bad JSON or any other value is unknown, never a guess.
 * An expired reading from this week comes back as `last`, for run() to remember.
 */
export function readWeeklyUsage(statePath, readFile = (p) => fs.readFileSync(p, 'utf8'), { now = Date.now(), holdPct = THRESHOLDS.holdUsagePct } = {}) {
  let usage
  try { usage = JSON.parse(readFile(statePath))?.usage } catch { return { pct: null, reason: 'usage source unreadable' } }
  const pct = usage?.pct
  if (!isPct(pct)) return { pct: null, reason: 'usage.pct missing or not a number' }
  // Age comes from usage.at (epoch ms or ISO text) only. The file's mtime says nothing: the reconciler rewrites the file on every job change.
  let at = typeof usage.at === 'number' ? usage.at : typeof usage.at === 'string' ? Date.parse(usage.at) : NaN
  if (!Number.isFinite(at)) return { pct: null, reason: 'no-timestamp' }
  const bad = usageReadingState(pct, at, now, holdPct)
  const last = bad ? lastReading([{ pct, at }], now) : null
  if (bad) return { pct: null, reason: bad, ...(last ? { last } : {}) }
  return { pct, reason: null, at }
}

/** True when `tmutil status` output says a Time Machine backup is running (`Running = 1`). */
export function parseTmutil(text) {
  return /Running\s*=\s*1\b/.test(String(text ?? ''))
}

/**
 * CPU idle percent from `top -l N` output: the median of the samples after the first (the first is since boot), or null.
 * One 2-second sample read 9.4% idle in a spike (2 December 2026, load 41.8) while the next five read 71 to 83%, and held Desk for 15 minutes.
 * Fewer than `minSamples` usable samples after the first is unknown (null): the load rule applies, which fails closed.
 */
export function parseTopIdle(text, minSamples = 3) {
  const vals = String(text ?? '').split('\n').filter((l) => l.startsWith('CPU usage')).slice(1).map((l) => {
    // A digit run preceded by a comma or digit is not a whole number: `9,71% idle` is unreadable, never 71.
    const m = /(?<![0-9.,])([0-9.]+)% idle/.exec(l)
    return m ? Number(m[1]) : NaN
  })
  if (vals.some((v) => !Number.isFinite(v)) || vals.length < minSamples) return null // a garbled sample is unknown, never dropped
  const sorted = [...vals].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/**
 * Herdr sessions in `working`, from `hc ls` JSON: live Claude Code terminals whose status is working. Unreadable output is null (unknown):
 * not JSON, no `terminals` array, or any entry that is not an object with a string `agent`.
 * Status is the signal (a session with only a background shell reads `done` on this hc, so it is not counted: accepted).
 */
export function parseHerdrWorking(text) {
  try {
    const terminals = JSON.parse(String(text ?? '')).terminals
    if (!Array.isArray(terminals)) return null
    if (!terminals.every((t) => t !== null && typeof t === 'object' && typeof t.agent === 'string')) return null
    return terminals.filter((t) => t.agent === 'claude-code' && t.state === 'live' && t.status === 'working').length
  } catch { return null }
}

/** Claude-app plus Herdr working sessions; either one unknown makes the total unknown. */
export function addWorking(app, herdr) {
  return Number.isInteger(app) && Number.isInteger(herdr) ? app + herdr : null
}

/**
 * Which backup is running, or null. A probe that fails counts as "not running", so the load rule applies.
 * `exec(cmd, args)` returns stdout and throws on failure (pgrep exits 1 when nothing matches).
 */
export function detectBackup(exec) {
  let tm = false
  try { tm = parseTmutil(exec('tmutil', ['status'])) } catch { /* unreadable: not proven running */ }
  if (tm) return 'Time Machine'
  try { if (String(exec('pgrep', ['-x', 'bztransmit'])).trim() !== '') return 'Backblaze' } catch { /* no match or no pgrep */ }
  return null
}

/** Free plus inactive pages from `vm_stat` output, in GB. */
export function parseVmStat(text) {
  const size = Number(/page size of (\d+) bytes/.exec(text)?.[1])
  const pages = (name) => Number(new RegExp(`^${name}:\\s+(\\d+)`, 'm').exec(text)?.[1])
  const free = pages('Pages free')
  const inactive = pages('Pages inactive')
  if (![size, free, inactive].every(Number.isFinite)) throw new Error('vm_stat output not understood')
  return ((free + inactive) * size) / 1024 ** 3
}

/** Non-archived sessions with activity inside the window count as working. */
export function countWorking(root, now, windowMs = THRESHOLDS.workingWindowMs) {
  let n = 0
  let seen = 0
  let unreadable = false
  const walk = (dir, depth) => {
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { unreadable = true; return } // an unlistable directory may hold live sessions
    for (const e of entries) {
      const p = path.join(dir, e.name)
      if (e.isDirectory() && depth < 3) walk(p, depth + 1)
      else if (e.isFile() && /^local_.*\.json$/.test(e.name)) {
        try {
          const d = JSON.parse(fs.readFileSync(p, 'utf8'))
          const at = Number(d.lastActivityAt)
          if (Number.isFinite(at)) seen++ // only a file in the format we understand proves the store was read
          if (d.isArchived) continue
          // A live session whose timestamp we cannot read is unknown, never idle.
          if (d.lastActivityAt == null || d.lastActivityAt === '' || !Number.isFinite(at)) unreadable = true
          else if (now - at <= windowMs) n++
        } catch { unreadable = true } // unparseable or mid-write: unknown this run
      }
    }
  }
  walk(root, 0)
  // Zero files read means the store moved or changed shape, not an idle Mac.
  return seen === 0 || unreadable ? null : n
}

/** The file left behind by a failed run: unknown, but still remembering what the owner was last told. */
export function errorRecord(lastPushedState, err, now, prev = null) {
  // Carry the last good usage reading through a failed run, or the next run has nothing to keep and the brake fails open.
  const usage = typeof prev?.weeklyUsage === 'number' && Number.isFinite(prev.weeklyUsage) && usageReadingState(prev.weeklyUsage, prev.weeklyUsageAt, now, 50) === null // the lowest target allowed: the next run judges it again against the line then in force
    ? { weeklyUsage: prev.weeklyUsage, weeklyUsageAt: prev.weeklyUsageAt } : {}
  const last = lastReading(rememberedReadings(prev), now)
  if (last) usage.weeklyUsageLast = last
  // The hold line last told to the owner, so the next good run can tell whether it moved.
  if (holdMemo(prev) !== null) usage.lastPushedHold = holdMemo(prev)
  // Whether the owner was told the disk is low, or a failed run would page it again.
  if (prev?.diskLowPushed === true) usage.diskLowPushed = true
  // The pool memo too, or the next good run would say again what the owner was already told.
  const pool = prev?.pool ? { pool: prev.pool } : {}
  return { state: 'unknown', freeSlots: 0, limits: { ...limits(), holdUsagePctSource: FAILED_RUN, holdUsagePctUntil: null }, lastPushedState, error: String(err.message).slice(0, 200), ...usage, ...pool, at: new Date(now).toISOString() }
}

/** Where an old record goes when the new one can't be written: nothing but `readRecord` reads it (row 1.732). */
const keptFile = (file) => file + '.kept'

/** The last run's record, for its memos: the file, or the one set aside when a write failed. Null when neither reads. */
export function readRecord(file) {
  for (const f of [file, keptFile(file)]) {
    try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { /* try the next */ }
  }
  return null
}

/** Write through a temporary file and a rename: a reader mid-write (context-cap.py, row 1.355) must never see half a file. */
export function writeRecord(file, record) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file + '.tmp', JSON.stringify(record, null, 2) + '\n')
  fs.renameSync(file + '.tmp', file)
  // The new record carries the memos from here. A leftover that won't go is read only when `file` can't be, and its memos are then old.
  try { fs.rmSync(keptFile(file), { force: true }) } catch { /* left behind */ }
}

/**
 * What a failed run leaves at `file`: the `unknown` record. When that can't be written either (a full disk, rows 1.660 and 1.732), only an
 * old `unknown` record stays. Any other one still holds counts a reader would take for 30 minutes, so it is renamed aside (a rename needs
 * no room for data) and `readRecord` keeps its memos. A file that doesn't read, or won't rename, is removed.
 */
export function recordFailure(file, err, now) {
  const prev = readRecord(file) // keep what the owner was last told, so recovery does not repeat it, and the last good usage reading
  try {
    writeRecord(file, errorRecord(prev?.lastPushedState ?? null, err, now, prev))
  } catch {
    let old
    try { old = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { /* missing or unreadable: nothing worth keeping */ }
    if (old?.state === 'unknown') return
    if (old) {
      try { fs.renameSync(file, keptFile(file)); return } catch { /* remove it instead */ }
    }
    fs.rmSync(file, { force: true })
  }
}

export function message({ state, freeSlots, queued, reason }) {
  if (state === 'hold') return reason ? `hold: ${reason}` : 'overloaded, hold'
  if (state === 'headroom') return `headroom for ${freeSlots}, ${queued ?? 'unknown'} queued`
  return null
}

/** The hold line, where it came from and when it ends (ET), as one comparable text: `97% (override file) until Fri 25 Dec, 05:00 ET`. */
const holdKey = ({ holdUsagePct, holdUsagePctSource, holdUsagePctUntil }) => {
  const end = Date.parse(holdUsagePctUntil ?? '')
  if (!Number.isFinite(end)) return `${holdUsagePct}% (${holdUsagePctSource})`
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Toronto', hourCycle: 'h23', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(end)).map((x) => [x.type, x.value]))
  return `${holdUsagePct}% (${holdUsagePctSource}) until ${p.weekday} ${p.day} ${p.month}, ${p.hour}:${p.minute} ET`
}
const FAILED_RUN = 'default: failed run'
const PLAIN_HOLD = holdKey({ holdUsagePct: THRESHOLDS.holdUsagePct, holdUsagePctSource: 'default: no override file' })

/** The line the owner was last told, or the one a file from before this memo shows in `limits`; null when neither says. */
export function holdMemo(prev) {
  if (typeof prev?.lastPushedHold === 'string') return prev.lastPushedHold
  const l = prev?.limits
  return typeof l?.holdUsagePctSource === 'string' && l.holdUsagePctSource !== FAILED_RUN ? holdKey(l) : null
}

/** The one ntfy line for a moved hold line. */
export const holdMessage = (hold) => `weekly usage line: ${holdKey(hold)}`

/** Pure decision: push only when the state differs from the last one written. */
export function shouldPush(previousState, state) {
  return previousState !== state
}

export async function run(deps) {
  const { read, now, writeJson, readPrevious, push } = deps
  // With the split sources, read each once; `working` is their sum (either unknown makes it unknown).
  const split = deps.workingApp ? { workingApp: deps.workingApp(), workingHerdr: deps.workingHerdr() } : {}
  const inputs = { ...read(), working: deps.workingApp ? addWorking(split.workingApp, split.workingHerdr) : deps.working(), ...split }
  // Row 1.576: the owner's weekly target, read first: reading validity and the hold use the same line. A dep that throws is an unreadable file (fail closed: the default).
  let holdFile
  try { holdFile = deps.holdOverride ? deps.holdOverride() : null } catch { holdFile = undefined }
  const hold = resolveHold(holdFile, now)
  const t = { ...THRESHOLDS, holdUsagePct: hold.holdUsagePct }
  let usage = deps.usage ? deps.usage(hold.holdUsagePct) : { pct: null, reason: 'no usage source configured' }
  const prev = readPrevious()
  // Herdr writes pct null with a fresh `at` on a failed probe. Fall back to the last reading while it still counts, so one bad probe at 93% cannot read as headroom.
  const last = lastReading([{ pct: usage.pct, at: usage.at }, usage.last, ...rememberedReadings(prev)], now)
  if (last && (usage.pct == null || last.at > usage.at) && usageReadingState(last.pct, last.at, now, hold.holdUsagePct) === null) {
    usage = { pct: last.pct, at: last.at, reason: null, kept: true }
  }
  const weeklyUsage = usage.pct ?? null
  let { state, freeSlots, reason } = classify({ ...inputs, weeklyUsage }, t)
  // A raised line is only safe while usage is visible. With no fresh reading, the last one of the week is judged against the default line
  // (one under it leaves the machine's own rules for the default line's 2 hours); older than that, or with none at all this week, hold: a dead probe must not read as room.
  const lastHolds = last !== null && last.pct >= THRESHOLDS.holdUsagePct
  const lastClears = last !== null && !lastHolds && now - last.at <= USAGE_MAX_AGE_MS
  if (hold.holdUsagePct > THRESHOLDS.holdUsagePct && weeklyUsage === null && !lastClears) {
    state = 'hold'
    freeSlots = 0
    reason = diskHold(inputs.diskFreeGb, t) ?? (lastHolds
      ? `weekly usage was ${last.pct}% at the last reading, too old for the ${hold.holdUsagePct}% target, at or over ${THRESHOLDS.holdUsagePct}%`
      : `weekly usage unknown while the target is ${hold.holdUsagePct}%`)
  }
  const queued = deps.queue()
  const out = { state, freeSlots, limits: { ...limits(t), holdUsagePctSource: hold.holdUsagePctSource, holdUsagePctUntil: hold.holdUsagePctUntil }, load1: inputs.load1, cores: inputs.cores, freeGb: Number(inputs.freeGb.toFixed(2)), diskFreeGb: isGb(inputs.diskFreeGb) ? cutGb(inputs.diskFreeGb, 2) : null, backup: inputs.backup ?? null, idlePct: inputs.idlePct ?? null, working: inputs.working, ...(deps.workingApp ? { workingApp: inputs.workingApp, workingHerdr: inputs.workingHerdr } : {}), sessionsKnown: inputs.working !== null, poolQueue: queued, weeklyUsage, weeklyUsageAt: weeklyUsage === null ? null : usage.at ?? null, weeklyUsageReason: weeklyUsage === null ? usage.reason ?? 'unknown' : usage.kept ? 'kept: last reading, the new one was unusable' : null, weeklyUsageLast: last, ...(reason ? { reason } : {}), at: new Date(now).toISOString() }
  // Compare with the last state a push actually reached, so a failed POST is retried next run.
  let lastPushed = prev && 'lastPushedState' in prev ? prev.lastPushedState : (prev?.state ?? null)
  const text = message({ state, freeSlots, queued, reason })
  if (shouldPush(lastPushed, state)) {
    if (!text) lastPushed = state // steady: nothing to say, but remember it
    else if ((await push(text)) !== false) lastPushed = state
  }
  out.lastPushedState = lastPushed
  // A moved hold line is told once, whatever the state does: a target that starts, lapses or stops being readable changes what stops work.
  // With nothing remembered (a first run), the plain default is no news.
  const line = holdKey(hold)
  let lastHold = holdMemo(prev) ?? PLAIN_HOLD
  if (line !== lastHold && (await push(holdMessage(hold))) !== false) lastHold = line
  out.lastPushedHold = lastHold
  // Row 1.660: one page when the disk passes the lower floor, one when it is back over the hold floor. The memo moves only on a delivered push.
  // On both paths, as the pool lines are: either one delivering counts.
  const told = prev?.diskLowPushed === true
  const page = diskPage(inputs.diskFreeGb, told, t)
  out.diskLowPushed = page && (await (deps.poolPush ?? push)(page)) !== false ? !told : told
  // Pool liveness (README): its own state and its own change-only push, apart from the machine's. It never throws.
  if (deps.pool) {
    let p
    // Bounded: a stalled GitHub must not hold back capacity.json or the dead-man ping. Past the deadline the pool reads `unknown`.
    const limit = deps.poolDeadlineMs ?? 150 * 1000
    let timer
    try { p = await Promise.race([deps.pool(now), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`pool check passed its ${Math.round(limit / 1000)} s deadline`)), limit) })]) } catch (e) { p = { state: 'unknown', reason: String(e.message).slice(0, 120), offReason: 'check did not finish', repos: 0, queued: [], stale: [] } } finally { clearTimeout(timer) }
    const key = poolKey(p)
    // One failed check says nothing: a single stalled read is common. `pool check failed` goes out on the second unknown run in a row.
    const unknownRuns = p.state === 'unknown' ? (prev?.pool?.unknownRuns ?? 0) + 1 : 0
    const held = p.state === 'unknown' && unknownRuns < 2
    let lastKey = prev?.pool && 'lastPushedKey' in prev.pool ? prev.pool.lastPushedKey : null
    // The hour runs while a queue is the last thing said, so a single held unknown does not reset it.
    let queueAt = typeof lastKey === 'string' && lastKey.startsWith('queued:') && (p.state === 'queued' || held) ? (prev?.pool?.lastQueuePushAt ?? null) : null
    if (key !== lastKey && !held) {
      const line = poolMessage(p, lastKey)
      if (!line) lastKey = key // ok with nothing to retract
      else if (p.state === 'queued' && !queuePushAllowed(queueAt, now)) { /* one `pool queue` line an hour: a change inside it waits, unrecorded, so it goes out once the hour is up */ }
      else if ((await (deps.poolPush ?? push)(line, poolMessage(p, lastKey, { offbox: true }))) !== false) { lastKey = key; if (p.state === 'queued') queueAt = now }
    }
    out.pool = { ...p, lastPushedKey: lastKey, lastQueuePushAt: queueAt, unknownRuns }
  }
  writeJson(out)
  return out
}

/**
 * The heartbeat and weekly-usage helpers (plan row 1.13). install.sh copies them into `lib/` beside
 * this file; run from the repository they are found in place. A missing helper is reported and the
 * run carries on: the dead-man service then sees no ping, which is the alert.
 */
export async function loadHelpers(here = path.dirname(fileURLToPath(import.meta.url)), importer = (p) => import(p)) {
  const pick = async (installed, repo) => {
    for (const rel of [installed, repo]) {
      const p = path.join(here, rel)
      if (fs.existsSync(p)) return importer(p)
    }
    return null
  }
  // The installed-tools check is the one helper that may fail to load: a broken import of it must never cost the dead-man ping,
  // so it is isolated and logged, and the run goes on without it (plan row 1.18).
  const safe = async (installed, repo) => {
    try { return await pick(installed, repo) } catch (cause) { console.error(stamped(`capacity: ${installed} failed to load: ${String(cause?.message ?? cause).split('\n')[0]}`)); return null }
  }
  return { heartbeat: await pick('lib/heartbeat.mjs', '../ship-bot/lib/heartbeat.mjs'), usage: await pick('lib/usageAlert.mjs', '../scripts/lib/usageAlert.mjs'), drift: await safe('lib/installedDrift.mjs', '../scripts/lib/installedDrift.mjs') }
}

/** ntfy on both paths, the box's own and the off-box one: delivered when either delivers (false only when neither did). */
export function makePush({ helpers, home, pushOps }) {
  // `offText` is what the public off-box topic gets when it differs (pool lines drop repository names there).
  return async (text, offText = text) => {
    const ops = (await pushOps(text)) !== false
    const off = helpers?.heartbeat ? (await helpers.heartbeat.pushOffbox(offText, { home })).sent === true : false
    return ops || off
  }
}

/** After a good run: the weekly-usage pushes, the ping, then the installed-tools check (ntfy on both paths; either delivering counts). */
export async function afterRun({ helpers, home, pushOps, log = console.log, root = path.join(home, 'Developer', 'gorfednet'), driftOpts = {} }) {
  const done = { usage: null, drift: null, ping: null }
  const push = makePush({ helpers, home, pushOps })
  if (helpers.usage && helpers.heartbeat) {
    done.usage = await helpers.usage.checkUsage({
      statePath: path.join(home, '.herdr-jobs', 'state.json'),
      memoPath: path.join(home, '.desk', 'usage-alerts.json'),
      push,
    })
  } else log('capacity: usage helper not installed; no 70% or 90% push this run')
  if (helpers.heartbeat) done.ping = await helpers.heartbeat.ping('capacity', { home })
  else log('capacity: heartbeat helper not installed; no ping this run')
  // Plan row 1.18, after the ping so a slow or failing check never delays the dead-man signal: tell the owner when an installed tool falls behind main.
  if (helpers.drift) {
    try { done.drift = await helpers.drift.checkInstalledDrift({ home, root, push, ...driftOpts }) } catch (cause) { done.drift = { action: 'error', reason: String(cause?.message ?? cause).split('\n')[0] } }
  } else log('capacity: installed-drift helper not installed; no installed-tools check this run')
  return done
}

/** Backup state and, only while one runs, CPU idle (6 samples 5 seconds apart, about 25 seconds; the first is dropped). Any failure leaves the load rule in force. */
export function backupInputs(exec = (cmd, args, timeout = 10000) => execFileSync(cmd, args, { timeout, env: { ...process.env, LC_ALL: 'C' } }).toString()) { // LC_ALL=C: a comma-decimal locale prints `9,71% idle`, which reads as 71
  const backup = detectBackup(exec)
  if (!backup) return { backup: null, idlePct: null }
  let idlePct = null
  try { idlePct = parseTopIdle(exec('top', ['-l', '6', '-n', '0', '-s', '5'], 45000)) } catch { /* unreadable: load rule */ }
  return { backup, idlePct }
}

/** The production wiring of `run`, exported so a test can prove every input (usage included) is passed. */
export function productionDeps({ home, pushOps, helpers = null, now = Date.now(), env = process.env, exec = null }) {
  const dir = path.join(home, '.desk')
  const file = path.join(dir, 'capacity.json')
  const sessions = path.join(home, 'Library/Application Support/Claude/claude-code-sessions')
  const poolReader = productionPool({ cacheFile: path.join(dir, 'capacity-etags.json') })
  const deps = {
    now,
    pool: async (at) => { const p = await poolReader.pool(at); poolReader.save(); return p },
    read: () => ({
      load1: os.loadavg()[0],
      cores: Number(execFileSync('sysctl', ['-n', 'hw.ncpu']).toString()),
      freeGb: parseVmStat(execFileSync('vm_stat').toString()),
      diskFreeGb: readDiskFreeGb(home),
      ...(exec ? backupInputs(exec) : backupInputs()),
    }),
    usage: (holdPct) => readWeeklyUsage(path.join(home, '.herdr-jobs', 'state.json'), undefined, { now, holdPct }),
    // Row 1.576: ~/.desk/limits.json as { text, mtimeMs }, null when missing, undefined when unreadable.
    holdOverride: () => { try { const f = path.join(home, '.desk', 'limits.json'); return { text: fs.readFileSync(f, 'utf8'), mtimeMs: fs.statSync(f).mtimeMs } } catch (e) { return e?.code === 'ENOENT' ? null : undefined } },
    workingApp: () => (fs.existsSync(sessions) ? countWorking(sessions, now) : null),
    // launchd's PATH has no hc: an absolute path, overridable with HC (the test stub). A failed or non-JSON read is unknown, never zero.
    workingHerdr: () => {
      try { return parseHerdrWorking(execFileSync(env.HC || path.join(home, '.local/bin/hc'), ['ls'], { timeout: 10000 }).toString()) } catch { return null }
    },
    working: () => addWorking(deps.workingApp(), deps.workingHerdr()),
    // One optional command printing a number; null when none is configured (README).
    queue: () => {
      const cmd = process.env.CAPACITY_QUEUE_CMD
      if (!cmd) return null
      try { const t = execFileSync('/bin/sh', ['-c', cmd], { timeout: 20000 }).toString().trim(); const n = Number(t); return t !== '' && Number.isFinite(n) ? n : null } catch { return null }
    },
    readPrevious: () => readRecord(file),
    writeJson: (o) => writeRecord(file, o),
    push: (text) => pushOps(text),
    // Pool lines and the low-disk page go on both paths: with the box's ntfy down, "pool down" is exactly the message that must still arrive.
    poolPush: makePush({ helpers, home, pushOps }),
  }
  return deps
}

/** What a failed ntfy fetch says: the error name, its message and its cause's code (undici hides ECONNREFUSED, ENOTFOUND, a timeout, a TLS fault there), never the request. */
export function ntfyErrorText(e, secrets = []) {
  // The exact values go first, on the whole text: a token holding a CR or a newline would otherwise be cut by the Bearer pattern or by the
  // first-line rule, and the rest of it would no longer match.
  const clean = (v) => {
    let text = String(v)
    for (const s of secrets) if (s) text = text.split(s).join('[REDACTED]')
    return text.replace(/\bBearer\s+\S+/g, 'Bearer [REDACTED]').split('\n')[0]
  }
  const parts = [clean(e?.name ?? 'Error')]
  if (e?.message) parts.push(clean(e.message))
  const c = e?.cause
  if (c) parts.push(`cause ${[c.code, c.name !== e?.name ? c.name : null, c.message && c.message !== e?.message ? c.message : null].filter(Boolean).map(clean).join(' ') || 'unknown'}`)
  return parts.join(': ')
}

/** One stderr line for a capacity failure, led by its ISO time (a log line with no time can't be matched to a run). */
export function stamped(text, now = () => new Date()) { return `${now().toISOString()} ${text}` }

/** The box's own ntfy topic; resolves false on a failure and says why (time, HTTP status or error cause code), undefined on success. */
export async function opsPush(text, { tokenFile, fetchImpl = fetch, readFile = (f) => fs.readFileSync(f, 'utf8'), err = console.error, now = () => new Date() }) {
  const headers = { Title: 'capacity', 'User-Agent': 'gorfednet-capacity' }
  let token = ''
  try { const t = readFile(tokenFile).trim(); token = t; if (t) headers.Authorization = `Bearer ${t}` } catch { /* no token file: topic may refuse */ }
  try {
    const res = await fetchImpl('https://ntfy.gorfed.net/ops-report', { method: 'POST', headers, body: text, signal: AbortSignal.timeout(15000) })
    if (!res.ok) { err(stamped(`capacity: ntfy answered HTTP ${res.status}`, now)); return false }
  } catch (e) { err(stamped(`capacity: ntfy failed: ${ntfyErrorText(e, [token])}`, now)); return false }
}

async function main() {
  const home = os.homedir()
  const cfgFile = path.join(home, '.ship-bot', 'ntfy.token')
  const helpers = await loadHelpers()
  const out = await run(productionDeps({ home, pushOps, helpers }))
  console.log(JSON.stringify(out))
  const done = await afterRun({ helpers, home, pushOps })
  console.log(JSON.stringify(done))

  function pushOps(text) { return opsPush(text, { tokenFile: cfgFile }) }
}

// Same approach as ship-bot/lib/isMain.mjs, inlined so the installed copy needs only its two helpers.
function isMain(url) {
  try { return fs.realpathSync(fileURLToPath(url)) === fs.realpathSync(process.argv[1]) } catch { return false }
}
if (isMain(import.meta.url)) main().catch((e) => {
    console.error(stamped('capacity: failed'), e)
    // Leave a file Desk can't mistake for a healthy one.
    try {
      recordFailure(path.join(os.homedir(), '.desk', 'capacity.json'), e, Date.now())
    } catch { /* nothing more to do */ }
    // A failed run tells the dead-man service at once instead of waiting out the grace period.
    loadHelpers().then((h) => h.heartbeat?.ping('capacity', { ok: false })).catch(() => {}).finally(() => process.exit(1))
  })
