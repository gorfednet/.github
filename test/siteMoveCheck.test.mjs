/**
 * scripts/site-move-check.mjs (row 3.69) against a stand-in: one local server that plays
 * public DNS, the site on nginx, the site on its Worker, and another host. Nothing leaves
 * this machine. Every checklist line is broken once here, and seen to fail.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { tmpdir } from 'node:os'
import tls from 'node:tls'
import { dirname, join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { CANARY_HOSTS } from '../templates/verification-kit/lib/publicUpstream.mjs'
import { addressesIn, compare, isDenied, judgeCache, judgeHeader, judgeType, parse, publicNet, run } from '../scripts/site-move-check.mjs'

const SITE = 'example.com'
const PREVIEW = 'https://example-com-preview.someone.workers.dev'
const CSP = "default-src 'self'; frame-ancestors 'self'"

const page = (title, body = '') => `<!doctype html><html><head><title>${title}</title><meta name="description" content="About ${title}"><meta property="og:image" content="/card.png"><script type="application/ld+json">{"@type":"Thing","name":"${title}"}</script>${body}</head><body><a href="/">Home</a></body></html>`
const BUILD = {
  'index.html': page('Home', `<link rel="canonical" href="https://${SITE}/"><link rel="alternate" type="application/rss+xml" href="/feed.xml"><script src="/js/pa-x.js"></script><!-- <a href="/commented-out/">no</a> --><a href="https://elsewhere.test/x">off</a><a href="/old.html">old</a><a href='/app.js?v=1'>app</a>`),
  'about/index.html': page('About', `<link rel="canonical" href="https://${SITE}/about/"><link rel="alternate" hreflang="fr" href="/fr/">`),
  'fr/index.html': page('À propos'),
  'old.html': page('Old'),
  '404.html': page('Not found'),
  '500.html': page('Broken'),
  'app.js': 'console.log(1)\n',
  'card.png': 'not really a picture',
  'song.mp3': 'la la la',
  'feed.xml': '<rss/>',
  'site.webmanifest': '{}',
  'robots.txt': `User-agent: *\nSitemap: https://${SITE}/sitemap.xml\n`,
  'sitemap.xml': `<urlset><url><loc>https://${SITE}/</loc></url><url><loc>https://${SITE}/about/</loc><xhtml:link rel="alternate" hreflang="de" href="https://${SITE}/de/"/></url></urlset>`,
  // Held by the build, never public.
  'data.json': '{}',
  'app.js.map': '{}',
  'drafts/next.html': page('Draft'),
  'work/secret.html': page('Secret'),
  _headers: '/*\n  X-Frame-Options: DENY\n',
  '.build-sha': 'abc',
}
const TYPES = { html: 'text/html', js: 'application/javascript', png: 'image/png', mp3: 'audio/mpeg', xml: 'text/xml', txt: 'text/plain', webmanifest: 'application/octet-stream' }
const WORKER_TYPES = { ...TYPES, html: 'text/html; charset=utf-8', js: 'text/javascript', xml: 'application/xml', webmanifest: 'application/manifest+json' }
const DNS = {
  [`${SITE} A`]: ['203.0.113.7'],
  [`www.${SITE} A`]: ['203.0.113.7'],
  [`${SITE} SOA`]: ['ns1.test. x. 1 2 3 4 5'],
  [`${SITE} NS`]: ['ns1.test.', 'ns2.test.'],
  [`${SITE} MX`]: ['10 mail.test.'],
  [`${SITE} TXT`]: ['"v=spf1 -all"'],
  'other.test A': ['203.0.113.8'],
  'example-com-preview.someone.workers.dev A': ['203.0.113.9'],
}
const TYPE_NUMBER = { A: 1, NS: 2, SOA: 6, MX: 15, TXT: 16, AAAA: 28, CNAME: 5, DS: 43, CAA: 257 }

let dir, tlsFiles, servers, net, baseline
/** What the stand-in plays, and the change a test makes to it: (host, path, answer) => answer. */
let play = { copy: 'nginx', change: null, dns: {} }
let asked = []
let ticks = 0

function answer(host, scheme, url) {
  const path = url.pathname
  const worker = play.copy === 'worker'
  if (host === 'other.test') return { status: 200, headers: { 'content-type': 'text/html' }, body: 'other' }
  const preview = host.endsWith('.workers.dev')
  if (preview && !play.preview) return { status: 404, headers: {}, body: 'nothing here' }
  // _headers reaches files, never what the Worker's own script answers.
  const script = path === '/js/pa-x.js' || /^\/(?:404|500)(?:\.html)?$/.test(path)
  const headers = {
    'content-security-policy': CSP,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
    'permissions-policy': 'camera=(), geolocation=()',
    'x-frame-options': 'SAMEORIGIN',
    'strict-transport-security': 'max-age=31536000; includeSubDomains',
    ...(worker && !preview && !script ? { 'x-site-copy': 'worker' } : {}),
    ...(preview && !script ? { 'x-robots-tag': 'noindex' } : {}),
  }
  const to = (status, location) => ({ status, headers: { ...headers, location }, body: '' })
  if (scheme === 'http' && host === SITE) return to(worker ? 301 : 308, `https://${SITE}${url.pathname}${url.search}`)
  if (host === `www.${SITE}`) return to(301, `https://${SITE}${url.pathname}${url.search}`)
  const serve = (name, status = 200) => ({
    status,
    headers: {
      ...headers,
      'content-type': (worker ? WORKER_TYPES : TYPES)[name.split('.').at(-1)],
      'cache-control': status === 404 ? (worker ? 'max-age=0, must-revalidate, no-transform' : 'no-store, no-transform') : name.endsWith('.html') ? (worker ? 'public, max-age=0, must-revalidate, no-transform' : 'no-transform') : 'public, max-age=31536000, immutable',
    },
    body: BUILD[name],
  })
  const missing = () => serve('404.html', 404)
  if (path === '/to-robots') return to(301, '/robots.txt')
  if (path === '/to-cdn') return to(301, '/cdn-cgi/l/x')
  if (path === '/js/pa-x.js') return { status: 200, headers: { ...headers, 'content-type': 'text/javascript', 'cache-control': 'public, max-age=14400', 'access-control-allow-origin': '*' }, body: 'count()' }
  if (/^\/(?:404|500)(?:\.html)?$/.test(path) || path.startsWith('/work/') || path.startsWith('/drafts/') || path.startsWith('/_')) return missing()
  if (/\/\.|\.(?:json|md|map)$/.test(path)) return worker ? missing() : { ...missing(), status: 403 }
  if (worker && path.endsWith('/index.html')) return to(301, path.slice(0, -'index.html'.length))
  if (worker && path === '/old.html') return to(301, '/old')
  if (worker && path === '/old') return serve('old.html')
  const name = path.endsWith('/') ? `${path.slice(1)}index.html` : path.slice(1)
  if (name in BUILD) return serve(name)
  if (`${name}/index.html` in BUILD) return to(301, `${path}/${url.search}`)
  return missing()
}

function handler(scheme) {
  return (req, res) => {
    const url = new URL(req.url, 'http://x')
    const host = req.headers.host.split(':')[0]
    if (url.pathname === '/dns-query') {
      const [name, type] = [url.searchParams.get('name'), url.searchParams.get('type')]
      const canary = CANARY_HOSTS.includes(name) && type === 'A' ? ['198.51.100.1'] : []
      const data = play.dns[`${name} ${type}`] ?? DNS[`${name} ${type}`] ?? canary
      res.end(JSON.stringify({ Status: data.length > 0 ? 0 : 3, Answer: data.map((d) => ({ type: TYPE_NUMBER[type], data: d })) }))
      return
    }
    asked.push(`${scheme}://${host}${req.url}`)
    let reply = answer(host, scheme, url)
    reply = play.change?.(host, url.pathname, reply, req) ?? reply
    if (reply.hangUp) return void req.socket.destroy()
    let { status } = reply
    let body = Buffer.from(reply.body ?? '')
    if (req.headers.range && status === 200 && !(play.copy === 'worker' && play.noRange)) [status, body] = [206, body.subarray(0, 2)]
    if (reply.short) return void res.writeHead(status, { 'content-length': body.length + reply.short }).write(body, () => req.socket.destroy())
    res.writeHead(status, { ...reply.headers, ...(reply.chunked ? {} : { 'content-length': body.length }) })
    res.end(body)
  }
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'site-move-check-'))
  for (const [name, text] of Object.entries(BUILD)) {
    mkdirSync(dirname(join(dir, 'build', name)), { recursive: true })
    writeFileSync(join(dir, 'build', name), text)
  }
  writeFileSync(join(dir, 'fleet.json'), JSON.stringify({ projects: [{ slug: `gorfednet/${SITE}`, worker: {} }] }))
  writeFileSync(join(dir, 'tls.cnf'), `[req]\ndistinguished_name=d\nx509_extensions=e\nprompt=no\n[d]\nCN=stand-in\n[e]\nsubjectAltName=DNS:${SITE},DNS:www.${SITE},DNS:docs.${SITE},DNS:other.test,DNS:example-com-preview.someone.workers.dev,IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\n`)
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-config', join(dir, 'tls.cnf'), '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')], { stdio: 'pipe' })
  tlsFiles = { key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) }
  const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
  servers = {
    http: await listen(http.createServer(handler('http'))),
    https: await listen(https.createServer({ ...tlsFiles, minVersion: 'TLSv1.2' }, handler('https'))),
    // For C1: one that still takes TLS 1.1.
    old: await listen(https.createServer({ ...tlsFiles, minVersion: 'TLSv1', ciphers: 'DEFAULT:@SECLEVEL=0' }, handler('https'))),
  }
  net = (over = {}) =>
    publicNet({
      resolver: `https://127.0.0.1:${servers.https.address().port}/dns-query`,
      dial: (_, scheme) => ({ host: '127.0.0.1', port: servers[scheme === 'https' && play.oldTls ? 'old' : scheme].address().port }),
      ca: tlsFiles.cert,
      pause: 0,
      retryPause: 1,
      timeout: 2000,
      // The stand-in's own time, so a busy machine is never a slow site: each read takes play.took.
      clock: () => (ticks += play.took ?? 10),
      ...over,
    })
  baseline = join(dir, 'before.txt')
  const taken = await take('before', {}, ['--out', baseline, '--other', 'other.test', '--name', 'extra.example.com'])
  assert.equal(taken.code, 0, taken.said)
})
after(() => {
  for (const server of Object.values(servers ?? {})) {
    server.closeAllConnections()
    server.close()
  }
  rmSync(dir, { recursive: true, force: true })
})

/** The site's row in fleet.json. */
const row = (worker) => writeFileSync(join(dir, 'fleet.json'), JSON.stringify({ projects: [{ slug: `gorfednet/${SITE}`, worker }] }))

let files = 0
async function command(argv, over) {
  const said = []
  const say = (text) => said.push(text)
  const code = await run(argv, { net: net(over), fleet: join(dir, 'fleet.json'), out: say, err: say })
  return { code, said: said.join('\n') }
}
async function take(step, state, extra = [], over = {}) {
  play = { copy: step === 'before' ? 'nginx' : 'worker', change: null, dns: {}, ...state }
  asked = []
  const file = extra.includes('--out') ? extra[extra.indexOf('--out') + 1] : join(dir, `${(files += 1)}.txt`)
  const from = step === 'after' && !extra.includes('--before') ? ['--before', baseline] : []
  const result = await command([step, SITE, '--build', join(dir, 'build'), ...(extra.includes('--out') ? [] : ['--out', file]), ...from, ...extra], over)
  return { ...result, file }
}
/** Read the moved site with one change made to it, and compare it with the baseline. */
async function moved(state = {}, extra = []) {
  const taken = await take('after', state, extra)
  assert.equal(taken.code, 0, taken.said)
  return { ...(await command(['compare', baseline, taken.file])), file: taken.file }
}
/** Read the site before and after with a change to each, and compare the two. */
async function pair(first, second, asks = []) {
  const start = await take('before', first, asks)
  assert.equal(start.code, 0, start.said)
  const taken = await take('after', second, ['--before', start.file])
  assert.equal(taken.code, 0, taken.said)
  return command(['compare', start.file, taken.file])
}
const alike = (change, asks) => pair({ change }, { change }, asks)
const worseLines = (said) => said.split('\n').filter((text) => text.startsWith('WORSE'))
/** On one path, change the answer. */
const on = (path, edit) => (host, at, reply) => (host === SITE && at === path ? { ...reply, ...edit(reply) } : reply)
const header = (path, name, value) => on(path, ({ headers }) => {
  const next = { ...headers, [name]: value }
  if (value === undefined) delete next[name]
  return { headers: next }
})

describe('a move that loses nothing', () => {
  test('passes, and says what it allowed, what it counted and what is left by hand', async () => {
    const { code, said } = await moved()
    assert.equal(code, 0, said)
    for (const id of ['S1', 'S2', 'S3', 'S4', 'S5', 'S7', 'S8', 'H1', 'H2', 'P1', 'C1', 'C2', 'C4', 'D1']) assert.match(said, new RegExp(`^${id} +[1-9]\\d* compared$`, 'm'))
    for (const name of ['worker-mark: x-site-copy: worker', 'tracker-cors: /js/pa-x.js says *', 'short-html: /old.html goes to /old', 'short-html: /index.html goes to /', 'http-301: http://example.com/ was 308 and is 301']) assert.ok(said.includes(`allowed by name  ${name}`), name)
    for (const hand of ['S4 the managed', 'S6 Search Console', 'S7 the preview', 'S7 workers.dev', 'C2 one browser', 'C3 the token', 'C4 records', 'D1 webserver-conf']) assert.ok(said.includes(`by hand  ${hand}`), hand)
    assert.doesNotMatch(said, /by hand .*none was given with --other/)
  })

  test('the files name what was read, and the crawl stays on the site', () => {
    const { data } = parse(readFileSync(baseline, 'utf8'))
    assert.equal(data.get('S1').get('/').get('roles'), 'build, canonical, home, link, sitemap')
    assert.equal(data.get('S1').get('/fr/').get('roles'), 'build, hreflang, target')
    assert.equal(data.get('S1').get('/feed.xml').get('roles'), 'build, feed')
    assert.equal(data.get('C2').get('/app.js?v=1').get('build'), 'same')
    assert.equal(data.get('C2').get('/js/pa-x.js').get('build'), 'not in the build')
    assert.equal(data.get('S1').get('/de/').get('roles'), 'hreflang', 'named by the sitemap alone')
    assert.ok(!data.get('S1').has('/commented-out/'))
    assert.ok(!data.get('S1').has('/work/secret.html') && data.get('P1').has('/work/secret.html'))
    assert.ok(data.get('C4').has('extra.example.com'))
    assert.ok(!asked.some((url) => url.includes('elsewhere.test')))
  })

  test('stronger headers and longer caches pass', async () => {
    const change = (host, path, reply) => ({ ...reply, headers: { ...reply.headers, 'x-frame-options': 'DENY', 'strict-transport-security': 'max-age=63072000; includeSubDomains; preload', 'content-security-policy': `${CSP}; object-src 'none'`, 'cross-origin-opener-policy': 'same-origin', ...(path === '/js/pa-x.js' ? { 'cache-control': 'public, max-age=86400' } : {}) } })
    const { code, said } = await moved({ change })
    assert.equal(code, 0, said)
  })
})

/** What a Worker does with a page it holds: 307 from /x.html to /x. */
const shortened = (path) => (host, at, reply) =>
  at === `${path}.html` ? { ...reply, status: 307, headers: { ...reply.headers, location: path } } : at === path ? { ...reply, status: 200, body: 'private' } : reply

/** One break per line, each seen failing: [name, state, the WORSE line it must give, extra arguments]. */
const BREAKS = [
  ['S1 a page is gone', { change: on('/about/', () => ({ status: 404 })) }, /S1 \/about\/ answer: answers differently/],
  ['S1 a link outside the build is gone', { change: on('/js/pa-x.js', () => ({ status: 404 })) }, /S1 \/js\/pa-x\.js answer/],
  ['S1 a page answers 500', { change: on('/about/', () => ({ status: 500 })) }, /S1 \/about\/ answer/],
  ['S1 .html goes to its short form with 307', { change: on('/old.html', () => ({ status: 307 })) }, /S1 \/old\.html answer/],
  ['S1 .html goes somewhere else', { change: header('/old.html', 'location', '/about/') }, /S1 \/old\.html answer/],
  ['S1 .html goes to a short form that is missing', { change: on('/old', () => ({ status: 404 })) }, /S1 \/old\.html answer/],
  ['S2 a folder without its slash answers 307', { change: on('/about', () => ({ status: 307 })) }, /S2 \/about answer: is not one 301/],
  ['S2 the redirect drops the query', { change: on('/about', ({ headers }) => ({ headers: { ...headers, location: '/about/' } })) }, /S2 \/about\?a=1 answer/],
  ['S2 http is no longer redirected', { change: (host, path, reply, req) => (host === SITE && !req.socket.encrypted ? { ...reply, status: 200 } : reply) }, /S2 http:\/\/example\.com\/ answer/],
  ['S2 www goes to http first', { change: (host, path, reply) => (host === `www.${SITE}` ? { ...reply, headers: { location: `http://${SITE}${path}` } } : reply) }, /S2 https:\/\/www\.example\.com\/ answer/],
  ['S2 www is gone', { dns: { [`www.${SITE} A`]: [] } }, /S2 https:\/\/www\.example\.com\/ answer/],
  ['S2 http answers a new 308', { change: (host, path, reply, req) => (host === `www.${SITE}` && !req.socket.encrypted ? { ...reply, status: 308 } : reply) }, /S2 http:\/\/www\.example\.com\/ answer/],
  ['S3 a made-up address answers 200', { change: on('/no-such-page-site-move-check', () => ({ status: 200 })) }, /S3 \/no-such-page-site-move-check answer: must answer 404/],
  ['S3 /404.html answers 200', { change: on('/404.html', () => ({ status: 200 })) }, /S3 \/404\.html answer/],
  ['S1 a page leads to an address no one can read', { change: on('/about/', ({ headers }) => ({ status: 301, headers: { ...headers, location: 'https://' } })) }, /S1 \/about\/ answer/],
  ['S8 a missing script is kept for a year', { change: header('/no-such-file-site-move-check.js', 'cache-control', 'public, max-age=31536000, immutable, no-transform') }, /S8 \/no-such-file-site-move-check\.js cache-control: an error page is now kept longer/],
  ['S8 a page is kept for a year', { change: header('/about/', 'cache-control', 'public, max-age=31536000, immutable, no-transform') }, /S8 \/about\/ cache-control: is a page that browsers now keep/],
  ['S8 robots.txt is kept a shorter time', { change: header('/robots.txt', 'cache-control', 'max-age=0') }, /S8 \/robots\.txt cache-control/],
  ['H1 robots.txt lost nosniff', { change: header('/robots.txt', 'x-content-type-options', undefined) }, /H1 \/robots\.txt x-content-type-options: is gone/],
  ['H1 two HSTS values are joined', { change: header('/', 'strict-transport-security', 'max-age=31536000; includeSubDomains, max-age=31536000; includeSubDomains') }, /H1 \/ strict-transport-security: is sent more than once/],
  ['H2 the tracker has another CORS value', { change: header('/js/pa-x.js', 'access-control-allow-origin', 'https://elsewhere.test') }, /H2 \/js\/pa-x\.js access-control-allow-origin/],
  ['S4 robots.txt has a byte more', { change: on('/robots.txt', ({ body }) => ({ body: `${body}\n` })) }, /S4 \/robots\.txt body: changed/],
  ['S5 a page has another title', { change: on('/about/', ({ body }) => ({ body: body.replace('<title>About', '<title>Abut') })) }, /S5 \/about\/ title: changed/],
  ['S5 a page lost its description', { change: on('/about/', ({ body }) => ({ body: body.replace(/<meta name="description"[^>]*>/, '') })) }, /S5 \/about\/ description/],
  ['S5 structured data changed', { change: on('/about/', ({ body }) => ({ body: body.replace('"Thing"', '"Other"') })) }, /S5 \/about\/ structured data/],
  ['S5 the share image changed', { change: on('/about/', ({ body }) => ({ body: body.replace('/card.png', '/app.js') })) }, /S5 \/about\/ share image/],
  ['S5 the sitemap changed', { change: on('/sitemap.xml', ({ body }) => ({ body: `${body} ` })) }, /S5 \/sitemap\.xml body/],
  ['S5 the feed is another type', { change: header('/feed.xml', 'content-type', 'text/plain') }, /S5 \/feed\.xml type: is another type/],
  ['S7 a page says noindex', { change: header('/about/', 'x-robots-tag', 'noindex') }, /S7 \/about\/ x-robots-tag/],
  ['S7 a file says none', { change: header('/card.png', 'x-robots-tag', 'none') }, /S7 \/card\.png x-robots-tag: says noindex now/],
  ['S7 the preview address still answers', { preview: true }, /S7 Cloudflare address 1 gone: still answers 200/, ['--gone', PREVIEW]],
  ['S8 a file is kept a shorter time', { change: header('/app.js', 'cache-control', 'public, max-age=600, immutable') }, /S8 \/app\.js cache-control: is kept a shorter time/],
  ['S8 a file lost its cache header', { change: header('/app.js', 'cache-control', undefined) }, /S8 \/app\.js cache-control/],
  ['S8 a 404 is kept', { change: header('/404', 'cache-control', 'max-age=600, no-transform') }, /S8 \/404 cache-control: an error page is now kept longer/],
  ['S8 the home page is slower', { took: 260 }, /S8 \/ load time: is slower/],
  ['H1 a page lost its policy', { change: header('/about/', 'content-security-policy', undefined) }, /H1 \/about\/ content-security-policy: is gone/],
  ['H1 a file lost nosniff', { change: header('/app.js', 'x-content-type-options', undefined) }, /H1 \/app\.js x-content-type-options: is gone/],
  ['H1 a 404 has a weaker frame guard', { change: header('/no-such-page-site-move-check', 'content-security-policy', "default-src 'self'") }, /H1 \/no-such-page-site-move-check content-security-policy: its frame-ancestors/],
  ['H1 the HSTS header is sent twice', { change: header('/', 'strict-transport-security', ['max-age=31536000; includeSubDomains', 'max-age=0']) }, /H1 \/ strict-transport-security: is sent more than once/],
  ['H2 an address that is new after the move lets other sites read it', { change: header('/old', 'access-control-allow-origin', '*') }, /H2 \/old access-control-allow-origin/],
  ['H2 a file lets other sites read it', { change: header('/app.js', 'access-control-allow-origin', '*') }, /H2 \/app\.js access-control-allow-origin/],
  ['P1 a denied file is public', { change: on('/data.json', () => ({ status: 200 })) }, /P1 \/data\.json answer: is public/],
  ['P1 a denied file answers 500', { change: on('/data.json', () => ({ status: 500 })) }, /P1 \/data\.json answer: answered 500, so it can't be told/],
  ['P1 a source map is public', { change: on('/app.js.map', () => ({ status: 200 })) }, /P1 \/app\.js\.map answer/],
  ['P1 a draft is public', { change: on('/drafts/next.html', () => ({ status: 200 })) }, /P1 \/drafts\/next\.html answer/],
  ['P1 a page of work/ is public at its short form', { change: shortened('/work/secret') }, /P1 \/work\/secret answer: is public/],
  ['P1 a draft is public at its short form', { change: shortened('/drafts/next') }, /P1 \/drafts\/next answer: is public/],
  ['P1 a name the build does not hold is public', { change: on('/.git/config', () => ({ status: 200 })) }, /P1 \/\.git\/config answer/],
  ['C1 TLS 1.1 is accepted', { oldTls: true }, /C1 example\.com TLSv1\.1: must be refused/],
  ['C2 a script was added to a page', { change: on('/about/', ({ body }) => ({ body: body.replace('</body>', '<script src="/x.js"></script></body>') })) }, /C2 \/about\/ build: is not the file in the build/],
  ['C4 a mail record is gone', { dns: { [`${SITE} MX`]: [] } }, /C4 example\.com MX: changed/],
  ['C4 a record was added', { dns: { [`mail.${SITE} A`]: ['203.0.113.50'] } }, /C4 mail\.example\.com A: changed/],
  ['D1 another host answers differently', { change: (host, path, reply) => (host === 'other.test' ? { ...reply, status: 404 } : reply) }, /D1 other\.test answer: changed/],
]
describe('each line fails once', () => {
  for (const [name, state, expected, extra] of BREAKS) {
    test(name, async () => {
      const { code, said } = await moved(state, extra)
      assert.equal(code, 1, said)
      assert.ok(worseLines(said).some((text) => expected.test(text)), said)
    })
  }

  test('a page that is no longer in the sitemap', async () => {
    const shorter = `<urlset><url><loc>https://${SITE}/</loc></url></urlset>`
    const { code, said } = await moved({ change: on('/sitemap.xml', () => ({ body: shorter })) })
    assert.equal(code, 1)
    assert.match(said, /WORSE +S1 \/about\/ roles: is no longer named as: sitemap/)
  })

  test('a sitemap address may not become a redirect, though another .html may', async () => {
    const listed = BUILD['sitemap.xml'].replace('</urlset>', `<url><loc>https://${SITE}/old.html</loc></url></urlset>`)
    const change = on('/sitemap.xml', () => ({ body: listed }))
    const start = await take('before', { change })
    const taken = await take('after', { change }, ['--before', start.file])
    const { code, said } = await command(['compare', start.file, taken.file])
    assert.equal(code, 1, said)
    assert.match(said, /WORSE +S1 \/old\.html answer: answers differently/)
  })

  test('a redirect that leads to a redirect, though it did before', async () => {
    const change = (host, path, reply) => (host === SITE && path.startsWith('/go') ? { ...reply, status: 301, headers: { ...reply.headers, location: path === '/go' ? '/go2' : '/about/' } } : reply)
    const start = await take('before', { change }, ['--also', '/go'])
    const taken = await take('after', { change }, ['--before', start.file])
    const { code, said } = await command(['compare', start.file, taken.file])
    assert.equal(code, 1, said)
    assert.match(said, /WORSE +S2 \/go one hop: leads to https:\/\/example\.com\/go2, which answers 301/)
    assert.equal(worseLines(said).length, 1, said)
  })

  test('a "before" that holds an error, in a file from elsewhere', async () => {
    const { file } = await take('after', {})
    for (const [id, path] of [['S1', '/about/'], ['S3', '/no-such-file-site-move-check.js']]) {
      const [b, a] = [baseline, file].map((name) => parse(readFileSync(name, 'utf8')))
      b.data.get(id).get(path).set('answer', '429')
      assert.ok(compare(b, a).worse.some((text) => text.startsWith(`${id} ${path} answer: was already failing`)), id)
    }
  })

  test('a missing address that was not a 404 before is held to the one every site has', async () => {
    const { said } = await pair({ change: on('/404', () => ({ status: 403 })) }, {})
    assert.doesNotMatch(said, /WORSE/)
    const kept = await pair({ change: on('/404', () => ({ status: 403 })) }, { change: header('/404', 'cache-control', 'max-age=600, no-transform') })
    assert.match(kept.said, /WORSE +S8 \/404 cache-control: an error page is now kept longer/)
  })

  test('audio that no longer answers a part request is said, by hand', async () => {
    const { said } = await moved({ noRange: true })
    assert.match(said, /by hand +S1 1 audio or video file\(s\) answered a part request with 206 before and don't now, \/song\.mp3 first/)
  })

  test('a dead preview address passes when it is given', async () => {
    const { code, said } = await moved({}, ['--gone', PREVIEW])
    assert.equal(code, 0, said)
    assert.doesNotMatch(said, /S7 workers\.dev/)
  })
})

/** [name, before, after, asked for, what compare must say]. A string starting "ok" must pass; else the WORSE line. */
const PAIRS = [
  ['a denied file that is public today may not vanish', on('/data.json', () => ({ status: 200 })), null, [], /WORSE +S1 \/data\.json answer: answers differently/],
  ['a 403 or 404 that turns into something else is not let by', null, on('/gone', () => ({ status: 200, body: 'private' })), ['--also', '/gone'], /WORSE +C2 \/gone build: is new after the move/],
  ['a missing page that is found now', on('/fr/', () => ({ status: 404 })), null, [], /ok[^]*found-now: \/fr\//],
  ['a page that is found now, with no policy', on('/fr/', () => ({ status: 404 })), header('/fr/', 'content-security-policy', undefined), [], /WORSE +H1 \/fr\/ content-security-policy: is gone/],
  ['a 403 that turns public', on('/locked', () => ({ status: 403 })), on('/locked', () => ({ status: 200 })), ['--also', '/locked'], /WORSE +S1 \/locked answer/],
  ['a 403 that turns 404, for a name that is not denied', on('/locked', () => ({ status: 403 })), null, ['--also', '/locked'], /WORSE +S1 \/locked answer/],
  ['a folder with no page, 403 and then 404', on('/assets/', () => ({ status: 403 })), null, ['--also', '/assets/'], /ok[^]*denied-404: \/assets\//],
  ['a denied file that is linked, 403 and then 404', null, null, ['--also', '/data.json'], /ok[^]*denied-404: \/data\.json/],
  ['noindex lost', header('/card.png', 'x-robots-tag', 'noindex'), null, [], /WORSE +S7 \/card\.png x-robots-tag: lost its noindex/],
  ['noindex on a sitemap page, before too', header('/about/', 'x-robots-tag', 'noindex'), header('/about/', 'x-robots-tag', 'noindex'), [], /WORSE +S7 \/about\/ x-robots-tag: an address search engines were given/],
  ['a file any site could read before too', header('/card.png', 'access-control-allow-origin', '*'), header('/card.png', 'access-control-allow-origin', '*'), [], /WORSE +H2 \/card\.png access-control-allow-origin/],
  ['no HSTS before or after', header('/about/', 'strict-transport-security', undefined), header('/about/', 'strict-transport-security', undefined), [], /WORSE +H1 \/about\/ strict-transport-security: is missing/],
  ['a redirect to robots.txt, and one to a path of Cloudflare\'s own', null, null, ['--also', '/to-robots', '--also', '/to-cdn'], /ok/],
  ['an old copy of an address search engines were given', on('/feed.xml', () => ({ body: '<rss>old</rss>' })), null, [], /WORSE +S5 \/feed\.xml body/],
  ['an old copy of a file that is not kept long', (...args) => header('/app.js', 'cache-control', 'max-age=60')(args[0], args[1], on('/app.js', () => ({ body: 'console.log(0)\n' }))(...args)), null, [], /WORSE +S5 \/app\.js body/],
  ['a redirect that went to http first and now does not', header('/about', 'location', `http://${SITE}/about/`), null, ['--also', '/about'], /ok[^]*https-redirect: \/about/],
  ['a folder sent elsewhere on purpose', header('/fr', 'location', '/about/'), header('/fr', 'location', '/about/'), [], /ok/],
  ['a folder sent to a page that is missing', header('/fr', 'location', '/nowhere/'), header('/fr', 'location', '/nowhere/'), [], /WORSE +S2 \/fr answer/],
]
describe('before and after', () => {
  for (const [name, first, second, asks, expected] of PAIRS) {
    test(name, async () => {
      const { code, said } = await pair({ change: first }, { change: second }, asks)
      assert.equal(code, expected.source.startsWith('ok') ? 0 : 1, said)
      assert.match(`ok ${said}`, expected)
    })
  }

  test('an alias: the other host may change its addresses, but the alias may not change', async () => {
    const alias = (to, address) => ({ dns: { [`mail.${SITE} CNAME`]: [to], [`mail.${SITE} A`]: [address] } })
    const moved_ = await pair(alias('mx.test.', '203.0.113.20'), alias('mx.test.', '203.0.113.21'))
    assert.equal(moved_.code, 0, moved_.said)
    const changed = await pair(alias('mx.test.', '203.0.113.20'), alias('mx2.test.', '203.0.113.20'))
    assert.match(changed.said, /WORSE +C4 mail\.example\.com CNAME: changed/)
  })

  test('a sitemap index is followed to its pages', async () => {
    const index = (host, path, reply) => (path === '/sitemap.xml' ? { ...reply, body: `<sitemapindex><sitemap><loc>https://${SITE}/pages.xml</loc></sitemap></sitemapindex>` } : path === '/pages.xml' ? { ...reply, status: 200, body: BUILD['sitemap.xml'] } : reply)
    const { file, code, said } = await take('before', { change: index })
    assert.equal(code, 0, said)
    const { data } = parse(readFileSync(file, 'utf8'))
    assert.match(data.get('S1').get('/about/').get('roles'), /\bsitemap\b/)
    assert.equal(data.get('S1').get('/pages.xml').get('roles'), 'sitemap file')
  })

  test('a denied file on the allow list stays public, and passes', async () => {
    const change = on('/data.json', ({ headers }) => ({ status: 200, body: BUILD['data.json'], headers: { ...headers, 'content-type': 'application/json', 'cache-control': 'max-age=60' } }))
    row({ allow: ['/data.json', '/README.md'] })
    try {
      // README.md is asked for by name on every site, and is not in this build.
      const { code, said } = await alike((host, path, reply) => change(host, path === '/README.md' ? '/data.json' : path, reply))
      assert.equal(code, 0, said)
    } finally {
      row({})
    }
  })

  test('a file put on the allow list between the two', async () => {
    const change = on('/data.json', ({ headers }) => ({ status: 200, body: BUILD['data.json'], headers: { ...headers, 'content-type': 'application/json', 'cache-control': 'max-age=60' } }))
    const start = await take('before', { change })
    row({ allow: ['/data.json'] })
    try {
      const loose = (...args) => header('/no-such-file-site-move-check.json', 'x-content-type-options', undefined)(args[0], args[1], on('/no-such-file-site-move-check.json', () => answer(SITE, 'https', new URL('http://x/nowhere')))(...args))
      const missing = (...args) => on('/no-such-file-site-move-check.json', () => answer(SITE, 'https', new URL('http://x/nowhere')))(args[0], args[1], change(...args))
      const good = await take('after', { change: missing }, ['--before', start.file])
      const passed = await command(['compare', start.file, good.file])
      assert.equal(passed.code, 0, passed.said)
      const bad = await take('after', { change: (...args) => loose(args[0], args[1], change(...args)) }, ['--before', start.file])
      const failed = await command(['compare', start.file, bad.file])
      assert.match(failed.said, /WORSE +H1 \/no-such-file-site-move-check\.json x-content-type-options: is gone/)
    } finally {
      row({})
    }
  })

  test('a handshake that fails once is tried again', async () => {
    play = { copy: 'nginx', change: null, dns: {} }
    const way = net()
    await way.canary()
    await way.dns(SITE, 'A')
    const real = tls.connect
    let dropped = 0
    tls.connect = (...args) => {
      const socket = real(...args)
      if ((dropped += 1) === 1) queueMicrotask(() => socket.emit('error', Object.assign(new Error('gone'), { code: 'ECONNRESET' })))
      return socket
    }
    try {
      assert.equal(await way.handshake(SITE, 'TLSv1.2'), 'accepted')
      assert.equal(dropped, 2)
    } finally {
      tls.connect = real
      way.close()
    }
  })

  test('a site on a name below its zone', async () => {
    const here = `docs.${SITE}`
    const rename = (text) => text.replaceAll(`https://${SITE}/`, `https://${here}/`)
    for (const [name, text] of Object.entries(BUILD)) {
      mkdirSync(dirname(join(dir, 'docs', name)), { recursive: true })
      writeFileSync(join(dir, 'docs', name), rename(text))
    }
    const change = (host, path, reply, req) => {
      if (host !== here) return reply
      const real = answer(SITE, req.socket.encrypted ? 'https' : 'http', new URL(req.url, 'http://x'))
      return { ...real, body: rename(real.body ?? ''), headers: { ...real.headers, ...(real.headers.location ? { location: rename(real.headers.location) } : {}) } }
    }
    play = { copy: 'nginx', change, dns: { [`${here} A`]: ['203.0.113.7'] } }
    const file = join(dir, 'docs.txt')
    const { code, said } = await command(['before', here, '--build', join(dir, 'docs'), '--out', file])
    assert.equal(code, 0, said)
    const { data } = parse(readFileSync(file, 'utf8'))
    assert.equal(data.get('C4').get(SITE).get('MX'), '10 mail.test.')
    assert.equal(data.get('S2').get(`https://www.${here}/`).get('answer'), 'no such name')
  })

  test('load time: both halves of the rule', async () => {
    const { file } = await take('after', {})
    const judged = (x, y) => {
      const [b, a] = [baseline, file].map((path) => parse(readFileSync(path, 'utf8')))
      b.data.get('S8').get('/').set('load time', `${x} ms, the middle of 5`)
      a.data.get('S8').get('/').set('load time', `${y} ms, the middle of 5`)
      return compare(b, a).worse.length
    }
    assert.deepEqual([judged(500, 720), judged(10, 190), judged(300, 600)], [0, 0, 1])
  })

  test('a "before" that lists no sitemap page is refused', async () => {
    const { file } = await take('after', {})
    const [b, a] = [baseline, file].map((path) => parse(readFileSync(path, 'utf8')))
    for (const parts of b.data.get('S1').values()) parts.set('roles', 'build')
    assert.throws(() => compare(b, a), /no page from the sitemap/)
  })
})

describe('an old copy in the cache', () => {
  test('passes when the Worker sends the file in the build, fails when it sends a third one', async () => {
    const old = on('/app.js', () => ({ body: 'console.log(0)\n' }))
    const start = await take('before', { change: old })
    const good = await take('after', {}, ['--before', start.file])
    const passed = await command(['compare', start.file, good.file])
    assert.equal(passed.code, 0, passed.said)
    assert.match(passed.said, /allowed by name +older-copy: \/app\.js/)
    const bad = await take('after', { change: on('/app.js', () => ({ body: 'console.log(2)\n' })) }, ['--before', start.file])
    const failed = await command(['compare', start.file, bad.file])
    assert.match(failed.said, /WORSE +S5 \/app\.js body/)
  })
})

describe('the preview', () => {
  test('is compared on its own address, which is not written down', async () => {
    const taken = await take('after', { preview: true }, ['--at', PREVIEW])
    assert.equal(taken.code, 0, taken.said)
    assert.ok(!asked.some((url) => url.includes(`//${SITE}/`)), 'the domain is not read')
    const text = readFileSync(taken.file, 'utf8')
    assert.match(text, /^# kind preview$/m)
    assert.match(text, /^# dns 6 of 6 hosts that a filter hides/m)
    assert.doesNotMatch(text, /workers\.dev/)
    const { code, said } = await command(['compare', baseline, taken.file])
    assert.equal(code, 0, said)
    assert.match(said, /by hand +S2, C1, C4, D1 and load time/)
  })

  test('leaves out what stays on nginx, and says so', async () => {
    row({ exclude: ['/song.mp3'] })
    try {
      const gone = (host, path, reply) => (path === '/song.mp3' ? { ...reply, status: 404 } : reply)
      const start = await take('before', {}, ['--also', '/work/'])
      const taken = await take('after', { preview: true, change: gone }, ['--before', start.file, '--at', PREVIEW])
      const { code, said } = await command(['compare', start.file, taken.file])
      assert.equal(code, 0, said)
      for (const path of ['/song.mp3', '/work/']) assert.match(said, new RegExp(`by hand +S1 ${path} is kept off the Worker`))
    } finally {
      row({})
    }
  })

  test('fails when robots.txt is not the one in the build', async () => {
    const taken = await take('after', { preview: true, change: (host, path, reply) => (path === '/robots.txt' ? { ...reply, body: `${reply.body}#` } : reply) }, ['--at', PREVIEW])
    const { said } = await command(['compare', baseline, taken.file])
    assert.match(said, /WORSE +S4 \/robots\.txt build/)
  })

  test('fails when it can be indexed', async () => {
    const change = (host, path, reply) => ({ ...reply, headers: { ...reply.headers, 'x-robots-tag': path === '/about/' ? undefined : 'noindex' } })
    const strip = (...args) => {
      const reply = change(...args)
      if (reply.headers['x-robots-tag'] === undefined) delete reply.headers['x-robots-tag']
      return reply
    }
    const taken = await take('after', { preview: true, change: strip }, ['--at', PREVIEW])
    const { code, said } = await command(['compare', baseline, taken.file])
    assert.equal(code, 1)
    assert.match(said, /WORSE +S7 \/about\/ x-robots-tag: the preview can be indexed/)
  })
})

/** [name, step, state, message, extra arguments, net options]: no file, exit 2. */
const CANNOT = [
  ['an ad-blocking resolver', 'before', { dns: { [`${CANARY_HOSTS[2]} A`]: ['0.0.0.0'] } }, /www\.google-analytics\.com resolves to 0\.0\.0\.0/],
  ['a resolver that hides a name', 'before', { dns: { [`${CANARY_HOSTS[5]} A`]: [] } }, /has no address in public DNS/],
  ['a private address for the site', 'before', { dns: { [`${SITE} A`]: ['127.0.0.9'] } }, /not a public address/],
  ['a dead network', 'after', {}, /could not be read in 3 tries/, [], { dial: () => ({ host: '127.0.0.1', port: 1 }) }],
  ['a page that hangs up', 'after', { change: on('/about/', () => ({ hangUp: true })) }, /about\/ could not be read/],
  ['a body cut short', 'after', { change: on('/app.js', () => ({ short: 9 })) }, /app\.js could not be read/],
  ['an empty sitemap', 'before', { change: on('/sitemap.xml', () => ({ body: '<urlset></urlset>' })) }, /lists nothing/],
  ['no sitemap', 'after', { change: on('/sitemap.xml', () => ({ status: 404 })) }, /sitemap \/sitemap\.xml answered 404/],
  ['a rate limit, in a "before"', 'before', { change: on('/no-such-file-site-move-check.js', () => ({ status: 429 })) }, /no-such-file-site-move-check\.js answered 429/],
  ['a rate limit, in an "after"', 'after', { change: on('/about/', () => ({ status: 429 })) }, /about\/ answered 429/],
  ['a challenge', 'after', { change: header('/about/', 'cf-mitigated', 'challenge') }, /about\/ answered with a challenge/],
  ['a "before" of a page that answers 503', 'before', { change: on('/about/', () => ({ status: 503 })) }, /about\/ answered 503/],
  ['another host that answers 503, in a "before"', 'before', { change: (host, path, reply) => (host === 'other.test' ? { ...reply, status: 503 } : reply) }, /other\.test answered 503/, ['--other', 'other.test']],
  ['a "before" of a page that is not in the build', 'before', { change: on('/about/', ({ body }) => ({ body: body.replace('<title>About', '<title>Old') })) }, /about\/ is not the page in the build/],
  ['the Worker of a site on a name below this one', 'after', {}, /not a workers\.dev address/, ['--at', 'https://docs-example-com.someone.workers.dev']],
  ['a pause that is no number', 'after', {}, /--pause takes/, ['--pause', 'long']],
  ['a compressed body', 'after', { change: header('/app.js', 'content-encoding', 'gzip') }, /app\.js could not be read/],
  ['a sitemap address no one can read', 'before', { change: on('/sitemap.xml', () => ({ body: '<loc>https://</loc>' })) }, /a sitemap address can't be read/],
  ['--gone beside --at', 'after', {}, /--gone is for the domain/, ['--at', PREVIEW, '--gone', PREVIEW]],
  ['--also with two slashes', 'before', {}, /--also takes a path/, ['--also', '//about/']],
  ['a sitemap of another host', 'before', { change: on('/sitemap.xml', () => ({ body: '<urlset><loc>https://elsewhere.test/</loc></urlset>' })) }, /on another host/],
  ['an index whose child is empty', 'before', { change: on('/sitemap.xml', () => ({ body: `<sitemapindex><loc>https://${SITE}/feed.xml</loc></sitemapindex>` })) }, /feed\.xml lists nothing/],
  ['more addresses than it will read', 'before', { change: on('/sitemap.xml', () => ({ body: Array.from({ length: 8001 }, (_, n) => `<loc>https://${SITE}/${n}</loc>`).join('') })) }, /more than 8000 addresses/],
  ['no name servers', 'before', { dns: { [`${SITE} NS`]: [] } }, /showed no name servers/],
  ['a "before" of a site that has moved', 'before', { copy: 'worker' }, /already served by its Worker/],
  ['an "after" of a site that has not moved', 'after', { copy: 'nginx' }, /not served by its Worker yet/],
  ['a build that is not live', 'before', { change: on('/', () => ({ body: 'another release' })) }, /is not the index\.html in/],
  ['another site\'s preview', 'after', {}, /not a workers\.dev address of example\.com's Worker/, ['--at', 'https://another-site-preview.someone.workers.dev']],
  ['an argument of the other step', 'after', {}, /usage:/, ['--also', '/x']],
]
describe('it could not tell', () => {
  for (const [name, step, state, message, extra = [], over] of CANNOT) {
    test(name, async () => {
      const { code, said, file } = await take(step, state, extra, over)
      assert.equal(code, 2, said)
      assert.match(said, message)
      assert.ok(!existsSync(file), 'no file is left')
    })
  }

  test('a "before" file is never written over', async () => {
    const { code, said } = await take('before', {}, ['--out', baseline])
    assert.equal(code, 2)
    assert.match(said, /already there/)
  })

  test('a build with no index.html, or that is missing', async () => {
    mkdirSync(join(dir, 'empty'), { recursive: true })
    play = { copy: 'nginx', dns: {} }
    for (const build of ['empty', 'nowhere']) assert.equal((await command(['before', SITE, '--build', join(dir, build), '--out', join(dir, 'never.txt')])).code, 2)
    assert.ok(!existsSync(join(dir, 'never.txt')))
  })

  test('a build that holds a link', async () => {
    mkdirSync(join(dir, 'linked'), { recursive: true })
    symlinkSync(join(dir, 'build', 'index.html'), join(dir, 'linked', 'index.html'))
    const { code, said } = await command(['before', SITE, '--build', join(dir, 'linked'), '--out', join(dir, 'never.txt')])
    assert.equal(code, 2)
    assert.match(said, /is a link or a special file/)
  })

  test('a TLS answer that is neither yes nor no', async () => {
    play = { copy: 'nginx', change: null, dns: {} }
    const said = []
    const code = await run(['before', SITE, '--build', join(dir, 'build'), '--out', join(dir, 'never.txt')], { net: { ...net(), handshake: async () => 'unclear ECONNRESET' }, fleet: join(dir, 'fleet.json'), out: () => {}, err: (text) => said.push(text) })
    assert.equal(code, 2)
    assert.match(said.join(), /whether example\.com takes TLSv1 could not be told \(unclear ECONNRESET\)/)
  })

  test('an "after" of a site with no worker row', async () => {
    writeFileSync(join(dir, 'fleet.json'), JSON.stringify({ projects: [] }))
    try {
      const { code, said } = await take('after', {})
      assert.equal(code, 2)
      assert.match(said, /no "worker" key in fleet\.json/)
    } finally {
      row({})
    }
  })

  test('a fault of its own is not "something is worse"', async () => {
    play = { copy: 'nginx', change: null, dns: {} }
    const { code, said } = await command(['before', SITE, '--build', join(dir, 'build'), '--out', join(dir, 'no', 'such', 'folder.txt')])
    assert.equal(code, 2)
    assert.match(said, /stopped on/)
  })

  test('compare refuses a missing, cut, edited or mismatched file, and two reads in the wrong order', async () => {
    const { file } = await take('after', {})
    const good = readFileSync(file, 'utf8')
    const first = readFileSync(baseline, 'utf8')
    const bad = join(dir, 'bad.txt')
    const against = async (text, message) => {
      writeFileSync(bad, text)
      const { code, said } = await command(['compare', baseline, bad])
      assert.equal(code, 2, said)
      assert.match(said, message)
    }
    assert.equal((await command(['compare', baseline, join(dir, 'nowhere.txt')])).code, 2)
    await against('', /was not written by this version/)
    await against(good.split('\n').slice(0, -20).join('\n'), /cut short/)
    await against(good.replace(/^H1\t.*\n/m, ''), /cut short or edited/)
    await against(good.replace('# site example.com', '# site example.org'), /two sites/)
    await against(good.replace(/^# build .*$/m, '# build 0'), /two different builds/)
    await against(good.replace(/^# taken .*$/m, '# taken 2020-01-01T00:00:00.000Z'), /not newer/)
    await against(first, /takes a "before" file and then an "after" file/)
  })

  test('compare fails closed when a whole line of the checklist is missing from both files', async () => {
    const { file } = await take('after', {})
    for (const id of ['S8', 'H1', 'P1', 'C1', 'C4']) {
      const cut = [baseline, file].map((path) => parse(readFileSync(path, 'utf8')))
      for (const { data } of cut) data.delete(id)
      // Gone from both, nothing can differ: only the floor, or the parts other lines lean on, can see it.
      let result = null
      try {
        result = compare(...cut)
      } catch (error) {
        assert.match(error.message, new RegExp(`nothing was compared for .*${id}`))
        continue
      }
      assert.ok(result.worse.some((text) => text.startsWith(id) && text.includes('was not read both times')), id)
    }
  })

  test('a line missing from the "after" file alone is worse, not skipped', async () => {
    const { file } = await take('after', {})
    const [b, a] = [baseline, file].map((path) => parse(readFileSync(path, 'utf8')))
    a.data.get('H1').get('/about/').delete('referrer-policy')
    a.data.get('P1').delete('/data.json')
    a.data.get('S1').delete('/fr/')
    const { worse } = compare(b, a)
    for (const start of ['H1 /about/ referrer-policy', 'P1 /data.json', 'S1 /fr/']) assert.ok(worse.some((text) => text.startsWith(start)), start)
  })
})

describe('the same or stronger', () => {
  const H = { csp: 'content-security-policy', rp: 'referrer-policy', pp: 'permissions-policy', xfo: 'x-frame-options', hsts: 'strict-transport-security', coop: 'cross-origin-opener-policy' }
  const CASES = [
    // [header, before, after, passes]
    [H.csp, "default-src 'self'", "default-src 'none'", true],
    [H.csp, "default-src 'self'", "default-src 'self'; img-src *", false],
    [H.csp, "img-src 'self' https://a.test", "img-src 'self'", true],
    [H.csp, "img-src 'self'", "default-src 'self'", true],
    [H.csp, "img-src 'self'", "script-src 'self'", false],
    [H.csp, "default-src 'self'; frame-ancestors 'none'", "default-src 'self'", false],
    [H.csp, 'img-src *', 'img-src https://a.test', true],
    [H.csp, 'img-src *', 'img-src data:', false],
    [H.csp, "script-src 'self' 'unsafe-inline' 'sha256-AbC='", "script-src 'self' 'unsafe-inline'", false],
    [H.csp, "script-src 'self' 'unsafe-inline'", "script-src 'self' 'unsafe-inline' 'sha256-AbC='", false],
    [H.csp, "script-src 'sha256-AbC='", "script-src 'sha256-abc='", false],
    [H.csp, "script-src 'nonce-x' 'strict-dynamic' https://a.test", "script-src 'nonce-x' https://a.test", false],
    [H.csp, "child-src 'self'; script-src https://a.test", "script-src https://a.test; frame-src 'self'", false],
    [H.csp, 'upgrade-insecure-requests', "default-src 'self'", false],
    [H.csp, "img-src 'self'", "img-src *; img-src 'self'", false],
    [H.csp, "img-src 'self'", "font-src 'self', img-src 'self'", true],
    [H.csp, "img-src 'self', font-src 'self'", "img-src 'self'", false],
    [H.rp, 'strict-origin-when-cross-origin', 'no-referrer', true],
    [H.rp, 'strict-origin-when-cross-origin', 'unsafe-url', false],
    [H.rp, 'strict-origin-when-cross-origin', 'nonsense', false],
    ['x-content-type-options', 'nosniff, nosniff', 'nosniff', true],
    [H.pp, 'camera=(), geolocation=()', 'geolocation=(), camera=(), usb=()', true],
    [H.pp, 'camera=(), geolocation=()', 'camera=()', false],
    [H.pp, 'camera=()', 'camera=(self)', false],
    [H.pp, 'camera=(self "https://a.test")', 'camera=(self)', true],
    [H.pp, 'camera=*', 'camera=(self)', true],
    [H.xfo, 'SAMEORIGIN', 'DENY', true],
    [H.xfo, 'DENY', 'SAMEORIGIN', false],
    [H.xfo, 'SAMEORIGIN', 'ALLOW-FROM https://a.test', false],
    [H.hsts, 'max-age=31536000', 'max-age=63072000', true],
    [H.hsts, 'max-age=63072000', 'max-age=31536000', false],
    [H.hsts, 'max-age=31536000; includeSubDomains', 'max-age=63072000', false],
    [H.hsts, 'max-age=31536000; preload', 'max-age=63072000', false],
    [H.hsts, 'max-age=300', 'max-age=300', false],
    [H.hsts, 'max-age=31536000 || max-age=31536000', 'max-age=31536000 || max-age=31536000', false],
    [H.pp, '-', 'camera=*', false],
    [H.pp, '-', 'camera=()', true],
    [H.hsts, 'max-age=31536000; includeSubDomains || max-age=15552000', 'max-age=31536000', false],
    [H.hsts, 'max-age=31536000; preload || max-age=15552000', 'max-age=31536000', false],
    [H.hsts, '-', 'max-age=15552000', true],
    [H.hsts, '-', 'max-age=0', false],
    [H.hsts, '-', 'max-age=31536000 || max-age=31536000', false],
    [H.coop, '-', 'same-origin || same-origin', false],
    [H.pp, 'camera=()', 'camera=(), geolocation=*', false],
    [H.pp, 'camera=()', 'camera=(), geolocation=(self)', true],
    [H.coop, 'same-origin-allow-popups', 'same-origin', true],
    [H.coop, 'same-origin', 'same-origin-allow-popups', false],
    [H.coop, '-', 'same-origin', true],
    [H.coop, 'same-origin', '-', false],
  ]
  for (const [name, was, now, passes] of CASES) {
    test(`${name}: ${was} → ${now} ${passes ? 'passes' : 'fails'}`, () => assert.equal(judgeHeader(name, was, now) === null, passes, String(judgeHeader(name, was, now))))
  }

  const CACHES = [
    // [before, after, error page, passes]
    ['-', 'public, max-age=0, must-revalidate', false, true],
    ['-', 'no-store', false, false],
    ['no-store', 'max-age=600', false, false],
    ['no-cache', 'max-age=0', false, true],
    ['max-age=600', 'max-age=600, s-maxage=60', false, false],
    ['max-age=600', 'no-cache, max-age=600', false, false],
    ['public, max-age=600, immutable', 'public, max-age=600', false, false],
    ['no-transform', 'max-age=0', false, false],
    ['no-transform', 'no-transform, max-age=0, no-transform', false, false],
    ['max-age=600', 'max-age=0, max-age=600', false, false],
    ['max-age=600', 'private, max-age=600', false, false],
    ['no-store', 'max-age=0, must-revalidate', true, true],
    ['no-store', 'max-age=0, s-maxage=60', true, false],
  ]
  for (const [was, now, isError, passes] of CACHES) {
    test(`cache${isError ? ' of an error page' : ''}: ${was} → ${now} ${passes ? 'passes' : 'fails'}`, () => assert.equal(judgeCache(was, now, isError) === null, passes, String(judgeCache(was, now, isError))))
  }

  test('a type may be renamed or gain its charset, never lose or swap one', () => {
    for (const [was, now] of [['application/javascript', 'text/javascript; charset=utf-8'], ['text/xml', 'application/xml'], ['audio/x-m4a', 'audio/mp4'], ['application/octet-stream', 'text/csv; charset=utf-8'], ['text/html; charset=UTF-8', 'text/html;charset=utf-8']]) assert.equal(judgeType(was, now), null, `${was} → ${now}`)
    for (const [was, now] of [['application/rss+xml', 'application/xml'], ['text/html; charset=utf-8', 'text/html'], ['text/csv; charset=utf-8', 'text/csv; charset=latin1'], ['application/octet-stream', 'text/html']]) assert.notEqual(judgeType(was, now), null, `${was} → ${now}`)
  })
})

describe('reading', () => {
  test('a denied name, and its near misses', () => {
    for (const path of ['/a.json', '/.env', '/x/.git/HEAD', '/app.js.map', '/README.md', '/readme.txt', '/work/a.html', '/drafts/a.html', '/_drafts/a.html', '/build-notes.txt', '/_headers']) assert.ok(isDenied(path), path)
    for (const path of ['/a.js', '/workshop/', '/jsonld.html', '/readme.html', '/draft-picks/', '/todo/index.html', '/']) assert.ok(!isDenied(path), path)
    assert.ok(!isDenied('/v1/spec.json', ['/*/spec.json']))
    assert.ok(isDenied('/v1/x/spec.json', ['/*/spec.json']))
    assert.ok(isDenied('/.v1/spec.json', ['/*/spec.json']))
    assert.ok(isDenied('/work/spec.json', ['/*/spec.json']))
  })

  test('addresses in a page: not in comments or scripts, every srcset entry, quotes with > in them', () => {
    const found = addressesIn(`<!-- <a href="/no1"> --><script src="/s.js">var x = '<a href="/no2">'</script><img alt="a > b" src='/i.png' srcset="/i-1.png 1x, /i-2.png 2x"><link rel=preconnect href="https://x.test"><a href=/plain><object data="/o.svg"></object><meta http-equiv="refresh" content="0; url=/next"><form action="/find"></form><form method=post action="/send"></form>`).map(([address]) => address)
    assert.deepEqual(found, ['/s.js', '/i.png', '/i-1.png', '/i-2.png', '/plain', '/o.svg', '/next', '/find'])
  })

  test('a file over the limit is judged by its start and its whole length', async () => {
    play = { copy: 'nginx', dns: {}, change: (host, path, reply) => ({ ...reply, body: 'x'.repeat(6 * 1024 * 1024) }) }
    const way = net()
    const { body, length } = await way.get(`https://${SITE}/big`)
    const stated = play.change
    play.change = (...args) => ({ ...stated(...args), chunked: true })
    const chunked = await way.get(`https://${SITE}/big`)
    way.close()
    assert.deepEqual([chunked.body.length, chunked.length], [body.length, length], 'the same when it came with no stated length')
    assert.equal(body.length, 5 * 1024 * 1024)
    assert.equal(length, 6 * 1024 * 1024)
  })
})
