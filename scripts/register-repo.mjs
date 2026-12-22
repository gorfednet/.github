#!/usr/bin/env node
/**
 * Register a new repository with the fleet in one run (plan row 5.6). A session
 * runs it after installing the kit (ops control/handoff/2026-11-13-bootstrap-registers.md,
 * step 5; the verification-bootstrap skill, step 5), before the new
 * repository's first pull request.
 *
 *   node scripts/register-repo.mjs --slug gorfednet/<name> --repo-dir <clone> \
 *     --archetype <a> --tier <n> --monitor-class <c> --summary "<one line>" \
 *     --visibility public|private [--public-name] [--ops-dir <ops clone>] [--mode merge-only|off] \
 *     [--expected-checks "check / check,..."] [--priority 1-6] [--space <Herdr space>] \
 *     [--row <plan row>] [--date YYYY-MM-DD] [--dry-run]
 *
 * It writes, and never overwrites (an existing file is kept and reported):
 *   in the new repository: .github/workflows/claude-review.yml, REVIEW.md,
 *     CLAUDE.md (with the plan-of-record pointer), docs/backlog.json;
 *   in this repository: the fleet.json entry (which is also what puts the
 *     repository in fleet-status), the ship-bot row in config.example.json,
 *     a patch for patch-config.mjs that adds the same row to the live config,
 *     and a regenerated FLEET.md;
 *   in the ops clone, when given: a queued Herdr job (1.11 format) for the
 *     first triage pass, and the repository's tab in herdr-spaces.
 *
 * This repository is public, and its privacy guard refuses a private
 * repository's name (row 10.6, 21 December 2026: a private registration was
 * written here and caught only by the R2 read). So --visibility has no default,
 * and `public` is checked with GitHub before anything is written: a repository
 * that is private, can't be read or doesn't exist yet is refused (row 1.568).
 * A private repository gets nothing in this repository: no fleet.json entry, no
 * config.example.json row, no FLEET.md line. Its ship-bot patch goes to the ops
 * clone's control/ship-bot-patches/ instead, where the rows of the other private
 * repositories live, so --ops-dir is required.
 *
 * --public-name is for a private repository whose name may be public, such as one
 * named for its public site. It is then listed here like a public one, and keeps
 * a private one's pool steps. It works only when the allowlist on origin/main has
 * a `repo <name>` line. A `site` line isn't enough: the guard still reads
 * `gorfednet/<name>` for a site, and every register here holds that form.
 *
 * Then it prints the steps for the session (labels), Desk (pool, ship-bot patch)
 * and the owner (pool App, review secret, trust dialog). Ship-bot merges nothing in the
 * repository until Desk has applied the patch.
 *
 * It never reads the live ship-bot config. It refuses a slug that fleet.json or
 * config.example.json already has, and stops before writing anything when any
 * input is invalid.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMain } from './lib/isMain.mjs'
import { ARCHETYPES } from './lib/fleetFacts.mjs'
import { MONITOR_CLASSES } from './monitor-class.mjs'
import { ALLOWLIST_PATH, parseAllowlist } from './privacy-guard.mjs'
import { HOLD_LABEL, READY_LABEL, validateConfig } from '../ship-bot/lib/config.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
export const GITHUB_DIR = join(HERE, '..')
const SPACE_BY_PRIORITY = { 1: 'Infra', 2: '4th Culture', 3: 'Sites', 4: 'Resumes', 5: 'MoonMan', 6: 'BinderCurve' }
export { ARCHETYPES }
export const MONITOR_CLASS_NAMES = Object.keys(MONITOR_CLASSES)

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'))
const fill = (text, vars) => text.replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? '')

/** Check the options and fill in defaults. Returns { opts, problems }. */
export function resolveOptions(input) {
  const problems = []
  const slug = input.slug ?? ''
  const m = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/.exec(slug)
  if (!m) problems.push('--slug: owner/name required')
  const name = m?.[2] ?? ''
  const tier = Number(input.tier)
  if (![1, 2, 3].includes(tier)) problems.push('--tier: 1, 2 or 3 (tier 0 is not adopted, so not registered)')
  if (!ARCHETYPES.includes(input.archetype)) problems.push(`--archetype: one of ${ARCHETYPES.join(', ')}`)
  if (!MONITOR_CLASS_NAMES.includes(input.monitorClass)) problems.push(`--monitor-class: one of ${MONITOR_CLASS_NAMES.join(', ')}`)
  if (!input.summary?.trim()) problems.push('--summary: one line on what the repository is')
  if (!input.repoDir) problems.push('--repo-dir: the new repository\'s clone')
  const mode = input.mode ?? 'merge-only'
  if (!['merge-only', 'off'].includes(mode)) problems.push('--mode: merge-only or off. A deploy row needs its deploy steps, so it comes in a later patch')
  const priority = Number(input.priority ?? 3)
  if (!(priority >= 1 && priority <= 6 && Number.isInteger(priority))) problems.push('--priority: 1 to 6')
  const date = input.date ?? new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' })
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) problems.push('--date: YYYY-MM-DD')
  const expectedChecks = (input.expectedChecks ?? 'check / check').split(',').map((s) => s.trim()).filter(Boolean)
  if (expectedChecks.length === 0) problems.push('--expected-checks: at least one check name')
  const visibility = input.visibility
  if (!['public', 'private'].includes(visibility)) problems.push('--visibility: public or private (no default: a private name must never reach this public repository)')
  const publicName = Boolean(input.publicName)
  if (publicName && visibility !== 'private') problems.push('--public-name: only for --visibility private (a public repository is always listed)')
  if (visibility === 'private' && !publicName && !input.opsDir) problems.push('--ops-dir: required for a private repository, whose ship-bot patch goes to ops control/ship-bot-patches/')
  const row = input.row ?? '5.6'
  if (!/^\d+(\.\d+)*[a-z]?$/.test(row)) problems.push('--row: a plan row id such as 10.6')
  const id = name.toLowerCase().replace(/[^a-z0-9-]+/g, '-')
  return {
    problems,
    opts: {
      slug, name, tier, mode, priority, date, expectedChecks, visibility, row,
      // Two questions: isPrivate is GitHub's visibility (the pool), listed is whether the name may be in this public repository.
      isPrivate: visibility !== 'public',
      listed: visibility === 'public' || (visibility === 'private' && publicName),
      archetype: input.archetype, monitorClass: input.monitorClass, summary: input.summary?.trim(),
      repoDir: input.repoDir, opsDir: input.opsDir, githubDir: input.githubDir ?? GITHUB_DIR,
      dir: input.dir ?? name,
      sourceRoot: input.sourceRoot ?? join(homedir(), 'Developer', 'gorfednet'),
      space: input.space ?? SPACE_BY_PRIORITY[priority],
      jobId: `reg-${id.slice(0, 21)}-triage`,
      dryRun: Boolean(input.dryRun),
    },
  }
}

const gh = (args) => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 })
const git = (args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 })

/**
 * Why the name may not be written into this public repository, or null. The caller's word is not enough:
 * GitHub says a repository is public, and the privacy guard's allowlist on origin/main (the copy the guard
 * reads, never the working tree) says a private one's name may be. Anything unreadable is a refusal.
 */
export function listingProblem(o, { ghRun = gh, gitRun = git } = {}) {
  if (!o.listed) return null
  if (o.isPrivate) {
    let allow
    try {
      // Fetched first, and read from FETCH_HEAD: a line main has since dropped must not clear a name, and a clone
      // with a narrowed refspec fetches main without moving origin/main.
      gitRun(['-C', o.githubDir, 'fetch', '-q', 'origin', 'main'])
      allow = parseAllowlist(gitRun(['-C', o.githubDir, 'show', `FETCH_HEAD:${ALLOWLIST_PATH}`]))
    } catch (e) {
      return `--public-name: could not read ${ALLOWLIST_PATH} on origin/main (${String(e.message).split('\n')[0]})`
    }
    return allow.repos.includes(o.name.toLowerCase())
      ? null
      : `--public-name: ${ALLOWLIST_PATH} on origin/main has no line \`repo ${o.name}\`, so the privacy guard would refuse ${o.slug} here. Merge that line first, or leave the flag out`
  }
  let repo
  try {
    repo = JSON.parse(ghRun(['api', `repos/${o.slug}`]))
  } catch {
    return `--visibility public: GitHub could not show ${o.slug} (not created yet, no access, or gh failed), so its name stays out of this public repository. Create it first, or pass --visibility private`
  }
  // A renamed repository answers under its new name: the old one is not the name GitHub calls public.
  if (String(repo?.full_name).toLowerCase() !== o.slug.toLowerCase()) return `--visibility public: GitHub answered for another repository than ${o.slug} (renamed or moved?)`
  if (repo.visibility !== 'public' || repo.private !== false) return `--visibility public: GitHub says ${o.slug} is not public. Pass --visibility private`
  return null
}

export function shipBotRow(o) {
  const row = { slug: o.slug, dir: o.dir, mode: o.mode }
  if (o.mode === 'merge-only') row.reason = 'a new repository: deploy steps come in a later patch, once it has something to deploy'
  if (o.mode === 'off') row.note = `Registered ${o.date}, off until it has CI.`
  else Object.assign(row, { claudeReview: true, live: false, expectedChecks: o.expectedChecks })
  return row
}

export function fleetEntry(o) {
  return {
    slug: o.slug, archetype: o.archetype, tier: o.tier, monitorClass: o.monitorClass,
    owner: 'gorf', verifiedAt: o.date, note: `${o.summary} Registered by scripts/register-repo.mjs on ${o.date}.`,
  }
}

export function herdrJob(o) {
  return {
    status: 'queued', kind: 'claude', budget: 'sonnet', restart: 'never', maxAttempts: 2,
    trigger: { type: 'once' },
    id: o.jobId,
    title: `${o.name}: first pass on the kit's findings after registration`,
    priority: o.priority,
    repo: o.slug,
    run: {
      role: 'builder', pr: true, maxMinutes: 60, maxTokens: 300000,
      cwd: join(o.sourceRoot, o.dir),
      task: 'This repository was just registered with the fleet. Run the four kit checks named in the verification-bootstrap skill, step 2, and triage what they found into docs/backlog.json (symptom, evidence, status). Fix only what is mechanical; leave the rest as entries.',
    },
    next: `${o.dir}/docs/backlog.json`,
  }
}

/** The lines the owner needs, in words; the session gives them at the right moment. */
export function ownerLines(o) {
  return [
    ...(o.isPrivate
      ? [`Pool App for ${o.slug}: open https://github.com/settings/installations (signed in as gorfednet), click Configure beside the pool's GitHub App, add ${o.name} under Repository access, then Save. If it shows All repositories, nothing to change. Until the App covers it, the pool skips the repository.`]
      : []),
    `Review secret for ${o.slug}: gh secret set CLAUDE_CODE_OAUTH_TOKEN --repo ${o.slug} (it prompts; the value is the fleet's token from claude setup-token). The Claude review cannot run without it, so ship-bot will not merge there.`,
    ...(!o.listed
      ? [`Privacy guard for ${o.slug}: add ${o.name} to the PRIVATE_REPOS secret on gorfednet/.github, both the Actions and the Dependabot copy, or its CI guard won't refuse the name there. Until then only the push guard on this Mac can, from its own copy of the list, which it refreshes from GitHub at most once a day, so a new name can be missing from it.`]
      : [`Fleet-status read for ${o.slug}: if FLEET_READ_TOKEN is limited to selected repositories, add this one, or STATUS.md lists it as unavailable.`]),
    ...(o.opsDir ? [`Herdr job ${o.jobId}: open ${join(o.sourceRoot, o.dir)} once in Claude Code so the folder is trusted, or the job parks at the trust dialog.`] : []),
  ]
}

/** The lines for Desk (row 1.500: applying a ship-bot patch and pool installs are Desk's). */
export function deskLines(o, patchFile) {
  // An `off` row has no `live` key: there is nothing to switch on until a later patch gives it a mode.
  const live = o.mode === 'off' ? '' : `, then node ~/.ship-bot/app/ship-bot.mjs --set-repo-live ${o.slug} true, since the row ships live: false`
  return [
    o.isPrivate
      ? `Pool for ${o.slug}: a repository row and a \`playwright\` row in ops infra/ci-runner/pools.conf with a label of its own, HEAVY_RUNS_ON ["self-hosted","linux","<label>"] on the repository, then a pool install of the ops merge (bc-ci-pool-install).`
      : `Pool for ${o.slug}: none. The pool refuses a public repository (ops infra/ci-runner/README.md), and the shared workflows run it hosted.`,
    !o.listed
      ? `Ship-bot row for ${o.slug}: once the ops pull request has merged, node ~/.ship-bot/app/patch-config.mjs ~/Developer/gorfednet/ops/.claude/worktrees/tools-main/control/ship-bot-patches/${patchFile}${live}.`
      : `Ship-bot row for ${o.slug}: apply ship-bot/patches/${patchFile} with patch-config.mjs once this pull request has merged and install.sh has copied it${live}.`,
    ...(!o.listed ? [`STATUS.md: fleet-status reads only this repository's public registers, so ${o.slug} won't appear there, as for the other private repositories registered through ops patches.`] : []),
  ]
}

/**
 * The two labels ship-bot reads on a pull request. A new repository has neither,
 * so sessions couldn't label its first merge (21 November 2026). No `--force`:
 * the settings deny list refuses `gh label create` with it (it would overwrite a
 * label someone edited), and a second run only fails with "already exists".
 */
export const SHIP_BOT_LABELS = [
  { name: READY_LABEL, color: '0e8a16', description: 'Gates passed: ship-bot merges this pull request' },
  { name: HOLD_LABEL, color: 'b60205', description: 'Ship-bot must not merge this pull request' },
]

export function labelCommands(o) {
  return SHIP_BOT_LABELS.map((l) => `gh label create ${l.name} --repo ${o.slug} --color ${l.color} --description "${l.description}"`)
}

/** Plan every write. Returns { writes: [{path, content, kind}], kept: [path], problems }. */
export function plan(o) {
  const writes = []
  const kept = []
  const problems = []
  const put = (path, content, { overwrite = false } = {}) => {
    if (!overwrite && existsSync(path)) kept.push(path)
    else writes.push({ path, content })
  }
  const vars = { name: o.name, slug: o.slug, summary: o.summary }
  const t = (p) => readFileSync(join(o.githubDir, 'templates', p), 'utf8')

  // The new repository.
  if (!existsSync(o.repoDir)) problems.push(`${o.repoDir}: no such clone`)
  put(join(o.repoDir, '.github/workflows/claude-review.yml'), t('claude-review.yml'))
  put(join(o.repoDir, 'REVIEW.md'), fill(t('register/REVIEW.md'), vars))
  const claudeMd = join(o.repoDir, 'CLAUDE.md')
  const pointer = fill(t('register/CLAUDE.md'), vars)
  const snippet = t('CLAUDE.snippet.md')
  if (!existsSync(claudeMd)) put(claudeMd, `${pointer}${snippet}`)
  else {
    // An existing CLAUDE.md keeps its words; only the missing sections go on the end.
    const have = readFileSync(claudeMd, 'utf8')
    let add = ''
    if (!have.includes('## Plan of record')) add += `\n${pointer.slice(pointer.indexOf('## Plan of record'))}`
    if (!have.includes('## Handoffs and status')) add += `\n${snippet}`
    if (add) put(claudeMd, `${have.trimEnd()}\n${add}`, { overwrite: true })
    else kept.push(claudeMd)
  }
  // The template's example entry fails check-backlog by design. A new repository
  // starts empty, with the template's emptyReason, until the first triage pass.
  const backlog = JSON.parse(t('verification-kit/templates/backlog.json'))
  backlog.entries = []
  put(join(o.repoDir, 'docs/backlog.json'), `${JSON.stringify(backlog, null, 2)}\n`)

  // This repository: fleet.json, ship-bot's example config and the patch. A repository
  // that isn't listed (or whose visibility nobody gave) writes nothing here; its row is still checked against the example config.
  const fleetPath = join(o.githubDir, 'fleet.json')
  const fleet = readJson(fleetPath)
  if (fleet.projects.some((p) => p.slug === o.slug)) problems.push(`fleet.json already has ${o.slug}`)
  fleet.projects.push(fleetEntry(o))
  if (o.listed) writes.push({ path: fleetPath, content: `${JSON.stringify(fleet, null, 2)}\n` })

  const configPath = join(o.githubDir, 'ship-bot/config.example.json')
  const config = readJson(configPath)
  const row = shipBotRow(o)
  if (config.repos.some((r) => r.slug === o.slug)) problems.push(`ship-bot/config.example.json already has ${o.slug}`)
  if (config.repos.some((r) => r.dir === o.dir)) problems.push(`ship-bot/config.example.json already uses dir ${o.dir}`)
  config.repos.push(row)
  if (problems.length === 0) for (const p of validateConfig(config)) problems.push(`ship-bot row: ${p}`)
  if (o.listed) writes.push({ path: configPath, content: `${JSON.stringify(config, null, 2)}\n` })

  const label = `${o.date}-register-${o.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-')}`
  const patchFile = `${label}.json`
  const note = !o.listed
    ? `Plan row ${o.row}: registers ${o.slug} (scripts/register-repo.mjs). A private repository, so the row lives here and not in the public .github's config.example.json.`
    : `Plan row ${o.row}: registers ${o.slug} (scripts/register-repo.mjs). Adds the row config.example.json gained in the same pull request.`
  // A new repository has no merged pull request, so ship-bot's --check-patch (row 1.181)
  // would refuse every expected check at apply. Registering is the decision that they
  // may be unseen.
  const patch = { label, note, add: [row] }
  if (row.expectedChecks?.length) patch.allowUnseen = { [o.slug]: [...row.expectedChecks] }
  let patchPath = join(o.githubDir, 'ship-bot/patches', patchFile)
  if (!o.listed) {
    const dir = join(o.opsDir ?? '', 'control/ship-bot-patches')
    if (!existsSync(dir)) problems.push(`${dir}: not an ops clone`)
    patchPath = join(dir, patchFile)
  }
  if (existsSync(patchPath)) problems.push(`${patchPath} exists`)
  writes.push({ path: patchPath, content: `${JSON.stringify(patch, null, 2)}\n` })

  // The ops clone: the Herdr job and the space tab.
  if (o.opsDir) {
    const herdr = join(o.opsDir, 'hosts/gorfpael/herdr')
    if (!existsSync(join(herdr, 'jobs'))) problems.push(`${herdr}/jobs: not an ops clone`)
    else {
      put(join(herdr, 'jobs', `${o.jobId}.json`), `${JSON.stringify(herdrJob(o), null, 2)}\n`)
      const spacesPath = join(herdr, 'bin/herdr-spaces')
      const spaces = readFileSync(spacesPath, 'utf8')
      const re = new RegExp(`^(\\s*"${o.space.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\|)([^"]*)(")`, 'm')
      const hit = re.exec(spaces)
      if (!hit) problems.push(`herdr-spaces has no space "${o.space}" (pass --space)`)
      else if (hit[2].split(/\s+/).includes(o.dir)) kept.push(`${spacesPath} (${o.dir} already in ${o.space})`)
      else writes.push({ path: spacesPath, content: spaces.replace(re, `$1$2 ${o.dir}$3`) })
    }
  }
  return { writes, kept, problems, patchFile }
}

function parseArgs(argv) {
  const out = {}
  const keys = { '--slug': 'slug', '--repo-dir': 'repoDir', '--ops-dir': 'opsDir', '--archetype': 'archetype', '--tier': 'tier', '--monitor-class': 'monitorClass', '--summary': 'summary', '--mode': 'mode', '--expected-checks': 'expectedChecks', '--priority': 'priority', '--space': 'space', '--visibility': 'visibility', '--row': 'row', '--date': 'date', '--dir': 'dir', '--source-root': 'sourceRoot', '--github-dir': 'githubDir' }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dry-run') out.dryRun = true
    else if (argv[i] === '--public-name') out.publicName = true
    else if (argv[i] === '--visibility' && out.visibility !== undefined) throw new Error('register-repo: --visibility given twice')
    else if (keys[argv[i]] && i + 1 < argv.length) out[keys[argv[i]]] = argv[++i]
    else throw new Error(`register-repo: unknown or incomplete argument ${argv[i]}`)
  }
  return out
}

export function main(argv, deps = {}) {
  let input
  try {
    input = parseArgs(argv)
  } catch (e) {
    console.error(e.message)
    return 64
  }
  const { opts, problems: optionProblems } = resolveOptions(input)
  if (optionProblems.length) {
    for (const p of optionProblems) console.error(`register-repo: ${p}`)
    return 64
  }
  const refusal = listingProblem(opts, deps)
  if (refusal) {
    console.error(`register-repo: ${refusal}`)
    console.error('register-repo: nothing written')
    return 1
  }
  const { writes, kept, problems, patchFile } = plan(opts)
  if (problems.length) {
    for (const p of problems) console.error(`register-repo: ${p}`)
    console.error('register-repo: nothing written')
    return 1
  }
  for (const w of writes) {
    console.log(`${opts.dryRun ? 'would write' : 'wrote'} ${w.path}`)
    if (!opts.dryRun) {
      mkdirSync(dirname(w.path), { recursive: true })
      writeFileSync(w.path, w.content)
    }
  }
  for (const k of kept) console.log(`kept ${k}`)
  if (!opts.dryRun && opts.listed) execFileSync(process.execPath, [join(opts.githubDir, 'scripts/write-fleet-md.mjs')], { cwd: opts.githubDir, stdio: 'inherit' })
  if (!opts.opsDir) console.log('register-repo: no --ops-dir, so no Herdr job or space tab was written')
  if (!opts.listed) {
    console.log(`register-repo: private, so nothing was written to gorfednet/.github, which is public. Leave ${opts.name} out of its fleet.json, FLEET.md, docs/plan-ranking.json and ship-bot tests, and out of its commit messages and pull request bodies`)
  } else {
    console.log(`register-repo: docs/plan-ranking.json must place ${opts.slug} in a tier too (test/planOfRecord.test.mjs fails without it)`)
    console.log(`register-repo: ship-bot's tests pin the repository list on purpose. Add ${opts.name} to the modes in ship-bot/test/config.test.mjs and raise the count in ship-bot/test/support.test.mjs`)
  }
  console.log(`\nFor the session, once ${opts.slug} exists on GitHub (ship-bot needs both labels):`)
  for (const c of labelCommands(opts)) console.log(`- ${c}`)
  console.log('\nFor Desk:')
  for (const line of deskLines(opts, patchFile)) console.log(`- ${line}`)
  console.log('\nFor the owner, when each is his next step:')
  for (const line of ownerLines(opts)) console.log(`- ${line}`)
  return 0
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2))
