import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

import { fleetRecords, judge, pick, recordTools, report, trailerTools } from '../scripts/ai-use-tag-lag.mjs'
import { aiUseTagLines, digest, render } from '../scripts/write-status-md.mjs'

const commits = [
  'a\n\nCo-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>',
  'b\n\nco-authored-by: Claude Sonnet 5.6 <noreply@anthropic.com>\nCo-Authored-By: Cursor <cursor@users.noreply.github.com>',
  'c\n\nCo-Authored-By: Michael McA.\nCo-authored-by: dependabot[bot]',
  '  Co-Authored-By: Claude Haiku 5.5 (quoted, indented)',
].join('\n')

const file = (record) => JSON.stringify({ content: Buffer.from(JSON.stringify(record)).toString('base64') })
const run = (record, log = commits, visibility = null) => (args) => {
  if (args.includes('--paginate')) return log
  if (args[1].includes('/contents/')) return file(record)
  if (visibility === null) throw new Error('no answer')
  return JSON.stringify(visibility)
}
const schema = JSON.parse(readFileSync(new URL('../scripts/lib/status.schema.json', import.meta.url), 'utf8'))
/** Type, required, items and additionalProperties: the parts of the schema this section uses. */
function validate(rule, value, at = 'aiUseTags') {
  const type = Array.isArray(value) ? 'array' : Number.isInteger(value) ? 'integer' : typeof value
  if (rule.type !== type) return [`${at}: ${type}, not ${rule.type}`]
  if (type === 'array') return value.flatMap((item, i) => validate(rule.items, item, `${at}[${i}]`))
  if (type !== 'object') return []
  return [...(rule.required ?? []).filter((k) => !(k in value)).map((k) => `${at}.${k} missing`), ...Object.entries(value).flatMap(([k, v]) => (rule.properties[k] ? validate(rule.properties[k], v, `${at}.${k}`) : [`${at}.${k} not allowed`]))]
}
const clean = { site: { tag: 'L3 · made · no undo · Claude Opus 5.5 + Claude Sonnet 5.6 + Cursor' } }
const planted = { site: { tag: 'L3 made no undo (Claude Opus 5.5 + Claude Sonnet 5.5 + Cursor)' } }
const status = (aiUseTags) => ({ generatedAt: '2026-12-24T18:00:00Z', renderedAt: '2026-12-24T18:00:00Z', repos: [], aiUseTags })

describe('AI use tag lag', () => {
  it('reads models and Cursor from trailers, not people, bots or quoted lines', () => {
    assert.deepEqual(trailerTools(commits), ['Claude Opus 5.5', 'Claude Sonnet 5.6', 'Cursor'])
  })
  it('Opus 5 and Opus 5.0 are one model, and Opus 5 is not Opus 5.5', () => {
    assert.deepEqual(judge('o/r', 'p', run({ tag: 'x (Claude Opus 5.0)' }, 'Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>')).missing, [])
    assert.deepEqual(judge('o/r', 'p', run({ tag: 'x (Claude Opus 5.5)' }, 'Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>'), { includePrivate: true }).missing, ['Claude Opus 5'])
  })
  it('a planted gap is listed and a clean record is not', () => {
    assert.deepEqual(judge('o/r', 'p', run(planted, commits, { private: false, visibility: 'public' })).missing, ['Claude Sonnet 5.6'])
    assert.deepEqual(judge('o/r', 'p', run(clean)).missing, [])
  })
  it('a record tagged by page is listed as not compared, never clean', () => {
    const pages = { pages: { a: { tag: 'x · Claude Opus 5.5' } } }
    assert.equal(recordTools(pages), null)
    assert.deepEqual(judge('o/r', 'p', run(pages)), { slug: 'o/r', byPage: true })
    const r = report({ 'gorfednet/pages.com': 'p' }, run(pages))
    assert.equal(r.read, 0)
    assert.match(aiUseTagLines(r).join('\n'), /not compared \(tagged page by page\): pages\.com/)
  })
  it('a repository that is not public, or of unknown visibility, gets a count and no model name', () => {
    for (const visibility of [{ private: true }, {}, null]) {
      const row = judge('o/r', 'p', run(planted, commits, visibility))
      assert.deepEqual(row, { slug: 'o/r', count: 1 })
    }
    assert.deepEqual(judge('o/r', 'p', run(planted, commits, null), { includePrivate: true }).missing, ['Claude Sonnet 5.6'])
  })
  it('a Claude co-author with no model is never a clean read', () => {
    const log = `${commits}\n\nCo-Authored-By: Claude <noreply@anthropic.com>`
    assert.equal(judge('o/r', 'p', run(clean, log)).error, 'a Claude co-author names no model')
  })
  it('a light run keeps the last read; a full, missing or damaged prior reads again', () => {
    const read = () => 'fresh'
    const prior = JSON.stringify({ aiUseTags: 'kept' })
    assert.deepEqual(pick({ carried: true }, prior, read), { tags: 'kept', carried: true })
    for (const [status, text] of [[{ carried: false }, prior], [{ carried: true }, null], [{ carried: true }, '{'], [{ carried: true }, '{}']]) {
      assert.deepEqual(pick(status, text, read), { tags: 'fresh', carried: false })
    }
  })
  it('a site that cannot be read or judged is an error, never a pass', () => {
    const fail = (on) => (args) => {
      if (args.includes('--paginate') === (on === 'commits')) throw Object.assign(new Error('x'), { stderr: 'gh: Not Found (HTTP 404)' })
      return file(clean)
    }
    assert.equal(judge('o/r', 'p', fail('record')).error, 'tag record not readable (HTTP 404)')
    assert.equal(judge('o/r', 'p', fail('commits')).error, 'commits not readable (HTTP 404)')
    assert.equal(judge('o/r', 'p', run({})).error, 'no tag in the record')
    assert.equal(judge('o/r', 'p', run(clean, '')).error, 'no co-author trailer in its commits')
  })
  it('STATUS.md has one line per site, the digest one line for all, and both pass the schema shape', () => {
    const records = { 'gorfednet/gap.com': 'p', 'gorfednet/clean.com': 'p' }
    const r = report(records, (args) => {
      if (args.some((a) => a.includes('/commits'))) return commits
      if (args[1].includes('/contents/')) return file(args[1].includes('gap.com') ? planted : clean)
      return JSON.stringify({ private: false, visibility: 'public' })
    })
    assert.equal(r.read, 2)
    assert.deepEqual(validate(schema.properties.aiUseTags, r), [])
    assert.match(render(status(r)), /AI use tag gap: gap\.com misses Claude Sonnet 5\.6 \(read /)
    assert.doesNotMatch(render(status(r)), /clean\.com misses/)
    assert.match(digest(status(r)), /AI use tags: gaps on gap\.com/)
    const none = { readAt: r.readAt, read: 2, gaps: [], errors: [], byPage: [] }
    assert.match(aiUseTagLines(none).join('\n'), /2 records compared, no gap/)
    assert.doesNotMatch(digest(status(none)), /AI use tags/)
    assert.match(aiUseTagLines({ ...none, read: 1, errors: [{ slug: 'gorfednet/x.com', error: 'commits not readable' }] }).join('\n'), /not checked: x\.com, commits not readable/)
    assert.deepEqual(aiUseTagLines(undefined), ['AI use tags: not measured.'])
    assert.match(digest(status(undefined)), /AI use tags: not measured/)
  })
  it('every live site in fleet.json names its tag record', () => {
    const fleet = JSON.parse(readFileSync(new URL('../fleet.json', import.meta.url), 'utf8'))
    const sites = fleet.projects.filter((p) => ['active-product', 'active-site', 'static-marketing'].includes(p.monitorClass))
    assert.ok(sites.length >= 14, `only ${sites.length} live sites found in fleet.json`)
    assert.deepEqual(sites.filter((p) => !p.aiUseRecord).map((p) => p.slug), [])
    assert.equal(Object.keys(fleetRecords(fleet)).length, sites.length)
  })
})
