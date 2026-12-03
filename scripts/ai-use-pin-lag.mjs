#!/usr/bin/env node
/**
 * Scheduled report (plan row 2.18e): how far the kit's AI Use Levels pin lags the latest
 * ai-use-levels release.
 *
 *   node scripts/ai-use-pin-lag.mjs [--in status.json]
 *
 * check-ai-use-version.mjs compares vendored copies to the pin and never asks the network, so
 * a per-PR gate stays something a PR can change (verification-floor rule 5). That leaves a
 * pin nobody moved unnoticed: when ai-use-levels ships 1.4 and the pin stays at 1.3, every 1.3
 * copy reads current. This script is where it is noticed. It adds `aiUsePin` to status.json,
 * which STATUS.md and the digest print. It exits 0 whatever it finds: a lag or an unreadable
 * release is a line in the report, never a red run and never a PR check.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'

import { compareVersions, versionParts } from '../templates/verification-kit/bin/check-ai-use-version.mjs'
import { isMain } from '../templates/verification-kit/lib/isMain.mjs'

const PIN_FILE = new URL('../templates/verification-kit/lib/ai-use-levels-pin.json', import.meta.url)

/** "v1.4.0" or "1.4" -> [1, 4, 0]; null when it is not a version. */
export function parseVersion(tag) {
  const m = /^v?(\d+)\.(\d+)(?:\.(\d+))?$/.exec(String(tag ?? '').trim())
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null
}

/**
 * What the pin's roll order turns on is the new spec's own version string and hash, not the release tag
 * (upstream v1.3.0 shipped a spec that says 1.3). `spec` is `{ version, sha256 }` from readSpec, or absent.
 * `specKind`: 'patch' (the string carries a patch and is strictly above the pin by the kit gate's own comparison,
 * so a copy newer than the pin only warns: consumers first), 'same' (equals the pin's version by that comparison:
 * pin first when the hash differs, nothing to roll when it does not), 'other' (below the pin, a different minor
 * string or an unreadable pin), 'malformed' or null (not read): the hint stays neutral.
 */
function specKind(pin, spec) {
  if (!spec || spec.error) return null
  const raw = String(spec.version ?? '').trim()
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?$/.exec(raw)
  if (!m) return 'malformed'
  const have = versionParts(String(pin.version ?? '').trim())
  if (!have) return 'other'
  const order = compareVersions(versionParts(raw), have)
  if (order === 0) return 'same'
  return order > 0 && m[3] !== undefined ? 'patch' : 'other'
}

const hashes = (pin) => [pin.sha256].flat().filter((h) => typeof h === 'string')

/** The report row: `behind` is true only when the latest release is newer than the pin's release. */
export function pinLag(pin, latestTag, spec) {
  const have = parseVersion(pin.release) ?? parseVersion(pin.version)
  const want = parseVersion(latestTag)
  if (!have || !want) return { pin: pin.release ?? pin.version ?? null, latest: latestTag ?? null, error: 'unreadable version' }
  const cmp = want[0] - have[0] || want[1] - have[1] || want[2] - have[2]
  const row = { pin: pin.release ?? `v${pin.version}`, latest: latestTag, behind: cmp > 0, newMinor: cmp > 0 && (want[0] !== have[0] || want[1] !== have[1]) }
  const kind = specKind(pin, spec)
  if (cmp > 0 && !row.newMinor && kind) {
    row.specKind = kind
    if (kind === 'same') row.hashDiffers = !hashes(pin).includes(spec.sha256)
  }
  return row
}

/** The spec at a release tag as `{ version, sha256 }` (canonical-JSON hash, as the pin's comment gives), or an error row. */
export function readSpec(tag, json = (args) => JSON.parse(execFileSync('gh', args, { encoding: 'utf8' }))) {
  try {
    const file = json(['api', `repos/gorfednet/ai-use-levels/contents/spec.json?ref=${encodeURIComponent(tag)}`])
    if (typeof file?.content !== 'string') return { error: 'spec not readable' }
    const spec = JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'))
    return { version: spec.version, sha256: createHash('sha256').update(JSON.stringify(spec)).digest('hex') }
  } catch {
    return { error: 'spec not readable' }
  }
}

/** The newest release tag, or an error row. `json` is injectable so a test needs no network. */
export function readLatest(json = (args) => JSON.parse(execFileSync('gh', args, { encoding: 'utf8' }))) {
  try {
    const tag = json(['api', 'repos/gorfednet/ai-use-levels/releases/latest']).tag_name
    return typeof tag === 'string' ? { tag } : { error: 'no release tag' }
  } catch {
    return { error: 'release not readable' }
  }
}

export function report(pin, json) {
  const latest = readLatest(json)
  return latest.error ? { pin: pin.release ?? null, latest: null, error: latest.error } : pinLag(pin, latest.tag, readSpec(latest.tag, json))
}

if (isMain(import.meta.url)) {
  const at = process.argv.indexOf('--in')
  const file = at !== -1 ? process.argv[at + 1] : 'status.json'
  const status = JSON.parse(readFileSync(file, 'utf8'))
  status.aiUsePin = report(JSON.parse(readFileSync(PIN_FILE, 'utf8')))
  writeFileSync(file, `${JSON.stringify(status, null, 2)}\n`)
  const r = status.aiUsePin
  console.log(r.error ? `ai-use-pin-lag: ${r.error}` : r.behind ? `ai-use-pin-lag: kit pin ${r.pin} is behind ${r.latest}` : `ai-use-pin-lag: kit pin ${r.pin} is current`)
}
