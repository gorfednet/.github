// Dead-man heartbeat: GET a per-job URL on every successful run. The URL lives in
// ~/.heartbeats/<name>.url (one line, never in the repository); the service
// (healthchecks.io-compatible) alerts off-box when pings stop. No file means
// the job is not enrolled yet: a no-op that says so, never an error.
// scripts/heartbeat.mjs is the CLI over this file for shell and janitor use.
import { readFileSync } from 'node:fs'
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'

// Node's dual-stack connect gives each address 250 ms. On this Mac hc-ping.com's IPv6 answers slower
// than that, so 10 of 15 fresh-process pings failed with ETIMEDOUT (14 November 2026) and
// healthchecks.io flagged 6 false downs on `capacity` in one morning. 2 s passed 15 of 15.
export const CONNECT_ATTEMPT_MS = 2000
setDefaultAutoSelectFamilyAttemptTimeout(CONNECT_ATTEMPT_MS)

const NAME = /^[a-z0-9][a-z0-9-]*$/

export function heartbeatUrl(name, { home = homedir(), read = (p) => readFileSync(p, 'utf8') } = {}) {
  if (!NAME.test(name)) throw new Error(`heartbeat name must be lowercase letters, digits and dashes: ${name}`)
  let text
  try { text = read(join(home, '.heartbeats', `${name}.url`)).trim() } catch { return null }
  return /^https:\/\/\S+$/.test(text) ? text.replace(/\/+$/, '') : null
}

/**
 * What a failed send reports: the error name (`reason`, as before), the cause code, a one-line message and
 * an ISO time, and one stderr line with the same. Secrets (the ping URL, the ntfy topic) are cut out of
 * the text first, so neither the result nor the log line can leak them.
 */
export function failure(label, e, secrets, { log = console.error, now = () => new Date() } = {}) {
  const code = e?.cause?.code ?? e?.code ?? null
  let message = String(e?.cause?.message || e?.message || e).split('\n')[0]
  for (const v of secrets) if (v) message = message.split(v).join('[REDACTED]')
  message = message.slice(0, 300) // cut last: a cut first would leave half a secret that no longer matches
  const at = now().toISOString()
  log(`${at} heartbeat: ${label} failed: ${e?.name ?? 'Error'}${code ? ` (cause ${code})` : ''}: ${message}`)
  return { sent: false, reason: e?.name ?? 'Error', code, message, at }
}

/** A reply that wasn't 2xx: same shape and the same stamped stderr line as `failure`. */
export function httpFailure(label, status, { log = console.error, now = () => new Date() } = {}) {
  const at = now().toISOString()
  log(`${at} heartbeat: ${label} failed: HTTP ${status}`)
  return { sent: false, reason: `HTTP ${status}`, code: null, message: `HTTP ${status}`, at }
}

/** Never throws: a dead ping service must not stop the job it watches. */
export async function ping(name, { ok = true, fetchImpl = fetch, timeoutMs = 10_000, log, now, ...opts } = {}) {
  const url = heartbeatUrl(name, opts)
  if (!url) return { sent: false, reason: 'unconfigured' }
  try {
    const res = await fetchImpl(ok ? url : `${url}/fail`, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) })
    return res.ok ? { sent: true } : httpFailure(`ping ${name}`, res.status, { log, now })
  } catch (cause) {
    return failure(`ping ${name}`, cause, [url], { log, now })
  }
}

/**
 * Second push path that does not touch dapyllil: the public ntfy.sh, on a topic
 * name read from ~/.heartbeats/ntfy-topic (unguessable, so it is the secret).
 */
export async function pushOffbox(text, { home = homedir(), read = (p) => readFileSync(p, 'utf8'), fetchImpl = fetch, timeoutMs = 15_000, log, now } = {}) {
  let topic
  try { topic = read(join(home, '.heartbeats', 'ntfy-topic')).trim() } catch { return { sent: false, reason: 'unconfigured' } }
  if (!/^[\w-]{12,}$/.test(topic)) return { sent: false, reason: 'topic must be 12 or more letters, digits, dashes' }
  try {
    const res = await fetchImpl(`https://ntfy.sh/${topic}`, { method: 'POST', body: text, headers: { Title: 'gorfednet' }, signal: AbortSignal.timeout(timeoutMs) })
    return res.ok ? { sent: true } : httpFailure('off-box push', res.status, { log, now })
  } catch (cause) {
    return failure('off-box push', cause, [topic], { log, now })
  }
}
