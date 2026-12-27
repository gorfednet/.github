/**
 * Judge one response's headers against the fleet's security set. Pure, so the
 * https-only HSTS branch can be tested without a TLS origin.
 * `get` is a header reader (name -> string | null). Returns problem strings.
 *
 * A header sent twice reaches `get` joined with ", ". Each one is read the way
 * a browser reads the joined value, so a harmless repeat passes and a
 * contradiction doesn't.
 */
export const MIN_HSTS_AGE = 15_552_000

/** Every Referrer-Policy keyword but `unsafe-url`, which sends the full URL everywhere. */
const REFERRER_POLICIES = new Set([
  'no-referrer',
  'no-referrer-when-downgrade',
  'same-origin',
  'origin',
  'strict-origin',
  'origin-when-cross-origin',
  'strict-origin-when-cross-origin',
])

const list = (value) =>
  (value ?? '')
    .toLowerCase()
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)

const OPEN_SOURCES = ['*', 'http:', 'https:', 'http://*', 'https://*']

/** The source list of each policy's frame-ancestors (the first one counts), for the policies that set it. */
const frameAncestors = (csp) =>
  list(csp).flatMap((policy) => {
    const found = policy
      .split(';')
      .map((directive) => directive.trim().split(/\s+/))
      .find(([name]) => name === 'frame-ancestors')
    return found ? [found.slice(1)] : []
  })

export function judgeHeaders(url, get) {
  const problems = []
  // Browsers read the first value.
  if (list(get('x-content-type-options'))[0] !== 'nosniff') {
    problems.push('X-Content-Type-Options: nosniff is not served')
  }
  // Browsers use the last keyword they know, so an older fallback may come first.
  const referrer = list(get('referrer-policy'))
    .filter((policy) => policy === 'unsafe-url' || REFERRER_POLICIES.has(policy))
    .at(-1)
  if (!referrer) problems.push('Referrer-Policy is not served, or names no policy a browser knows')
  else if (referrer === 'unsafe-url') problems.push('Referrer-Policy: unsafe-url sends the full URL to every site')
  // Browsers ignore X-Frame-Options when a CSP sets frame-ancestors, so an open one isn't rescued by it.
  const ancestors = frameAncestors(get('content-security-policy'))
  const frame = new Set(list(get('x-frame-options')))
  const framed = frame.size === 1 && (frame.has('deny') || frame.has('sameorigin'))
  if (ancestors.length > 0) {
    // Several policies all apply, so one closed list is enough. An empty list means 'none'.
    if (ancestors.every((sources) => sources.some((source) => OPEN_SOURCES.includes(source)))) {
      problems.push('CSP frame-ancestors lets any site frame the page')
    }
  } else if (!framed) {
    problems.push('neither X-Frame-Options nor CSP frame-ancestors is served')
  }
  if (new URL(url).protocol === 'https:') {
    // Browsers read the first Strict-Transport-Security header only.
    const first = (get('strict-transport-security') ?? '').split(',')[0]
    const age = /(?:^|;)\s*max-age\s*=\s*"?(\d+)"?\s*(?:;|$)/i.exec(first)
    if (!age) problems.push('Strict-Transport-Security is not served, or has no max-age')
    else if (Number(age[1]) < MIN_HSTS_AGE) {
      problems.push(`Strict-Transport-Security max-age ${age[1]} is below ${MIN_HSTS_AGE}`)
    }
  }
  return problems
}
