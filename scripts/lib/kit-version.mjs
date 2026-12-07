/**
 * Which verification-kit version each fleet repository's gate runs, and how far
 * that is from the canonical one in this repository.
 *
 * The gate runs this repository's kit at the ref each caller workflow pins
 * (`uses: gorfednet/.github/...@<ref>`), not the copy vendored under the
 * caller's `verification-kit/`. So drift is read from the pin (plan row 2.9):
 * `@main` is the canonical kit itself, any other ref is compared by the kit
 * version at that ref.
 *
 * The vendored copy is still held to the canonical version too (`kitVersion`,
 * the rule from before row 2.9): the gate no longer runs it, but the shared
 * production-healthcheck workflow still runs scripts from the caller's own
 * `verification-kit/bin`, so a copy far behind is old code running in the
 * live monitor. Any repository that carries a copy is held, whatever its
 * workflows call: a copy that exists can be run. A repository with no copy
 * is not failed for that (the old `missing` gap is gone).
 *
 * Read on a schedule (fleet-status.yml), never per pull request: a pull
 * request cannot change what upstream released, so a per-PR drift gate fails
 * for reasons the author cannot fix (rule 5, docs/verification-rules.md
 * "2026-10 right-sizing"). `check-kit-drift` still holds a repository's copy to
 * its own manifest; this is the half that notices a pin nobody has moved.
 *
 * "Far behind" is more than one minor, or any major. A pin that cannot be read
 * (an empty or unreadable workflow list, an unreadable ref, a ref with no kit,
 * or no gate caller in a repository at tier 1 or above) is an error row that
 * fails, as does an unreadable version: nothing here treats "could not tell"
 * as current. Informational and never failing: `none` (a tier-0 repository
 * with no gate caller) and `untiered` (a repository fleet.json does not list,
 * counted but never named). `vendored` (a repository whose workflows run its
 * own verification-kit/bin) is held to its vendored manifest version.
 */
export function parseVersion(text) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(text ?? '').trim())
  return m ? { major: +m[1], minor: +m[2], patch: +m[3] } : null
}

/** 'current' | 'behind' (one minor or a patch) | 'far-behind' | 'ahead' | 'unknown'. */
export function kitGap(pinned, canonical) {
  const v = parseVersion(pinned)
  const c = parseVersion(canonical)
  if (v === null || c === null) return 'unknown'
  if (v.major !== c.major) return c.major > v.major ? 'far-behind' : 'ahead'
  if (v.minor !== c.minor) return c.minor < v.minor ? 'ahead' : c.minor - v.minor > 1 ? 'far-behind' : 'behind'
  if (v.patch !== c.patch) return c.patch < v.patch ? 'ahead' : 'behind'
  return 'current'
}

/** A row's gap, from its pin: `main` is current by definition, an error or a missing pin is 'error', another ref is compared by the version found there. */
export function pinGap(row, canonical) {
  const pin = row.kitPin
  if (pin?.none === true) return 'none'
  if (pin?.untiered === true) return 'untiered'
  if (pin?.vendored === true) return pin.error ? 'error' : kitGap(pin.version, canonical)
  if (!pin || pin.error || typeof pin.ref !== 'string' || pin.ref === '') return 'error'
  if (pin.ref === 'main') return 'current'
  return kitGap(pin.version, canonical)
}

/** What the row says it is pinned to, for messages. */
export const pinLabel = (row) => {
  const pin = row.kitPin
  if (pin?.none === true) return 'no shared gate'
  if (pin?.untiered === true) return 'untiered'
  if (pin?.vendored === true && !pin.error) return `vendored kit ${pin.version || 'unreadable'}`
  if (!pin || pin.error) return `unreadable pin${pin?.error ? ` (${pin.error})` : ''}`
  if (typeof pin.ref !== 'string' || pin.ref === '') return 'unreadable pin'
  return pin.ref === 'main' ? '@main' : `@${pin.ref.length > 12 ? pin.ref.slice(0, 7) : pin.ref} (kit ${pin.version || 'unreadable'})`
}

// An archived repository can't be changed, so a kit gap there is not one anyone can fix (plan row 1.198).
// Only an explicit `archived: true` skips a row. A row with no flag counts as live: the flag is written
// only when GitHub says archived, so absence is the normal live case, and treating it as archived would
// switch the check off for every repository a failed or older read left unflagged.
const measured = (r) => !r.unavailable && r.archived !== true && r.kitPin !== undefined
const FAILING = ['far-behind', 'ahead', 'unknown', 'error']

/** The vendored copy's gap when the row carries one and its pin is not already that copy; null when there is none to hold. */
export function copyGap(row, canonical) {
  if (typeof row.kitVersion !== 'string' || row.kitPin?.vendored === true) return null
  return kitGap(row.kitVersion, canonical)
}

/**
 * Every row that is off canonical beyond one minor: pinned far behind, ahead of canonical, an unreadable version, or a pin that could
 * not be read; and, where the pin passes, a vendored copy far behind, ahead or unreadable (kind `vendored`). The fleet-status run fails only
 * for the rows `splitKitFailures` calls broken: far behind alone is lag, reported and not failed (plan row 1.218). A dormant repository (fleet.json monitorClass) is reported but never fails, so a standing
 * exemption cannot bury a real alert. `projects` is fleet.json's list.
 */
export function kitFailures(repos, canonical, projects = []) {
  const byslug = new Map(projects.map((p) => [p.slug, p]))
  return repos
    .filter(measured)
    .filter((r) => byslug.get(r.slug)?.monitorClass !== 'dormant')
    .map((r) => {
      let gap = pinGap(r, canonical)
      // Defence in depth: `none` is only for tier 0. At tier 1 and above a row with no gate caller fails whatever wrote it.
      if (gap === 'none' && (byslug.get(r.slug)?.tier ?? 0) >= 1) gap = 'error'
      const kind = r.kitPin?.vendored === true ? 'vendored' : r.kitPin?.error || typeof r.kitPin?.ref !== 'string' ? 'error' : 'ref'
      // One line per repository: the pin's failure first, else the copy's.
      const copy = copyGap(r, canonical)
      if (!FAILING.includes(gap) && FAILING.includes(copy)) return { slug: r.slug, pin: `vendored kit ${r.kitVersion || 'unreadable'}`, gap: copy, kind: 'vendored' }
      return { slug: r.slug, pin: gap === 'error' && r.kitPin?.none === true ? 'no gate caller at tier 1 or above' : pinLabel(r), gap, kind }
    })
    .filter((r) => FAILING.includes(r.gap))
}

/** Lag: a readable pin or copy more than one minor, or any major, behind canonical. Reported, never a red run (plan row 1.218). `ahead` is not lag: it stays in the failures. */
const LAGGING = ['far-behind']

/**
 * Splits kitFailures into `lag` (a readable pin or vendored copy far behind or ahead: shown in STATUS.md and the
 * digest, never failing the run) and `broken` (a pin or version that could not be read: nothing is assumed current,
 * so the run stays red).
 */
export function splitKitFailures(repos, canonical, projects = []) {
  const rows = kitFailures(repos, canonical, projects)
  const byslug = new Map(repos.map((r) => [r.slug, r]))
  // A lagging pin must not hide a vendored copy that is unreadable or ahead of canonical on the same row: that one stays red.
  const copyBroken = (r) => r.kind === 'ref' && ['unknown', 'ahead'].includes(copyGap(byslug.get(r.slug), canonical))
  const lag = rows.filter((r) => r.kind !== 'error' && LAGGING.includes(r.gap) && !copyBroken(r))
  const broken = rows.filter((r) => !lag.includes(r)).map((r) => (copyBroken(r) && LAGGING.includes(r.gap) ? { slug: r.slug, pin: `vendored kit ${byslug.get(r.slug).kitVersion || 'unreadable'}`, gap: copyGap(byslug.get(r.slug), canonical), kind: 'vendored' } : r))
  return { lag, broken }
}

/** One digest line naming the lagging repositories; empty when none lag. */
export function kitLagLine(repos, canonical, projects = []) {
  const { lag } = splitKitFailures(repos, canonical, projects)
  return lag.length === 0 ? '' : `Kit lag: ${lag.map((r) => `${r.slug.replace(/^gorfednet\//, '')} ${r.pin} (${r.gap})`).join(', ')}`
}

/** One line for STATUS.md: the gate's pin, not the vendored copy. */
export function kitSummary(repos, canonical) {
  const ok = repos.filter(measured)
  const none = ok.filter((r) => pinGap(r, canonical) === 'none')
  // Untiered repositories (not in the public fleet.json) are counted, never named: the status branch is public.
  const untiered = ok.filter((r) => pinGap(r, canonical) === 'untiered').length
  // Counted, never named, like untiered ones: a silent skip would read as a clean fleet (plan row 1.200).
  const archived = repos.filter((r) => !r.unavailable && r.archived === true).length
  const vendored = ok.filter((r) => r.kitPin?.vendored === true)
  const pinned = ok.filter((r) => !['none', 'untiered'].includes(pinGap(r, canonical)) && !vendored.includes(r))
  const off = [...pinned, ...vendored].filter((r) => pinGap(r, canonical) !== 'current')
  const parts = [
    off.length === 0
      ? `Kit: ${pinned.every((r) => r.kitPin?.ref === 'main') ? `all ${pinned.length} repos pin the gate at main` : `all ${pinned.length} repos on the canonical kit, ${pinned.filter((r) => r.kitPin?.ref === 'main').length} at main and ${pinned.filter((r) => r.kitPin?.ref !== 'main').length} pinned to a fixed ref`} (${canonical})${vendored.length ? `, ${vendored.length} run their own kit copy` : ''}`
      : `Kit: canonical ${canonical}; gate pin not current: ${off.map((r) => `${r.slug.replace(/^gorfednet\//, '')} ${pinLabel(r)} (${pinGap(r, canonical)})`).join(', ')}`,
  ]
  const stale = ok.filter((r) => FAILING.includes(copyGap(r, canonical)))
  if (stale.length) parts.push(`vendored copy not current: ${stale.map((r) => `${r.slug.replace(/^gorfednet\//, '')} ${r.kitVersion || '(unreadable)'} (${copyGap(r, canonical)})`).join(', ')}`)
  if (untiered) parts.push(`${untiered} untiered repo${untiered === 1 ? '' : 's'} not checked`)
  if (archived) parts.push(`${archived} archived, not checked`)
  if (none.length) parts.push(`no shared gate: ${none.map((r) => r.slug.replace(/^gorfednet\//, '')).join(', ')}`)
  return `${parts.join('; ')}.`
}
