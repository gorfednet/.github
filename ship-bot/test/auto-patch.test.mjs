// Config patches the bot applies itself (plan row 1.624): the judgement on its own, then whole passes over a real git
// checkout and a config in a temporary directory. Nothing here touches ~/.ship-bot or GitHub.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { STUCK_NOTIFY_AT, judgePatch } from '../lib/auto-patch.mjs'
import { RateLimitError } from '../lib/github.mjs'
import { FakeGitHub, greenRuns, makeRunner, scenario } from './fakes.mjs'

const GH = 'gorfednet/.github'
const SITE = 'gorfednet/site'
const FOLDER = 'ship-bot/patches'
const example = () => JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'))
const patchesDir = new URL('../patches/', import.meta.url)
// No global hooks, signing or identity from the machine the suite runs on.
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }
const sha256 = (b) => createHash('sha256').update(b).digest('hex')

const rows = () => [
  { slug: GH, dir: 'gorfednet.github', mode: 'merge-only', reason: 'no deploy', claudeReview: true, live: true, expectedChecks: ['kit', 'guard'], coveredChecks: ['shard'] },
  { slug: SITE, dir: 'site', mode: 'deploy', claudeReview: true, live: true, expectedChecks: ['check'], pausedIfChanged: ['api/'], deployOn: 'merge', deployOnMergeReason: 'test', deploy: [{ name: 'site', command: ['true'] }] },
]
const patchOf = (fields, slug = GH, more = {}) => ({ label: 'p-1', note: 'why', repos: { [slug]: fields }, ...more })

describe('judgePatch: only a patch that adds is the bot\'s', () => {
  const judge = (patch, isDone) => judgePatch(patch, { repos: rows() }, isDone)
  const refused = (patch, why) => {
    const r = judge(patch)
    assert.equal(r.verdict, 'refuse')
    assert.match(r.why, why)
  }

  it('applies a list that keeps every live name and adds one, in any order', () => {
    assert.deepEqual(judge(patchOf({ expectedChecks: ['kit', 'guard', 'new'] })), { verdict: 'apply', added: { [GH]: ['new'] } })
    assert.equal(judge(patchOf({ expectedChecks: ['new', 'guard', 'kit'] })).verdict, 'apply')
    assert.deepEqual(judge(patchOf({ pausedIfChanged: ['api/', 'worker/'] }, SITE)), { verdict: 'apply', added: {} })
  })

  it('applies onto an empty or absent live list', () => {
    const raw = { repos: rows() }
    raw.repos[0].expectedChecks = []
    assert.equal(judgePatch(patchOf({ expectedChecks: ['new'] }), raw).verdict, 'apply')
    delete raw.repos[1].pausedIfChanged
    assert.equal(judgePatch(patchOf({ pausedIfChanged: ['api/'] }, SITE), raw).verdict, 'apply')
  })

  it('applies a new reason on a row that has one', () => {
    assert.deepEqual(judge(patchOf({ reason: 'still no deploy' })), { verdict: 'apply', added: {} })
  })

  it('refuses a list that drops a live name, even when it adds another', () => {
    refused(patchOf({ expectedChecks: ['kit', 'new'] }), /would drop 1 live name/)
    refused(patchOf({ expectedChecks: [] }), /would drop 2 live name/)
    refused(patchOf({ pausedIfChanged: ['worker/'] }, SITE), /would drop 1 live name/)
  })

  it('refuses a reorder, a copy, a repeated name, null and anything that is not a list of names', () => {
    refused(patchOf({ expectedChecks: ['guard', 'kit'] }), /adds nothing/)
    refused(patchOf({ expectedChecks: ['kit', 'guard'] }), /adds nothing/)
    refused(patchOf({ expectedChecks: ['kit', 'guard', 'guard'] }), /twice/)
    for (const bad of [null, 'kit', { 0: 'kit' }, ['kit', 'guard', 7], ['kit', 'guard', ' '], ['kit', 'guard', null]]) refused(patchOf({ expectedChecks: bad }), /not a list of names/)
  })

  it('refuses a reason the row does not have, an empty one, null and an unchanged one', () => {
    refused(patchOf({ reason: 'x' }, SITE), /no reason to replace/)
    for (const bad of [null, '', '  ', 3, ['x']]) refused(patchOf({ reason: bad }), /not a non-empty string/)
    refused(patchOf({ reason: 'no deploy' }), /changes nothing/)
  })

  it('refuses every other row key, alone and beside an allowed one', () => {
    for (const key of ['mode', 'deployOn', 'live', 'deploy', 'rollback', 'setup', 'coveredChecks', 'ignoredChecks', 'claudeReview', 'release', '__proto__']) {
      const fields = JSON.parse(`{"expectedChecks": ["kit", "guard", "new"], ${JSON.stringify(key)}: ["x"]}`)
      refused(patchOf(fields), new RegExp(`it sets ${key}`))
      delete fields.expectedChecks
      refused(patchOf(fields), new RegExp(`it sets ${key}`))
    }
  })

  it('refuses add, remove, set, allowUnseen and any other top-level key, even beside a good row or empty', () => {
    for (const key of ['add', 'remove', 'set', 'allowUnseen', 'live']) refused(patchOf({ expectedChecks: ['kit', 'guard', 'new'] }, GH, { [key]: [] }), new RegExp(`it carries ${key}`))
  })

  it('refuses the whole patch when one of two rows is refused', () => {
    const patch = patchOf({ expectedChecks: ['kit', 'guard', 'new'] })
    patch.repos[SITE] = { expectedChecks: ['other'] }
    refused(patch, /site: expectedChecks would drop/)
  })

  it('refuses an unknown row, no rows, an empty row, no label, and what is not an object', () => {
    refused(patchOf({ expectedChecks: ['a'] }, 'gorfednet/nope'), /no such row/)
    refused({ label: 'p-1' }, /changes no row/)
    refused({ label: 'p-1', repos: {} }, /changes no row/)
    refused(patchOf({}), /changes no key/)
    refused(patchOf({ reason: 'x' }, GH, { label: '../x' }), /label/)
    for (const bad of [null, [], 'x', 3]) refused(bad, /not an object/)
  })

  it('skips a superseded patch and one that is done, before any refusal', () => {
    assert.deepEqual(judge({ note: 'SUPERSEDED, do not apply', set: {} }), { verdict: 'skip' })
    assert.deepEqual(judge(patchOf({ expectedChecks: ['kit'] }), (label) => label === 'p-1'), { verdict: 'skip' })
    assert.equal(judge(patchOf({ reason: 'x' }, GH, { note: 'this is not SUPERSEDED' })).verdict, 'apply')
  })

  // config.example.json is the state after every patch, so none of them has anything left to add.
  const files = readdirSync(patchesDir).filter((f) => f.endsWith('.json'))
  assert.ok(files.length >= 8, 'the patch files were found')
  for (const file of files) {
    it(`${file} is never applied to a config that already has it`, () => {
      assert.notEqual(judgePatch(JSON.parse(readFileSync(new URL(file, patchesDir), 'utf8')), example()).verdict, 'apply', `${file} adds something config.example.json lacks: add it there in the same pull request`)
    })
  }

  it('reads the patches Desk applied by hand the way Desk did', () => {
    const verdict = (file, change = () => {}) => {
      const raw = example()
      change((slug) => raw.repos.find((r) => r.slug === slug))
      const r = judgePatch(JSON.parse(readFileSync(new URL(file, patchesDir), 'utf8')), raw)
      return r.why ?? r.verdict
    }
    assert.equal(verdict('2026-12-11-wall-contract-expected-check.json', (row) => row(GH).expectedChecks.splice(row(GH).expectedChecks.indexOf('wall-contract'), 1)), 'apply')
    assert.match(verdict('2026-12-11-wall-contract-expected-check.json', (row) => row(GH).expectedChecks.push('later')), /would drop 1 live/)
    assert.equal(verdict('2026-12-03-tool-tests-expected-check.json'), 'skip')
    assert.match(verdict('2026-11-13-deploy-blocks.json'), /it sets envFiles/)
    assert.match(verdict('2026-11-16-ntfy.json'), /it carries set/)
    assert.ok(files.some((name) => name.includes('-register-')))
    for (const f of files.filter((name) => name.includes('-register-'))) assert.match(verdict(f), /it carries add/)
  })
})

/** An installed bot whose gates-main worktree is a real checkout, with a live config file of its own. */
function setup({ merged = 3, config: more = {} } = {}) {
  const git = (...args) => {
    const r = spawnSync('git', ['-C', wt, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { encoding: 'utf8', env: GIT_ENV })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout.trim()
  }
  // One real-looking merged pull request per number, newest first; `ran(n)` says what ran on it.
  const github = new FakeGitHub({ pulls: [] })
  const heads = Array.from({ length: merged }, (_, i) => ({ number: 90 - i, merged_at: `2026-10-0${9 - i}T00:00:00Z`, head: { sha: `${i + 1}`.repeat(40) }, labels: [], base: { ref: 'main' } }))
  github.mergedPulls = heads
  github.runsBySha = Object.fromEntries(heads.map((p) => [p.head.sha, greenRuns(['kit', 'guard', 'check'])]))
  const runner = makeRunner({
    handle: (c) => {
      if (c.kind !== 'git-read') return undefined
      const r = spawnSync(c.cmd, c.args, { encoding: 'utf8', env: GIT_ENV })
      return { code: r.status, stdout: r.stdout, stderr: r.stderr }
    },
  })
  const autoPatch = { folders: { [GH]: FOLDER } }
  const s = scenario({ repos: rows(), github, runner, configOverrides: { autoPatch, ntfy: { url: 'https://ntfy.example.test', topic: 't' }, ...more } })
  const wt = join(s.config.sourceRoot, 'gorfednet.github', '.claude', 'worktrees', 'gates-main')
  const home = join(s.home, 'bot')
  mkdirSync(home, { recursive: true })
  mkdirSync(wt, { recursive: true })
  const configPath = join(home, 'config.json')
  // Four-space JSON: the bot writes two, so a restore that only parses the same is not byte-equal.
  const raw = { live: true, note: 'secret-config-value', scripts: { assertChecksStarted: 'a', reviewStatus: 'b', checkClosingKeywords: 'c' }, repos: rows(), autoPatch, ...more }
  if (raw.autoPatch === undefined) delete raw.autoPatch
  writeFileSync(configPath, JSON.stringify(raw, null, 4), { mode: 0o600 })
  const phone = []
  const t = {
    s, github, runner, git, wt, configPath, phone, heads,
    ntfy: 200,
    bytes: () => readFileSync(configPath),
    config: () => JSON.parse(readFileSync(configPath, 'utf8')),
    row: (slug = GH) => t.config().repos.find((r) => r.slug === slug),
    backup: (label = 'p-1') => `${configPath}.bak-${label}`,
    memory: () => s.state().data.autoPatch,
    remember(change) {
      const state = s.state()
      change(state.autoPatch(), state.data)
      state.save()
    },
    /** Merge files into main (null deletes one) and move the worktree there, as ship-bot does. */
    merge(files) {
      for (const [name, body] of Object.entries(files)) {
        const at = join(wt, name.includes('/') ? name : `${FOLDER}/${name}`)
        mkdirSync(dirname(at), { recursive: true })
        if (body === null) rmSync(at)
        else writeFileSync(at, typeof body === 'string' ? body : JSON.stringify(body))
      }
      git('add', '-A')
      git('commit', '-q', '-m', 'merge')
      github.branchSha = git('rev-parse', 'HEAD')
    },
    /** The check ran on the newest `n` merged pull requests. */
    ran(name, n) {
      for (const p of heads.slice(0, n)) github.runsBySha[p.head.sha].push(...greenRuns([name]))
    },
    async pass(mode = 'live', extra = {}) {
      const from = s.logs.length
      await s.run(mode, {
        selfInstall: { home, configPath },
        fetchImpl: async (url, init) => {
          if (t.ntfy === 200) phone.push(init.body)
          return { ok: t.ntfy === 200, status: t.ntfy }
        },
        ...extra,
      })
      const lines = s.logs.slice(from)
      assert.doesNotMatch(lines.join('\n') + phone.join('\n'), /secret-config-value/, 'no config value is ever said')
      return lines.filter((l) => /config patch/.test(l))
    },
  }
  git('init', '-q', '-b', 'main')
  t.merge({ 'old.json': patchOf({ expectedChecks: ['kit', 'guard', 'old'] }, GH, { label: 'old' }) })
  t.ran('old', 3)
  return t
}
const adds = (name, label = 'p-1', live = ['kit', 'guard']) => patchOf({ expectedChecks: [...live, name] }, GH, { label })
/** A bot that has recorded its start. */
async function started(options) {
  const t = setup(options)
  await t.pass()
  return t
}

describe('a full live pass applies merged patches that only add', () => {
  it('records main as the start and never runs what was there, even edited or renamed later', async () => {
    const t = setup()
    const before = t.bytes()
    assert.match((await t.pass()).join('\n'), /starting at [0-9a-f]{7}; the 1 patch\(es\) already there/)
    assert.deepEqual(Object.values(t.memory().starts), [t.github.branchSha])
    const old = readFileSync(join(t.wt, FOLDER, 'old.json'), 'utf8')
    t.merge({ 'renamed.json': old, 'old.json': adds('old', 'old-edited') })
    assert.deepEqual(await t.pass(), [])
    assert.deepEqual(t.bytes(), before)
  })

  it('applies a new one in the next pass, keeps a byte-equal backup, and does it once', async () => {
    const t = await started()
    const before = t.bytes()
    t.ran('new', 3)
    t.merge({ 'a.json': adds('new') })
    assert.match((await t.pass()).join('\n'), /p-1: written .*\n.*applied, and --validate shows no new problem/)
    assert.deepEqual(t.row().expectedChecks, ['kit', 'guard', 'new'])
    assert.deepEqual(readFileSync(t.backup()), before)
    for (const f of [t.configPath, t.backup()]) assert.equal(statSync(f).mode & 0o777, 0o600)
    assert.equal(t.memory().pending, undefined)
    assert.deepEqual(await t.pass(), [], 'a backup means applied: skipped without a word')
    assert.deepEqual(t.phone, [])
  })

  it('keeps a check that has only started running: --validate knew of it before', async () => {
    const t = await started()
    t.ran('new', 1)
    t.merge({ 'a.json': adds('new') })
    await t.pass()
    assert.deepEqual(t.row().expectedChecks, ['kit', 'guard', 'new'])
    assert.deepEqual(t.phone, [])
  })

  it('applies a pausedIfChanged and a reason patch without asking GitHub about checks', async () => {
    const t = await started()
    t.merge({ 'a.json': patchOf({ pausedIfChanged: ['api/', 'worker/'] }, SITE), 'b.json': patchOf({ reason: 'still none' }, GH, { label: 'p-2' }) })
    t.github.calls.length = 0
    await t.pass()
    assert.deepEqual(t.row(SITE).pausedIfChanged, ['api/', 'worker/'])
    assert.equal(t.row().reason, 'still none')
    assert.equal(t.github.calls.some((c) => c.name === 'listMergedPulls'), false)
  })

  it('reads the commit, not the working file', async () => {
    const t = await started()
    t.ran('new', 3)
    t.merge({ 'a.json': adds('new') })
    writeFileSync(join(t.wt, FOLDER, 'a.json'), JSON.stringify(adds('new', 'p-1', [])))
    writeFileSync(join(t.wt, FOLDER, 'never-merged.json'), JSON.stringify(adds('old', 'p-9')))
    await t.pass()
    assert.deepEqual(t.row().expectedChecks, ['kit', 'guard', 'new'])
    assert.equal(existsSync(t.backup('p-9')), false)
  })

  for (const [first, second] of [['x', 'y'], ['y', 'x']]) {
    it(`two patches adding to one list: ${first} goes live and ${second} is refused, not merged over it`, async () => {
      const t = await started()
      t.ran('x', 3)
      t.ran('y', 3)
      t.merge({ '1.json': adds(first, `p-${first}`), '2.json': adds(second, `p-${second}`) })
      const lines = await t.pass()
      assert.deepEqual(t.row().expectedChecks, ['kit', 'guard', first])
      assert.match(lines.join('\n'), /2\.json: not applied, left to a person: .*would drop 1 live name/)
      assert.equal(existsSync(t.backup(`p-${second}`)), false)
    })
  }

  it('says a refusal once, remembers it, and looks again only when the file changes', async () => {
    const t = await started()
    const before = t.bytes()
    t.ran('new', 3)
    t.merge({ 'a.json': patchOf({ expectedChecks: ['kit', 'new'] }), 'b.json': '{ not json secret', 'c.json': patchOf({ pausedIfChanged: ['api/', '*.yml'] }, SITE, { label: 'p-3' }) })
    const lines = await t.pass()
    assert.equal(lines.length, 3)
    assert.match(lines[0], /a\.json: not applied.*would drop 1 live/)
    assert.match(lines[1], /b\.json: not applied.*it is not valid JSON$/)
    assert.match(lines[2], /c\.json: not applied.*would not be valid \(1 problem/)
    assert.match(t.memory().seen[`${GH}:${FOLDER}/a.json`].done, /would drop/)
    assert.deepEqual(await t.pass(), [])
    assert.deepEqual(t.bytes(), before)
    t.merge({ 'a.json': adds('new') })
    await t.pass()
    assert.deepEqual(t.row().expectedChecks, ['kit', 'guard', 'new'])
  })

  it('writes nothing while GitHub cannot be read, and applies when it can', async () => {
    const t = await started()
    const before = t.bytes()
    t.ran('new', 3)
    t.merge({ 'a.json': adds('new') })
    const real = t.github.listMergedPulls
    t.github.listMergedPulls = async () => { throw new Error('GET -> 502') }
    for (let i = 0; i < 3; i += 1) assert.match((await t.pass()).join('\n'), /GitHub could not be read for the name check; nothing written, tried again next pass/)
    assert.deepEqual(t.bytes(), before)
    assert.equal(existsSync(t.backup()), false)
    t.github.listMergedPulls = real
    await t.pass()
    assert.ok(t.row().expectedChecks.includes('new'))
  })

  it('looks once more for a name GitHub has not listed yet, then leaves the patch to a person', async () => {
    const t = await started()
    t.merge({ 'a.json': adds('late'), 'b.json': adds('never', 'p-2') })
    await t.pass()
    t.ran('late', 1)
    const lines = await t.pass()
    assert.ok(t.row().expectedChecks.includes('late'))
    assert.match(lines.join('\n'), /b\.json: not applied/)
  })

  it('does nothing in a dry run, a --repo run, a run from a checkout, or with the switch absent', async () => {
    const t = await started()
    const before = t.bytes()
    t.ran('new', 3)
    t.merge({ 'a.json': adds('new') })
    assert.deepEqual(await t.pass('dry-run'), [])
    assert.deepEqual(await t.pass('live', { repoNames: ['.github'] }), [])
    assert.deepEqual(await t.pass('live', { selfInstall: undefined }), [])
    assert.deepEqual(t.bytes(), before)
    const off = setup({ config: { autoPatch: undefined } })
    assert.deepEqual(await off.pass(), [])
    assert.equal(off.memory(), undefined)
  })

  it('applies nothing while the installed bot is behind main', async () => {
    const t = await started()
    const before = t.bytes()
    t.ran('new', 3)
    t.merge({ 'a.json': adds('new') })
    // An installed commit the checkout does not know: its freshness cannot be read, so it is not current.
    await t.pass('live', { installedSha: 'a'.repeat(40) })
    assert.deepEqual(t.bytes(), before)
    await t.pass()
    assert.ok(t.row().expectedChecks.includes('new'))
  })

  it('turned off, it forgets its start, so what merges meanwhile is never applied', async () => {
    const t = await started()
    const before = t.bytes()
    const on = t.s.config.autoPatch
    t.s.config.autoPatch = null
    await t.pass()
    assert.deepEqual(t.memory().starts, {})
    t.ran('new', 3)
    t.merge({ 'a.json': adds('new') })
    t.s.config.autoPatch = on
    await t.pass()
    await t.pass()
    assert.deepEqual(t.bytes(), before)
  })

  it('applies nothing when the worktree is not at GitHub\'s main, the start is not behind it, or the folder is wrong', async () => {
    const t = await started()
    const before = t.bytes()
    t.ran('new', 3)
    t.merge({ 'a.json': adds('new') })
    const main = t.github.branchSha
    t.github.branchSha = 'e'.repeat(40)
    assert.match((await t.pass()).join('\n'), /not at GitHub's main/)
    t.github.branchSha = main
    t.git('checkout', '-q', '--orphan', 'other')
    t.git('commit', '-q', '-m', 'unrelated')
    t.github.branchSha = t.git('rev-parse', 'HEAD')
    assert.match((await t.pass()).join('\n'), /starting commit [0-9a-f]{7} is not behind main/)
    assert.deepEqual(await t.pass(), [], 'said once, not every pass')
    t.s.config.autoPatch = { folders: { [GH]: 'ship-bot/none' } }
    assert.match((await t.pass()).join('\n'), /no patch file there/)
    assert.deepEqual(await t.pass(), [])
    assert.deepEqual(t.bytes(), before)
  })

  it('says why a folder is not read when that starts, and again when it comes back', async () => {
    const t = await started()
    const main = t.github.branchSha
    for (let i = 0; i < 2; i += 1) {
      t.github.branchSha = 'e'.repeat(40)
      assert.match((await t.pass()).join('\n'), /not at GitHub's main/)
      assert.deepEqual(await t.pass(), [])
      t.github.branchSha = main
      assert.deepEqual(await t.pass(), [])
    }
  })

  it('records the start of an empty folder, so the first patch merged into it runs', async () => {
    const t = setup()
    t.merge({ 'old.json': null })
    await t.pass()
    t.ran('new', 3)
    t.merge({ 'a.json': adds('new') })
    await t.pass()
    assert.ok(t.row().expectedChecks.includes('new'))
  })

  it('never applies one again after a person undoes it or tidies its backup away', async () => {
    const t = await started()
    const before = t.bytes()
    t.ran('new', 3)
    t.merge({ 'a.json': adds('new') })
    await t.pass()
    renameSync(t.backup(), t.configPath)
    await t.pass()
    assert.deepEqual(t.bytes(), before)
    // Applied by hand (its backup is there), then the backup is tidied away and the name taken out.
    writeFileSync(t.backup('p-2'), before)
    t.merge({ 'b.json': adds('new', 'p-2') })
    await t.pass()
    rmSync(t.backup('p-2'))
    t.merge({ 'b.json': { ...adds('new', 'p-2'), note: 'edited' } })
    await t.pass()
    assert.deepEqual(t.bytes(), before)
  })

  it('a pass cut short by the quota applies nothing, and an error in this step never fails the pass', async () => {
    const t = await started()
    const before = t.bytes()
    t.ran('new', 3)
    t.merge({ 'a.json': adds('new') })
    t.github.getRepo = async () => { throw new RateLimitError({ remaining: 1, resetAt: '2026-10-09T12:00:30Z' }) }
    assert.deepEqual(await t.pass(), [])
    assert.deepEqual(t.bytes(), before)
    delete t.github.getRepo
    t.s.clock.advance(60)
    t.github.getBranchSha = async () => { throw new Error('boom') }
    assert.match((await t.pass()).join('\n'), /config patches: stopped on an unexpected error: boom/)
    delete t.github.getBranchSha
    await t.pass()
    assert.ok(t.row().expectedChecks.includes('new'))
  })

  it('obeys --set-live false and a changed autoPatch written during the pass', async () => {
    for (const change of [{ live: false }, { autoPatch: { folders: { [GH]: 'ship-bot/other' } } }]) {
      const t = await started()
      t.ran('new', 3)
      t.merge({ 'a.json': adds('new') })
      writeFileSync(t.configPath, JSON.stringify({ ...t.config(), ...change }))
      const before = t.bytes()
      assert.match((await t.pass()).join('\n'), /changed during this pass; nothing applied/)
      assert.deepEqual(t.bytes(), before)
    }
  })

  it('keeps an edit someone makes while the names are being checked', async () => {
    const t = await started()
    t.ran('new', 3)
    t.merge({ 'a.json': adds('new') })
    const real = t.github.listStatuses.bind(t.github)
    let edited
    t.github.listStatuses = async (...args) => {
      if (!edited) {
        edited = JSON.stringify({ ...t.config(), maxMergesPerPass: 1 })
        writeFileSync(t.configPath, edited)
      }
      return real(...args)
    }
    assert.match((await t.pass()).join('\n'), /the config changed while the patch was being checked; nothing written/)
    assert.equal(t.bytes().toString(), edited)
    assert.equal(existsSync(t.backup()), false)
    await t.pass()
    assert.equal(t.config().maxMergesPerPass, 1)
    assert.ok(t.row().expectedChecks.includes('new'))
  })
})

describe('a patch that --validate finds a new problem with is put back', () => {
  /** `shard` runs on some pull requests only, and the row says so (coveredChecks): required, it would stall the others. */
  const bad = async (options) => {
    const t = await started(options)
    t.ran('shard', 1)
    t.merge({ 'a.json': adds('shard') })
    return t
  }

  it('restores the file byte for byte at mode 600, holds the label and tells the phone once', async () => {
    const t = await bad()
    chmodSync(t.configPath, 0o644)
    const before = t.bytes()
    const lines = await t.pass()
    assert.match(lines.join('\n'), /put back, because --validate showed 1 problem\(s\) it did not show before \(gorfednet\/\.github\); held/)
    assert.deepEqual(t.bytes(), before)
    assert.equal(statSync(t.configPath).mode & 0o777, 0o600)
    assert.equal(existsSync(t.backup()), false, 'with no backup it is listed as unapplied again')
    assert.ok(t.memory().held['p-1'])
    assert.equal(t.phone.length, 1)
    // Held by label: an edit of the file changes nothing.
    t.merge({ 'a.json': { ...adds('shard'), note: 'edited' } })
    assert.deepEqual(await t.pass(), [])
    assert.deepEqual(t.bytes(), before)
    assert.equal(t.phone.length, 1)
  })

  it('is not fooled by another check whose name starts the same', async () => {
    const t = await bad()
    // Listed as unexpected all along: "shard (on linux)" is another check, not a known gap of "shard".
    t.s.config.repos[0].coveredChecks = ['other']
    const raw = t.config()
    raw.repos[0].coveredChecks = ['other']
    raw.ignoredChecks = ['shard']
    writeFileSync(t.configPath, JSON.stringify(raw))
    t.ran('shard (on linux)', 3)
    const before = t.bytes()
    await t.pass()
    assert.deepEqual(t.bytes(), before)
    assert.ok(t.memory().held['p-1'])
  })

  it('a person who puts the old config back before the check finished is not overruled', async () => {
    const t = await started()
    t.ran('new', 3)
    t.merge({ 'a.json': adds('new') })
    const before = t.bytes()
    const real = t.github.listMergedPulls
    let reads = 0
    t.github.listMergedPulls = async function (...args) {
      reads += 1
      if (reads > 1) throw new Error('GET -> 502')
      return real.apply(this, args)
    }
    await t.pass()
    // As a kill between the write and its save leaves it, then a pass that cannot read GitHub.
    t.remember((st) => { delete st.pending.written })
    await t.pass()
    renameSync(t.backup(), t.configPath)
    t.github.listMergedPulls = real
    await t.pass()
    await t.pass()
    assert.deepEqual(t.bytes(), before)
    assert.match(t.phone.join(), /someone put the old config back/)
  })

  it('tells the phone when it can be reached again, still once', async () => {
    const t = await bad()
    t.ntfy = 500
    await t.pass()
    assert.equal(t.phone.length, 0)
    t.ntfy = 200
    await t.pass()
    await t.pass()
    assert.equal(t.phone.length, 1)
  })

  it('GitHub unreadable after the write: the next pass finishes the check, and applies nothing else meanwhile', async () => {
    const t = await bad()
    t.ran('new', 3)
    t.merge({ 'b.json': adds('new', 'p-2') })
    const before = t.bytes()
    const real = t.github.listMergedPulls
    // The name check reads the list once; the check after the write is the second read.
    let reads = 0
    t.github.listMergedPulls = async function (...args) {
      reads += 1
      if (reads > 1) throw new Error('GET -> 502')
      return real.apply(this, args)
    }
    assert.match((await t.pass()).join('\n'), /written, but its check is not finished \(GitHub could not be read to check it\)/)
    assert.ok(t.row().expectedChecks.includes('shard'))
    for (let i = 1; i < STUCK_NOTIFY_AT + 2; i += 1) await t.pass()
    assert.equal(t.phone.length, 1, 'one message for a long wait')
    assert.equal(existsSync(t.backup('p-2')), false)
    t.github.listMergedPulls = real
    await t.pass()
    assert.equal(existsSync(t.backup()), false)
    assert.deepEqual(t.row().expectedChecks, ['kit', 'guard', 'new'], 'put back, and then the waiting patch went on')
    assert.deepEqual(readFileSync(t.backup('p-2')), before)
  })
})

describe('a pass killed on the way is finished by the next one', () => {
  /** The files and memory a kill leaves: `at` names how far the pass got. */
  const killed = async (at, name, { putBack } = {}) => {
    const t = await started()
    t.ran('new', 3)
    t.ran('shard', 1)
    t.merge({ 'a.json': adds(name) })
    const before = t.bytes()
    const raw = t.config()
    raw.repos[0].expectedChecks.push(name)
    const after = Buffer.from(`${JSON.stringify(raw, null, 2)}\n`)
    t.remember((st) => { st.pending = { label: 'p-1', before: sha256(before), after: sha256(after), added: { [GH]: [name] }, ...(putBack ? { putBack } : {}) } })
    if (at === 'half a backup') writeFileSync(t.backup(), before.subarray(0, 40))
    if (at === 'backup' || at === 'written') writeFileSync(t.backup(), before, { mode: 0o600 })
    if (at === 'written') writeFileSync(t.configPath, after)
    return { t, before, after }
  }

  for (const at of ['nothing yet', 'half a backup', 'backup']) {
    it(`killed with ${at} on disk: the leftover goes and the patch is applied`, async () => {
      const { t, before } = await killed(at, 'new')
      assert.match((await t.pass()).join('\n'), /stopped before the config changed; judged again/)
      assert.ok(t.row().expectedChecks.includes('new'))
      assert.deepEqual(readFileSync(t.backup()), before)
      assert.equal(t.memory().pending, undefined)
    })
  }

  it('killed after the write: the check passes and the patch stays', async () => {
    const { t, after } = await killed('written', 'new')
    await t.pass()
    assert.deepEqual(t.bytes(), after)
    assert.equal(t.memory().pending, undefined)
    assert.deepEqual([t.phone, t.memory().held], [[], {}])
  })

  it('a put-back that keeps failing reaches the phone once, and is finished when it can be', async () => {
    const { t, before } = await killed('written', 'shard')
    chmodSync(dirname(t.configPath), 0o500)
    try {
      for (let i = 0; i < STUCK_NOTIFY_AT + 1; i += 1) await t.pass()
      assert.equal(t.phone.length, 1)
      assert.match(t.phone[0], /its put-back has failed 15 passes in a row/)
    } finally {
      chmodSync(dirname(t.configPath), 0o700)
    }
    await t.pass()
    assert.deepEqual(t.bytes(), before)
  })

  it('killed after the write, with a problem: put back', async () => {
    const { t, before } = await killed('written', 'shard')
    await t.pass()
    assert.deepEqual(t.bytes(), before)
    assert.ok(t.memory().held['p-1'])
    assert.equal(t.phone.length, 1)
  })

  for (const at of ['written', 'nothing yet']) {
    it(`killed while putting back (config ${at === 'written' ? 'not yet' : 'already'} restored): finished, held and said`, async () => {
      const { t, before } = await killed(at, 'shard', { putBack: 'put back, because of a test' })
      await t.pass()
      assert.deepEqual(t.bytes(), before)
      assert.equal(existsSync(t.backup()), false)
      assert.match(t.phone.join(), /because of a test/)
      assert.ok(t.memory().held['p-1'])
    })
  }

  it('never writes over an edit someone made since, and says so', async () => {
    const { t } = await killed('written', 'shard')
    const edited = JSON.stringify({ ...t.config(), live: true, maxMergesPerPass: 1 })
    writeFileSync(t.configPath, edited)
    await t.pass()
    assert.equal(t.bytes().toString(), edited)
    assert.match(t.phone.join(), /edited before its check finished, so the config was left as it is/)
    assert.equal(t.memory().pending, undefined)
  })

  it('never puts back a backup that is not the config it replaced', async () => {
    const { t, after } = await killed('written', 'shard')
    writeFileSync(t.backup(), '{')
    await t.pass()
    assert.deepEqual(t.bytes(), after)
    assert.match(t.phone.join(), /backup is missing or is not the config it replaced/)
  })
})
