#!/usr/bin/env node
/**
 * Render STATUS.md from status.json (written by fleet-status.mjs).
 *
 *   node scripts/write-status-md.mjs [--in status.json] [--out STATUS.md] [--digest]
 *
 * --digest prints the short ntfy text (at most 10 lines) instead of writing the file.
 * Times are Toronto local time, labelled ET.
 */
import { readFileSync, writeFileSync } from 'node:fs'

import { isMain } from '../templates/verification-kit/lib/isMain.mjs'
import { showInstalled } from './lib/installed-tools.mjs'
import { renderInventory } from './lib/inventory.mjs'
import { digestLine, isWeeklyDay, renderDotgithub } from './dotgithub-hygiene.mjs'
import { kitLagLine, kitSummary } from './lib/kit-version.mjs'

/** The roll-order clause for a patch tag, from the new spec's own version string (plan row 2.18g); neutral when it can't be read. */
function patchHint(p) {
  if (p.specKind === 'patch') return 'a patch: the spec carries the patch, so consumers first, pin last'
  if (p.specKind === 'same') return p.hashDiffers ? 'the spec still says the pin\'s version but its hash differs: list both hashes in the pin and move it first' : 'the spec is unchanged: no copy to move'
  return 'a patch: read the new spec\'s version string and hash before choosing the roll order'
}

/** One line when the kit's AI Use Levels pin lags upstream or could not be compared; empty when current (plan row 2.18e). */
export function aiUsePinLine(p) {
  if (!p) return ''
  if (p.error) return `AI Use Levels pin: not compared (${p.error}).`
  return p.behind ? `AI Use Levels pin lags: kit pins ${p.pin}, latest release is ${p.latest}${p.newMinor ? ' (a new minor: consumers first, pin last)' : ` (${patchHint(p)})`}.` : ''
}

/** fleet.json's projects, so a dormant repository's lag stays out of the digest as it stays out of the check. */
const kitProjects = () => JSON.parse(readFileSync(new URL('../fleet.json', import.meta.url), 'utf8')).projects ?? []

/** The canonical kit version: this repository's own manifest, which is what a refresh pulls. */
export const canonicalKitVersion = () =>
  JSON.parse(readFileSync(new URL('../templates/verification-kit/MANIFEST.json', import.meta.url), 'utf8')).version

/** "6:30 AM" or "6:30\u202fAM" (ICU 72+ puts a narrow no-break space before the meridiem) -> "6:30 am". */
export const lowerMeridiem = (s) => s.replace(/\s(AM|PM)$/, (_, m) => ' ' + m.toLowerCase())

/** "7 November 2026, 6:30 am ET" */
export function etStamp(iso) {
  const d = new Date(iso)
  const date = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Toronto', day: 'numeric', month: 'long', year: 'numeric' }).format(d)
  const time = lowerMeridiem(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Toronto', hour: 'numeric', minute: '2-digit' }).format(d))
  return `${date}, ${time} ET`
}

const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')

/** An item waits on the owner when its label or next line says so. */
export const waitingOnOwner = (pr) => pr.labels.includes('needs-owner') || (pr.next !== null && /\bowner\b/i.test(pr.next))

const short = (slug) => slug.replace(/^gorfednet\//, '')

/** 1234567 -> "1.2M", 45678 -> "46k", 900 -> "900". */
export const compact = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n))

/** Plan row 1.711: one line per site whose AI use tag record misses a model, or could not be checked. */
export function aiUseTagLines(t) {
  if (!t) return ['AI use tags: not measured.']
  const at = ` (read ${etStamp(t.readAt)})`
  const models = (g) => g.missing?.join(', ') ?? `${g.count} ${g.count === 1 ? 'model' : 'models'}`
  const lines = [
    ...t.gaps.map((g) => `AI use tag gap: ${short(g.slug)} misses ${models(g)}${at}.`),
    ...t.errors.map((e) => `AI use tag not checked: ${short(e.slug)}, ${e.error}${at}.`),
  ]
  if (lines.length === 0) lines.push(t.read > 0 ? `AI use tags: ${t.read} records compared, no gap${at}.` : `AI use tags: no record compared${at}.`)
  if (t.byPage.length > 0) lines.push(`AI use tags not compared (tagged page by page): ${t.byPage.map(short).join(', ')}.`)
  return lines
}

/**
 * "Cost per PR" (plan row 1.26), from `status.prCost`. Fresh tokens are input + cache write + output: what costs full
 * price. Cache reads are listed apart because they are about 90% of every session and cost a tenth. Null prCost is
 * "not measured", never zero. Repository names and PR numbers only.
 */
export function renderPrCost(c, unread) {
  const out = [`## Cost per PR, last ${c?.days ?? 7} days`, '', "Rows swept from ship-bot's log (`pr-cost.mjs sweep`) have no line counts, so their per-line figure is blank, and no title or branch, so their kind is feature or infra only, never fix or docs.", '']
  if (c === null || c === undefined) return [...out, unread ? `not measured: ${unread}` : 'not measured', '']
  if (c.prs === 0) out.push('No closed PR has a recorded cost in this window.', '')
  else {
    const fresh = Object.values(c.byRepo).reduce((n, r) => n + r.fresh, 0)
    out.push(`${c.prs} PRs closed, ${compact(fresh)} fresh tokens (input, cache write and output; cache reads not counted).`, '')
    const kinds = ['feature', 'fix', 'docs', 'infra']
    out.push(`| Repository | PRs | Fresh tokens | Per PR | ${kinds.join(' | ')} |`, `|---|---|---|---|${kinds.map(() => '---').join('|')}|`)
    for (const [repo, v] of Object.entries(c.byRepo).sort((x, y) => y[1].fresh - x[1].fresh)) {
      const cells = kinds.map((k) => {
        const kv = c.byRepoKind[`${repo} ${k}`]
        return kv ? `${compact(kv.fresh)} (${kv.prs})` : ''
      })
      out.push(`| ${short(repo)} | ${v.prs} | ${compact(v.fresh)} | ${compact(Math.round(v.fresh / v.prs))} | ${cells.join(' | ')} |`)
    }
    out.push('', `By kind: ${kinds.filter((k) => c.byKind[k]).map((k) => `${k} ${c.byKind[k].prs} PRs, ${compact(c.byKind[k].fresh)}`).join('; ')}.`)
    out.push('', 'Dearest 5:', '')
    for (const d of c.dearest) out.push(`- ${short(d.repo)} #${d.number} (${d.kind}): ${compact(d.fresh)} fresh tokens${d.freshPerAddedLine === null ? ', added lines unknown' : `, ${compact(d.freshPerAddedLine)} per added line over ${d.additions} lines`}`)
    out.push('', '| Model | Input | Cache read | Cache write | Output |', '|---|---|---|---|---|')
    for (const [m, t] of Object.entries(c.perModel).sort((a, b) => b[1].output - a[1].output)) out.push(`| ${m} | ${compact(t.input)} | ${compact(t.cacheRead)} | ${compact(t.cacheWrite)} | ${compact(t.output)} |`)
    out.push('')
  }
  if (c.unattributed) out.push(`Tokens in these ${c.days} days that match no PR: ${compact(c.unattributed.tokens)} of ${compact(c.unattributed.of)} (${(c.unattributed.share * 100).toFixed(1)}%); fresh only, ${compact(c.unattributed.fresh)} of ${compact(c.unattributed.freshOf)} (${c.unattributed.freshOf > 0 ? ((c.unattributed.fresh / c.unattributed.freshOf) * 100).toFixed(1) : '0.0'}%).`, '')
  return out
}

export function summarize(status) {
  const ok = status.repos.filter((r) => !r.unavailable)
  const full = ok.filter((r) => !r.redacted)
  const prs = full.flatMap((r) => r.openPrs.map((p) => ({ ...p, slug: r.slug })))
  const oldest = prs.reduce((a, p) => (a === null || p.ageDays > a.ageDays ? p : a), null)
  return {
    // A private repository's row carries counts only (fleet-status.mjs redactRepo), so count those too.
    openPrs: prs.length + ok.reduce((n, r) => n + (r.redacted ? r.openPrCount : 0), 0),
    oldest,
    prs,
    redMains: ok.filter((r) => r.mainRed).map((r) => r.slug),
    lapsed: ok.reduce((n, r) => n + (r.redacted ? r.lapsedBacklogCount : r.lapsedBacklog.length), 0),
    dependabotRed: ok.reduce((n, r) => n + (r.redacted ? r.dependabotRedCount : r.dependabotRed), 0),
    // Alerts past target: a count per repository, or null (UNKNOWN) where the alerts could not be read or the snapshot predates the field.
    alertsOverdue: ok.reduce((n, r) => n + (Number.isInteger(r.alertsOverdue) ? r.alertsOverdue : 0), 0),
    // Every row, unreadable repositories included: one the report could not read at all is not one with 0 alerts.
    alertsUnknown: status.repos.filter((r) => !Number.isInteger(r.alertsOverdue)).length,
    waiting: prs.filter(waitingOnOwner).length,
    unavailable: status.repos.filter((r) => r.unavailable).map((r) => r.slug),
  }
}

/**
 * One Mac row as a count, from whichever form the run has: the list form when the run looked at the Mac
 * (`status.local`, authoritative even when its row is null), else the counts the janitor published
 * (`status.localCounts`, replan row N7). Anything missing is null, never 0.
 */
export function localRow(status, key) {
  if (status.local) {
    const list = status.local[key]
    return { count: Array.isArray(list) ? list.length : null, measuredAt: Array.isArray(list) ? status.local.measuredAt ?? null : null }
  }
  const c = status.localCounts?.rows?.[key]
  return Number.isInteger(c?.count) ? { count: c.count, measuredAt: c.measuredAt ?? null } : { count: null, measuredAt: null }
}

/**
 * The inventory with its Mac kinds (sessions, worktrees, Herdr jobs) filled from the published counts when
 * this run did not look at the Mac. `stamps` names each such kind's own measured time. Returns the same object
 * when there is nothing to add.
 */
export function inventoryWithCounts(status) {
  const inv = status.inventory
  if (!inv || status.local || !status.localCounts) return inv
  const counts = { ...inv.counts }
  const stamps = {}
  for (const kind of ['session', 'worktree', 'job']) {
    const c = status.localCounts.inventory?.[kind]
    if (!Number.isInteger(c?.total)) continue
    counts[kind] = { total: c.total, orphans: Number.isInteger(c.orphans) ? c.orphans : null }
    if (kind === 'worktree' && Number.isInteger(c.janitorOwned)) counts[kind].janitorOwned = c.janitorOwned
    stamps[kind] = c.measuredAt ?? null
  }
  return { ...inv, counts, stamps }
}

/**
 * The hygiene rows: what is forgotten. `count` is null when the row was not measured (a hosted run has no
 * `local` object; an older snapshot lacks a field), and null renders "not measured", never 0.
 */
export function hygiene(status) {
  const ok = status.repos.filter((r) => !r.unavailable)
  const hosted = (full, redacted) => {
    let n = 0
    for (const r of ok) {
      const v = r.redacted ? r[redacted] : full(r)
      if (!Number.isInteger(v)) return null
      n += v
    }
    return n
  }
  const len = (key) => (r) => (Array.isArray(r[key]) ? r[key].length : null)
  const loc = (key) => localRow(status, key).count
  return [
    { row: 'Dirty clones', count: loc('dirtyClones') },
    { row: 'Clones behind origin', count: loc('behindClones') },
    { row: 'Installed tools behind main', count: loc('installedTools') },
    { row: 'Branches with no PR', count: hosted(len('branchesAhead'), 'noPrCount') },
    { row: 'Worktrees over 7 days', count: loc('oldWorktrees') },
    { row: 'PRs idle over 3 days', count: hosted(len('idlePrs'), 'idlePrCount') },
    { row: 'Sessions idle over 24 h', count: loc('idleSessions') },
    { row: 'Backlog entries past reviewBy', count: hosted(len('lapsedBacklog'), 'lapsedBacklogCount') },
    { row: 'Duplicate PRs per backlog id', count: hosted(len('duplicatePrs'), 'duplicatePrCount') },
  ]
}

/** "Dependabot alerts past target" for one repository: the count, or UNKNOWN, never 0 for a read that failed. */
const UNREAD = { 'rate-limited': 'rate limit hit', 'alerts-off': 'alerts are off', archived: 'archived', 'no-token-access': 'token cannot read alerts', 'read-error': 'read failed' }
export const alertsCell = (n, why) => (Number.isInteger(n) ? `${n} Dependabot alerts past target` : `Dependabot alerts past target UNKNOWN${UNREAD[why] ? ` (${UNREAD[why]})` : ''}`)

/** The fleet's total, with UNKNOWN named whenever some repository could not be read. */
export const alertsPhrase = (s) => {
  // With any repository unread the total is a floor, so it never leads the line as a bare number.
  if (s.alertsUnknown > 0) return `Dependabot alerts past target UNKNOWN (${s.alertsOverdue} counted, ${s.alertsUnknown} repos not read)`
  return `${s.alertsOverdue} Dependabot alerts past target`
}

/** A release this old with commits after it is a gap (first-release rule, plan row 1.66; the 14-day rule in shipping.md). */
export const RELEASE_LAG_DAYS = 14

/**
 * Public repositories' faces: what is missing, and how many were read. A row with no `face` (private, archived,
 * unreadable, or a snapshot from before this field) is not read, and says so rather than counting as complete.
 */
export function faceGaps(status) {
  const rows = status.repos.filter((r) => !r.unavailable && !r.redacted)
  const read = rows.filter((r) => r.face)
  const gaps = []
  for (const r of read) {
    const f = r.face
    const missing = []
    if (!f.description) missing.push('description')
    if (!f.homepage) missing.push('homepage')
    if (f.topics === 0) missing.push('topics')
    if (!f.unread && f.release === null) missing.push('release')
    else if (!f.unread && Number.isInteger(f.unreleasedDays) && f.unreleasedDays > RELEASE_LAG_DAYS) missing.push(`main ahead of ${f.release} by ${f.unreleasedDays} days`)
    if (missing.length > 0) gaps.push({ slug: r.slug, missing })
  }
  return { read: read.length, unread: read.filter((r) => r.face.unread).map((r) => r.slug), noFace: rows.length - read.length, gaps }
}

export function renderFace(status) {
  const g = faceGaps(status)
  const out = ['## Repository faces', '']
  if (g.read === 0) return [...out, 'Not measured: no public repository row carries a face read.', ''].join('\n')
  out.push(`Read ${g.read} public repositories (a description, homepage, topics and a release each, and main no more than ${RELEASE_LAG_DAYS} days ahead of the latest release).${g.noFace > 0 ? ` ${g.noFace} other rows carry no face read (private or archived, or from an older snapshot).` : ''}`, '')
  if (g.unread.length > 0) out.push(`Release not read, so no release gap claimed: ${g.unread.join(', ')}.`, '')
  if (g.gaps.length === 0) out.push('No gaps.', '')
  else out.push(...g.gaps.map((x) => `- [${x.slug}](https://github.com/${x.slug}): missing ${x.missing.join(', ')}`), '')
  return out.join('\n')
}

/** The four counts (plan row 1.169). Absent from a hosted run: the board is on the Mac, so it says so rather than print four zeros. */
export function renderFourCounts(status) {
  const f = status.fourCounts
  const out = ['## Four counts', '']
  if (!f || f.measured !== true) return [...out, `Not measured: ${f?.why ?? "ship-bot's board is on the Mac, and this run did not read it"}.`, ''].join('\n')
  out.push(`From ship-bot's board of ${etStamp(f.at)}. Owner-only plan rows are not read here.`, '')
  const sections = [['Needs owner', f.needsOwner], ['In review', f.inReview], ['Ready, not merging', f.ready], ['Merged, not live', f.mergedNotLive]]
  for (const [title, list] of sections) {
    out.push(`### ${title}: ${list.length}`, '')
    for (const x of list) out.push(`- ${x.number === null ? x.repo : `${x.repo}#${x.number}`}, ${x.ageDays === null ? 'age not read' : `${x.ageDays} d`}: ${cell(x.reason)}`)
    if (list.length > 0) out.push('')
  }
  return out.join('\n')
}

/** Open report issues by label, oldest first (plan row 1.441). A list that was not read says so, never "none". */
export function renderReportIssues(status) {
  const r = status.reportIssues
  const out = ['## Open report issues', '']
  if (!r || r.measured !== true) return [...out, `Not measured: ${r?.why ?? 'this data carries no issue search'}.`, ''].join('\n')
  if (r.issues.length === 0) out.push(r.gaps.length > 0 ? 'None found, but see the gaps below.' : 'None open.', '')
  else {
    out.push('| Label | Age | Repository | Issue |', '|---|---|---|---|')
    for (const i of r.issues) {
      const label = `${i.problem ? `**${i.problem}** ` : ''}${cell(i.label ?? '')}`.trim()
      const repo = i.slug === null ? 'not named' : short(i.slug)
      const issue = i.number === null ? '' : `[#${i.number}](https://github.com/${i.slug}/issues/${i.number}) ${cell(i.title)}`
      out.push(`| ${label} | ${i.ageDays === null ? 'not read' : `${i.ageDays} d`} | ${repo} | ${issue} |`)
    }
    out.push('')
  }
  if (r.issues.some((i) => i.slug === null)) out.push('Not named: a private or unlisted repository. `fleet-status` on the Mac names it.', '')
  out.push('Only repositories in this report are checked against their issue counts.', '')
  if (r.gaps.length > 0) out.push('Gaps:', '', ...r.gaps.map((g) => `- ${g}`), '')
  return out.join('\n')
}

/**
 * Failed Dependabot updater jobs of the last 7 days (plan row 1.601), apart from the red mains. A row without the count
 * (unreadable, or an older snapshot) is named as not read, never taken for 0.
 */
export function updaterLine(status) {
  const repos = (n) => `${n} ${n === 1 ? 'repository' : 'repositories'}`
  const failed = status.repos.filter((r) => r.updaterFailed > 0)
  const unread = status.repos.filter((r) => !Number.isInteger(r.updaterFailed)).length
  const gap = unread > 0 ? ` ${repos(unread)} not read.` : ''
  if (failed.length === 0) return `Dependency updates failing: ${unread === 0 ? 'none in the last 7 days.' : unread === status.repos.length ? 'not measured.' : `none found in the last 7 days.${gap}`}`
  const total = failed.reduce((n, r) => n + r.updaterFailed, 0)
  return `Dependency updates failing: ${total} in the last 7 days, in ${repos(failed.length)} (${failed.map((r) => `${short(r.slug)} ${r.updaterFailed}`).join(', ')}). Not counted as red mains.${gap}`
}

export function summaryLine(status) {
  const s = summarize(status)
  const oldest = s.oldest ? `oldest ${s.oldest.ageDays} days (${short(s.oldest.slug)} #${s.oldest.number})` : 'none open'
  const tail = s.unavailable.length ? `, ${s.unavailable.length} repos unreadable` : ''
  return `${s.openPrs} open PRs, ${oldest}, ${s.redMains.length} red mains, ${s.lapsed} lapsed backlog items, ${s.dependabotRed} dependabot red, ${alertsPhrase(s)}, ${s.waiting} waiting on the owner${tail}.`
}

export function render(status) {
  const out = ['<!-- Generated by scripts/write-status-md.mjs from status.json. Do not edit by hand. -->', '# Fleet status', '', `Data from ${etStamp(status.generatedAt)}, rendered ${etStamp(status.renderedAt ?? status.generatedAt)}.${status.carried && status.branchesReadAt ? ` Branches with no PR are as of ${etStamp(status.branchesReadAt)}.` : ''}`, '', summaryLine(status), '', updaterLine(status), '', kitSummary(status.repos, canonicalKitVersion()), '']
  if (aiUsePinLine(status.aiUsePin)) out.push(aiUsePinLine(status.aiUsePin), '')
  // A run on the Mac never reads them, so it says nothing rather than contradict the published report.
  for (const line of status.local && !status.aiUseTags ? [] : aiUseTagLines(status.aiUseTags)) out.push(line, '')
  if (status.dormant?.length) out.push(`Dormant, not tracked: ${status.dormant.map(short).join(', ')}.`, '')
  out.push(renderReportIssues(status))
  out.push('## Hygiene', '', '| Row | Count |', '|---|---|')
  for (const h of hygiene(status)) out.push(`| ${h.row} | ${h.count === null ? 'not measured' : h.count} |`)
  const gone = status.repos.filter((r) => r.unavailable).length
  out.push('', gone > 0 ? `Repository rows exclude ${gone} unreadable repositories.` : 'Repository rows cover the repositories listed below.', '')
  for (const r of [...status.repos].sort((a, b) => a.slug.localeCompare(b.slug))) {
    out.push(`## [${r.slug}](https://github.com/${r.slug})`, '')
    if (r.unavailable) {
      out.push(`**Unavailable:** ${cell(r.unavailable)}`, '')
      continue
    }
    if (r.redacted) {
      out.push(`(private, counts only) main ${r.mainRed ? '**red**' : 'ok'} · ${r.openPrCount} open PRs · ${r.lapsedBacklogCount} lapsed backlog items · ${r.dependabotRedCount} dependabot red · ${alertsCell(r.alertsOverdue)}`, '')
      continue
    }
    const facts = [
      `main ${r.mainRed ? '**red**' : 'ok'}`,
      `last deploy ${r.lastDeploy ? `[${etStamp(r.lastDeploy.at)}](${r.lastDeploy.url})` : 'none found'}`,
      `${r.incidents7d} incident lines in 7 days`,
      `${r.dependabotRed} dependabot red`,
      alertsCell(r.alertsOverdue, r.alertsUnread),
      `vendored kit ${r.kitVersion ?? 'none'}`,
    ]
    out.push(facts.join(' · '), '')
    if (r.openPrs.length > 0) {
      out.push('| PR | Title | Age | Labels | Review | CI | Next |', '|---|---|---|---|---|---|---|')
      for (const p of r.openPrs) {
        out.push(`| [#${p.number}](https://github.com/${r.slug}/pull/${p.number})${p.draft ? ' draft' : ''} | ${cell(p.title)} | ${p.ageDays} d | ${cell(p.labels.join(', '))} | ${p.review} | ${p.ci} | ${cell(p.next ?? '')} |`)
      }
      out.push('')
    } else out.push('No open pull requests.', '')
    if (r.branchesAhead.length > 0) out.push(`Branches ahead with no PR: ${r.branchesAhead.map((b) => `${cell(b.branch)} (${b.unrelated ? "no shared history" : "+" + b.ahead})`).join(', ')}`, '')
    if ((r.idlePrs ?? []).length > 0) out.push(`Idle PRs: ${r.idlePrs.map((p) => `#${p.number} (${p.idleDays} d)`).join(', ')}`, '')
    if ((r.duplicatePrs ?? []).length > 0) out.push(`Duplicate PRs per backlog id: ${r.duplicatePrs.map((d) => `${cell(d.id)} (${d.prs.map((n) => `#${n}`).join(', ')})`).join('; ')}`, '')
    if (r.lapsedBacklog.length > 0) out.push(`Lapsed backlog: ${r.lapsedBacklog.map((e) => `${cell(e.id)} (${e.reviewBy})`).join(', ')}`, '')
  }
  if (status.local) {
    const l = status.local
    const rows = [
      ['Clones behind origin', l.behindClones, (b) => `${b.dir} (${b.branch}, ${b.behind} behind)`],
      ['Installed tools behind main', l.installedTools ?? null, showInstalled],
      ['Worktrees over 7 days', l.oldWorktrees, (w) => `${w.clone}: ${w.path} (${w.ageDays === null ? 'missing' : `${w.ageDays} d`})`],
      ['Sessions idle over 24 h', l.idleSessions, (x) => `${x.id} (${x.idleHours} h)`],
    ]
    out.push(`## Mac hygiene (measured ${etStamp(l.measuredAt)})`, '')
    for (const [name, list, show] of rows) out.push(`${name}: ${list === null ? 'not measured' : list.length === 0 ? 'none' : list.map(show).map(cell).join('; ')}`, '')
    if (l.unread.length > 0) out.push(`Unreadable clones (their rows are not measured): ${l.unread.join(', ')}`, '')
    if ((l.installedToolsUnread ?? []).length > 0) out.push(`Installed tools not read (their row is not measured): ${l.installedToolsUnread.join(', ')}`, '')
    if (l.behindFetchFailed.length > 0) out.push(`Fetch failed, so clones behind origin is not measured: ${l.behindFetchFailed.join(', ')}`, '')
  }
  if (!status.local && status.localCounts) {
    // Counts only: the lists stay on the Mac. Each row carries its own measured time; a null row says so.
    out.push('## Mac hygiene (counts from the janitor)', '')
    const names = { dirtyClones: 'Dirty clones', behindClones: 'Clones behind origin', installedTools: 'Installed tools behind main', oldWorktrees: 'Worktrees over 7 days', idleSessions: 'Sessions idle over 24 h', keptBranches: 'Branches with no PR kept on purpose' }
    for (const [key, name] of Object.entries(names)) {
      const r = localRow(status, key)
      out.push(`${name}: ${r.count === null ? 'not measured' : `${r.count}${r.measuredAt ? ` (measured ${etStamp(r.measuredAt)})` : ''}`}`, '')
    }
  }
  out.push(renderFourCounts(status))
  out.push(renderFace(status))
  if (status.prCost !== undefined) out.push(...renderPrCost(status.prCost, status.prCostUnread))
  if (status.inventory) out.push(renderInventory(inventoryWithCounts(status), etStamp))
  if (status.dotgithub) out.push(renderDotgithub(status.dotgithub, etStamp))
  if (status.dirtyLocal) {
    out.push('## Local clones with unsaved work', '')
    if (status.dirtyLocal.length === 0) out.push('None.', '')
    else {
      out.push('| Clone | Branch | Uncommitted | Unpushed |', '|---|---|---|---|')
      for (const d of status.dirtyLocal) out.push(`| ${cell(d.dir)} | ${cell(d.branch)} | ${d.uncommitted} | ${d.unpushed} |`)
      out.push('')
    }
  }
  return `${out.join('\n')}\n`
}

/** At most 10 lines for ntfy. */
export function digest(status) {
  const s = summarize(status)
  const lines = [summaryLine(status)]
  const rows = hygiene(status)
  const counts = rows.filter((h) => h.count !== null && h.count > 0).map((h) => `${h.row} ${h.count}`)
  const unmeasured = rows.filter((h) => h.count === null).length
  if (counts.length > 0 || unmeasured > 0) lines.push(`Hygiene:${unmeasured > 0 ? ` ${unmeasured} rows not measured;` : ''} ${counts.join('; ') || 'nothing found'}`)
  for (const slug of s.redMains) lines.push(`Red main: ${short(slug)}`)
  for (const slug of s.unavailable) lines.push(`Unreadable: ${short(slug)}`)
  const kitLag = kitLagLine(status.repos, canonicalKitVersion(), kitProjects())
  if (kitLag) lines.push(kitLag)
  if (aiUsePinLine(status.aiUsePin)) lines.push(aiUsePinLine(status.aiUsePin))
  const tags = status.aiUseTags
  if (!tags) lines.push('AI use tags: not measured.')
  if (tags?.gaps.length || tags?.errors.length) {
    const names = (rows) => rows.map((r) => short(r.slug)).join(', ')
    lines.push(`AI use tags:${tags.gaps.length ? ` gaps on ${names(tags.gaps)}.` : ''}${tags.errors.length ? ` Not checked: ${names(tags.errors)}.` : ''}`)
  }
  for (const p of s.prs.filter(waitingOnOwner).slice(0, 4)) lines.push(`Owner: ${short(p.slug)} #${p.number} ${p.title}`.slice(0, 120))
  // Weekly (plan row 1.30 d): the Monday digest carries the public repository's upkeep line.
  if (status.dotgithub && isWeeklyDay(new Date(status.generatedAt))) lines.splice(1, 0, digestLine(status.dotgithub))
  const kept = lines.length > 10 ? [...lines.slice(0, 9), `...and ${lines.length - 9} more, see STATUS.md`] : lines
  return `${kept.join('\n')}\n`
}

function arg(name) {
  const at = process.argv.indexOf(name)
  return at !== -1 ? process.argv[at + 1] : null
}

if (isMain(import.meta.url)) {
  const status = JSON.parse(readFileSync(arg('--in') ?? 'status.json', 'utf8'))
  if (process.argv.includes('--digest')) process.stdout.write(digest(status))
  else {
    writeFileSync(arg('--out') ?? 'STATUS.md', render(status))
    console.log(`write-status-md: ${status.repos.length} repositories`)
  }
}
