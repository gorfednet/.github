/**
 * The janitor's pruner on real temporary repositories: what it removes, and every
 * reason it must keep a worktree.
 */
import { strict as assert } from 'node:assert'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import '../scripts/lib/quietGit.mjs' // fixtures add worktrees right after a commit (row 1.749)
import { clones, judge, parseWorktrees, remoteSweep, run, sessionState } from '../scripts/janitor-prune.mjs'

// git-net's pause between attempts (row 1.511): the retries are tested in gitNet.test.mjs, not the wait.
process.env.GIT_NET_PAUSE ??= '0'

const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const DAY = 86400000

// Every fixture this file makes goes when it ends: they are whole repositories, and the Mac's temp folder keeps them otherwise.
const made = []
const tempFolder = (prefix) => {
  made.push(mkdtempSync(join(tmpdir(), prefix)))
  return made.at(-1)
}
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true })
})

function fleet() {
  const top = realpathSync(tempFolder('janitor-prune-'))
  // A path ending in github.com/<owner>/<name>.git reads as that repository's slug: the prune asks for its open pull requests by it.
  const origin = join(top, 'github.com', 'gorfednet', 'site.git')
  mkdirSync(join(top, 'github.com', 'gorfednet'), { recursive: true })
  const root = join(top, 'gorfednet')
  mkdirSync(root)
  execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', origin])
  const clone = join(root, 'site')
  execFileSync('git', ['clone', '--quiet', origin, clone], { stdio: 'ignore' })
  git(clone, 'config', 'user.email', 't@example.com')
  git(clone, 'config', 'user.name', 't')
  writeFileSync(join(clone, 'a.txt'), 'a\n')
  git(clone, 'add', '.')
  git(clone, 'commit', '--quiet', '-m', 'a')
  git(clone, 'push', '--quiet', 'origin', 'main')
  git(clone, 'remote', 'set-head', 'origin', 'main')
  const wt = (name, branch) => {
    const path = join(clone, '.claude', 'worktrees', name)
    git(clone, 'worktree', 'add', '--quiet', '-b', branch, path, 'main')
    return path
  }
  // merged: a commit that reached main, pushed on its own branch too
  const merged = wt('merged', 'feat/merged')
  writeFileSync(join(merged, 'b.txt'), 'b\n')
  git(merged, 'add', '.')
  git(merged, 'commit', '--quiet', '-m', 'b')
  git(merged, 'push', '--quiet', '-u', 'origin', 'feat/merged')
  git(clone, 'merge', '--quiet', '--no-ff', '-m', 'merge', 'feat/merged')
  git(clone, 'push', '--quiet', 'origin', 'main')
  // unmerged: a pushed commit main never got
  const unmerged = wt('unmerged', 'feat/unmerged')
  writeFileSync(join(unmerged, 'c.txt'), 'c\n')
  git(unmerged, 'add', '.')
  git(unmerged, 'commit', '--quiet', '-m', 'c')
  git(unmerged, 'push', '--quiet', '-u', 'origin', 'feat/unmerged')
  // dirty: merged history, but an uncommitted file
  const dirty = wt('dirty', 'feat/dirty')
  writeFileSync(join(dirty, 'wip.txt'), 'wip\n')
  // protected names, each sitting on main (merged and clean, so only the name keeps them)
  const gates = join(clone, '.claude', 'worktrees', 'gates-main')
  git(clone, 'worktree', 'add', '--quiet', '--detach', gates, 'main')
  const desk = wt('desk-log', 'desk-log-branch')
  // live: merged and clean, but a live session works in it
  const live = wt('live', 'feat/live')
  return { root, clone, merged, unmerged, dirty, gates, desk, live }
}

const quiet = () => {}
const NONE = { folders: new Map(), named: new Map(), desk: null }

describe('janitor-prune', () => {
  it('has fixtures whose git leaves a half-made worktree folder alone (row 1.749)', () => {
    const repo = tempFolder('janitor-halfmade-')
    git(repo, 'init', '--quiet')
    // What `worktree add` has on disk before it writes its first file, `locked`.
    const halfMade = join(repo, '.git', 'worktrees', 'co')
    mkdirSync(halfMade, { recursive: true })
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--quiet', '--allow-empty', '-m', 'a')
    git(repo, 'maintenance', 'run', '--auto')
    assert.ok(existsSync(halfMade), 'git maintenance removed a worktree that was still being added')
    assert.equal(git(repo, 'config', 'maintenance.auto'), 'false', 'and git starts none of its own after a commit or a fetch')
  })

  it('parses porcelain worktree output', () => {
    const rows = parseWorktrees('worktree /a\nHEAD 1\nbranch refs/heads/main\n\nworktree /b\nHEAD 2\ndetached\n\nworktree /c\nHEAD 3\nbranch refs/heads/x\nprunable gitdir file points to non-existent location\n')
    assert.deepEqual(rows.map((r) => [r.path, r.branch, r.detached, r.prunable]), [
      ['/a', 'main', false, false],
      ['/b', null, true, false],
      ['/c', 'x', false, true],
    ])
  })

  it('keeps any worktree named <x>-main: a row\'s own tool worktree is advanced by ship-bot and run from', () => {
    const f = fleet()
    const tool = join(f.clone, '.claude', 'worktrees', 'example-main')
    git(f.clone, 'worktree', 'add', '--quiet', '--detach', tool, 'main')
    const rows = run({ root: f.root, keep: new Set([f.live]), idleMs: DAY, apply: false, now: Date.now() + 2 * DAY, fetch: false, log: quiet })
    assert.equal(rows.find((r) => r.path === tool).reason, 'protected')
    const lookalike = join(f.clone, '.claude', 'worktrees', 'example-mainline')
    git(f.clone, 'worktree', 'add', '--quiet', '--detach', lookalike, 'main')
    const again = run({ root: f.root, keep: new Set([f.live]), idleMs: DAY, apply: false, now: Date.now() + 2 * DAY, fetch: false, log: quiet })
    assert.notEqual(again.find((r) => r.path === lookalike).reason, 'protected', 'only the -main suffix protects')
    // A session's own worktree on a branch is not a tool worktree, whatever its folder is called.
    const onBranch = join(f.clone, '.claude', 'worktrees', 'same-as-main')
    git(f.clone, 'worktree', 'add', '--quiet', '-b', 'feat/same', onBranch, 'main')
    const third = run({ root: f.root, keep: new Set([f.live]), idleMs: DAY, apply: false, now: Date.now() + 2 * DAY, fetch: false, log: quiet })
    assert.notEqual(third.find((r) => r.path === onBranch).reason, 'protected', 'a branch checkout ending in -main is not protected')
  })

  it('without --apply names only the merged, clean, idle worktree and changes nothing', () => {
    const f = fleet()
    const rows = run({ root: f.root, keep: new Set([f.live]), idleMs: DAY, apply: false, now: Date.now() + 2 * DAY, fetch: false, log: quiet })
    const by = Object.fromEntries(rows.map((r) => [r.path, r]))
    assert.equal(by[f.merged].verdict, 'prune')
    assert.equal(by[f.unmerged].reason, 'not merged')
    assert.equal(by[f.dirty].reason, 'dirty')
    assert.equal(by[f.gates].reason, 'protected')
    assert.equal(by[f.desk].reason, 'protected')
    assert.equal(by[f.live].reason, 'live session')
    assert.equal(rows.filter((r) => r.verdict === 'prune').length, 1)
    assert.ok(existsSync(f.merged))
  })

  it('keeps a merged, clean worktree touched inside the idle window (a session that just cut its branch)', () => {
    const f = fleet()
    const rows = run({ root: f.root, keep: new Set(), idleMs: DAY, apply: false, now: Date.now(), fetch: false, log: quiet })
    assert.equal(rows.filter((r) => r.verdict === 'prune').length, 0)
    assert.match(rows.find((r) => r.path === f.merged).reason, /merged but touched/)
  })

  it('keeps a merged worktree holding ignored local state, but not one holding only node_modules', () => {
    const f = fleet()
    writeFileSync(join(f.clone, '.git', 'info', 'exclude'), '.env\nnode_modules\n')
    mkdirSync(join(f.merged, 'node_modules'))
    writeFileSync(join(f.merged, 'node_modules', 'x.js'), '')
    mkdirSync(join(f.merged, 'apps', 'web', 'node_modules'), { recursive: true })
    writeFileSync(join(f.merged, 'apps', 'web', 'node_modules', 'y.js'), '')
    const opts = { root: f.root, keep: new Set(), idleMs: DAY, apply: false, now: Date.now() + 2 * DAY, fetch: false, log: quiet }
    assert.equal(run(opts).find((r) => r.path === f.merged).verdict, 'prune')
    writeFileSync(join(f.merged, '.env'), 'SECRET=1\n')
    const row = run(opts).find((r) => r.path === f.merged)
    assert.equal(row.reason, 'ignored files')
    assert.deepEqual(row.ignored, ['.env'])
    assert.deepEqual(sessionState(f.merged, { fetch: false }).ignored, ['.env'])
  })

  describe('build output (row 1.471h)', () => {
    let shared
    /** The verdict on the merged worktree while it holds `files` (path to text). One fixture serves every case that brings no `f` of its own. */
    const withFiles = (files, { f = (shared ??= fleet()), ignore = 'dist\ntest-results\nplaywright-report\n.vitest-report-*.json\n.env\nout\nreports\n.tmp\n', now = Date.now() + 2 * DAY, before = () => {}, restore = () => {}, ...opts } = {}) => {
      writeFileSync(join(f.clone, '.git', 'info', 'exclude'), ignore)
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(join(f.merged, name, '..'), { recursive: true })
        writeFileSync(join(f.merged, name), text)
      }
      before(f)
      let row
      try {
        row = judge({ path: f.merged, branch: 'feat/merged' }, { mainRef: 'refs/remotes/origin/main', keep: new Set(), live: NONE, idleMs: DAY, now, ...opts })
      } finally {
        restore(f)
      }
      if (f === shared) for (const name of ['dist', ...Object.keys(files)]) rmSync(join(f.merged, name.split('/')[0]), { recursive: true, force: true })
      return { f, row }
    }
    const keeps = (files, ignored, opts) => {
      const { row } = withFiles(files, opts)
      assert.deepEqual([row.verdict, row.reason, row.ignored], ['keep', 'ignored files', [ignored]])
    }

    it('removes a worktree holding only build output, and still tells the session step about it', () => {
      const { f, row } = withFiles({
        'dist/index.html': '', 'packages/api/dist/deep/er/x.js': '', 'dist/node_modules/p/credentials.js': '',
        'test-results/.last-run.json': '{}', 'playwright-report/index.html': '', '.vitest-report-test:unit.json': '{}',
      }, { f: fleet() })
      assert.deepEqual([row.verdict, row.reason], ['prune', 'merged, clean and idle'])
      // Archiving a session deletes its folder too, and that rule did not change.
      assert.deepEqual(sessionState(f.merged, { fetch: false }).ignored.sort(), ['.vitest-report-test:unit.json', 'dist', 'packages/api/dist', 'playwright-report', 'test-results'])
      const done = run({ root: f.root, keep: new Set([f.live]), live: NONE, idleMs: DAY, apply: true, now: Date.now() + 2 * DAY, fetch: false, openBranches: () => [], log: quiet })
      assert.equal(done.find((r) => r.path === f.merged).removed, true)
      assert.equal(existsSync(f.merged), false)
    })

    it('keeps build output beside a settings file or an ignored name it does not know', () => {
      keeps({ 'dist/a.js': '', '.env': 'A=1\n' }, '.env')
      keeps({ 'dist/a.js': '', 'out/a.json': '' }, 'out')
      for (const name of ['dist-old', '.cache', '.build']) keeps({ 'dist/a.js': '', [`${name}/a.js`]: '' }, name, { ignore: `dist\n${name}\n` })
      keeps({ '.vitest-report-notes.md': '' }, '.vitest-report-notes.md', { ignore: '.vitest-report-*\n' })
    })

    describe('what a test run leaves behind (row 1.718)', () => {
      const emptyTmp = { before: (f) => mkdirSync(join(f.merged, '.tmp')), restore: (f) => rmSync(join(f.merged, '.tmp'), { recursive: true, force: true }) }

      it('removes a worktree holding only known reports and an empty .tmp, and still tells the session step about them', () => {
        const { f, row } = withFiles({ 'reports/vitest.json': '{}', 'reports/junit.xml': '', 'packages/api/reports/junit.xml': '' }, { f: fleet(), before: emptyTmp.before })
        assert.deepEqual([row.verdict, row.reason], ['prune', 'merged, clean and idle'])
        assert.deepEqual(sessionState(f.merged, { fetch: false }).ignored.sort(), ['.tmp', 'packages/api/reports', 'reports'])
        const done = run({ root: f.root, keep: new Set([f.live]), live: NONE, idleMs: DAY, apply: true, now: Date.now() + 2 * DAY, fetch: false, openBranches: () => [], log: quiet })
        assert.equal(done.find((r) => r.path === f.merged).removed, true)
        assert.equal(existsSync(f.merged), false)
      })

      it('keeps any other file in reports, and any file in .tmp', () => {
        for (const name of ['notes.md', 'vitest.json.bak', 'VITEST.json', 'playwright.json', '.DS_Store', 'node_modules/a.js', 'vitest.json/a']) {
          keeps({ 'packages/api/reports/junit.xml': '', [`reports/${name}`]: '' }, `reports/${name.split('/')[0]}`)
        }
        for (const name of ['a.json', 'vitest.json', '.DS_Store', 'node_modules/a.js', 'shots/375.png']) keeps({ [`.tmp/${name}`]: '' }, `.tmp/${name.split('/')[0]}`)
        // A folder someone made, still empty.
        keeps({}, '.tmp/shots', { before: (f) => mkdirSync(join(f.merged, '.tmp', 'shots'), { recursive: true }), restore: emptyTmp.restore })
      })

      it('keeps a link in reports or .tmp, whatever its name, and a link in place of either', () => {
        const link = (...at) => ({ before: (f) => { mkdirSync(join(f.merged, ...at, '..'), { recursive: true }); symlinkSync(join(f.clone, 'a.txt'), join(f.merged, ...at)) }, restore: (f) => rmSync(join(f.merged, at[0]), { recursive: true, force: true }) })
        keeps({}, 'reports/vitest.json', link('reports', 'vitest.json'))
        keeps({}, '.tmp/a', link('.tmp', 'a'))
        keeps({}, 'reports (not a folder)', link('reports'))
        keeps({}, '.tmp (not a folder)', link('.tmp'))
      })

      it('reads a folder of either name inside dist as the build\'s own, and counts a fresh report as a touch', () => {
        assert.equal(withFiles({ 'dist/reports/index.html': '', 'dist/.tmp/a.js': '' }).row.verdict, 'prune')
        const fresh = (f) => utimesSync(join(f.merged, 'packages/api/reports/vitest.json'), new Date(Date.now() + 2 * DAY), new Date(Date.now() + 2 * DAY))
        assert.match(withFiles({ 'packages/api/reports/vitest.json': '' }, { before: fresh, now: Date.now() + 2.5 * DAY }).row.reason, /^merged but touched 12 h ago/)
      })
    })

    it('keeps build output with a setting, key, database, repository, app build or hand-saved copy inside', () => {
      for (const name of ['.env', '.envrc', '.env.production', 'site.env', '.deploy-env', 'prod.env.json', 'env.json', 'settings.local.json', '.dev.vars', 'x.tfstate', '.npmrc', 'pages.token', 'auth.json', 'my.keychain-db', 'server.pem', 'AuthKey_1.p8', 'id_ed25519', 'credentials.json', 'client_secret.json', 'local.sqlite', 'local.sqlite-wal', 'app.DB', 'backup.sql', 'app.ipa', 'fix.patch', 'copy/.git', 'backup.git']) {
        keeps({ 'dist/index.html': '', [`dist/deep/${name}`]: 'x' }, `dist/deep/${name}`)
      }
      // Near misses: ordinary build files whose names only resemble those.
      assert.equal(withFiles({ 'dist/environment.js': '', 'dist/local.js': '', 'dist/tokens.json': '', 'dist/a.git.html': '', 'dist/keyboard.js': '', 'dist/db.js': '', 'dist/.gitignore': '', 'dist/a.keys.json': '' }).row.verdict, 'prune')
    })

    it('keeps audio in build output unless it is a copy of a file git tracks, by content', () => {
      keeps({ 'dist/audio/song.m4a': 'x' }, 'dist/audio/song.m4a')
      const track = (f) => {
        writeFileSync(join(f.merged, 'song.m4a'), 'x')
        git(f.merged, 'add', 'song.m4a')
        git(f.merged, 'commit', '--quiet', '-m', 'song')
        git(f.merged, 'push', '--quiet')
        git(f.clone, 'merge', '--quiet', '--no-ff', '-m', 'song', 'feat/merged')
        git(f.clone, 'push', '--quiet', 'origin', 'main')
      }
      const f = fleet()
      assert.equal(withFiles({ 'dist/audio/song-hash.m4a': 'x' }, { f, before: track }).row.verdict, 'prune')
      keeps({ 'dist/b/song.m4a': 'another take' }, 'dist/b/song.m4a', { f })
      keeps({ 'dist/a.js': '' }, '(audio not readable)', { before: (g) => symlinkSync('gone', join(g.merged, 'dist', 'x.wav')) })
    })

    it('keeps build output at a path the default branch tracks', () => {
      const before = (f) => {
        mkdirSync(join(f.clone, 'dist'))
        writeFileSync(join(f.clone, 'dist', 'a.js'), 'main\n')
        git(f.clone, 'add', '-f', 'dist/a.js')
        git(f.clone, 'commit', '--quiet', '-m', 'track dist')
        git(f.clone, 'push', '--quiet', 'origin', 'main')
      }
      assert.match(withFiles({ 'dist/a.js': 'mine\n' }, { f: fleet(), before }).row.ignored[0], /^dist\/a\.js \(tracked on the default branch/)
      // Git reads a leading colon as more than a name.
      const colon = (f) => {
        const blob = git(f.clone, 'hash-object', '-w', 'a.txt')
        git(f.clone, 'update-index', '--add', '--cacheinfo', `100644,${blob},:w/dist/a.js`)
        git(f.clone, 'commit', '--quiet', '-m', 'colon')
        git(f.clone, 'push', '--quiet', 'origin', 'main')
      }
      assert.match(withFiles({ ':w/dist/a.js': 'mine\n' }, { f: fleet(), before: colon }).row.ignored[0], /^:w\/dist\/a\.js \(tracked/)
    })

    it('keeps build output over the entry cap, unreadable, or that is a link or a plain file', () => {
      const three = { 'dist/a': '', 'dist/b/c': '' }
      assert.equal(withFiles(three, { maxEntries: 3 }).row.verdict, 'prune')
      keeps(three, 'dist (over 2 entries)', { maxEntries: 2 })
      const { row } = withFiles({ 'dist/a': '', 'dist/b': '', 'test-results/a': '', 'test-results/b': '' }, { maxEntries: 3 })
      assert.match(row.ignored[0], /\(over 3 entries\)$/)
      keeps({ 'dist/b/c': '' }, 'dist/b (unreadable)', { before: (f) => chmodSync(join(f.merged, 'dist', 'b'), 0), restore: (f) => chmodSync(join(f.merged, 'dist', 'b'), 0o755) })
      keeps({ dist: 'notes' }, 'dist (not a folder)')
      keeps({}, 'dist (not a folder)', { before: (f) => symlinkSync(f.clone, join(f.merged, 'dist')) })
    })

    it('counts a build below the top level as a touch', () => {
      // Built 2 days after everything else in the worktree, and read 12 hours after that.
      const built = (path) => (f) => utimesSync(join(f.merged, path), new Date(Date.now() + 2 * DAY), new Date(Date.now() + 2 * DAY))
      const files = { 'packages/api/dist/a.js': '' }
      assert.equal(withFiles(files, { now: Date.now() + 2.5 * DAY }).row.verdict, 'prune')
      for (const path of ['packages/api/dist', 'packages/api/dist/a.js']) {
        assert.match(withFiles(files, { before: built(path), now: Date.now() + 2.5 * DAY }).row.reason, /^merged but touched 12 h ago/)
      }
    })
  })

  describe('the worktree records it clears (row 1.751)', () => {
    const records = (f) => readdirSync(join(f.clone, '.git', 'worktrees')).sort()
    const live = (f, over = {}) => run({ root: f.root, keep: new Set([f.live]), live: NONE, idleMs: DAY, apply: true, now: Date.now() + 2 * DAY, fetch: false, openBranches: () => [], log: quiet, ...over })
    const add = (f, name) => {
      const path = join(f.clone, '.claude', 'worktrees', name)
      git(f.clone, 'worktree', 'add', '--quiet', '--detach', path, 'main')
      return path
    }
    // What `worktree add` has on disk before it writes its first file.
    const begin = (f) => mkdirSync(join(f.clone, '.git', 'worktrees', 'half-made'))

    it('clears a stale record, its folder gone or only its .git file, and leaves one still being made', () => {
      const f = fleet()
      const gone = add(f, 'gone')
      rmSync(gone, { recursive: true })
      // What macOS leaves of a worktree in /private/tmp: the folders.
      const shell = add(f, 'shell')
      rmSync(join(shell, '.git'))
      mkdirSync(join(shell, 'docs', 'deep'), { recursive: true })
      rmSync(join(shell, 'a.txt'))
      if (existsSync(join(shell, 'b.txt'))) rmSync(join(shell, 'b.txt'))
      begin(f)
      const rows = live(f)
      for (const path of [gone, shell]) {
        const row = rows.find((r) => r.path === path)
        assert.deepEqual([row.verdict, row.recordCleared, row.recordKept], ['keep', true, undefined], path)
      }
      assert.deepEqual(records(f), ['desk-log', 'dirty', 'gates-main', 'half-made', 'live', 'unmerged'])
      assert.ok(existsSync(join(shell, 'docs', 'deep')), 'the folder is not the record')
    })

    it('leaves a record that is locked, back in use, in a live session\'s folder, protected or used within the idle time', () => {
      const f = fleet()
      const [locked, kept, used, late, back] = ['locked', 'kept', 'used', 'zz-late', 'zz-back'].map((name) => add(f, name))
      git(f.clone, 'worktree', 'lock', locked)
      const saved = readFileSync(join(back, '.git'), 'utf8')
      // As macOS leaves them: no file at all.
      const empty = (path) => { for (const name of readdirSync(path)) rmSync(join(path, name), { recursive: true }); rmSync(join(path, '.git'), { force: true }) }
      for (const path of [locked, kept, used, late, back, f.gates]) empty(path)
      // Listed as stale and judged last (git lists by path): while the run judges the others, one is added again and one repaired.
      const log = () => {
        writeFileSync(join(back, '.git'), saved)
        writeFileSync(join(f.clone, '.git', 'worktrees', 'zz-late', 'locked'), 'initializing')
      }
      const rows = live(f, { keep: new Set([f.live, kept]), live: { ...NONE, folders: new Map([[join(used, 'src'), 'Claude session x']]) }, log })
      const why = (path) => rows.find((r) => r.path === path).recordKept
      assert.deepEqual([locked, kept, used, late, back, f.gates].map(why), [undefined, 'live session', 'in use: Claude session x', 'locked since it was listed', 'its .git file is back', 'protected'])
      const held = rows.find((r) => r.path === locked)
      assert.deepEqual([held.reason, held.lock, held.lockedHours], ['locked', 'no reason given', 48])
      for (const name of ['locked', 'kept', 'used', 'zz-late', 'zz-back', 'gates-main']) assert.ok(records(f).includes(name), name)
      // The same record, read before its idle time is up.
      const fresh = add(f, 'fresh')
      empty(fresh)
      assert.equal(live(f, { now: Date.now() + DAY / 2 }).find((r) => r.path === fresh).recordKept, 'touched 12 h ago')
    })

    it('leaves a record whose folder still holds a file, that has work under way, or that shares its path with another', () => {
      const f = fleet()
      const [file, deep, rebase, twin] = ['file', 'deep', 'rebase', 'twin'].map((name) => add(f, name))
      const at = (name) => join(f.clone, '.git', 'worktrees', name)
      // A folder with a file in it, at the top or below, can be brought back from its record: `git worktree repair`.
      rmSync(join(file, '.git'))
      rmSync(deep, { recursive: true })
      mkdirSync(join(deep, 'x', 'y'), { recursive: true })
      writeFileSync(join(deep, 'x', 'y', 'note.txt'), 'mine\n')
      rmSync(rebase, { recursive: true })
      mkdirSync(join(at('rebase'), 'rebase-merge'))
      rmSync(twin, { recursive: true })
      cpSync(at('twin'), at('twin2'), { recursive: true })
      for (const rows of [live(f, { apply: false }), live(f)]) {
        const why = (path) => rows.find((r) => r.path === path).recordKept
        assert.deepEqual([file, deep, rebase, twin].map(why), ['files left in its folder', 'files left in its folder', 'work under way in its record (rebase-merge)', 'more than one record names it'])
      }
      for (const name of ['file', 'deep', 'rebase', 'twin', 'twin2']) assert.ok(records(f).includes(name), name)
      git(f.clone, 'worktree', 'repair')
      assert.equal(git(file, 'status', '--porcelain'), '', 'and that is what the record is for')
    })

    it('reports a record it could not remove as a failure', () => {
      const f = fleet()
      const gone = add(f, 'gone')
      rmSync(gone, { recursive: true })
      const entries = join(f.clone, '.git', 'worktrees')
      chmodSync(entries, 0o555)
      try {
        assert.match(live(f).find((r) => r.path === gone).recordKept, /^not cleared: /)
      } finally {
        chmodSync(entries, 0o755)
      }
    })

    it('leaves a record whose name went to another worktree while it was judged', () => {
      const f = fleet()
      const gone = add(f, 'zz-gone')
      rmSync(gone, { recursive: true })
      const entry = join(f.clone, '.git', 'worktrees', 'zz-gone')
      const row = live(f, { log: () => writeFileSync(join(entry, 'gitdir'), join(f.root, 'elsewhere', 'zz-gone', '.git')) }).find((r) => r.path === gone)
      assert.deepEqual([row.recordKept, existsSync(entry)], ['no record names it', true])
    })

    it('leaves a record that alone names a commit or holds staged work', () => {
      const f = fleet()
      const [tip, old, staged, bisect] = ['tip', 'old', 'staged', 'bisect'].map((name) => add(f, name))
      for (const path of [tip, old, bisect]) git(path, 'commit', '--quiet', '--allow-empty', '-m', path)
      git(bisect, 'update-ref', 'refs/worktree/mine', 'HEAD')
      for (const path of [old, bisect]) git(path, 'checkout', '--quiet', '--detach', 'main')
      rmSync(join(f.clone, '.git', 'worktrees', 'bisect', 'logs'), { recursive: true })
      rmSync(join(f.clone, '.git', 'worktrees', 'tip', 'logs'), { recursive: true })
      writeFileSync(join(staged, 'new.txt'), 'new\n')
      git(staged, 'add', 'new.txt')
      // The near miss: a commit of its own that a branch names too.
      const named = add(f, 'named')
      git(named, 'switch', '--quiet', '-c', 'feat/named')
      git(named, 'commit', '--quiet', '--allow-empty', '-m', 'named')
      for (const path of [tip, old, staged, bisect, named]) rmSync(path, { recursive: true })
      const dry = live(f, { apply: false })
      const rows = live(f)
      const row = (list, path) => list.find((r) => r.path === path)
      for (const list of [dry, rows]) {
        for (const path of [tip, old, bisect]) assert.equal(row(list, path).recordKept, 'commits only in its record', path)
        assert.equal(row(list, staged).recordKept, 'staged work only in its record')
      }
      assert.deepEqual([row(dry, named).recordStale, row(rows, named).recordCleared], [true, true])
      for (const name of ['tip', 'old', 'staged', 'bisect']) assert.ok(records(f).includes(name), name)
      assert.ok(!records(f).includes('named'))
    })

    it('starts no git clean-up of its own, which would remove a record still being made', () => {
      const f = fleet()
      git(f.clone, 'config', 'maintenance.autoDetach', 'false')
      // Whatever set of tasks this git runs by default.
      git(f.clone, 'config', 'maintenance.worktree-prune.enabled', 'true')
      // This file turns the clean-up off for its fixtures. Here the script has to do it.
      const count = process.env.GIT_CONFIG_COUNT
      process.env.GIT_CONFIG_COUNT = '0'
      try {
        begin(f)
        // The clean-up this test is about, on this git: without it the rest proves nothing.
        git(f.clone, 'maintenance', 'run', '--auto')
        assert.ok(!records(f).includes('half-made'), 'this git has no clean-up that removes a half-made record')
        begin(f)
        live(f, { fetch: true })
        assert.ok(records(f).includes('half-made'))
      } finally {
        process.env.GIT_CONFIG_COUNT = count
      }
    })

    it('without --apply clears nothing', () => {
      const f = fleet()
      rmSync(add(f, 'gone'), { recursive: true })
      const row = live(f, { apply: false }).find((r) => r.path.endsWith('/gone'))
      assert.deepEqual([row.recordStale, row.recordCleared, records(f).includes('gone')], [true, undefined, true])
    })
  })

  it('keeps a merged worktree with an unpushed commit', () => {
    const f = fleet()
    writeFileSync(join(f.merged, 'd.txt'), 'd\n')
    git(f.merged, 'add', '.')
    git(f.merged, 'commit', '--quiet', '-m', 'd')
    const rows = run({ root: f.root, keep: new Set(), idleMs: DAY, apply: false, now: Date.now() + 2 * DAY, fetch: false, log: quiet })
    const row = rows.find((r) => r.path === f.merged)
    assert.equal(row.reason, 'dirty')
    assert.equal(row.unpushed, 1)
  })

  it('with --apply removes the merged worktree and its local and origin branches, and nothing else', () => {
    const f = fleet()
    const asked = []
    const rows = run({ root: f.root, keep: new Set([f.live]), idleMs: DAY, live: NONE, apply: true, now: Date.now() + 2 * DAY, fetch: false, log: quiet, openBranches: (slug) => (asked.push(slug), ['main', 'feat/unmerged']) })
    const row = rows.find((r) => r.path === f.merged)
    assert.equal(row.removed, true)
    assert.equal(row.localBranchDeleted, true)
    assert.equal(row.remoteBranchDeleted, true)
    assert.deepEqual(asked, ['gorfednet/site'], 'the open pull requests of the clone\'s own repository, read once')
    assert.ok(!existsSync(f.merged))
    for (const kept of [f.unmerged, f.dirty, f.gates, f.desk, f.live]) assert.ok(existsSync(kept), kept)
    assert.ok(existsSync(join(f.dirty, 'wip.txt')))
    assert.match(git(f.clone, 'ls-remote', 'origin'), /feat\/unmerged/)
    assert.doesNotMatch(git(f.clone, 'ls-remote', 'origin'), /feat\/merged/)
  })

  // Deleting the base branch of an open pull request closes that pull request (INCIDENTS, 18 November 2026).
  it('with --apply keeps an origin branch that is the base or the head of an open pull request, reading the list once per repository', () => {
    const f = fleet()
    // A second merged, clean worktree in the same clone, so two origin branches are up for deletion.
    const second = join(f.clone, '.claude', 'worktrees', 'merged2')
    git(f.clone, 'worktree', 'add', '--quiet', '-b', 'feat/merged2', second, 'main')
    writeFileSync(join(second, 'm2.txt'), 'm2\n')
    git(second, 'add', '.')
    git(second, 'commit', '--quiet', '-m', 'm2')
    git(second, 'push', '--quiet', '-u', 'origin', 'feat/merged2')
    git(f.clone, 'merge', '--quiet', '--no-ff', '-m', 'merge 2', 'feat/merged2')
    git(f.clone, 'push', '--quiet', 'origin', 'main')
    const third = join(f.clone, '.claude', 'worktrees', 'merged3')
    git(f.clone, 'worktree', 'add', '--quiet', '-b', 'feat/merged3', third, 'feat/merged2')
    git(third, 'push', '--quiet', '-u', 'origin', 'feat/merged3')
    let calls = 0
    // feat/merged is the base of an open pull request (a stacked one), feat/merged2 the head of another.
    const openBranches = () => (++calls, ['feat/stacked', 'feat/merged', 'feat/merged2', 'main'])
    const rows = run({ root: f.root, keep: new Set([f.live]), idleMs: DAY, live: NONE, apply: true, now: Date.now() + 2 * DAY, fetch: false, log: quiet, openBranches })
    const by = Object.fromEntries(rows.map((r) => [r.branch, r]))
    for (const b of ['feat/merged', 'feat/merged2']) {
      assert.equal(by[b].removed, true, `${b}: the worktree itself is merged and clean, so it still goes`)
      assert.equal(by[b].remoteBranchDeleted, undefined, b)
      assert.equal(by[b].remoteBranchKept, 'head or base of an open pull request', b)
    }
    // The near miss: merged, and no open pull request names it.
    assert.equal(by['feat/merged3'].remoteBranchDeleted, true)
    assert.equal(by['feat/merged3'].remoteBranchKept, undefined)
    assert.equal(calls, 1, 'one pull request list for the repository, not one per branch')
    const left = git(f.clone, 'ls-remote', '--heads', 'origin')
    assert.match(left, /refs\/heads\/feat\/merged\n/)
    assert.match(left, /refs\/heads\/feat\/merged2\n/)
    assert.doesNotMatch(left, /feat\/merged3/)
  })

  it('with --apply deletes no origin branch when the open pull request list cannot be read, or origin is not a GitHub repository', () => {
    const f = fleet()
    const opts = { root: f.root, keep: new Set([f.live]), idleMs: DAY, live: NONE, apply: true, now: Date.now() + 2 * DAY, fetch: false, log: quiet }
    const row = run({ ...opts, openBranches: () => { throw new Error('gh: rate limited') } }).find((r) => r.path === f.merged)
    assert.equal(row.removed, true)
    assert.equal(row.remoteBranchDeleted, undefined)
    assert.match(row.remoteBranchKept, /open pull request list failed: gh: rate limited/)
    assert.match(git(f.clone, 'ls-remote', '--heads', 'origin'), /feat\/merged/)
    const g = fleet()
    const moved = join(g.root, '..', 'plain.git')
    execFileSync('git', ['clone', '--quiet', '--bare', git(g.clone, 'remote', 'get-url', 'origin'), moved], { stdio: 'ignore' })
    git(g.clone, 'remote', 'set-url', 'origin', moved)
    let calls = 0
    const plain = run({ ...opts, root: g.root, keep: new Set([g.live]), openBranches: () => (++calls, []) }).find((r) => r.path === g.merged)
    assert.match(plain.remoteBranchKept, /not a GitHub repository/)
    assert.equal(calls, 0)
    assert.match(git(g.clone, 'ls-remote', '--heads', 'origin'), /feat\/merged/)
  })

  // The folder's state is the clone's; whether a session is done is its own pull request's (INCIDENTS, 18 November 2026).
  it('sessions: a merged folder never makes a session archivable while its own pull request is open, running or pinned', () => {
    const f = fleet()
    const s = (sessionId, cwd, extra) => ({ sessionId, title: sessionId, cwd, isRunning: false, lastActivityAt: '2026-11-18T01:22:11.430Z', ...extra })
    const file = join(f.root, 'sessions.json')
    writeFileSync(file, JSON.stringify([
      s('open', f.merged, { prNumber: 274, prState: 'OPEN' }),
      s('merged', f.merged, { prNumber: 9, prState: 'MERGED' }),
      s('closed', f.merged, { prNumber: 8, prState: 'CLOSED' }),
      s('none', f.merged, {}),
      s('null', f.merged, { prNumber: null, prState: null }),
      s('running', f.merged, { prNumber: 9, prState: 'MERGED', isRunning: true }),
      s('running-unknown', f.merged, { prNumber: 9, prState: 'MERGED', isRunning: undefined }),
      s('pinned', f.merged, { prNumber: 9, prState: 'MERGED', pinned: true }),
      s('pinned-legacy', f.merged, { prNumber: 9, prState: 'MERGED', isPinned: true }),
      s('stateless', f.merged, { prNumber: 7 }),
      s('odd-state', f.merged, { prNumber: 7, prState: 'DRAFT' }),
      s('state-only', f.merged, { prState: 'MERGED' }),
      s('main-clone-open', f.clone, { prNumber: 202, prState: 'OPEN' }),
      s('unmerged-merged', f.unmerged, { prNumber: 5, prState: 'MERGED' }),
    ]))
    const out = spawnSync(process.execPath, [new URL('../scripts/janitor-prune.mjs', import.meta.url).pathname, 'sessions', file], { encoding: 'utf8' })
    assert.equal(out.status, 0, out.stderr)
    const by = Object.fromEntries(out.stdout.trim().split('\n').map((l) => JSON.parse(l)).map((r) => [r.sessionId, r]))
    const own = (id) => [by[id].state, by[id].own, by[id].ownReason]
    // The near miss: the folder reads `merged`, the session's own pull request is open.
    assert.deepEqual(own('open'), ['merged', 'keep', 'own pull request open'])
    assert.deepEqual(own('merged'), ['merged', 'merged', undefined])
    assert.deepEqual(own('closed'), ['merged', 'closed', undefined])
    assert.deepEqual(own('none'), ['merged', 'no-pr', undefined])
    assert.deepEqual(own('null'), ['merged', 'no-pr', undefined])
    assert.deepEqual(own('running'), ['merged', 'keep', 'running'])
    assert.deepEqual(own('running-unknown'), ['merged', 'keep', 'running'], 'a session whose running flag was not read is taken as running')
    assert.deepEqual(own('pinned'), ['merged', 'keep', 'pinned'])
    assert.deepEqual(own('pinned-legacy'), ['merged', 'keep', 'pinned'])
    assert.deepEqual(own('stateless'), ['merged', 'keep', 'own pull request state not known'])
    assert.deepEqual(own('odd-state'), ['merged', 'keep', 'own pull request state not known'])
    assert.deepEqual(own('state-only'), ['merged', 'keep', 'own pull request state not known'], 'a state with no number is not a missing pull request')
    assert.deepEqual([by['main-clone-open'].mainCheckout, by['main-clone-open'].own], [true, 'keep'])
    assert.deepEqual(own('unmerged-merged'), ['unmerged', 'merged', undefined], 'the folder state is still reported beside it')
    assert.deepEqual([by.open.prNumber, by.open.prState], [274, 'OPEN'])
  })

  it('classifies session folders from git alone: merged, fresh, unmerged, dirty, missing', () => {
    const f = fleet()
    const state = (p) => sessionState(p, { fetch: false }).state
    assert.equal(state(f.merged), 'merged')
    assert.equal(state(f.live), 'fresh')
    assert.equal(state(f.unmerged), 'unmerged')
    assert.equal(state(f.dirty), 'dirty')
    assert.equal(state(join(f.root, 'gone')), 'missing')
    // A folder whose git status fails is never taken for a clean one.
    const broken = join(f.root, 'broken')
    execFileSync('git', ['init', '--quiet', broken])
    writeFileSync(join(broken, '.git', 'index'), 'not an index')
    assert.equal(state(broken), 'unreadable')
    // A clone whose fetch fails is unreadable, never judged against a stale origin.
    git(f.clone, 'remote', 'set-url', 'origin', join(f.root, 'no-such-origin.git'))
    const failed = sessionState(f.merged, { fetch: true })
    assert.equal(failed.state, 'unreadable')
    assert.ok(failed.worktree, 'an unreadable row still names its worktree, so step 5 keeps it')
    // A local commit with no upstream is unpushed work, never "unmerged" and safe to drop.
    writeFileSync(join(f.live, 'e.txt'), 'e\n')
    git(f.live, 'add', '.')
    git(f.live, 'commit', '--quiet', '-m', 'e')
    assert.deepEqual([sessionState(f.live, { fetch: false }).state, sessionState(f.live, { fetch: false }).unpushed], ['dirty', 1])
  })

  it('exits 2 with the cause on stderr for an unreadable keep file, a missing root or a bad sessions file', () => {
    const script = new URL('../scripts/janitor-prune.mjs', import.meta.url).pathname
    const f = fleet()
    const cases = [
      [['--root', f.root, '--keep-file', join(f.root, 'no-such-keep.txt')], /cannot read the keep file/],
      [['--root', join(f.root, 'no-such-root')], /is not a folder/],
      [['sessions', join(f.root, 'no-such-sessions.json')], /cannot read the sessions file/],
    ]
    for (const [args, cause] of cases) {
      const out = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })
      assert.equal(out.status, 2, args.join(' '))
      assert.match(out.stderr, cause)
    }
  })
})

/** A clone with one merged and pushed worktree per name, all idle once `now` is 2 days on. A name with a slash is a path from the root. */
function mergedFleet(names) {
  const top = realpathSync(tempFolder('janitor-live-'))
  const origin = join(top, 'github.com', 'gorfednet', 'site.git')
  const root = join(top, 'gorfednet')
  const clone = join(root, 'site')
  mkdirSync(root)
  execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', origin])
  execFileSync('git', ['clone', '--quiet', origin, clone], { stdio: 'ignore' })
  git(clone, 'config', 'user.email', 't@example.com')
  git(clone, 'config', 'user.name', 't')
  git(clone, 'commit', '--quiet', '--allow-empty', '-m', 'a')
  const paths = names.map((name) => {
    const path = name.startsWith('/') ? join(root, name) : join(clone, '.claude', 'worktrees', name)
    git(clone, 'worktree', 'add', '--quiet', '-b', `feat/${name.replace('/', '')}`, path, 'main')
    git(path, 'commit', '--quiet', '--allow-empty', '-m', name)
    return path
  })
  for (const name of names) git(clone, 'merge', '--quiet', '--no-ff', '-m', `merge ${name}`, `feat/${name.replace('/', '')}`)
  git(clone, 'push', '--quiet', 'origin', '--all')
  git(clone, 'remote', 'set-head', 'origin', 'main')
  return { top, root, clone, paths }
}
const adminDir = (path) => git(path, 'rev-parse', '--path-format=absolute', '--git-dir')
const later = (f, extra = {}) => run({ root: f.root, keep: new Set(), idleMs: DAY, apply: false, now: Date.now() + 2 * DAY, fetch: false, log: quiet, openBranches: () => [], ...extra })

describe('janitor-prune: the folder it works from (row 1.661)', () => {
  it('works from the main checkout when a linked worktree sorts before it, so removing that worktree fails nothing else', () => {
    const f = mergedFleet(['/a-early', 'one', 'two'])
    assert.deepEqual(clones(f.root), [f.clone])
    const rows = later(f, { live: NONE, apply: true })
    assert.deepEqual(rows.map((r) => [r.clone, r.verdict, r.removed, r.error]), Array(3).fill(['site', 'prune', true, undefined]))
    for (const path of f.paths) assert.ok(!existsSync(path), path)
  })

  it('reports a bare repository and a missing main checkout, and works from neither', () => {
    const f = mergedFleet(['/a-early'])
    const bare = join(f.top, 'bare.git')
    execFileSync('git', ['clone', '--quiet', '--bare', f.clone, bare], { stdio: 'ignore' })
    git(bare, 'worktree', 'add', '--quiet', '-b', 'of-bare', join(f.root, 'b-of-bare'), 'main')
    renameSync(f.clone, join(f.top, 'moved'))
    const rows = later(f, { live: NONE, apply: true })
    assert.deepEqual(rows.map((r) => [r.clone, r.verdict]), [['a-early', 'skip'], ['b-of-bare', 'skip']])
    assert.match(rows[0].reason, /^unreadable: /)
    assert.match(rows[1].reason, /^bare repository/)
    assert.ok(existsSync(f.paths[0]) && existsSync(join(f.root, 'b-of-bare')))
    // A repository kept apart from its checkout is still readable once that checkout has gone.
    const apart = join(f.top, 'apart')
    git(f.top, 'init', '--quiet', '-b', 'main', `--separate-git-dir=${join(f.top, 'store')}`, apart)
    git(apart, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--quiet', '--allow-empty', '-m', 'a')
    git(apart, 'worktree', 'add', '--quiet', '-b', 'x', join(f.root, 'c-of-apart'))
    renameSync(apart, join(f.top, 'apart-moved'))
    assert.deepEqual(later(f, { live: NONE, apply: true }).at(-1), { clone: 'c-of-apart', verdict: 'skip', reason: 'main checkout missing or unreadable' })
  })

  it('stops a repository with one line when its main checkout goes away part way', () => {
    const f = mergedFleet(['one', 'two', 'three'])
    // The open pull request read comes just after the first removal: the clone moves away there.
    const rows = later(f, { live: NONE, apply: true, openBranches: () => (renameSync(f.clone, join(f.top, 'moved')), []) })
    assert.deepEqual(rows.map((r) => r.verdict), ['prune', 'stop'])
    assert.equal(rows[0].removed, true)
    assert.equal(rows[1].notJudged, 2)
    assert.match(rows[1].reason, /main checkout .* is gone/)
  })

  it('refuses to remove anything when it was not told what is live', () => {
    const f = mergedFleet(['one'])
    assert.throws(() => later(f, { apply: true }), /needs what readLive returned/)
    assert.ok(existsSync(f.paths[0]))
  })
})

describe('janitor-prune: the idle clock (row 1.661 b)', () => {
  it('reads the last reflog entry, not the file time that git maintenance rewrites', () => {
    const f = mergedFleet(['one'])
    const log = join(adminDir(f.paths[0]), 'logs', 'HEAD')
    const now = Date.now() + 2 * DAY
    // What reflog-expire does to every worktree of a repository at once: the same entries, a new file.
    utimesSync(log, new Date(now), new Date(now))
    assert.equal(later(f, { now })[0].verdict, 'prune')
    const head = git(f.paths[0], 'rev-parse', 'HEAD')
    const entry = `${head} ${head} t <t@example.com> ${Math.round(now / 1000) - 3600} +0000\treset: moving to HEAD\n`
    writeFileSync(log, readFileSync(log, 'utf8') + entry)
    assert.equal(later(f, { now })[0].reason, 'merged but touched 1 h ago')
    writeFileSync(log, 'not a reflog line\n')
    utimesSync(log, new Date(now), new Date(now))
    assert.equal(later(f, { now })[0].verdict, 'keep', 'a line it cannot parse never makes the worktree older')
    rmSync(log)
    mkdirSync(log)
    assert.equal(later(f, { now })[0].reason, 'idle time unknown', 'a reflog that is there and cannot be read')
    rmSync(log, { recursive: true })
    assert.equal(later(f, { now })[0].verdict, 'prune', 'the near miss: no reflog at all')
    const none = new Date(0)
    for (const p of [join(adminDir(f.paths[0]), 'HEAD'), join(adminDir(f.paths[0]), 'index'), join(f.paths[0], '.git')]) utimesSync(p, none, none)
    assert.equal(later(f, { now })[0].reason, 'idle time unknown')
  })

  it('does not reset the clock itself: judging a worktree leaves its index file alone', () => {
    const f = fleet()
    const index = join(adminDir(f.merged), 'index')
    const old = new Date(Math.floor(Date.now() / 1000) * 1000 - 5 * DAY) // a whole second: utimes can round a fraction down
    utimesSync(join(f.merged, 'a.txt'), old, old) // a stale stat entry: a plain `git status` would refresh the index
    utimesSync(index, old, old)
    run({ root: f.root, keep: new Set(), idleMs: DAY, apply: false, fetch: false, log: quiet })
    assert.equal(statSync(index).mtimeMs, old.getTime())
  })
})

describe('janitor-prune: commits only a reflog names (row 1.661)', () => {
  it('keeps a merged worktree whose HEAD or branch reflog holds a commit on no branch', () => {
    const f = mergedFleet(['amended', 'moved', 'own-ref', 'broken', 'plain'])
    const [amended, moved, ownRef, broken, plain] = f.paths
    const wip = git(f.clone, 'commit-tree', '-m', 'wip', '-p', 'main~1', 'main^{tree}')
    const tip = git(amended, 'rev-parse', 'HEAD')
    git(amended, 'checkout', '--quiet', '--detach', wip)
    git(amended, 'checkout', '--quiet', 'feat/amended')
    // Only the branch's own reflog names this one: the ref moved and came back from outside the worktree.
    const branchTip = git(moved, 'rev-parse', 'HEAD')
    const wip2 = git(f.clone, 'commit-tree', '-m', 'wip2', '-p', 'main~1', 'main^{tree}')
    git(f.clone, 'update-ref', '--create-reflog', 'refs/heads/feat/moved', wip2)
    git(f.clone, 'update-ref', 'refs/heads/feat/moved', branchTip)
    assert.equal(git(amended, 'rev-parse', 'HEAD'), tip)
    // A ref of the worktree's own goes with it, so it saves nothing.
    const wip3 = git(f.clone, 'commit-tree', '-m', 'wip3', '-p', 'main~1', 'main^{tree}')
    git(ownRef, 'update-ref', 'refs/worktree/only', wip3)
    // A ref to a commit git does not have: the read fails, so the worktree stays.
    mkdirSync(join(adminDir(broken), 'refs', 'worktree'), { recursive: true })
    writeFileSync(join(adminDir(broken), 'refs', 'worktree', 'only'), `${'d'.repeat(40)}\n`)
    const by = Object.fromEntries(later(f, { live: NONE, apply: true }).map((r) => [r.path, r]))
    assert.deepEqual([by[amended].reason, by[amended].sample], ['commits only in its reflog', [wip]])
    assert.deepEqual([by[moved].reason, by[moved].sample], ['commits only in its reflog', [wip2]])
    assert.deepEqual([by[ownRef].reason, by[ownRef].sample], ['commits only in its reflog', [wip3]])
    assert.equal(by[broken].reason, 'reflog unreadable')
    assert.equal(by[plain].removed, true, 'the near miss: every commit in its reflog is on main')
    assert.ok(existsSync(amended) && existsSync(moved))
  })
})

describe('janitor-prune: what is live on the Mac (row 1.661 a and c)', () => {
  const script = new URL('../scripts/janitor-prune.mjs', import.meta.url).pathname
  /** A home folder with fake hc, lsof and gh, one running Claude session in one Herdr terminal, and a worktree idle for 5 days. */
  function mac() {
    const f = mergedFleet(['target'])
    const [target] = f.paths
    const old = new Date(Date.now() - 5 * DAY)
    const admin = adminDir(target)
    writeFileSync(join(admin, 'logs', 'HEAD'), readFileSync(join(admin, 'logs', 'HEAD'), 'utf8').replace(/> \d+ /g, `> ${Math.round(old / 1000)} `))
    for (const p of [join(admin, 'HEAD'), join(admin, 'index'), join(target, '.git')]) utimesSync(p, old, old)
    const home = join(f.top, 'home')
    const at = (...p) => join(home, ...p)
    for (const d of ['bin', '.herdr-jobs', '.claude/sessions', '.claude/projects/p/s1/subagents']) mkdirSync(at(d), { recursive: true })
    const exe = (name, body) => {
      writeFileSync(at('bin', name), `#!/bin/sh\n${body}\n`)
      chmodSync(at('bin', name), 0o755)
    }
    const line = (o) => `${JSON.stringify(o)}\n`
    const tool = (input) => line({ cwd: f.clone, message: { content: [{ type: 'tool_use', name: 'Bash', input }] } })
    const terminal = { address: 't1', agent: 'claude-code', cwd: f.clone, name: 'desk-20261223-070000', state: 'live' }
    // One that ended, another host's with no folder, and a shell told to go to a folder named claude: none stops the run.
    const others = [{ ...terminal, address: 't8', name: 'ended', state: 'dead' }, { address: 'other/t1', agent: 'claude-code' }, { address: 't9', agent: 'zsh', cwd: f.clone, state: 'live' }]
    const good = {
      jobs: () => writeFileSync(at('.herdr-jobs', 'state.json'), JSON.stringify({ jobs: { finished: { done: true, wt: target, cwd: f.clone } } })),
      sessions: () => writeFileSync(at('.claude', 'sessions', `${process.pid}.json`), JSON.stringify({ sessionId: 's1', cwd: f.clone, name: 'a session' })),
      // The target is in a tool's output and in talk, never in a tool call: that alone doesn't hold it.
      transcript: () => writeFileSync(at('.claude', 'projects', 'p', 's1.jsonl'), tool({ command: 'ls .claude/worktrees/target-2' }) + line({ message: { content: [{ type: 'text', text: 'target' }], stop_reason: 'tool_use' } })),
      subagent: () => writeFileSync(at('.claude', 'projects', 'p', 's1', 'subagents', 'agent-1.jsonl'), tool({ command: 'pwd' })),
      hc: () => exe('hc', `case "$1" in ls) echo '${JSON.stringify({ terminals: [terminal, ...others] })}';; get) [ "$2" = t8 ] && echo '{"pid":null,"argv":["claude"]}' && exit; [ "$2" = t9 ] && echo '{"pid":1,"argv":["zsh","-c","cd claude"],"foreground":{"pid":1,"argv":["ls","claude"]}}' || echo '${JSON.stringify({ pid: process.pid, argv: ['env', 'claude'], foreground: { pid: process.pid, argv: ['claude'] } })}';; esac`),
      lsof: () => exe('lsof', 'printf "p1\\nfcwd\\nn/\\np%s\\nfcwd\\nn%s\\n" "$PPID" "$(pwd -P)"'),
      gh: () => exe('gh', "echo '[]'"),
    }
    for (const set of Object.values(good)) set()
    const keepFile = at('keep.txt')
    writeFileSync(keepFile, '')
    const cli = () => {
      const out = spawnSync(process.execPath, [script, '--root', f.root, '--keep-file', keepFile, '--apply'], { encoding: 'utf8', env: { ...process.env, HOME: home, PATH: `${at('bin')}:${process.env.PATH}` } })
      const rows = out.stdout.trim().split('\n').map((l) => JSON.parse(l))
      return { status: out.status, stderr: out.stderr, first: rows[0], summary: rows.at(-1).summary }
    }
    return { ...f, target, at, exe, tool, line, terminal, good, cli }
  }

  it('keeps a worktree that a live Herdr session, a parked job or a process uses, and removes it once none does', () => {
    const m = mac()
    const holds = (name, by) => {
      const out = m.cli()
      assert.deepEqual([out.status, out.first.verdict, out.first.reason], [0, 'keep', 'in use'], `${name}: ${out.stderr}`)
      assert.match(out.first.by, by, name)
      assert.ok(existsSync(m.target), name)
    }
    // hc ls gives the main clone as the session's folder. Its worktree shows only in its tool calls.
    writeFileSync(m.at('.claude', 'projects', 'p', 's1.jsonl'), m.tool({ command: 'git worktree add\n"$PWD/.claude/worktrees/target" && cd x' }))
    holds('a live session that made it', /a session/)
    const s1 = m.at('.claude', 'projects', 'p', 's1.jsonl')
    writeFileSync(s1, m.line({ data: { message: { message: { content: [{ type: 'tool_use', input: { command: 'cd target' } }] } } } }))
    holds('a tool call kept in another place in the line', /a session/)
    writeFileSync(s1, m.tool({ command: 'add\ntarget' }).slice(0, -6))
    holds('a line still being written', /a session/)
    m.good.transcript()
    writeFileSync(m.at('.claude', 'sessions', `${process.pid}.json`), JSON.stringify({ sessionId: 's1', cwd: m.target, name: 'a session' }))
    holds('a session started in it', /a session/)
    m.good.sessions()
    writeFileSync(m.at('.claude', 'projects', 'p', 's1', 'subagents', 'agent-1.jsonl'), m.line({ cwd: join(m.target, 'src') }))
    holds("a live session's subagent working in it", /a session/)
    m.good.subagent()
    m.exe('hc', `case "$1" in ls) echo '${JSON.stringify({ terminals: [{ address: 't2', agent: 'zsh', cwd: m.target, state: 'live' }] })}';; get) echo '{"pid":1,"argv":["zsh"]}';; esac`)
    holds('a live terminal opened in it', /Herdr session t2/)
    m.good.hc()
    writeFileSync(m.at('.herdr-jobs', 'state.json'), JSON.stringify({ jobs: { j1: { parked: true, wt: m.target, cwd: m.clone } } }))
    holds('a parked job', /parked Herdr job j1/)
    writeFileSync(m.at('.herdr-jobs', 'state.json'), JSON.stringify({ jobs: { j1: { wt: m.target } } }))
    holds('an unfinished job with no flag', /unfinished Herdr job j1/)
    m.good.jobs()
    m.exe('lsof', `printf "p%s\\nn%s\\np1\\nn%s\\n" "$PPID" "$(pwd -P)" '${m.target}/src'; exit 1`)
    holds('a process running in it', /a running process/)
    m.good.lsof()
    const out = m.cli()
    assert.deepEqual([out.status, out.first.removed, out.summary.desk], [0, true, 'desk-20261223-070000'], out.stderr)
    assert.ok(!existsSync(m.target))
  })

  it('removes nothing and exits 3 when any live source cannot be read', () => {
    const m = mac()
    const breaks = {
      'no Herdr job file': [() => rmSync(m.at('.herdr-jobs', 'state.json')), m.good.jobs, /Herdr jobs/],
      'a job file cut short': [() => writeFileSync(m.at('.herdr-jobs', 'state.json'), '{"jobs":'), m.good.jobs, /Herdr jobs/],
      'hc fails': [() => m.exe('hc', 'echo no server >&2; exit 1'), m.good.hc, /hc ls\) not read: no server/],
      'hc prints another shape': [() => m.exe('hc', 'echo "{}"'), m.good.hc, /no terminals array/],
      'a terminal that cannot be read': [() => m.exe('hc', `[ "$1" = ls ] && echo '${JSON.stringify({ terminals: [m.terminal] })}' || { echo broken >&2; exit 1; }`), m.good.hc, /hc ls\) not read: broken/],
      'a session record cut short': [() => writeFileSync(m.at('.claude', 'sessions', `${process.pid}.json`), '{'), m.good.sessions, /running Claude sessions/],
      'a Claude terminal with no session record': [() => rmSync(m.at('.claude', 'sessions', `${process.pid}.json`)), m.good.sessions, /has no record of it/],
      'no transcript for any session': [() => rmSync(m.at('.claude', 'projects', 'p', 's1.jsonl')), m.good.transcript, /no transcript for any running session/],
      'a terminal with no state': [() => m.exe('hc', `echo '${JSON.stringify({ terminals: [{ ...m.terminal, state: undefined }] })}'`), m.good.hc, /no folder or state/],
      'lsof fails': [() => m.exe('lsof', 'exit 1'), m.good.lsof, /process folders/],
      'lsof lists only part': [() => m.exe('lsof', 'printf "p1\\nn%s\\n" "$(pwd -P)"'), m.good.lsof, /own folder is not in the list/],
    }
    for (const [name, [breakIt, mend, cause]] of Object.entries(breaks)) {
      breakIt()
      const out = m.cli()
      assert.deepEqual([out.status, out.first.verdict, out.summary.aborted], [3, 'abort', true], name)
      assert.match(out.first.reason, cause, name)
      assert.ok(existsSync(m.target), name)
      mend()
    }
    assert.equal(m.cli().first.removed, true, 'with every source readable again the same worktree goes')
  })

  it('a terminal that ended since the list was read, or a session with no transcript yet, stops nothing', () => {
    const m = mac()
    // pid 1 is always running, and this session has written nothing.
    writeFileSync(m.at('.claude', 'sessions', '1.json'), JSON.stringify({ sessionId: 'new', cwd: m.clone }))
    m.exe('hc', `[ "$1" = ls ] && echo '${JSON.stringify({ terminals: [m.terminal] })}' || { echo '{"error":{"kind":"not_found"}}'; exit 3; }`)
    const out = m.cli()
    assert.deepEqual([out.status, out.first.removed, out.summary.desk, out.summary.noTranscript], [0, true, null, 1], out.stderr)
  })

  it('exits 1 when a stale worktree record could not be removed, and counts the records (row 1.751)', () => {
    const m = mac()
    const old = new Date(Date.now() - 5 * DAY)
    const [stuck, gone] = ['stuck', 'gone'].map((name) => {
      const path = join(m.clone, '.claude', 'worktrees', name)
      git(m.clone, 'worktree', 'add', '--quiet', '--detach', path, 'main')
      const entry = adminDir(path)
      rmSync(path, { recursive: true })
      rmSync(join(entry, 'logs'), { recursive: true })
      for (const file of ['HEAD', 'index', 'gitdir']) utimesSync(join(entry, file), old, old)
      return entry
    })
    chmodSync(stuck, 0o555)
    try {
      const out = m.cli()
      assert.deepEqual([out.status, out.summary.failed, out.summary.recordsCleared, out.summary.recordsKept], [1, 1, 1, 1], out.stderr)
      assert.deepEqual([existsSync(stuck), existsSync(gone)], [true, false])
    } finally {
      chmodSync(stuck, 0o755)
    }
  })

  it('exits 1 when a repository was stopped part way', () => {
    const m = mac()
    git(m.clone, 'worktree', 'add', '--quiet', '-b', 'feat/next', join(m.clone, '.claude', 'worktrees', 'znext'), 'main')
    m.exe('gh', `mv '${m.clone}' '${m.top}/moved'; echo '[]'`)
    const out = m.cli()
    assert.deepEqual([out.status, out.first.removed, out.summary.stop, out.summary.failed], [1, true, 1, 0], out.stderr)
  })
})

/**
 * A real origin with one branch for each verdict the remote sweep can reach. `old` tips are committed
 * 3 days ago; `fresh` is committed now. Every merged branch is merged into main with a merge commit.
 */
function sweepFleet() {
  const top = realpathSync(tempFolder('janitor-sweep-'))
  // A path ending in github.com/<owner>/<name>.git reads as that repository's slug, so the keep-file slug filter and the CLI find it.
  const origin = join(top, 'github.com', 'gorfednet', 'site.git')
  mkdirSync(join(top, 'github.com', 'gorfednet'), { recursive: true })
  const clone = join(top, 'gorfednet', 'site')
  mkdirSync(join(top, 'gorfednet'))
  execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', origin])
  execFileSync('git', ['clone', '--quiet', origin, clone], { stdio: 'ignore' })
  git(clone, 'config', 'user.email', 't@example.com')
  git(clone, 'config', 'user.name', 't')
  writeFileSync(join(clone, 'a.txt'), 'a\n')
  git(clone, 'add', '.')
  git(clone, 'commit', '--quiet', '-m', 'a')
  git(clone, 'push', '--quiet', 'origin', 'main')
  git(clone, 'remote', 'set-head', 'origin', 'main')
  const old = new Date(Date.now() - 3 * DAY).toISOString()
  let n = 0
  /** A branch with one commit pushed to origin; merged into main when `merge`. */
  const branch = (name, { merge = true, when = old, mergeWhen = when } = {}) => {
    git(clone, 'checkout', '--quiet', '-b', name, 'main')
    writeFileSync(join(clone, `f${++n}.txt`), `${name}\n`)
    git(clone, 'add', '.')
    execFileSync('git', ['-C', clone, 'commit', '--quiet', '-m', name], { env: { ...process.env, GIT_COMMITTER_DATE: when, GIT_AUTHOR_DATE: when } })
    git(clone, 'push', '--quiet', 'origin', name)
    git(clone, 'checkout', '--quiet', 'main')
    if (merge) execFileSync('git', ['-C', clone, 'merge', '--quiet', '--no-ff', '-m', `merge ${name}`, name], { env: { ...process.env, GIT_COMMITTER_DATE: mergeWhen, GIT_AUTHOR_DATE: mergeWhen } })
    git(clone, 'branch', '-D', name)
  }
  for (const name of ['feat/old-merged-1', 'feat/old-merged-2', 'feat/old-merged-3', 'feat/open-pr', 'feat/base-of-pr', 'janitor/train-site-2026-W46', 'feat/checked-out', 'feat/live', 'feat/keep-file-only', 'feat/keep-listed', 'status', 'desk-log', 'gates-main', 'tools-main', 'janitor-main', 'master']) branch(name)
  branch('feat/fresh-merged', { when: new Date().toISOString() })
  // An old tip merged just now: it is judged by its merge, not by its commit date.
  branch('feat/merged-just-now', { mergeWhen: new Date().toISOString() })
  branch('feat/unmerged', { merge: false })
  git(clone, 'push', '--quiet', 'origin', 'main')
  // A branch cut from main's tip with no commits of its own.
  git(clone, 'push', '--quiet', 'origin', 'main:refs/heads/feat/just-cut')
  git(clone, 'fetch', '--quiet', '--prune', 'origin')
  const wt = (name, b) => {
    const path = join(clone, '.claude', 'worktrees', name)
    git(clone, 'worktree', 'add', '--quiet', '--detach', path, `origin/${b}`)
    git(path, 'checkout', '--quiet', '-B', b, `origin/${b}`)
    return path
  }
  const checkedOut = wt('co', 'feat/checked-out')
  const live = wt('live', 'feat/live')
  // A second clone of the same origin, as another session's folder would be: not a worktree of `clone`.
  const elsewhere = join(top, 'elsewhere')
  execFileSync('git', ['clone', '--quiet', '--branch', 'feat/keep-file-only', origin, elsewhere], { stdio: 'ignore' })
  return { top, origin, clone, checkedOut, live, elsewhere }
}

const remoteHeads = (f) => git(f.clone, 'ls-remote', '--heads', 'origin').split('\n').map((l) => l.split('\trefs/heads/')[1]).sort()
const OPEN = () => ['feat/open-pr', 'main', 'feat/base-of-pr']
const KEEP_LIST = { entries: [{ repo: 'gorfednet/site', branch: 'feat/keep-listed', reason: 'owner: needed for the 4thcltr rewrite', reviewBy: '2026-12-01' }, { repo: 'gorfednet/other', branch: 'feat/old-merged-1', reason: 'another repository' }] }

describe('janitor-prune --remote-sweep', () => {
  const sweep = (f, over = {}) => remoteSweep({ clone: f.clone, slug: 'gorfednet/site', keepList: KEEP_LIST, keep: new Set([f.live]), openBranches: OPEN, log: quiet, ...over })
  const verdicts = (r) => Object.fromEntries(r.rows.filter((x) => x.branch).map((x) => [x.branch, x.verdict + ':' + x.reason]))

  it('without --apply lists what it would delete and changes nothing on origin', () => {
    const f = sweepFleet()
    const before = remoteHeads(f)
    const r = sweep(f, { keep: new Set([f.live, f.elsewhere]) })
    const v = verdicts(r)
    for (const b of ['feat/old-merged-1', 'feat/old-merged-2', 'feat/old-merged-3']) assert.equal(v[b], 'delete:merged into the default branch', b)
    assert.equal(v['feat/open-pr'], 'keep:open pull request')
    assert.equal(v['feat/base-of-pr'], 'keep:open pull request', 'the base of an open pull request stays')
    assert.match(v['janitor/train-site-2026-W46'], /^keep:last touched \d+ h ago/, 'a merged train branch is the week\'s lock for 8 days')
    assert.equal(v['feat/checked-out'], 'keep:checked out in a worktree')
    assert.equal(v['feat/live'], 'keep:live session')
    assert.equal(v['feat/keep-file-only'], 'keep:live session', 'a branch held only by another clone in the keep file')
    assert.match(v['feat/fresh-merged'], /^keep:last touched 0 h ago/)
    assert.match(v['feat/merged-just-now'], /^keep:last touched 0 h ago/, 'an old tip merged just now is not old')
    assert.equal(v['feat/keep-listed'], 'keep:on the keep list: owner: needed for the 4thcltr rewrite')
    assert.match(v['feat/just-cut'], /^keep:no commits of its own/)
    assert.equal(v.main, 'keep:protected')
    assert.equal(v['feat/unmerged'], undefined, 'an unmerged branch is not even listed')
    assert.deepEqual([r.summary.delete, r.summary.deleted, r.summary.applied], [3, 0, false])
    assert.deepEqual(remoteHeads(f), before)
  })

  it('never deletes a protected name, even merged and old', () => {
    const f = sweepFleet()
    const v = verdicts(sweep(f, { apply: true, keep: new Set() }))
    for (const b of ['status', 'desk-log', 'gates-main', 'tools-main', 'janitor-main', 'master', 'main']) assert.equal(v[b], 'keep:protected', b)
    for (const b of ['status', 'desk-log', 'gates-main', 'tools-main', 'janitor-main', 'master', 'main']) assert.ok(remoteHeads(f).includes(b), `${b} is still on origin`)
  })

  it('with apply deletes exactly the merged, old, unprotected, unclaimed branches, in batches', () => {
    const f = sweepFleet()
    const r = sweep(f, { apply: true, batchSize: 2, keep: new Set([f.live, f.elsewhere]) })
    assert.deepEqual([r.summary.deleted, r.summary.failed], [3, 0])
    const left = remoteHeads(f)
    for (const b of ['feat/old-merged-1', 'feat/old-merged-2', 'feat/old-merged-3']) assert.ok(!left.includes(b), b)
    for (const b of ['feat/open-pr', 'feat/base-of-pr', 'feat/keep-listed', 'feat/merged-just-now', 'janitor/train-site-2026-W46', 'feat/keep-file-only', 'feat/checked-out', 'feat/live', 'feat/fresh-merged', 'feat/unmerged', 'feat/just-cut', 'main', 'status']) assert.ok(left.includes(b), `${b} survives`)
  })

  it('fails closed: a failed open-pull-request list, a failed fetch or a shallow clone deletes nothing', () => {
    const f = sweepFleet()
    const before = remoteHeads(f)
    const boom = sweep(f, { apply: true, openBranches: () => { throw new Error('gh: rate limited') } })
    assert.equal(boom.aborted, true)
    assert.match(boom.rows[0].reason, /open pull request list failed: gh: rate limited/)
    assert.deepEqual(remoteHeads(f), before)
    git(f.clone, 'remote', 'set-url', 'origin', join(f.top, 'no-such-origin.git'))
    const noFetch = sweep(f, { apply: true })
    assert.equal(noFetch.aborted, true)
    assert.match(noFetch.rows[0].reason, /fetch failed/)
    git(f.clone, 'remote', 'set-url', 'origin', f.origin)
    assert.deepEqual(remoteHeads(f), before)
  })

  it('keeps a branch pushed to after the fetch (its tip no longer the merged one)', () => {
    const f = sweepFleet()
    // Another clone pushes a new commit to a merged branch after this clone fetched.
    const other = join(f.top, 'other')
    execFileSync('git', ['clone', '--quiet', f.origin, other], { stdio: 'ignore' })
    git(other, 'config', 'user.email', 't@example.com')
    git(other, 'config', 'user.name', 't')
    git(other, 'checkout', '--quiet', 'feat/old-merged-2')
    writeFileSync(join(other, 'late.txt'), 'late\n')
    git(other, 'add', '.')
    git(other, 'commit', '--quiet', '-m', 'late')
    git(other, 'push', '--quiet', 'origin', 'feat/old-merged-2')
    const r = sweep(f, { apply: true, fetch: false })
    const row = r.rows.find((x) => x.branch === 'feat/old-merged-2')
    assert.equal(row.reason, 'pushed to since the fetch')
    assert.equal(row.deleted, false)
    assert.ok(remoteHeads(f).includes('feat/old-merged-2'))
    assert.ok(!remoteHeads(f).includes('feat/old-merged-1'))
  })

  it('a refused ref in a batch does not hide the ones that went: they count as deleted, the refused one as failed', () => {
    const f = sweepFleet()
    const hook = join(f.origin, 'hooks', 'update')
    writeFileSync(hook, '#!/bin/sh\n[ "$1" = refs/heads/feat/old-merged-2 ] && { echo refused >&2; exit 1; }\nexit 0\n')
    chmodSync(hook, 0o755)
    const r = sweep(f, { apply: true, batchSize: 20, keep: new Set([f.live, f.elsewhere]) })
    assert.deepEqual([r.summary.deleted, r.summary.failed], [2, 1])
    assert.equal(r.rows.find((x) => x.branch === 'feat/old-merged-2').deleted, false)
    assert.equal(r.rows.find((x) => x.branch === 'feat/old-merged-1').deleted, true)
    assert.ok(remoteHeads(f).includes('feat/old-merged-2'))
    assert.ok(!remoteHeads(f).includes('feat/old-merged-1') && !remoteHeads(f).includes('feat/old-merged-3'))
  })

  it('aborts, deleting nothing, when the keep list was not read or is not valid', () => {
    const f = sweepFleet()
    const before = remoteHeads(f)
    for (const bad of [null, undefined, 'x', {}, { entries: 'x' }]) {
      const r = sweep(f, { apply: true, keepList: bad })
      assert.equal(r.aborted, true, JSON.stringify(bad))
      assert.match(r.rows[0].reason, /keep list not read/)
    }
    assert.deepEqual(remoteHeads(f), before)
    assert.equal(sweep(f, { keepList: [] }).aborted, false, 'an empty array is a keep list that was read')
  })

  it('does not retry a refused ref whose tip moved while the batch was pushing', () => {
    const f = sweepFleet()
    const hook = join(f.origin, 'hooks', 'update')
    // Refuses only the delete of one branch, so a push of new commits to it still lands.
    writeFileSync(hook, '#!/bin/sh\n[ "$1" = refs/heads/feat/old-merged-2 ] && [ "$3" = 0000000000000000000000000000000000000000 ] && exit 1\nexit 0\n')
    chmodSync(hook, 0o755)
    const other = join(f.top, 'other')
    execFileSync('git', ['clone', '--quiet', f.origin, other], { stdio: 'ignore' })
    git(other, 'config', 'user.email', 't@example.com')
    git(other, 'config', 'user.name', 't')
    git(other, 'checkout', '--quiet', 'feat/old-merged-2')
    writeFileSync(join(other, 'late.txt'), 'late\n')
    git(other, 'add', '.')
    git(other, 'commit', '--quiet', '-m', 'late')
    let pushes = 0
    const r = sweep(f, { apply: true, keep: new Set([f.live, f.elsewhere]), beforePush: () => { if (pushes++ === 0) git(other, 'push', '--quiet', 'origin', 'feat/old-merged-2') } })
    const row = r.rows.find((x) => x.branch === 'feat/old-merged-2')
    assert.equal(row.reason, 'pushed to since the fetch')
    assert.equal(pushes, 1, 'no second push for the branch that moved')
    assert.ok(remoteHeads(f).includes('feat/old-merged-2'))
  })

  it('aborts on a shallow clone', () => {
    const f = sweepFleet()
    const shallow = join(f.top, 'shallow')
    execFileSync('git', ['clone', '--quiet', '--depth', '1', `file://${f.origin}`, shallow], { stdio: 'ignore' })
    const r = remoteSweep({ clone: shallow, slug: 'gorfednet/site', keepList: KEEP_LIST, openBranches: OPEN, fetch: false, apply: true, log: quiet })
    assert.equal(r.aborted, true)
    assert.match(r.rows[0].reason, /shallow clone/)
  })

  describe('through the CLI, with a fake gh on PATH', () => {
    const script = new URL('../scripts/janitor-prune.mjs', import.meta.url).pathname
    const cli = (f, ghBody, ...extra) => {
      const bin = join(f.top, 'bin')
      mkdirSync(bin, { recursive: true })
      writeFileSync(join(bin, 'gh'), `#!/bin/sh\n${ghBody}\n`)
      chmodSync(join(bin, 'gh'), 0o755)
      const keepFile = join(f.top, 'keep.txt')
      writeFileSync(keepFile, `${f.live}\n${f.elsewhere}\n`)
      const branchKeep = join(f.top, 'branch-keep.json')
      if (!existsSync(branchKeep)) writeFileSync(branchKeep, JSON.stringify(KEEP_LIST))
      return spawnSync(process.execPath, [script, '--remote-sweep', 'gorfednet/site', '--root', join(f.top, 'gorfednet'), '--keep-file', keepFile, ...(extra.includes('--branch-keep') ? [] : ['--branch-keep', branchKeep]), ...extra], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } })
    }
    const lastLine = (out) => JSON.parse(out.stdout.trim().split('\n').at(-1))

    it('exits 0 and prints the summary last on a dry run, and asks gh for heads and bases once', () => {
      const f = sweepFleet()
      const calls = join(f.top, 'gh-calls.txt')
      const out = cli(f, `echo "$@" >> ${calls}\necho '[{"headRefName":"feat/open-pr","baseRefName":"main"},{"headRefName":"x","baseRefName":"feat/base-of-pr"}]'`)
      assert.equal(out.status, 0, out.stderr)
      assert.deepEqual([lastLine(out).summary.delete, lastLine(out).summary.applied], [3, false])
      assert.equal(readFileSync(calls, 'utf8').trim().split('\n').length, 1, 'one gh call')
      assert.match(readFileSync(calls, 'utf8'), /pr list --repo gorfednet\/site --state open .*--json headRefName,baseRefName/)
    })

    it('exits 3 and deletes nothing when gh fails or its list may be cut', () => {
      const f = sweepFleet()
      const before = remoteHeads(f)
      const failed = cli(f, 'echo rate limited >&2; exit 1', '--apply')
      assert.equal(failed.status, 3)
      assert.match(failed.stdout, /open pull request list failed: rate limited/)
      const cut = cli(f, `node -e 'console.log(JSON.stringify(Array.from({length: 1000}, (_, i) => ({headRefName: "b" + i, baseRefName: "main"}))))'`, '--apply')
      assert.equal(cut.status, 3)
      assert.match(cut.stdout, /the list may be cut/)
      assert.deepEqual(remoteHeads(f), before)
    })

    it('exits 0 with --apply when every delete lands, and 1 when one fails', () => {
      const f = sweepFleet()
      const ok = cli(f, `echo '[]'`, '--apply')
      assert.equal(ok.status, 0, ok.stderr)
      assert.equal(lastLine(ok).summary.deleted, 5, 'with no open pull requests the open-pr and base-of-pr branches go too')
      const g = sweepFleet()
      const hook = join(g.origin, 'hooks', 'update')
      writeFileSync(hook, '#!/bin/sh\n[ "$1" = refs/heads/feat/old-merged-1 ] && exit 1\nexit 0\n')
      chmodSync(hook, 0o755)
      const bad = cli(g, `echo '[]'`, '--apply')
      assert.equal(bad.status, 1)
      assert.equal(lastLine(bad).summary.failed, 1)
    })
  })

  it('exits 2 with the cause for a missing keep file, a bad slug or an unknown clone', () => {
    const script = new URL('../scripts/janitor-prune.mjs', import.meta.url).pathname
    const f = sweepFleet()
    const root = join(f.top, 'gorfednet')
    const keepFile = join(f.top, 'keep.txt')
    writeFileSync(keepFile, '')
    const branchKeep = join(f.top, 'bk.json')
    writeFileSync(branchKeep, '[]')
    const cli = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })
    const a = cli('--remote-sweep', 'gorfednet/site', '--root', root, '--branch-keep', branchKeep)
    assert.equal(a.status, 2)
    assert.match(a.stderr, /needs --keep-file/)
    const b = cli('--remote-sweep', 'not-a-slug; rm', '--root', root, '--keep-file', keepFile, '--branch-keep', branchKeep)
    assert.equal(b.status, 2)
    assert.match(b.stderr, /needs owner\/name/)
    const c = cli('--remote-sweep', 'gorfednet/other', '--root', root, '--keep-file', keepFile, '--branch-keep', branchKeep)
    assert.equal(c.status, 2)
    assert.match(c.stderr, /no clone of gorfednet\/other/)
    const d = cli('--remote-sweep', 'gorfednet/site', '--root', root, '--keep-file', keepFile)
    assert.equal(d.status, 2)
    assert.match(d.stderr, /needs --branch-keep/)
    // The copy step 1b leaves empty when ops could not be read: the sweep stops, exit 3, nothing deleted.
    writeFileSync(branchKeep, '')
    const e = cli('--remote-sweep', 'gorfednet/site', '--root', root, '--keep-file', keepFile, '--branch-keep', branchKeep, '--apply')
    assert.equal(e.status, 3)
    assert.match(e.stdout, /keep list not read/)
  })
})
