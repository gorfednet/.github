#!/usr/bin/env node
/**
 * Did a static site lose anything when it moved to its Cloudflare Worker? (row 3.69)
 *
 *   site-move-check.mjs before <site> --build <dir> [--out <file>] [--pause <ms>] [--also <path>]... [--other <host>]... [--name <dns name>]...
 *   site-move-check.mjs after <site> --build <dir> [--before <file>] [--out <file>] [--pause <ms>] [--at <preview address>] [--gone <address>]...
 *   site-move-check.mjs compare <before file> <after file>
 *
 * before and after each read the live site and write one plain file: a line for every
 * thing read, tab-separated (checklist line, what was read, which part, value). compare
 * fails on any line lost or changed for the worse. docs/site-deploy.md says when to run
 * each. The checklist lines:
 *
 *   S1 addresses  S2 redirects  S3 not found  S4 robots.txt  S5 content and types
 *   S7 noindex    S8 cache and load time      H1 security headers  H2 no open CORS
 *   P1 nothing private published  C1 TLS     C2 same bytes as the build
 *   C4 DNS records                D1 other hosts
 *
 * What a script can't read is printed as "by hand" and is never a pass.
 *
 * Exit 0: nothing lost. 1: something is worse. 2: it could not tell (network, a missing or
 * cut-off file, too little read). A read that could not finish writes no file.
 *
 * It never uses this machine's DNS. Names are resolved over HTTPS at 1.1.1.1, and it stops
 * before the first page unless six hosts that an ad-blocking resolver hides get a public
 * address the same way. It reads public pages only: no token, no account, nothing changed.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { isIPv4 } from 'node:net'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import tls from 'node:tls'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { decodeEntities, headOf, metaValues, titles } from '../templates/verification-kit/lib/htmlHead.mjs'
import { CANARY_HOSTS, notPublic } from '../templates/verification-kit/lib/publicUpstream.mjs'
import { isMain } from './lib/isMain.mjs'

const FORMAT = 'site-move-check 1'
const FLEET = join(dirname(fileURLToPath(import.meta.url)), '..', 'fleet.json')
/** Past this, a body with a stated length is compared by its first bytes and that length. */
const BODY_LIMIT = 5 * 1024 * 1024
/** More addresses than this is an error, never a list quietly cut short. */
const MAX_ADDRESSES = 8000

/** It could not tell. Never to be read as "nothing was lost". */
export class CannotTell extends Error {}

// ---------------------------------------------------------------- the network

const DNS_TYPES = { A: 1, NS: 2, CNAME: 5, SOA: 6, MX: 15, TXT: 16, AAAA: 28, DS: 43, CAA: 257 }

/**
 * The way out. Every option is for the tests' stand-in server; the command line sets none
 * of them, and no environment variable does either.
 */
export function publicNet({
  resolver = 'https://1.1.1.1/dns-query',
  dial = (address, scheme) => ({ host: address, port: scheme === 'http' ? 80 : 443 }),
  ca,
  pause = 50,
  retryPause = 2000,
  timeout = 20_000,
  clock = () => performance.now(),
} = {}) {
  const agents = { http: new http.Agent({ keepAlive: true, maxSockets: 1 }), https: new https.Agent({ keepAlive: true, maxSockets: 1 }) }
  const addresses = new Map()

  function exchange(url, target, { headers = {}, fresh = false, limit = BODY_LIMIT } = {}) {
    const scheme = url.protocol.slice(0, -1)
    return new Promise((resolve, reject) => {
      const started = clock()
      const req = (scheme === 'http' ? http : https).request({
        ...target,
        ...(isIPv4(url.hostname) ? {} : { servername: url.hostname }),
        ca,
        path: url.pathname + url.search,
        headers: { host: url.host, 'user-agent': 'Mozilla/5.0 (compatible; site-move-check)', accept: '*/*', 'accept-encoding': 'identity', ...headers },
        agent: fresh ? false : agents[scheme],
        signal: AbortSignal.timeout(timeout * 6),
        timeout,
      })
      req.on('timeout', () => req.destroy(new Error(`no answer in ${timeout / 1000} s`)))
      req.on('error', reject)
      req.on('response', (res) => {
        const chunks = []
        let size = 0
        const length = /^\d+$/.test(res.headers['content-length'] ?? '') ? Number(res.headers['content-length']) : null
        const done = (whole) => {
          const body = Buffer.concat(chunks)
          resolve({ status: res.statusCode, headers: res.headersDistinct, body: body.subarray(0, limit), length: whole ? size : length, ms: clock() - started })
        }
        // A body shorter than its stated length ends here too.
        res.on('error', reject)
        res.on('data', (chunk) => {
          chunks.push(chunk)
          size += chunk.length
          if (size > limit && length !== null) {
            done(false)
            res.destroy()
          }
        })
        res.on('end', () => {
          const encoding = res.headers['content-encoding']
          if (encoding && encoding !== 'identity') reject(new Error(`the body came back ${encoding}-encoded, though identity was asked for`))
          else done(true)
        })
      })
      req.end()
    })
  }

  async function insist(what, attempt) {
    for (let tries = 1; ; tries += 1) {
      let answer = null
      let why = null
      try {
        answer = await attempt()
      } catch (error) {
        why = error.code ?? error.message
      }
      if (answer && answer.status !== 429 && answer.status < 500) return answer
      if (tries === 3) {
        if (answer) return answer
        throw new CannotTell(`${what} could not be read in 3 tries (${why}). Nothing was written.`)
      }
      await sleep(retryPause)
    }
  }

  async function dns(name, type) {
    const url = new URL(resolver)
    url.searchParams.set('name', name)
    url.searchParams.set('type', type)
    const port = Number(url.port || 443)
    const answer = await insist(`DNS for ${name} ${type}`, () => exchange(url, { host: url.hostname, port }, { headers: { accept: 'application/dns-json' } }))
    let reply = null
    try {
      reply = JSON.parse(answer.body.toString())
    } catch {
      // Judged below: no reply is not an answer of "no record".
    }
    if (answer.status !== 200 || (reply?.Status !== 0 && reply?.Status !== 3) || reply.TC) {
      throw new CannotTell(`DNS for ${name} ${type} gave no usable answer (HTTP ${answer.status}, DNS status ${reply?.Status ?? 'none'}).`)
    }
    return (reply.Answer ?? []).filter((record) => record.type === DNS_TYPES[type]).map((record) => record.data)
  }

  async function addressOf(host) {
    if (!addresses.has(host)) {
      const [address] = await dns(host, 'A')
      if (!address) throw new CannotTell(`${host} has no address in public DNS.`)
      if (notPublic(address)) throw new CannotTell(`${host} resolves to ${address}, which is not a public address.`)
      addresses.set(host, address)
    }
    return addresses.get(host)
  }

  return {
    dns,
    async get(url, options) {
      const to = new URL(url)
      const address = await addressOf(to.hostname)
      await sleep(pause)
      return insist(String(url), () => exchange(to, dial(address, to.protocol.slice(0, -1)), options))
    },
    async canary() {
      for (const host of CANARY_HOSTS) await addressOf(host)
      return `${CANARY_HOSTS.length} of ${CANARY_HOSTS.length} hosts that a filter hides had a public address at ${new URL(resolver).host}`
    },
    /** 'accepted', 'refused' (the server said so), or 'unclear <code>'. */
    async handshake(host, version) {
      const target = dial(await addressOf(host), 'https')
      const once = () => new Promise((resolve) => {
        const socket = tls.connect({ ...target, servername: host, ca, minVersion: version, maxVersion: version, ciphers: 'DEFAULT:@SECLEVEL=0', timeout })
        const settle = (verdict) => {
          socket.destroy()
          resolve(verdict)
        }
        socket.on('secureConnect', () => settle('accepted'))
        socket.on('timeout', () => settle('unclear timeout'))
        // Only the server's own alert counts. This machine refusing to try is not a refusal.
        socket.on('error', (error) => settle(error.code === 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION' ? 'refused' : `unclear ${error.code ?? error.message}`))
      })
      let verdict = 'unclear'
      for (let tries = 0; tries < 3 && verdict.startsWith('unclear'); tries += 1) {
        await sleep(tries === 0 ? pause : retryPause)
        verdict = await once()
      }
      return verdict
    },
    close() {
      agents.http.destroy()
      agents.https.destroy()
    },
  }
}

// ---------------------------------------------------------------- the build

/** What site-deploy.sh never publishes from a build; asked for by name all the same. */
const ENGINE_FILES = new Set(['_headers', '_redirects', '_worker.js', '.build-sha', '.deploy-env'])
/** The upload guard's list (pages_guard in site-deploy.sh), and source maps. */
const DENIED_EXTENSION = /\.(?:env|log|sql|md|json|lock|key|pem|config|ini|bak|backup|old|tmp|map)$/i
const DRAFT = /(?:^|\/)_?drafts?\/|(?:^|\/)(?:readme|changelog|todo|build[-_]?(?:notes?|info|log))(?:\.(?!html$)[^/]*)?$/i
const ALWAYS_ASKED = ['.git/HEAD', '.git/config', '.env', '.DS_Store', 'README.md', 'package.json', 'node_modules/', 'work/', ...ENGINE_FILES]

/** The row's allow globs, read as site-deploy.sh reads them: * is one segment, never a leading dot. */
const globs = (allow) =>
  allow.map((glob) => new RegExp(`^${glob.split('/').map((s) => (s.startsWith('*') ? '(?![.])' : '') + s.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '[^/]*')).join('/')}$`))

const neverAllowed = (rel) => /^work(?:\/|$)/.test(rel) || ENGINE_FILES.has(rel)
const isAllowed = (path, allow) => !neverAllowed(path.slice(1)) && globs(allow).some((glob) => glob.test(path))

export function isDenied(path, allow = []) {
  const rel = path.replace(/^\//, '')
  if (neverAllowed(rel)) return true
  if (isAllowed(`/${rel}`, allow)) return false
  return rel.split('/').some((part) => part.startsWith('.') || part === 'node_modules') || DENIED_EXTENSION.test(rel) || DRAFT.test(rel)
}

export function workerRow(site, fleet = FLEET) {
  const projects = JSON.parse(readFileSync(fleet, 'utf8')).projects
  const row = projects.find((project) => project.slug?.split('/').at(-1) === site)?.worker
  return { found: row !== undefined, allow: row?.allow ?? [], exclude: row?.exclude ?? [] }
}

/** The short form of an .html address, as a Worker writes it: /x.html → /x or /x/, /x/index.html → /x/. */
const shortForms = (path) => (/(?:^|\/)index\.html$/.test(path) ? [path.slice(0, -'index.html'.length)] : path.endsWith('.html') ? [path.slice(0, -5), `${path.slice(0, -5)}/`] : [])

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex').slice(0, 32)
/** A body as one value: its first bytes' hash and its whole length. */
const digest = (body, length) => `${sha(body)} ${length ?? 'unknown'} bytes`
const decoded = (path) => {
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}
const asPath = (rel) => new URL(`/${rel.replace(/[%#?\\]/g, (c) => encodeURIComponent(c))}`, 'https://x').pathname

function readBuild(dir, allow) {
  const files = []
  const walk = (at) => {
    for (const entry of readdirSync(join(dir, at), { withFileTypes: true })) {
      const rel = at ? `${at}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(rel)
      else if (entry.isFile()) files.push(rel)
      else throw new CannotTell(`${rel} in the build is a link or a special file, so what the site holds can't be listed.`)
    }
  }
  try {
    walk('')
  } catch (error) {
    throw error instanceof CannotTell ? error : new CannotTell(`the build ${dir} could not be read (${error.code ?? error.message}).`)
  }
  files.sort()
  if (!files.includes('index.html')) throw new CannotTell(`${dir} holds no index.html, so it isn't the site's build.`)
  const byAddress = new Map()
  const listed = []
  const denied = []
  const print = createHash('sha256')
  for (const rel of files) {
    const bytes = readFileSync(join(dir, rel))
    if (!ENGINE_FILES.has(rel) && !rel.endsWith('.DS_Store')) print.update(`${rel}\0${sha(bytes)}\0`)
    if (isDenied(rel, allow)) {
      denied.push(rel)
      continue
    }
    const value = digest(bytes.subarray(0, BODY_LIMIT), bytes.length)
    byAddress.set(asPath(rel), value)
    if (rel === '404.html' || rel === '500.html') continue
    listed.push(asPath(rel))
    if (/(?:^|\/)index\.html$/.test(rel)) {
      const folder = asPath(rel.slice(0, -'index.html'.length))
      byAddress.set(folder, value)
      listed.push(folder)
    } else if (rel.endsWith('.html')) byAddress.set(asPath(rel.slice(0, -'.html'.length)), value)
  }
  return { byAddress, listed, denied, print: print.digest('hex').slice(0, 32) }
}

// ---------------------------------------------------------------- reading a page

const ATTRIBUTES = `(?:"[^"]*"|'[^']*'|[^'">])*`

/** Every address a page names, each with its role. */
export function addressesIn(html) {
  const found = []
  const bare = html.replace(/<!--[\s\S]*?-->/g, '').replace(new RegExp(`(<script\\b${ATTRIBUTES}>)[\\s\\S]*?</script>`, 'gi'), '$1')
  for (const [, tag, inside] of bare.matchAll(new RegExp(`<([a-z][a-z0-9-]*)(${ATTRIBUTES})>`, 'gi'))) {
    const at = {}
    for (const [, name, double, single, plain] of inside.matchAll(/([a-z][a-z:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)) {
      at[name.toLowerCase()] ??= decodeEntities(double ?? single ?? plain)
    }
    const rel = (at.rel ?? '').toLowerCase().split(/\s+/)
    if (rel.includes('preconnect') || rel.includes('dns-prefetch')) continue
    let role = 'link'
    if (rel.includes('canonical')) role = 'canonical'
    else if (rel.includes('alternate') && at.hreflang) role = 'hreflang'
    else if (rel.includes('alternate') && /rss|atom/i.test(at.type ?? '')) role = 'feed'
    const refresh = (at['http-equiv'] ?? '').toLowerCase() === 'refresh' ? /url\s*=\s*['"]?([^'"]+)/i.exec(at.content ?? '')?.[1] : null
    const form = (at.method ?? 'get').toLowerCase() === 'get' ? at.action : null
    for (const value of [at.href, at['xlink:href'], at.src, at.poster, tag.toLowerCase() === 'object' ? at.data : null, form, refresh]) if (value) found.push([value, tag.toLowerCase() === 'base' ? 'base' : role])
    for (const part of (at.srcset ?? '').split(/,\s+/)) if (part.trim()) found.push([part.trim().split(/\s+/)[0], role])
  }
  for (const key of ['og:image', 'twitter:image']) for (const value of metaValues(headOf(html), key)) found.push([decodeEntities(value), 'share'])
  return found
}

const SECURITY = [
  'content-security-policy',
  'x-content-type-options',
  'referrer-policy',
  'permissions-policy',
  'x-frame-options',
  'strict-transport-security',
  'cross-origin-opener-policy',
]
const line = (value) => String(value).replace(/\s+/g, ' ').trim() || '-'
/** A header as sent: "-" when absent, and " || " between two that were sent separately. */
const sent = (answer, name) => line((answer.headers[name] ?? []).join(' || '))

// ---------------------------------------------------------------- before and after

const MISSING = 'no-such-file-site-move-check'
const NO_PAGE = '/no-such-page-site-move-check'
const NOT_FOUND = [...['js', 'css', 'png', 'woff2', 'pdf'].map((type) => `/${MISSING}.${type}`), NO_PAGE, '/no-such-folder-site-move-check/page/', '/404.html', '/404', '/500.html', '/500']
/** Names mail and its checks commonly live under. The zone's full list is read by hand. */
const COMMON_NAMES = ['_dmarc', '_domainkey', '_mta-sts', '_smtp._tls', 'mail', 'send', ...['default', 'google', 'selector1', 'selector2', 'k1', 'k2', 'k3', 's1', 's2', 'fm1', 'fm2', 'fm3', 'resend', 'protonmail', 'protonmail2', 'protonmail3'].map((s) => `${s}._domainkey`)]

async function readSite(kind, site, options, net, say) {
  const { build: dir, at = null, gone = [], other = [], name: names = [], also = [], before = null, fleet } = options
  const { found, allow, exclude } = workerRow(site, fleet)
  if (!found && kind === 'after') throw new CannotTell(`${site} has no "worker" key in fleet.json, so what it may publish is not known. Is this clone up to date?`)
  if (!found) say(`${site} has no "worker" key in fleet.json yet: nothing is on its allow list.`)
  const build = readBuild(dir, allow)
  const own = `https://${site}`
  const base = at ?? own
  const rows = []
  const put = (id, subject, part, value) => rows.push([id, subject, part, line(value)])
  const earlier = (id) => [...(before?.get(id)?.keys() ?? [])]
  const excluded = (path) => ['/work', ...exclude].some((x) => path === x || path.startsWith(`${x}/`))

  const proof = await net.canary()

  /** An answer to keep. A rate limit says nothing about the site, and a "before" of an error is nothing to compare with. */
  const kept = (answer, what) => {
    const failing = answer.status === 429 || answer.headers['cf-mitigated'] || (kind === 'before' && answer.status >= 500)
    if (failing) throw new CannotTell(`${what} answered ${answer.headers['cf-mitigated'] ? 'with a challenge' : answer.status}, three times if it was an error, so it was not really read. Try again later, or with a longer --pause.`)
    return answer
  }
  const get = async (path, options_) => kept(await net.get(new URL(path, base), options_), path)
  /** Status, and for a redirect where it goes, as an address on the site's own domain. */
  const answerOf = (answer, asked) => {
    const to = answer.headers.location?.[0]
    if (answer.status < 300 || answer.status > 399 || !to) return String(answer.status)
    if (!URL.canParse(to, asked)) return `${answer.status} to an address that can't be read`
    const url = new URL(to, asked)
    if (url.origin === new URL(base).origin) return `${answer.status} ${own}${url.pathname}${url.search}`
    // A sign-in redirect carries a fresh token in its query each time.
    return `${answer.status} ${url.origin}${url.pathname}${url.hostname === site ? url.search : ''}`
  }
  const read = async (path) => {
    const answer = await get(path)
    return { answer, value: answerOf(answer, new URL(path, base)) }
  }

  // Which copy is this? A "before" taken from the Worker would compare the Worker with itself.
  const home = await read('/')
  const copy = sent(home.answer, 'x-site-copy')
  if (kind === 'before' && copy !== '-') throw new CannotTell(`${site} is already served by its Worker (x-site-copy: ${copy}), so this is not a "before".`)
  if (kind === 'after' && !at && copy !== 'worker') throw new CannotTell(`${site} is not served by its Worker yet (no x-site-copy: worker), so this is not an "after".`)
  if (home.value !== '200') throw new CannotTell(`${site}/ answered ${home.value}, not 200.`)
  if (kind === 'before' && digest(home.answer.body, home.answer.length) !== build.byAddress.get('/')) {
    throw new CannotTell(`${site}/ is not the index.html in ${dir}. Use the build of the release that is live.`)
  }
  put('move', '/', 'copy', copy)

  // The list of addresses: sitemaps, the build, what was asked for, what "before" had, and links.
  const roles = new Map()
  const queue = []
  const add = (address, from, role) => {
    let url
    try {
      url = new URL(address, from)
    } catch {
      return
    }
    if (!/^https?:$/.test(url.protocol) || (url.hostname !== site && url.origin !== base) || url.pathname.startsWith('/cdn-cgi/') || url.pathname === '/robots.txt') return
    const path = url.pathname + url.search
    if (!roles.has(path)) {
      roles.set(path, new Set())
      queue.push(path)
      if (roles.size > MAX_ADDRESSES) throw new CannotTell(`more than ${MAX_ADDRESSES} addresses on ${site}. Reading only some of them would not be an answer.`)
    }
    roles.get(path).add(role)
  }

  const robots = await read('/robots.txt')
  put('S4', '/robots.txt', 'answer', robots.value)
  put('S4', '/robots.txt', 'body', digest(robots.answer.body, robots.answer.length))
  put('S4', '/robots.txt', 'build', digest(robots.answer.body, robots.answer.length) === build.byAddress.get('/robots.txt') ? 'same' : 'differs')
  const named = robots.value === '200' ? [...robots.answer.body.toString().matchAll(/^\s*sitemap:\s*(\S+)/gim)].map((m) => m[1]) : []
  const maps = new Set(named.length > 0 ? named : ['/sitemap.xml'])
  let listedPages = 0
  const listedAt = (address) => {
    if (!URL.canParse(address, own)) throw new CannotTell(`a sitemap address can't be read: ${address}`)
    return new URL(address, own)
  }
  for (const map of maps) {
    const url = listedAt(map)
    if (url.hostname !== site) throw new CannotTell(`the sitemap ${map} is on another host.`)
    const { answer, value } = await read(url.pathname + url.search)
    if (value !== '200') throw new CannotTell(`the sitemap ${url.pathname} answered ${value}.`)
    const xml = answer.body.toString()
    const locs = [...xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]]+?)\s*(?:\]\]>)?\s*<\/loc>/gi)].map((m) => decodeEntities(m[1]))
    if (locs.length === 0) throw new CannotTell(`the sitemap ${url.pathname} lists nothing.`)
    add(url.pathname + url.search, own, 'sitemap file')
    const index = /<sitemapindex\b/i.test(xml)
    for (const loc of locs) {
      const there = listedAt(loc)
      if (there.hostname !== site) throw new CannotTell(`the sitemap ${url.pathname} lists ${loc}, on another host.`)
      if (index) maps.add(loc)
      else {
        add(loc, own, 'sitemap')
        listedPages += 1
      }
    }
    for (const [address, role] of addressesIn(xml)) if (role === 'hreflang') add(address, own, role)
  }
  if (listedPages === 0) throw new CannotTell(`the sitemaps of ${site} list no page.`)
  add('/', own, 'home')
  for (const path of build.listed) add(path, own, 'build')
  for (const path of [...also, ...earlier('S1')]) add(path, own, 'asked for')

  // Names that must never be public: always these, and every one the build holds. A Worker
  // sends /x.html on to /x, so a page is asked for at its short forms too.
  const secret = [...ALWAYS_ASKED, ...build.denied].map(asPath)
  for (const path of new Set([...secret, ...secret.flatMap(shortForms), ...earlier('P1')])) {
    const { value } = await read(path)
    put('P1', path, 'answer', value === '200' && isAllowed(decoded(path), allow) ? '200 allowed' : value)
    // Public today: the move may not lose it, so it is read and compared like any other file.
    if (value === '200') add(path, own, 'build')
  }

  /** The lines for a page, a file, or a "not found" page. */
  const describe = (path, answer, isPage) => {
    const isRobots = path === '/robots.txt'
    const value = digest(answer.body, answer.length)
    const type = sent(answer, 'content-type')
    if (!isRobots) put('S5', path, 'body', value)
    put('S5', path, 'type', type)
    if (/^text\/html/i.test(type) && isPage) {
      const html = answer.body.toString()
      const head = headOf(html)
      put('S5', path, 'title', titles(head).join(' | '))
      put('S5', path, 'description', metaValues(head, 'description').join(' | '))
      put('S5', path, 'share image', metaValues(head, 'og:image').join(' | '))
      const data = [...html.matchAll(/<script\b[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1])
      put('S5', path, 'structured data', data.length === 0 ? '-' : `${data.length} ${sha(data.join('\0'))}`)
    }
    put('S7', path, 'x-robots-tag', sent(answer, 'x-robots-tag'))
    put('S8', path, 'cache-control', sent(answer, 'cache-control').replaceAll(' || ', ', '))
    for (const header of SECURITY) put('H1', path, header, sent(answer, header))
    put('H2', path, 'access-control-allow-origin', sent(answer, 'access-control-allow-origin'))
    // S4 judges its content: Cloudflare can add lines of its own to this one file.
    if (isRobots) return
    const want = build.byAddress.get(isPage ? path.split('?')[0] : '/404.html')
    if (kind === 'before' && isPage && want !== undefined && want !== value && /^text\/html/i.test(type)) {
      throw new CannotTell(`${path} is not the page in the build: an older release, or something edits it on the way. Settle that before the move.`)
    }
    put('C2', path, 'build', want === undefined ? 'not in the build' : want === value ? 'same' : 'differs')
  }

  if (robots.value === '200') describe('/robots.txt', robots.answer, true)

  const addTarget = (value) => {
    const to = /^\d+ (https?:\S+)$/.exec(value)?.[1]
    if (to) add(to, own, 'target')
  }
  let next = 0
  const crawl = async () => {
    for (; next < queue.length; next += 1) {
      const path = queue[next]
      if (next > 0 && next % 100 === 0) say(`${next} of ${queue.length} addresses read`)
      if (at && excluded(path)) {
        put('S1', path, 'answer', 'stays on nginx')
        continue
      }
      const { answer, value } = await read(path)
      put('S1', path, 'answer', value)
      if (value !== '200') {
        addTarget(value)
        continue
      }
      describe(path, answer, true)
      const type = sent(answer, 'content-type')
      if (/^(?:audio|video)\//i.test(type)) put('range', path, 'answer', (await get(path, { headers: { range: 'bytes=0-1' }, fresh: true })).status)
      if (!/^text\/html/i.test(type)) continue
      const found = addressesIn(answer.body.toString())
      const base_ = found.find(([, role]) => role === 'base')?.[0]
      const from = base_ && URL.canParse(base_, own + path) ? new URL(base_, own + path) : own + path
      for (const [address, role] of found) if (role !== 'base') add(address, from, role)
    }
  }
  await crawl()
  // One missing file of each type in each folder: cache rules are written by folder and type.
  const kinds = build.listed.filter((path) => /\.[a-z0-9]+$/i.test(path) && !path.endsWith('.html')).map((path) => path.replace(/[^/]*(\.[a-z0-9]+)$/i, `${MISSING}$1`))
  for (const path of new Set([...NOT_FOUND, ...kinds])) {
    const { answer, value } = await read(path)
    put('S3', path, 'answer', value)
    if (value === '404') describe(path, answer, false)
  }

  // Redirects, one request each, never followed. A folder without its slash goes to the folder.
  const folders = new Set([...roles.keys()].filter((path) => path.length > 1 && path.endsWith('/') && build.byAddress.has(path)))
  const hops = new Set([...folders].map((path) => path.slice(0, -1)))
  const deep = [...folders][0] ?? NO_PAGE
  if (folders.size > 0) hops.add(`${deep.slice(0, -1)}?a=1`)
  for (const path of earlier('S2')) if (path.startsWith('/')) hops.add(path)
  for (const path of hops) {
    const { value } = await read(path)
    put('S2', path, 'answer', value)
    addTarget(value)
  }
  await crawl()
  // Last: a page read early may be named as a canonical by one read late.
  for (const [path, set] of roles) put('S1', path, 'roles', [...set].sort().join(', '))
  if (!at) {
    const www = (await net.dns(`www.${site}`, 'A')).length > 0
    for (const path of ['/', `${deep}?a=1`]) {
      for (const from of [`http://${site}`, `https://www.${site}`, `http://www.${site}`]) {
        const url = new URL(path, from)
        put('S2', String(url), 'answer', !www && url.hostname !== site ? 'no such name' : answerOf(kept(await net.get(url), String(url)), url))
      }
    }
    for (const version of ['TLSv1', 'TLSv1.1', 'TLSv1.2']) {
      const verdict = await net.handshake(site, version)
      if (verdict.startsWith('unclear')) throw new CannotTell(`whether ${site} takes ${version} could not be told (${verdict}).`)
      put('C1', site, version, verdict)
    }
  }

  const pages = ['/', [...roles].find(([path, set]) => path !== '/' && set.has('sitemap'))?.[0]].filter(Boolean)
  for (const path of pages) {
    const times = []
    for (let n = 0; n < 5; n += 1) times.push((await get(path, { fresh: true })).ms)
    put('S8', path, 'load time', `${Math.round(times.sort((a, b) => a - b)[2])} ms, the middle of 5`)
  }

  if (!at) {
    let zone = site
    while ((await net.dns(zone, 'SOA')).length === 0) {
      zone = zone.split('.').slice(1).join('.')
      if (!zone.includes('.')) throw new CannotTell(`no zone was found for ${site}, so its DNS can't be compared.`)
    }
    const asked = new Set([site, `www.${site}`, zone, `www.${zone}`, ...COMMON_NAMES.map((n) => `${n}.${zone}`), ...names, ...earlier('C4')])
    for (const host of asked) {
      const alias = (await net.dns(host, 'CNAME')).join(' ; ')
      put('C4', host, 'CNAME', alias)
      // Where a name is another's alias, its addresses are the other's, and can change on their own.
      for (const type of ['A', 'AAAA', 'MX', 'TXT', 'NS', 'CAA', 'DS']) put('C4', host, type, alias ? 'as its CNAME' : (await net.dns(host, type)).sort().join(' ; '))
    }
    if (rows.find(([id, host, type]) => id === 'C4' && host === zone && type === 'NS')[3] === '-') throw new CannotTell(`${zone} showed no name servers, so its DNS was not really read.`)
    for (const host of new Set([...other, ...earlier('D1')])) {
      const url = new URL(`https://${host}/`)
      const answer = kept(await net.get(url), host)
      put('D1', host, 'answer', `${answerOf(answer, url)} ${sent(answer, 'content-type')} copy=${sent(answer, 'x-site-copy')}`)
    }
    for (const [n, address] of gone.entries()) {
      const url = new URL(address)
      // Numbered, not named: the address holds the account's name.
      put('S7', `Cloudflare address ${n + 1}`, 'gone', (await net.dns(url.hostname, 'A')).length === 0 ? 'no such name' : (await net.get(url)).status)
    }
  }
  return { head: { kind: at ? 'preview' : kind, site, build: build.print, dns: proof }, rows }
}

// ---------------------------------------------------------------- the file

export function write({ head, rows }, taken = new Date()) {
  const out = [`# ${FORMAT}`, `# kind ${head.kind}`, `# site ${head.site}`, `# build ${head.build}`, `# dns ${head.dns}`, `# taken ${taken.toISOString()}`, ...rows.map((row) => row.join('\t'))]
  return `${out.join('\n')}\n# end ${rows.length} lines\n`
}

/** The file as head and id → subject → part → value. Anything odd about it is an error. */
export function parse(text, from = 'the file') {
  const bad = (why) => new CannotTell(`${from} ${why}`)
  const lines = text.split('\n')
  if (lines[0] !== `# ${FORMAT}`) throw bad('was not written by this version of site-move-check.')
  const head = {}
  const data = new Map()
  let rows = 0
  let end = null
  for (const entry of lines.slice(1)) {
    if (entry === '') continue
    if (end !== null) throw bad('goes on after its last line.')
    if (entry.startsWith('# ')) {
      const [, key, value] = /^# (\S+) (.*)$/.exec(entry) ?? []
      if (key === 'end') end = Number.parseInt(value, 10)
      else head[key] = value
      continue
    }
    const [id, subject, part, value, ...extra] = entry.split('\t')
    if (value === undefined || extra.length > 0) throw bad(`has a line that isn't four parts: ${entry.slice(0, 80)}`)
    if (!data.has(id)) data.set(id, new Map())
    if (!data.get(id).has(subject)) data.get(id).set(subject, new Map())
    if (data.get(id).get(subject).has(part)) throw bad(`has the same line twice: ${id} ${subject} ${part}`)
    data.get(id).get(subject).set(part, value)
    rows += 1
  }
  if (end !== rows) throw bad(`is cut short or edited: it says ${end ?? 'no'} lines and holds ${rows}.`)
  for (const key of ['kind', 'site', 'build', 'dns', 'taken']) if (!head[key]) throw bad(`has no ${key}.`)
  return { head, data }
}

// ---------------------------------------------------------------- what counts as worse
// Each judge returns null, or why the second value is worse than the first.

/** Least to most strict. A value a browser doesn't know isn't on the list, so it only passes unchanged. */
const STRICTNESS = {
  'x-content-type-options': ['nosniff'],
  'x-frame-options': ['sameorigin', 'deny'],
  'referrer-policy': ['unsafe-url', 'no-referrer-when-downgrade', 'origin-when-cross-origin', 'origin', 'strict-origin-when-cross-origin', 'strict-origin', 'same-origin', 'no-referrer'],
  'cross-origin-opener-policy': ['unsafe-none', 'same-origin-allow-popups', 'same-origin'],
}

const FETCH = {
  'default-src': [],
  'child-src': ['default-src'],
  'connect-src': ['default-src'],
  'font-src': ['default-src'],
  'frame-src': ['child-src', 'default-src'],
  'img-src': ['default-src'],
  'manifest-src': ['default-src'],
  'media-src': ['default-src'],
  'object-src': ['default-src'],
  'script-src': ['default-src'],
  'script-src-elem': ['script-src', 'default-src'],
  'script-src-attr': ['script-src', 'default-src'],
  'style-src': ['default-src'],
  'style-src-elem': ['style-src', 'default-src'],
  'style-src-attr': ['style-src', 'default-src'],
  'worker-src': ['child-src', 'script-src', 'default-src'],
}
const SOURCE_LISTS = new Set([...Object.keys(FETCH), 'frame-ancestors', 'base-uri', 'form-action'])

const policies = (value) =>
  value
    .split(/,|\|\|/)
    .map((policy) => {
      const directives = new Map()
      for (const part of policy.split(';')) {
        const [name, ...tokens] = part.trim().split(/\s+/)
        // A browser keeps the first of two directives with one name.
        if (name && !directives.has(name.toLowerCase())) directives.set(name.toLowerCase(), tokens)
      }
      return directives
    })
    .filter((policy) => policy.size > 0)

/** The sources a directive really lets in, or null when nothing limits it. */
function sources(policy, name) {
  const from = [name, ...(FETCH[name] ?? [])].find((n) => policy.has(n))
  if (!from) return null
  let list = policy.get(from).map((token) => (/^'(?:nonce|sha\d+)-/i.test(token) ? token : token.toLowerCase()))
  list = list.filter((token) => token !== "'none'")
  // 'unsafe-inline' is ignored beside a nonce or hash, and hosts are beside 'strict-dynamic'.
  const pinned = list.some((token) => /^'(?:nonce|sha\d+)-/i.test(token))
  const dynamic = list.includes("'strict-dynamic'") && /^(?:script|worker|default)-src/.test(name)
  if (pinned || dynamic) list = list.filter((token) => token !== "'unsafe-inline'")
  if (dynamic) list = list.filter((token) => token.startsWith("'") && token !== "'self'")
  return list
}

const covers = (wide, token) => wide.includes(token) || (wide.includes('*') && (token === "'self'" || /^(?:https?|wss?):/.test(token) || /^[a-z0-9*]/.test(token)) && !/^(?!https?:|wss?:)[a-z][a-z0-9+.-]*:$/.test(token))

/** What `after` lets through that `before` did not, as one directive name, or null. */
function looser(before, after) {
  for (const name of SOURCE_LISTS) {
    const was = sources(before, name)
    if (was === null) continue
    const now = sources(after, name)
    if (now === null || now.some((token) => !covers(was, token))) return name
  }
  for (const [name, tokens] of before) {
    if (!SOURCE_LISTS.has(name) && after.get(name)?.join(' ') !== tokens.join(' ')) return name
  }
  return null
}

function judgeCsp(was, now) {
  const after = policies(now)
  for (const policy of policies(was)) {
    const found = after.map((candidate) => looser(policy, candidate))
    if (!found.includes(null)) return `its ${found[0] ?? 'policy'} can't be shown to be as strict`
  }
  return null
}

/** feature → the origins it is given to. */
const permissions = (value) =>
  new Map(
    value.split(/,(?![^(]*\))|\|\|/).filter((part) => part.includes('=')).map((part) => {
      const [name, ...rest] = part.trim().split('=')
      return [name.trim().toLowerCase(), rest.join('=').replace(/[()]/g, ' ').trim().split(/\s+/).filter(Boolean)]
    }),
  )

function judgePermissions(was, now) {
  const after = permissions(now)
  for (const [feature, given] of permissions(was)) {
    const list = after.get(feature)
    if (!list) return `${feature} is no longer limited`
    if (!given.includes('*') && list.some((origin) => !given.includes(origin))) return `${feature} is given to more than before`
  }
  const had = permissions(was)
  // Not named before means the browser's own default. That is the site itself for nearly all; the few open ones fail too, and a person decides.
  for (const [feature, list] of after) if (!had.has(feature) && list.some((origin) => origin !== 'self')) return `${feature} is given to other sites`
  return null
}

const HALF_A_YEAR = 15_552_000
const hsts = (value) => ({
  age: Number(/(?:^|;)\s*max-age\s*=\s*"?(\d+)"?\s*(?:;|$)/i.exec(value)?.[1] ?? 0),
  subdomains: /(?:^|;)\s*includeSubDomains\s*(?:;|$)/i.test(value),
  preload: /(?:^|;)\s*preload\s*(?:;|$)/i.test(value),
})

export function judgeHeader(name, was, now) {
  const onceOnly = name !== 'content-security-policy' && name !== 'permissions-policy'
  // The one header every moved site must have, once and for long, whatever it had before.
  if (name === 'strict-transport-security') {
    if (now === '-') return 'is missing, and every moved site sends it'
    if (/,|\|\|/.test(now)) return 'is sent more than once'
    if (hsts(now).age < HALF_A_YEAR) return 'lasts under 180 days'
  }
  if (was === '-') return name === 'permissions-policy' ? judgePermissions('', now) : onceOnly && /,|\|\|/.test(now) ? 'is sent more than once' : null
  if (was === now) return null
  if (now === '-') return 'is gone'
  if (name === 'content-security-policy') return judgeCsp(was, now)
  if (name === 'permissions-policy') return judgePermissions(was, now)
  // One value, whether it was sent once or twice alike. A browser may ignore two joined with a comma.
  if (/,|\|\|/.test(now)) return 'is sent more than once'
  const once = new Set(was.toLowerCase().split(/,|\|\|/).map((part) => part.trim()))
  // Of two that differ, a browser reads the first HSTS. The other headers then pass only unchanged.
  const first = once.size === 1 || name === 'strict-transport-security' ? [...once][0] : was
  if (name === 'strict-transport-security') {
    const [a, b] = [hsts(first), hsts(now)]
    if (b.age < a.age) return 'lasts a shorter time'
    if (a.subdomains && !b.subdomains) return 'no longer covers subdomains'
    return a.preload && !b.preload ? 'lost preload' : null
  }
  const order = STRICTNESS[name] ?? []
  const [from, to] = [order.indexOf(first.toLowerCase()), order.indexOf(now.toLowerCase())]
  return from >= 0 && to >= from ? null : "can't be shown to be as strict"
}

const DAY = 86_400
function cache(value) {
  const parts = value.toLowerCase().split(',').map((part) => part.trim())
  const seconds = (name) => parts.filter((part) => part.startsWith(`${name}=`)).map((part) => Number.parseInt(part.slice(name.length + 1).replaceAll('"', ''), 10) || 0)
  const has = (name) => parts.includes(name)
  const ages = seconds('max-age')
  const age = ages[0] ?? 0
  const stored = !has('no-store') && !has('no-cache')
  return { ages, browser: stored ? age : 0, edge: stored && !has('private') ? (seconds('s-maxage')[0] ?? age) : 0, has, repeats: parts.filter((part) => part === 'no-transform').length > 1 }
}

/** On a page or file, no shorter. On an error page, no longer: a kept 404 hides the fix. */
export function judgeCache(was, now, isError = false, isPage = false) {
  const [a, b] = [cache(was), cache(now)]
  if (new Set(b.ages).size > 1) return 'has two different max-age values (a _headers rule without "! Cache-Control")'
  if (b.repeats) return 'says no-transform twice'
  for (const word of isError ? ['no-transform'] : ['no-store', 'private', 'immutable', 'no-transform']) if (a.has(word) && !b.has(word)) return `lost ${word}`
  if (isError) return b.browser > a.browser || b.edge > a.edge ? 'an error page is now kept longer' : null
  if (b.browser < a.browser || b.edge < a.edge) return 'is kept a shorter time'
  // No rollback reaches a page that a browser keeps.
  if (isPage && !a.has('immutable') && (b.has('immutable') || b.browser > Math.max(a.browser, DAY))) return 'is a page that browsers now keep for more than a day'
  // Nothing was said before, and now storing is forbidden.
  return b.has('no-store') && !a.has('no-store') ? 'may no longer be stored' : null
}

/** Two names the standards give one type, and a charset stated where none was. */
const SAME_TYPE = { 'application/javascript': 'text/javascript', 'application/x-javascript': 'text/javascript', 'text/xml': 'application/xml', 'image/x-icon': 'image/vnd.microsoft.icon', 'audio/x-m4a': 'audio/mp4', 'audio/x-wav': 'audio/wav' }
export function judgeType(was, now) {
  const split = (value) => {
    const [type, ...rest] = value.toLowerCase().split(';').map((part) => part.trim())
    return { type: SAME_TYPE[type] ?? type, rest: rest.join(';').replaceAll('"', '') }
  }
  const [a, b] = [split(was), split(now)]
  // "Unknown" may get its name (nginx has none for .webmanifest, .csv or .ttf), but not become something a browser runs.
  if (a.type === 'application/octet-stream' && !/html|script|svg|xml/.test(b.type)) return null
  if (a.type !== b.type) return 'is another type'
  return a.rest === b.rest || (a.rest === '' && b.rest === 'charset=utf-8') ? null : 'has other parameters'
}

/** The analytics script, answered from the analytics host on nginx and on the Worker alike. */
const TRACKER = /^\/js\/(?:pa-[A-Za-z0-9_-]+|script)\.js(?:\?|$)/

const FAILING = /^(?:5\d\d|429)/

/** Every address-role that a search engine was given. Such an address may not turn into a redirect. */
const GIVEN = /\b(?:sitemap|canonical|hreflang|feed)\b/

// ---------------------------------------------------------------- compare

const REQUIRED = { after: ['S1', 'S2', 'S3', 'S4', 'S5', 'S7', 'S8', 'H1', 'H2', 'P1', 'C1', 'C2', 'C4'], preview: ['S1', 'S2', 'S3', 'S4', 'S5', 'S7', 'S8', 'H1', 'H2', 'P1', 'C2'] }

export function compare(before, after) {
  const { site, kind } = after.head
  const own = `https://${site}`
  const preview = kind === 'preview'
  if (before.head.kind !== 'before' || !(kind in REQUIRED)) throw new CannotTell(`compare takes a "before" file and then an "after" file, not "${before.head.kind}" and "${kind}".`)
  if (before.head.site !== site) throw new CannotTell(`the files are of two sites: ${before.head.site} and ${site}.`)
  if (before.head.build !== after.head.build) throw new CannotTell('the files are of two different builds, so a change could be the release and not the move. Take both on one release.')
  if (!(Date.parse(after.head.taken) > Date.parse(before.head.taken))) throw new CannotTell('the "after" file is not newer than the "before" file.')

  const counts = {}
  const worse = []
  const allowed = []
  const hand = []
  const was = (id, subject, part) => before.data.get(id)?.get(subject)?.get(part)
  const now = (id, subject, part) => after.data.get(id)?.get(subject)?.get(part)
  const subjects = (id) => new Set([...(before.data.get(id)?.keys() ?? []), ...(after.data.get(id)?.keys() ?? [])])
  const tell = (id, subject, part, why) => {
    counts[id] = (counts[id] ?? 0) + 1
    if (why) worse.push(`${id} ${subject} ${part}: ${why}`)
  }
  const shown = (a, b) => `\n      before: ${a ?? 'not read'}\n      after:  ${b ?? 'not read'}`
  /** Judge one part that both files must hold. `to` is where the address now leads. */
  const both = (id, subject, part, judge, to = subject) => {
    const [a, b] = [was(id, subject, part), now(id, to, part)]
    const why = a === undefined || b === undefined ? 'was not read both times' : judge(a, b)
    tell(id, subject, part, why && why + shown(a, b))
  }
  const same = (a, b) => (a === b ? null : 'changed')

  const copyBefore = was('move', '/', 'copy')
  const copyAfter = now('move', '/', 'copy')
  if (copyBefore !== '-') worse.push(`move / the "before" file was not taken from nginx (${copyBefore})`)
  if (!preview && copyAfter === 'worker') allowed.push('worker-mark: x-site-copy: worker on the domain')
  else if (!preview) worse.push(`move / the domain is not served by the Worker (${copyAfter})`)

  /** The lines every page, file and "not found" page has. */
  const describe = (path, to, isError) => {
    // Cloudflare's cache can hold an older release of a file with a long lifetime. The Worker then sends the new one.
    const older = was('C2', path, 'build') === 'differs' && now('C2', to, 'build') === 'same' && cache(was('S8', path, 'cache-control') ?? '').edge >= 3600 && !/^text\/html/i.test(was('S5', path, 'type') ?? '') && !GIVEN.test(was('S1', path, 'roles') ?? '')
    if (older) allowed.push(`older-copy: ${path} was not the file in the build and now is`)
    const content = older ? () => null : same
    if (path !== '/robots.txt') both('S5', path, 'body', content, to)
    both('S5', path, 'type', judgeType, to)
    for (const part of ['title', 'description', 'share image', 'structured data']) if (was('S5', path, part) !== undefined) both('S5', path, part, content, to)
    both('S8', path, 'cache-control', (a, b) => judgeCache(a, b, isError, /^text\/html/i.test(now('S5', to, 'type') ?? '')), to)
    for (const header of SECURITY) both('H1', path, header, (a, b) => judgeHeader(header, a, b), to)
    both('H2', path, 'access-control-allow-origin', (a, b) => {
      if (b === '-') return null
      if (!TRACKER.test(path) || a !== b) return 'lets other sites read it'
      allowed.push(`tracker-cors: ${path} says ${b}, as the analytics host has it`)
      return null
    }, to)
    if (path !== '/robots.txt') both('C2', path, 'build', (a, b) => (b === 'same' || (b === 'not in the build' && a === b) ? null : 'is not the file in the build'), to)
    both('S7', path, 'x-robots-tag', (a, b) => {
      const hidden = (value) => /\b(?:noindex|none)\b/i.test(value)
      // Cloudflare puts the engine's noindex on files, never on what the Worker's script answers.
      if (preview) return isError || hidden(b) || TRACKER.test(path) ? null : 'the preview can be indexed'
      if (!isError && GIVEN.test(was('S1', path, 'roles') ?? '') && hidden(b)) return 'an address search engines were given says noindex'
      return hidden(a) === hidden(b) ? null : hidden(b) ? 'says noindex now' : 'lost its noindex'
    }, to)
  }

  for (const path of before.data.get('S1')?.keys() ?? []) {
    const [a, b] = [was('S1', path, 'answer'), now('S1', path, 'answer')]
    const roles = was('S1', path, 'roles') ?? ''
    let to = path
    let why = null
    if (b === undefined) why = 'was not read after the move'
    else if (FAILING.test(a)) why = 'was already failing, so this is no "before" to compare with'
    else if (b === 'stays on nginx' && preview) {
      hand.push(`S1 ${path} is kept off the Worker: read it on the domain after the switch`)
      continue
    } else if (a !== b && a.replace(' http://', ' https://') !== b) {
      const [status, target] = b.split(' ')
      const path_ = target?.startsWith(`${own}/`) ? target.slice(own.length) : null
      if (a === '200' && status === '301' && shortForms(path).includes(path_) && !GIVEN.test(roles) && now('S1', path_, 'answer') === '200') {
        to = path_
        allowed.push(`short-html: ${path} goes to ${path_}`)
      } else if (a === '403' && b === '404' && (path.endsWith('/') || isDenied(decoded(path.split('?')[0])))) allowed.push(`denied-404: ${path} was 403 and is 404`)
      else if (a === '404' && b === '200') allowed.push(`found-now: ${path} was 404 and is a page`)
      else why = 'answers differently'
    } else if (a !== b) allowed.push(`https-redirect: ${path} went to http first and now does not`)
    tell('S1', path, 'answer', why && why + shown(a, b))
    const lost = roles.split(', ').filter((role) => !['target', 'asked for', '-'].includes(role) && !(now('S1', path, 'roles') ?? '').split(', ').includes(role))
    if (!why) tell('S1', path, 'roles', lost.length > 0 ? `is no longer named as: ${lost.join(', ')}` : null)
    if (a === '200' && !why) describe(path, to, false)
  }
  // An address that is new after the move has nothing to be compared with, except by these.
  for (const path of after.data.get('S1')?.keys() ?? []) {
    const target = now('S1', path, 'answer').split(' ')[1]
    if (target?.startsWith(`${own}/`)) {
      const at = target.slice(own.length)
      // Cloudflare's own paths are not the site's, and are not read.
      if (at.startsWith('/cdn-cgi/')) continue
      const there = now(at === '/robots.txt' ? 'S4' : 'S1', at, 'answer')
      tell('S2', path, 'one hop', there === '200' ? null : `leads to ${target}, which answers ${there ?? 'nothing that was read'}`)
    }
    if (was('S1', path, 'answer') !== '200' && now('S1', path, 'answer') === '200') {
      tell('H2', path, 'access-control-allow-origin', now('H2', path, 'access-control-allow-origin') === '-' ? null : 'lets other sites read it')
      for (const name of SECURITY) {
        const [a, b] = [was('H1', '/', name) ?? '-', now('H1', path, name) ?? '-']
        const why = judgeHeader(name, a, b)
        tell('H1', path, name, why && `${why}, beside the home page before the move${shown(a, b)}`)
      }
      tell('C2', path, 'build', now('C2', path, 'build') === 'same' ? null : 'is new after the move and is not a file in the build')
      if (!preview && /\b(?:noindex|none)\b/i.test(now('S7', path, 'x-robots-tag') ?? '')) tell('S7', path, 'x-robots-tag', 'says noindex')
    }
  }

  for (const from of subjects('S2')) {
    if (preview && !from.startsWith('/')) continue
    const [a, b] = [was('S2', from, 'answer'), now('S2', from, 'answer')]
    const url = new URL(from, own)
    const want = from.startsWith('/') ? `${own}${url.pathname}/${url.search}` : `${own}${url.pathname}${url.search}`
    let why = null
    const elsewhere = b?.startsWith(`301 ${own}/`) ? b.slice(4 + own.length) : null
    if (a === undefined || b === undefined) why = 'was not read both times'
    else if (b === 'no such name' && a === b) why = null
    // A folder the site sends somewhere else on purpose, before and after alike.
    else if (from.startsWith('/') && a === b && elsewhere && now('S1', elsewhere, 'answer') === '200') why = null
    else if (b !== `301 ${want}` && !(b === a && b === `308 ${want}` && url.protocol === 'http:')) why = `is not one 301 to ${want}`
    else if (a.startsWith('308 ') && b.startsWith('301 ')) allowed.push(`http-301: ${from} was 308 and is 301`)
    tell('S2', from, 'answer', why && why + shown(a, b))
  }

  for (const path of new Set([...NOT_FOUND, ...subjects('S3')])) {
    const b = now('S3', path, 'answer')
    // A type put on the allow list since "before" has files to miss now that it did not then.
    if (was('S3', path, 'answer') === undefined && !NOT_FOUND.includes(path)) tell('S3', path, 'answer', b === '404' ? null : 'must answer 404')
    else both('S3', path, 'answer', (a, b) => (FAILING.test(a) ? 'was already failing, so this is no "before" to compare with' : b === '404' ? null : 'must answer 404'))
    if (b !== '404') continue
    // With no 404 of its own before, it is held to the one every site has.
    const from = was('S3', path, 'answer') === '404' ? path : NO_PAGE
    const start = worse.length
    describe(from, path, true)
    for (let n = start; n < worse.length; n += 1) worse[n] = worse[n].replace(from, path)
  }

  both('S4', '/robots.txt', 'answer', same)
  if (preview) tell('S4', '/robots.txt', 'build', now('S4', '/robots.txt', 'build') === 'same' || was('S4', '/robots.txt', 'answer') !== '200' ? null : 'is not the file in the build')
  else both('S4', '/robots.txt', 'body', same)

  if (was('S4', '/robots.txt', 'answer') === '200' && now('S4', '/robots.txt', 'answer') === '200') describe('/robots.txt', '/robots.txt', false)

  for (const path of subjects('P1')) {
    const b = now('P1', path, 'answer')
    tell('P1', path, 'answer', b === undefined ? 'was not read after the move' : /^2\d\d$/.test(b) ? `is public (${b}) and is not on the site's allow list` : FAILING.test(b) ? `answered ${b}, so it can't be told` : null)
  }

  if (!preview) {
    for (const [path, parts] of before.data.get('S8') ?? []) {
      if (!parts.has('load time')) continue
      both('S8', path, 'load time', (a, b) => {
        const [x, y] = [Number.parseInt(a, 10), Number.parseInt(b, 10)]
        // Two reads of one page differ by this much on their own.
        return Number.isFinite(x) && Number.isFinite(y) && (y <= x * 1.5 || y - x <= 200) ? null : 'is slower'
      })
    }
    for (const version of ['TLSv1', 'TLSv1.1']) both('C1', site, version, (a, b) => (b === 'refused' ? null : 'must be refused'))
    both('C1', site, 'TLSv1.2', (a, b) => (b === 'accepted' ? null : 'must be accepted'))
    for (const host of subjects('C4')) for (const type of new Set([...(before.data.get('C4').get(host)?.keys() ?? []), ...(after.data.get('C4')?.get(host)?.keys() ?? [])])) both('C4', host, type, same)
    for (const host of subjects('D1')) both('D1', host, 'answer', same)
    for (const [subject, parts] of after.data.get('S7') ?? []) {
      if (parts.has('gone')) tell('S7', subject, 'gone', /^(?:404|no such name)$/.test(parts.get('gone')) ? null : `still answers ${parts.get('gone')}`)
    }
  }

  // A compare that looked at nothing has found nothing wrong.
  const empty = REQUIRED[kind].filter((id) => !counts[id])
  if (empty.length > 0) throw new CannotTell(`nothing was compared for ${empty.join(', ')}.`)
  const [pagesBefore, pagesAfter] = [before, after].map((file) => [...(file.data.get('S1')?.values() ?? [])].filter((parts) => /\bsitemap\b(?! file)/.test(parts.get('roles') ?? '')).length)
  if (pagesBefore === 0 || pagesAfter === 0) throw new CannotTell('a file lists no page from the sitemap.')

  const audio = [...(before.data.get('range')?.keys() ?? [])].filter((path) => was('range', path, 'answer') === '206' && now('range', path, 'answer') !== '206')
  if (audio.length > 0) hand.push(`S1 ${audio.length} audio or video file(s) answered a part request with 206 before and don't now, ${audio[0]} first: play and seek one on an iPhone`)
  hand.push('S4 the managed robots.txt and AI-bot settings in the dashboard, before and after')
  hand.push('S6 Search Console: verified before, coverage read before and 14 days after')
  if (preview) hand.push('S2, C1, C4, D1 and load time: the domain only, after the switch')
  else {
    hand.push('S7 the preview answers noindex: compare with a file taken with --at before the switch')
    if (![...(after.data.get('S7')?.values() ?? [])].some((parts) => parts.has('gone'))) hand.push('S7 workers.dev and version addresses are dead: none was given with --gone')
    hand.push('C4 records under names this script does not know, and routes or records that point at a deleted Worker: the zone in the dashboard')
    hand.push(`D1 webserver-conf diff on the web server${subjects('D1').size === 0 ? ', and its other hosts: none was given with --other' : ''}`)
  }
  hand.push("C2 one browser load: no challenge, and the console shows nothing blocked by the site's policy")
  hand.push('C3 the token: its zones, its expiry, who holds it')
  return { counts, worse, allowed, hand }
}

// ---------------------------------------------------------------- the command line

const USAGE = `usage: site-move-check.mjs before <site> --build <dir> [--out <file>] [--pause <ms>] [--also <path>]... [--other <host>]... [--name <dns name>]...
       site-move-check.mjs after <site> --build <dir> [--before <file>] [--out <file>] [--pause <ms>] [--at <preview address>] [--gone <address>]...
       site-move-check.mjs compare <before file> <after file>`
const TAKES = { before: ['build', 'out', 'pause', 'also', 'other', 'name'], after: ['build', 'before', 'out', 'pause', 'at', 'gone'], compare: [] }

function load(file) {
  try {
    return parse(readFileSync(file, 'utf8'), file)
  } catch (error) {
    throw error instanceof CannotTell ? error : new CannotTell(`${file} could not be read (${error.code ?? error.message}).`)
  }
}

/** Run one command and return the exit code. `net` and `fleet` are the tests'. */
export async function run(argv, { net = null, fleet = FLEET, out = console.log, err = console.error } = {}) {
  let way = net
  try {
    const many = { type: 'string', multiple: true }
    let args
    try {
      args = parseArgs({ args: argv, allowPositionals: true, options: { build: { type: 'string' }, out: { type: 'string' }, before: { type: 'string' }, pause: { type: 'string' }, at: { type: 'string' }, also: many, other: many, name: many, gone: many } })
    } catch (error) {
      throw new CannotTell(`${error.message}\n${USAGE}`)
    }
    const { values, positionals } = args
    const [command, ...rest] = positionals
    const wrong = Object.keys(values).filter((key) => !TAKES[command]?.includes(key))
    if (!(command in TAKES) || wrong.length > 0 || rest.length !== (command === 'compare' ? 2 : 1)) throw new CannotTell(USAGE)

    if (command === 'compare') {
      const [first, second] = rest.map(load)
      const { counts, worse, allowed, hand } = compare(first, second)
      for (const [id, count] of Object.entries(counts).sort(([a], [b]) => a.localeCompare(b))) out(`${id.padEnd(3)} ${count} compared`)
      for (const entry of allowed) out(`allowed by name  ${entry}`)
      for (const entry of hand) out(`by hand  ${entry}`)
      for (const entry of worse) out(`WORSE    ${entry}`)
      out(worse.length > 0 ? `${worse.length} line(s) lost or worse. ${second.head.kind === 'preview' ? 'Fix them before the switch.' : 'Take the route off.'}` : `No line is worse. ${hand.length} line(s) are left to do by hand, and are not passed.`)
      return worse.length > 0 ? 1 : 0
    }

    const [site] = rest
    if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(site)) throw new CannotTell(`${site} is not a host name.`)
    if (!values.build) throw new CannotTell(`--build is needed: the directory that was deployed.\n${USAGE}`)
    const own = new RegExp(`^https://(?:[0-9a-f]{8}-)?${site.replaceAll('.', '-')}(?:-preview)?\\.[a-z0-9-]+\\.workers\\.dev/?$`)
    for (const address of [values.at, ...(values.gone ?? [])]) if (address !== undefined && !own.test(address)) throw new CannotTell(`${address} is not a workers.dev address of ${site}'s Worker.`)
    if (values.at && values.gone) throw new CannotTell('--gone is for the domain, after the switch. Leave it out with --at.')
    if (values.also?.some((path) => !/^\/(?!\/)/.test(path))) throw new CannotTell('--also takes a path that starts with /.')
    if (values.pause !== undefined && !/^\d{1,5}$/.test(values.pause)) throw new CannotTell('--pause takes milliseconds.')
    way ??= publicNet(values.pause === undefined ? {} : { pause: Number(values.pause) })
    const kind = values.at ? 'preview' : command
    const file = values.out ?? `${site}.${kind}.txt`
    // The one file that can't be taken again once the site has moved.
    if (command === 'before' && existsSync(file)) throw new CannotTell(`${file} is already there. Move it away first if it is not needed.`)
    const earlier = command === 'after' ? load(values.before ?? `${site}.before.txt`) : null
    if (earlier && (earlier.head.site !== site || earlier.head.kind !== 'before')) throw new CannotTell(`the --before file is a "${earlier.head.kind}" of ${earlier.head.site}.`)
    const found = await readSite(command, site, { ...values, at: values.at?.replace(/\/$/, ''), before: earlier?.data, fleet }, way, err)
    writeFileSync(`${file}.partial`, write(found))
    renameSync(`${file}.partial`, file)
    out(`${file}: ${found.rows.length} lines, ${found.rows.filter(([id, , part]) => id === 'S1' && part === 'answer').length} addresses.`)
    return 0
  } catch (error) {
    // Exit 1 means "something is worse". A fault in here is not that.
    err(`site-move-check: ${error instanceof CannotTell ? error.message : `stopped on ${error.stack}`}`)
    return 2
  } finally {
    way?.close()
  }
}

if (isMain(import.meta.url)) process.exitCode = await run(process.argv.slice(2))
