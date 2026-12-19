/**
 * Judge one response's headers against the fleet's security set. Pure, so the
 * https-only HSTS branch can be tested without a TLS origin.
 * `get` is a header reader (name -> string | null). Returns problem strings.
 */
export const MIN_HSTS_AGE = 15_552_000

export function judgeHeaders(url, get) {
  const problems = []
  if ((get('x-content-type-options') ?? '').trim().toLowerCase() !== 'nosniff') {
    problems.push('X-Content-Type-Options: nosniff is not served')
  }
  if (!(get('referrer-policy') ?? '').trim()) problems.push('Referrer-Policy is not served')
  const frame = (get('x-frame-options') ?? '').trim().toLowerCase()
  const csp = (get('content-security-policy') ?? '').toLowerCase()
  if (!['deny', 'sameorigin'].includes(frame) && !/frame-ancestors\s/.test(csp)) {
    problems.push('neither X-Frame-Options nor CSP frame-ancestors is served')
  }
  if (url.startsWith('https://')) {
    const age = /max-age="?(\d+)"?/i.exec(get('strict-transport-security') ?? '')
    if (!age) problems.push('Strict-Transport-Security is not served')
    else if (Number(age[1]) < MIN_HSTS_AGE) {
      problems.push(`Strict-Transport-Security max-age ${age[1]} is below ${MIN_HSTS_AGE}`)
    }
  }
  return problems
}
