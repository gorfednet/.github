#!/usr/bin/env node
/**
 * A page's fixed bars, in the simulator's own Safari: nothing of the page shows above the header or
 * below the bottom bar, no bar sits off its edge, and no bar or keyboard covers the field in hand.
 *
 *   node verification-kit/bin/ios-safari-edges.mjs --address http://127.0.0.1:4193 --states states.json --udid <simulator> --out <dir>
 *
 * --states  a JSON list of { name, path, top, bottom }: which bars that page must have. true, false, or
 *           "floating" for one that is meant to stand off its edge with the page around it, or "scrolled"
 *           for one that sticks only further down the page. Optional:
 *           `before`, a script run in the page first, to reach a state: a menu opened, a notice accepted.
 *           `fields`, how many text fields it has at least: without it, a form that never drew is not missed.
 *           `except`, a selector for what the site lays over its own content to keep the strips clean.
 *           `dialog`: true for a page that opens under a dialog or a panel: its fields are touched, its bars not judged
 * --marker  the colour the page is given, behind its bars (default #ff00ff)
 * --only    names to run, with commas     --phones  only these of `PHONES`, for a closer look: such a run proves nothing
 *
 * Each page is checked on three phones (`PHONES` in `lib/iosSafariDevice.mjs`). On each, the page's own
 * elements take the marker's colour, and it is swiped up (the address bar shrinks) and back down (it
 * grows) and shot twice, the second time in the opposite colour. A strip beyond a bar that changes with
 * the marker is showing the page, however faintly. Then the first swipe on the page opened afresh is
 * filmed and every frame read. A page of its own with a known fault (`CONTROL`) goes first. On the first phone it also touches each text field, up to 6 a page, with
 * the keyboard open.
 *
 * What a pass does not say: a simulator is not a phone. On 26 December 2026 the owner's iPhone showed
 * a black band over a page that had passed here 60 times in 60. A fault seen on a phone is fixed when
 * the phone says so.
 *
 * macOS with Xcode only, so it is run by hand and never in a pull request's own CI.
 * Exit 0: all clear. 1: a finding, or nothing could be checked (no simulator, no page, no answer).
 */
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { openDevice, PHONES, sleep } from '../lib/iosSafariDevice.mjs'
import { isMain } from '../lib/isMain.mjs'
import { CONTROL, expectedNow, FIELDS, HAS_COVER, judge, judgeBars, judgeField, judgeFilm, KNOWN_GAP, LOOK, lookAtField, LOST, mark, readStates, showField } from '../lib/phoneEdges.mjs'

const MOST_FIELDS = 6
const EDGES = ['top', 'bottom']
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))

async function main() {
  const { values: o } = parseArgs({ options: {
    address: { type: 'string' }, states: { type: 'string' }, udid: { type: 'string' }, out: { type: 'string' },
    marker: { type: 'string', default: '#ff00ff' },
    only: { type: 'string' }, phones: { type: 'string', default: Object.keys(PHONES).join() },
  } })
  if (!o.address || !o.states || !o.udid || !o.out) throw new Error('--address, --states, --udid and --out are needed')
  const states = readStates(readFileSync(o.states, 'utf8'), o.only?.split(','))
  if (!/^#[0-9a-f]{6}$/i.test(o.marker)) throw new Error('--marker is a colour such as #00ff00')
  const marker = rgb(o.marker)
  if (!marker.every((value) => Math.abs(value - 127.5) >= 64) || marker.every((value) => value > 127) || marker.every((value) => value < 127)) throw new Error('--marker needs strong channels, some high and some low, so its opposite is far from it and a shade keeps its hue')
  const phones = o.phones.split(',')
  if (phones.some((name) => !Object.hasOwn(PHONES, name)) || new Set(phones).size !== phones.length) throw new Error(`--phones: ${Object.keys(PHONES).join(', ')}`)
  const opposite = `rgb(${marker.map((value) => 255 - value)})`
  mkdirSync(o.out, { recursive: true })

  const device = await openDevice({ udid: o.udid, address: o.address })
  console.log(`${device.model}, ${o.address}${device.canaries ? `, public DNS (${device.canaries} canary hosts answered)` : ''}`)
  const count = { untouched: 0, screens: 0, clear: 0, fields: 0, fieldsClear: 0, pages: 0 }
  const say = (problems, line) => console.log(`${problems.length ? 'FAIL' : 'ok  '} ${line}${problems.map((problem) => `: ${problem}`).join('')}`)
  const shoot = (name) => device.shot(join(o.out, `${name}.png`))
  const paint = (colour, striped = false) => device.ask(`window.__barsPaint?.(${JSON.stringify(colour)}, ${striped}) ?? 0`)
  const arrive = async ({ path, before }) => {
    await device.goto(path)
    if (before && await device.ask(`(async () => { ${before} })()`) === false) throw new Error(`${path}: its \`before\` script returned false, so the page is not in the state to check`)
  }
  /** The page once its address bar has stopped moving: two readings alike, with the bars it must have. */
  async function settled(expected) {
    let last = {}
    for (let i = 0; i < 12; i++) {
      await sleep(400)
      const now = await device.ask(LOOK)
      if (JSON.stringify(now) === JSON.stringify(last) && EDGES.every((edge) => now[edge] || !expected[edge] || expected[edge] === 'scrolled')) return now
      last = now
    }
    return { ...last, restless: true }
  }
  async function screens(state, phone) {
    const results = []
    const strip = { top: Infinity, bottom: Infinity }
    const stuck = new Set()
    await arrive(state)
    await device.ask('document.fonts.ready.then(() => 1)')
    await device.ask(mark(state.except))
    let last = await device.ask(LOOK)
    for (const [size, gesture] of [['small', 'up'], ['full', 'down']]) {
      await paint(o.marker)
      await device.gesture(gesture)
      const now = await settled(state)
      await paint(o.marker) // again, for a bar that is fixed only now
      await sleep(300)
      const first = await shoot(`${phone}-${state.name}-${size}`)
      await paint(opposite)
      await sleep(300)
      const second = await shoot(`${phone}-${state.name}-${size}-2`)
      const here = expectedNow(state, now)
      for (const edge of EDGES) if (here[edge] === true) stuck.add(edge)
      const { problems, rows } = judge(first, second, marker, now, here)
      problems.push(...judgeBars(now, here))
      const [moved, grew] = [now.y - last.y, now.height - last.height].map((change) => size === 'small' ? change : -change)
      if (now.restless) problems.push('the page or its bars never came to rest')
      if (Math.abs(now.zoom - 1) > 0.01) problems.push(`the page is zoomed to ${now.zoom.toFixed(2)}, wider than the phone, so points can't be counted`)
      // Its styles say it holds still, and it did.
      const locked = now.locked && now.y === last.y
      if (!locked && moved < 40) problems.push(`the swipe did not scroll the page (${last.y} to ${now.y})`)
      if (!locked && size === 'full' && grew <= 0) problems.push('the address bar did not grow back')
      last = { ...now, locked }
      for (const edge of EDGES) strip[edge] = Math.min(strip[edge], rows[edge] ?? 0)
      const reaches = EDGES.filter((edge) => rows[edge] === 0)
      results.push({ problems, line: `${phone} ${state.name} ${size} (bars ${Math.round(now.top)} and ${Math.round(now.bottom)} points${locked ? '; the page does not scroll' : ''}${reaches.length ? `; no strip left at the ${reaches.join(' and ')}` : ''})` })
    }
    for (const edge of EDGES) if (state[edge] === 'scrolled' && !stuck.has(edge)) results.at(-1).problems.push(`the list says a bar sticks further down at the ${edge}, and none did, so nothing was read there`)
    if (last.locked) results.at(-1).line += '; not filmed'
    if (last.locked || !EDGES.some((edge) => state[edge] === true)) return results
    await arrive(state)
    await device.ask('document.fonts.ready.then(() => 1)')
    await device.ask(mark(state.except))
    const before = await settled({})
    await paint(o.marker, true)
    const { frames, moving, problems } = judgeFilm(await device.film(join(o.out, `${phone}-${state.name}.mp4`), async () => { await device.gesture('up'); await sleep(1200) }), marker, strip, last.scale)
    const after = await device.ask(LOOK)
    if (after.y - before.y < 40) problems.push(`the swipe did not scroll the page (${before.y} to ${after.y})`)
    results.push({ problems, line: `${phone} ${state.name} first swipe (${frames} frames, ${moving} of them moving)` })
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
    // Some pages are given only the click, and a page loaded again in the meantime feels nothing.
    let felt
    for (let i = 0; i < 4 && typeof felt !== 'number'; i++) {
      await device.ask(`(() => {
        window.__barsFelt = null
        const feel = (event) => { event.preventDefault(); event.stopImmediatePropagation(); window.__barsFelt ??= (event.touches?.[0] ?? event).clientY; for (const kind of ['touchstart', 'click']) removeEventListener(kind, feel, true) }
        for (const kind of ['touchstart', 'click']) addEventListener(kind, feel, { capture: true, passive: false })
        return 1
      })()`)
      await device.gesture('tapat:200,400')
      await sleep(500)
      felt = await device.ask('window.__barsFelt ?? null')
    }
    if (typeof felt !== 'number') {
      count.fields++
      return say(['the page never felt a touch, so no field could be tried'], `${state.name} fields`)
    }
    const offset = 400 - felt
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
    count.untouched += Math.max(0, names.length - MOST_FIELDS)
    if (names.length > MOST_FIELDS) console.log(`     ${state.name}: ${MOST_FIELDS} of ${names.length} fields touched`)
  }
  /** What the page asked of other hosts and didn't get. A bar drawn by one of them isn't there to be checked. */
  async function refused(state) {
    const hosts = await device.ask('[...(window.__barsRefused ?? [])]')
    if (hosts.length) console.log(`     ${state.name}: not loaded from other hosts, so a bar they draw isn't checked: ${hosts.join(', ')}`)
  }
  try {
    for (const phone of phones) {
      await device.become(phone)
      await device.openTab(states[0].path)
      await device.gesture('upright')
      // Clear on the phone out of the box, 9 points under the solid band, 58 under the shade.
      const points = ({ problems }) => problems.length === 1 && problems[0].includes('beyond the top bar') ? Number(problems[0].match(/(\d+) points/)[1]) : problems.length ? -1 : 0
      const wrong = (await screens(CONTROL, phone)).filter((result) => !{ plain: (n) => n === 0, 'status-band': (n) => n > 0 && n < 30, 'status-shade': (n) => n >= 30 }[phone](points(result)))
      if (wrong.length) throw new Error(`${phone}: the control page did not read as it must, so nothing here would mean anything (${wrong.map(({ line, problems }) => [line, ...problems].join(': ')).join('; ')})`)
      for (const state of states) {
        if (state.dialog) {
          if (phone !== phones[0]) continue
          await arrive(state)
          count.pages++
          if (!await device.ask(HAS_COVER)) { count.fields++; say(['no dialog or panel is open over it, and the list says there is'], state.name) }
          else console.log(`     ${state.name}: under a dialog or a panel, so its fields only`)
          await refused(state)
          await fields(state)
          continue
        }
        let results = await screens(state, phone)
        // A busy Safari can load a page again and lose the marker with it. Once is not a finding.
        if (results.some(({ problems }) => problems.includes(LOST))) {
          const kept = results.filter(({ problems }) => problems.length && !problems.includes(LOST))
          results = [...await screens(state, phone), ...kept.map(({ problems, line }) => ({ problems, line: `${line}, first try` }))]
        }
        for (const { problems, line } of results) {
          count.screens++
          if (!problems.length) count.clear++
          say(problems, line)
        }
        if (phone !== phones[0]) continue
        count.pages++
        await refused(state)
        await fields(state)
      }
    }
    console.log(`     ${KNOWN_GAP}`)
  } finally { await device.close() }
  console.log(`\nios-safari-edges${o.only || phones.length < Object.keys(PHONES).length ? ', part of the list only' : ''}: ${count.clear} of ${count.screens} screens clear, ${count.fieldsClear} of ${count.fields} fields clear${count.untouched ? ` (${count.untouched} more not touched)` : ''}, ${count.pages} pages on ${phones.join(', ')}, ${device.model}, ${o.address}, ${new Date().toISOString().slice(0, 16)}Z`)
  const passed = count.screens + count.fields > 0 && count.clear === count.screens && count.fieldsClear === count.fields
  if (passed) console.log('A simulator, not a phone: a fault seen on a phone is fixed when the phone says so.')
  // Settings that weren't put back have already made it 1.
  if (!passed) process.exitCode = 1
}

if (isMain(import.meta.url)) await main()
