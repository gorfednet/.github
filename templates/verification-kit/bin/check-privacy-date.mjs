#!/usr/bin/env node
/**
 * A privacy page's "last changed" date moves with its policy text, and only then.
 *
 * On 20 November 2026 a privacy date was queried as possibly stale. It happened
 * to be right that day, but nothing kept it right. Every site that publishes a privacy page carries a
 * line like "Last changed 18 November 2026. When this page changes, that date
 * changes with it." That sentence is a promise to visitors, and until this check
 * it was a habit.
 *
 * What it reads is the pull request's own diff and nothing else (V5, rule 5): the
 * policy text and the shown date at the merge base, the same at HEAD, and the
 * dates of the commits in between (author dates; the commit date only when an
 * edit is older than the date the base shows). No network, no other repository.
 *
 *   - Policy text changed, date unchanged               -> fail
 *   - Policy text changed, date not the day of the latest
 *     commit that changed it (or earlier than before)    -> fail
 *     (an older edit landing on a later date keeps that date, see requiredFor)
 *   - Shown words and the date attribute disagree        -> fail
 *   - Date changed, visible policy text unchanged        -> ::warning (a link,
 *     attribute, excluded region or imported text may have changed)
 *   - Neither changed, or both moved to the right day    -> pass
 *
 * The config is a contract too: a PR may not change an entry's region, exclude
 * or datePattern in the same change that touches the page, may not drop a guarded
 * page, and may re-point an entry's file only as a real move (the old file gone).
 * A config that turns up at a new path is held to the one the base already had.
 *
 * Exit 0: pass, or findings in warn mode. Exit 1: findings. Exit 2: could not
 * tell (a page, date, base or config it cannot read, or a crash), in either mode.
 * "mode": "warn" needs "planRow" (the plan row that fixes the site) and softens
 * findings only. A PR cannot soften its own run: with an enforcing config at the
 * base, its findings still fail, so the switch to warn lands on its own first.
 *
 * "Policy text" is the visible text of the configured region of the configured
 * file, with the date itself, tags, comments and whitespace taken out. Shared
 * chrome (header, nav, footer) is excluded by naming the region or a pattern in
 * the config, so a footer-only change stays green. The check fails closed: a
 * missing file, a region that matches nothing, a date it cannot parse, a page
 * with almost no text, or a base ref it cannot resolve is an error, never a pass.
 *
 * Usage:
 *   node verification-kit/bin/check-privacy-date.mjs --config privacy-date.config.json
 *     [--base origin/main]       default: origin/$GITHUB_BASE_REF, else origin/main
 *     [--head HEAD]
 *     [--today YYYY-MM-DD]       accept this date as the PR's date (tests, rebases)
 *     [--tz America/Toronto]     time zone the commit dates are read in
 *
 * Config (JSON), run from the repository root:
 *   { "mode": "enforce",                          optional: "enforce" (default) or "warn"
 *     "planRow": "2.17",                          required with "warn"
 *     "pages": [ {
 *       "name": "privacy",
 *       "file": "privacy.html",
 *       "region": ["<main", "</main>"],            optional: start and end regex; both must match
 *       "exclude": ["<footer[\\s\\S]*?</footer>"],  optional: regexes cut out before comparing
 *       "dateFile": "privacy.html",                optional: where the date lives (default: file)
 *       "datePattern": "Last changed\\s*<time[^>]*datetime=\"(\\d{4}-\\d\\d-\\d\\d)\"[^>]*>[^<]*</time>"
 *   } ] }
 * `datePattern` is a case-insensitive regex with one capture group holding the
 * date (ISO, "18 November 2026" or "November 18, 2026"). The whole match is cut
 * out of the policy text, so the visible date is never read as policy. Entries
 * that read the same date (one dateFile, one place in it) share one required day.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { posix } from 'node:path'
import { rejectUnknownArgument } from '../lib/cliArgs.mjs'
import { isMain } from '../lib/isMain.mjs'

const TOOL = 'check-privacy-date'
const MIN_POLICY_CHARS = 200

const MONTHS = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
]

/** Could not tell: nothing was compared, so it fails in either mode (exit 2). */
export class PrivacyDateError extends Error {}
/** Read, and wrong: a finding about the page itself (exit 1, softened by warn mode). */
class PrivacyDateFinding extends PrivacyDateError {}
const bail = (message) => {
  throw new PrivacyDateError(message)
}

/** A full or abbreviated English month name to 1..12, or 0. */
function monthNumber(name) {
  const n = name.toLowerCase().replace(/\.$/, '')
  const i = MONTHS.findIndex((m) => m === n || (n.length >= 3 && m.startsWith(n.slice(0, 3)) && (n.length === 3 || n === 'sept')))
  return i + 1
}

/** "2026-11-18", "18 November 2026" or "November 18, 2026" to ISO, or null. */
export function parseDate(raw) {
  const text = String(raw).trim().replace(/\s+/g, ' ')
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  let y, mo, d
  if (m) [y, mo, d] = [m[1], m[2], m[3]]
  else if ((m = /^(\d{1,2}) ([A-Za-z]+\.?),? (\d{4})$/.exec(text))) {
    d = m[1]
    mo = monthNumber(m[2])
    y = m[3]
  } else if ((m = /^([A-Za-z]+\.?) (\d{1,2}),? (\d{4})$/.exec(text))) {
    mo = monthNumber(m[1])
    d = m[2]
    y = m[3]
  } else return null
  mo = Number(mo)
  d = Number(d)
  y = Number(y)
  if (!(mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) return null
  const probe = new Date(Date.UTC(y, mo - 1, d))
  if (probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) return null
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

// A character and its entity read the same, so swapping one for the other is not an edit.
const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '\u00a9', middot: '\u00b7', hellip: '\u2026',
  ndash: '\u2013', mdash: '\u2014', lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d',
}
function decodeEntity(entity, body) {
  if (!body.startsWith('#')) return Object.hasOwn(ENTITIES, body) ? ENTITIES[body] : entity
  const code = /^#x/i.test(body) ? Number.parseInt(body.slice(2), 16) : Number(body.slice(1))
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity
}

/** The text a visitor would read, for comparing two versions of a page. */
export function visibleText(source) {
  return source
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, ' ')
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/\{\s*(['"`])\s*\1\s*\}/g, ' ') // JSX {' '} spacers
    .replace(/=>/g, ' ') // or an arrow function in a JSX attribute ends its tag early
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, decodeEntity)
    .replace(/\s+/g, ' ')
    .trim()
}

function compile(pattern, where) {
  try {
    return new RegExp(pattern, 'i')
  } catch (cause) {
    return bail(`${where}: "${pattern}" is not a valid regular expression (${cause.message}).`)
  }
}

/**
 * Reduce one page's source to its policy text and its date. Throws on anything
 * it cannot read, because a check that cannot read the page has checked nothing.
 */
export function readPolicy(page, source, dateSource) {
  const where = `page "${page.name}" (${page.file})`
  let text = source
  if (page.region) {
    if (!Array.isArray(page.region) || page.region.length !== 2) {
      bail(`${where}: "region" must be [startRegex, endRegex].`)
    }
    const start = compile(page.region[0], `${where} region start`).exec(text)
    if (!start) bail(`${where}: the region start ${JSON.stringify(page.region[0])} matches nothing, so no policy text was found.`)
    const rest = text.slice(start.index)
    const end = compile(page.region[1], `${where} region end`).exec(rest)
    if (!end) bail(`${where}: the region end ${JSON.stringify(page.region[1])} matches nothing after the start.`)
    text = rest.slice(0, end.index + end[0].length)
  }
  if (page.exclude !== undefined && !Array.isArray(page.exclude)) bail(`${where}: "exclude" must be an array of regexes.`)
  for (const pattern of page.exclude ?? []) {
    text = text.replace(new RegExp(compile(pattern, `${where} exclude`).source, 'gi'), ' ')
  }
  const dateRe = compile(page.datePattern, `${where} datePattern`)
  const found = new RegExp(dateRe.source, 'id').exec(dateSource)
  if (!found || found[1] === undefined) {
    bail(`${where}: datePattern found no date (it needs one capture group). A privacy page with no date it can read is an error.`)
  }
  const date = parseDate(found[1])
  if (!date) bail(`${where}: "${found[1]}" is not a date I can parse (ISO, "18 November 2026" or "November 18, 2026").`)
  // Every date-shaped string a visitor would read inside the match has to be the same day.
  const shown = visibleText(found[0])
  for (const m of shown.matchAll(/\b(\d{4}-\d{2}-\d{2}|\d{1,2} [A-Za-z]+\.?,? \d{4}|[A-Za-z]+\.? \d{1,2},? \d{4})\b/g)) {
    const other = parseDate(m[1])
    if (!other) bail(`${where}: the shown text has "${m[1]}", which looks like a date but is not one I can parse. A date it cannot parse is an error.`)
    if (other !== date) throw new PrivacyDateFinding(`${where}: the shown text says ${m[1]} but the date captured is ${date}. They have to be the same day.`)
  }
  text = text.replace(new RegExp(dateRe.source, 'gi'), ' ')
  const policy = visibleText(text)
  if (policy.length < MIN_POLICY_CHARS) {
    bail(`${where}: only ${policy.length} characters of policy text left after the region and exclusions (floor ${MIN_POLICY_CHARS}). The region or an exclusion is cutting out the page.`)
  }
  return { policy, date, dateAt: found.indices[1][0] }
}

/**
 * Judge one page. `before` is null when the page could not be read at the merge
 * base. `required` is the day the page has to show, from requiredFor, or null
 * when the policy text did not change. Returns failures and warnings: a date
 * that moved with no visible text change is a warning, because a link target, an
 * attribute, an excluded region or text imported from another file can change a
 * policy without changing what this check can see.
 */
export function judge(name, before, after, required) {
  const problems = []
  const warnings = []
  const policyChanged = before === null || before.policy !== after.policy
  const dateChanged = before === null || before.date !== after.date
  if (policyChanged && after.date !== required) {
    if (before !== null && after.date < before.date) {
      problems.push(`${name}: the policy text changed and the date moved back, from ${before.date} to ${after.date}. Set it to ${required}. (A revert is a change too: it takes the day of the revert, not the old date.)`)
    } else if (dateChanged) {
      problems.push(`${name}: the policy text changed and the date moved to ${after.date}, which is not the day of the latest commit that changed the policy text (${required}). Set it to ${required}. An amend, fixup or cherry-pick keeps its old author date: git commit --amend --reset-author gives it today's.`)
    } else {
      problems.push(`${name}: the policy text changed but the shown date is still ${after.date}. Move it to the day of the latest change to the policy text (${required}).`)
    }
  } else if (!policyChanged && dateChanged) {
    warnings.push(`${name}: the date moved from ${before.date} to ${after.date} but the visible policy text did not change. If a link, attribute, excluded region or imported text changed, that is fine; otherwise the date is false.`)
  }
  return { problems, warnings }
}

/**
 * The day a changed page has to show: the latest author day among the commits
 * that changed it. An edit written before the date the base already shows cannot
 * take its own day, which would be a step back. It takes the base's date, or the
 * day it was committed when that is later: an edit that sat on a branch while
 * main moved on keeps main's date, and an old commit picked onto the page today
 * needs today's. A base date later than the base's own commit was never true, so
 * nothing is measured from it.
 */
export function requiredFor({ authorDay, commitDay, beforeDate, baseDay }) {
  if (beforeDate === null || beforeDate > baseDay || authorDay >= beforeDate) return authorDay
  return commitDay > beforeDate ? commitDay : beforeDate
}

function git(args, cwd) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (cause) {
    const err = String(cause.stderr ?? cause.message).trim().split('\n')[0]
    return bail(`git ${args.join(' ')} failed: ${err}`)
  }
}

function showAt(rev, file, cwd) {
  try {
    return execFileSync('git', ['show', `${rev}:${file}`], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch {
    return null
  }
}

function dayIn(zone, instant) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(instant)
  const get = (t) => parts.find((p) => p.type === t).value
  return `${get('year')}-${get('month')}-${get('day')}`
}


/** A page's policy and date at a revision, or null when it cannot be read there. */
function tryRead(page, file, dateFile, rev, cwd) {
  const source = showAt(rev, file, cwd)
  if (source === null) return null
  const dateSource = dateFile === file ? source : showAt(rev, dateFile, cwd)
  if (dateSource === null) return null
  try {
    return readPolicy({ ...page, file }, source, dateSource)
  } catch (cause) {
    if (cause instanceof PrivacyDateError) return null
    throw cause
  }
}

const samePath = (a, b) => posix.normalize(a) === posix.normalize(b)
/** The entry's separate date file, or null when the date lives in the page itself. */
const ownDateFile = (entry) => (typeof entry.dateFile !== 'string' || samePath(entry.dateFile, entry.file) ? null : posix.normalize(entry.dateFile))
const sameJson = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
const sameScope = (a, b) => sameJson(a.region, b.region) && sameJson(a.exclude, b.exclude) && sameJson(a.datePattern, b.datePattern)

/** The latest author day, and the latest commit day, among the commits in the PR that changed this page's policy text. */
function latestPolicyDay({ page, dateFile, old, mergeBase, head, tz, cwd }) {
  const files = [...new Set([page.file, dateFile, old.file, old.dateFile])]
  // A commit from before the page moved holds it at the old path.
  const readAt = (rev) => tryRead(page, page.file, dateFile, rev, cwd) ?? tryRead(old.entry, old.file, old.dateFile, rev, cwd)
  const days = { authorDay: null, commitDay: null }
  const count = (line) => {
    const [, author, committer] = line.split(' ').map((v, i) => (i === 0 ? v : dayIn(tz, new Date(v))))
    // The latest across all of them, whatever the log order.
    if (days.authorDay === null || author > days.authorDay) days.authorDay = author
    if (days.commitDay === null || committer > days.commitDay) days.commitDay = committer
  }
  const list = (...args) => git(['log', '--reverse', '--format=%H %aI %cI', ...args, `${mergeBase}..${head}`, '--', ...files], cwd).trim().split('\n').filter(Boolean)
  // Merges are skipped: one that joins two edits differs from both parents, and so
  // does the merge commit GitHub builds for the run, dated the day it was built.
  for (const line of list('--no-merges')) {
    const sha = line.split(' ')[0]
    const now = readAt(sha)
    const prev = readAt(`${sha}^`)
    // A copy the config cannot read counts as changed: it is the safer reading.
    if (now === null || prev === null || now.policy !== prev.policy) count(line)
  }
  if (days.authorDay === null) {
    // The text changed and no commit at these paths did it: main moved the page while
    // the PR edited it at its old path, or the edit was made while resolving a merge.
    // Any day in the PR may be the one, so the latest is asked for.
    const all = (...args) => git(['log', '--format=%H %aI %cI', ...args, `${mergeBase}..${head}`], cwd).trim().split('\n').filter(Boolean)
    const commits = all('--no-merges')
    for (const line of commits.length > 0 ? commits : all()) count(line)
  }
  return days
}

/** Mode and shape, before anything is read. A config it cannot trust has guarded nothing. */
function validateConfig(config) {
  if (!config || !Array.isArray(config.pages) || config.pages.length === 0) {
    bail('the config lists no pages. A site with a privacy page has to name it; an empty list proves nothing.')
  }
  if (config.mode !== undefined && !['enforce', 'warn'].includes(config.mode)) {
    bail(`the config's mode is ${JSON.stringify(config.mode)}. It must be "enforce" or "warn".`)
  }
  if (config.mode === 'warn' && !/^\d+(\.\d+)+[a-z]?$/.test(String(config.planRow ?? ''))) {
    bail('the config\'s mode "warn" needs planRow: the plan row id that fixes this site.')
  }
  const names = new Set()
  for (const page of config.pages) {
    for (const key of ['name', 'file', 'datePattern']) {
      if (typeof page?.[key] !== 'string' || page[key] === '') bail(`a page entry is missing "${key}".`)
    }
    if (page.dateFile !== undefined && (typeof page.dateFile !== 'string' || page.dateFile === '')) bail(`page "${page.name}": dateFile must be a path. Leave it out when the date is in the page.`)
    if (names.has(page.name)) bail(`two page entries are named "${page.name}". Each needs its own name, so its base entry can be found.`)
    names.add(page.name)
  }
}

/** The parsed value, or undefined when it is not JSON. */
function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * The config that guarded the base, or null when nothing did (this PR adopts the
 * check). It is read at the same path; failing that, found by content anywhere in
 * the base tree, so a config that moved, or was rewritten at a new path, is still
 * held to the old one. Present but unreadable is an error: every lock would
 * otherwise switch off.
 */
function readBaseConfig({ mergeBase, configRel, cwd }) {
  const same = showAt(mergeBase, configRel, cwd)
  const unparsed = (path) => bail(`the base config ${path} does not parse, so what it guarded cannot be compared. Fix it in its own PR.`)
  if (same !== null) {
    const parsed = parseJson(same)
    if (parsed === undefined) unparsed(configRel)
    if (!Array.isArray(parsed?.pages)) bail(`the base config ${configRel} has no pages list.`)
    return parsed
  }

  let listed = ''
  try {
    listed = execFileSync('git', ['grep', '-lzIF', '"datePattern"', mergeBase], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (cause) {
    // git grep exits 1 for "no match"; anything else means the base was not searched.
    if (cause.status !== 1) bail(`the base could not be searched for an earlier config: ${String(cause.stderr ?? cause.message).trim().split('\n')[0]}`)
  }
  const found = []
  for (const path of listed.split('\0').filter(Boolean).map((l) => l.slice(mergeBase.length + 1))) {
    const text = showAt(mergeBase, path, cwd) ?? ''
    const parsed = parseJson(text)
    // Prose and code that quote a config are not one; a .json that names one and is broken may be.
    if (parsed === undefined && path.endsWith('.json') && /"pages"/.test(text)) unparsed(path)
    // Nor is a fixture: a config guards a page only if the page is there.
    if (Array.isArray(parsed?.pages) && parsed.pages.some((p) => typeof p?.file === 'string' && showAt(mergeBase, p.file, cwd) !== null)) {
      found.push({ path, parsed })
    }
  }
  if (found.length > 1) {
    bail(`the base has ${found.length} privacy-date configs (${found.map((f) => f.path).join(', ')}) and none at ${configRel}, so which one guarded the page cannot be told. Remove the unused one in its own PR first.`)
  }
  return found[0]?.parsed ?? null
}

export function runCheck({ config, base, head, today, tz, cwd, configRel = null }) {
  validateConfig(config)
  if (!configRel) bail('the config is not tracked by git, so the base config cannot be compared. Commit it.')
  git(['rev-parse', '--verify', `${base}^{commit}`], cwd)
  git(['rev-parse', '--verify', `${head}^{commit}`], cwd)
  let mergeBase
  try {
    mergeBase = git(['merge-base', base, head], cwd).trim()
  } catch {
    bail(`no merge base between ${base} and ${head}. Fetch full history (fetch-depth: 0) so the PR's own diff can be read.`)
  }
  const baseDay = dayIn(tz, new Date(git(['log', '-1', '--format=%cI', mergeBase], cwd).trim()))
  if (today && !(/^\d{4}-\d{2}-\d{2}$/.test(today) && parseDate(today))) bail(`--today wants YYYY-MM-DD, got ${JSON.stringify(today)}.`)

  const baseConfig = readBaseConfig({ mergeBase, configRel, cwd })
  // A PR may not soften its own run: with an enforcing config at the base, warn starts at the next PR.
  const soft = config.mode === 'warn' && (baseConfig === null || baseConfig.mode === 'warn')

  const problems = []
  const warnings = []
  for (const old of baseConfig?.pages ?? []) {
    if (!config.pages.some((p) => p.name === old.name)) {
      problems.push(`page "${old.name}" is in the base config but not in this PR's config. A guarded page is dropped only in warn mode: land "mode": "warn" with its planRow first, then drop the entry.`)
    }
  }

  const allDays = []
  const seen = []
  const read = []
  for (const page of config.pages) {
    const dateFile = page.dateFile ?? page.file
    let after
    try {
      after = tryReadStrict(page, dateFile, head, cwd)
    } catch (cause) {
      if (!(cause instanceof PrivacyDateFinding)) throw cause
      problems.push(cause.message)
      continue
    }
    const baseEntry = baseConfig?.pages.find((p) => p.name === page.name) ?? null
    const oldFile = baseEntry?.file ?? page.file
    const oldDateFile = baseEntry?.dateFile ?? baseEntry?.file ?? dateFile
    // Compare blobs, not path strings: "./privacy.html" and non-ASCII names never
    // match a diff's output, and a missed edit would pass.
    const blobAt = (rev, f) => {
      try {
        return git(['rev-parse', `${rev}:${f}`], cwd).trim()
      } catch {
        return null
      }
    }
    const pageTouched = [page.file, dateFile, oldFile, oldDateFile].some((f) => blobAt(mergeBase, f) !== blobAt(head, f))

    // Re-pointing the entry is accepted only as a real move: the old path is gone
    // at HEAD. Otherwise a stale copy could stand in for the page visitors read.
    // Whatever dateFile names, the old file must be gone: a copy plus a dateFile
    // pointing at the real page would hide a policy edit.
    if (baseEntry && !samePath(oldFile, page.file) && showAt(head, oldFile, cwd) !== null) {
      problems.push(`page "${page.name}": this PR points the entry at ${page.file} but ${oldFile} still exists at HEAD. A re-pointed entry is accepted only when the old file is gone (a real move); otherwise a stale copy could hide an edit.`)
      continue
    }
    let before
    // An explicit dateFile change is locked like the scope: a date read from another
    // file could carry today's date while the page keeps its old one. A date file that
    // moved with not a byte changed is the same date, so that much is let through.
    const dateMoved = showAt(head, oldDateFile, cwd) === null && blobAt(mergeBase, oldDateFile) === blobAt(head, dateFile)
    if (baseEntry && ownDateFile(baseEntry) !== ownDateFile(page) && pageTouched && !dateMoved) {
      problems.push(`page "${page.name}": this PR changes the entry's dateFile and also touches the page or a date file. Land the dateFile change on its own, with the page untouched, or move the file without editing it.`)
      continue
    }
    if (baseEntry && !sameScope(baseEntry, page) && pageTouched) {
      // What counts as policy text may not change in a PR that edits the page: a
      // widened exclude or narrowed region would hide the edit.
      problems.push(`page "${page.name}": this PR changes the config's region, exclude or datePattern and also touches the page. Land the config change on its own first, with the page untouched; a pattern that matches both the old and the new markup lets the page follow.`)
      continue
    }
    if (!pageTouched && baseEntry) {
      // Neither the page nor its date file changed, so nothing can have drifted. A
      // config-only PR passes on this branch; the head copy was read above.
      before = after
    } else if (baseEntry) {
      // A base copy it cannot read is judged like a new page: the date has to be the
      // day of the latest edit. Failing instead would block the PR that repairs it.
      before = tryRead(baseEntry, oldFile, oldDateFile, mergeBase, cwd)
    } else {
      // No base entry: this PR adopts the check for the page. Read the base copy with
      // this config if there was one; a page with no base copy is new.
      before = tryRead(page, page.file, dateFile, mergeBase, cwd)
    }
    const policyChanged = before === null || before.policy !== after.policy
    const old = { entry: baseEntry ?? page, file: oldFile, dateFile: oldDateFile }
    let day = null
    if (policyChanged) {
      const days = today ? { authorDay: today, commitDay: today } : latestPolicyDay({ page, dateFile, old, mergeBase, head, tz, cwd })
      day = requiredFor({ ...days, beforeDate: before?.date ?? null, baseDay })
    }
    read.push({ page, before, after, policyChanged, day, shares: `${posix.normalize(dateFile)}\0${after.dateAt}` })
  }
  // Entries that read one date share one required day, the latest of theirs: edited
  // on two days, they would otherwise each demand their own and nothing could pass.
  for (const { page, before, after, policyChanged, shares } of read) {
    const days = read.filter((r) => r.shares === shares && r.day !== null).map((r) => r.day).sort()
    const required = days.at(-1) ?? null
    if (required) allDays.push(required)
    const verdict = judge(page.name, before, after, required)
    problems.push(...verdict.problems)
    // The shared date moved for another entry's edit, so this one has nothing to say.
    if (policyChanged || days.length === 0) warnings.push(...verdict.warnings)
    seen.push({ name: page.name, file: page.file, date: after.date, policyChanged })
  }
  return { problems, warnings, seen, soft, prDates: [...new Set(allDays)].sort() }
}

function tryReadStrict(page, dateFile, head, cwd) {
  const source = showAt(head, page.file, cwd)
  if (source === null) {
    bail(`page "${page.name}": ${page.file} does not exist at ${head}. A privacy page the check cannot find is an error: if the page moved, update the config in the same PR.`)
  }
  const dateSource = dateFile === page.file ? source : showAt(head, dateFile, cwd)
  if (dateSource === null) bail(`page "${page.name}": dateFile ${dateFile} does not exist at ${head}.`)
  return readPolicy(page, source, dateSource)
}

function parseArgs(argv) {
  const out = { config: null, base: null, head: 'HEAD', today: null, tz: 'America/Toronto' }
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]
    const next = () => {
      i += 1
      if (i >= argv.length) bail(`${flag} needs a value.`)
      return argv[i]
    }
    if (flag === '--config') out.config = next()
    else if (flag === '--base') out.base = next()
    else if (flag === '--head') out.head = next()
    else if (flag === '--today') out.today = next()
    else if (flag === '--tz') out.tz = next()
    else rejectUnknownArgument(TOOL, flag)
  }
  if (!out.config) bail('--config is required.')
  if (!out.base) out.base = process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : 'origin/main'
  return out
}

function main() {
  try {
    const args = parseArgs(process.argv.slice(2))
    let config
    try {
      config = JSON.parse(readFileSync(args.config, 'utf8'))
    } catch (cause) {
      bail(`cannot read the config ${args.config} (${cause.code ?? cause.message}).`)
    }
    const cwd = git(['rev-parse', '--show-toplevel'], process.cwd()).trim()
    const rel = git(['ls-files', '--full-name', '--', args.config], process.cwd()).trim() || null
    const result = runCheck({ config, base: args.base, head: args.head, today: args.today, tz: args.tz, cwd, configRel: rel })
    for (const s of result.seen) {
      console.error(`  ${s.name}: ${s.file}, shown date ${s.date}, policy text ${s.policyChanged ? 'changed' : 'unchanged'}`)
    }
    for (const w of result.warnings) console.error(`::warning title=Privacy date::${w}`)
    const level = result.soft ? 'warning' : 'error'
    for (const p of result.problems) console.error(`::${level} title=Privacy date::${p}`)
    if (result.problems.length > 0) {
      if (config.mode === 'warn' && !result.soft) console.error(`${TOOL}: this PR turns warn mode on, and the config at the base enforces. Land the mode change on its own first.`)
      console.error(`${result.soft ? '!' : '✗'} ${TOOL}: ${result.problems.length} finding(s)${result.soft ? ` (warn mode, plan row ${config.planRow})` : ''}.`)
      process.exit(result.soft ? 0 : 1)
    }
    console.error(`✓ ${TOOL}: ${result.seen.length} privacy page(s) checked (day of the latest policy change in this PR: ${result.prDates.join(', ') || 'none'}).`)
  } catch (cause) {
    // Nothing was compared, so warn mode does not soften it. A crash is no verdict either.
    if (!(cause instanceof PrivacyDateError)) console.error(cause)
    console.error(`::error title=Privacy date::${cause.message}`)
    console.error(`✗ ${TOOL}: could not tell.`)
    process.exit(2)
  }
}

if (isMain(import.meta.url)) main()
