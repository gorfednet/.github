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

/** Each site's tag record, from the `aiUseRecord` field of its fleet.json entry. */
export function fleetRecords(fleet) {
  return Object.fromEntries(fleet.projects.filter((p) => p.aiUseRecord).map((p) => [p.slug, p.aiUseRecord]))
}

const readFleet = () => fleetRecords(JSON.parse(readFileSync(new URL('../fleet.json', import.meta.url), 'utf8')))

const MODEL = /Claude (?:Fable|Opus|Sonnet|Haiku) \d+(?:\.\d+)?/g
const bare = (name) => name.replace(/\.0$/, '')

/** The models and Cursor that commit-message text names as co-authors. People and bots are not tools. */
export function trailerTools(messages) {
  const found = new Set()
  for (const [, name] of messages.matchAll(/^co-authored-by:[ \t]*([^<\n]+)/gim)) {
    if (/^cursor(?: agent)?\b/i.test(name.trim())) found.add('Cursor')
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

/** True when a co-author looks like Claude and names no model, so the tools found can't be the whole list. */
export function unnamedClaude(messages) {
  return [...messages.matchAll(/^co-authored-by:[ \t]*(.+)$/gim)].some(([, line]) => (/^claude\b|@anthropic\.com/i.test(line.trim())) && line.match(MODEL) === null)
}

// A hung call becomes an error line instead of holding the job until it is cancelled with nothing published.
const gh = (args) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000, killSignal: 'SIGKILL' })

/**
 * One site: `{ slug, missing }` (a public repository) or `{ slug, count }`, `{ slug, byPage }`, or
 * `{ slug, error }` when it could not be judged.
 */
export function judge(slug, path, run = gh, { includePrivate = false } = {}) {
  // The HTTP status only: the workflow log is public and the repository may not be.
  const failed = (what, cause) => {
    const code = /\(HTTP (\d{3})\)/.exec(String(cause?.stderr ?? ''))
    return { slug, error: `${what} not readable${code ? ` (HTTP ${code[1]})` : ''}` }
  }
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
  const unnamed = unnamedClaude(messages) ? { error: 'a Claude co-author names no model' } : {}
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

export function report(records = readFleet(), run = gh, now = new Date(), options = {}) {
  const rows = Object.entries(records).map(([slug, path]) => judge(slug, path, run, options))
  return {
    readAt: now.toISOString(),
    read: rows.filter((row) => !row.error && !row.byPage).length,
    gaps: rows.filter((row) => row.count > 0 || row.missing?.length > 0).map(({ error, ...row }) => row),
    errors: rows.filter((row) => row.error).map(({ slug, error }) => ({ slug, error })),
    byPage: rows.filter((row) => row.byPage).map((row) => row.slug),
  }
}

/** A light run keeps the last full read; anything else, or a prior that has none, reads again. */
export function pick(status, priorText, read) {
  if (status.carried && priorText) {
    try {
      const prior = JSON.parse(priorText).aiUseTags
      if (prior) return { tags: prior, carried: true }
    } catch {
      // A damaged prior file is read again, not trusted.
    }
  }
  return { tags: read(), carried: false }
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
  const { tags: r, carried } = pick(status, priorText, () => report(readFleet(), gh, new Date(), { includePrivate }))
  status.aiUseTags = r
  writeFileSync(file, `${JSON.stringify(status, null, 2)}\n`)
  console.log(`ai-use-tag-lag: ${r.read} records compared, ${r.gaps.length} with a gap, ${r.errors.length} not checked, ${r.byPage.length} tagged by page${carried ? ' (carried)' : ''}`)
  for (const g of r.gaps) console.log(`ai-use-tag-lag: ${g.slug} misses ${g.missing?.join(', ') ?? g.count}`)
  for (const e of r.errors) console.log(`ai-use-tag-lag: ${e.slug}: ${e.error}`)
}
