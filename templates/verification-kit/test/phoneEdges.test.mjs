import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { crc32, deflateSync } from 'node:zlib'
import { throughProxy } from '../lib/iosSafariDevice.mjs'
import { judge as judged, judgeBars, judgeField, LOST, readStamps, readStates, stale, stamp, strips } from '../lib/phoneEdges.mjs'
import { pngPixels } from '../lib/pngPixels.mjs'
import { isLoopback, notPublic, proveResolver } from '../lib/publicUpstream.mjs'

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
  assert.deepEqual(judge(withRow(PINK, 8, 32), withRow(GREEN, 8, 32), PINK, bars, both), [])
  assert.deepEqual(judge(withRow(PINK, 0, 40), withRow(GREEN, 0, 40), PINK, bars, both), ['the page shows in 1 points beyond the top bar'])
})
test('judge: fails a page with no bar where one is expected, and a marker missing from either shot', () => {
  assert.deepEqual(judge(screen(PINK, DARK), screen(GREEN, DARK), PINK, { ...bars, bottom: 0 }, both), ['no bar at the bottom'])
  assert.deepEqual(judge(screen([9, 9, 9], PINK), screen([9, 9, 9], GREEN), PINK, bars, both), [LOST])
  assert.deepEqual(judge(screen(PINK, PINK), screen(PINK, PINK), PINK, bars, both), [LOST])
})
test('judge: counts the rows it read, and reads the inset where a bar reaches the edge', () => {
  assert.deepEqual(judged(screen(PINK, DARK), screen(GREEN, DARK), PINK, bars, both).rows, { top: 16, bottom: 16 })
  const app = { top: 40, bottom: 40, scale: 1, inset: { top: 20, bottom: 20 } }
  assert.deepEqual(judged(screen(PINK, DARK), screen(GREEN, DARK), PINK, app, both), { problems: [], rows: { top: 0, bottom: 0 } })
  assert.deepEqual(judge(screen(PINK, PINK), screen(GREEN, GREEN), PINK, app, both), [
    "the page shows in 20 points at the top, inside the bar's box", "the page shows in 20 points at the bottom, inside the bar's box",
  ])
  assert.equal(judge(screen(PINK, PINK), screen(GREEN, GREEN), PINK, { ...app, inset: { top: 0, bottom: 0 } }, both).length, 2)
})
test('judge: leaves a floating bar and an edge with no bar alone', () => {
  assert.deepEqual(judge(screen(PINK, PINK), screen(GREEN, GREEN), PINK, bars, { top: 'floating', bottom: false }), [])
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

const field = { still: true, focused: true, keyboard: 300, top: 100, bottom: 80, tall: false, points: 9, covered: 0, bar: '' }
test('judgeField: passes one in sight, and fails one covered, out of sight, or never really opened', () => {
  assert.deepEqual(judgeField(field), [])
  assert.deepEqual(judgeField({ ...field, covered: 3, bar: 'tabs' }), ['a fixed bar covers it (tabs)'])
  assert.deepEqual(judgeField({ ...field, bottom: -20 }), ['it is out of sight with the keyboard open (100 points from the top of the view, -20 from its bottom)'])
  assert.match(judgeField({ ...field, still: false, covered: 3 })[0], /never stopped moving/)
  assert.deepEqual(judgeField({ ...field, bottom: -200, tall: true }), [])
  assert.match(judgeField({ ...field, points: 0, tall: true })[0], /out of sight/)
  assert.match(judgeField({ ...field, keyboard: 0 })[0], /keyboard did not open/)
  assert.match(judgeField({ ...field, focused: false })[0], /does not focus/)
})

test("stale: fails a strip that keeps another page's colour, and passes one that follows", () => {
  const fresh = strips(screen(PINK, [242, 232, 208]), 0.4)
  assert.deepEqual(stale(fresh, strips(screen(PINK, [240, 232, 210]), 0.4), both), [])
  assert.equal(stale(fresh, strips(screen(PINK, [10, 0, 26]), 0.4), both).length, 2)
  assert.deepEqual(stale(fresh, strips(screen(PINK, [10, 0, 26]), 0.4), { top: false, bottom: false }), [])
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
  assert.throws(() => read({ ...home, fields: 0 }), /a number from 1/)
  assert.throws(() => read({ ...home, path: 'about' }), /a path from \//)
})

const run = { clear: 6, screens: 6, fieldsClear: 2, fields: 2, pages: 2, model: 'iPhone 17, iOS 27.3', address: 'http://127.0.0.1:4194', at: '2026-12-27T03:22Z', bars: '1997b5f6f8fd' }
test('stamp: what one prints the other reads, quoted or in a code block, and a partial run is not a pass', () => {
  assert.deepEqual(readStamps(`Text.\r\n\`\`\`\r\n${stamp(run)}\r\n\`\`\`\r\n`), [{ passed: true, bars: '1997b5f6f8fd' }])
  assert.deepEqual(readStamps(`- \`${stamp(run)}\``), [{ passed: true, bars: '1997b5f6f8fd' }])
  for (const short of [{ clear: 5 }, { fieldsClear: 1 }, { screens: 0, clear: 0 }, { pages: 0 }]) assert.equal(readStamps(stamp({ ...run, ...short }))[0].passed, false)
  assert.deepEqual(readStamps('I ran ios-safari-edges and all was clear'), [])
})

/** A PNG by hand, one filter to a row. */
function png(rows, { width, depth = 8, colour = 6 }) {
  const chunk = (type, body) => {
    const named = Buffer.concat([Buffer.from(type), body])
    const [length, check] = [Buffer.alloc(4), Buffer.alloc(4)]
    length.writeUInt32BE(body.length)
    check.writeUInt32BE(crc32(named))
    return Buffer.concat([length, named, check])
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width, 0)
  head.writeUInt32BE(rows.length, 4)
  head.set([depth, colour], 8)
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.from(rows.flat()))), chunk('IEND', Buffer.alloc(0))])
}
test('pngPixels: undoes all five filters, keeps the high byte of 16 bits, and refuses what it does not know', () => {
  const same = [10, 20, 30, 255, 10, 20, 30, 255]
  const rows = [[0, ...same], [1, 10, 20, 30, 255, 0, 0, 0, 0], [2, 0, 0, 0, 0, 0, 0, 0, 0], [3, 5, 10, 15, 128, 0, 0, 0, 0], [4, 0, 0, 0, 0, 0, 0, 0, 0]]
  const read = pngPixels(png(rows, { width: 2 }))
  assert.deepEqual([read.width, read.height, read.channels], [2, 5, 4])
  for (let y = 0; y < 5; y++) assert.deepEqual([...read.data.subarray(y * 8, y * 8 + 8)], same, `row ${y}`)
  assert.deepEqual([...pngPixels(png([[0, 10, 99, 20, 99, 30, 99]], { width: 1, depth: 16, colour: 2 })).data], [10, 20, 30])
  assert.throws(() => pngPixels(png([[0, 1]], { width: 1, colour: 3 })), /can't read/)
  assert.throws(() => pngPixels(png([[0, ...same], [9, ...same]], { width: 2 })), /unknown filter/)
  assert.throws(() => pngPixels(Buffer.from('<html>')), /not a PNG/)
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
test('throughProxy: sends other hosts through the proxy, the site itself to its own path, and leaves links to read alone', () => {
  assert.equal(throughProxy('<script async src="https://cdn.example/a.js?x=1"></script>', 'site.example'), '<script async src="/__bars/out/cdn.example/a.js?x=1"></script>')
  assert.equal(throughProxy('<link rel="stylesheet" href="https://site.example/a.css">', 'site.example'), '<link rel="stylesheet" href="/a.css">')
  assert.equal(throughProxy('<a href="https://other.example/">x</a><img src="/a.png">', 'site.example'), '<a href="https://other.example/">x</a><img src="/a.png">')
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
