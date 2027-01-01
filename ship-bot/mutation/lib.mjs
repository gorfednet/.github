/**
 * Pure helpers for the nightly mutation run (plan row 1.35): split files into
 * units, fold Stryker JSON reports into one score, rank survivors, write the
 * digest. A report, never a gate: nothing here sets an exit code for a PR.
 */
import { statSync } from 'node:fs'

const LIVE = new Set(['Killed', 'Timeout', 'Survived', 'NoCoverage'])
// Mutators whose survivors usually mean an assertion is missing. Text and
// literal mutants are noisy, so they rank after these.
const STRONG = ['ConditionalExpression', 'EqualityOperator', 'LogicalOperator', 'BooleanLiteral', 'ArithmeticOperator', 'UnaryOperator', 'BlockStatement']

/** Split `lines` lines into `size`-line units: [{file, from, to}]. */
export function unitsFor(file, lines, size = 300) {
  const out = []
  for (let from = 1; from <= lines; from += size) out.push({ file, from, to: Math.min(lines, from + size - 1) })
  return out
}

export const unitKey = (u) => `${u.file}:${u.from}-${u.to}`

/** Fold one Stryker JSON report into counts plus its survivors. */
export function summarize(report) {
  const counts = { killed: 0, timeout: 0, survived: 0, noCoverage: 0, ignored: 0 }
  const survivors = []
  for (const [file, f] of Object.entries(report?.files ?? {})) {
    for (const m of f.mutants ?? []) {
      if (!LIVE.has(m.status)) { counts.ignored++; continue }
      if (m.status === 'Killed') counts.killed++
      else if (m.status === 'Timeout') counts.timeout++
      else {
        if (m.status === 'Survived') counts.survived++
        else counts.noCoverage++
        survivors.push({ file, line: m.location?.start?.line ?? 0, mutator: m.mutatorName, replacement: String(m.replacement ?? '').slice(0, 60) })
      }
    }
  }
  return { counts, survivors }
}

/** Score as a percentage with one decimal; null when nothing was measured. */
export function score(c) {
  const total = c.killed + c.timeout + c.survived + c.noCoverage
  return total === 0 ? null : Math.round(((c.killed + c.timeout) / total) * 1000) / 10
}

/** Highest-signal survivors first, then file and line. */
export function rank(survivors, n = 10) {
  const w = (s) => (STRONG.includes(s.mutator) ? 0 : 1)
  return [...survivors].sort((a, b) => w(a) - w(b) || a.file.localeCompare(b.file) || a.line - b.line).slice(0, n)
}

/** Sum counts across unit results. */
export function sumCounts(list) {
  const t = { killed: 0, timeout: 0, survived: 0, noCoverage: 0, ignored: 0 }
  for (const c of list) for (const k of Object.keys(t)) t[k] += c[k] ?? 0
  return t
}

/**
 * Which units to run, most overdue first: never run (ones that failed to
 * report after the rest), then changed (source or test hash differs), then
 * expired, each oldest first. Fresh ones are skipped.
 */
export function dueUnits(units, state, { hashes, today, maxAgeDays = 14 }) {
  const age = (d) => (Date.parse(today) - Date.parse(d)) / 86400000
  const scored = []
  for (const u of units) {
    const r = state.units?.[unitKey(u)]
    const failedOn = state.failed?.[unitKey(u)]
    const late = failedOn ? 0.5 : 0 // a unit that gave no report goes after the others of its kind
    if (!r) scored.push([0 + late, failedOn ? -age(failedOn) : 0, u])
    else if (r.hash !== hashes[u.file] || r.testsHash !== hashes.__tests) scored.push([1 + late, -age(r.ranOn), u])
    else if (age(r.ranOn) >= maxAgeDays) scored.push([2 + late, -age(r.ranOn), u])
  }
  return scored.sort((a, b) => a[0] - b[0] || a[1] - b[1] || unitKey(a[2]).localeCompare(unitKey(b[2]))).map((s) => s[2])
}

/** Totals over the latest result of every unit that still exists. */
export function totals(state, liveKeys) {
  const rs = Object.entries(state.units ?? {}).filter(([k]) => liveKeys.includes(k)).map(([, v]) => v)
  const counts = sumCounts(rs.map((r) => r.counts))
  const survivors = rs.flatMap((r) => r.survivors ?? [])
  return { counts, survivors, covered: rs.length, score: score(counts) }
}

/**
 * The digest, at most 10 lines (janitor-notify's limit): the score, the last
 * nights, the planted canary, tonight's run and failures, a warning if any,
 * and the top survivors two to a line, as many as fit.
 */
export function digest({ date, total, units, nights, planted, tonight = null, warning = null }) {
  const lines = []
  const s = total.score === null ? 'no score yet' : `${total.score}%`
  lines.push(`Ship-bot mutation ${date}: ${s} (${total.counts.killed + total.counts.timeout} caught, ${total.counts.survived + total.counts.noCoverage} survived), ${total.covered}/${units} units measured. Report only, not a gate.`)
  const recent = nights.slice(-5).map((n) => `${n.date.slice(5)} ${n.score === null ? '-' : n.score + '%'}`)
  lines.push(`Last nights: ${recent.join(', ') || 'none'}`)
  lines.push(planted.ok ? 'Planted dead assertion: listed as surviving (canary ok)' : 'Planted dead assertion: NOT listed, the mutation run itself is broken')
  if (tonight) lines.push(`Tonight: ${tonight.ran} run, ${tonight.failed} no report, ${tonight.budget ?? 0} out of time`)
  if (warning) lines.push(`WARNING: ${warning}`)
  const top = rank(total.survivors, 10).map((s) => `${s.file.replace(/^ship-bot\//, '')}:${s.line} ${s.mutator}`)
  for (let i = 0; i < top.length && lines.length < 10; i += 2) lines.push(`${i === 0 ? 'Top survivors: ' : ''}${top.slice(i, i + 2).join(' | ')}`)
  return lines.join('\n') + '\n'
}

/** The canary is ok only if the dead assertion's mutant survives and the tests kill something else. */
export const plantedOk = (summary) => plantedListed(summary.survivors) && summary.counts.killed > 0

/** Today's date in Toronto, YYYY-MM-DD. */
export const torontoDate = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)

/** True when the planted fixture's `>=` mutant is among the survivors. */
export function plantedListed(survivors) {
  return survivors.some((s) => s.file.endsWith('planted.mjs') && s.line === 2)
}

/**
 * The test files a mutant is scored against. The mutation tooling's own tests
 * read `../mutation/`, which the sandbox leaves
 * out, so one of them in the command fails the dry run and the unit gets no
 * report. They test the tooling, not ship-bot, so they stay out of the score.
 */
export const TOOLING_TESTS = ['mutation.test.mjs', 'mutation-install.test.mjs']
export const scoredTests = (files) => files.filter((f) => f.endsWith('.test.mjs') && !TOOLING_TESTS.includes(f)).sort()
export const testCommand = (files) => `${process.execPath} --test ${scoredTests(files).map((f) => `ship-bot/test/${f}`).join(' ')}`

/** The only environment a Stryker child gets: no tokens, its own HOME. */
export const childEnv = (env, home, tmp) => ({ PATH: env.PATH, HOME: home, LANG: 'C.UTF-8', ...(tmp && { TMPDIR: tmp }) })

/** The tool is reinstalled when it is missing, unstamped, or stamped with another lockfile hash. */
export const toolNeedsInstall = ({ hasBin, stamp, hash }) => !hasBin || stamp === null || stamp !== hash

/** An ntfy token file counts only when non-empty, as janitor-notify.sh checks (-s). */
export function notifyTokenPresent(home, stat = statSync) {
  return ['.fleet-janitor/ntfy.token', '.ship-bot/ntfy.token'].some((f) => { try { return stat(`${home}/${f}`).size > 0 } catch { return false } })
}

/**
 * A unit with no report either failed or was killed because the night's budget
 * ran out (its timeout was the time left, not the 90-minute cap). Only a failure
 * is recorded in `state.failed`; an out-of-time unit keeps its place for tomorrow.
 */
export function settleNoReport(state, key, today, { timedOut, timeoutMs, left }) {
  if (timedOut && timeoutMs >= left) return 'budget'
  state.failed = { ...(state.failed ?? {}), [key]: today }
  return 'failed'
}

/** The planted canary's test command: the running node, since a cron or launchd PATH may not have one. */
export const plantedCommand = () => `${process.execPath} --test planted.test.mjs`
