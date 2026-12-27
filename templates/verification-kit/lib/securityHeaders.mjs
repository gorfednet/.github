/**
 * Judge one response's headers against the fleet's security set. Pure, so the
 * https-only HSTS branch can be tested without a TLS origin.
 * `get` is a header reader (name -> string | null). Returns problem strings.
 *
 * A header sent twice reaches `get` joined with ", ". A harmless repeat passes.
 * Where a browser would ignore the value, it fails. Stricter than a browser on
 * purpose in one place: contradictory X-Frame-Options fail, because they mean
 * two configs disagree.
 */
export const MIN_HSTS_AGE = 15_552_000

const REFERRER_POLICIES = new Set([
  'no-referrer',
  'same-origin',
  'origin',
  'strict-origin',
  'origin-when-cross-origin',
  'strict-origin-when-cross-origin',
])
/** Known to browsers, but they send the full URL to other sites: weaker than sending no header. */
const LEAKY_REFERRER_POLICIES = new Set(['unsafe-url', 'no-referrer-when-downgrade'])

const parts = (value) => (value ?? '').toLowerCase().split(',').map((part) => part.trim())

/** A frame-ancestors source any site can match: a scheme alone, or a * or *.com host with any scheme, port or path. */
const isOpen = (source) => /^(https?:|(https?:\/\/)?\*(\.[a-z0-9-]+)?(:(\*|\d+))?(\/.*)?)$/.test(source)

/** The source list of each policy's frame-ancestors (the first one counts), for the policies that set it. */
const frameAncestors = (csp) =>
  parts(csp).flatMap((policy) => {
    const found = policy
      .split(';')
      .map((directive) => directive.trim().split(/\s+/))
      .find(([name]) => name === 'frame-ancestors')
    return found ? [found.slice(1)] : []
  })

/** max-age in seconds, or null for a value a browser ignores: none, two of them, or one it can't parse. */
function hstsAge(value) {
  const headers = parts(value).map((header) =>
    header
      .split(';')
      .map((directive) => directive.trim())
      .filter((directive) => /^max-age\b/.test(directive)),
  )
  // A part with no max-age is either a comma typed for a semicolon, which breaks the whole value, or a second, broken
  // header. Joined, the two look the same, and both need fixing.
  if (headers.some((ages) => ages.length !== 1)) return null
  // Browsers read the first header only.
  const age = /^max-age\s*=\s*(?:(\d+)|"(\d+)")$/.exec(headers[0][0])
  return age ? Number(age[1] ?? age[2]) : null
}

export function judgeHeaders(url, get) {
  const problems = []
  // Browsers read the first value, an empty one included.
  if (parts(get('x-content-type-options'))[0] !== 'nosniff') {
    problems.push('X-Content-Type-Options: nosniff is not served')
  }
  // Browsers use the last keyword they know, so an older fallback may come first.
  const referrer = parts(get('referrer-policy'))
    .filter((policy) => REFERRER_POLICIES.has(policy) || LEAKY_REFERRER_POLICIES.has(policy))
    .at(-1)
  if (!referrer) problems.push('Referrer-Policy is not served, or names no policy a browser knows')
  else if (LEAKY_REFERRER_POLICIES.has(referrer)) {
    problems.push(`Referrer-Policy: ${referrer} sends the full URL to other sites`)
  }
  // Browsers ignore X-Frame-Options when a CSP sets frame-ancestors, so an open one isn't rescued by it.
  const ancestors = frameAncestors(get('content-security-policy'))
  const frame = get('x-frame-options')
  const values = new Set(parts(frame))
  if (ancestors.length > 0) {
    // Several policies all apply, so one closed list is enough. An empty list means 'none'.
    if (ancestors.every((sources) => sources.some(isOpen))) {
      problems.push('CSP frame-ancestors lets any site frame the page')
    }
  } else if (!frame) {
    problems.push('neither X-Frame-Options nor CSP frame-ancestors is served')
  } else if (values.size !== 1 || !(values.has('deny') || values.has('sameorigin'))) {
    problems.push(`X-Frame-Options "${frame}" is not DENY or SAMEORIGIN`)
  }
  if (new URL(url).protocol === 'https:') {
    const served = get('strict-transport-security')
    const age = hstsAge(served)
    if (!served) problems.push('Strict-Transport-Security is not served')
    else if (age === null) problems.push(`Strict-Transport-Security "${served}" has no max-age a browser can read`)
    else if (age < MIN_HSTS_AGE) problems.push(`Strict-Transport-Security max-age ${age} is below ${MIN_HSTS_AGE}`)
  }
  return problems
}
