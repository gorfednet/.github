#!/usr/bin/env node
/**
 * Scheduled report (plan row 1.711): sites whose published AI use tag record misses a model that their
 * commits name in a Co-Authored-By trailer.
 *
 *   node scripts/ai-use-tag-lag.mjs [--in status.json] [--carry prior-status.json] [--include-private]
 *
 * It adds `aiUseTags` to status.json, which STATUS.md and the digest print. It exits 0 whatever it
 * finds: a gap is a line in the report, and a site that can't be read is an error line, never a pass.
 * Never a per-PR check (verification-floor rule 5): the commits that outrun a record are already merged.
 * A light run (`carried` in status.json) copies the last full read, since a full one reads every commit.
 *
 * status.json is published on a public branch, so a repository that isn't public (or whose visibility
 * can't be read) gets a count of missing models, never their names; `--include-private` names them.
 * A record tagged page by page is listed as not compared: a page tag covers only what made that page.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

import { isMain } from '../templates/verification-kit/lib/isMain.mjs'
import { isPrivateRepo } from './fleet-status.mjs'

const SITE_CLASSES = ['active-product', 'active-site', 'static-marketing']

/**
 * Each site's tag record, from the `aiUseRecord` field of its fleet.json entry. A live site with no
 * field is kept, with null, so it shows as not checked instead of dropping out.
 */
export function fleetRecords(fleet) {
  return Object.fromEntries(fleet.projects.filter((p) => p.aiUseRecord || SITE_CLASSES.includes(p.monitorClass)).map((p) => [p.slug, p.aiUseRecord ?? null]))
}

const readFleet = () => fleetRecords(JSON.parse(readFileSync(new URL('../fleet.json', import.meta.url), 'utf8')))

const MODEL = /Claude (?:Fable|Opus|Sonnet|Haiku) \d+(?:\.\d+)?/g
const bare = (name) => name.replace(/\.0$/, '')

/** The models and Cursor that commit-message text names as co-authors. People and bots are not tools. */
export function trailerTools(messages) {
  const found = new Set()
  for (const [, name] of messages.matchAll(/^co-authored-by:[ \t]*([^<\n]+)/gim)) {
    if (/^cursor(?: ?agent)?\b/i.test(name.trim())) found.add('Cursor')
    for (const model of name.match(MODEL) ?? []) found.add(bare(model))
  }
  return [...found].sort()
}

/** The tools a record's site tag names. Null when it has no site tag. */
export function recordTools(record) {
  const tag = record?.site?.tag ?? record?.tag
  if (typeof tag !== 'string') return null
  return new Set([...(tag.match(MODEL) ?? []).map(bare), ...(/\bCursor\b/.test(tag) ? ['Cursor'] : [])])
}

/** Why the tools found can't be the whole list, or null. */
export function unread(messages) {
  const lines = [...messages.matchAll(/^co-authored-by:[ \t]*(.+)$/gim)].map(([, line]) => line.trim())
  if (lines.some((line) => /^claude\b|@anthropic\.com/i.test(line) && line.match(MODEL) === null)) return 'a Claude co-author names no model'
  if (lines.some((line) => /\b(?:codex|copilot|gemini|chatgpt|devin)\b/i.test(line))) return 'a co-author is an AI tool this report does not read'
  return null
}

// A hung call becomes an error line instead of holding the job until it is cancelled with nothing published.
const CALL_MS = 240_000
const gh = (args, timeout = CALL_MS) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'], timeout, killSignal: 'SIGKILL' })

/**
 * One site: `{ slug, missing }` (a public repository) or `{ slug, count }`, `{ slug, byPage }`, or
 * `{ slug, error }` when it could not be judged.
 */
export function judge(slug, path, run = gh, { includePrivate = false } = {}) {
  // The HTTP status only: the workflow log is public and the repository may not be.
  const failed = (what, cause) => {
    const code = /\(HTTP (\d{3})\)/.exec(String(cause?.stderr ?? ''))
    const why = cause?.code === 'ETIMEDOUT' ? ' (timed out)' : code ? ` (HTTP ${code[1]})` : ''
    return { slug, error: `${what} not readable${why}` }
  }
  if (!path) return { slug, error: 'no tag record named in fleet.json' }
  let record
  try {
    record = JSON.parse(Buffer.from(JSON.parse(run(['api', `repos/${slug}/contents/${path}`])).content, 'base64').toString('utf8'))
  } catch (cause) {
    return failed('tag record', cause)
  }
  const named = recordTools(record)
  if (!named) return Object.keys(record?.pages ?? {}).length > 0 ? { slug, byPage: true } : { slug, error: 'no tag in the record' }
  let messages
  try {
    messages = run(['api', '--paginate', `repos/${slug}/commits?per_page=100`, '--jq', '.[].commit.message'])
  } catch (cause) {
    return failed('commits', cause)
  }
  const used = trailerTools(messages)
  if (used.length === 0) return { slug, error: 'no co-author trailer in its commits' }
  const missing = used.filter((tool) => !named.has(tool))
  const why = unread(messages)
  const unnamed = why ? { error: why } : {}
  if (missing.length === 0) return { slug, missing, ...unnamed }
  let shown = includePrivate
  if (!shown) {
    try {
      shown = !isPrivateRepo(JSON.parse(run(['api', `repos/${slug}`])))
    } catch {
      shown = false
    }
  }
  return { slug, ...(shown ? { missing } : { count: missing.length }), ...unnamed }
}

const summarize = (rows, now) => ({
  readAt: now.toISOString(),
  read: rows.filter((row) => !row.error && !row.byPage).length,
  gaps: rows.filter((row) => row.count > 0 || row.missing?.length > 0).map(({ error, ...row }) => row),
  errors: rows.filter((row) => row.error).map(({ slug, error }) => ({ slug, error })),
  byPage: rows.filter((row) => row.byPage).map((row) => row.slug),
})

// Under the workflow step's 8 minutes, so a slow fleet publishes what was read. It bounds every call,
// not just the start of each site.
const BUDGET_MS = 360_000

export function report(records = readFleet(), run = gh, now = new Date(), options = {}) {
  const { clock = Date.now } = options
  const deadline = clock() + BUDGET_MS
  const bounded = (args) => {
    const left = deadline - clock()
    if (left <= 0) throw Object.assign(new Error('out of time'), { code: 'ETIMEDOUT' })
    return run(args, Math.min(CALL_MS, left))
  }
  const rows = Object.entries(records).map(([slug, path]) => (clock() >= deadline ? { slug, error: 'not read in time' } : judge(slug, path, bounded, options)))
  return summarize(rows, now)
}

const usable = (tags) => typeof tags?.readAt === 'string' && Number.isInteger(tags.read) && ['gaps', 'errors', 'byPage'].every((key) => Array.isArray(tags[key]))

/**
 * A light run keeps the last full read and reads again only the sites it could not check. Anything
 * else, or a prior without a whole section, reads every site.
 */
export function pick(status, priorText, read, records = {}) {
  if (status.carried && priorText) {
    try {
      const prior = JSON.parse(priorText).aiUseTags
      if (usable(prior)) {
        if (prior.errors.length === 0) return { tags: prior, carried: true }
        const failed = new Set(prior.errors.map((row) => row.slug))
        const again = read(Object.fromEntries(Object.entries(records).filter(([slug]) => failed.has(slug))))
        const merge = (key) => [...prior[key].filter((row) => !failed.has(row.slug ?? row)), ...again[key]]
        return { tags: { readAt: prior.readAt, read: prior.read + again.read, gaps: merge('gaps'), errors: again.errors, byPage: merge('byPage') }, carried: true }
      }
    } catch {
      // A damaged prior file is read again, not trusted.
    }
  }
  return { tags: read(records), carried: false }
}

const arg = (name) => {
  const at = process.argv.indexOf(name)
  return at !== -1 ? process.argv[at + 1] : null
}

if (isMain(import.meta.url)) {
  const file = arg('--in') ?? 'status.json'
  const status = JSON.parse(readFileSync(file, 'utf8'))
  let priorText = null
  try {
    priorText = arg('--carry') ? readFileSync(arg('--carry'), 'utf8') : null
  } catch {
    priorText = null
  }
  const includePrivate = process.argv.includes('--include-private')
  const { tags: r, carried } = pick(status, priorText, (records) => report(records, gh, new Date(), { includePrivate }), readFleet())
  status.aiUseTags = r
  writeFileSync(file, `${JSON.stringify(status, null, 2)}\n`)
  console.log(`ai-use-tag-lag: ${r.read} records compared, ${r.gaps.length} with a gap, ${r.errors.length} not checked, ${r.byPage.length} tagged by page${carried ? ' (carried)' : ''}`)
  for (const g of r.gaps) console.log(`ai-use-tag-lag: ${g.slug} misses ${g.missing?.join(', ') ?? g.count}`)
  for (const e of r.errors) console.log(`ai-use-tag-lag: ${e.slug}: ${e.error}`)
}
