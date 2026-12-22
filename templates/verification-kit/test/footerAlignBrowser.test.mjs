/**
 * Footer alignment, the browser half (plan row 1.215). Runs the real checker on
 * fixture pages. It needs playwright-core and a Chromium, which the kit does
 * not carry: set FOOTER_ALIGN_BROWSER=1 and PLAYWRIGHT_CORE=<dir with node_modules>.
 * Without them the suite is skipped, and says so: the rules themselves run
 * everywhere in footerAlign.test.mjs.
 */
import { strict as assert } from 'node:assert'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { run, serve, table } from '../bin/check-footer-alignment.mjs'

const on = process.env.FOOTER_ALIGN_BROWSER === '1'
const dir = fileURLToPath(new URL('./fixtures/footer-align/', import.meta.url))
const config = (file, extra = {}) => ({
  root: dir,
  pages: [{ path: `/${file}`, footer: 'footer', rows: [{ name: 'bottom', items: [
    { name: 'copy', selector: '.copy' }, { name: 'terms', selector: '.terms' }, { name: 'ai', selector: '.ai' },
  ] }] }],
  ...extra,
})
const roleConfig = (file) => {
  const c = config(file)
  c.pages[0].rows[0].items[0].role = 'copyright'
  c.pages[0].rows[0].items[2].role = 'ai-use'
  return c
}
const checks = (r) => [...new Set(r.problems.map((p) => p.check))]

describe('check-footer-alignment in a browser', { skip: on ? false : 'FOOTER_ALIGN_BROWSER=1 not set: browser cases not run' }, () => {
  it('passes the aligned footer at all six widths and counts 18 measurements', async () => {
    const r = await run(config('good.html'))
    assert.deepEqual(r.problems, [])
    assert.equal(r.measured, 18)
    assert.equal(r.expected, 18)
  })
  it('fails the flex button whose baseline is its icon (the anal0g.org fault)', async () => {
    const r = await run(config('flex-icon.html'))
    assert.ok(checks(r).includes('baseline'), JSON.stringify(r.problems))
  })
  it('fails an item 2px off, passes one 1px off', async () => {
    assert.ok(checks(await run(config('two-px-off.html'))).includes('baseline'))
    assert.deepEqual((await run(config('one-px-off.html'))).problems, [])
  })
  it('fails a larger font size', async () => {
    assert.ok(checks(await run(config('bigger.html'))).includes('font-size'))
  })
  it('compares an item dropped 10px, as a min-height box drops it', async () => {
    assert.ok(checks(await run(config('drop-10px.html'))).includes('baseline'))
  })
  it('passes an ai-use button on its copyright line (row 1.251)', async () => {
    const r = await run(roleConfig('good.html'))
    assert.deepEqual(r.problems, [])
    assert.equal(r.measured, 18)
  })
  it('fails an ai-use button that never shares a line with the copyright, and says FAIL for both in the table', async () => {
    const r = await run(roleConfig('no-neighbour.html'))
    assert.deepEqual(checks(r), ['neighbour'])
    const lines = table(r).split('\n').filter((l) => l.includes('bottom/'))
    assert.deepEqual(lines.map((l) => [l.split(' | ')[1], l.includes('pass'), l.includes('FAIL')]), [['bottom/copy', false, true], ['bottom/terms', true, false], ['bottom/ai', false, true]])
    // The same page with no roles is not held to the rule.
    assert.deepEqual((await run(config('no-neighbour.html'))).problems, [])
  })
  it('fails a copyright role that points at another item, by the text the browser measured', async () => {
    const c = config('good.html')
    c.pages[0].rows[0].items[1].role = 'copyright'
    c.pages[0].rows[0].items[2].role = 'ai-use'
    const r = await run(c)
    assert.deepEqual(checks(r), ['copyright-text'])
    assert.match(r.problems[0].message, /"Terms"/)
  })
  it('reads the copyright from the text nodes on the measured line, not from one below it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fa-role-'))
    const html = readFileSync(new URL('./fixtures/footer-align/good.html', import.meta.url), 'utf8')
    writeFileSync(join(dir, 'below.html'), html.replace('© 2026 Example', '/<br>© 2026 Example'))
    try {
      assert.ok(checks(await run({ ...roleConfig('below.html'), root: dir })).includes('copyright-text'))
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  it('refuses a non-loopback baseUrl in a gate', async () => {
    const c = config('good.html')
    delete c.root
    c.baseUrl = 'https://example.com'
    await assert.rejects(run(c), /loopback/)
  })
  it('aborts requests outside the page origin: a cross-origin stylesheet that would shift an item never loads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fa-origin-'))
    const other = mkdtempSync(join(tmpdir(), 'fa-other-'))
    writeFileSync(join(other, 'shift.css'), '.aiwrap{position:relative;top:10px}')
    const second = await serve(other)
    const html = readFileSync(new URL('./fixtures/footer-align/good.html', import.meta.url), 'utf8')
    writeFileSync(join(dir, 'cross.html'), html.replace('</head>', `<link rel="stylesheet" href="${second.url}/shift.css"></head>`))
    writeFileSync(join(dir, 'same.html'), html.replace('</head>', '<link rel="stylesheet" href="/shift.css"></head>'))
    writeFileSync(join(dir, 'shift.css'), '.aiwrap{position:relative;top:10px}')
    try {
      // Positive control: the same stylesheet from the page's own origin does shift the item.
      assert.ok(checks(await run(config('same.html', { root: dir }))).includes('baseline'))
      // From another origin it is aborted, so the footer measures as built.
      assert.deepEqual((await run(config('cross.html', { root: dir }))).problems, [])
    } finally {
      second.server.close()
      rmSync(dir, { recursive: true, force: true })
      rmSync(other, { recursive: true, force: true })
    }
  })
  it('fails an item hidden with visibility or opacity, not only display', async () => {
    assert.ok(checks(await run(config('hidden-visibility.html'))).includes('visible'))
    assert.ok(checks(await run(config('hidden-opacity.html'))).includes('visible'))
  })
  it('marks the items of a flush-right finding FAIL in the table', async () => {
    const c = config('good.html')
    c.pages[0].flushRight = [{ items: ['bottom/terms', 'bottom/copy'] }]
    const r = await run(c)
    assert.ok(checks(r).includes('flush-right'))
    assert.ok(table(r).includes('FAIL'))
  })
  it('treats a selector the browser rejects as a config error, and a footer that matched nothing as a finding', async () => {
    const bad = config('good.html')
    bad.pages[0].rows[0].items[2].selector = 'footer .a['
    await assert.rejects(run(bad), /footer-align config/)
    const lost = config('good.html', {})
    lost.pages[0].footer = '.nope'
    assert.ok(checks(await run(lost)).includes('selector'))
  })
  it('fails closed on a selector that matches nothing', async () => {
    const c = config('good.html')
    c.pages[0].rows[0].items[2].selector = '.nope'
    assert.ok(checks(await run(c)).includes('selector'))
  })
})
