/**
 * Footer alignment (plan row 1.215). The rules run on fabricated measurements,
 * so these tests need no browser and run everywhere. Each case was watched
 * failing before the rule it covers was written. The browser half is in
 * footerAlignBrowser.test.mjs.
 */
import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { spawnSync } from 'node:child_process'
import { get } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { evaluate, expectedMeasurements, validateConfig } from '../lib/footerAlign.mjs'

const pages = [{ path: '/', footer: 'footer', rows: [{ items: [{ name: 'a', selector: '.a' }, { name: 'b', selector: '.b' }] }] }]
const page = {
  path: '/',
  footer: 'footer',
  rows: [{ name: 'bottom', items: [{ name: 'copy', selector: '.copy' }, { name: 'terms', selector: '.terms' }, { name: 'ai', selector: '.ai' }] }],
}
const m = (over = {}) => ({ matches: 1, visible: true, fontSize: 12, lineHeight: '18px', container: { left: 0, right: 1440 }, text: { top: 100, bottom: 118, left: 10, right: 80 }, ...over })
const sheet = (ai = {}) => ({ 'bottom/copy': m(), 'bottom/terms': m({ text: { top: 100, bottom: 118, left: 200, right: 250 } }), 'bottom/ai': m({ text: { top: 100, bottom: 118, left: 300, right: 340 }, ...ai }) })
const checks = (result) => result.problems.map((p) => p.check)

describe('evaluate', () => {
  it('passes a row on one baseline', () => {
    const r = evaluate(page, 1440, sheet())
    assert.deepEqual(r.problems, [])
    assert.equal(r.measured, 3)
  })

  it('fails an item 3px lower: the flex-button icon baseline (row 2.42)', () => {
    const r = evaluate(page, 1440, sheet({ text: { top: 103, bottom: 121, left: 300, right: 340 } }))
    assert.ok(checks(r).includes('baseline'))
  })

  it('near miss: 2px lower fails, 1px lower passes', () => {
    assert.ok(checks(evaluate(page, 1440, sheet({ text: { top: 102, bottom: 120, left: 300, right: 340 } }))).includes('baseline'))
    assert.deepEqual(evaluate(page, 1440, sheet({ text: { top: 101, bottom: 119, left: 300, right: 340 } })).problems, [])
  })

  it('does not compare an item the row wrapped onto its own line', () => {
    const r = evaluate(page, 375, sheet({ text: { top: 140, bottom: 158, left: 10, right: 50 } }))
    assert.deepEqual(r.problems, [])
  })

  it('fails a larger font size and a different line height', () => {
    assert.ok(checks(evaluate(page, 1440, sheet({ fontSize: 14 }))).includes('font-size'))
    assert.ok(checks(evaluate(page, 1440, sheet({ lineHeight: '24px' }))).includes('line-height'))
  })

  it('fails a footer selector that matched nothing instead of dropping the container check', () => {
    const r = evaluate({ ...page, footer: '.nope' }, 1440, sheet({ container: 'missing' }))
    assert.ok(checks(r).includes('selector'))
  })

  it('fails two items that overlap', () => {
    assert.ok(checks(evaluate(page, 320, sheet({ text: { top: 100, bottom: 118, left: 220, right: 300 } }))).includes('overlap'))
  })

  it('under sameLine a partial overlap reads baseline, not wrapped', () => {
    const strict = { ...page, rows: [{ ...page.rows[0], sameLine: true }] }
    const r = checks(evaluate(strict, 375, sheet({ text: { top: 110, bottom: 128, left: 10, right: 50 } })))
    assert.ok(r.includes('baseline') && !r.includes('wrapped'))
  })

  it('sameLine: true fails an item dropped below its neighbours, and the default still skips it', () => {
    const dropped = sheet({ text: { top: 140, bottom: 158, left: 10, right: 50 } })
    const strict = { ...page, rows: [{ ...page.rows[0], sameLine: true }] }
    assert.ok(checks(evaluate(strict, 375, dropped)).includes('wrapped'))
    assert.deepEqual(evaluate(page, 375, dropped).problems, [])
    assert.deepEqual(evaluate(strict, 1440, sheet()).problems, [])
  })

  it('fails an item outside the viewport and outside its footer', () => {
    assert.ok(checks(evaluate(page, 320, sheet({ text: { top: 100, bottom: 118, left: 300, right: 360 } }))).includes('overflow'))
    const r = evaluate(page, 1440, sheet({ container: { left: 0, right: 320 } }))
    assert.ok(checks(r).includes('overflow'))
  })

  it('fails a selector that matches more than one element, and one outside the footer', () => {
    assert.ok(checks(evaluate(page, 1440, { ...sheet(), 'bottom/ai': m({ matches: 2 }) })).includes('selector'))
    assert.ok(checks(evaluate(page, 1440, { ...sheet(), 'bottom/ai': m({ inFooter: false }) })).includes('selector'))
  })

  it('compares an item dropped by a tall box: the text boxes share only part of their height', () => {
    const r = evaluate(page, 1440, sheet({ text: { top: 110, bottom: 128, left: 300, right: 340 } }))
    assert.ok(checks(r).includes('baseline'))
  })

  it('fails closed: a selector that matched nothing, and an item that is hidden', () => {
    assert.ok(checks(evaluate(page, 1440, { ...sheet(), 'bottom/ai': m({ matches: 0, visible: false, text: null }) })).includes('selector'))
    assert.ok(checks(evaluate(page, 1440, { ...sheet(), 'bottom/ai': m({ visible: false, text: null }) })).includes('visible'))
  })

  it('skips an item outside its width range', () => {
    const p = { path: '/', rows: [{ name: 'bottom', items: [...page.rows[0].items.slice(0, 2), { name: 'ai', selector: '.ai', minWidth: 768 }] }] }
    const sheet2 = { 'bottom/copy': m(), 'bottom/terms': m({ text: { top: 100, bottom: 118, left: 200, right: 250 } }) }
    const r = evaluate(p, 375, sheet2)
    assert.deepEqual(r.problems, [])
    assert.equal(r.measured, 2)
  })

  it('flush-right items share a right edge within 1px', () => {
    const p = { ...page, flushRight: [{ items: ['bottom/terms', 'bottom/ai'] }] }
    const base = sheet({ text: { top: 100, bottom: 118, left: 260, right: 250 } })
    assert.deepEqual(evaluate(p, 1440, base).problems.filter((x) => x.check === 'flush-right'), [])
    assert.ok(checks(evaluate(p, 1440, sheet())).includes('flush-right'))
    assert.deepEqual(evaluate({ ...p, flushRight: [{ items: ['bottom/terms', 'bottom/ai'], minWidth: 1500 }] }, 1440, sheet()).problems.filter((x) => x.check === 'flush-right'), [])
  })
})

describe('validateConfig and the executed floor', () => {
  const ok = { root: 'dist', pages: [page] }
  it('defaults to six widths and enforce mode', () => {
    const c = validateConfig(ok)
    assert.deepEqual(c.widths, [1440, 1024, 768, 414, 375, 320])
    assert.equal(c.mode, 'enforce')
  })
  it('counts the measurements a complete run takes', () => {
    assert.equal(expectedMeasurements(validateConfig(ok)), 3 * 6)
    assert.equal(expectedMeasurements(validateConfig({ ...ok, widths: [1440, 375] })), 3 * 2)
  })
  it('rejects what would silently check nothing', () => {
    assert.throws(() => validateConfig({ root: 'dist', pages: [] }), /non-empty/)
    assert.throws(() => validateConfig({ pages: [page] }), /exactly one of root/)
    assert.throws(() => validateConfig({ root: 'a', baseUrl: 'http://x', pages: [page] }), /exactly one of root/)
    assert.throws(() => validateConfig({ ...ok, pages: [{ path: '/', rows: [{ items: [page.rows[0].items[0]] }] }] }), /at least 2 items/)
    assert.throws(() => validateConfig({ ...ok, mode: 'warn' }), /planRow/)
    assert.throws(() => validateConfig({ ...ok, pages: [{ ...page, flushRight: [{ items: ['bottom/copy', 'bottom/nope'] }] }] }), /not a "row\/item"/)
  })
  it('accepts sameLine on a row, rejects a non-boolean, a misplaced key and a misspelling', () => {
    const row = pages[0].rows[0]
    const withRow = (extra) => [{ ...pages[0], rows: [{ ...row, ...extra }] }]
    assert.doesNotThrow(() => validateConfig({ root: 'x', pages: withRow({ sameLine: true }) }))
    assert.throws(() => validateConfig({ root: 'x', pages: withRow({ sameLine: 'yes' }) }), /sameLine must be true or false/)
    assert.throws(() => validateConfig({ root: 'x', pages: withRow({ sameline: true }) }), /misspelt/)
    assert.throws(() => validateConfig({ root: 'x', pages: withRow({ same_line: true }) }), /misspelt/)
    assert.throws(() => validateConfig({ root: 'x', sameLine: true, pages }), /not on the config/)
    assert.throws(() => validateConfig({ root: 'x', pages: [{ ...pages[0], sameLine: true }] }), /not on the page/)
    const onItem = [{ ...pages[0], rows: [{ items: [{ ...row.items[0], sameLine: true }, row.items[1]] }] }]
    assert.throws(() => validateConfig({ root: 'x', pages: onItem }), /not on an item/)
  })

  it('rejects a config that would measure nothing', () => {
    assert.throws(() => validateConfig({ root: 'dist', pages: [{ path: '/', footer: 'footer', rows: [{ name: 'r', items: [{ name: 'a', selector: '.a', minWidth: 5000 }, { name: 'b', selector: '.b', minWidth: 5000 }] }] }] }), /never has 2 items|0 measurements/)
    assert.throws(() => validateConfig({ root: 'dist', pages: [{ path: '/', rows: page.rows }] }), /footer is required/)
  })
  it('accepts warning mode with a plan row', () => {
    assert.equal(validateConfig({ ...ok, mode: 'warn', planRow: '2.34' }).planRow, '2.34')
  })
})

describe('the CLI on a bad config', () => {
  const run = (config, env = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'footeralign-'))
    const file = join(dir, 'c.json')
    writeFileSync(file, JSON.stringify(config))
    const r = spawnSync('node', [fileURLToPath(new URL('../bin/check-footer-alignment.mjs', import.meta.url)), '--config', file], { encoding: 'utf8', env: { ...process.env, ...env } })
    rmSync(dir, { recursive: true, force: true })
    return r.status
  }
  it('exits 2 in warn mode too: warn softens findings, never an invalid config', () => {
    assert.equal(run({ mode: 'warn', root: 'dist', pages: [] }), 2)
    assert.equal(run({ mode: 'warn', root: 'dist', pages }), 2) // warn without a planRow
    assert.equal(run({ mode: 'warn', planRow: '2.34', root: 'dist', pages }, { PLAYWRIGHT_CORE: tmpdir() }), 2) // could not run (no playwright): warn does not soften it
    assert.equal(run({ mode: 'enforce', root: 'dist', pages: [] }), 2)
    for (const bad of [{ rows: [{ items: [{ name: 'a', selector: '' }, { name: 'b', selector: '.b' }] }] }, { footer: '', rows: pages[0].rows }, { rows: {} }, { rows: pages[0].rows, flushRight: {} }, { rows: pages[0].rows, flushRight: [null] }]) {
      assert.equal(run({ mode: 'enforce', root: 'dist', pages: [{ path: '/', ...bad }] }), 2, JSON.stringify(bad))
    }
  })
})

describe('isLoopback', () => {
  it('accepts exactly localhost, 127.0.0.1 and [::1], with any port', async () => {
    const { isLoopback } = await import('../bin/check-footer-alignment.mjs')
    for (const url of ['http://localhost:4173', 'http://127.0.0.1:8080/x', 'http://[::1]:3000']) assert.equal(isLoopback(url), true, url)
  })
  it('refuses a DNS name that merely starts like one, and any other address', async () => {
    const { isLoopback } = await import('../bin/check-footer-alignment.mjs')
    for (const url of ['http://127.0.0.1.nip.io', 'http://127.example.com', 'http://localhost.example.com', 'http://127.0.0.2', 'https://example.com']) assert.equal(isLoopback(url), false, url)
  })
})

describe('the static server', () => {
  it('answers 400 to a bad percent sequence instead of crashing the checker', async () => {
    const { serve } = await import('../bin/check-footer-alignment.mjs')
    const { server, url } = await serve(tmpdir())
    try {
      const status = await new Promise((done, fail) => get(`${url}/x%zz.css`, (res) => { res.resume(); done(res.statusCode) }).on('error', fail))
      assert.equal(status, 400)
    } finally { server.close() }
  })
})

describe('roles, tap target and neighbour (row 1.251)', () => {
  const rolePage = () => ({ ...page, rows: [{ name: 'bottom', items: [{ name: 'copy', selector: '.copy', role: 'copyright' }, { name: 'terms', selector: '.terms' }, { name: 'ai', selector: '.ai', role: 'ai-use' }] }] })
  const tap = (over = {}) => ({ hitW: 60, hitH: 24, ...over })
  const withTap = (ai = {}) => { const s = sheet(ai); for (const k of Object.keys(s)) s[k] = { hitW: 60, hitH: 24, ...s[k] }; return s }
  const base = () => ({ mode: 'enforce', root: 'x', pages: [rolePage()] })

  it('passes an ai-use item with a 24px tap target on the copyright line', () => {
    const r = evaluate(rolePage(), 1440, withTap())
    assert.deepEqual(r.problems, [])
    assert.deepEqual(r.sharedLine, [{ row: 'bottom', width: 1440, shared: true }])
  })
  it('fails a tap target of 23px, passes 24px', () => {
    assert.ok(checks(evaluate(rolePage(), 1440, withTap({ hitH: 23 }))).includes('tap-target'))
    assert.ok(checks(evaluate(rolePage(), 1440, withTap({ hitW: 23.9 }))).includes('tap-target'))
    assert.deepEqual(evaluate(rolePage(), 1440, withTap({ hitH: 24 })).problems, [])
  })
  it('does not check the tap target of an item with no role', () => {
    assert.deepEqual(evaluate(page, 1440, sheet({ hitH: 5 })).problems, [])
  })
  it('reports the ai-use and copyright items on separate lines as not shared', () => {
    const s = withTap({ text: { top: 130, bottom: 148, left: 300, right: 340 } })
    assert.equal(evaluate(rolePage(), 375, s).sharedLine[0].shared, false)
  })
  it('refuses a config whose ai-use item has no copyright neighbour, or a second ai-use item', () => {
    const noCopy = base()
    delete noCopy.pages[0].rows[0].items[0].role
    assert.throws(() => validateConfig(noCopy), /no copyright item/)
    const two = base()
    two.pages[0].rows[0].items[1].role = 'ai-use'
    assert.throws(() => validateConfig(two), /more than one ai-use/)
    const bad = base()
    bad.pages[0].rows[0].items[1].role = 'nope'
    assert.throws(() => validateConfig(bad), /role must be one of/)
    assert.doesNotThrow(() => validateConfig(base()))
  })
})
