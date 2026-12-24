/**
 * The fleet registry is a hand-maintained list, and a hand-maintained list
 * that nothing verifies keeps reading as authoritative long after it stopped
 * being true. This one is about verification, which would make it a
 * particularly embarrassing place to skip the gate.
 *
 * The offline cases below cover schema, dates and overrides. The online half —
 * asking a repository for the artefacts a claimed tier requires — is exercised
 * by running the real check against this repository in CI, since stubbing `gh`
 * would test a different program.
 */
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, describe, it } from 'node:test'

import { STALE_AFTER_DAYS, dateWarnings } from '../scripts/lib/fleetDates.mjs'
import { FLOOR_ABOVE, tierTwoWiring } from '../scripts/tier-two-wiring.mjs'

const CHECK = resolve('scripts/check-fleet.mjs')
const RENDER = resolve('scripts/write-fleet-md.mjs')
const REGISTRY = JSON.parse(readFileSync('fleet.json', 'utf8'))
const FLOOR = REGISTRY.projects.find((p) => p.slug === 'gorfednet/.github').tierTwoFloor
const temps = []

after(() => {
  for (const path of temps) rmSync(path, { force: true, recursive: true })
})

/** The real registry with one project altered, so fixtures stay realistic. */
function withProject(index, changes) {
  const doc = structuredClone(REGISTRY)
  Object.assign(doc.projects[index], changes)
  for (const key of Object.keys(changes)) {
    if (changes[key] === undefined) delete doc.projects[index][key]
  }
  const dir = mkdtempSync(join(tmpdir(), 'fleet-'))
  temps.push(dir)
  const path = join(dir, 'fleet.json')
  writeFileSync(path, JSON.stringify(doc), 'utf8')
  return path
}

const run = (file, args = ['--offline']) =>
  spawnSync('node', [CHECK, '--file', file, ...args], { encoding: 'utf8' })

describe('fleet registry', () => {
  it('the committed registry is valid', () => {
    const result = spawnSync('node', [CHECK, '--offline'], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
  })

  it('says out loud that --offline verified no tier against a repository', () => {
    const result = spawnSync('node', [CHECK, '--offline'], { encoding: 'utf8' })
    assert.match(result.stdout, /did NOT verify any claimed tier/)
  })

  it('covers every project in the workspace', () => {
    // A registry missing a project is the failure it exists to prevent, and
    // the count is the only thing that notices a quiet omission.
    assert.ok(
      REGISTRY.projects.length >= 16,
      `registry lists ${REGISTRY.projects.length} projects; the fleet has at least 16`,
    )
  })

  it('registers the 2026-09-25 slugs rather than the retired names', () => {
    const slugs = REGISTRY.projects.map((p) => p.slug)
    assert.ok(slugs.includes('gorfednet/MoonMan'), 'MoonMan was unregistered')
    assert.ok(slugs.includes('gorfednet/ACID2REAPER'), 'ACID2REAPER was unregistered')
    assert.ok(slugs.includes('gorfednet/wychwood'), 'live repo is gorfednet/wychwood')
    assert.ok(
      !slugs.includes('gorfednet/wychwoodresort.com'),
      'wychwoodresort.com redirects; the registry must name the live slug',
    )
  })

  it('rejects a missing or unknown monitorClass', () => {
    assert.match(run(withProject(0, { monitorClass: undefined })).stderr, /monitorClass must be one of/)
    assert.match(run(withProject(0, { monitorClass: 'hourly-everything' })).stderr, /monitorClass must be one of/)
  })

  it('rejects an unknown archetype', () => {
    const result = run(withProject(0, { archetype: 'something-new' }))
    assert.equal(result.status, 1)
    assert.match(result.stderr, /unknown archetype/)
  })

  it('rejects a tier outside 0-3 and an unowned project', () => {
    assert.match(run(withProject(0, { tier: 7 })).stderr, /tier must be 0-3/)
    assert.match(run(withProject(0, { owner: '' })).stderr, /Unowned work is nobody's work/)
  })

  it('rejects the same project listed twice', () => {
    const doc = structuredClone(REGISTRY)
    doc.projects.push(structuredClone(doc.projects[0]))
    const dir = mkdtempSync(join(tmpdir(), 'fleet-'))
    temps.push(dir)
    const path = join(dir, 'fleet.json')
    writeFileSync(path, JSON.stringify(doc), 'utf8')
    assert.match(run(path).stderr, /listed twice/)
  })

  /**
   * The 2026-10 right-sizing: a pull request check fails only on something that
   * pull request can change. A date aging is not one of those, so the offline
   * run (what pull requests run) must pass over a stale entry, a lapsed grace
   * date that no longer exists, and a past online run. The aged records are
   * reported by the monthly fleet-audit run instead (scripts/lib/fleetDates.mjs).
   */
  describe('nothing date-based fails the offline run', () => {
    const withRoot = (changes) => {
      const doc = { ...structuredClone(REGISTRY), ...changes }
      for (const key of Object.keys(changes)) {
        if (changes[key] === undefined) delete doc[key]
      }
      const dir = mkdtempSync(join(tmpdir(), 'fleet-'))
      temps.push(dir)
      const path = join(dir, 'fleet.json')
      writeFileSync(path, JSON.stringify(doc), 'utf8')
      return path
    }

    it('a stale verifiedAt does not fail --offline', () => {
      const result = run(withProject(0, { verifiedAt: '2020-01-01' }))
      assert.equal(result.status, 0, result.stderr)
      assert.doesNotMatch(result.stderr, /days ago/)
    })

    it('a past online run, and a past or absent grace date, do not fail --offline', () => {
      for (const changes of [
        { onlineVerifiedAt: '2020-01-01', onlineGraceUntil: '2020-01-01' },
        { onlineVerifiedAt: null, onlineGraceUntil: '2020-01-01' },
        { onlineVerifiedAt: null, onlineGraceUntil: undefined },
      ]) {
        const result = run(withRoot(changes))
        assert.equal(result.status, 0, `${JSON.stringify(changes)}: ${result.stderr}`)
      }
    })

    it('the registry carries neither tripwire any more', () => {
      assert.equal(REGISTRY.onlineGraceUntil, undefined)
      assert.equal(REGISTRY.reverifyDays, undefined)
      for (const project of REGISTRY.projects) {
        assert.equal(project.reverifyDays, undefined, `${project.slug} carries reverifyDays`)
      }
    })

    it('rejects a malformed online date rather than reading it as never', () => {
      const result = run(withRoot({ onlineVerifiedAt: 'last week' }))
      assert.equal(result.status, 1)
      assert.match(result.stderr, /onlineVerifiedAt must be a YYYY-MM-DD date or null/)
    })

    it('says when the online half last ran, as information', () => {
      const result = spawnSync('node', [CHECK, '--offline'], { encoding: 'utf8' })
      assert.equal(result.status, 0, result.stderr)
      assert.match(result.stdout, /Online verification (has never run|last ran \d{4}-\d{2}-\d{2})/)
      assert.doesNotMatch(result.stdout, /stops passing/)
    })
  })

  describe('the date warnings the audit prints instead', () => {
    const NOW = new Date(Date.UTC(2026, 9, 3))

    it('reports a stale verifiedAt, naming the age and the remedy', () => {
      const [warning] = dateWarnings([{ slug: 'o/r', verifiedAt: '2026-01-01' }], NOW)
      assert.match(warning, /o\/r: last verified 2026-01-01, 275 days ago \(limit 120\)/)
      assert.match(warning, /Re-check the tier and move the date, or lower the tier/)
    })

    it('is silent inside the window, and on the boundary day', () => {
      assert.deepEqual(dateWarnings([{ slug: 'o/r', verifiedAt: '2026-09-10' }], NOW), [])
      const edge = new Date(Date.UTC(2026, 0, 1 + STALE_AFTER_DAYS))
      assert.deepEqual(dateWarnings([{ slug: 'o/r', verifiedAt: '2026-01-01' }], edge), [])
    })

    it('reports a lapsed dormantUntil, and does not press a dormant project to re-verify', () => {
      const warnings = dateWarnings(
        [{ slug: 'o/d', dormantUntil: '2026-01-01', verifiedAt: '2019-01-01' }],
        NOW,
      )
      assert.equal(warnings.length, 1)
      assert.match(warnings[0], /dormant until 2026-01-01, which has passed/)
    })

    it('leaves a malformed date to the schema rather than reporting it twice', () => {
      assert.deepEqual(dateWarnings([{ slug: 'o/r', verifiedAt: 'recently' }], NOW), [])
    })

    it('is never a failure: it returns strings, and --offline prints none', () => {
      const result = run(withProject(0, { verifiedAt: '2020-01-01' }))
      assert.doesNotMatch(`${result.stdout}${result.stderr}`, /last verified/)
    })
  })

  it('rejects a malformed verification date rather than ignoring it', () => {
    assert.match(run(withProject(0, { verifiedAt: 'recently' })).stderr, /YYYY-MM-DD/)
  })

  describe('evidence path overrides', () => {
    // An override moves a path; it must not waive the requirement, and an
    // unexplained exception is indistinguishable from a mistake.
    it('requires a reason', () => {
      const result = run(withProject(0, { evidenceReason: undefined }))
      assert.equal(result.status, 1)
      assert.match(result.stderr, /gives no evidenceReason/)
    })

    /*
     * The expired exception. This repository is the one project the online
     * half can inspect without a token — `repoHasFile` reads the working tree
     * for its own slug — so the override branch is exercised for real rather
     * than against a stub of it.
     *
     * Everything else drops to tier 0 so the run makes no network call.
     */
    const onlyHere = (changes) => {
      const doc = structuredClone(REGISTRY)
      for (const project of doc.projects) {
        if (project.slug === 'gorfednet/.github') Object.assign(project, changes)
        else project.tier = 0
      }
      const dir = mkdtempSync(join(tmpdir(), 'fleet-'))
      temps.push(dir)
      const path = join(dir, 'fleet.json')
      writeFileSync(path, JSON.stringify(doc), 'utf8')
      return path
    }

    it('flags an override whose canonical path has since appeared', () => {
      // Both sides present: docs/backlog.json is where the requirement points
      // and canaries.json is real too, so the redirect buys nothing.
      const result = run(
        onlyHere({
          tier: 1,
          evidencePaths: { 'docs/backlog.json': 'canaries.json' },
          evidenceReason: 'fixture',
        }),
        [],
      )
      assert.equal(result.status, 1, result.stdout)
      assert.match(result.stderr, /outlived its reason/)
    })

    it('leaves a still-needed override alone', () => {
      // The real one: the kit lives under templates/ here and is not vendored
      // into itself, so the canonical path is genuinely absent.
      const result = run(onlyHere({ tier: 1 }), [])
      assert.equal(result.status, 0, result.stderr)
    })

    it('rejects an override of something that is not a tier requirement', () => {
      const doc = structuredClone(REGISTRY.projects[0].evidencePaths)
      const result = run(withProject(0, { evidencePaths: { ...doc, 'docs/nope.md': 'x' } }))
      assert.equal(result.status, 1)
      assert.match(result.stderr, /not a tier requirement/)
    })
  })

  // Every per-project assertion is inside a loop over the list, so a truncated
  // or empty file would satisfy all of them by having none to make.
  it('refuses to run on a suspiciously short registry', () => {
    const doc = structuredClone(REGISTRY)
    doc.projects = doc.projects.slice(0, 3)
    const dir = mkdtempSync(join(tmpdir(), 'fleet-'))
    temps.push(dir)
    const path = join(dir, 'fleet.json')
    writeFileSync(path, JSON.stringify(doc), 'utf8')
    const result = run(path)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Every check below would pass over the gap/)
  })

  it('fails closed when the registry cannot be read', () => {
    const result = run('/no/such/fleet.json')
    assert.equal(result.status, 1)
    assert.match(result.stderr, /cannot read/)
  })

  /**
   * Tier 2 used to be evidenced by the presence of
   * `verification-kit/bin/assert-tests-executed.mjs`, which every project that
   * vendored the kit has. Five projects held the tier that way while passing
   * `min-tests` to a shared gate that runs the assertion only when a report is
   * also passed, so the floor they configured never ran once.
   */
  describe('what tier 2 is evidenced by', () => {
    const caller = (body) => `jobs:\n  check:\n    uses: x/y@main\n    with:\n${body}`

    it('accepts a floor passed with the report it measures', () => {
      const wiring = tierTwoWiring(caller('      test-report: reports/test.json\n      min-tests: "73"\n'))
      assert.match(wiring.how, /min-tests 73 against reports\/test\.json/)
    })

    // The exact shape of the five. The number is there; nothing reads it.
    it('rejects a floor with no report to measure', () => {
      assert.equal(tierTwoWiring(caller('      min-tests: "110"\n')), null)
    })

    it('rejects an empty report, quoted or bare', () => {
      assert.equal(tierTwoWiring(caller('      test-report: ""\n      min-tests: "110"\n')), null)
      assert.equal(tierTwoWiring(caller('      test-report:\n      min-tests: "110"\n')), null)
    })

    // A suite that ran one test is the condition the assertion exists to catch.
    it('rejects a floor of exactly one', () => {
      const text = caller('      test-report: reports/test.json\n      min-tests: "1"\n')
      assert.equal(tierTwoWiring(text), null)
      assert.equal(FLOOR_ABOVE, 1)
    })

    /*
     * Both directions of pairing the wrong two lines, and both shapes are real.
     * `test-report: ""` is how a caller writes "skip this step", so taking the
     * first of each independently reads a protected repository as unprotected;
     * and pairing a report in one job with a floor in another certifies a
     * repository where no single step runs both.
     */
    it('is not fooled by an earlier empty report above a real pair', () => {
      const text = [
        'jobs:',
        '  quick:',
        '    uses: x/y@main',
        '    with:',
        '      test-report: ""',
        '  full:',
        '    uses: x/y@main',
        '    with:',
        '      test-report: reports/test.json',
        '      min-tests: "96"',
      ].join('\n')
      assert.match(tierTwoWiring(text).how, /min-tests 96 against reports\/test\.json/)
    })

    it('refuses a report in one job paired with a floor in another', () => {
      const text = [
        'jobs:',
        '  a:',
        '    uses: x/y@main',
        '    with:',
        '      test-report: reports/test.json',
        '  b:',
        '    uses: x/y@main',
        '    with:',
        '      min-tests: "96"',
      ].join('\n')
      assert.equal(tierTwoWiring(text), null)
    })

    it('refuses a pair split across two workflow files', () => {
      const withReport = 'jobs:\n  a:\n    with:\n      test-report: reports/test.json\n'
      const withFloor = 'jobs:\n  b:\n    with:\n      min-tests: "96"\n'
      assert.equal(tierTwoWiring([withReport, withFloor]), null)
    })

    it('accepts the binary called directly, and reports the weakest floor', () => {
      const text = [
        'run: node verification-kit/bin/assert-tests-executed.mjs --report a.json --min 280',
        'run: node verification-kit/bin/assert-tests-executed.mjs --report b.json --min 96',
      ].join('\n')
      assert.match(tierTwoWiring(text).how, /--min 96$/)
    })

    it('accepts the node:test runner called with a floor, and not without one', () => {
      const run = 'run: node verification-kit/bin/run-node-tests.mjs'
      assert.equal(tierTwoWiring(`${run} --min 60 test/*.test.js`).how, 'run-node-tests --min 60')
      assert.equal(tierTwoWiring(`${run} --min 1 test/*.test.js`), null)
      assert.equal(tierTwoWiring(`${run} test/*.test.js`), null)
      const both = `run: node verification-kit/bin/assert-tests-executed.mjs --report a.json\n${run} --min 60 a.test.js`
      assert.equal(tierTwoWiring(both).how, 'run-node-tests --min 60')
      const named = 'run: node verification-kit/bin/assert-tests-executed.mjs --report out/run-node-tests.json --min 96'
      assert.equal(tierTwoWiring(named).how, 'assert-tests-executed --min 96')
    })

    it('rejects the binary called with no floor, or with one', () => {
      assert.equal(tierTwoWiring('run: node verification-kit/bin/assert-tests-executed.mjs --report a.json'), null)
      assert.equal(
        tierTwoWiring('run: node verification-kit/bin/assert-tests-executed.mjs --report a.json --min 1'),
        null,
      )
    })

    /*
     * Vendoring the file is what used to count. It must now count for nothing
     * on its own, or the replacement changes only the error message.
     */
    it('rejects a workflow that merely mentions the kit', () => {
      assert.equal(tierTwoWiring('run: ls verification-kit/bin/assert-tests-executed.mjs\nrun: npm test'), null)
    })

    /*
     * This repository is the one the online half can read from the working
     * tree, so the branch runs for real here rather than against a stub.
     */
    const hereAtTierTwo = (changes) => {
      const doc = structuredClone(REGISTRY)
      for (const project of doc.projects) {
        if (project.slug !== 'gorfednet/.github') project.tier = 0
        else {
          Object.assign(project, { tier: 2 }, changes)
          for (const key of Object.keys(changes)) if (changes[key] === undefined) delete project[key]
        }
      }
      const dir = mkdtempSync(join(tmpdir(), 'fleet-'))
      temps.push(dir)
      const path = join(dir, 'fleet.json')
      writeFileSync(path, JSON.stringify(doc), 'utf8')
      return path
    }

    it('names the inert-step trap rather than only the missing floor', () => {
      const result = run(hereAtTierTwo({ tierTwoFloor: undefined }), [])
      assert.equal(result.status, 1, result.stdout)
      assert.match(result.stderr, /configures a step that never runs/)
    })

    it('honours a declared floor the named workflow really contains', () => {
      assert.equal(run(hereAtTierTwo({}), []).status, 0)
    })

    it('rejects a declared floor whose pattern has left the workflow', () => {
      const result = run(hereAtTierTwo({ tierTwoFloor: { ...FLOOR, pattern: 'gone from this file' } }), [])
      assert.equal(result.status, 1)
      assert.match(result.stderr, /no longer contains/)
    })

    it('rejects a declared floor pointing at a workflow that is not there', () => {
      const result = run(hereAtTierTwo({ tierTwoFloor: { ...FLOOR, workflow: '.github/workflows/nope.yml' } }), [])
      assert.equal(result.status, 1)
      assert.match(result.stderr, /cannot be read/)
    })

    // An unexplained waiver is indistinguishable from a mistake.
    it('requires a reason of substance', () => {
      const result = run(hereAtTierTwo({ tierTwoFloor: { ...FLOOR, reason: 'because' } }), [])
      assert.equal(result.status, 1)
      assert.match(result.stderr, /needs workflow, pattern and a reason of substance/)
    })
  })

  /**
   * A lookup that failed for a reason other than 404 is not evidence of
   * absence. Collapsing it either way is wrong in a different direction:
   * "absent" cries wolf during an outage, and crying wolf is how a check gets
   * switched off along with its real detections; "present" certifies a tier
   * nobody checked.
   */
  it('reports an unreadable lookup as unknown rather than deciding', () => {
    const source = readFileSync(CHECK, 'utf8')
    assert.match(source, /if \(\/404\|Not Found\/i\.test\(message\)\) return 'absent'/)
    assert.match(source, /return 'unknown'/)
    assert.match(source, /not evidence of absence/)
  })

  /**
   * V39, and the reason it exists. GitHub answers 404 for a private repository
   * the caller cannot see and 404 for a path that is not there, so the first
   * online run of this check reported four present files as missing and
   * accused BinderCurve of having adopted nothing. Credentials that cannot
   * open the repository must produce one credentials problem, not one
   * confident falsehood per lookup.
   */
  it('blames the token, not the project, when it cannot see a repository', () => {
    // Derived, not typed. This count is every adopted project bar this one,
    // so it goes up on each rollout merge — written as a literal, the test
    // would turn red on the next adoption and say nothing about the token.
    const remote = REGISTRY.projects.filter((p) => p.tier > 0 && p.slug !== 'gorfednet/.github')
    const expected = remote.length === 1 ? '1 repository' : `${remote.length} repositories`

    const result = spawnSync('node', [CHECK], {
      encoding: 'utf8',
      env: { ...process.env, GH_TOKEN: 'ghp_0000000000000000000000000000000000000000' },
    })
    assert.equal(result.status, 1)
    assert.ok(remote.length > 0, 'no adopted remote project left to make the lookup')
    assert.match(result.stderr, new RegExp(`cannot see ${expected}`))
    assert.match(result.stderr, /means "cannot see", not "not there"/)
    assert.doesNotMatch(
      result.stderr,
      /claims tier \d+ but has no/,
      'an unreadable repository must never reach the absent branch',
    )
    // One message, not one per required artefact.
    assert.match(result.stderr, /^\n✗ fleet registry: 1 problem\(s\)/)
  })

  /**
   * The org repo asks GitHub about its own default branch for every other
   * project, but must read the working tree for itself: otherwise the change
   * that adds a file and the entry claiming it can never be green at the same
   * time, and the only ways out are merging red or weakening the check.
   */
  it('resolves its own repository from the working tree, not the API', () => {
    const source = readFileSync(CHECK, 'utf8')
    assert.match(source, /if \(slug === HERE\) return existsSync\(path\)/)
  })
})

describe('FLEET.md', () => {
  it('matches the registry it is generated from', () => {
    const result = spawnSync('node', [RENDER, '--check'], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
  })

  it('says it is generated, so nobody edits it by hand', () => {
    assert.match(readFileSync('FLEET.md', 'utf8'), /^<!-- Generated from fleet\.json/)
  })
})

/**
 * Standing a project down is a legitimate decision: not going live, so its
 * workflow triggers come off and nothing runs. The risk is not the decision, it
 * is the record. A dormant project left at its old tier keeps counting toward
 * the fleet's coverage while asserting nothing, and a stand-down with no date
 * becomes permanent because nobody revisits it.
 *
 * The index used below is looked up rather than typed, because a fixture keyed
 * to a position silently starts testing a different project when the registry
 * is reordered.
 */
/*
 * buildStamp: site-deploy.sh refuses a stamp-less upload for a site marked here, and
 * reads the key as `=== true`, so a mistyped value must fail here rather than read as
 * "not built".
 */
describe('buildStamp', () => {
  const BUILT = REGISTRY.projects.findIndex((p) => p.archetype === 'vite-spa' && p.dormantUntil === undefined)
  const STATIC = REGISTRY.projects.findIndex((p) => p.archetype === 'static-no-npm')

  it('is accepted as true on a built site', () => {
    const result = run(withProject(BUILT, { buildStamp: true }))
    assert.equal(result.status, 0, result.stderr)
  })

  it('fails for anything but true: a string, false, a number', () => {
    for (const value of ['true', false, 1]) {
      const result = run(withProject(BUILT, { buildStamp: value }))
      assert.equal(result.status, 1, `buildStamp ${JSON.stringify(value)}`)
      assert.match(result.stderr, /buildStamp must be true or absent/)
    }
  })

  it('fails on a static site, which has no build to write the stamp', () => {
    assert.notEqual(STATIC, -1)
    const result = run(withProject(STATIC, { buildStamp: true }))
    assert.equal(result.status, 1)
    assert.match(result.stderr, /static-no-npm site has no build/)
  })
})

/*
 * pages: site-deploy.sh reads this key to choose the nginx host, Cloudflare Pages or both,
 * and refuses a malformed one at deploy time. The registry check applies the same
 * rules, so a bad row fails its pull request and never a release.
 */
describe('pages', () => {
  const SITE = REGISTRY.projects.findIndex((p) => p.archetype === 'static-no-npm')
  const GOOD = { project: 'example-site', targets: ['nginx', 'pages'], live: 'pages', allow: ['/*/spec.json', '/.well-known/security.txt'] }

  it('no real row carries the key in this change, and the registry passes without it', () => {
    assert.notEqual(SITE, -1)
    assert.deepEqual(REGISTRY.projects.filter((p) => p.pages !== undefined).map((p) => p.slug), [])
  })

  it('accepts a well-formed key: either target, both, and no allow list', () => {
    for (const pages of [GOOD, { ...GOOD, live: 'nginx' }, { project: 'ab', targets: ['pages'] }, { project: 'ab', targets: ['pages'], live: 'pages' }, { project: 'a'.repeat(58), targets: ['nginx'] }]) {
      const result = run(withProject(SITE, { pages }))
      assert.equal(result.status, 0, `${JSON.stringify(pages)}\n${result.stderr}`)
    }
  })

  it('fails on a malformed key, naming the rule', () => {
    const cases = [
      [['pages'], /pages: must be an object/],
      [null, /pages: must be an object/],
      [{ ...GOOD, branch: 'main' }, /pages: unknown key branch/],
      [{ targets: ['pages'] }, /pages: project must match/],
      [{ ...GOOD, project: 'Example_Site' }, /pages: project must match/],
      [{ ...GOOD, project: 'example-' }, /pages: project must match/],
      [{ ...GOOD, project: 'a'.repeat(59) }, /pages: project must match/],
      [{ project: 'example-site' }, /pages: targets must be a non-empty list/],
      [{ ...GOOD, targets: [] }, /pages: targets must be a non-empty list/],
      [{ ...GOOD, targets: 'pages' }, /pages: targets must be a non-empty list/],
      [{ ...GOOD, targets: ['nginx', 's3'] }, /pages: targets may only name/],
      [{ ...GOOD, targets: ['pages', 'pages'] }, /pages: targets names a backend twice/],
      [{ ...GOOD, allow: '/x.json' }, /pages: allow must be a list of globs/],
      [{ ...GOOD, allow: ['x/spec.json'] }, /pages: allow glob "x\/spec.json"/],
      [{ ...GOOD, allow: ['/../x.json'] }, /pages: allow glob/],
      [{ ...GOOD, allow: [7] }, /pages: allow glob 7/],
      // An allow entry lifts the upload guard, so none may lift it wholesale or for a dotfile.
      [{ ...GOOD, allow: ['/*'] }, /pages: allow glob "\/\*" must end in a full file name/],
      [{ ...GOOD, allow: ['/.*'] }, /pages: allow glob "\/\.\*" must end in a full file name/],
      [{ ...GOOD, allow: ['/x/*.json'] }, /must end in a full file name/],
      [{ ...GOOD, allow: ['/x/spec*'] }, /must end in a full file name/],
      [{ ...GOOD, allow: ['/.env'] }, /must end in a full file name/],
      [{ ...GOOD, allow: ['/x/.htaccess'] }, /must end in a full file name/],
      [{ ...GOOD, live: 'cloudflare' }, /pages: live must be "nginx" or "pages"/],
      [{ ...GOOD, live: true }, /pages: live must be/],
      [{ project: 'example-site', targets: ['pages'], live: 'nginx' }, /pages: live must be .* one of the targets/],
      [{ project: 'example-site', targets: ['nginx'], live: 'pages' }, /pages: live must be .* one of the targets/],
    ]
    for (const [pages, message] of cases) {
      const result = run(withProject(SITE, { pages }))
      assert.equal(result.status, 1, JSON.stringify(pages))
      assert.match(result.stderr, message)
    }
  })
})

describe('a project stood down', () => {
  const DORMANT = REGISTRY.projects.findIndex((p) => p.dormantUntil !== undefined)
  const LIVE = REGISTRY.projects.findIndex((p) => p.tier === 1 && p.dormantUntil === undefined)
  const REASON = 'x'.repeat(60)

  it('is accepted when it is dated, explained and recorded at tier 0', () => {
    assert.notEqual(DORMANT, -1, 'the registry should contain a dormant project to exercise')
    const result = run(withProject(DORMANT, {}))
    assert.equal(result.status, 0, result.stderr)
  })

  it('does not fail a pull request once its date has passed (the audit reports it)', () => {
    const result = run(withProject(DORMANT, { dormantUntil: '2020-01-01' }))
    assert.equal(result.status, 0, result.stderr)
  })

  it('fails when the stand-down carries no date at all', () => {
    const result = run(withProject(DORMANT, { dormantUntil: 'soon' }))
    assert.equal(result.status, 1)
    assert.match(result.stderr, /dormantUntil must be YYYY-MM-DD/)
  })

  it('fails when nothing says what was switched off', () => {
    const result = run(withProject(DORMANT, { dormantReason: 'n/a' }))
    assert.equal(result.status, 1)
    assert.match(result.stderr, /needs a dormantReason/)
  })

  it('fails when it still claims a tier, because a tier describes wiring that fires', () => {
    const result = run(withProject(DORMANT, { tier: 2 }))
    assert.equal(result.status, 1)
    assert.match(result.stderr, /dormant but claims tier 2/)
  })

  it('fails when a dormant project keeps a live monitor class', () => {
    const result = run(withProject(DORMANT, { monitorClass: 'active-site' }))
    assert.equal(result.status, 1)
    assert.match(result.stderr, /dormant but monitorClass is active-site/)
  })

  it('stops pressing it to re-verify, since there are no runs to go stale', () => {
    const result = run(withProject(DORMANT, { verifiedAt: '2019-01-01' }))
    assert.equal(result.status, 0, result.stderr)
  })

  it('a live project whose verification has gone stale is reported by the audit, not failed here', () => {
    assert.notEqual(LIVE, -1, 'the registry should contain a live tier-1 project')
    const result = run(withProject(LIVE, { verifiedAt: '2019-01-01' }))
    assert.equal(result.status, 0, result.stderr)
  })

  it('keeps dormant projects out of the tier counts it reports', () => {
    const result = run(withProject(DORMANT, {}))
    assert.match(result.stdout, /tier 0: [1-9]/)
  })
})

describe('backlog date warning', () => {
  const run = (backlog) =>
    spawnSync('node', [CHECK, '--offline', '--backlog', backlog], { encoding: 'utf8', env: { ...process.env, GITHUB_ACTIONS: '' } })
  const entry = (id, extra = {}) => ({ id, ...extra })

  it('warns once, listing entries missing created or updated, and still passes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'backlog-'))
    temps.push(dir)
    const path = join(dir, 'backlog.json')
    writeFileSync(path, JSON.stringify({ entries: [entry('a'), entry('b', { created: '2026-11-07' }), entry('c', { created: '2026-11-07', updated: '2026-11-07' })] }))
    const result = run(path)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stderr.match(/missing created or updated/g).length, 1)
    assert.match(result.stderr, /2 backlog entries missing created or updated \(a, b\)/)
  })

  it('says nothing when every entry is dated', () => {
    const dir = mkdtempSync(join(tmpdir(), 'backlog-'))
    temps.push(dir)
    const path = join(dir, 'backlog.json')
    writeFileSync(path, JSON.stringify({ entries: [entry('c', { created: '2026-11-07', updated: '2026-11-07' })] }))
    const result = run(path)
    assert.equal(result.status, 0, result.stderr)
    assert.doesNotMatch(result.stderr, /missing created or updated/)
  })
})
