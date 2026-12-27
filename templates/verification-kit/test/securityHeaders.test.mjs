/**
 * Stands up a real origin and serves header sets on purpose, including the one
 * that caused the defect: a page with headers beside an asset without them.
 */
import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

import { judgeHeaders } from '../lib/securityHeaders.mjs'

const CHECKER = fileURLToPath(new URL('../bin/check-security-headers.mjs', import.meta.url))

const GOOD = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'DENY',
}

async function origin(routes) {
  const server = createServer((request, response) => {
    const route = routes[new URL(request.url, 'http://127.0.0.1').pathname]
    if (!route) {
      response.writeHead(404)
      response.end('nope')
      return
    }
    response.writeHead(route.status ?? 200, { 'content-type': 'text/html', ...route.headers })
    response.end('<html></html>')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() }
}

function run(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CHECKER, ...args], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000 })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    child.on('close', (code) => resolve({ code, out }))
  })
}

async function check(routes, args = []) {
  const site = await origin(routes)
  try {
    return await run(['--site-url', site.url, ...args])
  } finally {
    site.close()
  }
}

describe('check-security-headers', () => {
  it('passes a page that serves the set', async () => {
    const r = await check({ '/': { headers: GOOD } })
    assert.equal(r.code, 0, r.out)
  })

  it('fails a page that serves none', async () => {
    const r = await check({ '/': { headers: {} } })
    assert.equal(r.code, 1)
    assert.match(r.out, /X-Content-Type-Options/)
    assert.match(r.out, /Referrer-Policy/)
    assert.match(r.out, /frame-ancestors/)
  })

  it('fails an asset that lost the headers its page has (nginx location drop)', async () => {
    const r = await check(
      { '/': { headers: GOOD }, '/a.css': { headers: { 'cache-control': 'immutable' } } },
      ['--page', '/', '--page', '/a.css'],
    )
    assert.equal(r.code, 1)
    assert.match(r.out, /a\.css/)
    assert.doesNotMatch(r.out, /127\.0\.0\.1:\d+\/:/)
  })

  it('accepts CSP frame-ancestors in place of X-Frame-Options', async () => {
    const { 'x-frame-options': _, ...rest } = GOOD
    const r = await check({
      '/': { headers: { ...rest, 'content-security-policy': "frame-ancestors 'none'" } },
    })
    assert.equal(r.code, 0, r.out)
  })

  it('rejects nosniff with a different value', async () => {
    const r = await check({ '/': { headers: { ...GOOD, 'x-content-type-options': 'sniff' } } })
    assert.equal(r.code, 1)
  })

  it('reports an HTTP error apart, never as a pass, whatever headers it carries', async () => {
    for (const status of [204, 400, 404, 503]) {
      const r = await check({ '/': { status, headers: GOOD } })
      assert.equal(r.code, 1, String(status))
      assert.match(r.out, /outage or a wrong path/)
    }
  })

  it('reads every page it is given, to the last', async () => {
    const good = { headers: GOOD }
    const args = ['/', '/a', '/b', '/c'].flatMap((p) => ['--page', p])
    const passed = await check({ '/': good, '/a': good, '/b': good, '/c': good }, args)
    assert.equal(passed.code, 0, passed.out)
    assert.match(passed.out, /4 page\(s\)/)
    const failed = await check({ '/': good, '/a': good, '/b': good, '/c': { headers: {} } }, args)
    assert.equal(failed.code, 1)
    assert.match(failed.out, /\/c: /)
  })

  it('gives up on a page that never answers', async () => {
    const server = createServer(() => {})
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const r = await run(['--site-url', `http://127.0.0.1:${server.address().port}`, '--timeout-ms', '300'])
      assert.equal(r.code, 1)
      assert.match(r.out, /outage or a wrong path/)
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  it('fails closed when fewer pages than --min-pages are given', async () => {
    const r = await check({ '/': { headers: GOOD } }, ['--min-pages', '2'])
    assert.equal(r.code, 1)
    assert.match(r.out, /at least 2/)
  })

  it('does not follow a redirect to a protected target', async () => {
    const r = await check({
      '/': { status: 301, headers: { location: '/b' } },
      '/b': { headers: GOOD },
    })
    assert.equal(r.code, 1)
    assert.match(r.out, /redirects/)
  })

  it('requires a usable --site-url', async () => {
    for (const args of [[], ['--site-url', ''], ['--site-url', 'example.test'], ['--site-url', 'https://'], ['--site-url', 'https://a b'], ['--site-url', 'https://a.test/#'], ['--site-url', 'https://a.test?x=1'], ['--site-url', 'http://a.test']]) {
      const r = await run(args)
      assert.equal(r.code, 1, args.join(' '))
      assert.match(r.out, /--site-url/)
    }
  })

  it('refuses an option it cannot read, never falling back to a default', async () => {
    const good = { '/': { headers: GOOD } }
    for (const args of [
      ['--min-pages', 'two'],
      ['--min-pages', '0'],
      ['--min-pages'],
      ['--page', ''],
      ['--page', '--min-pages'],
      ['--page', '/ /a.css'],
      ['--pages', '/a.css'],
      ['--timeout-ms', 'soon'],
    ]) {
      const r = await check(good, args)
      assert.equal(r.code, 1, args.join(' '))
      assert.match(r.out, new RegExp(args[0]))
    }
  })

  it('counts one address once, however it is written', async () => {
    const routes = { '/': { headers: GOOD }, '/b': { headers: GOOD } }
    for (const same of [['/', '/'], ['b', '/b'], ['/', '/#a.css'], ['/', '/?'], ['/', '/./']]) {
      const r = await check(routes, [...same.flatMap((p) => ['--page', p]), '--min-pages', '2'])
      assert.equal(r.code, 1, same.join(' '))
      assert.match(r.out, /at least 2/)
    }
  })

  it('takes a site URL with a trailing slash', async () => {
    const site = await origin({ '/a': { headers: GOOD } })
    try {
      const r = await run(['--site-url', `${site.url}/`, '--page', '/a'])
      assert.equal(r.code, 0, r.out)
    } finally {
      site.close()
    }
  })

  it('reports an origin that does not answer as an outage', async () => {
    const site = await origin({})
    site.close()
    const r = await run(['--site-url', site.url, '--timeout-ms', '2000'])
    assert.equal(r.code, 1)
    assert.match(r.out, /outage.*\n.*ECONNREFUSED/)
  })
})

describe('judgeHeaders over https (HSTS)', () => {
  const reader = (extra) => (name) => ({ ...GOOD, ...extra })[name] ?? null
  const url = 'https://example.test/'
  it('passes a long max-age, quoted or not', () => {
    for (const v of ['max-age=31536000; includeSubDomains', 'max-age="31536000"']) {
      assert.deepEqual(judgeHeaders(url, reader({ 'strict-transport-security': v })), [])
    }
  })
  it('fails a missing header', () => {
    assert.match(judgeHeaders(url, reader({})).join(), /Strict-Transport-Security is not served/)
  })
  it('fails a max-age one second short, and passes the exact floor', () => {
    const at = (age) => judgeHeaders(url, reader({ 'strict-transport-security': `max-age=${age}` })).join()
    assert.match(at(15_551_999), /below/)
    assert.equal(at(15_552_000), '')
  })
  it('does not ask http for HSTS', () => {
    assert.deepEqual(judgeHeaders('http://example.test/', reader({})), [])
  })
})

describe('judgeHeaders reads a value the way a browser does', () => {
  const judge = (extra) => judgeHeaders('http://example.test/', (name) => ({ ...GOOD, ...extra })[name] ?? null).join()
  const csp = (value) => ({ 'content-security-policy': value })

  it('passes a harmless repeat', () => {
    assert.equal(judge({ 'x-content-type-options': 'nosniff, nosniff', 'x-frame-options': 'SAMEORIGIN, sameorigin' }), '')
    assert.equal(judge({ 'referrer-policy': 'no-referrer, strict-origin-when-cross-origin' }), '')
  })
  it('fails nosniff behind an empty first value', () => {
    assert.match(judge({ 'x-content-type-options': ', nosniff' }), /nosniff/)
  })
  it('fails contradictory or unknown X-Frame-Options', () => {
    for (const v of ['DENY, SAMEORIGIN', 'ALLOWALL', 'ALLOW-FROM https://a.test']) {
      assert.match(judge({ 'x-frame-options': v }), /is not DENY or SAMEORIGIN/, v)
    }
  })
  it('fails a Referrer-Policy that protects nothing', () => {
    assert.match(judge({ 'referrer-policy': 'unsafe-url' }), /unsafe-url/)
    assert.match(judge({ 'referrer-policy': 'no-referrer-when-downgrade' }), /full URL/)
    assert.match(judge({ 'referrer-policy': 'strict' }), /no policy a browser knows/)
    // The last known keyword wins, so the safe one before it does not help.
    assert.match(judge({ 'referrer-policy': 'no-referrer, unsafe-url' }), /unsafe-url/)
  })
  it('fails frame-ancestors open to everyone, even beside X-Frame-Options, which it overrides', () => {
    const open = ['*', 'http:', 'https:', 'http://*', 'https://*', '*:*', '*:443', 'https://*:*', 'https://*:443', 'https://*/', '*.com', 'https://*.org:443']
    for (const source of open) {
      assert.match(judge(csp(`default-src 'self'; frame-ancestors 'self' ${source}`)), /any site frame/, source)
    }
  })
  it('passes closed frame-ancestors, an empty list, and one closed policy of two', () => {
    for (const v of ["frame-ancestors 'self'", 'frame-ancestors https://*.a.test https://a.test:443', 'frame-ancestors', "default-src 'none', frame-ancestors 'none'", "frame-ancestors *, frame-ancestors 'self'"]) {
      assert.equal(judge({ 'x-frame-options': undefined, ...csp(v) }), '', v)
    }
  })
  it('does not take a CSP without frame-ancestors, or a lookalike, for a frame guard', () => {
    for (const v of ["default-src 'self'", "x-frame-ancestors 'none'"]) {
      assert.match(judge({ 'x-frame-options': undefined, ...csp(v) }), /neither/, v)
    }
  })
  it('reads the first HSTS header, and fails one a browser would ignore', () => {
    const hsts = (v) =>
      judgeHeaders('HTTPS://example.test/', (name) => ({ ...GOOD, 'strict-transport-security': v })[name] ?? null).join()
    assert.equal(hsts('includeSubDomains; max-age=31536000'), '')
    assert.equal(hsts('max-age=31536000; preload, max-age=31536000'), '')
    assert.match(hsts('max-age=0, max-age=31536000'), /below/)
    for (const v of [
      'x-max-age=31536000',
      'max-age=31536000, includeSubDomains',
      'max-age=31536000 includeSubDomains',
      'max-age=31536000; max-age=0',
      'max-age="31536000',
    ]) {
      assert.match(hsts(v), /no max-age a browser can read/, v)
    }
  })
})
