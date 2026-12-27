/**
 * What `bin/ios-safari-edges.mjs` asks of a page and how it judges the screen. No simulator in here,
 * so all of it is tested on made-up screens.
 */
export const LOST = 'the page is not in the marker\'s colour from side to side, so nothing was shown about it (a page whose body has padding at its sides reads like this too)'
/** Real, seen, and let through by name. Every run prints it, and nothing else is let through. */
export const KNOWN_GAP = 'Not judged, by decision (row 2.350): the bounce at the very end of a page shows it behind the clock for about a third of a second. For the film a short page is given more room, so the swipe never gets there.'

/**
 * A page with a header no site should ship on these phones: where Safari paints the page above it, this
 * one must fail. It is opened first on every phone, so a setting that no longer takes, or a check
 * that no longer sees, ends the run and is not read as a clear page.
 */
export const CONTROL = { name: 'control', path: '/__bars/control', top: true, bottom: false }
export const CONTROL_PAGE = `<!doctype html><head><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="dark light"><style>body { margin: 0; background: #fff } header { position: fixed; top: 0; left: 0; right: 0; height: 60px; background: #f4f0e6 }</style></head><body><header>Control</header><main>${'<p>A line of the page.</p>'.repeat(300)}</main></body>`

/**
 * In the page: gives everything on it the marker's colour, except its bars, what else is fixed, and
 * `except`, a selector for what a site lays over its own content to keep the strips clean. Nothing is
 * laid over the page: a layer up there changes what Safari draws, and hid a fault on 27 December 2026.
 * A selector left out fails loudly, where one for the content would leave a part unmarked and clear.
 */
export const mark = (except) => `(() => {
  const style = document.getElementById('bars-marker') ?? document.head.insertBefore(Object.assign(document.createElement('style'), { id: 'bars-marker' }), document.head.firstChild)
  window.__barsHold = () => {
    for (const element of document.body.querySelectorAll('*')) {
      const { position, top, bottom } = getComputedStyle(element)
      if (!/fixed|sticky/.test(position)) continue
      const { width, height } = element.getBoundingClientRect(), wide = width > innerWidth / 2 && height < innerHeight / 2
      if (position === 'sticky' && !(wide && (parseFloat(top) <= 16 || parseFloat(bottom) <= 16))) continue
      element.dataset.barsKeep = wide ? 'bar' : 'other'
    }
  }
  window.__barsPaint = (colour, striped) => {
    __barsHold()
    const kept = ['[data-bars-keep]', ${JSON.stringify(except ?? '')}].filter(Boolean).map((one) => ':is(' + one + ')')
    const page = 'body *:not(' + [...kept, ...kept.map((one) => one + ' *'), ':has([data-bars-keep=bar])'].join() + ')'
    const stripes = striped ? '; background-image: repeating-linear-gradient(transparent 0 40px, rgb(0 0 0 / 0.25) 40px 80px) !important' : ''
    // First in the page, in a layer: no \`!important\` in the site's stylesheets outranks it. One in a style attribute does.
    const holds = 'body :has([data-bars-keep=bar]):not(' + [...kept, ...kept.map((one) => one + ' *')].join() + ')'
    style.textContent = '@layer bars-marker { ' + ['', '::before', '::after'].map((part) => page + part).join() + ' { ' +
      ['background', 'color', '-webkit-text-fill-color', 'fill', 'stroke', 'border-color'].map((name) => name + ': ' + colour + ' !important').join('; ') +
      // A site's own filter, such as greyscale photos, would turn the marker into another colour.
      stripes + '; filter: none !important; mix-blend-mode: normal !important; box-shadow: none !important; text-shadow: none !important; transition: none !important } ' + page + ':is(img, svg, video, canvas, iframe) { visibility: hidden !important } ' +
      // What a bar sits in takes the colour behind it only: a bar inherits the words' colour.
      holds + ' { background: ' + colour + ' !important' + stripes + ' }' + ' }'
    // Room for the first swipe, so that it does not run into the page's end: some pages open near it.
    if (document.documentElement.scrollHeight - innerHeight - scrollY < 3000) [...document.querySelectorAll(page)].filter((element) => !element.parentElement.matches(page) && element.offsetHeight).at(-1)?.style.setProperty('padding-bottom', '3000px', 'important')
    return 1
  }
  return 1
})()`

/**
 * In the page: where it is, the fixed or stuck bar at each edge (`depth` from the edge to its far
 * side, `gap` between it and the edge, 0 and 0 for none), and the insets. A bar is more than half as
 * wide as the page: a round button near a corner is not one.
 */
export const LOOK = `(() => {
  const held = (element) => {
    while (element && !/fixed|sticky/.test(getComputedStyle(element).position)) element = element.parentElement
    return element
  }
  const bar = (edge) => {
    let found = null
    for (let out = 1; out < 160; out += 3) {
      if (found && out > found.depth + 3) break
      for (const hit of document.elementsFromPoint(innerWidth / 2, edge === 'top' ? out : innerHeight - out)) {
        const element = held(hit)
        if (!element) continue
        const box = element.getBoundingClientRect(), style = getComputedStyle(element)
        if (box.height >= innerHeight / 2 || box.width <= innerWidth / 2) continue
        const gap = edge === 'top' ? box.top : innerHeight - box.bottom
        // A sticky box still travelling with the page is not a bar yet.
        if (style.position === 'sticky' && !(Math.abs(gap - parseFloat(style[edge])) < 1)) continue
        // A notice above a header, or a line of progress on it, is one bar with it.
        const depth = edge === 'top' ? box.bottom : innerHeight - box.top
        found = found ? { depth: Math.max(found.depth, depth), gap: Math.min(found.gap, Math.round(gap * 10) / 10) } : { depth, gap: Math.round(gap * 10) / 10 }
      }
    }
    return found ?? { depth: 0, gap: 0 }
  }
  const probe = document.createElement('div')
  probe.style.cssText = 'position:fixed;visibility:hidden;padding:env(safe-area-inset-top) 0 env(safe-area-inset-bottom)'
  document.body.append(probe)
  const { paddingTop, paddingBottom } = getComputedStyle(probe)
  const inset = { top: parseFloat(paddingTop), bottom: parseFloat(paddingBottom) }
  probe.remove()
  const [top, bottom] = [bar('top'), bar('bottom')]
  // An app that holds the page still, such as a game: a swipe moves nothing, and that is no fault.
  const locked = [document.documentElement, document.body].some((element) => /hidden|clip/.test(getComputedStyle(element).overflowY)) || getComputedStyle(document.body).position === 'fixed'
  return { locked, zoom: visualViewport.scale, y: scrollY, height: innerHeight, scale: devicePixelRatio, top: top.depth, bottom: bottom.depth, gaps: { top: top.gap, bottom: bottom.gap }, inset }
})()`

// A dialog by name, or else the fixed box over the middle of the screen: some panels never call themselves one.
const COVER = `(() => {
  const named = [...document.querySelectorAll('dialog:modal, [aria-modal="true"]')].filter((one) => one.checkVisibility({ opacityProperty: true, visibilityProperty: true })).at(-1)
  let over = document.elementFromPoint(innerWidth / 2, innerHeight / 2)
  while (!named && over && !(getComputedStyle(over).position === 'fixed' && over.getBoundingClientRect().height >= innerHeight / 2)) over = over.parentElement
  return named ?? over
})()`
/** In the page: is a dialog or a panel open that keeps a visitor from the page behind it? */
export const HAS_COVER = `!!${COVER}`

/** In the page: the text fields a visitor can reach on it as it stands, by their place in the list. Behind an open dialog or panel none can be. */
export const FIELDS = `(() => {
  window.__edgeFields = [...(${COVER} ?? document).querySelectorAll('input,textarea')].filter((field) =>
    !/^(hidden|checkbox|radio|submit|button|reset|range|file|color|image|date|time|month|week|datetime-local)$/.test(field.type) &&
    !field.disabled && !field.readOnly && field.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && field.getBoundingClientRect().width > 20)
  return window.__edgeFields.map((field) => field.name || field.id || field.placeholder || field.type)
})()`

/** In the page: brings one field to the middle and says where its centre is. */
export const showField = (index) => `(async () => {
  const field = window.__edgeFields[${index}]
  field.scrollIntoView({ block: 'center', behavior: 'instant' })
  await new Promise((done) => setTimeout(done, 400))
  const box = field.getBoundingClientRect()
  return { x: box.left + Math.min(box.width / 2, 120), y: box.top + Math.min(box.height / 2, 24) }
})()`

/** In the page, with a field in hand: what of it a visitor can't see. */
export const lookAtField = (index) => `(async () => {
  const field = window.__edgeFields[${index}]
  const seen = visualViewport
  // Where the part in view starts, in the page's own terms. \`offsetTop\` says it too, but in iOS 27.3
  // it counts what the keyboard scrolled a second time, and calls a field in plain sight out of it.
  const start = () => seen.pageTop - scrollY
  // Safari slides the page and the part of it in view, each in its own time: both have to have stopped.
  const place = () => [field.getBoundingClientRect().top, start(), seen.height, scrollY].map(Math.round).join()
  let last, still = 0
  for (let i = 0; i < 40 && still < 5; i++) {
    const now = place()
    still = now === last ? still + 1 : 0
    last = now
    await new Promise((done) => setTimeout(done, 200))
  }
  const box = field.getBoundingClientRect(), from = start()
  const bars = []
  let points = 0, covered = 0
  for (const down of [0.1, 0.5, 0.9]) for (const across of [0.1, 0.5, 0.9]) {
    const x = box.left + box.width * across, y = box.top + box.height * down
    if (y < from || y > from + seen.height) continue
    points++
    const hit = document.elementFromPoint(x, y)
    if (!hit || hit === field || field.contains(hit) || hit.contains(field) || field.labels?.[0]?.contains(hit)) continue
    for (let element = hit; element; element = element.parentElement) {
      if (element.contains(field)) break
      if (/fixed|sticky/.test(getComputedStyle(element).position)) { covered++; bars.push(element.id || element.className || element.tagName); break }
    }
  }
  return { still: still >= 5, focused: document.activeElement === field, keyboard: innerHeight - seen.height, top: box.top - from, bottom: from + seen.height - box.bottom, height: box.height, tall: box.height > seen.height, points, covered, bar: String(bars[0] ?? '').slice(0, 40) }
})()`

/** `at` is what `lookAtField` said. */
export function judgeField(at) {
  if (!at.focused) return ['a touch on it does not focus it']
  if (at.keyboard < 100) return ['the keyboard did not open, so nothing was shown about it']
  if (!at.still) return ['the page never stopped moving, so nothing was shown about it']
  if (at.covered) return [`a fixed bar covers it (${at.bar})`]
  // Safari itself scrolls a tall box to its cursor, and can leave a few points of its edge out.
  const out = Math.max(0, -at.top) + Math.max(0, -at.bottom)
  if (!at.points || (!at.tall && out > at.height / 4)) return [`it is out of sight with the keyboard open (${Math.round(at.top)} points from the top of the view, ${Math.round(at.bottom)} from its bottom)`]
  return []
}

/** A "scrolled" bar is one that sticks only further down the page: there it is judged, and elsewhere it isn't missed. */
export const expectedNow = (state, now) => ({ ...state, ...Object.fromEntries(['top', 'bottom'].filter((edge) => state[edge] === 'scrolled').map((edge) => [edge, now[edge] > 0])) })

/** `stuck` holds the edges a bar was seen at. A "scrolled" one that never came would leave its edge unread and the page clear. */
export const neverStuck = (state, stuck) => ['top', 'bottom'].filter((edge) => state[edge] === 'scrolled' && !stuck.has(edge)).map((edge) => `the list says a bar sticks further down at the ${edge}, and none did, so nothing was read there`)

/** What the page itself says of its bars, against the list: `true`, `false` or "floating" at each edge. */
export function judgeBars(now, expected) {
  return ['top', 'bottom'].flatMap((edge) => {
    const gap = now.gaps[edge]
    if (!now[edge]) return expected[edge] === 'floating' ? [`no bar at the ${edge}`] : [] // `judge` says it for true
    if (expected[edge] === 'floating') return []
    if (gap > 1) return [`the ${edge} bar sits ${gap} points off the edge`]
    if (gap < -1) return [`the ${edge} bar runs ${-gap} points past the edge`]
    return expected[edge] ? [] : [`a bar at the ${edge} that the list does not name`]
  })
}

/**
 * `first` and `second` are the same screen in two colours. From well inside the page outwards the first row
 * clear of the marker is the bar's near edge; its depth in the page says where the strip starts.
 * `rows` counts the rows of strip read at each edge: 0 means the bar reaches it, null that none was read.
 */
export function judge(first, second, marker, bars, expected) {
  const { data, width, height, channels } = first
  const share = (y, test, from = 0, to = width) => {
    let hits = 0
    for (let x = from; x < to; x += 2) if (test((y * width + x) * channels)) hits++
    return hits / Math.ceil((to - from) / 2)
  }
  // 24: Adaptive Dark Mode draws 0,255,0 as 16,240,16.
  const isMarker = (at) => marker.every((value, c) => Math.abs(data[at + c] - value) <= 24)
  const isOpposite = (at) => marker.every((value, c) => Math.abs(second.data[at + c] - (255 - value)) <= 24)
  // The page is there when every channel moved the way the marker's did. A clock that ticks over or
  // a strip still settling into its own colour doesn't do that.
  const follows = (at) => marker.every((value, c) => (data[at + c] - second.data[at + c]) * Math.sign(value - 127.5) > 12)
  // At the bottom, where the page shows it reaches a side of the screen. Safari's glass
  // buttons never do, and their rims take on the colour of a see-through bar beside them.
  const side = Math.round(width * 0.02)
  const atASide = (y) => share(y, follows, 0, side) > 0.5 || share(y, follows, width - side) > 0.5
  const hue = (at) => Math.min(...marker.flatMap((value, c) => value > 127 ? [second.data[at + c]] : [])) - Math.max(...marker.flatMap((value, c) => value > 127 ? [] : [second.data[at + c]])) > 40
  const rows = { top: null, bottom: null }
  if (![expected.top, expected.bottom].includes(true)) return { problems: [], rows }
  // Both shots, or a repaint that came late would make every strip look still.
  // Three rows are tried: a gap between two parts of a page shows the body, which takes no colour.
  const lost = (y, test) => share(y, test) < 0.5 || share(y, test, 0, side) < 0.5
  const middle = [0.5, 0.4, 0.6].map((part) => Math.round(height * part)).find((y) => !lost(y, isMarker) && !lost(y, isOpposite))
  if (middle === undefined) return { problems: [LOST], rows }
  const problems = []
  for (const [edge, step] of [['top', -1], ['bottom', 1]]) {
    if (expected[edge] !== true) continue
    // Safari's own bars take up to 62 points at the top and about 120 at the bottom.
    const start = Math.round((bars[edge] + (edge === 'top' ? 70 : 140)) * bars.scale)
    let y = edge === 'top' ? Math.min(start, middle) : Math.max(height - 1 - start, middle)
    // What a site lays under its header can reach further in. Starting deeper only reads more rows.
    for (let i = 0; i < 60 * bars.scale && y !== middle && share(y, isMarker) <= 0.02; i++) y -= step
    if (share(y, isMarker) <= 0.02) { problems.push(`something near the ${edge} bar is not in the marker's colour, so its strip can't be judged`); continue }
    while (y >= 0 && y < height && share(y, isMarker) > 0.02) y += step
    if (!bars[edge] || y < 0 || y >= height) { problems.push(`no bar at the ${edge}`); continue }
    const near = y
    const last = edge === 'top' ? 0 : height - 1
    let showing = 0, alike = 0
    rows[edge] = 0
    // 4 points of slack, for a bar whose near edge fades.
    for (y = near + step * Math.round((bars[edge] + 4) * bars.scale); y >= 0 && y < height; y += step) {
      rows[edge]++
      if (share(y, follows) > 0.05 && (edge === 'top' || atASide(y))) showing++
      if (share(y, hue, 0, side) > 0.5) alike++
    }
    if (alike) problems.push(`the ${edge} strip has the marker's hue by itself, and the film can't tell them apart: give another --marker`)
    if (!rows[edge] && !(bars.inset?.[edge] > 0)) problems.push(`no strip could be read beyond the ${edge} bar: it is see-through, or its box is taller than it looks`)
    if (showing) problems.push(`the page shows in ${Math.ceil(showing / bars.scale)} points beyond the ${edge} bar`)
    // The bar's own box covers the inset, or all of it with no strip left, and may be see-through by
    // design: only the plain marker counts there.
    let bare = 0
    const own = rows[edge] ? Math.round((bars.inset?.[edge] ?? 0) * bars.scale) : Math.abs(near - last)
    for (let i = 0; i < own; i++) if (share(last - step * i, isMarker) > 0.05) bare++
    if (bare) problems.push(`the page shows in ${Math.ceil(bare / bars.scale)} points at the ${edge}, inside the bar's box`)
  }
  return { problems, rows }
}

/**
 * The first swipe, frame by frame, down the left side of the screen: a still is taken when Safari has
 * caught up, and a cover that lags shows the page for a few frames before that. `strip` is how many rows
 * of strip each edge has at its smallest. A shade over the page darkens the marker and keeps its hue.
 * The page is striped for the film, so each frame in which it moved can be told from the one before: a
 * busy Mac that dropped the swipe's frames has shown nothing.
 */
export function judgeFilm({ height, rows }, marker, strip, scale) {
  const [high, low] = [0, 1].map((side) => [0, 1, 2].filter((c) => (marker[c] > 127) === !side))
  const showing = (at) => Math.min(...high.map((c) => rows[at + c])) - Math.max(...low.map((c) => rows[at + c])) > 40
  const frames = Math.floor(rows.length / (height * 3))
  const seen = { top: { frames: 0, worst: 0 }, bottom: { frames: 0, worst: 0 } }
  let marked = 0, moving = 0
  const middle = Array.from({ length: Math.floor(height / 40) }, (_, i) => (Math.floor(height * 0.3) + i * 10) * 3)
  for (let frame = 0; frame < frames; frame++) {
    const from = frame * height * 3
    if (showing(from + (height >> 1) * 3)) marked++
    if (frame && middle.filter((at) => Math.abs(rows[from + at + high[0]] - rows[from + at + high[0] - height * 3]) > 30).length > middle.length / 20) moving++
    for (const edge of ['top', 'bottom']) {
      let hits = 0
      for (let i = 0; i < strip[edge]; i++) if (showing(from + (edge === 'top' ? i : height - 1 - i) * 3)) hits++
      if (hits) seen[edge].frames++
      seen[edge].worst = Math.max(seen[edge].worst, Math.ceil(hits / scale))
    }
  }
  if (marked < frames / 2) return { frames, moving, problems: [LOST] }
  if (moving < 30) return { frames, moving, problems: [`the page moved in ${moving} of the film's ${frames} frames, too few to show anything`] }
  return { frames, moving, problems: ['top', 'bottom'].filter((edge) => seen[edge].frames).map((edge) => `the page shows beyond the ${edge} bar in ${seen[edge].frames} of ${frames} frames, ${seen[edge].worst} points at worst`) }
}

/** The list of pages, or an error that names what is wrong with it. An edge left out would be skipped and still called clear. */
export function readStates(text, only) {
  const all = JSON.parse(text)
  if (!Array.isArray(all)) throw new Error('--states is a JSON list of pages')
  const states = all.filter(({ name }) => !only || only.includes(name))
  if (!states.length || (only && states.length !== only.length)) throw new Error(`--states and --only name ${states.length} pages`)
  if (new Set(states.map(({ name }) => name)).size !== states.length) throw new Error('two pages in --states share a name')
  for (const state of states) {
    if (!/^[\w.-]+$/.test(state.name ?? '') || !state.path?.startsWith('/')) throw new Error(`${state.name}: a name of letters, digits, dots and dashes, and a path from /`)
    for (const edge of ['top', 'bottom']) if (![true, false, 'floating', 'scrolled'].includes(state[edge])) throw new Error(`${state.name}: say top and bottom, true, false, "floating" or "scrolled"`)
    if (![undefined, true].includes(state.dialog)) throw new Error(`${state.name}: dialog is true or left out`)
    const extra = Object.keys(state).filter((key) => !['name', 'path', 'top', 'bottom', 'before', 'fields', 'except', 'dialog'].includes(key))
    if (state.fields !== undefined && !(Number.isInteger(state.fields) && state.fields > 0)) throw new Error(`${state.name}: fields is a number from 1`)
    if (extra.length) throw new Error(`${state.name}: unknown ${extra.join(', ')}`)
  }
  return states
}
