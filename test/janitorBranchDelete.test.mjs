/**
 * The owner-authorised branch delete (plan row 1.476) against real local bare remotes, never GitHub:
 * one case per cell of the state table. Repository and branch names are made up.
 */
import '../scripts/lib/tempDir.mjs'
import { strict as assert } from 'node:assert'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { deleteListed } from '../scripts/janitor-branch-delete.mjs'
import '../scripts/lib/quietGit.mjs' // row 1.749

process.env.GIT_NET_PAUSE ??= '0'

const SCRIPT = new URL('../scripts/janitor-branch-delete.mjs', import.meta.url).pathname
const REPO = 'gorfednet/site'
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

/** A home folder whose Developer/gorfednet holds a clone of each repository, each with a bare origin. */
function fleet() {
  const top = realpathSync(mkdtempSync(join(tmpdir(), 'janitor-branch-delete-')))
  const root = join(top, 'Developer', 'gorfednet')
  mkdirSync(root, { recursive: true })
  mkdirSync(join(top, 'github.com', 'gorfednet'), { recursive: true })
  const f = { top, root }
  for (const name of ['site', 'ops']) {
    const origin = join(top, 'github.com', 'gorfednet', `${name}.git`)
    execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', origin])
    const clone = join(root, name)
    execFileSync('git', ['clone', '--quiet', origin, clone], { stdio: 'ignore' })
    git(clone, 'config', 'user.email', 't@example.com')
    git(clone, 'config', 'user.name', 't')
    git(clone, 'commit', '--quiet', '--allow-empty', '-m', 'start')
    git(clone, 'push', '--quiet', 'origin', 'main')
    f[name] = clone
  }
  /** A branch with one commit of its own, only on origin. Returns its sha. */
  f.branch = (name, from = 'main') => {
    git(f.site, 'checkout', '--quiet', '--detach', from)
    git(f.site, 'commit', '--quiet', '--allow-empty', '-m', name)
    git(f.site, 'push', '--quiet', 'origin', `HEAD:refs/heads/${name}`)
    const sha = git(f.site, 'rev-parse', 'HEAD')
    git(f.site, 'checkout', '--quiet', 'main')
    return sha
  }
  f.merge = (sha) => {
    git(f.site, 'merge', '--quiet', '--no-ff', '-m', 'merge', sha)
    git(f.site, 'push', '--quiet', 'origin', 'main')
  }
  f.heads = () => git(f.site, 'ls-remote', '--heads', 'origin').split('\n').map((l) => l.split('\trefs/heads/')[1])
  // Pushed from a second clone, so the one under test sees it only by fetching.
  const other = join(top, 'ops-elsewhere')
  execFileSync('git', ['clone', '--quiet', join(top, 'github.com', 'gorfednet', 'ops.git'), other], { stdio: 'ignore' })
  f.opsFile = (path, body) => {
    mkdirSync(join(other, 'control'), { recursive: true })
    writeFileSync(join(other, path), body)
    git(other, 'add', '.')
    git(other, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--quiet', '-m', path)
    git(other, 'push', '--quiet', 'origin', 'main')
  }
  return f
}

const entry = (branch, sha, over = {}) => ({ repo: REPO, branch, sha, quote: 'yes, delete it', date: '2026-12-18', ...over })
const WORDS = { unmerged: '2026-12-18: drop the work too' }
const run = (f, entries, over = {}) => deleteListed({ list: { entries }, keepList: { entries: [] }, root: f.root, apply: true, openBranches: () => [], mergedHeads: () => [], log: () => {}, ...over })

/** Runs one entry and checks its verdict, its reason and whether the branch is still on origin. */
function expect(f, e, verdict, reason, over) {
  const [row] = run(f, [e], over).rows
  assert.equal(row.verdict, verdict, JSON.stringify(row))
  assert.match(row.reason, reason)
  assert.equal(f.heads().includes(e.branch), verdict === 'refused', `${e.branch} on origin after ${verdict}`)
  return row
}

describe('janitor-branch-delete', () => {
  it('deletes a listed branch at its sha once merged, logs the authority, and skips it the next time', () => {
    const f = fleet()
    const sha = f.branch('feat/done')
    f.merge(sha)
    const row = expect(f, entry('feat/done', sha), 'deleted', /merged into main/)
    assert.deepEqual([row.sha, row.quote, row.date], [sha, 'yes, delete it', '2026-12-18'])
    expect(f, entry('feat/done', sha), 'skipped', /already gone/)
  })

  it('refuses an unlisted branch, merged or not, and one listed only for another repository', () => {
    const f = fleet()
    const sha = f.branch('feat/unlisted')
    f.merge(sha)
    const near = [entry('feat/unlisted-2', sha), entry('unlisted', sha), entry('feat/unlisted', sha, { repo: 'gorfednet/ops' })]
    const { rows } = run(f, near, { only: { repo: REPO, branch: 'feat/unlisted' } })
    assert.deepEqual([rows.length, rows[0].verdict, rows[0].reason], [1, 'refused', 'not on the list'])
    run(f, near)
    assert.ok(f.heads().includes('feat/unlisted'))
  })

  it('refuses a branch that moved since the entry, before the run or between the judgement and the delete', () => {
    const f = fleet()
    const sha = f.branch('feat/moved')
    f.merge(sha)
    const push = () => git(f.site, 'push', '--quiet', 'origin', `${f.branch('tmp', sha)}:refs/heads/feat/moved`)
    expect(f, entry('feat/moved', sha), 'refused', /^moved: origin has/, { beforePush: push })
    for (const apply of [true, false]) expect(f, entry('feat/moved', sha, WORDS), 'refused', /^moved: origin has/, { apply })
  })

  it('refuses commits that are nowhere else, unless the entry has the dated words for that', () => {
    const f = fleet()
    const sha = f.branch('feat/lost')
    git(f.site, 'tag', 'local-only', sha)
    expect(f, entry('feat/lost', sha), 'refused', /nowhere else on origin/)
    expect(f, entry('feat/lost', sha), 'refused', /merged pull request list failed: rate limited/, { mergedHeads: () => { throw new Error('rate limited') } })
    assert.equal(expect(f, entry('feat/lost', sha, WORDS), 'deleted', /owner's words/).unmerged, WORDS.unmerged)
  })

  it('deletes unmerged commits saved in an origin tag, another origin branch or a merged pull request', () => {
    const f = fleet()
    const tagged = f.branch('feat/tagged')
    git(f.site, 'tag', '-a', 'keep-1', '-m', 'keep', tagged)
    git(f.site, 'push', '--quiet', 'origin', 'keep-1')
    expect(f, entry('feat/tagged', tagged), 'deleted', /saved in tag keep-1$/)
    const inner = f.branch('feat/inner')
    f.branch('feat/outer', inner)
    expect(f, entry('feat/inner', inner), 'deleted', /saved in branch feat\/outer$/)
    const squashed = f.branch('feat/squashed')
    expect(f, entry('feat/squashed', squashed), 'deleted', /saved in merged pull request #7/, { mergedHeads: () => [{ name: 'merged pull request #7', sha: squashed }] })
  })

  it('listed branches holding the same commits never vouch for each other, in any order', () => {
    const f = fleet()
    const inner = f.branch('feat/twin-a')
    const outer = f.branch('feat/twin-b', inner)
    const a = entry('feat/twin-a', inner)
    const verdicts = (...entries) => run(f, entries).rows.map((r) => r.verdict)
    assert.deepEqual(verdicts(a, entry('feat/twin-b', outer)), ['refused', 'refused'])
    assert.equal(run(f, [a, entry('feat/twin-b', outer)], { only: a }).rows[0].verdict, 'refused')
    assert.deepEqual(verdicts(a, entry('feat/twin-b', outer, WORDS)), ['refused', 'deleted'])
    assert.deepEqual(f.heads(), ['feat/twin-a', 'main'])
  })

  it('refuses protected and kept names, open pull requests and live sessions, whatever the entry says', () => {
    const f = fleet()
    const sha = f.branch('feat/used')
    git(f.site, 'push', '--quiet', 'origin', `${sha}:refs/heads/status`)
    const e = entry('feat/used', sha, WORDS)
    expect(f, entry('main', git(f.site, 'rev-parse', 'main'), WORDS), 'refused', /protected/)
    expect(f, entry('status', sha, WORDS), 'refused', /protected/)
    expect(f, e, 'refused', /keep list/, { keepList: { entries: [{ repo: REPO, branch: 'feat/used' }] } })
    expect(f, e, 'refused', /open pull request$/, { openBranches: () => ['main', 'feat/used'] })
    let calls = 0
    const limited = () => { calls++; throw new Error('rate limited') }
    git(f.site, 'push', '--quiet', 'origin', `${sha}:refs/heads/feat/used-2`)
    assert.deepEqual(run(f, [e, { ...e, branch: 'feat/used-2' }], { openBranches: limited }).rows.map((r) => r.reason), Array(2).fill('open pull request list failed: rate limited'))
    assert.equal(calls, 1, 'one failed list call per repository')
    // A default branch that is not a protected name, and a live session in a second clone while an idle worktree has the branch too.
    git(join(f.top, 'github.com', 'gorfednet', 'site.git'), 'symbolic-ref', 'HEAD', 'refs/heads/feat/used')
    expect(f, e, 'refused', /protected/)
    git(join(f.top, 'github.com', 'gorfednet', 'site.git'), 'symbolic-ref', 'HEAD', 'refs/heads/main')
    git(f.site, 'worktree', 'add', '--quiet', '-b', 'feat/used', join(f.top, 'idle'), sha)
    const live = join(f.top, 'live')
    execFileSync('git', ['clone', '--quiet', '--branch', 'feat/used', join(f.top, 'github.com', 'gorfednet', 'site.git'), live], { stdio: 'ignore' })
    expect(f, e, 'refused', /live session/, { keep: new Set([live]) })
  })

  it('refuses an entry with a missing or malformed field, or one listed twice', () => {
    const f = fleet()
    const sha = f.branch('feat/entry')
    f.merge(sha)
    const e = entry('feat/entry', sha)
    const bad = [[{ quote: ' ' }, /no quote/], [{ quote: undefined }, /no quote/], [{ date: undefined }, /no valid date/], [{ date: '2026-02-30' }, /no valid date/], [{ date: '2999-01-01' }, /no valid date/], [{ sha: sha.slice(0, 12) }, /no full head sha/], [{ sha: undefined }, /no full head sha/], [{ unmerged: true }, /"unmerged" is not/], [{ unmerged: 'drop it' }, /"unmerged" is not/], [{ unmerged: '2026-12-18: ' }, /"unmerged" is not/]]
    for (const [over, why] of bad) expect(f, { ...e, ...over }, 'refused', why)
    assert.deepEqual(run(f, [e, { ...e, sha: 'a'.repeat(40) }]).rows.map((r) => r.reason), Array(2).fill('listed 2 times: keep one entry'))
    assert.deepEqual(run(f, [null, { ...e, branch: 'feat/*' }, { ...e, repo: 'gorfednet/none' }]).rows.map((r) => r.verdict), Array(3).fill('refused'))
    assert.ok(f.heads().includes('feat/entry'))
  })

  it('counts a delete origin refuses as failed', () => {
    const f = fleet()
    const sha = f.branch('feat/ruled')
    f.merge(sha)
    const hook = join(f.top, 'github.com', 'gorfednet', 'site.git', 'hooks', 'update')
    writeFileSync(hook, '#!/bin/sh\nexit 1\n')
    chmodSync(hook, 0o755)
    const { rows, summary } = run(f, [entry('feat/ruled', sha)])
    assert.deepEqual([rows[0].verdict, summary.failed, summary.deleted], ['failed', 1, 0])
  })

  it('CLI: reads the lists from ops main on origin, and an unread or empty list deletes nothing and says so', () => {
    const f = fleet()
    const sha = f.branch('feat/cli')
    const child = f.branch('feat/tmp', sha)
    const bin = join(f.top, 'bin')
    mkdirSync(bin)
    // Its merged pull request's head sits one commit past the branch: that head still holds the commits.
    writeFileSync(join(bin, 'gh'), `#!/bin/sh\ncase "$*" in *"--state merged --head=feat/cli "*) echo '[{"number":7,"headRefOid":"${child}"}]' ;; *) echo '[]' ;; esac\n`)
    chmodSync(join(bin, 'gh'), 0o755)
    const keepFile = join(f.top, 'keep.txt')
    writeFileSync(keepFile, '')
    const cli = (...args) => {
      const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { ...process.env, HOME: f.top, PATH: `${bin}:${process.env.PATH}` } })
      return { ...r, summary: r.stdout ? JSON.parse(r.stdout.trim().split('\n').at(-1)).summary : null }
    }
    const list = 'control/branch-deletes.json'
    const apply = ['--keep-file', keepFile, '--apply']
    const unread = (why) => {
      const r = cli(...apply)
      assert.equal(r.status, 3, r.stderr)
      assert.match(r.summary.reason, why)
      assert.ok(f.heads().includes('feat/cli'))
    }
    unread(/branch-deletes\.json is not on gorfednet\/ops main/)
    f.opsFile(list, '')
    unread(/JSON/)
    f.opsFile(list, '{}')
    unread(/no "entries" array/)
    const body = JSON.stringify({ entries: [entry('feat/cli', sha), entry('feat/tmp', child, WORDS)] })
    f.opsFile(list, body)
    unread(/branch-keep\.json is not on/)
    f.opsFile('control/branch-keep.json', '{"entries":[]}')
    // A withdrawn entry: the clone still holds the old list until it fetches.
    f.opsFile(list, '{"entries":[]}')
    const empty = cli(...apply)
    assert.deepEqual([empty.status, empty.summary.note], [0, 'the list is empty: nothing to delete'])
    // A list that is only in the working tree authorises nothing.
    mkdirSync(join(f.ops, 'control'), { recursive: true })
    writeFileSync(join(f.ops, list), body)
    assert.equal(cli(...apply).summary.listed, 0)
    f.opsFile(list, body)
    for (const args of [[], ['--apply'], [...apply, '--list', 'x.json'], [...apply, '--only', REPO, 'feat/cli'], ['--keep-file', join(f.top, 'none')]]) assert.equal(cli(...args).status, 2, args.join(' '))
    assert.equal(cli('--keep-file', keepFile, '--only', REPO, 'feat/other').status, 1)
    const dry = cli('--keep-file', keepFile)
    assert.deepEqual([dry.status, dry.summary.wouldDelete], [0, 2])
    assert.ok(f.heads().includes('feat/cli'))
    const done = cli(...apply)
    assert.deepEqual([done.status, done.summary.deleted], [0, 2], done.stdout)
    assert.match(done.stdout, /saved in merged pull request #7/)
    assert.deepEqual(f.heads(), ['main'])
  })
})
