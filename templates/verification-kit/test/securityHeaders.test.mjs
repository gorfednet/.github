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
    const child = spawn(process.execPath, [CHECKER, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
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

  it('reports an HTTP error as an outage, not a pass', async () => {
    const r = await check({ '/': { status: 503, headers: GOOD } })
    assert.equal(r.code, 1)
    assert.match(r.out, /outage/)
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
    for (const args of [[], ['--site-url', ''], ['--site-url', 'example.test'], ['--site-url', 'https://']]) {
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
      ['--pages', '/a.css'],
      ['--timeout-ms', 'soon'],
    ]) {
      const r = await check(good, args)
      assert.equal(r.code, 1, args.join(' '))
      assert.match(r.out, new RegExp(args[0]))
    }
  })

  it('counts a page listed twice once', async () => {
    const r = await check({ '/': { headers: GOOD } }, ['--page', '/', '--page', '/', '--min-pages', '2'])
    assert.equal(r.code, 1)
    assert.match(r.out, /at least 2/)
  })

  it('reports an origin that does not answer as an outage', async () => {
    const site = await origin({})
    site.close()
    const r = await run(['--site-url', site.url, '--timeout-ms', '2000'])
    assert.equal(r.code, 1)
    assert.match(r.out, /outage/)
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
  it('fails a short max-age', () => {
    assert.match(
      judgeHeaders(url, reader({ 'strict-transport-security': 'max-age=60' })).join(),
      /below/,
    )
  })
  it('does not ask http for HSTS', () => {
    assert.deepEqual(judgeHeaders('http://example.test/', reader({})), [])
  })
})

describe('judgeHeaders reads a value the way a browser does', () => {
  const judge = (extra) => judgeHeaders('http://example.test/', (name) => ({ ...GOOD, ...extra })[name] ?? null).join()
  const csp = (value) => ({ 'content-security-policy': value })

  it('passes a harmless repeat', () => {
    assert.equal(judge({ 'x-content-type-options': 'nosniff, nosniff', 'x-frame-options': 'DENY, deny' }), '')
    assert.equal(judge({ 'referrer-policy': 'no-referrer, strict-origin-when-cross-origin' }), '')
  })
  it('fails contradictory or unknown X-Frame-Options', () => {
    for (const v of ['DENY, SAMEORIGIN', 'ALLOWALL', 'ALLOW-FROM https://a.test']) {
      assert.match(judge({ 'x-frame-options': v }), /X-Frame-Options/, v)
    }
  })
  it('fails a Referrer-Policy that protects nothing', () => {
    assert.match(judge({ 'referrer-policy': 'unsafe-url' }), /unsafe-url/)
    assert.match(judge({ 'referrer-policy': 'strict' }), /no policy a browser knows/)
    // The last known keyword wins, so the safe one before it does not help.
    assert.match(judge({ 'referrer-policy': 'no-referrer, unsafe-url' }), /unsafe-url/)
  })
  it('fails frame-ancestors open to everyone, even beside X-Frame-Options, which it overrides', () => {
    for (const v of ['frame-ancestors *', "default-src 'self'; frame-ancestors https:", 'frame-ancestors http://* https://*']) {
      assert.match(judge(csp(v)), /any site frame/, v)
    }
  })
  it('passes closed frame-ancestors, an empty list, and one closed policy of two', () => {
    for (const v of ["frame-ancestors 'self'", 'frame-ancestors', "default-src 'none', frame-ancestors 'none'", "frame-ancestors *, frame-ancestors 'self'"]) {
      assert.equal(judge({ 'x-frame-options': undefined, ...csp(v) }), '', v)
    }
  })
  it('does not take a CSP without frame-ancestors, or a lookalike, for a frame guard', () => {
    for (const v of ["default-src 'self'", "x-frame-ancestors 'none'"]) {
      assert.match(judge({ 'x-frame-options': undefined, ...csp(v) }), /neither/, v)
    }
  })
  it('reads the first HSTS header, and max-age only as its own directive', () => {
    const hsts = (v) =>
      judgeHeaders('HTTPS://example.test/', (name) => ({ ...GOOD, 'strict-transport-security': v })[name] ?? null).join()
    assert.equal(hsts('includeSubDomains; max-age=31536000'), '')
    assert.match(hsts('max-age=0, max-age=31536000'), /below/)
    assert.match(hsts('x-max-age=31536000'), /no max-age/)
  })
})
