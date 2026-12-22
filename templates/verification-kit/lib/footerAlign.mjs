/**
 * Footer alignment: the pure half. Config validation, the expected-measurement
 * count and the verdict over measurements. No browser here, so the rules are
 * unit-tested without one (test/footerAlign.test.mjs).
 *
 * Why it exists (plan row 1.215): the AI Use item sat lower or larger than its
 * neighbours on 4thcltr.com, gorfed.net, MoonMan and anal0g.org inside 4 days.
 * The footer is hand-copied into nine sites and nothing measured it.
 */

export const DEFAULT_WIDTHS = [1440, 1024, 768, 414, 375, 320]

/** Bottom edges and flush-right edges may differ by this much (px). */
export const TOLERANCE = 1

/** Text boxes that overlap by more than this (px, both axes) collide. */
const OVERLAP = 0.5

/** Roles an item may carry. A row names both or neither: one of each (plan row 1.251). */
export const ROLES = ['ai-use', 'copyright']

/** What a copyright line says: the sign, the word or a year. A divider glyph ("/", "·") says none of them. */
const COPYRIGHT_TEXT = /©|\bcopyright\b|\b(?:19|20)\d{2}\b/i
export const isCopyrightText = (text) => typeof text === 'string' && COPYRIGHT_TEXT.test(text)

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * Throws a list of every problem with a config, so a typo is one error and not
 * a silent pass. Fails closed: an empty page or row list is an error.
 */
export function validateConfig(config) {
  const errors = []
  if (!isObject(config)) throw new Error('footer-align config must be a JSON object')
  // sameLine belongs on a row. Anywhere else it would validate clean and check nothing.
  if ('sameLine' in config) errors.push('sameLine belongs on a row, not on the config')
  // role belongs on an item, for the same reason.
  if ('role' in config) errors.push('role belongs on an item, not on the config')
  if (config.mode !== undefined && !['enforce', 'warn'].includes(config.mode)) {
    errors.push('mode must be "enforce" or "warn"')
  }
  if (config.mode === 'warn' && !/^\d+(\.\d+)*[a-z]?$/.test(String(config.planRow ?? ''))) {
    errors.push('mode "warn" needs planRow: the plan row id that fixes this site')
  }
  if (config.widths !== undefined && (!Array.isArray(config.widths) || config.widths.length === 0 ||
      !config.widths.every((w) => Number.isInteger(w) && w > 0))) {
    errors.push('widths must be a non-empty list of integers')
  }
  const hasRoot = typeof config.root === 'string' && config.root !== ''
  const hasBase = typeof config.baseUrl === 'string' && config.baseUrl !== ''
  if (hasRoot === hasBase) errors.push('set exactly one of root (a built directory) or baseUrl (a running preview)')
  if (!Array.isArray(config.pages) || config.pages.length === 0) {
    errors.push('pages must be a non-empty list')
  } else {
    config.pages.forEach((page, pi) => {
      const at = `pages[${pi}]`
      if (!isObject(page) || typeof page.path !== 'string' || !page.path.startsWith('/')) {
        errors.push(`${at}.path must be a string starting with /`)
        return
      }
      if ('sameLine' in page) errors.push(`${at}.sameLine belongs on a row, not on the page`)
      if ('role' in page) errors.push(`${at}.role belongs on an item, not on the page`)
      if (typeof page.footer !== 'string' || page.footer.trim() === '') errors.push(`${at}.footer is required: the selector of the footer that must contain every item`)
      if (!Array.isArray(page.rows) || page.rows.length === 0) errors.push(`${at}.rows must be a non-empty list`)
      const rows = Array.isArray(page.rows) ? page.rows : []
      const names = new Set()
      for (const [ri, row] of rows.entries()) {
        if (!isObject(row) || !Array.isArray(row.items) || row.items.length < 2) {
          errors.push(`${at}.rows[${ri}] needs at least 2 items: alignment compares them`)
          continue
        }
        for (const key of Object.keys(row)) {
          if (key !== 'sameLine' && key.toLowerCase().replace(/[-_]/g, '') === 'sameline') errors.push(`${at}.rows[${ri}].${key} is misspelt: the key is sameLine`)
        }
        if ('role' in row) errors.push(`${at}.rows[${ri}].role belongs on an item, not on the row`)
        if (row.sameLine !== undefined && typeof row.sameLine !== 'boolean') errors.push(`${at}.rows[${ri}].sameLine must be true or false`)
        for (const item of row.items) {
          if (isObject(item) && 'sameLine' in item) errors.push(`${at}.rows[${ri}] item ${item.name}: sameLine belongs on the row, not on an item`)
          if (!isObject(item) || typeof item.name !== 'string' || typeof item.selector !== 'string' || item.selector.trim() === '') {
            errors.push(`${at}.rows[${ri}] has an item without a name and a selector`)
          } else {
            for (const key of Object.keys(item)) {
              if (key !== 'role' && /^roles?$/i.test(key.replace(/[-_]/g, ''))) errors.push(`${at}.rows[${ri}] item ${item.name}: ${key} is misspelt: the key is role`)
            }
            if (item.role !== undefined && !ROLES.includes(item.role)) errors.push(`${at}.rows[${ri}] item ${item.name}: role must be one of ${ROLES.join(', ')}`)
            const key = `${row.name ?? ri}/${item.name}`
            if (names.has(key)) errors.push(`${at}: duplicate item ${key}`)
            names.add(key)
          }
        }
        // The baseline rule proves the AI Use item level only against a neighbour on its line, so the two
        // roles come as a pair. Half a pair, or two of one role, would leave the neighbour rule nothing to judge.
        const roles = row.items.map((item) => item?.role)
        for (const role of ROLES) {
          const other = ROLES.find((r) => r !== role)
          if (roles.includes(role) && !roles.includes(other)) errors.push(`${at}.rows[${ri}] has a role ${role} item and no role ${other} item: the baseline rule needs both on one line`)
          if (roles.filter((r) => r === role).length > 1) errors.push(`${at}.rows[${ri}] has more than one ${role} item`)
        }
      }
      if (page.flushRight !== undefined && !Array.isArray(page.flushRight)) errors.push(`${at}.flushRight must be a list`)
      for (const group of Array.isArray(page.flushRight) ? page.flushRight : []) {
        if (!isObject(group)) { errors.push(`${at}.flushRight has an entry that is not an object`); continue }
        if (!Array.isArray(group.items) || group.items.length < 2) errors.push(`${at}.flushRight group needs 2 or more items`)
        else for (const ref of group.items) if (!names.has(ref)) errors.push(`${at}.flushRight names ${ref}, which is not a "row/item" in this page`)
      }
    })
  }
  if (errors.length === 0) {
    const widths = config.widths ?? DEFAULT_WIDTHS
    for (const page of config.pages) {
      page.rows.forEach((row, ri) => {
        if (!widths.some((w) => row.items.filter((item) => itemApplies(item, w)).length >= 2)) {
          errors.push(`${page.path} row ${row.name ?? ri} never has 2 items on screen at any width, so it compares nothing`)
        }
        const pair = rolePair(row, ri)
        if (pair && !widths.some((w) => itemApplies(pair.aiUse, w) && itemApplies(pair.copyright, w))) {
          errors.push(`${page.path} row ${row.name ?? ri}: the ai-use and copyright items are never on screen at the same width, so the baseline rule compares nothing`)
        }
      })
    }
    if (errors.length === 0 && expectedMeasurements({ pages: config.pages, widths }) === 0) errors.push('the config implies 0 measurements')
  }
  if (errors.length > 0) throw new Error(`footer-align config: ${errors.join('; ')}`)
  return {
    mode: config.mode ?? 'enforce',
    planRow: config.planRow ?? null,
    widths: config.widths ?? DEFAULT_WIDTHS,
    root: config.root ?? null,
    baseUrl: config.baseUrl ?? null,
    pages: config.pages,
  }
}

const itemKey = (row, ri, item) => `${row.name ?? ri}/${item.name}`

/** The row's ai-use and copyright items with their keys, or null for a row that names no roles. */
function rolePair(row, ri) {
  const [aiUse, copyright] = ROLES.map((role) => row.items.find((item) => item.role === role))
  if (!aiUse || !copyright) return null
  return { aiUse, copyright, keys: [itemKey(row, ri, aiUse), itemKey(row, ri, copyright)] }
}

/** Whether an item is expected to be on screen at a width. */
export function itemApplies(item, width) {
  return (item.minWidth === undefined || width >= item.minWidth) && (item.maxWidth === undefined || width <= item.maxWidth)
}

/**
 * The executed floor: how many item measurements a complete run takes. A run
 * that took fewer fails, so a skipped width, page or selector cannot read green.
 */
export function expectedMeasurements(config) {
  let n = 0
  for (const page of config.pages) {
    for (const width of config.widths) {
      for (const row of page.rows) n += row.items.filter((item) => itemApplies(item, width)).length
    }
  }
  return n
}

/**
 * Measurements for one (page, width): { "row/item": m }, where m is
 * { matches, visible, text:{top,bottom,left,right}|null, content, fontSize, lineHeight }
 * and content is the text of every text node that starts on or crosses the measured line.
 * Returns { problems, measured, pairs }. pairs has one entry, { row, width, shared }, for each
 * row whose ai-use and copyright items were both measured here; neighbourProblems judges them.
 */
export function evaluate(page, width, measurements) {
  const problems = []
  const pairs = []
  let measured = 0
  const where = `${page.path} @${width}`
  const flag = (item, check, message) => problems.push({ page: page.path, width, item, check, message: `${where}: ${message}` })
  const rect = (m) => (m && m.matches > 0 && m.visible && m.text ? m.text : null)

  page.rows.forEach((row, ri) => {
    const present = []
    for (const item of row.items) {
      if (!itemApplies(item, width)) continue
      const key = itemKey(row, ri, item)
      const m = measurements[key]
      if (!m || m.matches !== 1) {
        flag(key, 'selector', `${key}: selector ${item.selector} matched ${m ? m.matches : 0} elements; it must match exactly 1`)
        continue
      }
      if (m.inFooter === false) {
        flag(key, 'selector', `${key}: ${item.selector} is not inside the footer ${page.footer}`)
        continue
      }
      if (!rect(m)) {
        flag(key, 'visible', `${key}: ${item.selector} has no visible text at this width (set minWidth or maxWidth on the item if it is meant to hide)`)
        continue
      }
      measured += 1
      present.push({ key, m })
      if (item.role === 'copyright' && !isCopyrightText(m.content)) {
        flag(key, 'copyright-text', `${key}: ${item.selector} has role copyright, but its text ${JSON.stringify(m.content ?? '')} has no copyright sign, no "copyright" and no year`)
      }
    }
    const lostFooter = present.find(({ m }) => m.container === 'missing')
    if (lostFooter) flag(row.name ?? String(ri), 'selector', `row ${row.name ?? ri}: the footer selector ${page.footer} matched nothing`)
    if (present.length < 2) return
    const sameFont = present.every(({ m }) => Math.abs(m.fontSize - present[0].m.fontSize) <= 0.01)
    if (!sameFont) flag(row.name ?? String(ri), 'font-size', `row ${row.name ?? ri}: font sizes differ: ${present.map(({ key, m }) => `${key} ${m.fontSize}px`).join(', ')}`)
    const sameLH = present.every(({ m }) => m.lineHeight === present[0].m.lineHeight)
    if (!sameLH) flag(row.name ?? String(ri), 'line-height', `row ${row.name ?? ri}: line heights differ: ${present.map(({ key, m }) => `${key} ${m.lineHeight}`).join(', ')}`)

    // Items that share a line are compared on that line. An item the row wrapped
    // onto its own line has no baseline to share, so it is not compared.
    for (let i = 0; i < present.length; i += 1) {
      for (let j = i + 1; j < present.length; j += 1) {
        const a = present[i]
        const b = present[j]
        const overlapY = Math.min(a.m.text.bottom, b.m.text.bottom) - Math.max(a.m.text.top, b.m.text.top)
        const overlapX = Math.min(a.m.text.right, b.m.text.right) - Math.max(a.m.text.left, b.m.text.left)
        if (overlapY > OVERLAP && overlapX > OVERLAP) flag(`${a.key}+${b.key}`, 'overlap', `${a.key} and ${b.key} overlap by ${overlapX.toFixed(1)}px`)
        // Same line: the text boxes share any height. A box dropped by a min-height shares only
        // part of it, and is still on the line.
        if (overlapY > OVERLAP) {
          const drop = Math.abs(a.m.text.bottom - b.m.text.bottom)
          if (drop > TOLERANCE) flag(`${a.key}+${b.key}`, 'baseline', `${a.key} and ${b.key} text bottoms differ by ${drop.toFixed(1)}px`)
        } else if (row.sameLine === true) {
          // A row that sets sameLine: true must keep its items on one line. Without it, an item
          // dropped clear of its neighbour's text height reads as wrapped and is not compared.
          flag(`${a.key}+${b.key}`, 'wrapped', `${a.key} and ${b.key} are not on one line (the row sets sameLine: true)`)
        }
      }
    }
    const [a, b] = (rolePair(row, ri)?.keys ?? []).map((key) => present.find((p) => p.key === key)?.m.text)
    if (a && b) pairs.push({ row: ri, width, shared: Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > OVERLAP })
    for (const { key, m } of present) {
      if (m.text.right > width + TOLERANCE || m.text.left < -TOLERANCE) flag(key, 'overflow', `${key} runs outside the viewport (${m.text.left.toFixed(1)} to ${m.text.right.toFixed(1)})`)
      if (m.container && m.container !== 'missing' && (m.text.right > m.container.right + TOLERANCE || m.text.left < m.container.left - TOLERANCE)) {
        flag(key, 'overflow', `${key} overflows its footer (${m.text.left.toFixed(1)} to ${m.text.right.toFixed(1)} against ${m.container.left.toFixed(1)} to ${m.container.right.toFixed(1)})`)
      }
    }
  })

  for (const group of page.flushRight ?? []) {
    if (group.minWidth !== undefined && width < group.minWidth) continue
    const edges = group.items.map((ref) => ({ ref, m: measurements[ref] })).filter(({ m }) => rect(m))
    if (edges.length < 2) continue
    const rights = edges.map(({ m }) => m.text.right)
    if (Math.max(...rights) - Math.min(...rights) > TOLERANCE) {
      flag(group.items.join(','), 'flush-right', `flush-right items differ: ${edges.map(({ ref, m }) => `${ref} ${m.text.right.toFixed(1)}`).join(', ')}`)
    }
  }
  return { problems, measured, pairs }
}

/**
 * The verdict over a whole run: every row that names the roles must have had its ai-use and copyright
 * items on one line at some width. It walks the config, not the measurements, so a pair that was never
 * measured together fails as well. pairs is every evaluate() pair with its page's index: { page, row, width, shared }.
 */
export function neighbourProblems(config, pairs) {
  const problems = []
  config.pages.forEach((page, pi) => page.rows.forEach((row, ri) => {
    const pair = rolePair(row, ri)
    if (!pair) return
    const seen = pairs.filter((p) => p.page === pi && p.row === ri)
    if (seen.some((p) => p.shared === true)) return
    const why = seen.length === 0 ? 'were never measured at the same width' : 'never share a line at any width'
    problems.push({ page: page.path, width: 0, item: pair.keys.join('+'), items: pair.keys, check: 'neighbour', message: `${page.path} row ${row.name ?? ri}: the ai-use and copyright items ${why}, so the baseline rule never compared them` })
  }))
  return problems
}
