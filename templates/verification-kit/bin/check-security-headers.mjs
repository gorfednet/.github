#!/usr/bin/env node
/**
 * The security headers a visitor's browser actually receives.
 *
 * Declaring a header in a repository proves nothing about what is served.
 * ssatcy.com declared every header it had and the deploy dropped all of them;
 * anal0g.org never sent one. nginx also drops every inherited `add_header` in
 * any `location` that sets its own, so a page can carry the set while the
 * static assets beside it carry none. Only a live request sees any of that.
 *
 * Each `--page` is fetched and must answer with:
 *   X-Content-Type-Options: nosniff
 *   Referrer-Policy: any policy that keeps the full URL from other sites
 *   X-Frame-Options (DENY or SAMEORIGIN) or a CSP frame-ancestors that isn't *
 *   Strict-Transport-Security with max-age >= 15552000 (https sites only)
 *
 * Pass static asset paths as pages too, to catch the `location` drop.
 * A page that can't be read (no answer, or an HTTP error, a wrong path included)
 * is reported apart from a missing header, and never as a pass. So the headers of
 * an error page are not judged: nginx leaves them off without `always`.
 *
 * Usage:
 *   node verification-kit/bin/check-security-headers.mjs
 *     --site-url https://example.com
 *     [--page /] [--page /assets/app.css]
 *     [--min-pages <n>] [--timeout-ms 30000]
 */
import { judgeHeaders } from '../lib/securityHeaders.mjs'

function refuse(message) {
  console.error(`\n✗ check-security-headers: ${message}\n`)
  process.exit(1)
}

// Every option is read strictly: a typo or an empty value that fell back to a
// default would check less than the caller asked for and still print a tick.
function parseArgs(argv) {
  const args = { siteUrl: '', pages: [], minPages: 1, timeoutMs: 30_000 }
  const count = (option, value) => {
    if (!/^[1-9]\d*$/.test(value)) refuse(`${option} needs a whole number above 0, not "${value}".`)
    return Number(value)
  }
  for (let i = 0; i < argv.length; i += 2) {
    const option = argv[i]
    const value = argv[i + 1] ?? ''
    if (!['--site-url', '--page', '--min-pages', '--timeout-ms'].includes(option)) refuse(`unknown option "${option}".`)
    if (value === '' || value.startsWith('--')) refuse(`${option} needs a value.`)
    if (option === '--site-url') args.siteUrl = value.replace(/\/+$/, '')
    else if (option === '--page') args.pages.push(value)
    else if (option === '--min-pages') args.minPages = count(option, value)
    else args.timeoutMs = count(option, value)
  }
  if (args.pages.length === 0) args.pages.push('/')
  return args
}

const { siteUrl, pages, minPages, timeoutMs } = parseArgs(process.argv.slice(2))

if (!siteUrl) refuse('--site-url is required.')
const site = /^https?:\/\/[^/]/i.test(siteUrl) && URL.canParse(siteUrl) ? new URL(siteUrl) : null
if (!site) refuse(`--site-url "${siteUrl}" is not an http or https URL.`)
// Either would swallow every --page after it: https://a.test/# plus /a.css asks for the home page.
if (/[?#]/.test(siteUrl)) refuse(`--site-url "${siteUrl}" carries a query or a fragment.`)

// Over http there is no Strict-Transport-Security to judge, so a real site named that way would pass without it.
if (site.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(site.hostname)) {
  refuse(`--site-url "${siteUrl}" is http. Name the https address.`)
}

// By the address requested, so /b, b and /b#x count once towards the floor. A query makes another address.
const urls = [
  ...new Set(
    pages.map((page) => {
      if (/\s/.test(page)) refuse(`--page "${page}" has a space in it: two paths run together, or one to encode as %20.`)
      const url = `${siteUrl}${page.startsWith('/') ? page : `/${page}`}`
      if (!URL.canParse(url)) refuse(`--page "${page}" does not make a URL.`)
      const parsed = new URL(url)
      parsed.hash = ''
      return parsed.href.replace(/\?$/, '')
    }),
  ),
]
if (urls.length < minPages) {
  refuse(
    `${urls.length} different page(s) given, at least ${minPages} required. A check over fewer pages than asked for cannot fail.`,
  )
}

const problems = []
const unreachable = []

for (const url of urls) {
  let response
  try {
    response = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'manual',
      headers: { 'user-agent': 'verification-kit/check-security-headers (+https://github.com/gorfednet)' },
    })
  } catch (error) {
    unreachable.push(`${url}: ${error.message}${error.cause ? ` (${error.cause.code ?? error.cause.message})` : ''}`)
    continue
  }
  await response.arrayBuffer().catch(() => {})
  if (response.status >= 300 && response.status < 400) {
    problems.push(`${url}: redirects (HTTP ${response.status}); name the final URL, the headers are judged where they are served`)
    continue
  }
  if (response.status !== 200) {
    unreachable.push(`${url}: HTTP ${response.status}`)
    continue
  }
  for (const what of judgeHeaders(url, (name) => response.headers.get(name))) {
    problems.push(`${url}: ${what}`)
  }
}

if (unreachable.length > 0) {
  console.error('\n✗ check-security-headers: could not read these pages (an outage or a wrong path, not a header defect):')
  for (const line of unreachable) console.error(`  - ${line}`)
}
if (problems.length > 0) {
  console.error('\n✗ check-security-headers: the live site is missing headers:')
  for (const line of problems) console.error(`  - ${line}`)
}
if (unreachable.length > 0 || problems.length > 0) {
  console.error('')
  process.exit(1)
}
console.log(`✓ check-security-headers: ${urls.length} page(s) serve the required headers`)
