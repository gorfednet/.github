/**
 * Refuse a site's _headers that would leave a page on the Worker without its security
 * headers, or take the live domain out of search. site-deploy.sh runs it on the staged
 * file before anything is uploaded anywhere.
 *
 *   node check-headers.mjs <_headers file> <site> [hidden]
 *
 * The file is read as Cloudflare reads it (workers-sdk parseHeaders.ts and the asset
 * worker's headers.ts, at the wrangler version pinned here): rules apply in file order;
 * inside a rule detaches run before sets, wherever the "! Name" line stands; a header set
 * by two matching rules is sent joined. A line Cloudflare would drop counts for nothing,
 * and a rule it would drop or rewrite is refused.
 *
 * A header can only go missing beside "/*" through a detach, and can only be spoiled by a
 * value joined to it, so each other rule is judged once, together with "/*".
 */
import { readFileSync } from 'node:fs'
import { judgeHeaders } from '../../templates/verification-kit/lib/securityHeaders.mjs'

const [path, site, hidden] = process.argv.slice(2)
const problems = []
const rules = new Map()
const NEEDED = [
  'x-content-type-options',
  'referrer-policy',
  'x-frame-options',
  'strict-transport-security',
  'content-security-policy',
  'permissions-policy',
]

/** The path Cloudflare would keep for a rule's line, or null when it ignores the rule. */
function asCloudflareReads(line) {
  const host = /^https:\/\/+([^/]+)\/?(.*)/.exec(line)
  if (!host && !line.startsWith('/')) return null
  if (host && /:\d+$/.test(host[1])) return null
  const splats = line.split('*').length - 1
  if (splats > 1 || (splats === 1 && /:splat(?!\w)/.test(line))) return null
  try {
    const { pathname } = new URL(`//${host ? `/${host[2].replace(/^\//, '')}` : line}`, 'relative://')
    return host ? `https://${host[1]}${pathname}` : pathname
  } catch {
    return null
  }
}

/** Whether a rule can match a page of the live domain. One with no host matches every host. */
function onLiveDomain(rule) {
  const host = /^https:\/\/([^/]+)/.exec(rule)
  if (!host) return true
  const pattern = host[1]
    .split(/(\*|:[A-Za-z]\w*)/)
    .map((part, i) => (i % 2 === 0 ? part.replace(/[^\w-]/g, '\\$&') : part === '*' ? '.*' : '[^/.]+'))
    .join('')
  return new RegExp(`^${pattern}$`, 'i').test(site)
}

/** noindex, or none (which means noindex, nofollow), alone or after a crawler's name. */
const hides = (value) =>
  /(^|[\s,:])(noindex|none)(?=$|[\s,])/i.test(value.replace(/max-image-preview\s*:\s*none/gi, ''))

function read(text) {
  let rule
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    if (/[^\t\x20-\x7e]/.test(raw.replace(/\r$/, ''))) {
      problems.push(`${JSON.stringify(line.slice(0, 80))} holds a character that is not plain ASCII`)
    } else if (line.length > 2000) {
      problems.push('it has a line over 2,000 characters, which Cloudflare ignores')
    } else if (/^(\S+:\/\/|\/)/.test(line)) {
      rule = { set: new Map(), unset: [] }
      const kept = asCloudflareReads(line)
      if (kept === null) problems.push(`Cloudflare ignores the rule ${line}`)
      else if (kept !== line) problems.push(`Cloudflare reads the rule ${line} as ${kept}; write it that way`)
      else if (rules.has(line)) problems.push(`it has two "${line}" rules, and Cloudflare keeps only the last`)
      else rules.set(line, rule)
    } else if (rule && line.startsWith('!')) {
      rule.unset.push(line.slice(1).split(':')[0].trim().toLowerCase())
    } else if (rule && line.includes(':')) {
      const name = line.split(':')[0].trim().toLowerCase()
      const value = line.slice(line.indexOf(':') + 1).trim()
      if (name === '' || name.includes(' ') || value === '') continue
      rule.set.set(name, rule.set.has(name) ? `${rule.set.get(name)}, ${value}` : value)
    }
  }
  // The engine adds two, and Cloudflare stops reading at 100.
  if (rules.size > 98) problems.push(`it has ${rules.size} rules; Cloudflare allows 100 and the engine adds two`)
}

/** What is wrong with the headers a page gets when these rules match it, in this order. */
function judge(matching) {
  const sent = new Map()
  for (const { set, unset } of matching) {
    for (const name of unset) sent.delete(name)
    for (const [name, value] of set) sent.set(name, sent.has(name) ? `${sent.get(name)}, ${value}` : value)
  }
  const out = judgeHeaders(`https://${site}/`, (name) => sent.get(name) ?? null)
  for (const name of ['Content-Security-Policy', 'Permissions-Policy']) {
    if (!/[a-z]/i.test(sent.get(name.toLowerCase()) ?? '')) out.push(`${name} is not served`)
  }
  return out
}

try {
  if (!path || !site || ![undefined, '', 'hidden'].includes(hidden)) throw new Error('bad arguments')
  read(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path)))
  const base = rules.get('/*')
  if (!base) problems.push('it has no "/*" rule, the one that covers every path')
  const always = base ? judge([base]) : []
  problems.push(...always.map((why) => `under /*: ${why}`))
  for (const [name, rule] of rules) {
    if (base && rule !== base) {
      const pair = [...rules.values()].filter((one) => one === base || one === rule)
      problems.push(...judge(pair).filter((why) => !always.includes(why)).map((why) => `under ${name}: ${why}`))
    }
    // Cloudflare would still send it, but a detach of a header "/*" must send is a mistake either way.
    if (rule === base) {
      for (const gone of rule.unset.filter((one) => rule.set.has(one) && NEEDED.includes(one))) {
        problems.push(`under /*: it both sets and detaches ${gone}`)
      }
    }
    if (hidden !== 'hidden' && onLiveDomain(name) && hides(rule.set.get('x-robots-tag') ?? '')) {
      problems.push(`under ${name}: X-Robots-Tag takes pages of ${site} out of search`)
    }
  }
} catch (err) {
  problems.push(err.code === 'ENOENT' ? 'the upload has no _headers file at its root' : `it could not be read: ${err.message}`)
}
if (problems.length > 0) {
  console.error(`[site-deploy] Refusing to upload to the Worker: the site's _headers would weaken ${site}:`)
  for (const why of problems.slice(0, 20)) console.error(`    ${why}`)
  if (problems.length > 20) console.error(`    ... and ${problems.length - 20} more`)
  process.exitCode = 1
}
