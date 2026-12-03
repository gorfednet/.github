/** The scheduled AI Use Levels pin-lag report (scripts/ai-use-pin-lag.mjs, plan row 2.18e). */
import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'

import { createHash } from 'node:crypto'

import { parseVersion, pinLag, readLatest, readSpec, report } from '../scripts/ai-use-pin-lag.mjs'
import { aiUsePinLine, digest, render } from '../scripts/write-status-md.mjs'

// A fixed pin, not the kit's real one: moving the real pin to v1.4.0 must not turn this test red.
const pin = { version: '1.3', release: 'v1.3.0' }
const hashOf = (spec) => createHash('sha256').update(JSON.stringify(spec)).digest('hex')
// Answers the release call with `tag` and the spec call with `spec` (undefined: the spec call fails).
const stub = (tag, spec) => (args) => {
  if (args[1].includes('releases/latest')) return { tag_name: tag }
  if (spec === undefined) throw new Error('HTTP 404')
  return { content: Buffer.from(JSON.stringify(spec, null, 2)).toString('base64') }
}

describe('ai-use-pin-lag', () => {
  it('reads versions with or without the v and the patch', () => {
    assert.deepEqual(parseVersion('v1.4.0'), [1, 4, 0])
    assert.deepEqual(parseVersion('1.3'), [1, 3, 0])
    assert.equal(parseVersion('latest'), null)
  })
  it('a pin against a stub one minor ahead is behind, and lists it; the same release is current', () => {
    const behind = report(pin, stub('v1.4.0'))
    assert.equal(behind.behind, true)
    assert.equal(behind.newMinor, true)
    assert.equal(behind.pin, pin.release)
    assert.equal(behind.latest, 'v1.4.0')
    assert.match(aiUsePinLine(behind), /pins v1\.3\.0, latest release is v1\.4\.0 \(a new minor/)
    assert.equal(report(pin, stub(pin.release)).behind, false)
    assert.equal(aiUsePinLine(report(pin, stub(pin.release))), '')
  })
  it('a patch tag whose spec still says the pin\'s version: pin first when the hash differs, never consumers first', () => {
    const spec = { version: '1.3', name: 'changed' }
    const line = aiUsePinLine(report(pin, stub('v1.3.1', spec)))
    assert.match(line, /latest release is v1\.3\.1 \(the spec still says the pin's version but its hash differs: list both hashes in the pin and move it first\)/)
    assert.doesNotMatch(line, /consumers first/)
    assert.doesNotMatch(line, /a new minor/)
  })
  it('a patch tag whose spec hashes to a listed hash has nothing to roll', () => {
    const spec = { version: '1.3' }
    const line = aiUsePinLine(report({ ...pin, sha256: ['x', hashOf(spec)] }, stub('v1.3.1', spec)))
    assert.match(line, /\(the spec is unchanged: no copy to move\)/)
    assert.doesNotMatch(line, /consumers first/)
  })
  it('a patch tag whose spec carries the patch keeps consumers first, pin last', () => {
    const line = aiUsePinLine(report(pin, stub('v1.3.1', { version: '1.3.1' })))
    assert.match(line, /\(a patch: the spec carries the patch, so consumers first, pin last\)/)
  })
  it('a patch string equal to or below the pin gets no consumers-first advice (the kit gate would read those copies as edited or stale)', () => {
    const neutral = /\(a patch: read the new spec's version string and hash before choosing the roll order\)/
    for (const [p, version, tag] of [[{ version: '1.3.1', release: 'v1.3.1' }, '1.3.0', 'v1.3.2'], [{ version: '1.3.1', release: 'v1.3.1' }, '1.2.9', 'v1.3.2'], [{ version: '1.4', release: 'v1.4.0' }, '1.3.5', 'v1.4.1']]) {
      const line = aiUsePinLine(report(p, stub(tag, { version })))
      assert.match(line, neutral, version)
      assert.doesNotMatch(line, /consumers first|move it first/, version)
    }
    // Equal by the gate's comparison ("1.3.0" is "1.3"): the hash decides, never consumers first.
    const equal = aiUsePinLine(report(pin, stub('v1.3.1', { version: '1.3.0' })))
    assert.match(equal, /hash differs: list both hashes/)
    assert.doesNotMatch(equal, /consumers first/)
    // Strictly above stays consumers first.
    assert.match(aiUsePinLine(report({ version: '1.3.1', release: 'v1.3.1' }, stub('v1.3.2', { version: '1.3.2' }))), /consumers first, pin last/)
  })
  it('a padded spec version is read as the kit gate reads it: malformed, so neutral, never consumers first', () => {
    for (const version of [' 1.3.1', '1.3.1\n', '1.3.1 ']) {
      const line = aiUsePinLine(report(pin, stub('v1.3.1', { version })))
      assert.match(line, /\(a patch: read the new spec's version string and hash before choosing the roll order\)/, JSON.stringify(version))
      assert.doesNotMatch(line, /consumers first|move it first/, JSON.stringify(version))
    }
  })
  it('a malformed, unreadable or other-minor spec version gets a neutral hint, never an order', () => {
    for (const spec of [{ version: 'one.three' }, { version: '' }, {}, { version: '1.4' }, undefined]) {
      const line = aiUsePinLine(report(pin, stub('v1.3.1', spec)))
      assert.match(line, /\(a patch: read the new spec's version string and hash before choosing the roll order\)/, JSON.stringify(spec))
      assert.doesNotMatch(line, /consumers first|move it first/)
    }
  })
  it('readSpec fails closed on junk', () => {
    assert.deepEqual(readSpec('v1.3.1', () => ({ content: Buffer.from('not json').toString('base64') })), { error: 'spec not readable' })
    assert.deepEqual(readSpec('v1.3.1', () => ({})), { error: 'spec not readable' })
  })
  it('a corrected release of the same minor is behind but not a new minor; a pin ahead of upstream is not behind', () => {
    assert.deepEqual(pinLag({ release: 'v1.3.0' }, 'v1.3.1'), { pin: 'v1.3.0', latest: 'v1.3.1', behind: true, newMinor: false })
    assert.equal(pinLag({ release: 'v1.4.0' }, 'v1.3.0').behind, false)
  })
  it('an unreadable release is a report line, never a throw', () => {
    const fail = () => { throw new Error('HTTP 404') }
    assert.deepEqual(readLatest(fail), { error: 'release not readable' })
    assert.deepEqual(readLatest(() => ({})), { error: 'no release tag' })
    const r = report(pin, fail)
    assert.equal(r.error, 'release not readable')
    assert.match(aiUsePinLine(r), /not compared/)
    assert.equal(report(pin, stub('nightly')).error, 'unreadable version')
  })
  it('STATUS.md and the digest carry the lag line', () => {
    const status = { generatedAt: '2026-12-02T12:00:00Z', renderedAt: '2026-12-02T12:00:00Z', repos: [], aiUsePin: report(pin, stub('v1.4.0')) }
    assert.match(render(status), /AI Use Levels pin lags/)
    assert.match(render(status), /\n\nAI Use Levels pin lags[^\n]*\n\n/, 'its own paragraph, not run into the kit line')
    assert.match(digest(status), /AI Use Levels pin lags/)
    assert.doesNotMatch(render({ ...status, aiUsePin: report(pin, stub(pin.release)) }), /AI Use Levels pin/)
  })
})
