#!/usr/bin/env node
/**
 * Footer alignment (plan row 1.215). Measures the footer's items in a real
 * browser at 1440, 1024, 768, 414, 375 and 320 px and fails when they drift.
 *
 * "AI Use" sat lower or larger than "Terms" and the copyright on 4thcltr.com,
 * gorfed.net, MoonMan and anal0g.org within 4 days: a flex button takes its
 * baseline from its icon, and a size or line-height set in one rule is not set
 * in its neighbour's. Nothing measured it, so each was found by eye.
 *
 * Per row of items, at each width it asserts:
 *   - items that share a line share a text bottom edge, within 1px (a row with
 *     "sameLine": true also fails an item dropped clear of the others' text height);
 *   - equal computed font-size and line-height;
 *   - no item overlaps another or runs outside its footer or the viewport;
 *   - items listed in a flushRight group share a right edge, within 1px;
 *   - an item with "role": "ai-use" has a tap target of at least 24 by 24px (its box, or its ::before hit area),
 *     and its row holds an item with "role": "copyright" that shares its line at some width (row 1.251), so the
 *     baseline rule always compares the button with something.
 * It fails closed: a selector that matches nothing is an error, and a run that
 * measured fewer items than the config implies is an error (the executed floor).
 *
 * Usage:
 *   node verification-kit/bin/check-footer-alignment.mjs --config verification-kit/footer-align.json
 *     [--report]        measure and print, exit 0 whatever was found (the sweep)
 *     [--table <file>]  write the site x width x item table as markdown
 *
 * An item with "own": true measures only the first run of text sitting directly in its
 * element, not the elements inside it (a copyright beside a button in one span).
 *
 * Config (the site owns it): see verification-kit/templates/footer-align.json.
 * "mode": "warn" needs "planRow" and turns failures into warnings; "enforce"
 * (the default) fails the job. Needs playwright-core and a Chromium in the
 * calling repository (PLAYWRIGHT_CORE=<dir containing node_modules> to point
 * at one). Exit 0 pass (or findings in warn mode), 1 findings, 2 could not run or an
 * invalid config, in either mode. A baseUrl must be loopback unless --report; every
 * request outside the page's own origin is aborted.
 */
import http from 'node:http'
import { createRequire } from 'node:module'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { extname, join, normalize, resolve } from 'node:path'
import { evaluate, expectedMeasurements, itemApplies, validateConfig } from '../lib/footerAlign.mjs'
import { isMain } from '../lib/isMain.mjs'

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.woff': 'font/woff',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
}

/** A static server over a built directory: /x/ -> x/index.html, /x -> x.html or x/index.html. */
export function serve(root) {
  const base = resolve(root)
  const server = http.createServer((req, res) => {
    let pathname
    try { pathname = decodeURIComponent((req.url ?? '/').split('?')[0].split('#')[0]) } catch {
      res.writeHead(400)
      return res.end()
    }
    const rel = normalize(pathname).replace(/^([/\\])+/, '')
    const candidates = [rel, join(rel, 'index.html'), `${rel}.html`]
    for (const candidate of candidates) {
      const file = join(base, candidate)
      if (!file.startsWith(base)) break
      if (existsSync(file) && statSync(file).isFile()) {
        res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' })
        return res.end(readFileSync(file))
      }
    }
    res.writeHead(404)
    res.end()
  })
  return new Promise((done) => server.listen(0, '127.0.0.1', () => done({ server, url: `http://127.0.0.1:${server.address().port}` })))
}

/** Runs in the page: the text box of each item's first line, and its type. */
function measureInPage({ items, footer }) {
  const out = {}
  const box = (r) => ({ top: r.top, bottom: r.bottom, left: r.left, right: r.right })
  let container = null
  let invalidFooter = null
  try { container = footer ? document.querySelector(footer) : null } catch (error) { invalidFooter = `${footer}: ${error.message}` }
  for (const { key, selector, own } of items) {
    let els = []
    let invalid = invalidFooter
    try { els = document.querySelectorAll(selector) } catch (error) { invalid = `${selector}: ${error.message}` }
    const el = els[0]
    const m = { hitW: 0, hitH: 0, matches: els.length, inFooter: container ? container.contains(els[0] ?? null) : true, visible: false, text: null, fontSize: 0, lineHeight: '', invalid, container: container ? box(container.getBoundingClientRect()) : (footer ? 'missing' : null) }
    if (el && el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
      const rects = []
      let first = null
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!node.textContent.trim() || node.parentElement.closest('svg, [hidden]')) continue
        if (own && (node.parentElement !== el || first)) continue
        first ??= node
        const range = document.createRange()
        range.selectNodeContents(node)
        for (const r of range.getClientRects()) if (r.width > 0 && r.height > 0) rects.push(r)
      }
      if (rects.length > 0) {
        const top = Math.min(...rects.map((r) => r.top))
        const line = rects.filter((r) => r.top < top + r.height / 2)
        m.visible = true
        m.text = { top, bottom: Math.max(...line.map((r) => r.bottom)), left: Math.min(...line.map((r) => r.left)), right: Math.max(...line.map((r) => r.right)) }
        const style = getComputedStyle(first.parentElement)
        // The tap target is the element's box, or the larger of it and an absolutely positioned ::before hit area.
        const eb = el.getBoundingClientRect()
        const pseudo = getComputedStyle(el, '::before')
        const hit = pseudo.content !== 'none' && pseudo.position === 'absolute'
        m.hitW = Math.max(eb.width, hit ? parseFloat(pseudo.width) || 0 : 0)
        m.hitH = Math.max(eb.height, hit ? parseFloat(pseudo.height) || 0 : 0)
        m.fontSize = parseFloat(style.fontSize)
        m.lineHeight = style.lineHeight
      }
    }
    out[key] = m
  }
  return out
}

export function isLoopback(url) {
  // Exact names only. A prefix test lets 127.0.0.1.nip.io or 127.example.com, which resolve over the network, through.
  return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)
}

export async function run(rawConfig, { report = false, requireFrom = process.env.PLAYWRIGHT_CORE ?? process.cwd() } = {}) {
  const config = validateConfig(rawConfig)
  const req = createRequire(`${requireFrom}/`)
  let playwright
  for (const name of ['playwright-core', 'playwright']) {
    try { playwright = req(name); break } catch { /* try the next */ }
  }
  if (!playwright) throw Object.assign(new Error('playwright-core is not installed here. Set PLAYWRIGHT_CORE to a directory whose node_modules has it.'), { cannotRun: true })

  if (config.baseUrl && !report && !isLoopback(config.baseUrl)) {
    throw new Error(`footer-align config: baseUrl ${config.baseUrl} is not a loopback address. A gate measures the page its own pull request builds; use --report for a live page`)
  }
  const served = config.root ? await serve(config.root) : null
  const origin = served ? served.url : config.baseUrl.replace(/\/$/, '')
  let browser
  try {
    try { browser = await playwright.chromium.launch() } catch (error) {
      throw Object.assign(new Error(`no Chromium could start: ${String(error.message).split('\n')[0]}`), { cannotRun: true })
    }
    const problems = []
    const rows = [] // for the table: { page, width, item, status }
    let measured = 0
    const shared = new Map() // page+row -> true once the ai-use and copyright items shared a line at any width
    for (const page of config.pages) {
      for (const width of config.widths) {
        const tab = await browser.newPage({ viewport: { width, height: 900 } })
        // The check reads one page, so nothing outside its origin is fetched: no analytics, fonts or
        // third-party scripts, and nothing a gate measures can reach the network.
        const pageOrigin = new URL(origin).origin
        await tab.route('**/*', (route) => {
          const url = route.request().url()
          return url.startsWith('data:') || url.startsWith('blob:') || new URL(url).origin === pageOrigin ? route.continue() : route.abort()
        })
        try {
          const response = await tab.goto(origin + page.path, { waitUntil: 'load' })
          if (!response || response.status() >= 400) {
            // Nothing was measured, so this is could-not-run (exit 2 in either mode), not a finding a warn-mode
            // site can live with: a root that was never built, or a wrong path, must not read as a warning.
            throw Object.assign(new Error(`${page.path} @${width}: the page answered ${response?.status() ?? 'nothing'}, so nothing was measured`), { cannotRun: true })
          }
          // A client-rendered footer is not there at `load`. Wait for each item, then measure; an item that never
          // appears is still a failure (the selector check), only a later one.
          for (const row of page.rows) {
            for (const item of row.items.filter((i) => itemApplies(i, width))) {
              await tab.waitForSelector(item.selector, { state: 'attached', timeout: 5000 }).catch(() => {})
            }
          }
          await tab.evaluate(() => document.fonts.ready)
          const items = page.rows.flatMap((row, ri) => row.items.map((item) => ({ key: `${row.name ?? ri}/${item.name}`, selector: item.selector, own: item.own === true, row, item })))
          const measurements = await tab.evaluate(measureInPage, { items: items.filter(({ item }) => itemApplies(item, width)).map(({ key, selector, own }) => ({ key, selector, own })), footer: page.footer ?? null })
          const invalid = Object.values(measurements).find((m) => m.invalid)
          if (invalid) throw new Error(`footer-align config: ${page.path} has a selector the browser rejects (${invalid.invalid})`)
          const result = evaluate(page, width, measurements)
          measured += result.measured
          problems.push(...result.problems)
          for (const s of result.sharedLine) shared.set(`${page.path}\u0000${s.row}`, shared.get(`${page.path}\u0000${s.row}`) || s.shared)
          for (const { key, item } of items) {
            if (!itemApplies(item, width)) continue
            rows.push({ page: page.path, width, item: key, ok: !result.problems.some((p) => p.item === key || p.item.split(/[+,]/).includes(key) || p.item === key.split('/')[0]) })
          }
        } finally { await tab.close() }
      }
    }
    for (const [key, ok] of shared) {
      if (!ok) {
        const [path, row] = key.split('\u0000')
        problems.push({ page: path, width: 0, item: row, check: 'neighbour', message: `${path} row ${row}: the ai-use and copyright items never share a line at any width, so the baseline rule compares nothing` })
      }
    }
    const expected = expectedMeasurements(config)
    if (measured === 0) throw Object.assign(new Error('0 item measurements were taken, so nothing was checked'), { cannotRun: true })
    if (measured < expected && problems.length === 0) {
      problems.push({ page: '*', width: 0, item: '*', check: 'floor', message: `measured ${measured} of ${expected} item measurements the config implies` })
    }
    return { config, problems, measured, expected, rows, report }
  } finally {
    if (browser) await browser.close()
    if (served) served.server.close()
  }
}

export function table(result) {
  const widths = [...new Set(result.rows.map((r) => r.width))]
  const lines = [`| page | item | ${widths.join(' | ')} |`, `|---|---|${widths.map(() => '---').join('|')}|`]
  const keys = [...new Set(result.rows.map((r) => `${r.page}\u0000${r.item}`))]
  for (const key of keys) {
    const [page, item] = key.split('\u0000')
    const cells = widths.map((w) => {
      const r = result.rows.find((x) => x.page === page && x.item === item && x.width === w)
      return r ? (r.ok ? 'pass' : 'FAIL') : '-'
    })
    lines.push(`| ${page} | ${item} | ${cells.join(' | ')} |`)
  }
  return lines.join('\n')
}

function parseArgs(argv) {
  const args = { config: '', report: false, table: '' }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--config') args.config = argv[++i] ?? ''
    else if (argv[i] === '--report') args.report = true
    else if (argv[i] === '--table') args.table = argv[++i] ?? ''
  }
  return args
}

if (isMain(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2))
  if (!args.config) { console.error('✗ --config <file> is required'); process.exit(2) }
  let raw
  try { raw = JSON.parse(readFileSync(args.config, 'utf8')) } catch (error) {
    console.error(`✗ ${args.config}: ${error.message}`); process.exit(2)
  }
  const mode = args.report ? 'warn' : (raw.mode ?? 'enforce')
  const soft = mode === 'warn'
  const level = soft ? '::warning title=Footer alignment::' : '::error title=Footer alignment::'
  try {
    const result = await run(raw, { report: args.report })
    if (args.table) writeFileSync(args.table, `${table(result)}\n`)
    for (const p of result.problems) console.log(`${level}${p.message}`)
    if (result.problems.length === 0) console.log(`footer-align: ${result.measured} of ${result.expected} item measurements passed`)
    else console.log(`footer-align: ${result.problems.length} finding(s); ${result.measured} of ${result.expected} items measured${soft ? ` (warning mode${raw.planRow ? `, plan row ${raw.planRow}` : ''})` : ''}`)
    process.exit(result.problems.length > 0 && !soft ? 1 : 0)
  } catch (error) {
    console.log(`${level}${error.message}`)
    // A config that fails validation measured nothing, so it fails whatever the mode: warn mode only
    // softens findings, never a config or a run the gate cannot trust.
    if (/^footer-align config/.test(error.message)) process.exit(2)
    // Could-not-run measured nothing, so it fails in warn mode too: warn softens findings only.
    process.exit(error.cannotRun ? 2 : 1)
  }
}
