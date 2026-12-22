/**
 * scripts/register-repo.mjs (plan row 5.6): one run registers a new
 * repository everywhere. Each test runs against a copy of the registers in a
 * temporary folder, so nothing here touches this checkout.
 */
import { strict as assert } from 'node:assert'
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { validateConfig } from '../ship-bot/lib/config.mjs'
import { patchedExpectedChecks } from '../ship-bot/lib/validate.mjs'
import { applyPatch } from '../ship-bot/patch-config.mjs'
import { HOLD_LABEL, READY_LABEL } from '../ship-bot/lib/config.mjs'
import { run as runGuard } from '../scripts/privacy-guard.mjs'
import { GITHUB_DIR, deskLines, herdrJob, labelCommands, plan, resolveOptions } from '../scripts/register-repo.mjs'

const SCRIPT = fileURLToPath(new URL('../scripts/register-repo.mjs', import.meta.url))
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'))

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'register-repo-'))
  const gh = join(root, 'github')
  for (const p of ['fleet.json', 'FLEET.md', 'templates', 'scripts', 'ship-bot/lib', 'ship-bot/patches', 'ship-bot/config.example.json', 'ship-bot/patch-config.mjs']) {
    cpSync(join(GITHUB_DIR, p), join(gh, p), { recursive: true })
  }
  const repo = join(root, 'new-thing')
  mkdirSync(repo)
  const ops = join(root, 'ops')
  mkdirSync(join(ops, 'hosts/gorfpael/herdr/jobs'), { recursive: true })
  mkdirSync(join(ops, 'hosts/gorfpael/herdr/bin'), { recursive: true })
  writeFileSync(join(ops, 'hosts/gorfpael/herdr/bin/herdr-spaces'), 'SPACES=(\n  "Sites|gorfed.net ssatcy.com"\n  "Infra|ops gorfednet.github broadcast"\n)\n')
  mkdirSync(join(ops, 'control/ship-bot-patches'), { recursive: true })
  // A `gh` that answers `api repos/<slug>` with $GH_ANSWER, or fails without one. It answers public by default.
  const bin = join(root, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\necho "$@" >> "$GH_LOG"\n[ -n "$GH_ANSWER" ] || exit 1\nprintf %s "$GH_ANSWER"\n')
  chmodSync(join(bin, 'gh'), 0o755)
  const ghLog = join(root, 'gh.log')
  const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, GH_LOG: ghLog, GH_ANSWER: answer() }
  return { root, gh, repo, ops, env, ghLog }
}
const answer = (over = {}) => JSON.stringify({ full_name: 'gorfednet/new-thing', visibility: 'public', private: false, ...over })

const args = (s, extra = []) => ['--slug', 'gorfednet/new-thing', '--repo-dir', s.repo, '--ops-dir', s.ops, '--github-dir', s.gh,
  '--archetype', 'tool', '--tier', '1', '--monitor-class', 'tool', '--summary', 'A scratch repository.', '--priority', '1',
  '--date', '2026-11-13', '--source-root', '/src', ...(extra.includes('--visibility') ? [] : ['--visibility', 'public']), ...extra]
const run = (s, extra) => execFileSync(process.execPath, [SCRIPT, ...args(s, extra)], { encoding: 'utf8', stdio: 'pipe', env: s.env })
/** The same run without the throw: status, stdout, stderr. */
const attempt = (s, extra) => spawnSync(process.execPath, [SCRIPT, ...args(s, extra)], { encoding: 'utf8', env: s.env })
const PUBLIC_FILES = ['fleet.json', 'FLEET.md', 'ship-bot/config.example.json']
/** Everything a registration can write in the public checkout, as one text. */
const registers = (s) => [...PUBLIC_FILES.map((f) => readFileSync(join(s.gh, f), 'utf8')), ...readdirSync(join(s.gh, 'ship-bot/patches'))].join('\n')

describe('register-repo', () => {
  it('writes every register in one run, and each one is valid', () => {
    const s = sandbox()
    const out = run(s)
    // The new repository.
    for (const f of ['.github/workflows/claude-review.yml', 'REVIEW.md', 'CLAUDE.md', 'docs/backlog.json']) assert.ok(existsSync(join(s.repo, f)), f)
    const claudeMd = readFileSync(join(s.repo, 'CLAUDE.md'), 'utf8')
    assert.match(claudeMd, /^# new-thing/)
    assert.match(claudeMd, /## Plan of record[\s\S]*plan-of-record\.md/)
    assert.match(claudeMd, /## Handoffs and status/)
    assert.doesNotMatch(readFileSync(join(s.repo, 'REVIEW.md'), 'utf8'), /\{\{/)
    // The backlog starts empty, so it passes the kit's own check on day one.
    assert.deepEqual(readJson(join(s.repo, 'docs/backlog.json')).entries, [])
    execFileSync(process.execPath, [join(s.gh, 'templates/verification-kit/bin/check-backlog.mjs'), '--file', 'docs/backlog.json'], { cwd: s.repo, stdio: 'pipe' })
    // fleet.json, and so fleet-status, which covers fleet.json's slugs.
    const entry = readJson(join(s.gh, 'fleet.json')).projects.find((p) => p.slug === 'gorfednet/new-thing')
    assert.equal(entry.tier, 1)
    assert.equal(entry.verifiedAt, '2026-11-13')
    execFileSync(process.execPath, [join(s.gh, 'scripts/check-fleet.mjs'), '--offline'], { cwd: s.gh, stdio: 'pipe' })
    execFileSync(process.execPath, [join(s.gh, 'scripts/write-fleet-md.mjs'), '--check'], { cwd: s.gh, stdio: 'pipe' })
    assert.match(readFileSync(join(s.gh, 'FLEET.md'), 'utf8'), /gorfednet\/new-thing/)
    // Ship-bot: the example row, and a patch that adds the same row to a live config without it.
    const example = readJson(join(s.gh, 'ship-bot/config.example.json'))
    assert.deepEqual(validateConfig(example), [])
    const row = example.repos.find((r) => r.slug === 'gorfednet/new-thing')
    assert.equal(row.mode, 'merge-only')
    assert.equal(row.live, false)
    const patch = readJson(join(s.gh, 'ship-bot/patches/2026-11-13-register-new-thing.json'))
    const live = { ...example, repos: example.repos.filter((r) => r.slug !== 'gorfednet/new-thing') }
    assert.deepEqual(applyPatch(live, patch).problems, [])
    assert.deepEqual(live.repos.at(-1), row)
    // No merged pull request can have posted the checks yet, so the patch allows them unseen (row 1.181).
    assert.deepEqual(patch.allowUnseen, { 'gorfednet/new-thing': row.expectedChecks })
    assert.deepEqual(patchedExpectedChecks(patch).map((c) => ({ allow: [...c.allow], allowBad: c.allowBad })), [{ allow: row.expectedChecks, allowBad: false }])
    // Herdr: a queued job in 1.11's shape and the repository's tab.
    const job = readJson(join(s.ops, 'hosts/gorfpael/herdr/jobs/reg-new-thing-triage.json'))
    assert.equal(job.status, 'queued')
    assert.equal(job.run.cwd, '/src/new-thing')
    assert.ok(job.next)
    assert.match(readFileSync(join(s.ops, 'hosts/gorfpael/herdr/bin/herdr-spaces'), 'utf8'), /"Infra\|ops gorfednet\.github broadcast new-thing"/)
    // The owner's lines.
    // The pool refuses a public repository, so it gets no pool steps.
    assert.doesNotMatch(out, /Pool App for|pools\.conf/)
    assert.match(out, /Pool for gorfednet\/new-thing: none/)
    assert.match(out, /CLAUDE_CODE_OAUTH_TOKEN/)
    assert.match(out, /2026-11-13-register-new-thing\.json/)
    // Applying the patch and going live are Desk's (row 1.500), not the owner's.
    const [, deskPart, ownerPart] = out.split(/\nFor Desk:|\nFor the owner/)
    assert.match(deskPart, /patch-config\.mjs[\s\S]*--set-repo-live gorfednet\/new-thing true/)
    assert.doesNotMatch(ownerPart, /patch-config|set-repo-live/)
  })

  // Each register's own duplicate check, with the slug taken out of the other
  // register first, so neither test passes on the other check's message.
  it('prints the two ship-bot labels as session steps, not owner steps', () => {
    const out = run(sandbox())
    const [sessionPart, ownerPart] = out.split('For the owner')
    for (const name of [READY_LABEL, HOLD_LABEL]) {
      assert.match(sessionPart, new RegExp(`gh label create ${name} --repo gorfednet/new-thing --color [0-9a-f]{6} --description "[^"]+"$`, 'm'))
      assert.doesNotMatch(ownerPart, /gh label create/)
      assert.doesNotMatch(sessionPart, /--force/)
    }
    assert.equal(labelCommands({ slug: 'gorfednet/new-thing' }).length, 2)
  })

  it('refuses a slug fleet.json already has, and writes nothing', () => {
    const s = sandbox()
    const cfg = join(s.gh, 'ship-bot/config.example.json')
    const c = readJson(cfg)
    writeFileSync(cfg, JSON.stringify({ ...c, repos: c.repos.filter((r) => r.slug !== 'gorfednet/subrythm.com') }))
    const before = readFileSync(join(s.gh, 'fleet.json'), 'utf8')
    s.env.GH_ANSWER = answer({ full_name: 'gorfednet/subrythm.com' })
    assert.throws(() => run(s, ['--slug', 'gorfednet/subrythm.com', '--dir', 'subrythm-new']), /fleet\.json already has gorfednet\/subrythm\.com/)
    assert.equal(readFileSync(join(s.gh, 'fleet.json'), 'utf8'), before)
    assert.equal(existsSync(join(s.repo, 'REVIEW.md')), false)
  })

  it('refuses a slug ship-bot already has, and writes nothing', () => {
    const s = sandbox()
    const fleetPath = join(s.gh, 'fleet.json')
    const f = readJson(fleetPath)
    writeFileSync(fleetPath, JSON.stringify({ ...f, projects: f.projects.filter((p) => p.slug !== 'gorfednet/subrythm.com') }))
    const before = readFileSync(join(s.gh, 'ship-bot/config.example.json'), 'utf8')
    s.env.GH_ANSWER = answer({ full_name: 'gorfednet/subrythm.com' })
    assert.throws(() => run(s, ['--slug', 'gorfednet/subrythm.com', '--dir', 'subrythm-new']), /config\.example\.json already has gorfednet\/subrythm\.com/)
    assert.equal(readFileSync(join(s.gh, 'ship-bot/config.example.json'), 'utf8'), before)
  })

  it('keeps files the repository already has, and only appends missing CLAUDE.md sections', () => {
    const s = sandbox()
    writeFileSync(join(s.repo, 'REVIEW.md'), 'mine\n')
    writeFileSync(join(s.repo, 'CLAUDE.md'), '# Own words\n\nKeep me.\n')
    const out = run(s)
    assert.equal(readFileSync(join(s.repo, 'REVIEW.md'), 'utf8'), 'mine\n')
    const claudeMd = readFileSync(join(s.repo, 'CLAUDE.md'), 'utf8')
    assert.match(claudeMd, /^# Own words\n\nKeep me\.\n/)
    assert.match(claudeMd, /## Plan of record/)
    assert.match(claudeMd, /## Handoffs and status/)
    assert.match(out, /kept .*REVIEW\.md/)
  })

  it('writes nothing on --dry-run', () => {
    const s = sandbox()
    const before = readFileSync(join(s.gh, 'fleet.json'), 'utf8')
    const out = run(s, ['--dry-run'])
    assert.match(out, /would write/)
    assert.equal(readFileSync(join(s.gh, 'fleet.json'), 'utf8'), before)
    assert.equal(existsSync(join(s.repo, 'CLAUDE.md')), false)
  })

  it('rejects bad options before planning anything', () => {
    assert.deepEqual(resolveOptions({ slug: 'nope', tier: 0, archetype: 'x', monitorClass: 'y', mode: 'deploy', priority: 9 }).problems.length, 9)
    const { opts } = resolveOptions({ slug: 'gorfednet/A-very-long.repository.name.here', tier: 1, archetype: 'tool', monitorClass: 'tool', summary: 's', repoDir: '/x', visibility: 'public' })
    assert.match(opts.jobId, /^[a-z0-9_-]{1,32}$/)
    assert.equal(herdrJob(opts).id, opts.jobId)
  })

  // Row 10.6 (21 December 2026): a private registration was written into this public
  // repository, whose privacy guard refuses the name. --visibility has no default.
  it('refuses to run without --visibility, and writes nothing', () => {
    const s = sandbox()
    const before = readFileSync(join(s.gh, 'fleet.json'), 'utf8')
    const r = spawnSync(process.execPath, [SCRIPT, ...args(s).filter((a, i, all) => a !== '--visibility' && all[i - 1] !== '--visibility')], { encoding: 'utf8' })
    assert.equal(r.status, 64)
    assert.match(r.stderr, /--visibility: public or private/)
    assert.equal(readFileSync(join(s.gh, 'fleet.json'), 'utf8'), before)
    assert.equal(existsSync(join(s.repo, 'REVIEW.md')), false)
  })

  it('refuses a --row that is not a plan row id', () => {
    const base = { slug: 'gorfednet/new-thing', repoDir: '/x', archetype: 'tool', tier: 1, monitorClass: 'tool', summary: 's', visibility: 'public' }
    assert.match(resolveOptions({ ...base, row: 'row 10.6' }).problems.join('\n'), /--row: a plan row id/)
    assert.deepEqual(resolveOptions({ ...base, row: '10.6' }).problems, [])
  })

  it('refuses a private repository with no --ops-dir', () => {
    const { problems } = resolveOptions({ slug: 'gorfednet/new-thing', repoDir: '/x', archetype: 'tool', tier: 1, monitorClass: 'tool', summary: 's', visibility: 'private' })
    assert.match(problems.join('\n'), /--ops-dir: required for a private repository/)
  })

  it('writes nothing to this repository for a private one, and puts its ship-bot patch in ops', () => {
    const s = sandbox()
    // A FLEET.md out of step with fleet.json: a run that regenerated it would drop this line, so "unchanged" can fail.
    appendFileSync(join(s.gh, 'FLEET.md'), 'out of step on purpose\n')
    const watched = PUBLIC_FILES
    const before = Object.fromEntries(watched.map((f) => [f, readFileSync(join(s.gh, f), 'utf8')]))
    const patchesBefore = execFileSync('ls', [join(s.gh, 'ship-bot/patches')], { encoding: 'utf8' })
    const out = run(s, ['--visibility', 'private', '--row', '10.6'])
    for (const f of watched) assert.equal(readFileSync(join(s.gh, f), 'utf8'), before[f], f)
    assert.equal(execFileSync('ls', [join(s.gh, 'ship-bot/patches')], { encoding: 'utf8' }), patchesBefore)
    assert.doesNotMatch(out, /plan-ranking\.json must place/)
    assert.match(out, /private, so nothing was written to gorfednet\/\.github/)
    // The patch is in ops, names the row, and adds a valid row to a live config without it.
    const patch = readJson(join(s.ops, 'control/ship-bot-patches/2026-11-13-register-new-thing.json'))
    assert.match(patch.note, /^Plan row 10\.6: .*private repository/)
    const example = readJson(join(s.gh, 'ship-bot/config.example.json'))
    const live = { ...example, repos: [...example.repos] }
    assert.deepEqual(applyPatch(live, patch).problems, [])
    assert.deepEqual(validateConfig(live), [])
    assert.equal(live.repos.at(-1).slug, 'gorfednet/new-thing')
    assert.match(out, /tools-main\/control\/ship-bot-patches\/2026-11-13-register-new-thing\.json/)
    assert.deepEqual(patch.allowUnseen, { 'gorfednet/new-thing': live.repos.at(-1).expectedChecks })
    assert.match(out, /PRIVATE_REPOS secret on gorfednet\/\.github/)
    assert.match(out, /its own copy of the list, which it refreshes from GitHub at most once a day/)
    assert.doesNotMatch(out, /live list/)
    assert.equal(existsSync(s.ghLog), false, 'a private name is not looked up')
    // gorfednet is a user account, so there is no /organizations/ settings page.
    assert.ok(out.includes("- Pool App for gorfednet/new-thing: open https://github.com/settings/installations (signed in as gorfednet), click Configure beside the pool's GitHub App, add new-thing under Repository access, then Save. If it shows All repositories, nothing to change. Until the App covers it, the pool skips the repository.\n"), out)
    assert.doesNotMatch(out, /github\.com\/organizations\//)
    assert.match(out, /a repository row and a `playwright` row in ops infra\/ci-runner\/pools\.conf/)
    assert.doesNotMatch(out, /FLEET_READ_TOKEN/)
    // The new repository and Herdr get the same files as a public one.
    for (const f of ['.github/workflows/claude-review.yml', 'REVIEW.md', 'CLAUDE.md', 'docs/backlog.json']) assert.ok(existsSync(join(s.repo, f)), f)
    assert.ok(existsSync(join(s.ops, 'hosts/gorfpael/herdr/jobs/reg-new-thing-triage.json')))
  })

  // Row 1.568: the caller's word put a name in public files. GitHub's answer decides.
  it('refuses --visibility public unless GitHub says so, and writes nothing', () => {
    const cases = [
      ['private', answer({ visibility: 'private', private: true }), /GitHub says gorfednet\/new-thing is not public/],
      ['internal', answer({ visibility: 'internal' }), /is not public/],
      ['private flag alone', answer({ private: true }), /is not public/],
      ['no visibility field', answer({ visibility: undefined }), /is not public/],
      ['renamed', answer({ full_name: 'gorfednet/other' }), /answered for another repository/],
      ['not created, or gh failed', '', /could not show gorfednet\/new-thing/],
      ['not JSON', 'Not Found', /could not show/],
      ['null', 'null', /answered for another repository/],
    ]
    for (const [name, reply, why] of cases) {
      const s = sandbox()
      const before = registers(s)
      s.env.GH_ANSWER = reply
      const r = attempt(s)
      assert.equal(r.status, 1, name)
      assert.match(r.stderr, why, name)
      assert.match(r.stderr, /nothing written/, name)
      assert.equal(registers(s), before, name)
      assert.equal(existsSync(join(s.repo, 'REVIEW.md')), false, name)
      assert.equal(readFileSync(s.ghLog, 'utf8'), 'api repos/gorfednet/new-thing\n', name)
    }
  })

  it('refuses --visibility given twice', () => {
    const s = sandbox()
    const r = attempt(s, ['--visibility', 'private', '--visibility', 'public'])
    assert.equal(r.status, 64)
    assert.match(r.stderr, /--visibility given twice/)
  })

  it('plan() writes no public register when visibility is absent', () => {
    const s = sandbox()
    const { opts } = resolveOptions({ slug: 'gorfednet/new-thing', repoDir: s.repo, opsDir: s.ops, githubDir: s.gh, archetype: 'tool', tier: 1, monitorClass: 'tool', summary: 's', space: 'Infra' })
    const { writes } = plan(opts)
    assert.ok(writes.length > 0)
    assert.deepEqual(writes.map((w) => w.path).filter((p) => p.startsWith(s.gh)), [])
    assert.deepEqual(plan({ ...opts, listed: undefined }).writes.filter((w) => w.path.startsWith(s.gh)), [])
  })

  it('--mode off prints no set-repo-live step, public or private', () => {
    for (const visibility of ['public', 'private']) {
      const out = run(sandbox(), ['--mode', 'off', '--visibility', visibility])
      assert.match(out, /Ship-bot row for gorfednet\/new-thing: .*(?:copied it|new-thing\.json)\.$/m)
      assert.doesNotMatch(out, /set-repo-live/)
    }
    assert.match(deskLines({ slug: 'a/b', mode: 'merge-only', listed: true }, 'p.json').join(), /set-repo-live a\/b true/)
  })

  /** The sandbox's public checkout as a git repository whose origin/main holds this allowlist. */
  const SITE = 'new-thing.com'
  const withAllowlist = (allow) => {
    const s = sandbox()
    const git = (...a) => execFileSync('git', ['-C', s.gh, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8', stdio: 'pipe' })
    mkdirSync(join(s.gh, '.github'))
    if (allow !== null) writeFileSync(join(s.gh, '.github/privacy-guard-allow.txt'), allow)
    git('init', '-q', '-b', 'main')
    git('add', '-A')
    git('commit', '-q', '--no-verify', '-m', 'base')
    // Its own origin: the script fetches main from here.
    git('remote', 'add', 'origin', s.gh)
    git('fetch', '-q', 'origin')
    s.env.GH_ANSWER = ''
    return { s, git }
  }
  const siteArgs = ['--slug', `gorfednet/${SITE}`, '--visibility', 'private', '--public-name']

  it('--public-name lists a private repository the allowlist clears, keeps its pool steps, and the guard passes the result', () => {
    const { s, git } = withAllowlist(`repo ${SITE}\n`)
    const out = run(s, siteArgs)
    assert.ok(readJson(join(s.gh, 'fleet.json')).projects.some((p) => p.slug === `gorfednet/${SITE}`))
    assert.ok(readJson(join(s.gh, 'ship-bot/config.example.json')).repos.some((r) => r.slug === `gorfednet/${SITE}`))
    assert.match(readFileSync(join(s.gh, 'FLEET.md'), 'utf8'), /gorfednet\/new-thing\.com/)
    assert.ok(existsSync(join(s.gh, 'ship-bot/patches/2026-11-13-register-new-thing-com.json')))
    assert.deepEqual(readdirSync(join(s.ops, 'control/ship-bot-patches')), [])
    assert.match(out, /Pool App for gorfednet\/new-thing\.com/)
    assert.match(out, /pools\.conf/)
    assert.match(out, /apply ship-bot\/patches\//)
    assert.match(out, /plan-ranking\.json must place/)
    assert.doesNotMatch(out, /PRIVATE_REPOS|nothing was written|won't appear there/)
    git('add', '-A')
    git('commit', '-q', '--no-verify', '-m', 'register')
    const said = []
    const log = { log: (l) => said.push(l), error: (l) => said.push(l) }
    const guard = () => runGuard(['--dir', s.gh, '--base', 'origin/main', '--head', 'HEAD'], { PRIVATE_REPOS: SITE }, log)
    assert.equal(guard(), 0, said.join('\n'))
    // Why a `site` line is not enough: the same commit fails the guard under one.
    writeFileSync(join(s.root, 'site.txt'), `site ${SITE}\n`)
    assert.equal(runGuard(['--dir', s.gh, '--base', 'origin/main', '--head', 'HEAD', '--allow', join(s.root, 'site.txt')], { PRIVATE_REPOS: SITE }, log), 1)
  })

  it('--public-name is refused without a merged `repo` line, and writes nothing', () => {
    for (const [allow, why] of [['', /no line `repo new-thing\.com`/], [`site ${SITE}\n`, /no line `repo/], ['repo new-thing\n', /no line `repo/], [null, /could not read/], ['nonsense line\n', /could not read/]]) {
      const { s } = withAllowlist(allow)
      // A line in the working tree alone doesn't count: the guard reads main's.
      writeFileSync(join(s.gh, '.github/privacy-guard-allow.txt'), `repo ${SITE}\n`)
      const before = registers(s)
      const r = attempt(s, siteArgs)
      assert.equal(r.status, 1, String(allow))
      assert.match(r.stderr, why)
      assert.equal(registers(s), before)
      assert.equal(existsSync(join(s.repo, 'REVIEW.md')), false)
    }
  })

  it('--public-name reads main as it is now, not a stale origin/main, and refuses when it cannot fetch', () => {
    const { s, git } = withAllowlist(`repo ${SITE}\n`)
    writeFileSync(join(s.gh, '.github/privacy-guard-allow.txt'), '')
    git('commit', '-qam', 'drop the line')
    const stale = attempt(s, siteArgs)
    assert.equal(stale.status, 1)
    assert.match(stale.stderr, /no line `repo/)
    const narrow = withAllowlist(`repo ${SITE}\n`)
    narrow.git('config', 'remote.origin.fetch', '+refs/heads/other:refs/remotes/origin/other')
    writeFileSync(join(narrow.s.gh, '.github/privacy-guard-allow.txt'), '')
    narrow.git('commit', '-qam', 'drop the line')
    const unmoved = attempt(narrow.s, siteArgs)
    assert.equal(unmoved.status, 1, unmoved.stdout)
    assert.match(unmoved.stderr, /no line `repo/)
    const other = withAllowlist(`repo ${SITE}\n`)
    other.git('remote', 'set-url', 'origin', join(other.s.root, 'gone'))
    const cut = attempt(other.s, siteArgs)
    assert.equal(cut.status, 1)
    assert.match(cut.stderr, /could not read/)
  })

  it('--public-name goes with --visibility private only, and needs no ops clone', () => {
    const base = { slug: 'gorfednet/new-thing', repoDir: '/x', archetype: 'tool', tier: 1, monitorClass: 'tool', summary: 's', publicName: true }
    assert.match(resolveOptions({ ...base, visibility: 'public' }).problems.join('\n'), /--public-name: only for --visibility private/)
    assert.equal(resolveOptions(base).opts.listed, false)
    assert.deepEqual(resolveOptions({ ...base, visibility: 'private' }).problems, [])
  })

  it('stops when herdr-spaces has no such space', () => {
    const s = sandbox()
    const { opts } = resolveOptions({ slug: 'gorfednet/new-thing', repoDir: s.repo, opsDir: s.ops, githubDir: s.gh, archetype: 'tool', tier: 1, monitorClass: 'tool', summary: 's', space: 'Nowhere' })
    assert.match(plan(opts).problems.join('\n'), /no space "Nowhere"/)
  })
})

// A skipped CLI block exits 0 and registers nothing. With no arguments a running CLI exits 64.
describe('CLI entry point', () => {
  it('runs through a symlink to the script', () => {
    const dir = mkdtempSync(join(tmpdir(), 'register-repo-link-'))
    const link = join(dir, 'register-link.mjs')
    symlinkSync(SCRIPT, link)
    const r = spawnSync(process.execPath, [link], { encoding: 'utf8' })
    assert.equal(r.status, 64)
    assert.match(r.stderr, /--slug: owner\/name required/)
  })
})
