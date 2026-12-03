/**
 * The shared AI Use footer item, measured in a real browser (plan row 1.216a). The fixture page
 * carries the markup contract and links the shipped stylesheet. Each of the three faults the item
 * exists to remove (row 1.215's sweep) is reproduced by taking its one rule out of a copy of the
 * stylesheet, and must fail the footer-align check. Needs the same environment as
 * footerAlignBrowser.test.mjs: FOOTER_ALIGN_BROWSER=1 and PLAYWRIGHT_CORE=<dir with node_modules>.
 */
import { strict as assert } from 'node:assert'
import { fileURLToPath } from 'node:url'
import { after, describe, it } from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { run } from '../bin/check-footer-alignment.mjs'

const on = process.env.FOOTER_ALIGN_BROWSER === '1'
const here = (rel) => fileURLToPath(new URL(rel, import.meta.url))
const CSS = readFileSync(here('../assets/ai-use-item/ai-use-item.css'), 'utf8')
const PAGE = readFileSync(here('./fixtures/ai-use-item/page.html'), 'utf8')
const CONTRACT = readFileSync(here('../assets/ai-use-item/ai-use-item.html'), 'utf8')
const dirs = []
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }) })

/** Serve the fixture page with a stylesheet and a row alignment; returns the config the check reads. */
function config({ css = CSS, align = 'baseline' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ai-use-item-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'ai-use-item.css'), css)
  writeFileSync(join(dir, 'page.html'), PAGE.replace('ROW_ALIGN', align))
  return {
    root: dir,
    pages: [{ path: '/page.html', footer: 'footer', rows: [{ name: 'bottom', items: [
      { name: 'copy', selector: '.copy' }, { name: 'terms', selector: '.terms a' }, { name: 'ai-use', selector: '[data-ai-use-item]' },
    ] }] }],
  }
}
const checks = (r) => [...new Set(r.problems.map((p) => p.check))]
/** A copy of the stylesheet with one rule changed. The change must happen, or the case proves nothing. */
function without(from, to) {
  assert.ok(CSS.includes(from), `the stylesheet no longer contains ${JSON.stringify(from)}, so this fault case measures nothing`)
  return CSS.replace(from, to)
}

// Needs no browser, so it runs everywhere, including where the browser suite is skipped.
describe('the shared AI Use item markup', () => {
  it('the fixture carries the markup contract, byte for byte', () => {
    const block = CONTRACT.slice(CONTRACT.indexOf('<button')).trim()
    assert.ok(PAGE.includes(block), 'the fixture page drifted from ai-use-item.html')
  })
})

describe('the shared AI Use item in a browser', { skip: on ? false : 'FOOTER_ALIGN_BROWSER=1 not set: browser cases not run' }, () => {
  for (const align of ['baseline', 'center', 'flex-start']) {
    it(`passes at all six widths in a row aligned to ${align}, and counts 18 measurements`, async () => {
      const r = await run(config({ align }))
      assert.deepEqual(r.problems, [])
      assert.equal(r.measured, 18)
      assert.equal(r.expected, 18)
    })
  }
  it('fault 1: an inline-flex button takes its baseline from its icon, and fails', async () => {
    const css = without('display: inline-block;', 'display: inline-flex;\n  align-items: center;')
    assert.ok(checks(await run(config({ css }))).includes('baseline'))
  })
  it('fault 2: a button that does not inherit line-height fails', async () => {
    const css = without('font: inherit;\n  line-height: inherit;', 'font-family: inherit;\n  font-size: inherit;')
    assert.ok(checks(await run(config({ css }))).includes('line-height'))
  })
  it('fault 3: a touch target in the line box fails in a centred row', async () => {
    const css = without('position: absolute;\n  top: 50%;\n  left: 50%;\n  width: max(100%, 24px);\n  height: 24px;\n  transform: translate(-50%, -50%);', 'display: block;\n  height: 24px;')
    assert.ok(checks(await run(config({ css, align: 'center' }))).includes('baseline'))
  })
  it('fault 3, written the usual way: a min-height on the item fails in a row aligned to the top (a button centres its text in a taller box)', async () => {
    const css = `${CSS}\n.ai-use-item { min-height: 30px; }\n`
    assert.ok(checks(await run(config({ css, align: 'flex-start' }))).includes('baseline'))
  })
})
