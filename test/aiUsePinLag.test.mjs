/** The scheduled AI Use Levels pin-lag report (scripts/ai-use-pin-lag.mjs, plan row 2.18e). */
import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'

import { parseVersion, pinLag, readLatest, report } from '../scripts/ai-use-pin-lag.mjs'
import { aiUsePinLine, digest, render } from '../scripts/write-status-md.mjs'

// A fixed pin, not the kit's real one: moving the real pin to v1.4.0 must not turn this test red.
const pin = { version: '1.3', release: 'v1.3.0' }
const stub = (tag) => () => ({ tag_name: tag })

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
  it('a patch release gets the patch hint, not the new-minor one', () => {
    const line = aiUsePinLine(report(pin, stub('v1.3.1')))
    assert.match(line, /latest release is v1\.3\.1 \(a patch: list both hashes in the pin and move it first\)/)
    assert.doesNotMatch(line, /a new minor/)
    assert.doesNotMatch(line, /consumers first/, 'a patch tag can carry a spec that still says 1.3, so no order that depends on the version string')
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
