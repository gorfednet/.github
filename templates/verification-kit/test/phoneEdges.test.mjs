import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { throughProxy, withAgent } from '../lib/iosSafariDevice.mjs'
import { expectedNow, FIELDS, HAS_COVER, judge as judged, judgeBars, judgeField, judgeFilm, lookAtField, LOST, mark, neverStuck, readStates } from '../lib/phoneEdges.mjs'
import { isLoopback, mayAsk, notPublic, proveResolver, upstream } from '../lib/publicUpstream.mjs'

const BIN = fileURLToPath(new URL('../bin/ios-safari-edges.mjs', import.meta.url))

/** A screen 40 wide and 200 tall: strip, header (20 to 40), page, bar (160 to 180), strip. */
function screen(marker, strip, header = [10, 10, 10]) {
  const data = new Uint8Array(40 * 200 * 3)
  for (let y = 0; y < 200; y++) {
    const colour = y < 20 || y >= 180 ? strip : y < 40 || y >= 160 ? header : marker
    for (let x = 0; x < 40; x++) data.set(colour, (y * 40 + x) * 3)
  }
  return { data, width: 40, height: 200, channels: 3 }
}
const PINK = [255, 0, 255]
const GREEN = [0, 255, 0]
const DARK = [10, 10, 10]
const bars = { top: 20, bottom: 20, scale: 1 }
const both = { top: true, bottom: true }
const judge = (...of) => judged(...of).problems

test('judge: passes strips that stay one colour, under a header that lets the page through', () => {
  assert.deepEqual(judge(screen(PINK, DARK, [80, 9, 80]), screen(GREEN, DARK, [9, 80, 9]), PINK, bars, both), [])
})
test('judge: passes a strip that changed by itself between the two shots', () => {
  assert.deepEqual(judge(screen(PINK, [0, 0, 0]), screen(GREEN, [0, 17, 0]), PINK, bars, both), [])
  assert.deepEqual(judge(screen(PINK, [230, 230, 230]), screen(GREEN, [20, 20, 20]), PINK, bars, both), [])
})
test('judge: fails strips that show the page, plainly or faintly', () => {
  assert.equal(judge(screen(PINK, PINK), screen(GREEN, GREEN), PINK, bars, both).length, 2)
  assert.equal(judge(screen(PINK, [40, 10, 40]), screen(GREEN, [10, 40, 10]), PINK, bars, both).length, 2)
})
test("judge: passes the rim of a browser button, and fails one row of page across the strip", () => {
  const withRow = (marker, from, to) => {
    const shot = screen(marker, DARK)
    for (let x = from; x < to; x++) shot.data.set(marker, (5 * 40 + x) * 3)
    return shot
  }
  assert.deepEqual(judge(withRow(PINK, 8, 32), withRow(GREEN, 8, 32), PINK, bars, { top: false, bottom: true }), [])
  assert.equal(judge(withRow(PINK, 8, 32), withRow(GREEN, 8, 32), PINK, bars, both).length, 1, 'a card narrower than the screen, behind the clock')
  assert.deepEqual(judge(withRow(PINK, 0, 40), withRow(GREEN, 0, 40), PINK, bars, both), ['the page shows in 1 points beyond the top bar'])
})
test('judge: fails a page with no bar where one is expected, and a marker missing from either shot', () => {
  assert.deepEqual(judge(screen(PINK, DARK), screen(GREEN, DARK), PINK, { ...bars, bottom: 0 }, both), ['no bar at the bottom'])
  assert.deepEqual(judge(screen([9, 9, 9], PINK), screen([9, 9, 9], GREEN), PINK, bars, both), [LOST])
  assert.deepEqual(judge(screen(PINK, PINK), screen(PINK, PINK), PINK, bars, both), [LOST])
  const narrow = (marker) => {
    const shot = screen(marker, DARK)
    for (let y = 40; y < 160; y++) for (let x = 0; x < 6; x++) shot.data.set(DARK, (y * 40 + x) * 3)
    return shot
  }
  assert.deepEqual(judge(narrow(PINK), narrow(GREEN), PINK, bars, both), [LOST])
})
test('judge: a gap between two parts of the page is not a lost marker', () => {
  const gap = (marker) => {
    const shot = screen(marker, DARK)
    for (let y = 98; y < 104; y++) for (let x = 0; x < 40; x++) shot.data.set(DARK, (y * 40 + x) * 3)
    return shot
  }
  assert.deepEqual(judge(gap(PINK), gap(GREEN), PINK, bars, { top: true, bottom: false }), [])
})
test('judge: counts the rows it read, and reads the inset where a bar reaches the edge', () => {
  assert.deepEqual(judged(screen(PINK, DARK), screen(GREEN, DARK), PINK, bars, both).rows, { top: 16, bottom: 16 })
  const app = { top: 40, bottom: 40, scale: 1, inset: { top: 20, bottom: 20 } }
  assert.deepEqual(judged(screen(PINK, DARK), screen(GREEN, DARK), PINK, app, both), { problems: [], rows: { top: 0, bottom: 0 } })
  assert.deepEqual(judge(screen(PINK, PINK), screen(GREEN, GREEN), PINK, app, both), [
    "the page shows in 20 points at the top, inside the bar's box", "the page shows in 20 points at the bottom, inside the bar's box",
  ])
  // No inset and no strip: a see-through header, or a box taller than it looks. Nothing was read.
  for (const colour of [PINK, DARK]) assert.match(judge(screen(PINK, colour), screen(GREEN, colour === PINK ? GREEN : DARK), PINK, { ...app, inset: { top: 0, bottom: 0 } }, both)[0], /no strip could be read beyond the top bar/)
})
test('judge: leaves a floating bar and an edge with no bar alone', () => {
  assert.deepEqual(judge(screen(PINK, PINK), screen(GREEN, GREEN), PINK, bars, { top: 'floating', bottom: false }), [])
  assert.deepEqual(judge(screen(DARK, DARK), screen(DARK, DARK), PINK, bars, { top: false, bottom: false }), [])
})

const page = { top: 56, bottom: 62, gaps: { top: 0, bottom: 0 } }
test('judgeBars: a bar off its edge, past it, or not on the list is a finding', () => {
  assert.deepEqual(judgeBars(page, both), [])
  assert.deepEqual(judgeBars({ ...page, gaps: { top: 13, bottom: 0.5 } }, both), ['the top bar sits 13 points off the edge'])
  assert.deepEqual(judgeBars({ ...page, gaps: { top: -9, bottom: 0 } }, both), ['the top bar runs 9 points past the edge'])
  assert.deepEqual(judgeBars(page, { top: true, bottom: false }), ['a bar at the bottom that the list does not name'])
  assert.deepEqual(judgeBars({ ...page, gaps: { top: 13, bottom: 0 } }, { top: 'floating', bottom: true }), [])
  assert.deepEqual(judgeBars({ ...page, top: 0 }, { top: 'floating', bottom: true }), ['no bar at the top'])
  assert.deepEqual(judgeBars({ ...page, top: 0, bottom: 0 }, { top: false, bottom: false }), [])
})

test('expectedNow: a bar that sticks further down is judged where it is, and not missed where it is not', () => {
  const list = { top: 'scrolled', bottom: true }
  assert.deepEqual(expectedNow(list, { top: 17, bottom: 65 }), { top: true, bottom: true })
  assert.deepEqual(expectedNow(list, { top: 0, bottom: 0 }), { top: false, bottom: true })
  assert.deepEqual(expectedNow({ top: 'floating', bottom: false }, page), { top: 'floating', bottom: false })
})

const field = { still: true, focused: true, keyboard: 300, top: 100, bottom: 80, tall: false, points: 9, covered: 0, height: 50, bar: '' }
test('judgeField: passes one in sight, and fails one covered, out of sight, or never really opened', () => {
  assert.deepEqual(judgeField(field), [])
  assert.deepEqual(judgeField({ ...field, covered: 3, bar: 'tabs' }), ['a fixed bar covers it (tabs)'])
  assert.deepEqual(judgeField({ ...field, bottom: -20 }), ['it is out of sight with the keyboard open (100 points from the top of the view, -20 from its bottom)'])
  assert.deepEqual(judgeField({ ...field, top: -4 }), [])
  assert.match(judgeField({ ...field, still: false, covered: 3 })[0], /never stopped moving/)
  assert.deepEqual(judgeField({ ...field, bottom: -200, tall: true }), [])
  assert.match(judgeField({ ...field, points: 0, tall: true })[0], /out of sight/)
  assert.match(judgeField({ ...field, keyboard: 0 })[0], /keyboard did not open/)
  assert.match(judgeField({ ...field, focused: false })[0], /does not focus/)
})
test('neverStuck: a bar that should stick further down and never did is a finding', () => {
  assert.match(neverStuck({ top: 'scrolled', bottom: true }, new Set(['bottom']))[0], /sticks further down at the top, and none did/)
  assert.deepEqual(neverStuck({ top: 'scrolled', bottom: true }, new Set(['top'])), [])
})
test('lookAtField: reads a field in sight as in sight when Safari counts the keyboard twice, and one above the view as out of it', async () => {
  // What iOS 27.3 said on a page the keyboard had scrolled, its field in plain sight.
  const look = async (top, pageTop) => {
    const field = { getBoundingClientRect: () => ({ top, bottom: top + 48, left: 10, width: 300, height: 48 }), contains: () => false }
    const window = { __edgeFields: [field] }, document = { activeElement: field, elementFromPoint: () => field }
    return judgeField(await new Function('window', 'document', 'visualViewport', 'scrollY', 'innerHeight', 'setTimeout', `return ${lookAtField(0)}`)(window, document, { offsetTop: 207.66, pageTop, height: 384 }, 1150, 714, setImmediate))
  }
  assert.deepEqual(await look(166, 1149.66), [])
  assert.match((await look(166, 1450))[0], /out of sight/)
})

/** A film of the screen above, one colour of strip to a frame. */
function film(strips, page = PINK, still = false) {
  const striped = page.map((value) => value * 0.75)
  const frames = strips.map((strip, frame) => Buffer.concat(Array.from({ length: 200 }, (_, y) => Buffer.from(y < 20 || y >= 180 ? strip : y < 40 || y >= 160 ? DARK : (y + (still ? 0 : frame * 10)) % 20 < 10 ? page : striped))))
  return { height: 200, rows: Buffer.concat(frames) }
}
const many = (colour, n) => Array(n).fill(colour)
const strip = { top: 16, bottom: 16 }
test('judgeFilm: fails four frames of page in a hundred, plain or under a shade, and passes none', () => {
  assert.deepEqual(judgeFilm(film(many(DARK, 100)), PINK, strip, 1), { frames: 100, moving: 99, problems: [] })
  for (const shown of [PINK, [100, 0, 100]]) assert.deepEqual(judgeFilm(film([...many(DARK, 40), ...many(shown, 4), ...many(DARK, 56)]), PINK, strip, 1).problems, [
    'the page shows beyond the top bar in 4 of 100 frames, 16 points at worst', 'the page shows beyond the bottom bar in 4 of 100 frames, 16 points at worst',
  ])
  assert.deepEqual(judgeFilm(film(many([200, 180, 200], 100)), PINK, strip, 1).problems, [])
  assert.deepEqual(judgeFilm(film(many(PINK, 100)), PINK, { top: 0, bottom: 0 }, 1).problems, [])
})
test('judgeFilm: sees a page move under a marker with no red in it', () => {
  assert.deepEqual(judgeFilm(film(many(DARK, 100), GREEN), GREEN, strip, 1), { frames: 100, moving: 99, problems: [] })
})
test('judgeFilm: a film whose frames were dropped, or that never shows the page, is a finding', () => {
  assert.match(judgeFilm(film(many(DARK, 30)), PINK, strip, 1).problems[0], /moved in 29 of the film's 30 frames, too few/)
  assert.match(judgeFilm(film(many(DARK, 100), PINK, true), PINK, strip, 1).problems[0], /moved in 0 of/)
  assert.deepEqual(judgeFilm(film(many(DARK, 100), DARK), PINK, strip, 1).problems, [LOST])
})
test('mark: is a script a page can run, with and without something to leave out', () => {
  for (const except of [undefined, '.cover, [data-x="a"]']) assert.doesNotThrow(() => new Function(`return ${mark(except)}`))
})
test('FIELDS: leaves out what is behind an open dialog or panel', () => {
  const field = (name) => ({ name, type: 'text', checkVisibility: () => true, getBoundingClientRect: () => ({ width: 200 }) })
  const dialog = { checkVisibility: () => true, querySelectorAll: () => [field('inside')] }
  const panel = (height, parentElement = null) => ({ position: 'fixed', parentElement, getBoundingClientRect: () => ({ height }), querySelectorAll: () => [field('in the panel')] })
  const ask = (script, open, over = null) => new Function('window', 'document', 'innerWidth', 'innerHeight', 'getComputedStyle', `return ${script}`)({},
    { querySelectorAll: (of) => of.includes('dialog') ? open : [field('behind')], elementFromPoint: () => over }, 402, 714, (element) => element)
  assert.deepEqual([ask(FIELDS, [dialog]), ask(HAS_COVER, [dialog])], [['inside'], true])
  assert.deepEqual([ask(FIELDS, [{ ...dialog, checkVisibility: () => false }]), ask(HAS_COVER, [])], [['behind'], false])
  assert.deepEqual([ask(FIELDS, [], panel(391)), ask(HAS_COVER, [], { ...panel(20), position: 'static', parentElement: panel(391) })], [['in the panel'], true])
  assert.deepEqual([ask(FIELDS, [], panel(60)), ask(HAS_COVER, [], panel(60))], [['behind'], false], 'a small fixed box covers nothing')
})

const home = { name: 'home', path: '/', top: true, bottom: false }
test('readStates: refuses a list that would skip something and still be called clear', () => {
  const read = (...states) => readStates(JSON.stringify(states))
  assert.equal(read(home).length, 1)
  assert.throws(() => read(), /name 0 pages/)
  assert.throws(() => readStates(JSON.stringify([home]), ['home', 'about']), /name 1 pages/)
  assert.throws(() => read(home, home), /share a name/)
  assert.throws(() => read({ ...home, bottom: undefined }), /say top and bottom/)
  assert.throws(() => read({ ...home, top: 'true' }), /say top and bottom/)
  assert.throws(() => read({ ...home, botom: true }), /unknown botom/)
  assert.equal(read({ ...home, top: 'scrolled', dialog: true }).length, 1)
  assert.throws(() => read({ ...home, dialog: false }), /dialog is true or left out/)
  assert.throws(() => read({ ...home, fields: 0 }), /a number from 1/)
  assert.throws(() => read({ ...home, path: 'about' }), /a path from \//)
})

test('proveResolver: stops on a name that is filtered, missing or never asked', async () => {
  const names = ['a.example', 'b.example']
  assert.equal(await proveResolver(async () => ['34.120.250.1'], names), 2)
  await assert.rejects(proveResolver(async (host) => host === 'b.example' ? ['0.0.0.0'] : ['34.120.250.1'], names), /nothing was loaded \(b\.example: 0\.0\.0\.0\)/)
  await assert.rejects(proveResolver(async () => { throw new Error('ENOTFOUND') }, names), /no answer/)
  await assert.rejects(proveResolver(async () => ['34.120.250.1'], []), /unproven/)
})
test('notPublic: private, shared and unspecified addresses, and nothing that only looks like one', () => {
  // First two octets of each reserved range, its last and the first past it. No host is meant by any of them.
  const at = (a, b) => `${a}.${b}.0.1`
  for (const [a, b] of [[0, 0], [10, 0], [10, 255], [127, 0], [192, 168], [172, 16], [172, 31], [169, 254], [100, 64], [100, 127], [224, 0]]) assert.equal(notPublic(at(a, b)), true, at(a, b))
  for (const [a, b] of [[9, 255], [11, 0], [172, 15], [172, 32], [100, 63], [100, 128], [192, 167], [192, 169], [34, 120]]) assert.equal(notPublic(at(a, b)), false, at(a, b))
  for (const address of ['::', '::1', 'nope', '']) assert.equal(notPublic(address), true, address)
  assert.equal(isLoopback('http://127.0.0.1:4193'), true)
  assert.equal(isLoopback('https://127.0.0.1.example.com'), false)
})
test('mayAsk: the site itself and public hosts, never another door on this machine or its network', async () => {
  // Built from numbers: no address here is meant to be anyone's.
  const inside = `https://${[10, 0, 0, 1].join('.')}/admin`, site = 'http://127.0.0.1:4193'
  assert.deepEqual([`${site}/a`, 'https://cdn.example/a.js'].map((url) => mayAsk(url, site)), [true, true])
  for (const url of [inside, 'http://127.0.0.1:3000/', 'https://localhost/', 'https://a.localhost/', 'http://[::1]/', 'http://2130706433/']) assert.equal(mayAsk(url, site), false, url)
  assert.equal(mayAsk(`${site}/a`, 'https://site.example'), false)
  await assert.rejects(upstream(site)(inside), /not a public host/)
})
test('throughProxy: sends other hosts through the proxy, the site itself to its own path, and leaves links to read alone', () => {
  assert.equal(throughProxy('<script async src="https://cdn.example/a.js?x=1"></script>', 'site.example'), '<script async src="/__bars/out/cdn.example/a.js?x=1"></script>')
  assert.equal(throughProxy('<link rel="stylesheet" href="https://site.example/a.css">', 'site.example'), '<link rel="stylesheet" href="/a.css">')
  assert.equal(throughProxy('<a href="https://other.example/">x</a><img src="/a.png">', 'site.example'), '<a href="https://other.example/">x</a><img src="/a.png">')
})

test('withAgent: goes into the head, never a header, and first where there is no head', () => {
  assert.match(withAgent('<!doctype html><html><head lang="x"><title>'), /<head lang="x"><script>/)
  assert.match(withAgent('<!doctype html><title>a</title><header>b</header>'), /^<!doctype html><script>[^]*<header>b/)
})
test('judge: starts past what a site lays under its header', () => {
  const covered = (marker, from, to) => {
    const shot = screen(marker, marker)
    for (let y = from; y < to; y++) for (let x = 0; x < 40; x++) shot.data.set(DARK, (y * 40 + x) * 3)
    return shot
  }
  const top = { top: true, bottom: false }, small = { ...bars, top: 5 }
  assert.deepEqual(judge(covered(PINK, 20, 85), covered(GREEN, 20, 85), PINK, small, top), ['the page shows in 20 points beyond the top bar'])
})
test('judge: a strip of the marker\'s own hue asks for another marker', () => {
  const violet = [124, 58, 237]
  assert.match(judge(screen(PINK, violet), screen(GREEN, violet), PINK, bars, both)[0], /give another --marker/)
})

test('ios-safari-edges: ends red, opening no simulator, when the list is wrong or nothing answers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'edges-'))
  try {
    const said = (state) => {
      writeFileSync(join(dir, 'states.json'), JSON.stringify([state]))
      return spawnSync(process.execPath, [BIN, '--address', 'http://127.0.0.1:9', '--states', join(dir, 'states.json'), '--udid', 'none', '--out', join(dir, 'out')], { encoding: 'utf8', timeout: 10_000 })
    }
    const wrong = said({ name: 'home', path: '/', top: true })
    assert.equal(wrong.status, 1)
    assert.match(wrong.stderr, /home: say top and bottom/)
    const silent = said(home)
    assert.equal(silent.status, 1)
    assert.match(silent.stderr, /does not answer/)
  } finally { rmSync(dir, { recursive: true }) }
})
