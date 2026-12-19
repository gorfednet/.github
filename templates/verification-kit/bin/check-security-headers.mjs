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
 *   Referrer-Policy: <any value>
 *   X-Frame-Options (DENY or SAMEORIGIN) or a CSP with frame-ancestors
 *   Strict-Transport-Security with max-age >= 15552000 (https sites only)
 *
 * Pass static asset paths as pages too, to catch the `location` drop.
 * An unreachable site is an outage, a missing header is a defect: reported
 * apart, never as a pass.
 *
 * Usage:
 *   node verification-kit/bin/check-security-headers.mjs
 *     --site-url https://example.com
 *     [--page /] [--page /assets/app.css]
 *     [--min-pages <n>] [--timeout-ms 30000]
 */
function parseArgs(argv) {
  const args = { siteUrl: '', pages: [], minPages: 1, timeoutMs: 30_000 }
  for (let i = 0; i < argv.length; i += 1) {
    const next = () => {
      const value = argv[i + 1] ?? ''
      i += 1
      return value
    }
    if (argv[i] === '--site-url') args.siteUrl = next().replace(/\/+$/, '')
    else if (argv[i] === '--page') args.pages.push(next())
    else if (argv[i] === '--min-pages') args.minPages = Number.parseInt(next(), 10)
    else if (argv[i] === '--timeout-ms') args.timeoutMs = Number.parseInt(next(), 10)
  }
  if (args.pages.length === 0) args.pages.push('/')
  return args
}

const { siteUrl, pages, minPages, timeoutMs } = parseArgs(process.argv.slice(2))
const MIN_HSTS_AGE = 15_552_000

if (!siteUrl) {
  console.error('\n✗ check-security-headers: --site-url is required.\n')
  process.exit(1)
}
if (pages.length < minPages) {
  console.error(
    `\n✗ check-security-headers: ${pages.length} page(s) given, at least ${minPages} required. A check over fewer pages than asked for cannot fail.\n`,
  )
  process.exit(1)
}

const problems = []
const unreachable = []

for (const page of pages) {
  const url = `${siteUrl}${page.startsWith('/') ? page : `/${page}`}`
  let response
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' })
  } catch (error) {
    unreachable.push(`${url}: ${error.message}`)
    continue
  }
  await response.arrayBuffer().catch(() => {})
  const h = (name) => response.headers.get(name)
  const missing = (what) => problems.push(`${url}: ${what}`)

  if (response.status >= 400) {
    unreachable.push(`${url}: HTTP ${response.status}`)
    continue
  }
  if ((h('x-content-type-options') ?? '').trim().toLowerCase() !== 'nosniff') {
    missing('X-Content-Type-Options: nosniff is not served')
  }
  if (!(h('referrer-policy') ?? '').trim()) missing('Referrer-Policy is not served')
  const frame = (h('x-frame-options') ?? '').trim().toLowerCase()
  const csp = (h('content-security-policy') ?? '').toLowerCase()
  if (!['deny', 'sameorigin'].includes(frame) && !/frame-ancestors\s/.test(csp)) {
    missing('neither X-Frame-Options nor CSP frame-ancestors is served')
  }
  if (url.startsWith('https://')) {
    const age = /max-age=(\d+)/i.exec(h('strict-transport-security') ?? '')
    if (!age) missing('Strict-Transport-Security is not served')
    else if (Number(age[1]) < MIN_HSTS_AGE) {
      missing(`Strict-Transport-Security max-age ${age[1]} is below ${MIN_HSTS_AGE}`)
    }
  }
}

if (unreachable.length > 0) {
  console.error('\n✗ check-security-headers: could not read the site (an outage, not a header defect):')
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
console.log(`✓ check-security-headers: ${pages.length} page(s) serve the required headers`)
