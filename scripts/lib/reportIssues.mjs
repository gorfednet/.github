/**
 * Open report issues (plan row 1.441). A scheduled report keeps one open issue and leaves main green, so
 * nothing reads it unless this does. One search query covers the whole fleet; no repository is asked in turn.
 *
 * An issue is a report issue when it carries a label below, or when a bot filed it. A bot's issue with no
 * label, or with a label this list does not know, is listed and marked: a new report workflow that files as
 * a bot shows up here until its label is added. A person's issue counts only under a listed label.
 *
 * status.json is published on a public branch, so only an issue in a repository whose row is public and whole
 * keeps its repository, number and title. Anywhere else it is a label and an age, and an unlisted label is
 * not repeated. A run that keeps its output on the Mac (`includePrivate`) names everything.
 */

/** The labels the report workflows file their issues under. */
export const REPORT_LABELS = [
  'affiliate-terms',
  'catalog-connectivity',
  'ci-alert',
  'dead-ends',
  'expiry-watch',
  'journeys',
  'kit-drift',
  'live-imports',
  'prod-probe',
  'production-monitor',
  'rules-freshness',
  'seed-freshness',
  'weekly-report',
  'worker-health',
]

export const SEARCH = 'user:gorfednet is:issue is:open archived:false'

const DAY = 86_400_000
const slugOf = (item) => String(item.repository_url ?? '').split('/repos/')[1] ?? ''

/** Every page of the one search. `short` says why the result is not the whole answer, else null. */
export function searchOpenIssues(json) {
  const pages = json(['api', '--paginate', '--slurp', `search/issues?q=${encodeURIComponent(SEARCH)}&per_page=100`])
  const items = pages.flatMap((p) => p.items)
  const total = pages[0]?.total_count
  if (!Number.isInteger(total)) throw new Error('the search answered without a total_count')
  let short = null
  if (pages.some((p) => p.incomplete_results)) short = 'GitHub marked the search incomplete'
  else if (items.length < total) short = `the search returned ${items.length} of ${total} open issues`
  return { items, short }
}

/**
 * The section's data from the search result and the run's repository rows. `gaps` names everything that keeps
 * the list from being complete or an issue from being sorted.
 */
export function reportIssues({ items, short = null }, rows, { now = new Date(), dormant = [], includePrivate = false } = {}) {
  const rowOf = new Map(rows.map((r) => [r.slug.toLowerCase(), r]))
  const asleep = new Set(dormant.map((s) => s.toLowerCase()))
  const found = new Map()
  const issues = []
  const gaps = short ? [`${short}, so this list is not complete`] : []
  for (const item of items) {
    const key = slugOf(item).toLowerCase()
    found.set(key, (found.get(key) ?? 0) + 1)
    if (asleep.has(key)) continue
    const labels = (item.labels ?? []).map((l) => String(l.name))
    const known = labels.find((l) => REPORT_LABELS.includes(l)) ?? null
    if (known === null && item.user?.type !== 'Bot') continue
    const row = rowOf.get(key)
    const open = includePrivate || (Boolean(row) && !row.redacted && !row.unavailable)
    const created = Date.parse(item.created_at)
    issues.push({
      // Nothing says a repository with no row is public, and a private row's report state is not published.
      slug: open ? (row?.slug ?? slugOf(item)) : null,
      number: open ? item.number : null,
      title: open ? String(item.title ?? '') : null,
      label: known ?? (open && labels.length > 0 ? labels.join(', ') : null),
      problem: known !== null ? null : labels.length === 0 ? 'no label' : 'unknown label',
      ageDays: Number.isFinite(created) ? Math.max(0, Math.floor((now - created) / DAY)) : null,
    })
  }
  // The repository read already says how many issues are open. Fewer from the search means it could not see them.
  for (const row of rows) {
    if (row.unavailable) gaps.push(`${row.slug}: repository unreadable, so its issues were not checked against the search`)
    else if (row.archived || asleep.has(row.slug.toLowerCase())) continue
    else if (!Number.isInteger(row.openIssueCount)) gaps.push(`${row.slug}: open issue count not read, so the search was not checked against it`)
    else {
      const seen = found.get(row.slug.toLowerCase()) ?? 0
      if (seen >= row.openIssueCount) continue
      // A private row's issue count is not published, here or anywhere.
      gaps.push(row.redacted ? `${row.slug}: the search returned fewer open issues than GitHub counts` : `${row.slug}: GitHub counts ${row.openIssueCount} open issues, the search returned ${seen}`)
    }
  }
  issues.sort((a, b) => String(a.label ?? '').localeCompare(String(b.label ?? '')) || (b.ageDays ?? Infinity) - (a.ageDays ?? Infinity) || String(a.slug).localeCompare(String(b.slug)))
  return { measured: true, issues, gaps }
}

/** The whole read. A failed search is "not measured" with a fixed phrase, never the error text and never an empty list. */
export function collectReportIssues(rows, { json, now, dormant, includePrivate, log = console.error }) {
  try {
    return reportIssues(searchOpenIssues(json), rows, { now, dormant, includePrivate })
  } catch (cause) {
    const text = String(cause.stderr || cause.message)
    const why = /rate limit/i.test(text) ? 'GitHub rate limit exceeded' : 'the issue search failed'
    // The status code or error class only: the text can quote what it read.
    log(`::error::fleet-status could not list the open report issues: ${why} (${/HTTP \d{3}/.exec(text)?.[0] ?? cause.name})`)
    return { measured: false, why, issues: [], gaps: [] }
  }
}
