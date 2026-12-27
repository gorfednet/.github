/** The fleet-wide kit version check (scripts/fleet-kit-versions.mjs, scripts/lib/kit-version.mjs). */
import '../scripts/lib/tempDir.mjs'
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { kitPathFor } from '../scripts/fleet-status.mjs'
import { kitFailures, kitGap, kitLagLine, kitSummary, splitKitFailures } from '../scripts/lib/kit-version.mjs'

const run = (repos, canonical = '0.61.0') => {
  const dir = mkdtempSync(join(tmpdir(), 'fleetkit-'))
  writeFileSync(join(dir, 'status.json'), JSON.stringify({ repos }))
  writeFileSync(join(dir, 'MANIFEST.json'), JSON.stringify({ version: canonical }))
  writeFileSync(join(dir, 'fleet.json'), JSON.stringify({ projects: [{ slug: 'o/a', tier: 1 }, { slug: 'o/b', tier: 1 }] }))
  return spawnSync(process.execPath, ['scripts/fleet-kit-versions.mjs', '--in', join(dir, 'status.json')], {
    encoding: 'utf8',
    env: { ...process.env, KIT_CANONICAL_MANIFEST: join(dir, 'MANIFEST.json'), KIT_FLEET_JSON: join(dir, 'fleet.json') },
  })
}

describe('kitGap', () => {
  it('names the distance', () => {
    assert.equal(kitGap('0.61.0', '0.61.0'), 'current')
    assert.equal(kitGap('0.60.3', '0.61.0'), 'behind')
    assert.equal(kitGap('0.61.0', '0.61.4'), 'behind')
    assert.equal(kitGap('0.59.0', '0.61.0'), 'far-behind')
    assert.equal(kitGap('0.49.0', '0.61.0'), 'far-behind')
    assert.equal(kitGap('0.99.0', '1.0.0'), 'far-behind')
    assert.equal(kitGap('0.62.0', '0.61.0'), 'ahead')
    assert.equal(kitGap('', '0.61.0'), 'unknown')
  })
})

describe('kitSummary archived rows', () => {
  it('counts archived rows without naming them, and says nothing when there are none (plan row 1.200)', () => {
    const live = { slug: 'o/a', kitPin: { ref: 'main' } }
    const arch = { slug: 'o/secret-arch', archived: true, kitPin: { ref: 'main' } }
    const text = kitSummary([live, arch, { ...arch, slug: 'o/b' }], '0.61.0')
    assert.match(text, /2 archived, not checked/)
    assert.doesNotMatch(text, /secret-arch/)
    assert.doesNotMatch(kitSummary([live], '0.61.0'), /archived/)
  })
})

describe('kitFailures', () => {
  const pin = (version, ref = 'v1') => ({ ref, version })
  it('fails far behind, ahead and unreadable pins; passes one minor behind and @main; ignores unavailable', () => {
    const repos = [
      { slug: 'o/a', kitPin: pin('0.60.0') },
      { slug: 'o/b', kitPin: pin('0.49.0') },
      { slug: 'o/c', kitPin: pin('0.70.0') },
      { slug: 'o/d', kitPin: pin('') },
      { slug: 'o/e', kitPin: { ref: 'main' } },
      { slug: 'o/f', unavailable: 'x' },
    ]
    assert.deepEqual(kitFailures(repos, '0.61.0').map((r) => r.slug), ['o/b', 'o/c', 'o/d'])
  })
  it('skips an archived repository; a live row at the same version and a row with no flag still fail', () => {
    const repos = [
      { slug: 'o/arch', archived: true, kitPin: pin('0.62.0', 'v0.62.0') },
      { slug: 'o/live', archived: false, kitPin: pin('0.62.0', 'v0.62.0') },
      { slug: 'o/noflag', kitPin: pin('0.62.0', 'v0.62.0') },
    ]
    assert.deepEqual(kitFailures(repos, '0.60.0').map((r) => r.slug), ['o/live', 'o/noflag'])
  })
  it('fails a repository whose pin could not be read, and exempts dormant', () => {
    const projects = [{ slug: 'o/t1', tier: 1, monitorClass: 'active-site' }, { slug: 'o/dorm', tier: 0, monitorClass: 'dormant' }]
    const repos = [{ slug: 'o/t1', kitPin: { error: 'no workflow pins gorfednet/.github' } }, { slug: 'o/dorm', kitPin: pin('0.20.0') }]
    assert.deepEqual(kitFailures(repos, '0.61.0', projects).map((r) => r.slug), ['o/t1'])
  })
  it('the summary names the repositories whose pin is not current', () => {
    const line = kitSummary([{ slug: 'o/a', kitPin: { ref: 'main' } }, { slug: 'o/b', kitPin: pin('0.49.0', 'v0.49.0') }], '0.61.0')
    assert.match(line, /o\/b @v0\.49\.0 \(kit 0\.49\.0\) \(far-behind\)/)
    assert.match(kitSummary([{ slug: 'o/c', kitPin: pin('0.70.0') }, { slug: 'o/d', kitPin: pin('') }], '0.61.0'), /o\/c @v1 \(kit 0\.70\.0\) \(ahead\), o\/d @v1 \(kit unreadable\) \(unknown\)/)
  })
})

describe('fleet-kit-versions CLI', () => {
  it('plan row 1.218: a pin ten minors behind is a warning naming it with exit 0; the run is not red', () => {
    const r = run([{ slug: 'o/a', kitPin: { ref: 'main' } }, { slug: 'o/b', kitPin: { ref: 'abc1234', version: '0.49.0' } }])
    assert.equal(r.status, 0)
    assert.match(r.stderr, /::warning title=Kit lag::o\/b .*Move its workflows/)
    assert.match(r.stdout, /1 lagging/)
  })
  it('plan row 1.218: a lagging row never hides an unreadable one, which still exits 1', () => {
    const r = run([{ slug: 'o/a', kitPin: { ref: 'abc1234', version: '0.49.0' } }, { slug: 'o/b', kitPin: { error: 'workflow list empty' } }])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /::warning title=Kit lag::o\/a/)
    assert.match(r.stderr, /::error title=Kit check failed::o\/b .*workflow list empty/)
  })
  it('plan row 1.218 review Low: a lagging pin does not hide an unreadable vendored version on the same row', () => {
    const r = run([{ slug: 'o/a', kitVersion: 'garbage', kitPin: { ref: 'abc1234', version: '0.49.0' } }])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /::error title=Kit check failed::o\/a .*vendored kit garbage/)
    assert.doesNotMatch(r.stderr, /Kit lag/)
    assert.equal(run([{ slug: 'o/a', kitVersion: '0.61.0', kitPin: { ref: 'abc1234', version: '0.49.0' } }]).status, 0)
  })
  it('plan row 1.218: a pin or vendored copy ahead of canonical is not lag and still exits 1', () => {
    const pin = run([{ slug: 'o/a', kitPin: { ref: 'abc1234', version: '0.99.0' } }])
    assert.equal(pin.status, 1)
    assert.match(pin.stderr, /::error title=Kit check failed::o\/a/)
    assert.doesNotMatch(pin.stderr, /Kit lag/)
    assert.equal(run([{ slug: 'o/a', kitVersion: '0.99.0', kitPin: { ref: 'main' } }]).status, 1)
    assert.equal(kitLagLine([{ slug: 'gorfednet/a', kitPin: { ref: 'abc1234', version: '0.99.0' } }], '0.61.0'), '')
  })
  it('plan row 1.218 review round 3: a far-behind pin does not hide a vendored copy ahead of canonical', () => {
    const r = run([{ slug: 'o/a', kitVersion: '0.99.0', kitPin: { ref: 'abc1234', version: '0.49.0' } }])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /::error title=Kit check failed::o\/a .*vendored kit 0\.99\.0/)
    assert.doesNotMatch(r.stderr, /Kit lag/)
    assert.equal(run([{ slug: 'o/a', kitVersion: '0.50.0', kitPin: { ref: 'abc1234', version: '0.49.0' } }]).status, 0, 'both far behind: lag only')
  })
  it('plan row 1.218 near miss: an unreadable version on a ref or vendored pin is not lag and stays red', () => {
    assert.equal(run([{ slug: 'o/a', kitPin: { ref: 'abc1234', version: 'garbage' } }]).status, 1)
    assert.equal(run([{ slug: 'o/a', kitPin: { vendored: true, version: '' } }]).status, 1)
  })
  it('exits 0 when every pin is within one or at main', () => {
    assert.equal(run([{ slug: 'o/a', kitPin: { ref: 'main' } }, { slug: 'o/b', kitPin: { ref: 'abc1234', version: '0.60.0' } }]).status, 0)
  })
  it('archived rows are not counted: the tick counts checked rows only, and an all-archived run checked nothing', () => {
    const arch = { slug: 'o/z', archived: true, kitPin: { ref: 'abc1234', version: '0.20.0' } }
    const ok = run([{ slug: 'o/a', kitPin: { ref: 'main' } }, arch])
    assert.equal(ok.status, 0)
    assert.match(ok.stdout, /: 1 repositories checked/)
    const none = run([arch])
    assert.equal(none.status, 1)
    assert.match(none.stderr, /nothing was checked/)
  })
  it('round 8: reports a far-behind vendored copy behind an @main pin, with the refresh advice; a current or absent copy passes', () => {
    const stale = run([{ slug: 'o/a', kitVersion: '0.49.0', kitPin: { ref: 'main' } }, { slug: 'o/b', kitVersion: null, kitPin: { ref: 'main' } }])
    assert.equal(stale.status, 0)
    assert.match(stale.stderr, /o\/a .*vendored kit 0\.49\.0.*refresh-kit\.mjs/)
    assert.doesNotMatch(stale.stderr, /o\/b/)
    assert.doesNotMatch(stale.stderr, /refs to main/)
    assert.equal(run([{ slug: 'o/a', kitVersion: '0.61.0', kitPin: { ref: 'main' } }, { slug: 'o/b', kitVersion: null, kitPin: { ref: 'main' } }]).status, 0)
  })
  it('the fix advice fits the pin kind', () => {
    const say = (repos) => run(repos).stderr
    assert.match(say([{ slug: 'o/r', kitPin: { ref: 'abc1234', version: '0.49.0' } }]), /Move its workflows' gorfednet\/\.github refs to main/)
    const vendored = say([{ slug: 'o/v', kitPin: { vendored: true, version: '0.49.0' } }])
    assert.match(vendored, /node verification-kit\/bin\/refresh-kit\.mjs/)
    assert.doesNotMatch(vendored, /refs to main/)
    const err = say([{ slug: 'o/e', kitPin: { error: 'workflow list empty' } }, { slug: 'o/m', kitPin: { ref: 'main' } }])
    assert.match(err, /workflow list empty/)
    assert.doesNotMatch(err, /refs to main|refresh-kit/)
  })
  it('splitKitFailures and kitLagLine: lag and broken apart; no lag, no line; dormant stays out', () => {
    const repos = [{ slug: 'gorfednet/a', kitPin: { ref: 'abc1234', version: '0.49.0' } }, { slug: 'gorfednet/b', kitPin: { error: 'x' } }, { slug: 'gorfednet/c', kitPin: { ref: 'main' } }]
    const s = splitKitFailures(repos, '0.61.0')
    assert.deepEqual(s.lag.map((r) => r.slug), ['gorfednet/a'])
    assert.deepEqual(s.broken.map((r) => r.slug), ['gorfednet/b'])
    assert.match(kitLagLine(repos, '0.61.0'), /^Kit lag: a @abc1234 \(kit 0\.49\.0\) \(far-behind\)$/)
    assert.equal(kitLagLine([repos[2]], '0.61.0'), '')
    assert.equal(kitLagLine(repos, '0.61.0', [{ slug: 'gorfednet/a', monitorClass: 'dormant' }]), '')
  })
  it('exits 1 for an unreadable pin', () => {
    assert.equal(run([{ slug: 'o/a', kitPin: { error: 'no workflow pins gorfednet/.github' } }, { slug: 'o/b', kitPin: { ref: 'main' } }]).status, 1)
  })
  it('exits 1 when only none, untiered or error rows came back: nothing measured is not a tick', () => {
    assert.equal(run([{ slug: 'o/a', kitPin: { none: true } }, { slug: 'o/b', kitPin: { untiered: true } }]).status, 1)
  })
  it('counts a vendored row with a version as measured', () => {
    assert.equal(run([{ slug: 'o/a', kitPin: { vendored: true, version: '0.61.0' } }]).status, 0)
  })
  it('exits 1 when nothing carried a pin, rather than printing a tick', () => {
    assert.equal(run([{ slug: 'o/a', kitVersion: '0.61.0' }]).status, 1)
  })
})

describe('kitPathFor', () => {
  it('follows evidencePaths where the repository keeps the kit elsewhere', () => {
    assert.equal(kitPathFor({ evidencePaths: { 'verification-kit/MANIFEST.json': 'templates/verification-kit/MANIFEST.json' } }), 'templates/verification-kit/MANIFEST.json')
    assert.equal(kitPathFor({}), 'verification-kit/MANIFEST.json')
    assert.equal(kitPathFor(undefined), 'verification-kit/MANIFEST.json')
  })
})

describe('kit drift is read from the pin, not the vendored copy (plan row 2.9)', () => {
  it('round 8: a vendored 0.49.0 behind an @main pin has a current gate but a failing copy (production-healthcheck still runs it)', () => {
    const repos = [{ slug: 'o/b', kitVersion: '0.49.0', kitPin: { ref: 'main' } }]
    assert.deepEqual(kitFailures(repos, '0.61.0'), [{ slug: 'o/b', pin: 'vendored kit 0.49.0', gap: 'far-behind', kind: 'vendored' }])
    assert.match(kitSummary(repos, '0.61.0'), /all 1 repos pin the gate at main/)
    assert.match(kitSummary(repos, '0.61.0'), /vendored copy not current: o\/b 0\.49\.0 \(far-behind\)/)
    // Ahead of canonical and unreadable fail too; a dormant repository never does.
    assert.deepEqual(kitFailures([{ slug: 'o/c', kitVersion: '0.70.0', kitPin: { ref: 'main' } }, { slug: 'o/d', kitVersion: '', kitPin: { ref: 'main' } }], '0.61.0').map((r) => r.gap), ['ahead', 'unknown'])
    assert.deepEqual(kitFailures(repos, '0.61.0', [{ slug: 'o/b', monitorClass: 'dormant' }]), [])
  })
  it('round 8 near miss: a current, one-minor-behind or absent vendored copy behind an @main pin passes', () => {
    for (const kitVersion of ['0.61.0', '0.60.3', null, undefined]) {
      const repos = [{ slug: 'o/b', kitVersion, kitPin: { ref: 'main' } }]
      assert.deepEqual(kitFailures(repos, '0.61.0'), [], String(kitVersion))
      assert.doesNotMatch(kitSummary(repos, '0.61.0'), /vendored copy/, String(kitVersion))
    }
  })
  it('round 8: a row failing on its pin is reported once, for the pin', () => {
    const repos = [{ slug: 'o/b', kitVersion: '0.49.0', kitPin: { ref: 'abc1234', version: '0.49.0' } }]
    assert.deepEqual(kitFailures(repos, '0.61.0').map((r) => r.kind), ['ref'])
  })
  it('sha pins at the canonical version are not described as main', () => {
    const sha = [{ slug: 'o/a', kitPin: { ref: 'abc1234', version: '0.61.0' } }]
    assert.doesNotMatch(kitSummary(sha, '0.61.0'), /pin the gate at main/)
    assert.match(kitSummary(sha, '0.61.0'), /0 at main and 1 pinned to a fixed ref/)
  })
  it('near miss: a caller pinned to an old sha really is behind, whatever its vendored copy says', () => {
    const repos = [{ slug: 'o/b', kitVersion: '0.61.0', kitPin: { ref: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', version: '0.49.0' } }]
    const bad = kitFailures(repos, '0.61.0')
    assert.deepEqual(bad.map((r) => [r.slug, r.gap]), [['o/b', 'far-behind']])
    assert.match(kitSummary(repos, '0.61.0'), /o\/b @a1b2c3d \(kit 0\.49\.0\) \(far-behind\)/)
  })
  it('a pin one minor behind passes; one at an unreadable or newer version fails', () => {
    assert.deepEqual(kitFailures([{ slug: 'o/a', kitPin: { ref: 'v0.60.0', version: '0.60.0' } }], '0.61.0'), [])
    assert.deepEqual(kitFailures([{ slug: 'o/a', kitPin: { ref: 'v9', version: '' } }], '0.61.0').map((r) => r.gap), ['unknown'])
    assert.deepEqual(kitFailures([{ slug: 'o/a', kitPin: { ref: 'v9', version: '0.70.0' } }], '0.61.0').map((r) => r.gap), ['ahead'])
  })
  it('a missing or unreadable pin is an error row, never current', () => {
    for (const kitPin of [{ error: 'no workflow pins gorfednet/.github' }, { ref: 'abc', error: 'ref abc has no kit manifest' }, { ref: '' }, {}, null]) {
      assert.deepEqual(kitFailures([{ slug: 'o/a', kitVersion: '0.61.0', kitPin }], '0.61.0').map((r) => r.gap), ['error'], JSON.stringify(kitPin))
    }
    assert.match(kitSummary([{ slug: 'o/a', kitPin: { error: 'no workflow pins gorfednet/.github' } }], '0.61.0'), /o\/a unreadable pin .*\(error\)/)
  })
  it('a repository with no shared gate (kitPin.none) is informational: never fails, named apart in the summary', () => {
    const repos = [{ slug: 'o/m', kitPin: { none: true } }, { slug: 'o/a', kitPin: { ref: 'main' } }]
    assert.deepEqual(kitFailures(repos, '0.61.0'), [])
    assert.match(kitSummary(repos, '0.61.0'), /no shared gate: o\/m/)
    assert.doesNotMatch(kitSummary(repos, '0.61.0'), /not current/)
  })
  it('a row with no kitPin field at all (an older status.json) is not measured', () => {
    assert.deepEqual(kitFailures([{ slug: 'o/a', kitVersion: '0.20.0' }], '0.61.0'), [])
  })
  it('a dormant repository is reported but never fails', () => {
    assert.deepEqual(kitFailures([{ slug: 'o/d', kitPin: { error: 'x' } }], '0.61.0', [{ slug: 'o/d', monitorClass: 'dormant' }]), [])
  })
})

describe('plan row 1.218: the digest carries kit lag', () => {
  it('a lagging repository is a digest line; a fleet with none has no kit line', async () => {
    const { digest } = await import('../scripts/write-status-md.mjs')
    const base = { generatedAt: '2026-12-02T12:00:00Z', repos: [] }
    const lagging = { ...base, repos: [{ slug: 'gorfednet/zz-lag', kitPin: { ref: 'abc1234', version: '0.1.0' }, openPrs: [], lapsedBacklog: [], dependabotRed: 0 }] }
    assert.match(digest(lagging), /^Kit lag: zz-lag @abc1234 \(kit 0\.1\.0\) \(far-behind\)$/m)
    assert.doesNotMatch(digest(base), /Kit lag/)
  })
})
