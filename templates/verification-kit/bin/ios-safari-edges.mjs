#!/usr/bin/env node
/**
 * A page's fixed bars, in the simulator's own Safari: nothing of the page shows above the header or
 * below the bottom bar, no bar sits off its edge, and no bar or keyboard covers the field in hand.
 *
 *   node verification-kit/bin/ios-safari-edges.mjs --address http://127.0.0.1:4183 --states states.json --udid <simulator> --out <dir>
 *
 * --states  a JSON list of { name, path, top, bottom }: which bars that page must have. true, false, or
 *           "floating" for one that is meant to stand off its edge with the page around it. `before` (optional)
 *           is a script run in the page first, to reach a state: a menu opened, a notice accepted
 *           `fields` (optional) is how many text fields it has at least: without it, a form that never drew is not missed
 * --base    what the pull request is measured against, for the last line (default origin/main)
 * --marker  the colour laid over the page, behind the bars (default #ff00ff)
 * --z       a z-index over the page's content and under its bars (default 20)
 * --only    names to run, with commas     --sideways  held on its side     --dark  the phone's dark mode
 * --app     run in the home screen app instead of a tab: its name on the home screen (`Add to Home Screen` first)
 * --swap    in place of the swipes: a script that turns the open page into the one called NAME without a load,
 *           such as a theme button pressed until it gets there
 *
 * For each page it lays the marker over the content, swipes up (the address bar shrinks) and back down
 * (it grows), and shoots each twice, the second time with the marker's opposite colour. A strip beyond
 * a bar that changes with the marker is showing the page, however faintly. Then it touches each text
 * field, up to 6 a page, with the keyboard open, and scrolls to the end.
 *
 * What a pass does not say: a simulator is not a phone. On 26 December 2026 the owner's iPhone showed
 * a black band over a page that had passed here 60 times in 60. A fault seen on a phone is fixed when
 * the phone says so.
 *
 * macOS with Xcode only, so it is run by hand and never in a pull request's own CI. That CI reads this
 * script's last line from the pull request's body instead (`check-phone-bars.mjs`).
 * Exit 0: all clear. 1: a finding, or nothing could be checked (no simulator, no page, no answer).
 */
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { openDevice, sleep } from '../lib/iosSafariDevice.mjs'
import { isMain } from '../lib/isMain.mjs'
import { barStamp } from '../lib/phoneBarDiff.mjs'
import { apart, END, FIELDS, judge, judgeBars, judgeField, LOOK, lookAtField, LOST, readStates, showField, stale, stamp, strips } from '../lib/phoneEdges.mjs'
import { pngPixels } from '../lib/pngPixels.mjs'

const MOST_FIELDS = 6
const EDGES = ['top', 'bottom']
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))

async function main() {
  const { values: o } = parseArgs({ options: {
    address: { type: 'string' }, states: { type: 'string' }, udid: { type: 'string' }, out: { type: 'string' },
    base: { type: 'string', default: 'origin/main' }, marker: { type: 'string', default: '#ff00ff' }, z: { type: 'string', default: '20' },
    only: { type: 'string' }, app: { type: 'string' }, sideways: { type: 'boolean' }, dark: { type: 'boolean' }, swap: { type: 'string' },
  } })
  if (!o.address || !o.states || !o.udid || !o.out) throw new Error('--address, --states, --udid and --out are needed')
  const states = readStates(readFileSync(o.states, 'utf8'), o.only?.split(','))
  const marker = rgb(o.marker)
  if (!marker.every((value) => Math.abs(value - 127.5) >= 64)) throw new Error('--marker needs strong channels, so its opposite is far from it')
  const opposite = `rgb(${marker.map((value) => 255 - value)})`
  mkdirSync(o.out, { recursive: true })
  // Read before the run: a commit made while it runs is not what it looked at.
  const bars = barStamp({ base: o.base })

  const device = await openDevice({ udid: o.udid, address: o.address })
  console.log(`${device.model}, ${o.address}${device.canaries ? `, public DNS (${device.canaries} canary hosts answered)` : ''}`)
  const count = { screens: 0, clear: 0, fields: 0, fieldsClear: 0, pages: 0 }
  const say = (problems, line) => console.log(`${problems.length ? 'FAIL' : 'ok  '} ${line}${problems.map((problem) => `: ${problem}`).join('')}`)
  const shoot = async (name) => {
    const file = join(o.out, `${name}.png`)
    await device.shot(file)
    return pngPixels(readFileSync(file))
  }
  const paint = (colour) => device.ask(`(document.getElementById('bars-marker') ?? { style: {} }).style.background = '${colour}'`)
  const arrive = async ({ path, before }) => {
    await device.goto(path)
    if (before) await device.ask(`(async () => { ${before} })()`)
  }
  /** The page once its address bar has stopped moving: two readings alike, with the bars it must have. */
  async function settled(expected) {
    let last = {}
    for (let i = 0; i < 12; i++) {
      await sleep(400)
      const now = await device.ask(LOOK)
      if (JSON.stringify(now) === JSON.stringify(last) && EDGES.every((edge) => now[edge] || !expected[edge])) return now
      last = now
    }
    return last
  }
  async function screens(state) {
    const results = []
    await arrive(state)
    await device.ask(`document.fonts.ready.then(() => { const m = document.createElement('div'); m.id = 'bars-marker'; m.style.cssText = 'position:absolute;top:0;left:0;width:100%;height:30000px;pointer-events:none;z-index:${o.z}'; document.documentElement.append(m); return 1 })`)
    let last = await device.ask(LOOK)
    for (const [size, gesture] of [['small', 'up'], ['full', 'down']]) {
      await paint(o.marker)
      await device.gesture(gesture)
      const now = await settled(state)
      const first = await shoot(`${state.name}-${size}`)
      await paint(opposite)
      await sleep(300)
      const second = await shoot(`${state.name}-${size}-2`)
      const { problems, rows } = judge(first, second, marker, now, state)
      problems.push(...judgeBars(now, state))
      const [moved, grew] = [now.y - last.y, now.height - last.height].map((change) => size === 'small' ? change : -change)
      if (!now.locked && moved < 40) problems.push(`the swipe did not scroll the page (${last.y} to ${now.y})`)
      if (!now.locked && !o.app && size === 'full' && grew <= 0) problems.push('the address bar did not grow back')
      last = now
      const reaches = EDGES.filter((edge) => rows[edge] === 0)
      results.push({ problems, line: `${state.name} ${size} (bars ${Math.round(now.top)} and ${Math.round(now.bottom)} points${now.locked ? '; the page does not scroll' : ''}${reaches.length ? `; no strip left at the ${reaches.join(' and ')}` : ''})` })
    }
    return results
  }
  /** Each text field touched for real: only a touch opens the keyboard. */
  async function fields(state) {
    await arrive(state)
    await settled(state)
    // A page that draws itself late has no fields yet when it first answers.
    let names
    for (let i = 0; i < 10 && !(names?.length >= (state.fields ?? 1)); i++) {
      if (i) await sleep(300)
      names = await device.ask(FIELDS)
    }
    if (names.length < (state.fields ?? 0)) {
      count.fields++
      return say([`${names.length} text fields, and the list says ${state.fields}`], `${state.name} fields`)
    }
    if (!names.length) return
    // Where the page sits on the screen: a touch the page is told to swallow, and where it felt it.
    const felt = device.ask(`new Promise((done) => addEventListener('touchstart', (touch) => { touch.preventDefault(); touch.stopImmediatePropagation(); done(touch.touches[0].clientY) }, { capture: true, passive: false, once: true }))`)
    await sleep(500)
    await device.gesture('tapat:200,400')
    const offset = 400 - await felt
    for (let i = 0; i < Math.min(names.length, MOST_FIELDS); i++) {
      const at = await device.ask(showField(i))
      await device.gesture(`tapat:${Math.round(at.x)},${Math.round(at.y + offset)}`)
      await sleep(900)
      const problems = judgeField(await device.ask(lookAtField(i)))
      await device.shot(join(o.out, `${state.name}-field-${i + 1}.png`))
      await device.ask('document.activeElement?.blur(), 1')
      await sleep(600)
      count.fields++
      if (!problems.length) count.fieldsClear++
      say(problems, `${state.name} field ${names[i]}`)
    }
    if (names.length > MOST_FIELDS) console.log(`     ${state.name}: ${MOST_FIELDS} of ${names.length} fields touched`)
  }
  /** Each page opened afresh, then reached in place from the page whose strip is furthest from its own. */
  async function swaps() {
    const seen = []
    const look = async (name) => strips(await shoot(name), (await device.ask(LOOK)).scale)
    for (const state of states) {
      await arrive(state)
      await settled(state)
      seen.push({ state, fresh: await look(`${state.name}-fresh`) })
    }
    const middle = ({ fresh }) => fresh.top[fresh.top.length >> 1]
    for (const page of seen) {
      const { name } = page.state
      const from = seen.reduce((best, other) => apart(middle(other), middle(page)) > apart(middle(best), middle(page)) ? other : best)
      if (apart(middle(from), middle(page)) <= 24) throw new Error(`${name}: no page here has another colour at the top, so a strip left behind would not show`)
      await arrive(from.state)
      await settled(from.state)
      await device.ask(`(async (NAME) => { ${o.swap} })(${JSON.stringify(name)})`)
      await sleep(1500)
      const problems = stale(page.fresh, await look(`${name}-swapped`), page.state)
      count.screens++
      count.pages++
      if (!problems.length) count.clear++
      say(problems, `${name} after ${from.state.name}`)
    }
  }
  try {
    await device.dark(Boolean(o.dark))
    await (o.app ? device.openApp(o.app) : device.openTab(states[0].path))
    await device.gesture(o.sideways ? 'sideways' : 'upright')
    if (o.swap) await swaps()
    else for (const state of states) {
      let results = await screens(state)
      // A busy Safari can load a page again and lose the marker with it. Once is not a finding.
      if (results.some(({ problems }) => problems.includes(LOST))) results = await screens(state)
      count.pages++
      for (const { problems, line } of results) {
        count.screens++
        if (!problems.length) count.clear++
        say(problems, line)
      }
      await device.ask(`document.getElementById('bars-marker')?.remove(), 1`)
      const end = await device.ask(END)
      const hidden = end.gap < -1 ? [`its last ${-end.gap} points stay under the bottom bar`] : []
      count.screens++
      if (!hidden.length) count.clear++
      say(hidden, `${state.name} end${hidden.length ? '' : ` (${end.gap} points empty above the ${state.bottom ? 'bottom bar' : 'edge'})`}`)
      if (!o.app && !o.sideways) await fields(state)
    }
  } finally { await device.close() }
  console.log(`\n${stamp({ ...count, model: device.model, address: o.address, at: new Date().toISOString().slice(0, 16) + 'Z', bars })}`)
  const passed = count.screens > 0 && count.clear === count.screens && count.fieldsClear === count.fields
  if (passed) console.log('A simulator, not a phone: a fault seen on a phone is fixed when the phone says so.')
  process.exitCode = passed ? 0 : 1
}

if (isMain(import.meta.url)) await main()
