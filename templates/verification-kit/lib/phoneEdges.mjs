/**
 * What `bin/ios-safari-edges.mjs` asks of a page and how it judges the screen. No simulator in here,
 * so all of it is tested on made-up screens.
 */
export const LOST = 'the marker is not on the page: raise --z'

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
    for (let out = 1; out < 100; out += 3) {
      for (const hit of document.elementsFromPoint(innerWidth / 2, edge === 'top' ? out : innerHeight - out)) {
        const element = held(hit)
        if (!element) continue
        const box = element.getBoundingClientRect(), style = getComputedStyle(element)
        if (box.height >= innerHeight / 2 || box.width <= innerWidth / 2) continue
        const gap = edge === 'top' ? box.top : innerHeight - box.bottom
        // A sticky box still travelling with the page is not a bar yet.
        if (style.position === 'sticky' && !(Math.abs(gap - parseFloat(style[edge])) < 1)) continue
        return { depth: edge === 'top' ? box.bottom : innerHeight - box.top, gap: Math.round(gap * 10) / 10 }
      }
    }
    return { depth: 0, gap: 0 }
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
  return { locked, y: scrollY, height: innerHeight, scale: devicePixelRatio, top: top.depth, bottom: bottom.depth, gaps: { top: top.gap, bottom: bottom.gap }, inset }
})()`

/** In the page, scrolled to its end: points between the last thing on it and the bottom bar (or the edge). */
export const END = `(async () => {
  scrollTo({ top: 1e7, behavior: 'instant' })
  await new Promise((done) => setTimeout(done, 700))
  const look = ${LOOK}
  const inBar = (element) => { for (; element; element = element.parentElement) if (/fixed|sticky/.test(getComputedStyle(element).position)) return true }
  let last = -Infinity
  const take = (element, boxes) => {
    if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || inBar(element)) return
    for (let box = element; box && box !== document.body; box = box.parentElement) {
      const { width, height } = box.getBoundingClientRect()
      if ((width <= 1 || height <= 1) && getComputedStyle(box).overflow !== 'visible') return
    }
    for (const box of boxes) if (box.width > 1 && box.height > 1 && box.right > 0 && box.left < innerWidth) last = Math.max(last, box.bottom)
  }
  const words = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  while (words.nextNode()) {
    if (!words.currentNode.data.trim() || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(words.currentNode.parentElement.tagName)) continue
    const range = document.createRange()
    range.selectNodeContents(words.currentNode)
    take(words.currentNode.parentElement, range.getClientRects())
  }
  for (const element of document.querySelectorAll('img,svg,video,canvas,button,input,textarea')) take(element, [element.getBoundingClientRect()])
  return { gap: Math.round(innerHeight - look.bottom - last), atEnd: innerHeight + scrollY >= document.documentElement.scrollHeight - 2 }
})()`

/** In the page: the text fields a visitor can reach on it as it stands, by their place in the list. */
export const FIELDS = `(() => {
  window.__edgeFields = [...document.querySelectorAll('input,textarea')].filter((field) =>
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
  // Safari slides the page and the part of it in view, each in its own time: both have to have stopped.
  const place = () => [field.getBoundingClientRect().top, seen.offsetTop, seen.height, scrollY].map(Math.round).join()
  let last, still = 0
  for (let i = 0; i < 40 && still < 5; i++) {
    const now = place()
    still = now === last ? still + 1 : 0
    last = now
    await new Promise((done) => setTimeout(done, 200))
  }
  const box = field.getBoundingClientRect()
  const bars = []
  let points = 0, covered = 0
  for (const down of [0.1, 0.5, 0.9]) for (const across of [0.1, 0.5, 0.9]) {
    const x = box.left + box.width * across, y = box.top + box.height * down
    if (y < seen.offsetTop || y > seen.offsetTop + seen.height) continue
    points++
    const hit = document.elementFromPoint(x, y)
    if (!hit || hit === field || field.contains(hit) || hit.contains(field) || field.labels?.[0]?.contains(hit)) continue
    for (let element = hit; element; element = element.parentElement) {
      if (element.contains(field)) break
      if (/fixed|sticky/.test(getComputedStyle(element).position)) { covered++; bars.push(element.id || element.className || element.tagName); break }
    }
  }
  return { still: still >= 5, focused: document.activeElement === field, keyboard: innerHeight - seen.height, top: box.top - seen.offsetTop, bottom: seen.offsetTop + seen.height - box.bottom, tall: box.height > seen.height, points, covered, bar: String(bars[0] ?? '').slice(0, 40) }
})()`

/** `at` is what `lookAtField` said. */
export function judgeField(at) {
  if (!at.focused) return ['a touch on it does not focus it']
  if (at.keyboard < 100) return ['the keyboard did not open, so nothing was shown about it']
  if (!at.still) return ['the page never stopped moving, so nothing was shown about it']
  if (at.covered) return [`a fixed bar covers it (${at.bar})`]
  if (!at.points || (!at.tall && (at.top < -1 || at.bottom < -1))) return [`it is out of sight with the keyboard open (${Math.round(at.top)} points from the top of the view, ${Math.round(at.bottom)} from its bottom)`]
  return []
}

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
 * `first` and `second` are the same screen over two markers. From the middle outwards the first row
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
  const isMarker = (at) => marker.every((value, c) => Math.abs(data[at + c] - value) <= 12)
  const isOpposite = (at) => marker.every((value, c) => Math.abs(second.data[at + c] - (255 - value)) <= 12)
  // The page is there when every channel moved the way the marker's did. A clock that ticks over or
  // a strip still settling into its own colour doesn't do that.
  const follows = (at) => marker.every((value, c) => (data[at + c] - second.data[at + c]) * Math.sign(value - 127.5) > 12)
  // The marker spans the page, so where the page shows it reaches a side of the screen. Safari's glass
  // buttons never do, and their rims take on the colour of a see-through bar beside them.
  const side = Math.round(width * 0.02)
  const atASide = (y) => share(y, follows, 0, side) > 0.5 || share(y, follows, width - side) > 0.5
  const middle = Math.round(height / 2)
  const rows = { top: null, bottom: null }
  // Both shots, or a repaint that came late would make every strip look still.
  if (share(middle, isMarker) < 0.5 || share(middle, isOpposite) < 0.5) return { problems: [LOST], rows }
  const problems = []
  for (const [edge, step] of [['top', -1], ['bottom', 1]]) {
    if (expected[edge] !== true) continue
    let y = middle
    while (y >= 0 && y < height && share(y, isMarker) > 0.02) y += step
    if (!bars[edge] || y < 0 || y >= height) { problems.push(`no bar at the ${edge}`); continue }
    const near = y
    const last = edge === 'top' ? 0 : height - 1
    let showing = 0
    rows[edge] = 0
    // 4 points of slack, for a bar whose near edge fades.
    for (y = near + step * Math.round((bars[edge] + 4) * bars.scale); y >= 0 && y < height; y += step) {
      rows[edge]++
      if (share(y, follows) > 0.05 && atASide(y)) showing++
    }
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

/** The colours down the left side of the screen in the 40 points at each edge, row by row. */
export function strips({ data, width, height, channels }, scale) {
  const rows = Math.round(40 * scale)
  const column = (from) => Array.from({ length: rows }, (_, i) => {
    const at = ((from + i) * width + Math.round(4 * scale)) * channels
    return [data[at], data[at + 1], data[at + 2]]
  })
  return { top: column(0), bottom: column(height - rows) }
}
export const apart = (a, b) => Math.max(...a.map((value, c) => Math.abs(value - b[c])))

/**
 * Safari reads a bar's colour when it chooses to, not whenever the page changes, so a bar it can see
 * through can keep the strip of the page before. `fresh` is the page opened by its address, `swapped`
 * the same page reached from another without a load.
 */
export function stale(fresh, swapped, expected) {
  return ['top', 'bottom'].filter((edge) => expected[edge] === true).flatMap((edge) => {
    const rows = fresh[edge].filter((colour, i) => apart(colour, swapped[edge][i]) > 12).length
    return rows > fresh[edge].length * 0.05 ? [`the ${edge} strip keeps another page's colour in ${rows} rows of pixels`] : []
  })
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
    for (const edge of ['top', 'bottom']) if (![true, false, 'floating'].includes(state[edge])) throw new Error(`${state.name}: say top and bottom, true, false or "floating"`)
    const extra = Object.keys(state).filter((key) => !['name', 'path', 'top', 'bottom', 'before', 'fields'].includes(key))
    if (state.fields !== undefined && !(Number.isInteger(state.fields) && state.fields > 0)) throw new Error(`${state.name}: fields is a number from 1`)
    if (extra.length) throw new Error(`${state.name}: unknown ${extra.join(', ')}`)
  }
  return states
}

/** The last line of a run, which a pull request carries and `check-phone-bars.mjs` reads. */
const STAMP = /^[\s>`*-]*ios-safari-edges v1: (\d+) of (\d+) screens clear, (\d+) of (\d+) fields clear, (\d+) pages?, .+, bars ([0-9a-f]{12}|none|uncommitted)[\s`]*$/gm
export const stamp = ({ clear, screens, fieldsClear, fields, pages, model, address, at, bars }) =>
  `ios-safari-edges v1: ${clear} of ${screens} screens clear, ${fieldsClear} of ${fields} fields clear, ${pages} page${pages === 1 ? '' : 's'}, ${model}, ${address}, ${at}, bars ${bars}`
export const readStamps = (body) => [...body.replaceAll('\r', '').matchAll(STAMP)].map((found) => {
  const [clear, screens, fieldsClear, fields, pages] = found.slice(1, 6).map(Number)
  return { passed: screens > 0 && pages > 0 && clear === screens && fieldsClear === fields, bars: found[6] }
})
