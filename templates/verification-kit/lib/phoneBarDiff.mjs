/**
 * Which lines of a change touch a phone's bars: a fixed or sticky box, a safe-area rule, the viewport
 * tag. `ios-safari-edges.mjs` prints a mark made from those lines and `check-phone-bars.mjs` makes the
 * same mark from the pull request, so a run on older code doesn't count for newer code.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'

const STYLES = /\.(css|scss|sass|less|pcss)$/i
const PAGES = /\.(html?|vue|svelte|astro|njk|hbs|ejs|php|j2|jinja2?)$/i
const CODE = /\.([cm]?[jt]sx?|py)$/i
/** Tests, documents and copies of the kit: a visitor's page is built from none of them. */
const ASIDE = /(^|\/)(tests?|__tests__|e2e|specs?|probes|fixtures|docs|verification-kit|node_modules|dist|\.claude|\.github)\/|\.(test|spec|probe)\.|\.d\.[cm]?ts$|\.min\./i

const DIRECT = [
  /position['"]?\s*:\s*['"]?\s*(-webkit-)?(fixed|sticky)\b/i,
  /safe-area-inset|viewport-fit|interactive-widget/i,
  /\bname\s*[=:]\s*\\?['"]?viewport\b/i,
]
const WORD = /(?:^|\s)(?:[\w[\]&:.-]+:)?!?(?:fixed|sticky)(?=\s|$)/
const COMPANION = /(?:^|\s)(?:[\w[\]&:.-]+:)?-?(?:top|bottom|left|right|inset|inset-x|inset-y|start|end|z)-[\w[]/

/** The lists of classes with `fixed` or `sticky` among them, not a sentence with the word in it. */
const classLists = (text) => [...text.matchAll(/(class(?:Name)?\s*[=:]\s*\{?\s*)?(["'`])((?:(?!\2)[^\n]|(?<=[^"'])\n(?=[^"'`]*`)){0,2000})\2/g)]
  .filter(([, attribute, , list]) => WORD.test(list) && (attribute || COMPANION.test(list))).map(([, , , list]) => list)

/** Comments blanked, line breaks kept, so a changed comment is no change and line numbers hold. */
const blank = (text) => text.replace(/[^\n]/g, ' ')
export function withoutComments(text, file) {
  let out = text
  if (!/\.(py|sass)$/i.test(file)) out = out.replace(/\/\*[\s\S]*?\*\//g, blank)
  if (PAGES.test(file)) out = out.replace(/<!--[\s\S]*?-->/g, blank)
  if (CODE.test(file)) out = out.replace(/^\s*(\/\/|#).*$/gm, blank)
  return out
}

/** Every rule in a stylesheet, or in a page's <style>: its selector, its lines, its own declarations. */
function rules(text, file) {
  let css = text
  if (PAGES.test(file)) {
    let at = 0
    css = ''
    for (const found of text.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)) {
      const start = found.index + found[0].indexOf('>') + 1
      css += blank(text.slice(at, start)) + found[1]
      at = start + found[1].length
    }
    css += blank(text.slice(at))
  }
  const done = [], open = []
  let line = 1, since = '', from = 1
  for (const char of css) {
    if (char === '{') { open.push({ selector: since.trim(), from, own: '' }); since = '' }
    else if (char === '}') {
      const rule = open.pop()
      if (rule) done.push({ ...rule, own: rule.own + since, to: line })
      since = ''
    } else if (char === ';') { if (open.length) open.at(-1).own += since + ';'; since = '' }
    else { if (!since.trim() && /\S/.test(char)) from = line; since += char }
    if (char === '\n') line++
  }
  return done
}
/** Cut at the commas between selectors, not at those inside `:is(…)`. */
const parts = (selector) => selector.replace(/\([^()]*(\([^()]*\)[^()]*)*\)/g, (inside) => inside.replaceAll(',', '\0')).split(',')
/** The class, id or element each selector in a list ends on: `.page .bar::before` is about `.bar`. */
const subjects = (selector) => selector.startsWith('@') ? [] : parts(selector)
  .flatMap((one) => one.trim().replace(/\s+(?=[^()]*\))/g, '').split(/[\s>+~]+/).at(-1).replace(/\[[^\]]*\]|::?(?!is|where)[\w-]+(\([^)]*\))?|:(is|where)(?=\()/g, '').match(/[.#]?[A-Za-z][\w-]*/g) ?? [])
  .filter((name) => !['html', 'body'].includes(name))

/**
 * A header often sits inside the box that is fixed, and no stylesheet says so. Safari reads its colour
 * all the same, so paint on something named like a page's bar counts wherever the site fixes a box.
 */
const NAMED = /^\.?((site|app|page|main|mobile|top|bottom)-)?(header|masthead|topbar|navbar|tab-?bar|nav|tabs|dock|chrome)$/i
const PAINT = /(?:^|[{;])\s*(background(-color|-image)?|(-webkit-)?backdrop-filter|opacity|filter|mix-blend-mode|(-webkit-)?mask(-image)?)\s*:/i
const isBar = ({ own }) => DIRECT[0].test(own)
/**
 * What the site calls its bars, from every file of one version: the subject of a rule that fixes a box,
 * and the classes beside `fixed` in a template. The header's colour is often set in a rule of its own,
 * in another file from the one that fixes it, and that colour is what Safari fills the strip with.
 */
export function barNames(texts) {
  const names = new Set()
  for (const [file, text] of texts) {
    const plain = withoutComments(text, file)
    if (!CODE.test(file)) for (const rule of rules(plain, file)) if (isBar(rule)) subjects(rule.selector).forEach((name) => names.add(name))
    if (!STYLES.test(file)) for (const list of classLists(plain)) for (const name of list.split(/[\s${}?:"']+/)) if (/^[a-z][\w-]*$/i.test(name)) names.add(`.${name}`)
  }
  return names
}

/** The line numbers of one version of a file that are about a bar. `changed` narrows the work to those. */
export function barLines(text, file, changed, names = barNames([[file, text]])) {
  const plain = withoutComments(text, file)
  const lines = plain.split('\n')
  const found = new Set()
  for (const n of changed) {
    const line = lines[n - 1] ?? ''
    if (line.trim() && (DIRECT.some((test) => test.test(line)) || (!STYLES.test(file) && classLists(line).length))) found.add(n)
  }
  if (!CODE.test(file)) {
    for (const rule of rules(plain, file)) {
      const about = subjects(rule.selector)
      const whole = isBar(rule) || about.some((name) => names.has(name))
      if (!whole && !(names.size && about.some((name) => NAMED.test(name)))) continue
      for (const n of changed) if (n >= rule.from && n <= rule.to && lines[n - 1]?.trim() && (whole || PAINT.test(lines[n - 1]))) found.add(n)
    }
  }
  return found
}

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] })

const read = (file) => !ASIDE.test(file) && (STYLES.test(file) || PAGES.test(file) || CODE.test(file))
/** `git grep` ends with 1 when nothing matches, which is an answer. */
function namesAt(cwd, commit) {
  let files = []
  try { files = git(cwd, 'grep', '-lIzE', 'fixed|sticky', commit).split('\0').filter(Boolean).map((found) => found.slice(commit.length + 1)) } catch (error) { if (error.status !== 1) throw error }
  return barNames(files.filter(read).map((file) => [file, git(cwd, 'show', `${commit}:${file}`)]))
}

/** The bar lines `head` has over its merge base with `base`, as { file, sign, text }. */
export function barChanges({ cwd = process.cwd(), base = 'origin/main', head = 'HEAD' } = {}) {
  const from = git(cwd, 'merge-base', base, head).trim()
  const files = git(cwd, 'diff', '--name-only', '--no-renames', '-z', from, head).split('\0')
    .filter((file) => file && read(file))
  if (!files.length) return []
  const names = { '-': namesAt(cwd, from), '+': namesAt(cwd, head) }
  const found = []
  for (const file of files) {
    const changed = { '-': [], '+': [] }
    let at = {}
    // The patch by itself: a file's own text may hold a line that looks like a hunk's head.
    for (const line of git(cwd, 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-all-space', '--unified=0', from, head, '--', `:(literal)${file}`).split('\n')) {
      const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
      if (hunk) at = { '-': Number(hunk[1]), '+': Number(hunk[2]) }
      else if (at[line[0]]) changed[line[0]].push(at[line[0]]++)
    }
    for (const [sign, commit] of [['-', from], ['+', head]]) {
      if (!changed[sign].length) continue
      const text = git(cwd, 'show', `${commit}:${file}`)
      const lines = text.split('\n')
      for (const n of [...barLines(text, file, changed[sign], names[sign])].sort((a, b) => a - b)) found.push({ file, sign, line: n, text: lines[n - 1].trim() })
    }
  }
  return found
}

export const mark = (changes) => changes.length
  ? createHash('sha256').update(changes.map(({ file, sign, text }) => `${file}\0${sign}\0${text}`).sort().join('\n')).digest('hex').slice(0, 12)
  : 'none'

/** For the last line of a run. A bar line not committed yet can't be marked: the pull request won't carry what was looked at. */
export function barStamp({ cwd = process.cwd(), base = 'origin/main' } = {}) {
  try {
    if (git(cwd, 'status', '--porcelain', '--untracked-files=no').trim()) return 'uncommitted'
    return mark(barChanges({ cwd, base }))
  } catch { return 'none' } // Not in the site's clone: a sweep of live sites has no change to mark.
}
