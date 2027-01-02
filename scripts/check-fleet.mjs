#!/usr/bin/env node
/**
 * The durable-plan rule, applied to the fleet itself.
 *
 * A registry of who has adopted what is a hand-maintained list, and a
 * hand-maintained list that nothing verifies keeps reading as authoritative
 * long after it stopped being true. This one is checked against the
 * repositories rather than taken at its word: a project claiming a tier gets
 * asked for the artefacts that tier requires.
 *
 * Usage:
 *   node scripts/check-fleet.mjs [--offline] [--file fleet.json]
 *
 * `--offline` validates the schema and skips every repository lookup, and says
 * so, because a run that checked nothing must not print the same output as one
 * that checked everything. Nothing date-based fails it: a pull request check
 * fails only on something that pull request can change, and time is not one of
 * those. A stale `verifiedAt` or a lapsed `dormantUntil` is a printed warning,
 * and only in the online mode (see scripts/lib/fleetDates.mjs).
 *
 * `--report` is the online mode for the scheduled audit: findings print as
 * warnings and the exit code is non-zero only when the audit could not run
 * (a repository it cannot see, an API answer that is not a 404).
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { FLOOR_ABOVE, tierTwoWiring } from './tier-two-wiring.mjs'
import { MONITOR_CLASSES, assertMonitorWorkflow } from './monitor-class.mjs'
import { dateWarnings } from './lib/fleetDates.mjs'
import { ARCHETYPES as FLEET_ARCHETYPES } from './lib/fleetFacts.mjs'
import { missingDates } from '../templates/verification-kit/lib/backlogSchema.mjs'

const ARCHETYPES = new Set(FLEET_ARCHETYPES)

/** What a repository must actually contain to be allowed to claim each tier. */
const TIER_EVIDENCE = {
  1: [
    ['verification-kit/MANIFEST.json', 'the vendored kit'],
    ['docs/backlog.json', 'a backlog'],
  ],
  2: [['verification-kit/bin/assert-tests-executed.mjs', 'the executed-count assertion']],
  3: [['canaries.json', 'mutation canaries against its own gates']],
}

// Tier 2's real requirement, and why a filename could not express it, are in
// scripts/tier-two-wiring.mjs — kept there so the matchers can be tested
// directly rather than only through a run that needs an organisation token.

/** What is wrong with a row's "worker" key. The rules are worker_row's in scripts/site-deploy.sh. */
function workerRowProblems(row, site) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return ['must be an object']
  const out = []
  const unknown = Object.keys(row).filter((key) => !['allow', 'exclude', 'hidden'].includes(key))
  if (unknown.length > 0) out.push(`unknown key ${unknown.sort().join(', ')}`)
  // The Worker is named for the site, and its preview adds "-preview" to at most 63 characters.
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(site) || site.length > 55) {
    out.push('the repository must be named for a lower-case host name of at most 55 characters')
  }
  // Lifts the refusal of a noindex on the live domain, so nothing but a plain true may do it.
  if (row.hidden !== undefined && typeof row.hidden !== 'boolean') out.push('hidden must be true or false')
  if (row.allow !== undefined) {
    if (!Array.isArray(row.allow)) {
      out.push('allow must be a list of globs')
    } else {
      for (const glob of row.allow) {
        if (typeof glob !== 'string' || !/^(\/[A-Za-z0-9._*-]+)+$/.test(glob) || glob.split('/').includes('..')) {
          out.push(`allow glob ${JSON.stringify(glob)} must be /segment/segment of letters, digits and ._-*`)
        } else if (/[*]/.test(glob.split('/').pop()) || glob.split('/').pop().startsWith('.')) {
          // An entry lifts the upload guard for what it matches, so it must name a file:
          // "/*" or "/x/*.json" would lift it for everything there, and no dotfile is ever liftable.
          out.push(`allow glob ${JSON.stringify(glob)} must end in a full file name: no * in it, and never a dotfile`)
        }
      }
    }
  }
  if (row.exclude !== undefined) {
    if (!Array.isArray(row.exclude)) {
      out.push('exclude must be a list of paths')
    } else {
      for (const path of row.exclude) {
        if (typeof path !== 'string' || !/^(\/[A-Za-z0-9._-]+)+$/.test(path) || path.split('/').includes('..')) {
          out.push(`exclude path ${JSON.stringify(path)} must be /segment/segment of letters, digits and ._-`)
        }
      }
    }
  }
  return out
}

function parseArgs(argv) {
  return {
    offline: argv.includes('--offline'),
    record: argv.includes('--record'),
    report: argv.includes('--report'),
    file: argv.includes('--file') ? argv[argv.indexOf('--file') + 1] : 'fleet.json',
    backlog: argv.includes('--backlog') ? argv[argv.indexOf('--backlog') + 1] : 'docs/backlog.json',
  }
}

function todayUtc() {
  const now = new Date()
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
}

/**
 * Does `path` exist on the repository's default branch?
 *
 * Returns a tri-state. An API failure must never collapse into "absent": that
 * would report a project as under-equipped during an outage, and crying wolf
 * is how a check gets switched off, taking its real detections with it.
 */
/**
 * The slug of the checkout this is running in, so the repository holding the
 * registry can be checked against the tree in front of us rather than against
 * its own default branch.
 *
 * Without this the org repo always lags its own pull request by one merge: the
 * change that adds a file and the entry claiming it can never be green at the
 * same time, and the only ways out are to merge red or to weaken the check.
 */
function localSlug() {
  try {
    const remote = execFileSync('git', ['remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
    return /github\.com[:/]([^/]+)\/(.+?)(?:\.git)?\/?$/.exec(remote)?.slice(1, 3).join('/') ?? null
  } catch {
    return null
  }
}

const HERE = localSlug()

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

/**
 * Can the current credentials see this repository at all?
 *
 * The distinction is the whole point. GitHub answers 404 for a private
 * repository the token cannot see, exactly as it answers 404 for a path that
 * is not there — so a missing-file result is only meaningful once the
 * repository itself has been shown to be readable. Skipping this probe is how
 * the first run of this check announced that BinderCurve had adopted nothing:
 * a workflow's default token is scoped to its own repository, every sibling
 * came back 404, and four present files were reported absent.
 */
const visibility = new Map()
function repoVisible(slug) {
  if (!visibility.has(slug)) {
    try {
      gh(['api', `repos/${slug}`, '--jq', '.name'])
      visibility.set(slug, true)
    } catch {
      visibility.set(slug, false)
    }
  }
  return visibility.get(slug)
}

/**
 * Every workflow file in the repository, tri-state like `repoHasFile`.
 *
 * `text` is the join, because "does anything here enforce a floor" is a
 * question about the repository rather than about one file. `byPath` keeps them
 * separate, because a declared waiver names the workflow it trusts, and a
 * waiver verified against the join would pass while pointing at a file that
 * does not exist.
 */
const workflowCache = new Map()
function repoWorkflows(slug) {
  if (workflowCache.has(slug)) return workflowCache.get(slug)
  const result = readWorkflows(slug)
  workflowCache.set(slug, result)
  return result
}

const nothing = (state) => ({ state, text: '', byPath: new Map() })
const found = (byPath) => ({
  state: 'present',
  byPath,
  text: [...byPath.values()].join('\n'),
})

function readWorkflows(slug) {
  const dir = '.github/workflows'
  if (slug === HERE) {
    if (!existsSync(dir)) return nothing('absent')
    const names = readdirSync(dir).filter((name) => /\.ya?ml$/.test(name))
    if (names.length === 0) return nothing('absent')
    return found(new Map(names.map((name) => [`${dir}/${name}`, readFileSync(join(dir, name), 'utf8')])))
  }
  if (!repoVisible(slug)) return nothing('unreadable')

  let listing
  try {
    listing = JSON.parse(gh(['api', `repos/${slug}/contents/${dir}`]))
  } catch (cause) {
    const message = String(cause.stderr ?? cause.message)
    return nothing(/404|Not Found/i.test(message) ? 'absent' : 'unknown')
  }

  const paths = (Array.isArray(listing) ? listing : [])
    .filter((item) => item.type === 'file' && /\.ya?ml$/.test(item.name ?? ''))
    .map((item) => item.path)
  if (paths.length === 0) return nothing('absent')

  const byPath = new Map()
  for (const path of paths) {
    try {
      const encoded = JSON.parse(gh(['api', `repos/${slug}/contents/${path}`])).content ?? ''
      byPath.set(path, Buffer.from(encoded, 'base64').toString('utf8'))
    } catch {
      // One unreadable workflow among several would otherwise let the join look
      // complete while missing the file that had the wiring in it.
      return nothing('unknown')
    }
  }
  return found(byPath)
}

function repoHasFile(slug, path) {
  if (slug === HERE) return existsSync(path) ? 'present' : 'absent'
  if (!repoVisible(slug)) return 'unreadable'
  try {
    gh(['api', `repos/${slug}/contents/${path}`, '--jq', '.sha'])
    return 'present'
  } catch (cause) {
    const message = String(cause.stderr ?? cause.message)
    if (/404|Not Found/i.test(message)) return 'absent'
    return 'unknown'
  }
}

const { offline, file, record, report, backlog } = parseArgs(process.argv.slice(2))

let doc
try {
  doc = JSON.parse(readFileSync(file, 'utf8'))
} catch (cause) {
  console.error(`\n✗ check-fleet: cannot read ${file} (${cause.message})\n`)
  process.exit(1)
}

const projects = doc.projects ?? []
const problems = []
// Findings that mean the audit could not run, as opposed to findings about the
// fleet. A scheduled report fails on these and only on these.
const cannotRun = []

// Fail closed: an empty registry would satisfy every per-project assertion
// below by having none to make.
if (projects.length < 10) {
  console.error(
    `\n✗ check-fleet: ${file} lists ${projects.length} project(s).\n` +
      '  There are more than that. Every check below would pass over the gap.\n',
  )
  process.exit(1)
}

const today = todayUtc()
const seen = new Set()
const unreadable = new Set()

for (const project of projects) {
  const where = `${project.slug ?? '(no slug)'}`

  if (typeof project.slug !== 'string' || !project.slug.includes('/')) {
    problems.push(`${where}: slug must be owner/repo`)
    continue
  }
  if (seen.has(project.slug)) problems.push(`${where}: listed twice`)
  seen.add(project.slug)

  if (!ARCHETYPES.has(project.archetype)) {
    problems.push(`${where}: unknown archetype "${project.archetype}"`)
  }
  // scripts/site-deploy.sh refuses a stamp-less upload for a site marked here, so the
  // key is read with `=== true`: anything else would quietly mean "not built".
  if (project.buildStamp !== undefined && project.buildStamp !== true) {
    problems.push(`${where}: buildStamp must be true or absent, got ${JSON.stringify(project.buildStamp)}`)
  } else if (project.buildStamp === true && project.archetype === 'static-no-npm') {
    problems.push(`${where}: buildStamp is true but a static-no-npm site has no build to write dist/.build-sha`)
  }
  // scripts/site-deploy.sh reads this key to send a deploy to a Cloudflare Worker as well as
  // the nginx host, and refuses a malformed one at deploy time. The same rules here, so a
  // bad row fails its pull request and never a release.
  if (project.worker !== undefined) {
    const site = String(project.slug).split('/').pop()
    for (const problem of workerRowProblems(project.worker, site)) problems.push(`${where}: worker: ${problem}`)
    // The Worker is named for the site with dashes for dots: a-b.com and a.b.com would share one.
    const twin = projects.find((p) => p !== project && p.worker !== undefined && String(p.slug).split('/').pop().replaceAll('.', '-') === site.replaceAll('.', '-'))
    if (twin) problems.push(`${where}: worker: its Worker would have the same name as the one of ${twin.slug}`)
  }
  if (!Number.isInteger(project.tier) || project.tier < 0 || project.tier > 3) {
    problems.push(`${where}: tier must be 0-3, got ${project.tier}`)
    continue
  }
  if (!Object.hasOwn(MONITOR_CLASSES, project.monitorClass)) {
    problems.push(
      `${where}: monitorClass must be one of ${Object.keys(MONITOR_CLASSES).join(', ')}` +
        (project.monitorClass === undefined ? '' : `, got "${project.monitorClass}"`),
    )
  } else if (project.dormantUntil !== undefined && project.monitorClass !== 'dormant') {
    problems.push(
      `${where}: dormant but monitorClass is ${project.monitorClass}. ` +
        'A stood-down project does not get a live monitor class.',
    )
  } else if (project.dormantUntil === undefined && project.monitorClass === 'dormant') {
    problems.push(
      `${where}: monitorClass dormant but has no dormantUntil. ` +
        'Dormancy is a dated stand-down, not a label.',
    )
  }
  if (typeof project.owner !== 'string' || project.owner === '') {
    problems.push(`${where}: needs an owner. Unowned work is nobody's work.`)
  }

  /**
   * A project can be stood down: not going live, so its workflow triggers are
   * off and nothing runs. That is tier 0's existing meaning — "the gate is off
   * in its workflow" — so dormancy is recorded there rather than as an
   * exemption bolted onto a tier that describes wiring which no longer fires.
   * A dormant project left at tier 1 would keep counting toward the fleet's
   * coverage while asserting nothing, which is the failure this registry is for.
   *
   * The date is the point. Standing something down is a reasonable decision;
   * standing it down until further notice is how it becomes permanent without
   * anyone choosing that. When the date lapses the monthly fleet audit says so
   * (dateWarnings), so continuing has to be decided again.
   */
  const dormant = project.dormantUntil !== undefined
  if (dormant) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(project.dormantUntil)) {
      problems.push(
        `${where}: dormantUntil must be YYYY-MM-DD. Without a date this is not a ` +
          'deferral, it is an exit.',
      )
    }
    if ((project.dormantReason ?? '').length < 40) {
      problems.push(
        `${where}: dormantUntil needs a dormantReason saying what was switched off ` +
          'and why. An unexplained stand-down reads as an oversight later.',
      )
    }
    if (project.tier !== 0) {
      problems.push(
        `${where}: dormant but claims tier ${project.tier}. A tier describes wiring ` +
          'that fires; this project runs on request only, so tier 0 is the honest ' +
          'record and keeps it out of the coverage counts.',
      )
    }
  }

  // The format is schema and fails everywhere. How old the date is does not:
  // that is a warning from dateWarnings(), online only.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(project.verifiedAt ?? '')) {
    problems.push(`${where}: verifiedAt must be YYYY-MM-DD`)
  }

  /**
   * A project may satisfy a tier with a file in a different place — the org
   * repo holds the canonical kit under `templates/`, and a project may have
   * had its own equivalent since before the kit existed. The override moves
   * the path; it does not waive the requirement, and it must say why, so the
   * exception stays a decision someone made rather than a hole.
   */
  const overrides = project.evidencePaths ?? {}
  if (Object.keys(overrides).length > 0 && !project.evidenceReason) {
    problems.push(
      `${where}: uses evidencePaths but gives no evidenceReason. An unexplained ` +
        'exception is indistinguishable from a mistake.',
    )
  }
  for (const key of Object.keys(overrides)) {
    const known = Object.values(TIER_EVIDENCE).flat().some(([path]) => path === key)
    if (!known) {
      problems.push(
        `${where}: evidencePaths overrides "${key}", which is not a tier requirement. ` +
          'A stale override silently stops covering the thing it renamed.',
      )
    }
  }

  /*
   * A declared inline floor, for a repository that enforces the count in shell
   * rather than through the kit — the org repo counts its own kit assertions
   * with `-lt 50`. Declared *and* verified: the pattern is looked for in the
   * named file, so a waiver cannot outlive the thing it describes.
   */
  const declaredFloor = project.tierTwoFloor
  if (declaredFloor !== undefined) {
    if (
      typeof declaredFloor.workflow !== 'string' ||
      typeof declaredFloor.pattern !== 'string' ||
      typeof declaredFloor.reason !== 'string' ||
      declaredFloor.reason.length < 20
    ) {
      problems.push(
        `${where}: tierTwoFloor needs workflow, pattern and a reason of substance. ` +
          'An unexplained waiver is indistinguishable from a mistake.',
      )
    }
  }

  // Playwright policy is a claim about a workflow. This repository is read
  // from the working tree. Everyone else is asked only once they claim a
  // tier, which is the same moment the rest of this check starts making
  // network calls — dropping a project to tier 0 is how the tests avoid
  // calling GitHub. A stood-down repo that turns Playwright back on is
  // caught when its tier is raised, which is when the gate is supposed to
  // start firing again.
  if (project.slug === HERE || (!offline && project.tier > 0)) {
    const workflows = repoWorkflows(project.slug)
    if (workflows.state === 'unreadable') {
      unreadable.add(project.slug)
    } else if (workflows.state === 'unknown') {
      const message = `${where}: could not read .github/workflows (not a 404). Reported rather than assumed.`
      problems.push(message)
      cannotRun.push(message)
    } else if (workflows.state === 'present' && Object.hasOwn(MONITOR_CLASSES, project.monitorClass)) {
      const clash = assertMonitorWorkflow(project.monitorClass, workflows.byPath)
      if (clash) problems.push(`${where}: ${clash}`)
    }
  }

  if (offline || project.tier === 0) continue

  // The half that makes this a check rather than a table: ask the repository.
  for (let tier = 1; tier <= project.tier; tier += 1) {
    for (const [required, what] of TIER_EVIDENCE[tier] ?? []) {
      const path = overrides[required] ?? required
      const state = repoHasFile(project.slug, path)
      if (state === 'absent') {
        problems.push(
          `${where}: claims tier ${project.tier} but has no ${path} — ${what} is required at tier ${tier}. ` +
            'Adopt it, or lower the tier.',
        )
      } else if (state === 'unreadable') {
        unreadable.add(project.slug)
      } else if (state === 'unknown') {
        const message =
          `${where}: could not read ${path} (not a 404). Reported rather than assumed, because ` +
          'a lookup that failed is not evidence of absence.'
        problems.push(message)
        cannotRun.push(message)
      }

      /*
       * An override survives the reason it was written for. BinderCurve kept
       * one pointing at scripts/assert-tests-executed.mjs for weeks after
       * adopting the vendored copy, and it was only noticed because the local
       * file was eventually deleted and the lookup went absent. Had both
       * existed, nothing would ever have said so.
       *
       * So when the canonical path is present too, the exception has expired:
       * say it, name both paths, and make removing it the cheap move.
       */
      if (path !== required && state === 'present' && repoHasFile(project.slug, required) === 'present') {
        problems.push(
          `${where}: overrides ${required} to ${path}, but ${required} is present now. ` +
            'The exception has outlived its reason — drop the override so the ' +
            'canonical path is what gets checked.',
        )
      }
    }

    /*
     * Tier 2's real question, asked of the workflows rather than of a filename
     * that every kit consumer has.
     */
    if (tier === 2) {
      const workflows = repoWorkflows(project.slug)
      if (workflows.state === 'unreadable') {
        unreadable.add(project.slug)
      } else if (workflows.state === 'unknown') {
        const message = `${where}: could not read .github/workflows (not a 404). Reported rather than assumed.`
        problems.push(message)
        cannotRun.push(message)
      } else if (workflows.state === 'absent') {
        problems.push(
          `${where}: claims tier ${project.tier} but has no workflows, so nothing enforces an ` +
            'executed-test floor. Wire one, or lower the tier.',
        )
      } else if (declaredFloor !== undefined) {
        /*
         * A declared floor decides the question on its own, and is checked
         * against the file it names rather than against the join — a waiver
         * verified against every workflow at once would keep passing while
         * pointing at a file somebody deleted.
         */
        const named = workflows.byPath.get(declaredFloor.workflow)
        if (named === undefined) {
          problems.push(
            `${where}: tierTwoFloor names ${declaredFloor.workflow}, which cannot be read. ` +
              'A waiver pointing at a file that is not there waives the requirement and ' +
              'checks nothing.',
          )
        } else if (!named.includes(declaredFloor.pattern)) {
          problems.push(
            `${where}: tierTwoFloor claims ${declaredFloor.workflow} enforces ` +
              `"${declaredFloor.pattern}", and that file no longer contains it. A waiver ` +
              'that has stopped describing the repository is worse than none.',
          )
        }
      } else if (tierTwoWiring([...workflows.byPath.values()]) === null) {
        problems.push(
          `${where}: claims tier ${project.tier}, and no workflow enforces an executed-test ` +
            `floor above ${FLOOR_ABOVE}. The shared gate runs the assertion only when ` +
            'test-report is set, so min-tests on its own configures a step that never runs. ' +
            'Pass a report with a measured floor, or lower the tier.',
        )
      }
    }
  }
}

/**
 * An offline run reads the registry back to itself. That is worth doing, the
 * schema is a real check, but it verifies no claim against any repository, and
 * says so. It used to carry a deadline for the online run (`onlineGraceUntil`)
 * and fail every pull request when the date passed; that was a check failing on
 * something no pull request could change, so the deadline is now the monthly
 * fleet-audit run reporting, not this run failing.
 */
const onlineAt = doc.onlineVerifiedAt ?? null
if (onlineAt !== null && !/^\d{4}-\d{2}-\d{2}$/.test(onlineAt)) {
  problems.push(`onlineVerifiedAt must be a YYYY-MM-DD date or null, got ${onlineAt}`)
}

/**
 * Repositories the credentials could not open are a credentials problem, and
 * they are reported once rather than once per missing file — forty confident
 * accusations are how a check trains its reader to skip the output.
 */
if (unreadable.size > 0) {
  problems.push(
    `cannot see ${unreadable.size} repositor${unreadable.size === 1 ? 'y' : 'ies'} ` +
      `(${[...unreadable].sort().join(', ')}). These are private, and a workflow's default ` +
      'GITHUB_TOKEN reaches only its own repository, so every lookup came back 404 — which ' +
      'means "cannot see", not "not there". Supply a token with read access to the ' +
      'organisation, or pass --offline and accept that no tier was verified.',
  )
  cannotRun.push(problems.at(-1))
}

// Dates only ever warn, and only where something can act on them.
const warnings = offline ? [] : dateWarnings(projects, today)
const say = (kind, text) =>
  console.error(process.env.GITHUB_ACTIONS ? `::${kind}::${text}` : `  ${kind}: ${text}`)

// `created` and `updated` are optional on backlog entries. One warning per file
// lists the entries without them; it never changes the exit code.
try {
  const undated = missingDates(JSON.parse(readFileSync(backlog, 'utf8')))
  if (undated.length > 0) {
    say('warning', `${backlog}: ${undated.length} backlog entr${undated.length === 1 ? 'y' : 'ies'} missing created or updated (${undated.map((found) => found.id).join(', ')})`)
  }
} catch {
  // No backlog here is the tier check's business, not this warning's.
}

if (report) {
  // The scheduled audit: findings are information, inability to look is failure.
  for (const problem of problems) say('warning', problem)
  for (const warning of warnings) say('warning', warning)
  if (cannotRun.length > 0) {
    console.error(`\n✗ fleet audit could not run: ${cannotRun.length} lookup(s) failed.\n`)
    process.exit(1)
  }
  console.log(
    `fleet audit: ${projects.length} project(s), ${problems.length} finding(s), ` +
      `${warnings.length} date warning(s). Findings are reported, not failed.`,
  )
  process.exit(0)
}

for (const warning of warnings) say('warning', warning)

if (problems.length > 0) {
  console.error(`\n✗ fleet registry: ${problems.length} problem(s)\n`)
  for (const problem of problems) console.error(`  - ${problem}`)
  console.error('')
  process.exit(1)
}

/**
 * A successful online run is the only thing that lifts the deadline, so there
 * has to be a way to record one that is not "remember to edit the JSON". The
 * flag is explicit rather than automatic: writing the date is a claim, and a
 * claim made silently by a script is how the registry would rot back into the
 * fiction this whole file exists to prevent.
 */
if (!offline && record) {
  const today10 = today.toISOString().slice(0, 10)
  const source = readFileSync(file, 'utf8')
  const updated = source.replace(
    /("onlineVerifiedAt":\s*)(null|"\d{4}-\d{2}-\d{2}")/,
    `$1"${today10}"`,
  )
  if (updated === source) {
    console.error('\n✗ check-fleet --record: no onlineVerifiedAt field to update.\n')
    process.exit(1)
  }
  writeFileSync(file, updated, 'utf8')
  console.log(`  recorded onlineVerifiedAt: ${today10} in ${file}`)
}

const byTier = {}

for (const p of projects) byTier[p.tier] = (byTier[p.tier] ?? 0) + 1
const tally = Object.keys(byTier)
  .sort()
  .map((t) => `tier ${t}: ${byTier[t]}`)
  .join(', ')

console.log(
  `✓ fleet: ${projects.length} project(s) (${tally})` +
    (offline
      ? '\n  --offline: did NOT verify any claimed tier against its repository.' +
        `\n  Online verification ${onlineAt ? `last ran ${onlineAt}` : 'has never run'}` +
        ' (information only; fleet-audit.yml reports it monthly).'
      : ''),
)
