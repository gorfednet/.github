/**
 * Reads a site the way a visitor's network does, never through this machine's own DNS.
 *
 * A home network's DNS filter answers 0.0.0.0 for tag, analytics and consent hosts, so a page read
 * through it can render in a way no visitor sees. Names are asked of public resolvers here, and
 * before anything is loaded the same path has to answer names such filters block. If one of them
 * comes back missing, empty or private, something is standing in the way and nothing is read.
 * A loopback address (a local build) needs no DNS and skips the proof.
 */
import { Resolver } from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'

const SERVERS = ['1.1.1.1', '8.8.8.8']
/** Hosts of four different operators that DNS filters block, so one edited list can't blind the proof. */
export const CANARY_HOSTS = [
  'collector-pxu6b0qd2s.px-cloud.net', 'googleads.g.doubleclick.net', 'www.google-analytics.com',
  'js.appboycdn.com', 'static.hotjar.com', 'sdk.iad-01.braze.com',
]

/** An address no public site answers from: unspecified, loopback, private, shared or link-local. */
export function notPublic(address) {
  if (isIP(address) !== 4) return true
  const [a, b] = address.split('.').map(Number)
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 192 && b === 168) || (a === 172 && b >= 16 && b < 32) || (a === 100 && b >= 64 && b < 128)
}
export const isLoopback = (address) => ['127.0.0.1', 'localhost'].includes(new URL(address).hostname)

function publicResolver() {
  const resolver = new Resolver({ timeout: 4000, tries: 3 })
  resolver.setServers(SERVERS)
  return (host) => resolver.resolve4(host)
}

/** Throws unless every canary name answers with public addresses only. */
export async function proveResolver(resolve = publicResolver(), hosts = CANARY_HOSTS) {
  if (!hosts.length) throw new Error('no canary host to ask: the DNS path is unproven')
  const bad = []
  await Promise.all(hosts.map(async (host) => {
    const found = await resolve(host).catch(() => [])
    if (!found.length || found.some(notPublic)) bad.push(`${host}: ${found.join(' ') || 'no answer'}`)
  }))
  if (bad.length) throw new Error(`names are not answered as a visitor's would be, so nothing was loaded (${bad.join('; ')})`)
  return hosts.length
}

/**
 * May this address be asked? An IP in the address never goes through `lookup`, so it is judged here.
 * Loopback is for the one site under test, and never for what its pages ask for.
 */
export function mayAsk(url, site) {
  const { origin, hostname } = new URL(url)
  if (origin === new URL(site).origin) return true
  const bare = hostname.replace(/^\[|\]$/g, '')
  return !/(^|\.)localhost\.?$/i.test(bare) && !(isIP(bare) && notPublic(bare))
}

/** A GET. Redirects are handed back, not followed: where they lead is the page's business. */
export function upstream(site, resolve = publicResolver()) {
  const lookup = (host, options, done) => {
    resolve(host).then((found) => {
      if (!found.length || found.some(notPublic)) throw new Error(`${host} answers ${found.join(' ') || 'nothing'}`)
      if (options.all) done(null, found.map((address) => ({ address, family: 4 })))
      else done(null, found[0], 4)
    }).catch((error) => done(error))
  }
  return (url, headers = {}) => new Promise((give, reject) => {
    if (!mayAsk(url, site)) throw new Error(`${new URL(url).host} is not a public host, so it was not asked`)
    const { protocol } = new URL(url)
    const request = (protocol === 'https:' ? https : http).get(url, {
      headers: { ...headers, 'accept-encoding': 'identity' }, ...(isLoopback(url) ? {} : { lookup }),
    }, async (response) => {
      try {
        const parts = []
        for await (const part of response) parts.push(part)
        give({ status: response.statusCode, headers: response.headers, body: Buffer.concat(parts) })
      } catch (error) { reject(error) }
    })
    request.setTimeout(30000, () => request.destroy(new Error(`${url} gave nothing for 30 seconds`)))
    request.on('error', reject)
  })
}
